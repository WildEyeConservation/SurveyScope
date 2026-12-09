import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { DataClient } from '../../amplify/shared/data-schema.generated';
import { Schema } from '../amplify/client-schema';
import { GlobalContext, UserContext } from '../Context';
import { isFalsePositiveName } from '../falsePositiveCategory';
import {
  groupLaunchImages,
  launchSelection,
} from '../individual-id/utils/launchGroups';
import { findIncompleteTransectIds } from '../individual-id/utils/transectCompletion';
import { loadProjectImages } from '../projectImages';
import { loadProjectNeighbours } from '../projectNeighbours';
import { loadRows } from '../rowChunks';
import type {
  AnnotationType,
  ImageNeighbourType,
  ImageType,
} from '../schemaTypes';
import { uploadWorkflowFile } from '../storage/workflowFiles';
import { fetchAllPaginatedResults } from '../utils';
import { logAdminAction } from '../utils/adminActionLogger';
import { plural, useLaunchLabel } from './launchLabel';
import {
  AdvancedOptions,
  Banner,
  LaunchSummary,
  SettingRow,
} from './launchParts';
import { parseLaunchResponse } from './launchResponse';
import { LoadingProgressCard } from './LoadingProgressCard';

// AppSync rejects very large mutation arguments; above this the payload is
// staged in S3 and only a reference is sent (mirrors FalseNegatives).
const PAYLOAD_SIZE_THRESHOLD = 200_000;

type LaunchHandler = {
  execute: (
    onProgress: (msg: string) => void,
    onLaunchConfirmed: () => void,
  ) => Promise<void>;
};

type CategoryOption = { id: string; name: string };

// Per-query load progress so the user sees each parallel fetch advance
// independently rather than a single opaque "Loading annotations".
type LoadStatus = {
  categories: number;
  categoriesDone: boolean;
  annotations: number;
  annotationsDone: boolean;
  images: number;
  imagesDone: boolean;
};

const INITIAL_LOAD_STATUS: LoadStatus = {
  categories: 0,
  categoriesDone: false,
  annotations: 0,
  annotationsDone: false,
  images: 0,
  imagesDone: false,
};

type AnnotationRow = {
  id: string;
  categoryId: string;
  imageId: string;
  x: number;
  y: number;
  objectId: string | null;
  oov: boolean | null;
};

// Keep launch-time grouping and completion inputs aligned with the harness.
type ProjectImage = Pick<
  ImageType,
  | 'id'
  | 'width'
  | 'height'
  | 'transectId'
  | 'timestamp'
  | 'originalPath'
  | 'boundaryStatus'
  | 'latitude'
  | 'longitude'
  | 'cameraId'
>;

type ProjectImages = {
  images: ProjectImage[];
  neighbours: ImageNeighbourType[];
};

