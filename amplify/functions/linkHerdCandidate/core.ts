import {
  authorizeProject,
  requireStorageUser,
  type ProjectRow,
} from '../../storage/shared/identity';

export type Candidate = {
  id: string;
  projectId: string;
  annotationSetId: string;
  categoryId: string;
  earlierTransectId: string;
  earlierAnnotationIds: string[];
  laterAnnotationIds: string[];
  status: string;
  assignedUserId?: string | null;
  herdId?: string | null;
  absorbedHerdId?: string | null;
  group?: string | null;
};

export type AnnotationState = {
  id: string;
  projectId?: string | null;
  setId?: string | null;
  group?: string | null;
  objectId?: string | null;
  herdId?: string | null;
  crossTransect?: boolean | null;
};

export type Scope = {
  projectId: string;
  annotationSetId: string;
  categoryId: string;
  group: string;
};

// The group check mirrors the organisation rule AppSync applied to reviewers.
export const annotationInScope = (a: AnnotationState, scope: Scope) =>
  a.projectId === scope.projectId &&
  a.setId === scope.annotationSetId &&
  a.group === scope.group;

export type HerdScope = Scope & { mergedIntoHerdId?: string | null };

export type CandidateExpectation =
  { status: 'pending'; assignedUserId: string } | { status: 'linking' };

export type HerdRow = {
  id: string;
  projectId: string;
  annotationSetId: string;
  categoryId: string;
  mainTransectId: string;
  linkedBy: string;
  group: string;
};

export type LockKey = { annotationSetId: string; categoryId: string };

export interface HerdLinkStore {
  getCandidate(id: string): Promise<Candidate | undefined>;
  getProject(id: string): Promise<ProjectRow | undefined>;
  projectOf(
    model: 'AnnotationSet' | 'Category',
    id: string,
  ): Promise<string | undefined>;
  updateCandidate(
    id: string,
    fields: Record<string, unknown>,
    expect: CandidateExpectation,
  ): Promise<boolean>;
  acquireLock(key: LockKey, token: string, group: string): Promise<boolean>;
  renewLock(key: LockKey, token: string): Promise<boolean>;
  releaseLock(key: LockKey, token: string): Promise<void>;
  getAnnotations(ids: string[]): Promise<AnnotationState[]>;
  chainMarkedOutside(objectId: string, scope: Scope): Promise<boolean>;
  herdMembers(herdId: string): Promise<AnnotationState[]>;
  getHerd(id: string): Promise<HerdScope | undefined>;
  createHerd(herd: HerdRow): Promise<void>;
  deleteHerd(id: string): Promise<void>;
  updateHerd(
    id: string,
    fields: Record<string, unknown>,
    scope: Scope,
  ): Promise<void>;
  // Resolves false when the annotation is gone or outside the scope.
  updateAnnotation(
    input: { id: string; herdId: string; crossTransect?: boolean },
    scope: Scope,
  ): Promise<boolean>;
  updateCrossTransect(
    id: string,
    crossTransect: boolean,
    scope: Scope,
  ): Promise<boolean>;
}

export type LinkStatus = 'linked' | 'taken' | 'superseded' | 'busy';

const WRITE_BATCH = 100;

class Taken extends Error {
  constructor(readonly reason: Exclude<LinkStatus, 'linked'>) {
    super(reason);
  }
}

const isOpen = (c: Candidate) =>
  c.status === 'pending' || c.status === 'linking';

async function settle(writes: Promise<unknown>[]) {
  const failed = (await Promise.allSettled(writes)).find(
    (r): r is PromiseRejectedResult => r.status === 'rejected',
  );
  if (failed) throw failed.reason;
}

