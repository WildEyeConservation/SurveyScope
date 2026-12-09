import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  buildCorrectionFields,
  EXPLORE_SOURCE,
  formatAddedDuring,
  formatAnnotationCsvReviewFields,
  INDIVIDUAL_ID_SOURCE,
  isEligibleForQCSample,
  isFalsePositiveCategoryName,
  QC_REVIEW_SOURCE,
  shouldMoveToFalsePositiveOnDelete,
} from './annotationCorrection.ts';

const NOW = '2026-12-09T10:00:00.000Z';

const CATEGORIES: Record<string, string> = {
  impala: 'Impala',
  eland: 'Eland',
  kudu: 'Kudu',
  fp: 'False Positive',
};

const USERS: Record<string, string> = {
  u1: 'Alice',
  u2: 'Bob',
};

test('recognises False Positive category names regardless of case or spaces', () => {
  assert.equal(isFalsePositiveCategoryName('False Positive'), true);
  assert.equal(isFalsePositiveCategoryName('  false positive '), true);
  assert.equal(isFalsePositiveCategoryName('Impala'), false);
  assert.equal(isFalsePositiveCategoryName(null), false);
});

test('maps internal source tags to plain-English addedDuring labels', () => {
  assert.equal(formatAddedDuring('manual'), 'Species Labelling');
  assert.equal(formatAddedDuring('manual-scoutbot'), 'Species Labelling');
  assert.equal(formatAddedDuring(null), 'Species Labelling');
  assert.equal(formatAddedDuring('manual-false-negative'), 'False Negatives');
  assert.equal(
    formatAddedDuring('manual-tiled-false-negative'),
    'False Negatives',
  );
  assert.equal(formatAddedDuring(QC_REVIEW_SOURCE), 'Review');
  assert.equal(formatAddedDuring(EXPLORE_SOURCE), 'Explore');
  assert.equal(formatAddedDuring(INDIVIDUAL_ID_SOURCE), 'Chain Linking');
  assert.equal(formatAddedDuring('scoutbot'), 'scoutbot');
});

test('first manual relabel records originalCategoryId, correctedBy and correctedAt', () => {
  const fields = buildCorrectionFields({
    currentCategoryId: 'impala',
    nextCategoryId: 'eland',
    correctedBy: 'u2',
    now: NOW,
  });
  assert.deepEqual(fields, {
    originalCategoryId: 'impala',
    correctedBy: 'u2',
    correctedAt: NOW,
  });
});

test('subsequent manual edits preserve the very first originalCategoryId', () => {
  const fields = buildCorrectionFields({
    currentCategoryId: 'kudu',
    nextCategoryId: 'eland',
    existingOriginalCategoryId: 'impala',
    correctedBy: 'u1',
    now: NOW,
  });
  assert.deepEqual(fields, {
    originalCategoryId: 'impala',
    correctedBy: 'u1',
    correctedAt: NOW,
  });
});

test('no-op label selection returns null', () => {
  assert.equal(
    buildCorrectionFields({
      currentCategoryId: 'impala',
      nextCategoryId: 'impala',
      correctedBy: 'u2',
      now: NOW,
    }),
    null,
  );
});

test('review sampling excludes reviewed, manually corrected, chain-propagated, OOV, and linker rows', () => {
  assert.equal(isEligibleForQCSample({ reviewCatId: null, correctedBy: null }), true);
  assert.equal(isEligibleForQCSample({ reviewCatId: 'impala', correctedBy: null }), false);
  assert.equal(isEligibleForQCSample({ reviewCatId: null, correctedBy: 'u2' }), false);
  assert.equal(isEligibleForQCSample({ reviewCatId: 'eland', correctedBy: 'u2' }), false);
  assert.equal(
    isEligibleForQCSample({
      categoryId: 'eland',
      originalCategoryId: 'impala',
      reviewCatId: null,
      correctedBy: null,
    }),
    false,
  );
  assert.equal(isEligibleForQCSample({ oov: true }), false);
  assert.equal(isEligibleForQCSample({ source: INDIVIDUAL_ID_SOURCE }), false);
  assert.equal(isEligibleForQCSample({ source: 'manual', oov: false }), true);
});

