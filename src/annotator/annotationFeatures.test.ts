import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExtendedAnnotationType } from '../schemaTypes';
import {
  buildAnnotationFeatureCollection,
  buildAnnotationFeatureProperties,
  buildAnnotationPopupLines,
} from './annotationFeatures';

const annotation = (
  overrides: Partial<ExtendedAnnotationType> = {},
): ExtendedAnnotationType =>
  ({
    id: 'annotation-1',
    categoryId: 'category-1',
    x: 100,
    y: 200,
    source: 'manual',
    ...overrides,
  }) as unknown as ExtendedAnnotationType;

const colorForCategory = () => '#bc7cff';

test('builds the canonical primary marker properties', () => {
  const properties = buildAnnotationFeatureProperties(
    annotation(),
    colorForCategory,
  );

  assert.equal(properties.markerKind, 'primary');
  assert.equal(properties.color, '#bc7cff');
  assert.equal(properties.borderColor, 'rgba(0, 0, 0, 0.7)');
  assert.equal(properties.borderWidth, 1);
  assert.equal(properties.opacity, 1);
  assert.equal(properties.icon, 'identicon-annotation-1');
});

test('secondary markers omit the primary identity icon', () => {
  const properties = buildAnnotationFeatureProperties(
    annotation({ objectId: 'primary-annotation' }),
    colorForCategory,
  );

  assert.equal(properties.markerKind, 'secondary');
  assert.equal(properties.icon, '');
});

test('marker status and transient styles stay consistent across viewers', () => {
  const falseNegative = buildAnnotationFeatureProperties(
    annotation({ source: 'manual-false-negative', obscured: true }),
    colorForCategory,
  );
  const shadow = buildAnnotationFeatureProperties(
    annotation({ shadow: true, selected: true }),
    colorForCategory,
  );

  assert.equal(falseNegative.icon, 'fn-marker');
  assert.equal(falseNegative.statusIcon, 'obscured-marker');
  assert.equal(shadow.markerKind, 'shadow');
  assert.equal(shadow.borderColor, '#ffffff');
  assert.equal(shadow.borderWidth, 2);
  assert.equal(shadow.opacity, 0.75);
  assert.equal(shadow.active, true);
});

test('popup flags annotations outside the survey area only', () => {
  const lines = (outside?: boolean) =>
    buildAnnotationPopupLines(annotation(), () => 'Elephant', [], [], outside);

  assert.deepEqual(lines(true).slice(0, 2), [
    'Label: Elephant',
    'Outside survey area',
  ]);
  assert.ok(!lines(false).includes('Outside survey area'));
  assert.ok(!lines().includes('Outside survey area'));
});

test('read-only annotations render first and are always read-only', () => {
  const collection = buildAnnotationFeatureCollection({
    annotations: [annotation({ id: 'own', x: 10, y: 10 })],
    readonlyAnnotations: [annotation({ id: 'context', x: 900, y: 900 })],
    px2lngLat: (x, y) => [x, y],
    categoryColor: colorForCategory,
  });

  assert.deepEqual(
    collection.features.map((f) => [f.properties.id, f.properties.readonly]),
    [
      ['context', true],
      ['own', false],
    ],
  );
  assert.equal(collection.features[0].properties.icon, 'identicon-context');
});

test('popup displays current label, original label, manual editor, and QC review', () => {
  const names: Record<string, string> = {
    impala: 'Impala',
    kudu: 'Kudu',
    eland: 'Eland',
  };
  const users = [
    { id: 'u1', name: 'Alice' },
    { id: 'u2', name: 'Bob' },
  ];

  // Approved in QC review (unchanged)
  const approved = buildAnnotationPopupLines(
    annotation({
      categoryId: 'impala',
      reviewCatId: 'impala',
      reviewedBy: 'u1',
      owner: 'u2',
    } as Partial<ExtendedAnnotationType>),
    (id) => names[id] ?? 'Unknown',
    users,
  );
  assert.deepEqual(approved.slice(0, 2), [
    'Label: Impala',
    'Review: Approved (Alice)',
  ]);
  assert.ok(!approved.some((line) => line.startsWith('Original label:')));
  assert.ok(
    !approved.some((line) => line.startsWith('Last manually edited by:')),
  );

  // Relabelled in review (Impala -> Kudu), then manually edited in Explore (Kudu -> Eland)
  const combined = buildAnnotationPopupLines(
    annotation({
      categoryId: 'eland',
      originalCategoryId: 'impala',
      correctedBy: 'u2',
      reviewCatId: 'kudu',
      reviewedBy: 'u1',
      owner: 'u1',
    } as Partial<ExtendedAnnotationType>),
    (id) => names[id] ?? 'Unknown',
    users,
  );
  assert.deepEqual(combined.slice(0, 4), [
    'Label: Eland',
    'Original label: Impala',
    'Last manually edited by: Bob',
    'Review: Kudu (Alice)',
  ]);
});
