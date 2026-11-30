import { generateClient } from 'aws-amplify/api';
import type { DataClient } from '../../amplify/shared/data-schema.generated';
import { fetchAllPaginatedResults } from '../utils';
import {
  herdModels,
  type CandidateRecord,
  type HerdState,
} from './herdLinkData';

const CLAIM_TIMEOUT_MS = 10 * 60 * 1000;

type TakenReason = 'taken' | 'superseded' | 'interrupted' | 'busy';

export class CandidateTakenError extends Error {
  constructor(readonly reason: TakenReason) {
    super(reason);
  }
}

export function isOpen(candidate: CandidateRecord) {
  return candidate.status === 'pending' || candidate.status === 'linking';
}

export function isClaimedByOther(
  candidate: CandidateRecord,
  userId: string,
  now = Date.now(),
): boolean {
  return (
    !!candidate.assignedUserId &&
    candidate.assignedUserId !== userId &&
    !!candidate.assignedAt &&
    now - Date.parse(candidate.assignedAt) < CLAIM_TIMEOUT_MS
  );
}

export function nextOpenCandidate(
  candidates: CandidateRecord[],
  userId: string,
): CandidateRecord | undefined {
  return candidates.find((c) => isOpen(c) && !isClaimedByOther(c, userId));
}

const conditional = (
  action: string,
  model: string,
  key = 'id',
) => /* GraphQL */ `
  mutation ${action}${model}(
    $input: ${action}${model}Input!
    $condition: Model${model}ConditionInput
  ) {
    ${action.toLowerCase()}${model}(input: $input, condition: $condition) {
      ${key}
    }
  }
`;
const UPDATE_CANDIDATE = conditional('Update', 'HerdLinkCandidate');
const UPDATE_LOCK = conditional('Update', 'HerdLinkLock', 'annotationSetId');
const CREATE_LOCK = conditional('Create', 'HerdLinkLock', 'annotationSetId');
const LOCK_TIMEOUT_MS = 2 * 60 * 1000;

const graphqlClient = generateClient({ authMode: 'userPool' });

function isConditionalCheckFailed(error: unknown): boolean {
  const { message, errors } = (error ?? {}) as {
    message?: string;
    errors?: { message?: string; errorType?: string }[];
  };
  return [{ message }, ...(errors ?? [])].some(
    (e) =>
      ('errorType' in e && e.errorType?.includes('ConditionalCheckFailed')) ||
      /ConditionalCheckFailed|conditional (request|check)/i.test(
        e.message ?? '',
      ),
  );
}

async function transition(
  input: Record<string, unknown>,
  condition: Record<string, unknown> | null,
  query = UPDATE_CANDIDATE,
): Promise<boolean> {
  try {
    await graphqlClient.graphql({ query, variables: { input, condition } });
    return true;
  } catch (error) {
    if (isConditionalCheckFailed(error)) return false;
    throw error;
  }
}

const pendingFor = (userId: string) => ({
  and: [{ status: { eq: 'pending' } }, { assignedUserId: { eq: userId } }],
});

async function fresh(client: DataClient, id: string) {
  const { data } = await herdModels(client).HerdLinkCandidate.get({ id });
  return data;
}

export async function claimCandidate(
  client: DataClient,
  candidate: CandidateRecord,
  userId: string,
): Promise<'claimed' | 'taken' | 'closed'> {
  const now = new Date();
  const claimed = await transition(
    {
      id: candidate.id,
      assignedUserId: userId,
      assignedAt: now.toISOString(),
    },
    {
      and: [
        { or: [{ status: { eq: 'pending' } }, { status: { eq: 'linking' } }] },
        {
          or: [
            { assignedUserId: { attributeExists: false } },
            { assignedUserId: { eq: userId } },
            {
              assignedAt: {
                lt: new Date(now.getTime() - CLAIM_TIMEOUT_MS).toISOString(),
              },
            },
          ],
        },
      ],
    },
  );
  if (claimed) return 'claimed';
  const current = await fresh(client, candidate.id);
  return current && isOpen(current) ? 'taken' : 'closed';
}

async function stateOf(
  client: DataClient,
  annotationIds: string[],
): Promise<HerdState | null> {
  if (annotationIds.length === 0) return null;
  const models = herdModels(client);
  const { data } = await models.Annotation.get(
    { id: annotationIds[0] },
    { selectionSet: ['id', 'herdId', 'crossTransect'] },
  );
  let herdId = data?.herdId;
  for (let hop = 0; herdId && hop < 10; hop++) {
    const { data: herd } = await models.Herd.get({ id: herdId });
    if (!herd?.mergedIntoHerdId) break;
    herdId = herd.mergedIntoHerdId;
  }
  return data && { ...data, herdId };
}

async function herdMembers(client: DataClient, herdId: string) {
  const rows = await fetchAllPaginatedResults(
    herdModels(client).Annotation.annotationsByHerdId,
    { herdId, selectionSet: ['id'] },
  );
  return rows.map((row) => row.id);
}

