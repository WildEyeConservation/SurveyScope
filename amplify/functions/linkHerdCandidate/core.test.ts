import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  annotationInScope,
  createLinkHerdService,
  type AnnotationState,
  type Candidate,
  type HerdLinkStore,
  type HerdRow,
} from './core';

const ORG = 'org-1';
const USER = { sub: 'user-1', groups: [ORG] };

type Herd = HerdRow & { mergedIntoHerdId?: string };

const SCOPE = {
  projectId: 'p1',
  annotationSetId: 's1',
  categoryId: 'k1',
  group: ORG,
};
const herd = (id: string, extra: Partial<Herd> = {}) =>
  ({ id, ...SCOPE, ...extra }) as Herd;

function memoryStore(annotations: AnnotationState[], candidate: Candidate) {
  const state = {
    candidates: new Map([[candidate.id, { ...candidate }]]),
    annotations: new Map(
      annotations.map((a) => [
        a.id,
        { projectId: 'p1', setId: 's1', group: ORG, ...a },
      ]),
    ),
    herds: new Map<string, Herd>(),
    lock: null as string | null,
    outside: new Set<string>(),
  };
  const store: HerdLinkStore = {
    getCandidate: async (id) => {
      const c = state.candidates.get(id);
      return c && { ...c };
    },
    getProject: async (id) => ({ id, organizationId: ORG, group: ORG }),
    projectOf: async (_model, id) => (id === 'foreign' ? 'p2' : 'p1'),
    updateCandidate: async (id, fields, expect) => {
      const c = state.candidates.get(id);
      if (
        !c ||
        c.status !== expect.status ||
        ('assignedUserId' in expect &&
          c.assignedUserId !== expect.assignedUserId)
      ) {
        return false;
      }
      Object.assign(c, fields);
      return true;
    },
    acquireLock: async (_key, token) => {
      if (state.lock) return false;
      state.lock = token;
      return true;
    },
    renewLock: async (_key, token) => state.lock === token,
    releaseLock: async (_key, token) => {
      if (state.lock === token) state.lock = null;
    },
    getAnnotations: async (ids) =>
      ids.flatMap((id) => {
        const a = state.annotations.get(id);
        return a ? [{ ...a }] : [];
      }),
    chainMarkedOutside: async (objectId, scope) =>
      state.outside.has(objectId) ||
      [...state.annotations.values()].some(
        (a) =>
          a.objectId === objectId &&
          annotationInScope(a, scope) &&
          (a as { outsideBoundary?: boolean }).outsideBoundary === true,
      ),
    herdMembers: async (herdId) =>
      [...state.annotations.values()].filter((a) => a.herdId === herdId),
    getHerd: async (id) => state.herds.get(id),
    createHerd: async (herd) => {
      state.herds.set(herd.id, { ...herd });
    },
    deleteHerd: async (id) => {
      state.herds.delete(id);
    },
    updateHerd: async (id, fields, scope) => {
      const h = state.herds.get(id);
      if (h?.projectId !== scope.projectId) throw new Error('out of scope');
      Object.assign(h, fields);
    },
    updateAnnotation: async ({ id, ...fields }, scope) => {
      const a = state.annotations.get(id);
      if (!a || !annotationInScope(a, scope)) return false;
      Object.assign(a, fields);
      return true;
    },
    updateCrossTransect: async (id, crossTransect, scope) => {
      const a = state.annotations.get(id);
      if (!a || !annotationInScope(a, scope)) return false;
      a.crossTransect = crossTransect;
      return true;
    },
  };
  let ids = 0;
  const link = createLinkHerdService({ store, newId: () => `id-${++ids}` });
  return { state, link };
}

const primary = (id: string, extra: Partial<AnnotationState> = {}) => ({
  id,
  objectId: id,
  ...extra,
});

function pair(extra: Partial<Candidate> = {}): Candidate {
  return {
    id: 'c1',
    projectId: 'p1',
    annotationSetId: 's1',
    categoryId: 'k1',
    earlierTransectId: 't1',
    earlierAnnotationIds: ['a1', 'a2'],
    laterAnnotationIds: ['b1', 'b2'],
    status: 'pending',
    assignedUserId: USER.sub,
    group: ORG,
    ...extra,
  };
}

