import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useContext, useMemo } from 'react';
import { GlobalContext } from '../../Context';
import { fetchAllPaginatedResults } from '../../utils';
import type { ChainAnnotation } from '../types';
import { ChainTilesModal } from './ChainTilesModal';

type ChainRow = {
  id: string;
  x: number;
  y: number;
  imageId: string;
  objectId?: string | null;
  categoryId: string;
  obscured?: boolean | null;
  oov?: boolean | null;
  outsideBoundary?: boolean | null;
  image?: { timestamp?: number | null } | null;
};

interface Props {
  chainId: string | null;
  surveyId: string;
  annotationSetId: string;
  categoryColors: Record<string, string>;
  onHide: () => void;
  /** Called after an obscured toggle (and again on rollback) so the caller can sync its own copy. */
  onObscuredChange?: (annotationId: string, obscured: boolean) => void;
}

/** Chain tiles modal that loads the chain's members itself, for pages that only hold part of it. */
export function ChainLookupModal({
  chainId,
  surveyId,
  annotationSetId,
  categoryColors,
  onHide,
  onObscuredChange,
}: Props) {
  const { client } = useContext(GlobalContext)!;
  const queryClient = useQueryClient();
  const queryKey = useMemo(
    () => ['chain-lookup', annotationSetId, chainId],
    [annotationSetId, chainId],
  );

  const { data: rows, isLoading } = useQuery({
    queryKey,
    enabled: !!chainId,
    queryFn: () =>
      fetchAllPaginatedResults<ChainRow>(
        client.models.Annotation.annotationsByObjectId,
        {
          objectId: chainId,
          filter: { setId: { eq: annotationSetId } },
          selectionSet: [
            'id',
            'x',
            'y',
            'imageId',
            'objectId',
            'categoryId',
            'obscured',
            'oov',
            'outsideBoundary',
            'image.timestamp',
          ],
          limit: 1000,
        },
      ),
  });

  const annotations = useMemo<ChainAnnotation[]>(
    () =>
      (rows ?? []).map((a) => ({
        id: a.id,
        x: a.x,
        y: a.y,
        imageId: a.imageId,
        objectId: a.objectId ?? null,
        categoryId: a.categoryId,
        obscured: !!a.obscured,
        oov: !!a.oov,
        outsideBoundary: !!a.outsideBoundary,
        imageTimestamp: a.image?.timestamp ?? null,
      })),
    [rows],
  );

  const toggleObscured = useCallback(
    async (annotationId: string) => {
      const current = queryClient
        .getQueryData<ChainRow[]>(queryKey)
        ?.find((a) => a.id === annotationId);
      if (!current) return;
      const set = (obscured: boolean) => {
        queryClient.setQueryData<ChainRow[]>(queryKey, (old) =>
          old?.map((a) => (a.id === annotationId ? { ...a, obscured } : a)),
        );
        onObscuredChange?.(annotationId, obscured);
      };
      const next = !current.obscured;
      set(next);
      try {
        const response = await client.models.Annotation.update({
          id: annotationId,
          obscured: next,
        });
        if (response.errors?.length)
          throw new Error(response.errors[0].message);
      } catch (err) {
        console.error('Failed to toggle obscured flag', err);
        set(!next);
      }
    },
    [client, queryClient, queryKey, onObscuredChange],
  );

  const openImageHrefFor = useCallback(
    (a: ChainAnnotation) =>
      `/surveys/${surveyId}/image/${a.imageId}/${annotationSetId}`,
    [surveyId, annotationSetId],
  );

  const fullPageHref = chainId
    ? `/surveys/${surveyId}/set/${annotationSetId}/chain-viewer?${new URLSearchParams({ chain: chainId })}`
    : undefined;

  return (
    <ChainTilesModal
      show={!!chainId}
      onHide={onHide}
      chainId={chainId}
      annotations={annotations}
      categoryColors={categoryColors}
      onToggleObscured={toggleObscured}
      openImageHrefFor={openImageHrefFor}
      fullPageHref={fullPageHref}
      chainLoading={isLoading}
    />
  );
}
