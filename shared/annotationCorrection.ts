export const INDIVIDUAL_ID_SOURCE = 'individual-id';
// Never contains 'false-negative': false negative checks match substrings.
export const QC_REVIEW_SOURCE = 'manual-qc-review';
export const EXPLORE_SOURCE = 'manual-explore';

/**
 * Maps internal Annotation.source tags to plain-English workflow names for CSV export.
 */
export function formatAddedDuring(source?: string | null): string {
  const value = (source ?? '').trim();
  if (!value) return 'Species Labelling';
  if (value.includes('false-negative')) return 'False Negatives';
  if (value === QC_REVIEW_SOURCE) return 'Review';
  if (value === EXPLORE_SOURCE) return 'Explore';
  if (value === INDIVIDUAL_ID_SOURCE) return 'Chain Linking';
  if (value === 'manual' || value.startsWith('manual-')) {
    return 'Species Labelling';
  }
  return value;
}

export const isFalsePositiveCategoryName = (name?: string | null): boolean =>
  (name ?? '').trim().toLowerCase() === 'false positive';

export type CorrectionAuditInput = {
  currentCategoryId: string;
  nextCategoryId: string;
  existingOriginalCategoryId?: string | null;
  correctedBy: string;
  now?: string;
};

export type CorrectionAuditFields = {
  originalCategoryId: string;
  correctedBy: string;
  correctedAt: string;
};

/**
 * Computes the audit fields for a post-hoc manual label change or deletion.
 * Preserves the very first originalCategoryId across multiple edits.
 * Returns null when the category did not change.
 */
export function buildCorrectionFields({
  currentCategoryId,
  nextCategoryId,
  existingOriginalCategoryId,
  correctedBy,
  now = new Date().toISOString(),
}: CorrectionAuditInput): CorrectionAuditFields | null {
  if (nextCategoryId === currentCategoryId) return null;
  return {
    originalCategoryId: existingOriginalCategoryId || currentCategoryId,
    correctedBy,
    correctedAt: now,
  };
}

/**
 * Real annotator sightings deleted post-annotation are moved to False Positive
 * so the original label is preserved for stats. OOV bridges, linker-created
 * rows, and annotations already in False Positive are hard-deleted instead.
 */
export function shouldMoveToFalsePositiveOnDelete(
  annotation: {
    oov?: boolean | null;
    source?: string | null;
    categoryId?: string | null;
  },
  isFalsePositiveCategoryId: (categoryId?: string | null) => boolean,
): boolean {
  if (annotation.oov) return false;
  if (annotation.source === INDIVIDUAL_ID_SOURCE) return false;
  if (isFalsePositiveCategoryId(annotation.categoryId)) return false;
  return true;
}

export type QCEligibleAnnotation = {
  categoryId?: string | null;
  originalCategoryId?: string | null;
  reviewCatId?: string | null;
  correctedBy?: string | null;
  oov?: boolean | null;
  source?: string | null;
};

/**
 * Only real, unreviewed, non-OOV annotator sightings that have not been
 * manually corrected or already relabelled via chain propagation are eligible
 * for random review sampling.
 */
export function isEligibleForQCSample(
  annotation: QCEligibleAnnotation,
): boolean {
  const relabelledViaChain = Boolean(
    annotation.originalCategoryId &&
      annotation.originalCategoryId !== annotation.categoryId,
  );
  return (
    !annotation.reviewCatId &&
    !annotation.correctedBy &&
    !relabelledViaChain &&
    !annotation.oov &&
    annotation.source !== INDIVIDUAL_ID_SOURCE
  );
}

export type AnnotationCsvReviewInput = {
  categoryId?: string | null;
  originalCategoryId?: string | null;
  correctedBy?: string | null;
  reviewCatId?: string | null;
  reviewedBy?: string | null;
  categoryMap: Record<string, string>;
  userMap: Record<string, string>;
};

export type AnnotationCsvReviewFields = {
  finalCategory: string;
  originalCategory: string;
  lastManualEditedBy: string;
  reviewCategory: string;
  reviewedBy: string;
};

/**
 * Formats the label, manual-edit, and review columns for the annotation set
 * CSV export so every row is immediately clear for both final counts and stats.
 */
export function formatAnnotationCsvReviewFields({
  categoryId,
  originalCategoryId,
  correctedBy,
  reviewCatId,
  reviewedBy,
  categoryMap,
  userMap,
}: AnnotationCsvReviewInput): AnnotationCsvReviewFields {
  // Legacy reviews recorded before `categoryId` was updated leave
  // `originalCategoryId` and `correctedBy` empty while setting `reviewCatId`.
  const effectiveCategoryId =
    !correctedBy && !originalCategoryId && reviewCatId
      ? reviewCatId
      : categoryId;
  const finalCategory = categoryMap[effectiveCategoryId ?? ''] || 'Unknown';
  const annotatorCategoryId = originalCategoryId || categoryId || '';
  const originalCategory = categoryMap[annotatorCategoryId] || 'Unknown';
  const lastManualEditedBy = correctedBy
    ? userMap[correctedBy] || correctedBy
    : '';
  const reviewCategory = reviewCatId ? categoryMap[reviewCatId] || '' : '';
  const reviewedByName = reviewedBy ? userMap[reviewedBy] || reviewedBy : '';

  return {
    finalCategory,
    originalCategory,
    lastManualEditedBy,
    reviewCategory,
    reviewedBy: reviewedByName,
  };
}