const sighting = () => [
  primary('a1'),
  { id: 'a2', objectId: 'a1' },
  primary('b1'),
  { id: 'b2', objectId: 'b1' },
];

test('linking puts both sightings in a new herd and marks the later one', async () => {
  const { state, link } = memoryStore(sighting(), pair());
  assert.deepEqual(await link(USER, 'c1'), { status: 'linked' });
  const herdId = state.candidates.get('c1')!.herdId!;
  assert.equal(state.candidates.get('c1')!.status, 'linked');
  assert.equal(state.herds.get(herdId)!.mainTransectId, 't1');
  for (const id of ['a1', 'a2']) {
    assert.equal(state.annotations.get(id)!.herdId, herdId);
    assert.ok(!state.annotations.get(id)!.crossTransect);
  }
  for (const id of ['b1', 'b2']) {
    assert.equal(state.annotations.get(id)!.herdId, herdId);
    assert.equal(state.annotations.get(id)!.crossTransect, true);
  }
  assert.equal(state.lock, null);
});

test('a later sighting that leads a herd is merged into the earlier herd', async () => {
  const annotations = [
    primary('a1', { herdId: 'h1' }),
    { id: 'a2', objectId: 'a1', herdId: 'h1' },
    primary('b1', { herdId: 'h2' }),
    { id: 'b2', objectId: 'b1', herdId: 'h2' },
    primary('x1', { herdId: 'h2', crossTransect: true }),
  ];
  const { state, link } = memoryStore(annotations, pair());
  for (const id of ['h1', 'h2']) {
    state.herds.set(id, herd(id));
  }
  assert.deepEqual(await link(USER, 'c1'), { status: 'linked' });
  assert.equal(state.herds.get('h2')!.mergedIntoHerdId, 'h1');
  for (const id of ['b1', 'b2', 'x1']) {
    assert.equal(state.annotations.get(id)!.herdId, 'h1');
    assert.equal(state.annotations.get(id)!.crossTransect, true);
  }
});

test('a later sighting already counted elsewhere supersedes the pair', async () => {
  const annotations = [
    primary('a1'),
    primary('b1', { herdId: 'h9', crossTransect: true }),
  ];
  const { state, link } = memoryStore(
    annotations,
    pair({ earlierAnnotationIds: ['a1'], laterAnnotationIds: ['b1'] }),
  );
  state.herds.set('h9', herd('h9'));
  assert.deepEqual(await link(USER, 'c1'), { status: 'superseded' });
  assert.equal(state.candidates.get('c1')!.status, 'superseded');
  assert.equal(state.annotations.get('b1')!.herdId, 'h9');
});

test('a sighting with no counting primary supersedes the pair', async () => {
  const { state, link } = memoryStore(sighting(), pair());
  state.outside.add('b1');
  assert.deepEqual(await link(USER, 'c1'), { status: 'superseded' });
  assert.equal(state.herds.size, 0);
});

test('only the user holding the herd can link it', async () => {
  const { state, link } = memoryStore(
    sighting(),
    pair({ assignedUserId: 'someone-else' }),
  );
  assert.deepEqual(await link(USER, 'c1'), { status: 'taken' });
  assert.equal(state.candidates.get('c1')!.status, 'pending');
  assert.equal(state.herds.size, 0);
});

test('a held label lock reports busy and writes nothing', async () => {
  const { state, link } = memoryStore(sighting(), pair());
  state.lock = 'other-token';
  assert.deepEqual(await link(USER, 'c1'), { status: 'busy' });
  assert.equal(state.candidates.get('c1')!.status, 'pending');
});

test('an interrupted link is finished with the herd it started', async () => {
  const { state, link } = memoryStore(
    [primary('a1', { herdId: 'h1' }), primary('b1')],
    pair({
      status: 'linking',
      herdId: 'h1',
      earlierAnnotationIds: ['a1'],
      laterAnnotationIds: ['b1'],
    }),
  );
  state.herds.set('h1', herd('h1'));
  assert.deepEqual(await link(USER, 'c1'), { status: 'linked' });
  assert.equal(state.annotations.get('b1')!.herdId, 'h1');
  assert.equal(state.annotations.get('b1')!.crossTransect, true);
});