export default function IndividualId({
  project,
  annotationSet,
  launching,
  setLaunchDisabled,
  setIndividualIdLaunchHandler,
  hidden = false,
}: {
  project: Schema['Project']['type'];
  annotationSet: Schema['AnnotationSet']['type'];
  launching: boolean;
  hidden?: boolean;
  setLaunchDisabled: React.Dispatch<React.SetStateAction<boolean>>;
  setIndividualIdLaunchHandler: React.Dispatch<
    React.SetStateAction<LaunchHandler | null>
  >;
}) {
  const { client } = useContext(GlobalContext)!;
  const { user } = useContext(UserContext)!;

  const [categories, setCategories] = useState<CategoryOption[]>([]);
  const [allAnnotations, setAllAnnotations] = useState<AnnotationRow[]>([]);
  const [projectImages, setProjectImages] = useState<ProjectImages>({
    images: [],
    neighbours: [],
  });
  const [loading, setLoading] = useState(true);
  const [loadStatus, setLoadStatus] = useState<LoadStatus>(INITIAL_LOAD_STATUS);
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('');
  // Existing or detected transects with linking work; null until checked.
  const [incompleteTransectIds, setIncompleteTransectIds] = useState<
    string[] | null
  >(null);
  const [analyzing, setAnalyzing] = useState(false);

  // Categories that actually have annotations, with per-category image counts.
  const availableCategories = useMemo(() => {
    const byCat = new Map<string, Set<string>>();
    for (const a of allAnnotations) {
      let set = byCat.get(a.categoryId);
      if (!set) {
        set = new Set();
        byCat.set(a.categoryId, set);
      }
      set.add(a.imageId);
    }
    return categories
      .filter((c) => byCat.has(c.id))
      .map((c) => ({ ...c, imageCount: byCat.get(c.id)!.size }));
  }, [categories, allAnnotations]);

  const selectedImageIds = useMemo(() => {
    if (!selectedCategoryId) return [];
    const ids = new Set<string>();
    for (const a of allAnnotations) {
      if (a.categoryId === selectedCategoryId) ids.add(a.imageId);
    }
    return Array.from(ids);
  }, [allAnnotations, selectedCategoryId]);

  // Project images keyed by id, plus the transect grouping and the de-duped,
  // skip-filtered neighbour list — the inputs the harness's completion logic
  // needs. Derived once from the project image load; category-independent.
  const { imagesById, imageIdsByTransect, transectsExist, rawNeighbours } =
    useMemo(() => {
      const byId: Record<string, ImageType> = {};
      for (const img of projectImages.images) {
        byId[img.id] = img as unknown as ImageType;
      }
      const { groups, transectsExist } = groupLaunchImages(
        projectImages.images,
      );
      return {
        imagesById: byId,
        imageIdsByTransect: groups,
        transectsExist,
        rawNeighbours: projectImages.neighbours.filter((n) => !n.skipped),
      };
    }, [projectImages]);

  // Recompute which transects still have work whenever the label changes.
  // Deferred to a macrotask so the "Checking…" status can paint before the
  // (potentially heavy) Munkres sweep blocks the thread.
  useEffect(() => {
    if (loading || !selectedCategoryId) {
      setIncompleteTransectIds(null);
      setAnalyzing(false);
      return;
    }
    setAnalyzing(true);
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      // Deliberately unfiltered by category: direct-pair evaluation filters
      // internally, and the reunion search needs every annotation so chain
      // membership matches what the harness sees at runtime.
      const annotationsByImage: Record<string, AnnotationType[]> = {};
      for (const a of allAnnotations) {
        (annotationsByImage[a.imageId] ??= []).push(
          a as unknown as AnnotationType,
        );
      }
      const ids = findIncompleteTransectIds({
        imagesById,
        imageIdsByTransect,
        rawNeighbours,
        annotationsByImage,
        categoryId: selectedCategoryId,
      });
      if (cancelled) return;
      setIncompleteTransectIds(ids);
      setAnalyzing(false);
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    loading,
    selectedCategoryId,
    allAnnotations,
    imagesById,
    imageIdsByTransect,
    rawNeighbours,
  ]);

  // No transect has outstanding work for this label — launching would create
  // a job whose every transect is already done.
  const noWork =
    !analyzing &&
    incompleteTransectIds !== null &&
    incompleteTransectIds.length === 0;

  useEffect(() => {
    let mounted = true;
    async function loadData() {
      setLoading(true);
      setLoadStatus(INITIAL_LOAD_STATUS);
      try {
        const catsPromise = fetchAllPaginatedResults(
          client.models.Category.categoriesByAnnotationSetId,
          {
            annotationSetId: annotationSet.id,
            selectionSet: ['id', 'name'] as const,
          },
          (count) => {
            if (mounted) setLoadStatus((s) => ({ ...s, categories: count }));
          },
        ).then((r) => {
          if (mounted)
            setLoadStatus((s) => ({
              ...s,
              categories: r.length,
              categoriesDone: true,
            }));
          return r;
        });

        const annotationsPromise = fetchSetAnnotations(
          client,
          annotationSet.id,
          (count) => {
            if (mounted) setLoadStatus((s) => ({ ...s, annotations: count }));
          },
        ).then((r) => {
          if (mounted)
            setLoadStatus((s) => ({
              ...s,
              annotations: r.length,
              annotationsDone: true,
            }));
          return r;
        });

        const imagesPromise = fetchProjectImages(
          client,
          project.id,
          (count) => {
            if (mounted) setLoadStatus((s) => ({ ...s, images: count }));
          },
        ).then((r) => {
          if (mounted)
            setLoadStatus((s) => ({
              ...s,
              images: r.images.length,
              imagesDone: true,
            }));
          return r;
        });

        const [cats, annotations, images] = await Promise.all([
          catsPromise,
          annotationsPromise,
          imagesPromise,
        ]);
        if (!mounted) return;
        setCategories(
          cats
            .filter((c) => !isFalsePositiveName(c.name))
            .map((c) => ({ id: c.id, name: c.name })),
        );
        setAllAnnotations(annotations);
        setProjectImages(images);
      } catch (err) {
        console.error('Failed to load Individual ID data', err);
      }
      if (mounted) setLoading(false);
    }
    loadData();
    return () => {
      mounted = false;
    };
  }, [client, annotationSet.id, project.id]);

  useEffect(() => {
    setLaunchDisabled(
      loading || analyzing || !selectedCategoryId || launching || noWork,
    );
  }, [
    loading,
    analyzing,
    selectedCategoryId,
    launching,
    noWork,
    setLaunchDisabled,
  ]);

  const [jobName, setJobName] = useState('');
  const jobNameRef = useRef(jobName);
  jobNameRef.current = jobName;
  const selectedCategoryIdRef = useRef(selectedCategoryId);
  const selectedImageIdsRef = useRef(selectedImageIds);
  const transectsExistRef = useRef(transectsExist);
  const imageIdsByTransectRef = useRef(imageIdsByTransect);
  const incompleteTransectIdsRef = useRef(incompleteTransectIds);
  useEffect(() => {
    selectedCategoryIdRef.current = selectedCategoryId;
  }, [selectedCategoryId]);
  useEffect(() => {
    selectedImageIdsRef.current = selectedImageIds;
  }, [selectedImageIds]);
  useEffect(() => {
    transectsExistRef.current = transectsExist;
  }, [transectsExist]);
  useEffect(() => {
    imageIdsByTransectRef.current = imageIdsByTransect;
  }, [imageIdsByTransect]);
  useEffect(() => {
    incompleteTransectIdsRef.current = incompleteTransectIds;
  }, [incompleteTransectIds]);

  useEffect(() => {
    setIndividualIdLaunchHandler({
      execute: async (
        onProgress: (msg: string) => void,
        onLaunchConfirmed: () => void,
      ) => {
        const categoryId = selectedCategoryIdRef.current;
        if (!categoryId) {
          onProgress('No label selected.');
          return;
        }

        const incomplete = incompleteTransectIdsRef.current;
        if (incomplete === null) {
          onProgress('Still checking which transects need linking.');
          return;
        }
        if (incomplete.length === 0) {
          onProgress(
            'All transects for this label are already complete — nothing to launch.',
          );
          return;
        }

        onLaunchConfirmed();
        onProgress('Launching ChainLinker...');

        const categoryName =
          categories.find((c) => c.id === categoryId)?.name ?? undefined;
        const payload: Record<string, unknown> = {
          projectId: project.id,
          annotationSetId: annotationSet.id,
          categoryId,
          categoryName,
          queueName: jobNameRef.current.trim() || undefined,
          annotatedImageIds: selectedImageIdsRef.current,
          ...(hidden ? { hidden: true } : {}),
        };
        Object.assign(
          payload,
          launchSelection(
            incomplete,
            imageIdsByTransectRef.current,
            selectedImageIdsRef.current,
            transectsExistRef.current,
          ),
        );

        onProgress('Submitting ChainLinker request...');
        await sendLaunchIndividualIdRequest(client, payload);
        onProgress('ChainLinker launch submitted');

        await logAdminAction(
          client,
          user.userId,
          `Launched ${hidden ? 'admin-only ' : ''}ChainLinker for label "${categoryName ?? categoryId}" in annotation set "${annotationSet.name}"`,
          project.id,
          (project as any).organizationId,
        ).catch(console.error);
      },
    });
    return () => {
      setIndividualIdLaunchHandler(null);
    };
  }, [
    annotationSet.id,
    annotationSet.name,
    categories,
    client,
    hidden,
    project.id,
    setIndividualIdLaunchHandler,
    user.userId,
  ]);

  const selectedCategory = availableCategories.find(
    (c) => c.id === selectedCategoryId,
  );

  const outstanding = incompleteTransectIds?.length ?? null;
  useLaunchLabel(
    outstanding ? `Launch ${plural(outstanding, 'transect')}` : null,
    !loading && availableCategories.length === 0
      ? 'There are no annotations to link yet'
      : noWork
        ? 'Every transect for this label is already linked'
        : undefined,
  );

  return (
    <div className='flex flex-col gap-4 p-4'>
      {loading ? (
        <LoadingProgressCard
          title='Loading annotations and images...'
          rows={[
            {
              label: 'Labels',
              count: loadStatus.categories,
              done: loadStatus.categoriesDone,
            },
            {
              label: 'Annotations',
              count: loadStatus.annotations,
              done: loadStatus.annotationsDone,
            },
            {
              label: 'Images and neighbours',
              count: loadStatus.images,
              done: loadStatus.imagesDone,
            },
          ]}
        />
      ) : availableCategories.length === 0 ? (
        <Banner tone='warning'>
          This annotation set has no annotations to link yet.
        </Banner>
      ) : (
        <>
          <div>
            <Label htmlFor='ii-category' className='mb-1'>
              Label to link across images
            </Label>
            <NativeSelect
              id='ii-category'
              value={selectedCategoryId}
              onChange={(e) => setSelectedCategoryId(e.target.value)}
              disabled={launching}
            >
              <option value=''>Select a label...</option>
              {availableCategories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
            </NativeSelect>
          </div>

          {selectedCategoryId &&
            selectedCategory &&
            (noWork ? (
              <Banner tone='info'>
                Every transect with {selectedCategory.name} annotations is
                already linked.
              </Banner>
            ) : analyzing ? (
              <LaunchSummary value='…'>
                checking which transects still need linking
                <br />
                {plural(selectedCategory.imageCount, 'image')} with{' '}
                {selectedCategory.name}
              </LaunchSummary>
            ) : outstanding !== null ? (
              <LaunchSummary value={outstanding.toLocaleString()}>
                {outstanding === 1
                  ? 'transect still needs'
                  : 'transects still need'}{' '}
                linking
                <br />
                {plural(selectedCategory.imageCount, 'image')} with{' '}
                {selectedCategory.name}
              </LaunchSummary>
            ) : (
              <LaunchSummary
                value={selectedCategory.imageCount.toLocaleString()}
              >
                {selectedCategory.imageCount === 1 ? 'image' : 'images'} with{' '}
                {selectedCategory.name}
                <br />
                Their transects become ChainLinker jobs once tiling finishes.
              </LaunchSummary>
            ))}
          <AdvancedOptions disabled={launching}>
            <SettingRow label='Job name' hint='Shown on the Jobs page'>
              <Input
                type='text'
                aria-label='Job name'
                placeholder={selectedCategory?.name || 'ChainLinker'}
                value={jobName}
                onChange={(e) => setJobName(e.target.value)}
                disabled={launching}
              />
            </SettingRow>
          </AdvancedOptions>
        </>
      )}
    </div>
  );
}

async function fetchSetAnnotations(
  client: DataClient,
  annotationSetId: string,
  onProgress?: (count: number) => void,
): Promise<AnnotationRow[]> {
  const rows = await loadRows(
    client,
    'annotationsByAnnotationSetId',
    annotationSetId,
    ['categoryId', 'imageId', 'x', 'y', 'objectId', 'oov'],
    { onProgress },
  );
  return rows.flatMap((row) =>
    row.categoryId && row.imageId && row.x !== null && row.y !== null
      ? [
          {
            id: row.id,
            categoryId: row.categoryId,
            imageId: row.imageId,
            x: row.x,
            y: row.y,
            objectId: row.objectId,
            oov: row.oov,
          },
        ]
      : [],
  );
}

async function fetchProjectImages(
  client: DataClient,
  projectId: string,
  onProgress?: (count: number) => void,
): Promise<ProjectImages> {
  const images = await loadProjectImages(
    client,
    projectId,
    [
      'width',
      'height',
      'transectId',
      'timestamp',
      'originalPath',
      'boundaryStatus',
      'latitude',
      'longitude',
      'cameraId',
    ],
    { onProgress },
  );
  const neighbours = await loadProjectNeighbours(
    client,
    projectId,
    new Set(images.map((image) => image.id)),
  );
  return {
    images: images as ProjectImage[],
    neighbours: neighbours as unknown as ImageNeighbourType[],
  };
}

async function sendLaunchIndividualIdRequest(
  client: DataClient,
  payload: Record<string, unknown>,
) {
  const payloadStr = JSON.stringify(payload);
  let requestPayload: string;

  if (payloadStr.length > PAYLOAD_SIZE_THRESHOLD) {
    const s3Key = await uploadWorkflowFile(
      'launch-payload',
      String(payload.projectId),
      payloadStr,
    );
    requestPayload = JSON.stringify({ payloadS3Key: s3Key });
  } else {
    requestPayload = payloadStr;
  }

  try {
    const result = await (client as any).mutations.launchIndividualId(
      { request: requestPayload },
      { retry: false },
    );
    parseLaunchResponse(result, 'ChainLinker launch failed');
  } catch (error: any) {
    if (shouldIgnoreLaunchError(error)) {
      console.warn('Ignoring launch lambda timeout response', error);
      return;
    }
    throw error;
  }
}

function shouldIgnoreLaunchError(error: any): boolean {
  const messages: string[] = [];
  if (error?.message) messages.push(String(error.message));
  if (Array.isArray(error?.errors)) {
    for (const err of error.errors) {
      if (err?.message) messages.push(String(err.message));
    }
  }
  return messages.some((msg) =>
    /timed out|timeout|Task timed out|socket hang up/i.test(msg),
  );
}
