import assert from 'node:assert/strict';
import test from 'node:test';
import type { AnnotationType } from '../../schemaTypes';
import { planPrimaryDeletionReRoot } from './chains';

const row = (
  id: string,
  imageId: string,
  objectId: string | null,
  oov = false,
): AnnotationType =>
  ({
    id,
    imageId,
    objectId,
    oov,
    categoryId: 'impala',
  }) as unknown as AnnotationType;

const ages: Record<string, { timestamp: number; originalPath: string }> = {
  img1: { timestamp: 100, originalPath: 'a.jpg' },
  img2: { timestamp: 200, originalPath: 'b.jpg' },
  img3: { timestamp: 300, originalPath: 'c.jpg' },
};

const ageOf = (imageId: string) => ages[imageId] ?? {};
const isOovRow = (a: AnnotationType) => Boolean((a as { oov?: boolean }).oov);

test('re-roots surviving chain members to the oldest real sighting, skipping OOV bridges', () => {
  const annotations = [
    row('a1', 'img1', 'a1', false),
    row('a2', 'img2', 'a1', true), // OOV bridge on older image than a3
    row('a3', 'img3', 'a1', false), // Real sighting on newer image
  ];

  const updates = planPrimaryDeletionReRoot(annotations, 'a1', ageOf, isOovRow);
  assert.deepEqual(updates, [
    { id: 'a2', patch: { objectId: 'a3' } },
    { id: 'a3', patch: { objectId: 'a3' } },
  ]);
});

test('re-roots when chain root has objectId: null', () => {
  const annotations = [
    row('a1', 'img1', null, false),
    row('a2', 'img2', 'a1', false),
    row('a3', 'img3', 'a1', false),
  ];

  const updates = planPrimaryDeletionReRoot(annotations, 'a1', ageOf, isOovRow);
  assert.deepEqual(updates, [
    { id: 'a2', patch: { objectId: 'a2' } },
    { id: 'a3', patch: { objectId: 'a2' } },
  ]);
});

test('returns empty updates when deleting a non-primary sighting', () => {
  const annotations = [
    row('a1', 'img1', 'a1', false),
    row('a2', 'img2', 'a1', false),
  ];

  assert.deepEqual(
    planPrimaryDeletionReRoot(annotations, 'a2', ageOf, isOovRow),
    [],
  );
});
