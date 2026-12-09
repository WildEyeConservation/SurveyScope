import type { DataClient } from '../../amplify/shared/data-schema.generated';
import {
  createStratumAssigner,
  flatToRing,
  isOnEffort,
  type BoundaryStatus,
} from '../../shared/boundaryStatus';
import type {
  HerdAnnotation,
  HerdCamera,
  HerdCandidate,
  HerdImage,
  Sighting,
} from '../../shared/herdLinking';
import { outsideBoundaryFields } from '../annotationBoundary';
import { crossTransectFields } from '../crossTransect';
import { isFalsePositiveName } from '../falsePositiveCategory';
import { loadProjectImages } from '../projectImages';
import { loadRows } from '../rowChunks';
import { fetchAllPaginatedResults } from '../utils';

export type HerdLinkInputs = {
  categories: { id: string; name: string }[];
  annotations: HerdAnnotation[];
  images: HerdImage[];
  cameras: HerdCamera[];
  excludedImageIds: Set<string>;
  stratumOf?: (latitude: number, longitude: number) => string | null;
  existing: ExistingCandidate[];
  activeCategoryIds: Set<string>;
};

export type ExistingCandidate = {
  status: string | null;
  jobActive: boolean;
  earlierAnnotationIds: string[];
  laterAnnotationIds: string[];
};

export type CandidateRecord = {
  id: string;
  jobId: string;
  projectId: string;
  annotationSetId: string;
  categoryId: string;
  earlierTransectId: string;
  laterTransectId: string;
  earlierAnnotationIds: string[];
  laterAnnotationIds: string[];
  earlierImageId: string;
  laterImageId: string;
  earlierCount: number | null;
  laterCount: number | null;
  order: number | null;
  status: string | null;
  assignedUserId: string | null;
  assignedAt: string | null;
  herdId: string | null;
  absorbedHerdId: string | null;
};

type Fields = Record<string, unknown>;
type Result<T> = Promise<{ data: T | null }>;
type ListResult<T> = Promise<{ data: T[]; nextToken?: string | null }>;
type HerdRecord = {
  id: string;
  mainTransectId: string;
  mergedIntoHerdId?: string | null;
};
type JobRecord = {
  id: string;
  name: string;
  status: string | null;
  annotationSetId: string;
  categoryId: string;
  totalCandidates: number | null;
  createdAt?: string;
};
export type HerdState = {
  id: string;
  objectId?: string | null;
  herdId?: string | null;
  crossTransect?: boolean | null;
};

type HerdModels = {
  Herd: {
    create(input: Fields): Result<HerdRecord>;
    get(input: { id: string }): Result<HerdRecord>;
    update(input: Fields): Result<HerdRecord>;
    delete(input: { id: string }): Result<HerdRecord>;
  };
  HerdLinkJob: {
    create(input: Fields): Result<JobRecord>;
    get(input: { id: string }): Result<JobRecord>;
    update(input: Fields): Result<JobRecord>;
    herdLinkJobsByProjectId(
      input: Fields,
      options?: Fields,
    ): ListResult<JobRecord>;
  };
  HerdLinkCandidate: {
    create(input: Fields): Result<CandidateRecord>;
    get(input: { id: string }): Result<CandidateRecord>;
    update(input: Fields): Result<CandidateRecord>;
    herdLinkCandidatesByJobId(
      input: Fields,
      options?: Fields,
    ): ListResult<CandidateRecord>;
    herdLinkCandidatesByAnnotationSetId(
      input: Fields,
      options?: Fields,
    ): ListResult<CandidateRecord>;
  };
  Annotation: {
    get(input: { id: string }, options?: Fields): Result<HerdState>;
    update(input: Fields): Result<HerdState>;
    annotationsByHerdId(input: Fields, options?: Fields): ListResult<HerdState>;
    annotationsByObjectId(
      input: Fields,
      options?: Fields,
    ): ListResult<{ id: string; outsideBoundary?: boolean | null }>;
  };
};

export const herdModels = (client: DataClient) =>
  client.models as unknown as HerdModels;

