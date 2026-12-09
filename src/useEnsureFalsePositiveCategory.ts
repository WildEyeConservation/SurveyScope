import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import type { DataClient } from '../amplify/shared/data-schema.generated';
import {
  ensureFalsePositiveCategory,
  isFalsePositiveName,
} from './falsePositiveCategory';

type CategoryLike = {
  id: string;
  name?: string | null;
  annotationSetId?: string | null;
};

/**
 * Deduplicates on-demand False Positive category creation per annotation set
 * across concurrent deletes and caches the created ID immediately.
 */
export function useEnsureFalsePositiveCategory({
  client,
  projectId,
  annotationSetId,
  group,
  categories,
  onCreated,
}: {
  client: DataClient;
  projectId: string;
  annotationSetId: string;
  group?: string | null;
  categories: ReadonlyArray<CategoryLike>;
  onCreated?: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const [createdId, setCreatedId] = useState<string | null>(null);
  const createdIdRef = useRef<string | null>(null);
  const promiseRef = useRef<Promise<string> | null>(null);
  const onCreatedRef = useRef(onCreated);
  onCreatedRef.current = onCreated;

  const resolveFalsePositiveCategoryId =
    useCallback(async (): Promise<string> => {
      const existing = categories.find(
        (c) =>
          c.annotationSetId === annotationSetId &&
          isFalsePositiveName(c.name ?? ''),
      );
      if (existing) return existing.id;
      if (createdIdRef.current) return createdIdRef.current;
      if (!promiseRef.current) {
        promiseRef.current = ensureFalsePositiveCategory(client, {
          projectId,
          annotationSetId,
          group,
        })
          .then((fp) => {
            createdIdRef.current = fp.id;
            setCreatedId(fp.id);
            onCreatedRef.current?.(fp.id);
            void queryClient.invalidateQueries({ queryKey: ['Category'] });
            return fp.id;
          })
          .finally(() => {
            promiseRef.current = null;
          });
      }
      return promiseRef.current;
    }, [categories, annotationSetId, client, projectId, group, queryClient]);

  return { createdFpCategoryId: createdId, resolveFalsePositiveCategoryId };
}
