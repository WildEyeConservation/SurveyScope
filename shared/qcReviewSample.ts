import {
  isEligibleForQCSample,
  QC_REVIEW_SOURCE,
} from './annotationCorrection';

export { QC_REVIEW_SOURCE };

export const MAX_QC_TOP_UP_ROUNDS = 3;

export type QCTopUpAnnotation = {
  id: string;
  categoryId?: string | null;
  originalCategoryId?: string | null;
  owner?: string | null;
  source?: string | null;
  oov?: boolean | null;
  reviewCatId?: string | null;
  correctedBy?: string | null;
  createdAt?: string | null;
};

export type QCTopUpInput<T extends QCTopUpAnnotation> = {
  annotations: T[];
  poolSize: number;
  samplePercent: number;
  launchedIds: Set<string>;
  launchedAt: string;
  annotatorUserIds?: string[];
};

export function planQCTopUp<T extends QCTopUpAnnotation>({
  annotations,
  poolSize,
  samplePercent,
  launchedIds,
  launchedAt,
  annotatorUserIds,
}: QCTopUpInput<T>): { added: number; shortfall: number; candidates: T[] } {
  const annotators =
    annotatorUserIds && annotatorUserIds.length > 0
      ? new Set(annotatorUserIds)
      : null;
  const inScope = annotators
    ? annotations.filter((a) => a.owner && annotators.has(a.owner))
    : annotations;
  const added = inScope.filter(
    (a) => a.source === QC_REVIEW_SOURCE && (a.createdAt ?? '') >= launchedAt,
  ).length;
  const target = Math.round(((poolSize + added) * samplePercent) / 100);
  const shortfall = Math.max(0, target - launchedIds.size);
  const candidates = inScope.filter(
    (a) => isEligibleForQCSample(a) && !launchedIds.has(a.id),
  );
  return { added, shortfall, candidates };
}