test('users outside the organisation are refused', async () => {
  const { link } = memoryStore(sighting(), pair());
  await assert.rejects(
    link({ sub: 'user-2', groups: ['other-org'] }, 'c1'),
    /another organization/,
  );
});

test('annotations from another survey are left untouched', async () => {
  const { state, link } = memoryStore(
    [...sighting(), { id: 'z1', objectId: 'z1', projectId: 'p2', setId: 's2' }],
    pair({ laterAnnotationIds: ['b1', 'b2', 'z1'] }),
  );
  assert.deepEqual(await link(USER, 'c1'), { status: 'linked' });
  assert.equal(state.annotations.get('z1')!.herdId, undefined);
  assert.equal(state.annotations.get('b2')!.crossTransect, true);
});

test('a herd from another survey is refused', async () => {
  const { state, link } = memoryStore(
    [primary('a1', { herdId: 'h1' }), primary('b1')],
    pair({ earlierAnnotationIds: ['a1'], laterAnnotationIds: ['b1'] }),
  );
  state.herds.set('h1', herd('h1', { projectId: 'p2' }));
  await assert.rejects(link(USER, 'c1'), /another survey/);
  assert.equal(state.annotations.get('b1')!.herdId, undefined);
  assert.equal(state.lock, null);
});

test('an annotation set from another survey is refused', async () => {
  const { link } = memoryStore(
    sighting(),
    pair({ annotationSetId: 'foreign' }),
  );
  await assert.rejects(link(USER, 'c1'), /another organization/);
});

test('another survey marking the same chain outside does not supersede', async () => {
  const { state, link } = memoryStore(
    [
      ...sighting(),
      {
        id: 'z1',
        objectId: 'b1',
        projectId: 'p2',
        setId: 's2',
        outsideBoundary: true,
      } as AnnotationState,
    ],
    pair(),
  );
  assert.deepEqual(await link(USER, 'c1'), { status: 'linked' });
  assert.equal(state.annotations.get('b1')!.crossTransect, true);
});

test('a herd merge chain that never ends is refused before any write', async () => {
  const { state, link } = memoryStore(
    [primary('a1', { herdId: 'h1' }), primary('b1')],
    pair({ earlierAnnotationIds: ['a1'], laterAnnotationIds: ['b1'] }),
  );
  state.herds.set('h1', herd('h1', { mergedIntoHerdId: 'h2' }));
  state.herds.set('h2', herd('h2', { mergedIntoHerdId: 'h1' }));
  await assert.rejects(link(USER, 'c1'), /too long/);
  assert.equal(state.annotations.get('b1')!.herdId, undefined);
});

test('another organisation claiming the same survey ids is ignored', async () => {
  const { state, link } = memoryStore(
    [
      ...sighting(),
      {
        id: 'z1',
        objectId: 'b1',
        group: 'other-org',
        outsideBoundary: true,
      } as AnnotationState,
      { id: 'z2', objectId: 'z2', group: 'other-org' },
    ],
    pair({ laterAnnotationIds: ['b1', 'b2', 'z2'] }),
  );
  assert.deepEqual(await link(USER, 'c1'), { status: 'linked' });
  assert.equal(state.annotations.get('b1')!.crossTransect, true);
  assert.equal(state.annotations.get('z2')!.herdId, undefined);
});

test('a relabelled sighting can still join its existing herd', async () => {
  const { state, link } = memoryStore(
    [primary('a1', { herdId: 'h1' }), primary('b1')],
    pair({ earlierAnnotationIds: ['a1'], laterAnnotationIds: ['b1'] }),
  );
  state.herds.set('h1', herd('h1', { categoryId: 'old-label' }));
  assert.deepEqual(await link(USER, 'c1'), { status: 'linked' });
  assert.equal(state.annotations.get('b1')!.herdId, 'h1');
});
