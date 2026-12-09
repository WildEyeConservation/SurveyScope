import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { planQCTopUp, QC_REVIEW_SOURCE } from './qcReviewSample.ts';

const LAUNCH = '2026-12-01T00:00:00.000Z';
const AFTER = '2026-12-02T00:00:00.000Z';

function pool(count: number, extra: Record<string, unknown> = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `a${i}`,
    owner: 'u1',
    source: 'manual',
    reviewCatId: null as string | null,
    createdAt: '2026-11-01T00:00:00.000Z',
    ...extra,
  }));
}

test('the source never matches the false negative checks', () => {
  assert.ok(!QC_REVIEW_SOURCE.includes('false-negative'));
  assert.ok(QC_REVIEW_SOURCE.startsWith('manual'));
});

test('adds enough to bring the sample back to its percentage', () => {
  const original = pool(1000);
  const launchedIds = new Set(original.slice(0, 100).map((a) => a.id));
  for (const a of original.slice(0, 100)) a.reviewCatId = 'cat';
  const found = Array.from({ length: 100 }, (_, i) => ({
    id: `n${i}`,
    owner: 'reviewer',
    source: QC_REVIEW_SOURCE,
    reviewCatId: null,
    createdAt: AFTER,
  }));
  const plan = planQCTopUp({
    annotations: [...original, ...found],
    poolSize: 1000,
    samplePercent: 10,
    launchedIds,
    launchedAt: LAUNCH,
  });
  assert.equal(plan.added, 100);
  assert.equal(plan.shortfall, 10);
  assert.equal(plan.candidates.length, 1000);
  assert.ok(plan.candidates.every((a) => !launchedIds.has(a.id)));
});

test('needs nothing when no annotations were added', () => {
  const original = pool(1000);
  const plan = planQCTopUp({
    annotations: original,
    poolSize: 1000,
    samplePercent: 10,
    launchedIds: new Set(original.slice(0, 100).map((a) => a.id)),
    launchedAt: LAUNCH,
  });
  assert.equal(plan.added, 0);
  assert.equal(plan.shortfall, 0);
});

test('ignores review annotations from before the launch', () => {
  const plan = planQCTopUp({
    annotations: pool(50, { source: QC_REVIEW_SOURCE }),
    poolSize: 100,
    samplePercent: 10,
    launchedIds: new Set(['x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7', 'x8', 'x9', 'x10']),
    launchedAt: LAUNCH,
  });
  assert.equal(plan.added, 0);
});

test('the annotator filter excludes annotations made by reviewers', () => {
  const original = pool(100);
  const found = pool(100, { owner: 'reviewer', source: QC_REVIEW_SOURCE, createdAt: AFTER }).map(
    (a, i) => ({ ...a, id: `n${i}` }),
  );
  const plan = planQCTopUp({
    annotations: [...original, ...found],
    poolSize: 100,
    samplePercent: 10,
    launchedIds: new Set(original.slice(0, 10).map((a) => a.id)),
    launchedAt: LAUNCH,
    annotatorUserIds: ['u1'],
  });
  assert.equal(plan.added, 0);
  assert.equal(plan.shortfall, 0);
  assert.equal(plan.candidates.length, 90);
});

test('excludes manually corrected annotations from top-up candidates', () => {
  const original = pool(100);
  for (const a of original.slice(0, 20)) {
    (a as { correctedBy?: string | null }).correctedBy = 'reviewer';
  }
  const found = pool(20, { owner: 'u1', source: QC_REVIEW_SOURCE, createdAt: AFTER }).map(
    (a, i) => ({ ...a, id: `n${i}` }),
  );
  const plan = planQCTopUp({
    annotations: [...original, ...found],
    poolSize: 100,
    samplePercent: 10,
    launchedIds: new Set(original.slice(20, 30).map((a) => a.id)),
    launchedAt: LAUNCH,
  });
  assert.equal(plan.candidates.length, 90);
  assert.ok(plan.candidates.every((a) => !(a as { correctedBy?: string | null }).correctedBy));
});

test('excludes OOV and individual-id annotations from top-up candidates', () => {
  const original = pool(50);
  const oovRows = pool(5, { oov: true }).map((a, i) => ({ ...a, id: `oov${i}` }));
  const linkerRows = pool(5, { source: 'individual-id' }).map((a, i) => ({
    ...a,
    id: `link${i}`,
  }));
  const plan = planQCTopUp({
    annotations: [...original, ...oovRows, ...linkerRows],
    poolSize: 50,
    samplePercent: 10,
    launchedIds: new Set(original.slice(0, 5).map((a) => a.id)),
    launchedAt: LAUNCH,
  });
  assert.equal(plan.candidates.length, 45);
  assert.ok(plan.candidates.every((a) => !a.id.startsWith('oov') && !a.id.startsWith('link')));
});
