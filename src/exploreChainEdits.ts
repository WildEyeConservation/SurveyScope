import type { QueryClient } from '@tanstack/react-query';
import type { DataClient } from '../amplify/shared/data-schema.generated';
import {
  buildCorrectionFields,
  shouldMoveToFalsePositiveOnDelete,
} from '../shared/annotationCorrection';
import { canTrackCorrections } from './annotationCorrection';
import { viewerScope } from './sightingQueries';
import { fetchAllPaginatedResults } from './utils';

export type ChainMemberRow = {
  id: string;
  imageId: string;
  setId?: string | null;
  categoryId: string;
  objectId?: string | null;
  owner?: string | null;
  oov?: boolean | null;
  source?: string | null;
  reviewCatId?: string | null;
  originalCategoryId?: string | null;
};

export type PlannedChainUpdate = {
  id: string;
  imageId: string;
  categoryId: string;
  originalCategoryId?: string;
  correctedBy?: string;
  correctedAt?: string;
};

export type PlannedChainDelete = {
  id: string;
  imageId: string;
};

export function toAuditPatch(update: {
  originalCategoryId?: string;
  correctedBy?: string;
  correctedAt?: string;
}): Partial<{
  originalCategoryId: string;
  correctedBy: string;
  correctedAt: string;
}> {
  return {
    ...(update.originalCategoryId
      ? { originalCategoryId: update.originalCategoryId }
      : {}),
    ...(update.correctedBy ? { correctedBy: update.correctedBy } : {}),
    ...(update.correctedAt ? { correctedAt: update.correctedAt } : {}),
  };
}

/**
 * Fetches every annotation belonging to the same chain (`objectId === chainKey`
 * or `id === chainKey`) within the annotation set, always including `anchor`.
 */
export async function fetchChainMembers(
  client: DataClient,
  anchor: ChainMemberRow,
  setId: string,
): Promise<ChainMemberRow[]> {
  const chainKey = anchor.objectId || anchor.id;
  const selectionSet = [
    'id',
    'imageId',
    'setId',
    'categoryId',
    'objectId',
    'owner',
    'oov',
    'source',
    'reviewCatId',
    ...(canTrackCorrections() ? (['originalCategoryId'] as const) : []),
  ] as const;

  const byId = new Map<string, ChainMemberRow>([[anchor.id, anchor]]);

  const byObjectId = await fetchAllPaginatedResults<ChainMemberRow>(
    client.models.Annotation.annotationsByObjectId as unknown as (
      args: Record<string, unknown>,
    ) => Promise<{ data: ChainMemberRow[]; nextToken?: string | null }>,
    {
      objectId: chainKey,
      limit: 1000,
      selectionSet,
    },
  );
  for (const row of byObjectId) {
    if (!row?.id) continue;
    if (row.setId && row.setId !== setId) continue;
    if (!byId.has(row.id)) byId.set(row.id, row);
  }

  // Include the chain root if its own `objectId` is unset.
  if (chainKey !== anchor.id && !byId.has(chainKey)) {
    const { data: root } = await client.models.Annotation.get(
      { id: chainKey },
      { selectionSet: selectionSet as unknown as undefined },
    );
    const rootRow = root as unknown as ChainMemberRow | null;
    if (rootRow?.id && (!rootRow.setId || rootRow.setId === setId)) {
      byId.set(rootRow.id, rootRow);
    }
  }

  return Array.from(byId.values());
}

/**
 * Plans category updates for every member of a chain, preserving each member's
 * original annotator category.
 */
export function planChainCategoryUpdate(
  members: ChainMemberRow[],
  newCategoryId: string,
  options: {
    correctedBy: string;
    trackAudit: boolean;
    now?: string;
  },
): PlannedChainUpdate[] {
  const now = options.now ?? new Date().toISOString();
  const updates: PlannedChainUpdate[] = [];
  for (const member of members) {
    if (member.categoryId === newCategoryId) continue;
    const audit = options.trackAudit
      ? buildCorrectionFields({
          currentCategoryId: member.categoryId,
          nextCategoryId: newCategoryId,
          existingOriginalCategoryId: member.originalCategoryId,
          correctedBy: options.correctedBy,
          now,
        })
      : null;
    updates.push({
      id: member.id,
      imageId: member.imageId,
      categoryId: newCategoryId,
      ...(audit ?? {}),
    });
  }
  return updates;
}

/**
 * Plans chain-wide deletion in Explore:
 * - Normal delete: moves every real annotator sighting in the chain to
 *   False Positive (with audit fields) and hard-deletes OOV / linker rows.
 * - Permanent delete (when the clicked row is already False Positive):
 *   hard-deletes every False Positive / OOV / linker row in the chain.
 */