export function createLinkHerdService({
  store,
  newId,
  now = () => new Date(),
}: {
  store: HerdLinkStore;
  newId: () => string;
  now?: () => Date;
}) {
  async function canonical(herdId: string | null | undefined, scope: Scope) {
    if (!herdId) return null;
    for (let hop = 0; hop < 10; hop++) {
      const herd = await store.getHerd(herdId);
      if (!herd) throw new Error(`Herd ${herdId} not found`);
      if (
        herd.projectId !== scope.projectId ||
        herd.annotationSetId !== scope.annotationSetId ||
        herd.group !== scope.group
      ) {
        throw new Error('Unauthorized: herd belongs to another survey');
      }
      if (!herd.mergedIntoHerdId) return herdId;
      herdId = herd.mergedIntoHerdId;
    }
    throw new Error('Herd merge chain is too long');
  }

  async function members(herdId: string, scope: Scope) {
    return (await store.herdMembers(herdId)).filter((a) =>
      annotationInScope(a, scope),
    );
  }

  async function counts(a: AnnotationState, scope: Scope) {
    return (
      a.objectId === a.id && !(await store.chainMarkedOutside(a.id, scope))
    );
  }

  async function stateOf(
    ids: string[],
    scope: Scope,
  ): Promise<AnnotationState | null> {
    const byId = new Map(
      (await store.getAnnotations(ids))
        .filter((a) => annotationInScope(a, scope))
        .map((a) => [a.id, a]),
    );
    for (const id of ids) {
      const a = byId.get(id);
      if (a && (await counts(a, scope))) {
        return { ...a, herdId: await canonical(a.herdId, scope) };
      }
    }
    return null;
  }

  async function applyLink(
    current: Candidate,
    userId: string,
    renew: () => Promise<void>,
  ) {
    const scope: Scope = {
      projectId: current.projectId,
      annotationSetId: current.annotationSetId,
      categoryId: current.categoryId,
      group: current.group!,
    };
    const [earlier, later] = await Promise.all([
      stateOf(current.earlierAnnotationIds, scope),
      stateOf(current.laterAnnotationIds, scope),
    ]);
    let herdId = current.herdId ?? null;
    let absorbedHerdId = current.absorbedHerdId ?? null;
    const supersede = async () => {
      await store.updateCandidate(
        current.id,
        {
          status: 'superseded',
          decidedBy: userId,
          decidedAt: now().toISOString(),
        },
        current.status === 'pending'
          ? { status: 'pending', assignedUserId: userId }
          : { status: 'linking' },
      );
      throw new Taken('superseded');
    };

    if (!earlier || !later) {
      const target = herdId ? await canonical(herdId, scope) : null;
      const laterIds = new Set(current.laterAnnotationIds);
      let represented = false;
      if (current.status === 'linking' && later && target) {
        for (const a of await members(target, scope)) {
          if (
            !a.crossTransect &&
            !laterIds.has(a.id) &&
            (await counts(a, scope))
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
              store.updateCrossTransect(id, false, scope),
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
        herdId = created = newId();
        await store.createHerd({
          id: herdId,
          projectId: current.projectId,
          annotationSetId: current.annotationSetId,
          categoryId: current.categoryId,
          mainTransectId: current.earlierTransectId,
          linkedBy: userId,
          group: current.group!,
        });
      }
      absorbedHerdId =
        later?.herdId && later.herdId !== herdId ? later.herdId : null;
      const started = await store.updateCandidate(
        current.id,
        { status: 'linking', herdId, absorbedHerdId, decidedBy: userId },
        { status: 'pending', assignedUserId: userId },
      );
      if (!started) {
        if (created) await store.deleteHerd(created);
        throw new Taken('taken');
      }
    }
    if (!herdId) throw new Error('Interrupted link has no herd');

    // Herds may have changed since an interrupted link started.
    let target = (await canonical(herdId, scope))!;
    const absorbed = new Set<string>();
    const saved = await canonical(absorbedHerdId, scope);
    if (saved) absorbed.add(saved);
    if (earlier?.herdId && earlier.herdId !== target) {
      absorbed.add(target);
      target = earlier.herdId;
    }
    if (
      later?.herdId &&
      later.herdId !== target &&
      !absorbed.has(later.herdId)
    ) {
      if (later.crossTransect) await supersede();
      absorbed.add(later.herdId);
    }
    absorbed.delete(target);

    // Merge pointers go first so a retry still resolves every absorbed herd.
    for (const id of absorbed) {
      await store.updateHerd(id, { mergedIntoHerdId: target }, scope);
    }
    const sources = new Set(absorbed);
    for (const id of [absorbedHerdId, herdId]) {
      if (id && id !== target) sources.add(id);
    }
    const moving = new Set(current.laterAnnotationIds);
    for (const id of sources) {
      for (const member of await members(id, scope)) moving.add(member.id);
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
          .map((input) => store.updateAnnotation(input, scope)),
      );
    }
    await renew();
    if (earlier && !earlier.crossTransect) {
      await store.updateHerd(
        target,
        { mainTransectId: current.earlierTransectId },
        scope,
      );
    }
    const linked = await store.updateCandidate(
      current.id,
      { status: 'linked', herdId: target, decidedAt: now().toISOString() },
      { status: 'linking' },
    );
    if (
      !linked &&
      (await store.getCandidate(current.id))?.status !== 'linked'
    ) {
      throw new Taken('taken');
    }
  }

  // Links that share a sighting must not interleave, even across jobs.
  async function withLabelLock(
    candidate: Candidate,
    userId: string,
    work: (renew: () => Promise<void>) => Promise<void>,
  ) {
    const key = {
      annotationSetId: candidate.annotationSetId,
      categoryId: candidate.categoryId,
    };
    const token = `${userId}:${newId()}`;
    if (!(await store.acquireLock(key, token, candidate.group!))) {
      throw new Taken('busy');
    }
    const renew = async () => {
      if (!(await store.renewLock(key, token))) throw new Taken('busy');
    };
    try {
      await work(renew);
    } finally {
      await store.releaseLock(key, token).catch(console.error);
    }
  }

  return async (
    identity: unknown,
    candidateId: unknown,
  ): Promise<{ status: LinkStatus }> => {
    const user = requireStorageUser(identity);
    if (typeof candidateId !== 'string' || !candidateId) {
      throw new Error('Invalid herd candidate');
    }
    const candidate = await store.getCandidate(candidateId);
    if (!candidate) return { status: 'taken' };
    const project = await store.getProject(candidate.projectId);
    authorizeProject(user, project);
    const [setProject, categoryProject] = await Promise.all([
      store.projectOf('AnnotationSet', candidate.annotationSetId),
      store.projectOf('Category', candidate.categoryId),
    ]);
    if (
      candidate.group !== project.organizationId ||
      setProject !== project.id ||
      categoryProject !== project.id
    ) {
      throw new Error('Unauthorized: herd belongs to another organization');
    }
    try {
      await withLabelLock(candidate, user.sub, async (renew) => {
        const current = await store.getCandidate(candidateId);
        if (
          !current ||
          !isOpen(current) ||
          current.assignedUserId !== user.sub ||
          current.projectId !== candidate.projectId ||
          current.annotationSetId !== candidate.annotationSetId ||
          current.categoryId !== candidate.categoryId ||
          current.group !== candidate.group
        ) {
          throw new Taken('taken');
        }
        await applyLink(current, user.sub, renew);
      });
      return { status: 'linked' };
    } catch (error) {
      if (error instanceof Taken) return { status: error.reason };
      throw error;
    }
  };
}