export async function loadHerdLinkInputs(
  client: DataClient,
  projectId: string,
  annotationSetId: string,
  onProgress?: (step: string) => void,
): Promise<HerdLinkInputs> {
  onProgress?.('annotations');
  const [
    categories,
    annotations,
    images,
    cameras,
    transects,
    strata,
    decisions,
  ] = await Promise.all([
    fetchAllPaginatedResults(
      client.models.Category.categoriesByAnnotationSetId,
      { annotationSetId, selectionSet: ['id', 'name'] as const },
    ),
    loadRows(client, 'annotationsByAnnotationSetId', annotationSetId, [
      'categoryId',
      'imageId',
      'x',
      'y',
      'objectId',
      'source',
      ...outsideBoundaryFields<'outsideBoundary'>(),
      ...crossTransectFields<'crossTransect'>(),
    ]),
    loadProjectImages(client, projectId, [
      'transectId',
      'cameraId',
      'timestamp',
      'latitude',
      'longitude',
      'altitude_agl',
      'width',
      'height',
      'boundaryStatus',
    ]),
    fetchAllPaginatedResults(client.models.Camera.camerasByProjectId, {
      projectId,
      selectionSet: [
        'id',
        'name',
        'focalLengthMm',
        'sensorWidthMm',
        'tiltDegrees',
      ] as const,
    }),
    fetchAllPaginatedResults(client.models.Transect.transectsByProjectId, {
      projectId,
      selectionSet: ['id', 'stratumId'] as const,
    }),
    fetchAllPaginatedResults(client.models.Stratum.strataByProjectId, {
      projectId,
      selectionSet: ['id', 'offEffort', 'coordinates'] as const,
    }),
    loadDecisions(client, projectId, annotationSetId),
  ]);

  const offEffortStrata = new Set(
    strata.filter((s) => s.offEffort).map((s) => s.id),
  );
  const onEffort = strata.filter((s) => !s.offEffort);
  const assignStratum = createStratumAssigner(
    onEffort.map((s) => flatToRing(s.coordinates)),
  );
  const offEffortTransects = new Set(
    transects.filter((t) => offEffortStrata.has(t.stratumId)).map((t) => t.id),
  );
  const excludedImageIds = new Set(
    images
      .filter(
        (image) =>
          !isOnEffort(image.boundaryStatus as BoundaryStatus | null) ||
          offEffortTransects.has(image.transectId ?? ''),
      )
      .map((image) => image.id),
  );

  const fpCategoryIds = new Set(
    categories.filter((c) => isFalsePositiveName(c.name)).map((c) => c.id),
  );
  return {
    categories: categories
      .filter((c) => !fpCategoryIds.has(c.id))
      .map((c) => ({ id: c.id, name: c.name })),
    annotations: annotations.flatMap((a) =>
      a.categoryId &&
      !fpCategoryIds.has(a.categoryId) &&
      a.imageId &&
      a.x !== null &&
      a.y !== null
        ? [
            {
              id: a.id,
              imageId: a.imageId,
              categoryId: a.categoryId,
              x: a.x,
              y: a.y,
              objectId: a.objectId,
              source: a.source,
              outsideBoundary: (a as { outsideBoundary?: boolean | null })
                .outsideBoundary,
              crossTransect: (a as { crossTransect?: boolean | null })
                .crossTransect,
            },
          ]
        : [],
    ),
    images: images as HerdImage[],
    cameras,
    excludedImageIds,
    stratumOf: onEffort.length
      ? (latitude, longitude) => {
          const index = assignStratum(latitude, longitude);
          return index === null ? null : onEffort[index].id;
        }
      : undefined,
    ...decisions,
  };
}

export function isOpenJob(job: JobRecord) {
  return (
    job.status === 'active' ||
    (job.status === 'launching' &&
      Date.now() - Date.parse(job.createdAt ?? '') < LAUNCH_TIMEOUT_MS)
  );
}