// Links that share a sighting must not interleave, even across jobs.
async function withLabelLock<T>(
  candidate: CandidateRecord,
  userId: string,
  organizationId: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = {
    annotationSetId: candidate.annotationSetId,
    categoryId: candidate.categoryId,
  };
  const token = `${userId}:${crypto.randomUUID()}`;
  const now = Date.now();
  const lock = {
    ...key,
    lockedBy: token,
    lockedAt: new Date(now).toISOString(),
  };
  // Updating a missing row fails authorization, so create first.
  const locked =
    (await transition({ ...lock, group: organizationId }, null, CREATE_LOCK)) ||
    (await transition(
      lock,
      { lockedAt: { lt: new Date(now - LOCK_TIMEOUT_MS).toISOString() } },
      UPDATE_LOCK,
    ));
  if (!locked) throw new CandidateTakenError('busy');
  try {
    return await work();
  } finally {
    await transition(
      { ...key, lockedAt: new Date(0).toISOString() },
      { lockedBy: { eq: token } },
      UPDATE_LOCK,
    ).catch(console.error);
  }
}

export function linkCandidate(
  client: DataClient,
  candidate: CandidateRecord,
  userId: string,
  organizationId: string,
): Promise<void> {
  return withLabelLock(candidate, userId, organizationId, () =>
    applyLink(client, candidate, userId, organizationId),
  );
}

async function applyLink(
  client: DataClient,
  candidate: CandidateRecord,
  userId: string,
  organizationId: string,
): Promise<void> {
  const models = herdModels(client);
  const current = await fresh(client, candidate.id);
  if (!current || !isOpen(current) || current.assignedUserId !== userId) {
    throw new CandidateTakenError('taken');
  }
  const [earlier, later] = await Promise.all([
    stateOf(client, current.earlierAnnotationIds),
    stateOf(client, current.laterAnnotationIds),
  ]);

  let { herdId, absorbedHerdId } = current;
  if (current.status === 'pending') {
    if (later?.crossTransect && later.herdId !== earlier?.herdId) {
      await transition(
        {
          id: current.id,
          status: 'superseded',
          decidedBy: userId,
          decidedAt: new Date().toISOString(),
        },
        pendingFor(userId),
      );
      throw new CandidateTakenError('superseded');
    }
    herdId = earlier?.herdId ?? later?.herdId ?? null;
    let created: string | null = null;
    if (!herdId) {
      const { data: herd } = await models.Herd.create({
        projectId: current.projectId,
        annotationSetId: current.annotationSetId,
        categoryId: current.categoryId,
        mainTransectId: current.earlierTransectId,
        linkedBy: userId,
        group: organizationId,
      });
      if (!herd?.id) throw new Error('Could not create the herd');
      herdId = created = herd.id;
    }
    absorbedHerdId =
      later?.herdId && later.herdId !== herdId ? later.herdId : null;
    const started = await transition(
      {
        id: current.id,
        status: 'linking',
        herdId,
        absorbedHerdId,
        decidedBy: userId,
      },
      pendingFor(userId),
    );
    if (!started) {
      if (created) await models.Herd.delete({ id: created });
      throw new CandidateTakenError('taken');
    }
  }
  if (!herdId) throw new Error('Interrupted link has no herd');
  if (
    current.status === 'linking' &&
    later?.crossTransect &&
    later.herdId !== herdId &&
    later.herdId !== absorbedHerdId
  ) {
    await transition(
      {
        id: current.id,
        status: 'superseded',
        decidedAt: new Date().toISOString(),
      },
      { status: { eq: 'linking' } },
    );
    throw new CandidateTakenError('superseded');
  }

  const moving = new Set(current.laterAnnotationIds);
  if (absorbedHerdId) {
    for (const id of await herdMembers(client, absorbedHerdId)) moving.add(id);
  }
  await Promise.all([
    ...current.earlierAnnotationIds.map((id) =>
      models.Annotation.update({ id, herdId }),
    ),
    ...[...moving].map((id) =>
      models.Annotation.update({ id, herdId, crossTransect: true }),
    ),
  ]);
  if (!earlier?.crossTransect) {
    await models.Herd.update({
      id: herdId,
      mainTransectId: current.earlierTransectId,
    });
  }
  if (absorbedHerdId) {
    await models.Herd.update({ id: absorbedHerdId, mergedIntoHerdId: herdId });
  }
  await transition(
    { id: current.id, status: 'linked', decidedAt: new Date().toISOString() },
    { status: { eq: 'linking' } },
  );
}

export async function rejectCandidate(
  client: DataClient,
  candidate: CandidateRecord,
  userId: string,
) {
  const rejected = await transition(
    {
      id: candidate.id,
      status: 'rejected',
      decidedBy: userId,
      decidedAt: new Date().toISOString(),
    },
    pendingFor(userId),
  );
  if (!rejected) {
    const current = await fresh(client, candidate.id);
    throw new CandidateTakenError(
      current?.status === 'linking' && current.assignedUserId === userId
        ? 'interrupted'
        : 'taken',
    );
  }
}

export async function completeJobIfDone(
  client: DataClient,
  jobId: string,
  candidates: CandidateRecord[],
  expected: number,
) {
  if (candidates.length >= expected && !candidates.some(isOpen)) {
    await herdModels(client).HerdLinkJob.update({
      id: jobId,
      status: 'completed',
    });
  }
}