export function planChainDelete(
  members: ChainMemberRow[],
  options: {
    targetIsFalsePositive: boolean;
    fpCategoryId?: string | null;
    isFalsePositiveCategoryId: (categoryId?: string | null) => boolean;
    correctedBy: string;
    trackAudit: boolean;
    now?: string;
  },
): { updates: PlannedChainUpdate[]; deletes: PlannedChainDelete[] } {
  const now = options.now ?? new Date().toISOString();
  const updates: PlannedChainUpdate[] = [];
  const deletes: PlannedChainDelete[] = [];

  for (const member of members) {
    const isRealNonFp = shouldMoveToFalsePositiveOnDelete(
      member,
      options.isFalsePositiveCategoryId,
    );

    if (options.targetIsFalsePositive) {
      // Permanent delete only removes rows already in False Positive (or OOV/linker).
      if (!isRealNonFp) {
        deletes.push({ id: member.id, imageId: member.imageId });
      }
      continue;
    }

    if (isRealNonFp) {
      if (!options.fpCategoryId) {
        throw new Error(
          'False Positive category is required to soft-delete real sightings',
        );
      }
      const audit = options.trackAudit
        ? buildCorrectionFields({
            currentCategoryId: member.categoryId,
            nextCategoryId: options.fpCategoryId,
            existingOriginalCategoryId: member.originalCategoryId,
            correctedBy: options.correctedBy,
            now,
          })
        : null;
      updates.push({
        id: member.id,
        imageId: member.imageId,
        categoryId: options.fpCategoryId,
        ...(audit ?? {}),
      });
    } else {
      deletes.push({ id: member.id, imageId: member.imageId });
    }
  }

  return { updates, deletes };
}

/**
 * Patches cached per-image viewer queries (for other images in the chain) and
 * the Explore set-level annotations cache so counts, badges, and maps reflect
 * chain-propagated edits immediately without refetching the whole set.
 */
export function patchExploreCachesAfterChainEdit(
  queryClient: QueryClient,
  options: {
    setId: string;
    currentImageId: string;
    updates: PlannedChainUpdate[];
    deletes: PlannedChainDelete[];
    categoryName: (categoryId: string) => string;
  },
): void {
  const updateById = new Map(options.updates.map((u) => [u.id, u]));
  const deleteIds = new Set(options.deletes.map((d) => d.id));
  if (updateById.size === 0 && deleteIds.size === 0) return;

  // 1. Patch any cached per-image Annotation queries for other images in the chain.
  const otherImageIds = new Set<string>();
  for (const u of options.updates) {
    if (u.imageId !== options.currentImageId) otherImageIds.add(u.imageId);
  }
  for (const d of options.deletes) {
    if (d.imageId !== options.currentImageId) otherImageIds.add(d.imageId);
  }
  if (otherImageIds.size > 0) {
    for (const query of queryClient.getQueryCache().getAll()) {
      const scope = viewerScope(query.queryKey);
      if (
        !scope ||
        scope.setId !== options.setId ||
        !otherImageIds.has(scope.imageId)
      ) {
        continue;
      }
      queryClient.setQueryData<Array<Record<string, unknown>>>(
        query.queryKey,
        (old) => {
          if (!Array.isArray(old)) return old;
          return old
            .filter((row) => !deleteIds.has(String(row.id ?? '')))
            .map((row) => {
              const patch = updateById.get(String(row.id ?? ''));
              if (!patch) return row;
              return {
                ...row,
                categoryId: patch.categoryId,
                ...toAuditPatch(patch),
              };
            });
        },
      );
    }
  }

  // 2. Patch the Explore / DensityMap set-level annotation list.
  queryClient.setQueryData<{
    surveyId: string;
    annotationSetId: string;
    annotations: Array<
      Record<string, unknown> & {
        id: string;
        categoryId?: string | null;
        category?: { id: string; name: string } | null;
      }
    >;
  }>(['densitymap', 'annotations', options.setId], (old) => {
    if (!old) return old;
    const next = old.annotations
      .filter((row) => !deleteIds.has(row.id))
      .map((row) => {
        const patch = updateById.get(row.id);
        if (!patch) return row;
        return {
          ...row,
          categoryId: patch.categoryId,
          category: {
            id: patch.categoryId,
            name: options.categoryName(patch.categoryId),
          },
        };
      });
    return { ...old, annotations: next };
  });

  // 3. Invalidate cached Explore "Other views" chain queries so the drawer reflects edits immediately.
  void queryClient.invalidateQueries({
    queryKey: ['explore-chain', options.setId],
  });
}