export async function loadDecisions(
  client: DataClient,
  projectId: string,
  annotationSetId: string,
): Promise<{
  activeCategoryIds: Set<string>;
  existing: ExistingCandidate[];
}> {
  const models = herdModels(client);
  const [jobs, candidates] = await Promise.all([
    fetchAllPaginatedResults(models.HerdLinkJob.herdLinkJobsByProjectId, {
      projectId,
      selectionSet: [
        'id',
        'status',
        'annotationSetId',
        'categoryId',
        'createdAt',
      ],
    }),
    fetchAllPaginatedResults(
      models.HerdLinkCandidate.herdLinkCandidatesByAnnotationSetId,
      {
        annotationSetId,
        selectionSet: [
          'jobId',
          'status',
          'earlierAnnotationIds',
          'laterAnnotationIds',
        ],
      },
    ),
  ]);
  const open = jobs.filter(
    (job) => job.annotationSetId === annotationSetId && isOpenJob(job),
  );
  const openIds = new Set(open.map((job) => job.id));
  return {
    activeCategoryIds: new Set(open.map((job) => job.categoryId)),
    existing: candidates.map((c) => ({
      status: c.status,
      jobActive: openIds.has(c.jobId),
      earlierAnnotationIds: c.earlierAnnotationIds ?? [],
      laterAnnotationIds: c.laterAnnotationIds ?? [],
    })),
  };
}

export function blockedBy(existing: ExistingCandidate[]) {
  const blocking = existing
    .filter(
      (c) =>
        c.status === 'rejected' ||
        (c.jobActive && (c.status === 'pending' || c.status === 'linking')),
    )
    .map((c) => ({
      earlier: new Set(c.earlierAnnotationIds),
      later: new Set(c.laterAnnotationIds),
    }));
  return (earlier: Sighting, later: Sighting) =>
    blocking.some(
      (b) =>
        earlier.primaryIds.some((id) => b.earlier.has(id)) &&
        later.primaryIds.some((id) => b.later.has(id)),
    );
}

// A launch that never finished stops blocking after this long.
const LAUNCH_TIMEOUT_MS = 10 * 60 * 1000;

export async function launchHerdLinkJob(
  client: DataClient,
  input: {
    projectId: string;
    organizationId: string;
    annotationSetId: string;
    categoryId: string;
    name: string;
    candidates: HerdCandidate[];
    hidden?: boolean;
  },
  onProgress?: (message: string) => void,
): Promise<string> {
  if (input.hidden) {
    const { data: project } = await client.models.Project.get(
      { id: input.projectId },
      { selectionSet: ['status'] },
    );
    if (project?.status !== 'active') {
      throw new Error(
        'The survey is busy. Try again once it has finished launching.',
      );
    }
  }
  const models = herdModels(client);
  const { data: job } = await models.HerdLinkJob.create({
    projectId: input.projectId,
    annotationSetId: input.annotationSetId,
    categoryId: input.categoryId,
    name: input.name,
    status: 'launching',
    totalCandidates: input.candidates.length,
    ...(input.hidden ? { hidden: true } : {}),
    group: input.organizationId,
  });
  if (!job?.id) throw new Error('Could not create the Herd Linker job');

  let created = 0;
  try {
    await Promise.all(
      input.candidates.map(async (candidate, order) => {
        await models.HerdLinkCandidate.create({
          jobId: job.id,
          projectId: input.projectId,
          annotationSetId: input.annotationSetId,
          categoryId: input.categoryId,
          earlierTransectId: candidate.earlier.transectId,
          laterTransectId: candidate.later.transectId,
          earlierAnnotationIds: candidate.earlier.annotationIds,
          laterAnnotationIds: candidate.later.annotationIds,
          earlierImageId: candidate.earlier.bestImageId,
          laterImageId: candidate.later.bestImageId,
          earlierCount: candidate.earlier.count,
          laterCount: candidate.later.count,
          order,
          status: 'pending',
          group: input.organizationId,
        });
        created += 1;
        onProgress?.(
          `Creating herds to link (${created} of ${input.candidates.length})...`,
        );
      }),
    );
  } catch (error) {
    await models.HerdLinkJob.update({ id: job.id, status: 'failed' });
    throw error;
  }
  await models.HerdLinkJob.update({ id: job.id, status: 'active' });
  return job.id;
}

export async function loadJobCandidates(
  client: DataClient,
  jobId: string,
): Promise<CandidateRecord[]> {
  const rows = (await fetchAllPaginatedResults(
    herdModels(client).HerdLinkCandidate.herdLinkCandidatesByJobId,
    { jobId },
  )) as CandidateRecord[];
  return rows.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}