test('delete tracking moves real sightings to False Positive and hard-deletes OOV, linker, and FP rows', () => {
  const isFp = (id?: string | null) => id === 'fp';
  assert.equal(
    shouldMoveToFalsePositiveOnDelete({ categoryId: 'impala', source: 'manual', oov: false }, isFp),
    true,
  );
  assert.equal(
    shouldMoveToFalsePositiveOnDelete({ categoryId: 'impala', source: 'manual', oov: true }, isFp),
    false,
  );
  assert.equal(
    shouldMoveToFalsePositiveOnDelete(
      { categoryId: 'impala', source: INDIVIDUAL_ID_SOURCE, oov: false },
      isFp,
    ),
    false,
  );
  assert.equal(
    shouldMoveToFalsePositiveOnDelete({ categoryId: 'fp', source: 'manual', oov: false }, isFp),
    false,
  );
});

test('CSV fields for an untouched, unreviewed annotation', () => {
  assert.deepEqual(
    formatAnnotationCsvReviewFields({
      categoryId: 'impala',
      categoryMap: CATEGORIES,
      userMap: USERS,
    }),
    {
      finalCategory: 'Impala',
      originalCategory: 'Impala',
      lastManualEditedBy: '',
      reviewCategory: '',
      reviewedBy: '',
    },
  );
});

test('CSV fields for an approved, relabelled, and false-positive review annotation', () => {
  assert.deepEqual(
    formatAnnotationCsvReviewFields({
      categoryId: 'impala',
      reviewCatId: 'impala',
      reviewedBy: 'u1',
      categoryMap: CATEGORIES,
      userMap: USERS,
    }),
    {
      finalCategory: 'Impala',
      originalCategory: 'Impala',
      lastManualEditedBy: '',
      reviewCategory: 'Impala',
      reviewedBy: 'Alice',
    },
  );

  assert.deepEqual(
    formatAnnotationCsvReviewFields({
      categoryId: 'eland',
      originalCategoryId: 'impala',
      reviewCatId: 'eland',
      reviewedBy: 'u1',
      categoryMap: CATEGORIES,
      userMap: USERS,
    }),
    {
      finalCategory: 'Eland',
      originalCategory: 'Impala',
      lastManualEditedBy: '',
      reviewCategory: 'Eland',
      reviewedBy: 'Alice',
    },
  );

  assert.deepEqual(
    formatAnnotationCsvReviewFields({
      categoryId: 'fp',
      originalCategoryId: 'impala',
      reviewCatId: 'fp',
      reviewedBy: 'u1',
      categoryMap: CATEGORIES,
      userMap: USERS,
    }),
    {
      finalCategory: 'False Positive',
      originalCategory: 'Impala',
      lastManualEditedBy: '',
      reviewCategory: 'False Positive',
      reviewedBy: 'Alice',
    },
  );
});

test('CSV fields for an Explore relabel and an Explore deletion', () => {
  assert.deepEqual(
    formatAnnotationCsvReviewFields({
      categoryId: 'eland',
      originalCategoryId: 'impala',
      correctedBy: 'u2',
      categoryMap: CATEGORIES,
      userMap: USERS,
    }),
    {
      finalCategory: 'Eland',
      originalCategory: 'Impala',
      lastManualEditedBy: 'Bob',
      reviewCategory: '',
      reviewedBy: '',
    },
  );

  assert.deepEqual(
    formatAnnotationCsvReviewFields({
      categoryId: 'fp',
      originalCategoryId: 'impala',
      correctedBy: 'u2',
      categoryMap: CATEGORIES,
      userMap: USERS,
    }),
    {
      finalCategory: 'False Positive',
      originalCategory: 'Impala',
      lastManualEditedBy: 'Bob',
      reviewCategory: '',
      reviewedBy: '',
    },
  );
});

test('CSV preserves both original label and review decision when later edited in Explore', () => {
  assert.deepEqual(
    formatAnnotationCsvReviewFields({
      categoryId: 'eland',
      originalCategoryId: 'impala',
      correctedBy: 'u2',
      reviewCatId: 'kudu',
      reviewedBy: 'u1',
      categoryMap: CATEGORIES,
      userMap: USERS,
    }),
    {
      finalCategory: 'Eland',
      originalCategory: 'Impala',
      lastManualEditedBy: 'Bob',
      reviewCategory: 'Kudu',
      reviewedBy: 'Alice',
    },
  );
});

test('CSV uses reviewCategory as finalCategory for legacy reviews that did not update categoryId', () => {
  assert.deepEqual(
    formatAnnotationCsvReviewFields({
      categoryId: 'impala',
      reviewCatId: 'eland',
      reviewedBy: 'u1',
      categoryMap: CATEGORIES,
      userMap: USERS,
    }),
    {
      finalCategory: 'Eland',
      originalCategory: 'Impala',
      lastManualEditedBy: '',
      reviewCategory: 'Eland',
      reviewedBy: 'Alice',
    },
  );
});
