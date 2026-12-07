import { Button } from '@/components/ui/button';
import { buttonVariants } from '@/components/ui/button-variants';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { GlobalContext, TestingContext, UserContext } from '../Context';
import { Body, Footer, Header, Modal, Title } from '../Modal';
import { type FetcherType, type TaskPayload, TaskBuffer } from '../TaskBuffer';
import { fetchAllPaginatedResults } from '../utils';
import LightLocationView from './LightLocationView';
import ProjectContext from './ProjectContext';

type Props = {
  show: boolean;
  preset: { id: string; name: string };
  surveyId: string;
};

type LocationReferenceTask = TaskPayload & {
  id: string;
  message_id: string;
  location: { id: string; annotationSetId: string };
};

export default function EditLocationsModal({ show, preset, surveyId }: Props) {
  const { client, showModal } = useContext(GlobalContext)!;
  const { currentAnnoCount, setCurrentAnnoCount } = useContext(UserContext)!;
  const { organizationId } = useContext(TestingContext)!;
  const locationsRef = useRef<
    { testPresetId: string; locationId: string; annotationSetId: string }[]
  >([]);
  const locationIndexRef = useRef<number>(0);
  const [locations, setLocations] = useState<
    {
      testPresetId: string;
      locationId: string;
      annotationSetId: string;
    }[]
  >([]);
  const [index, setIndex] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadedCount, setLoadedCount] = useState(0);
  const [selectedLabel, setSelectedLabel] = useState<string>('');
  const [maxAnnotations, setMaxAnnotations] = useState<number | ''>('');
  const [pendingLabel, setPendingLabel] = useState<string>('');
  const [pendingMaxAnnotations, setPendingMaxAnnotations] = useState<
    number | ''
  >('');
  const [removing, setRemoving] = useState(false);
  // Remounts the buffer after a removal so it pages over the shortened list.
  const [bufferKey, setBufferKey] = useState(0);
  const [poolCategories, setPoolCategories] = useState<
    { id: string; name: string }[]
  >([]);
  const [labelsFailed, setLabelsFailed] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const refreshIdRef = useRef(0);
  const currentLocation = useRef<{
    locationId: string;
    annotationSetId: string;
  } | null>(null);

  const fetcher: FetcherType<LocationReferenceTask> = useCallback(async () => {
    const loc = locationsRef.current[locationIndexRef.current];
    if (!loc) return null as unknown as LocationReferenceTask;
    locationIndexRef.current = locationIndexRef.current + 1;
    const id = crypto.randomUUID();
    return {
      id,
      message_id: id,
      location: {
        id: loc.locationId,
        annotationSetId: loc.annotationSetId,
      },
    };
  }, []);

  // Sets in one pool each have their own categories, so a label matches by name.
  const labelNames = [...new Set(poolCategories.map((c) => c.name))].sort(
    (a, b) => a.localeCompare(b),
  );

  const applyFilters = useCallback(() => {
    setSelectedLabel(pendingLabel);
    setMaxAnnotations(pendingMaxAnnotations || '');
  }, [pendingLabel, pendingMaxAnnotations]);

  const refreshLocations = useCallback(async () => {
    const refreshId = ++refreshIdRef.current;
    const stale = () => refreshId !== refreshIdRef.current;
    const filtering =
      !!selectedLabel || (maxAnnotations !== '' && maxAnnotations != null);
    const publish = (locs: typeof locations) => {
      if (stale()) return;
      locationsRef.current = locs;
      setLocations(locs);
      locationIndexRef.current = 0;
      setIndex(0);
      setLoading(false);
    };
    setLoading(true);
    setLoadFailed(false);
    setLoadedCount(0);
    setLabelsFailed(false);
    try {
      // @ts-ignore: fetchAllPaginatedResults generic inference too complex here
      const baseLocs = (await (fetchAllPaginatedResults as any)(
        // @ts-ignore: complex union types from generated client
        (client as any).models.TestPresetLocation.locationsByTestPresetId,
        {
          testPresetId: preset.id,
          selectionSet: [
            'testPresetId',
            'locationId',
            'annotationSetId',
            ...(filtering
              ? [
                  'location.imageId',
                  'location.width',
                  'location.height',
                  'location.x',
                  'location.y',
                ]
              : []),
          ],
          limit: 10000,
        } as any,
      )) as any[];
      const poolLocs = baseLocs.map((l) => ({
        testPresetId: l.testPresetId as string,
        locationId: l.locationId as string,
        annotationSetId: l.annotationSetId as string,
      }));
      const setIds = [
        ...new Set(baseLocs.map((l) => l.annotationSetId as string)),
      ];
      const categoriesLoad = Promise.all(
        setIds.map((annotationSetId) =>
          fetchAllPaginatedResults(
            // @ts-ignore: complex union types from generated client
            (client as any).models.Category.categoriesByAnnotationSetId,
            {
              annotationSetId,
              selectionSet: ['id', 'name'] as const,
            },
          ).then(
            (cats) => cats as any[],
            () => null,
          ),
        ),
      ).then((perSet) => {
        const categories = perSet
          .flatMap((cats) => cats ?? [])
          .map((c) => ({ id: c.id as string, name: c.name as string }));
        const complete = perSet.every((cats) => cats !== null);
        if (!stale()) {
          setPoolCategories(categories);
          setLabelsFailed(!complete);
        }
        return { categories, complete };
      });

      if (!filtering) {
        publish(poolLocs);
        return;
      }

      let selectedCategoryIds: string[] = [];
      if (selectedLabel) {
        const { categories, complete } = await categoriesLoad;
        if (!complete) {
          publish([]);
          return;
        }
        selectedCategoryIds = categories
          .filter((c) => c.name === selectedLabel)
          .map((c) => c.id);
      }

      // One annotation fetch per image; workers stop once the refresh is stale.
      const imageKey = (loc: any) =>
        `${loc.location.imageId}:${loc.annotationSetId}`;
      const valid = baseLocs.map(
        (loc) =>
          !!loc.location?.imageId &&
          loc.location.width != null &&
          loc.location.height != null,
      );
      const jobs = new Map<string, { imageId: string; setId: string }>();
      baseLocs.forEach((loc, i) => {
        if (valid[i])
          jobs.set(imageKey(loc), {
            imageId: loc.location.imageId,
            setId: loc.annotationSetId,
          });
      });
      const queue = [...jobs];
      const annotations = new Map<string, any[] | null>();
      await Promise.all(
        Array.from({ length: 10 }, async () => {
          for (let job = queue.shift(); job && !stale(); job = queue.shift()) {
            const [key, { imageId, setId }] = job;
            const anns = await (fetchAllPaginatedResults as any)(
              // @ts-ignore complex union types from generated client
              (client as any).models.Annotation.annotationsByImageIdAndSetId,
              {
                imageId,
                setId: { eq: setId },
                selectionSet: ['x', 'y', 'categoryId'] as const,
              } as any,
            ).catch(() => null);
            annotations.set(key, anns);
            if (!stale()) setLoadedCount((c) => c + 1);
          }
        }),
      );
      if (stale()) return;

      const limit = maxAnnotations === '' ? null : Number(maxAnnotations);
      const filtered = poolLocs.filter((_, i) => {
        if (!valid[i]) return false;
        const { location } = baseLocs[i];
        const anns = annotations.get(imageKey(baseLocs[i]));
        if (!anns) return false;
        const minX = location.x - location.width / 2;
        const minY = location.y - location.height / 2;
        const maxX = location.x + location.width / 2;
        const maxY = location.y + location.height / 2;
        const inside = anns.filter(
          (a: any) => a.x >= minX && a.y >= minY && a.x <= maxX && a.y <= maxY,
        );
        if (
          selectedLabel &&
          !inside.some((a: any) => selectedCategoryIds.includes(a.categoryId))
        )
          return false;
        return limit == null || inside.length <= limit;
      });
      publish(filtered);
    } catch (error) {
      console.error('Failed to load preset locations', error);
      if (stale()) return;
      publish([]);
      setLoadFailed(true);
    }
  }, [client, preset.id, selectedLabel, maxAnnotations]);

  useEffect(() => {
    if (show) refreshLocations();
    else {
      refreshIdRef.current++;
      setLocations([]);
      setIndex(0);
    }
  }, [show, preset.id, refreshLocations]);

  useEffect(
    () => () => {
      refreshIdRef.current++;
    },
    [],
  );

  useEffect(() => {
    if (show) {
      setPendingLabel(selectedLabel);
      setPendingMaxAnnotations(maxAnnotations);
    }
  }, [show]);

  useEffect(() => {
    if (locations.length > 0) {
      const loc = locations[index];
      currentLocation.current = {
        locationId: loc.locationId,
        annotationSetId: loc.annotationSetId,
      };
    } else {
      currentLocation.current = null;
    }
  }, [index, locations]);

  const filtered = !!selectedLabel || maxAnnotations !== '';

  async function handleRemove() {
    const loc = locations[index];
    if (!loc) return;
    setRemoving(true);
    await (client as any).models.TestPresetLocation.delete({
      testPresetId: preset.id,
      locationId: loc.locationId,
      annotationSetId: loc.annotationSetId,
    } as any);
    const remaining = locations.filter((_, i) => i !== index);
    locationsRef.current = remaining;
    locationIndexRef.current = 0;
    setLocations(remaining);
    setIndex(Math.max(0, Math.min(index, remaining.length - 1)));
    setBufferKey((key) => key + 1);
    setRemoving(false);
  }

  async function saveAnnotations(cLocation: {
    locationId: string;
    annotationSetId: string;
  }) {
    // @ts-ignore selectionSet typing is complex in client
    const { data: location } = await (client as any).models.Location.get({
      id: cLocation.locationId,
      selectionSet: ['imageId', 'width', 'height', 'x', 'y'] as const,
    } as any);
    if (!location) return;

    // @ts-ignore complex union types from generated client
    const annotations = (await (fetchAllPaginatedResults as any)(
      // @ts-ignore complex union types from generated client
      (client as any).models.Annotation.annotationsByImageIdAndSetId,
      {
        imageId: location.imageId,
        setId: { eq: cLocation.annotationSetId },
        selectionSet: ['categoryId', 'x', 'y'] as const,
      } as any,
    )) as any[];

    const boundsxy: [number, number][] = [
      [location.x - location.width / 2, location.y - location.height / 2],
      [location.x + location.width / 2, location.y + location.height / 2],
    ];

    const annotationCounts: Record<string, number> = {};
    for (const annotation of annotations as any[]) {
      const isWithin =
        annotation.x >= boundsxy[0][0] &&
        annotation.y >= boundsxy[0][1] &&
        annotation.x <= boundsxy[1][0] &&
        annotation.y <= boundsxy[1][1];

      if (isWithin) {
        annotationCounts[annotation.categoryId] =
          (annotationCounts[annotation.categoryId] || 0) + 1;
      }
    }

    for (const [categoryId, count] of Object.entries(annotationCounts)) {
      // @ts-ignore complex union types from generated client
      const { data: locationAnnotationCount } = await (
        client as any
      ).models.LocationAnnotationCount.get({
        locationId: cLocation.locationId,
        categoryId,
        annotationSetId: cLocation.annotationSetId,
      } as any);

      if (locationAnnotationCount) {
        await (client as any).models.LocationAnnotationCount.update({
          locationId: cLocation.locationId,
          categoryId,
          annotationSetId: cLocation.annotationSetId,
          count,
        } as any);
      } else {
        await (client as any).models.LocationAnnotationCount.create({
          locationId: cLocation.locationId,
          categoryId,
          annotationSetId: cLocation.annotationSetId,
          count,
          group: organizationId,
        } as any);
      }
    }

    setCurrentAnnoCount({});
  }

  useEffect(() => {
    if (Object.keys(currentAnnoCount).length > 0 && currentLocation.current) {
      saveAnnotations(currentLocation.current);
    }
  }, [currentAnnoCount]);

  return (
    <ProjectContext surveyId={surveyId}>
      <Modal show={show} strict={true}>
        <Header>
          <Title>Edit Locations for {preset.name}</Title>
        </Header>
        <Body>
          <div
            className='flex flex-col gap-4 px-4 pt-0 pb-4'
            style={{ height: '75vh' }}
          >
            <div className='flex h-full flex-row gap-4'>
              {/* Left controls column */}
              <div
                className='mt-4 flex flex-col gap-4 border-r border-dark pe-4'
                style={{ width: '360px', maxWidth: '40%', overflowY: 'auto' }}
              >
                <div className='flex flex-col gap-3 border border-white/15 bg-white/[0.07] p-3'>
                  <div>
                    <Label className='mb-1'>Label</Label>
                    <NativeSelect
                      value={pendingLabel}
                      onChange={(e) => setPendingLabel(e.target.value)}
                    >
                      <option value=''>All labels</option>
                      {labelNames.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </NativeSelect>
                    {labelsFailed && (
                      <span className='text-xs text-danger'>
                        Some labels could not be loaded. Close and reopen to try
                        again.
                      </span>
                    )}
                  </div>
                  <div>
                    <Label className='mb-1'>Max annotations</Label>
                    <Input
                      type='number'
                      min={0}
                      placeholder='No limit'
                      value={pendingMaxAnnotations}
                      onChange={(e) =>
                        setPendingMaxAnnotations(
                          e.target.value === ''
                            ? ''
                            : Number(e.target.value) || '',
                        )
                      }
                    />
                  </div>
                  <Button
                    variant='primary'
                    onClick={applyFilters}
                    disabled={loading}
                  >
                    Apply filter
                  </Button>
                  {filtered && (
                    <Button
                      variant='ghost'
                      disabled={loading}
                      onClick={() => {
                        setPendingLabel('');
                        setPendingMaxAnnotations('');
                        setSelectedLabel('');
                        setMaxAnnotations('');
                      }}
                    >
                      Clear filters
                    </Button>
                  )}
                </div>
              </div>

              {/* Right image column */}
              <div className='flex h-full w-full grow flex-col'>
                {loading ? (
                  <p className='mt-4 flex items-center gap-2 p-2'>
                    <Spinner animation='border' size='sm' /> {loadedCount}{' '}
                    images checked
                  </p>
                ) : locations.length === 0 ? (
                  <p className='mt-4 p-2 text-muted-foreground'>
                    {loadFailed
                      ? 'Locations could not be loaded. Close and reopen to try again.'
                      : labelsFailed && selectedLabel
                        ? 'Labels could not be loaded. Close and reopen to try again.'
                        : filtered
                          ? 'No locations match these filters.'
                          : 'No locations in this preset.'}
                  </p>
                ) : (
                  <>
                    <div className='mt-4 h-full w-full'>
                      <TaskBuffer
                        key={bufferKey}
                        index={index}
                        setIndex={setIndex}
                        fetcher={fetcher}
                        preloadN={5}
                        historyN={5}
                        renderTask={(task) => (
                          <LightLocationView
                            {...task}
                            location={task.location}
                          />
                        )}
                      />
                    </div>
                    <div className='flex w-full flex-col gap-2 pt-4'>
                      {locations[index] && (
                        <a
                          className={buttonVariants({
                            variant: 'outline-info',
                          })}
                          target='_blank'
                          href={`/surveys/${surveyId}/location/${locations[index].locationId}/${locations[index].annotationSetId}`}
                        >
                          Edit Location
                        </a>
                      )}
                      <Button
                        variant='danger'
                        onClick={handleRemove}
                        disabled={removing}
                      >
                        {removing ? 'Removing...' : 'Remove from pool'}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        </Body>
        <Footer>
          <Button
            variant='ghost'
            className='mr-auto'
            onClick={() => showModal(null)}
          >
            Close
          </Button>
        </Footer>
      </Modal>
    </ProjectContext>
  );
}
