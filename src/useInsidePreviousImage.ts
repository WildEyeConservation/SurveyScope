import {
  useQueries,
  useQuery,
  type UseQueryResult,
} from '@tanstack/react-query';
import { inv, type Matrix } from 'mathjs';
import { useCallback, useContext, useMemo } from 'react';
import type { Schema } from './amplify/client-schema';
import { GlobalContext } from './Context';
import { array2Matrix, makeTransform } from './utils';

type ImageResult = {
  data: Schema['Image']['type'] | null;
  errors?: unknown[];
};

function combineImages(results: UseQueryResult<ImageResult>[]) {
  return {
    images: results.map((r) => r.data?.data ?? null),
    pending: results.some((r) => r.isPending),
    failed: results.some(
      (r) =>
        r.isError ||
        (r.isSuccess && (!r.data?.data || !!r.data.errors?.length)),
    ),
  };
}

// A point inside an earlier overlapping image is not the primary sighting.
export function useInsidePreviousImage(imageId: string, enabled: boolean) {
  const { client } = useContext(GlobalContext)!;
  // Same keys and queries as ImageContext so the cache is shared.
  const neighboursQuery = useQuery({
    queryKey: ['prevNeighbours', imageId],
    queryFn: () =>
      client.models.ImageNeighbour.imageNeighboursByImage2key({
        image2Id: imageId,
      }),
    staleTime: Infinity,
    gcTime: 1000 * 60 * 60,
    enabled,
  });
  const neighbours = useMemo(
    () =>
      (neighboursQuery.data?.data ?? []).filter(
        (n) => n.homography?.length === 9,
      ),
    [neighboursQuery.data],
  );
  const images = useQueries({
    queries: neighbours.map((n) => ({
      queryKey: ['imageMetaData', n.image1Id],
      queryFn: () => client.models.Image.get({ id: n.image1Id }),
      staleTime: Infinity,
      gcTime: 1000 * 60 * 60,
    })),
    combine: combineImages,
  });

  const previous = useMemo(
    () =>
      neighbours.flatMap((n, i) => {
        const image = images.images[i];
        if (!image) return [];
        try {
          const m = array2Matrix(n.homography as number[]) as unknown as Matrix;
          return [{ image, fwd: makeTransform(inv(m) as Matrix) }];
        } catch {
          return [];
        }
      }),
    [neighbours, images.images],
  );

  const status = !enabled
    ? 'idle'
    : neighboursQuery.isError ||
        !!neighboursQuery.data?.errors?.length ||
        images.failed
      ? 'error'
      : !neighboursQuery.isSuccess || images.pending
        ? 'loading'
        : 'ready';

  const insidePreviousImage = useCallback(
    (x: number, y: number) =>
      previous.some(({ image, fwd }) => {
        const [px, py] = fwd([x, y]);
        return px >= 0 && px <= image.width && py >= 0 && py <= image.height;
      }),
    [previous],
  );

  return { status, insidePreviousImage };
}
