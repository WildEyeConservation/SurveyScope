import { generateClient } from 'aws-amplify/api';
import type { DataClient } from '../../amplify/shared/data-schema.generated';
import { canMarkOutsideBoundary, isMarkedOutside } from '../annotationBoundary';
import { hasCustomMutation } from '../modelFields';
import { fetchAllPaginatedResults } from '../utils';
import {
  herdModels,
  loadJobCandidates,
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
const UPDATE_JOB = conditional('Update', 'HerdLinkJob');
const LOCK_TIMEOUT_MS = 2 * 60 * 1000;
const WRITE_BATCH = 25;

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

async function canonical(
  client: DataClient,
  herdId: string | null | undefined,
): Promise<string | null> {
  for (let hop = 0; herdId && hop < 10; hop++) {
    const { data: herd } = await herdModels(client).Herd.get({ id: herdId });
    if (!herd?.mergedIntoHerdId) break;
    herdId = herd.mergedIntoHerdId;
  }
  return herdId ?? null;
}

const isPrimary = (a: HerdState) => a.objectId === a.id;

async function markedOutside(client: DataClient, objectId: string) {
  if (!canMarkOutsideBoundary()) return false;
  const chain = await fetchAllPaginatedResults(
    herdModels(client).Annotation.annotationsByObjectId,
    { objectId, selectionSet: ['id', 'outsideBoundary'] },
  );
  return chain.some(isMarkedOutside);
}

// A primary counts unless its chain was marked outside the survey area.
async function counts(client: DataClient, a: HerdState) {
  return isPrimary(a) && !(await markedOutside(client, a.id));
}

// A sighting only counts while one of its primaries still counts.
async function stateOf(
  client: DataClient,
  annotationIds: string[],
): Promise<HerdState | null> {
  for (const id of annotationIds) {
    const { data } = await herdModels(client).Annotation.get(
      { id },
      { selectionSet: ['id', 'objectId', 'herdId', 'crossTransect'] },
    );
    if (data && (await counts(client, data))) {
      return { ...data, herdId: await canonical(client, data.herdId) };
    }
  }
  return null;
}

async function settle(writes: Promise<unknown>[]) {
  const results = await Promise.allSettled(writes);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
}

// Annotations deleted since launch are skipped so the link can finish.
async function updateAnnotation(
  client: DataClient,
  input: { id: string; herdId?: string; crossTransect?: boolean },
) {
  const models = herdModels(client);
  try {
    await models.Annotation.update(input);
  } catch (error) {
    if (!isConditionalCheckFailed(error)) throw error;
    const { data } = await models.Annotation.get(
      { id: input.id },
      { selectionSet: ['id'] },
    );
    if (data) throw error;
  }
}

function herdMembers(client: DataClient, herdId: string) {
  return fetchAllPaginatedResults(
    herdModels(client).Annotation.annotationsByHerdId,
    { herdId, selectionSet: ['id', 'objectId', 'crossTransect'] },
  );
}

// Links that share a sighting must not interleave, even across jobs.
async function withLabelLock<T>(
  candidate: CandidateRecord,
  userId: string,
  organizationId: string,
  work: (renew: () => Promise<void>) => Promise<T>,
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
  const renew = async () => {
    const held = await transition(
      { ...key, lockedAt: new Date().toISOString() },
      { lockedBy: { eq: token } },
      UPDATE_LOCK,
    );
    if (!held) throw new CandidateTakenError('busy');
  };
  try {
    return await work(renew);
  } finally {
    await transition(
      { ...key, lockedAt: new Date(0).toISOString() },
      { lockedBy: { eq: token } },
      UPDATE_LOCK,
    ).catch(console.error);
  }
}

const LINK_ON_SERVER = /* GraphQL */ `
  mutation LinkHerdCandidate($candidateId: String!) {
    linkHerdCandidate(candidateId: $candidateId)
  }
`;

export async function linkCandidate(
  client: DataClient,
  candidate: CandidateRecord,
  userId: string,
  organizationId: string,
): Promise<void> {
  if (!hasCustomMutation('linkHerdCandidate')) {
    return withLabelLock(candidate, userId, organizationId, (renew) =>
      applyLink(client, candidate, userId, organizationId, renew),
    );
  }
  const result = (await graphqlClient.graphql({
    query: LINK_ON_SERVER,
    variables: { candidateId: candidate.id },
  })) as { data: { linkHerdCandidate: string } };
  const { status } = JSON.parse(result.data.linkHerdCandidate) as {
    status: 'linked' | TakenReason;
  };
  if (status !== 'linked') throw new CandidateTakenError(status);
}

async function applyLink(
  client: DataClient,
  candidate: CandidateRecord,
  userId: string,
  organizationId: string,
  renew: () => Promise<void>,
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
  const supersede = async () => {
    await transition(
      {
        id: current.id,
        status: 'superseded',
        decidedBy: userId,
        decidedAt: new Date().toISOString(),
      },
      current.status === 'pending'
        ? pendingFor(userId)
        : { status: { eq: 'linking' } },
    );
    throw new CandidateTakenError('superseded');
  };
  if (!earlier || !later) {
    const target = herdId ? await canonical(client, herdId) : null;
    const laterIds = new Set(current.laterAnnotationIds);
    let represented = false;
    if (current.status === 'linking' && later && target) {
      for (const a of await herdMembers(client, target)) {
        if (
          !a.crossTransect &&
          !laterIds.has(a.id) &&
          (await counts(client, a))
        ) {
          represented = true;
          break;
        }
      }
    }
    if (!represented) {
      if (current.status === 'linking' && target) {
        await settle(
          current.laterAnnotationIds.map((id) =>
            updateAnnotation(client, { id, crossTransect: false }),
          ),
        );
      }
      await supersede();
    }
  }
  if (current.status === 'pending') {
    if (later?.crossTransect && later.herdId !== earlier?.herdId) {
      await supersede();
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

  // Herds may have changed since an interrupted link started.
  let target = (await canonical(client, herdId))!;
  const absorbed = new Set<string>();
  const saved = await canonical(client, absorbedHerdId);
  if (saved) absorbed.add(saved);
  if (earlier?.herdId && earlier.herdId !== target) {
    absorbed.add(target);
    target = earlier.herdId;
  }
  if (later?.herdId && later.herdId !== target && !absorbed.has(later.herdId)) {
    if (later.crossTransect) await supersede();
    absorbed.add(later.herdId);
  }
  absorbed.delete(target);

  // Merge pointers go first so a retry still resolves every absorbed herd.
  for (const id of absorbed) {
    await models.Herd.update({ id, mergedIntoHerdId: target });
  }
  const sources = new Set(absorbed);
  for (const id of [absorbedHerdId, herdId]) {
    if (id && id !== target) sources.add(id);
  }
  const moving = new Set(current.laterAnnotationIds);
  for (const id of sources) {
    for (const member of await herdMembers(client, id)) moving.add(member.id);
  }
  for (const id of current.earlierAnnotationIds) moving.delete(id);
  const writes = [
    ...current.earlierAnnotationIds.map((id) => ({ id, herdId: target })),
    ...[...moving].map((id) => ({ id, herdId: target, crossTransect: true })),
  ];
  for (let i = 0; i < writes.length; i += WRITE_BATCH) {
    await renew();
    await settle(
      writes
        .slice(i, i + WRITE_BATCH)
        .map((input) => updateAnnotation(client, input)),
    );
  }
  await renew();
  if (earlier && !earlier.crossTransect) {
    await models.Herd.update({
      id: target,
      mainTransectId: current.earlierTransectId,
    });
  }
  const linked = await transition(
    {
      id: current.id,
      status: 'linked',
      herdId: target,
      decidedAt: new Date().toISOString(),
    },
    { status: { eq: 'linking' } },
  );
  if (!linked && (await fresh(client, current.id))?.status !== 'linked') {
    throw new CandidateTakenError('taken');
  }
}

// Frees a herd the user opened but did not decide; an expired claim is free.
export function releaseCandidate(candidate: CandidateRecord, userId: string) {
  return transition(
    { id: candidate.id, assignedAt: new Date(0).toISOString() },
    pendingFor(userId),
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

export function completeJob(jobId: string) {
  return transition(
    { id: jobId, status: 'completed' },
    { status: { eq: 'active' } },
    UPDATE_JOB,
  );
}

export async function completeJobIfDone(
  jobId: string,
  candidates: CandidateRecord[],
  expected: number,
) {
  if (candidates.length >= expected && !candidates.some(isOpen)) {
    await completeJob(jobId);
  }
}

// Herds nobody has started are closed and abandoned links are finished, so
// no herd is left half-linked. Links someone is still working on block it.
export async function cancelHerdLinkJob(
  client: DataClient,
  jobId: string,
  userId: string,
  organizationId: string,
): Promise<{ cancelled: boolean; stillLinking: number }> {
  const linking: CandidateRecord[] = [];
  for (const row of (await loadJobCandidates(client, jobId)).filter(isOpen)) {
    if (
      row.status === 'pending' &&
      (await transition(
        {
          id: row.id,
          status: 'cancelled',
          decidedBy: userId,
          decidedAt: new Date().toISOString(),
        },
        { status: { eq: 'pending' } },
      ))
    ) {
      continue;
    }
    const current = await fresh(client, row.id);
    if (current?.status === 'linking') linking.push(current);
  }

  let stillLinking = 0;
  for (const candidate of linking) {
    if (isClaimedByOther(candidate, userId)) {
      stillLinking++;
      continue;
    }
    const claim = await claimCandidate(client, candidate, userId);
    if (claim === 'closed') continue;
    if (claim === 'taken') {
      stillLinking++;
      continue;
    }
    try {
      await linkCandidate(
        client,
        { ...candidate, assignedUserId: userId },
        userId,
        organizationId,
      );
    } catch (error) {
      if (!(error instanceof CandidateTakenError)) throw error;
      if (error.reason !== 'superseded') stillLinking++;
    }
  }
  if (stillLinking > 0) return { cancelled: false, stillLinking };
  const cancelled = await transition(
    { id: jobId, status: 'cancelled' },
    { status: { eq: 'active' } },
    UPDATE_JOB,
  );
  return { cancelled, stillLinking };
}
