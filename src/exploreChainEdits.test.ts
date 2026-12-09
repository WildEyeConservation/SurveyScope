import assert from 'node:assert/strict';
import test from 'node:test';
import { INDIVIDUAL_ID_SOURCE } from '../shared/annotationCorrection';
import {
  planChainCategoryUpdate,
  planChainDelete,
  type ChainMemberRow,
} from './exploreChainEdits';

const NOW = '2026-12-09T11:00:00.000Z';

const member = (
  id: string,
  imageId: string,
  overrides: Partial<ChainMemberRow> = {},
): ChainMemberRow => ({
  id,
  imageId,
  setId: 'set-1',
  categoryId: 'impala',
  objectId: 'a1',
  oov: false,
  source: 'manual',
  ...overrides,
});

test('planChainCategoryUpdate propagates across every sighting in the chain and keeps each original label', () => {
  const members: ChainMemberRow[] = [
    member('a1', 'img-1', { categoryId: 'impala' }),
    member('a2', 'img-2', { categoryId: 'impala' }),
    member('a3', 'img-3', {
      categoryId: 'kudu',
      originalCategoryId: 'impala',
    }),
  ];

  const updates = planChainCategoryUpdate(members, 'eland', {
    correctedBy: 'bob',
    trackAudit: true,
    now: NOW,
  });

  assert.deepEqual(updates, [
    {
      id: 'a1',
      imageId: 'img-1',
      categoryId: 'eland',
      originalCategoryId: 'impala',
      correctedBy: 'bob',
      correctedAt: NOW,
    },
    {
      id: 'a2',
      imageId: 'img-2',
      categoryId: 'eland',
      originalCategoryId: 'impala',
      correctedBy: 'bob',
      correctedAt: NOW,
    },
    {
      id: 'a3',
      imageId: 'img-3',
      categoryId: 'eland',
      originalCategoryId: 'impala',
      correctedBy: 'bob',
      correctedAt: NOW,
    },
  ]);
});

test('planChainDelete moves all real chain sightings to False Positive and hard-deletes OOV and linker rows', () => {
  const members: ChainMemberRow[] = [
    member('a1', 'img-1', { categoryId: 'impala', source: 'manual' }),
    member('a2', 'img-2', {
      categoryId: 'impala',
      oov: true,
      source: INDIVIDUAL_ID_SOURCE,
    }),
    member('a3', 'img-3', {
      categoryId: 'impala',
      source: INDIVIDUAL_ID_SOURCE,
    }),
    member('a4', 'img-4', { categoryId: 'impala', source: 'manual' }),
  ];

  const plan = planChainDelete(members, {
    targetIsFalsePositive: false,
    fpCategoryId: 'fp',
    isFalsePositiveCategoryId: (id) => id === 'fp',
    correctedBy: 'bob',
    trackAudit: true,
    now: NOW,
  });

  assert.deepEqual(plan.updates, [
    {
      id: 'a1',
      imageId: 'img-1',
      categoryId: 'fp',
      originalCategoryId: 'impala',
      correctedBy: 'bob',
      correctedAt: NOW,
    },
    {
      id: 'a4',
      imageId: 'img-4',
      categoryId: 'fp',
      originalCategoryId: 'impala',
      correctedBy: 'bob',
      correctedAt: NOW,
    },
  ]);
  assert.deepEqual(plan.deletes, [
    { id: 'a2', imageId: 'img-2' },
    { id: 'a3', imageId: 'img-3' },
  ]);
});

test('planChainDelete permanently hard-deletes all members when clicked annotation is already False Positive', () => {
  const members: ChainMemberRow[] = [
    member('a1', 'img-1', { categoryId: 'fp' }),
    member('a2', 'img-2', { categoryId: 'fp' }),
  ];

  const plan = planChainDelete(members, {
    targetIsFalsePositive: true,
    fpCategoryId: 'fp',
    isFalsePositiveCategoryId: (id) => id === 'fp',
    correctedBy: 'bob',
    trackAudit: true,
    now: NOW,
  });

  assert.deepEqual(plan.updates, []);
  assert.deepEqual(plan.deletes, [
    { id: 'a1', imageId: 'img-1' },
    { id: 'a2', imageId: 'img-2' },
  ]);
});

test('planChainDelete permanent delete never hard-deletes real non-FP sightings in a mixed chain', () => {
  const members: ChainMemberRow[] = [
    member('a1', 'img-1', { categoryId: 'fp' }),
    member('a2', 'img-2', { categoryId: 'impala', source: 'manual' }),
    member('a3', 'img-3', { categoryId: 'impala', oov: true }),
  ];

  const plan = planChainDelete(members, {
    targetIsFalsePositive: true,
    fpCategoryId: 'fp',
    isFalsePositiveCategoryId: (id) => id === 'fp',
    correctedBy: 'bob',
    trackAudit: true,
    now: NOW,
  });

  assert.deepEqual(plan.updates, []);
  assert.deepEqual(plan.deletes, [
    { id: 'a1', imageId: 'img-1' },
    { id: 'a3', imageId: 'img-3' },
  ]);
});

test('planChainDelete throws instead of partially deleting when fpCategoryId is missing for real sightings', () => {
  const members: ChainMemberRow[] = [
    member('a1', 'img-1', { categoryId: 'impala', source: 'manual' }),
    member('a2', 'img-2', { categoryId: 'impala', oov: true }),
  ];

  assert.throws(() =>
    planChainDelete(members, {
      targetIsFalsePositive: false,
      fpCategoryId: null,
      isFalsePositiveCategoryId: (id) => id === 'fp',
      correctedBy: 'bob',
      trackAudit: true,
      now: NOW,
    }),
  );
});
