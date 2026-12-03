import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import {
  Camera,
  ChevronLeft,
  ChevronRight,
  Lock,
  LockOpen,
} from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { GlobalContext } from '../Context';
import {
  IndividualIdMap,
  type MapMarker,
} from '../individual-id/IndividualIdMap';
import type { ImageType } from '../schemaTypes';
import { fetchAllPaginatedResults } from '../utils';

const NOOP = () => {};
const DEFAULT_COLOR = '#3498db';

type PaneAnnotation = {
  id: string;
  x: number;
  y: number;
  categoryId: string;
  objectId: string | null;
  obscured: boolean | null;
};

export function TransectPane({
  projectId,
  annotationSetId,
  transectId,
  startImageId,
  herdAnnotationIds,
  title,
  badge,
  categoryName,
  categoryColors,
  cameraNames,
}: {
  projectId: string;
  annotationSetId: string;
  transectId: string;
  startImageId: string;
  herdAnnotationIds: string[];
  title: string;
  badge?: string;
  categoryName: string;
  categoryColors: Record<string, string>;
  cameraNames: Record<string, string>;
}) {
  const { client } = useContext(GlobalContext)!;
  const [images, setImages] = useState<ImageType[] | null>(null);
  const [imageId, setImageId] = useState(startImageId);
  const [locked, setLocked] = useState(false);
  const [annotations, setAnnotations] = useState<PaneAnnotation[]>([]);
  const [source, setSource] = useState<{ imageId: string; key?: string }>();
  const [loadError, setLoadError] = useState(false);
  const herd = useMemo(() => new Set(herdAnnotationIds), [herdAnnotationIds]);
  const onLoadError = useCallback((error: unknown) => {
    console.error('Failed to load transect images', error);
    setLoadError(true);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchAllPaginatedResults(
      client.models.Image.imagesByProjectIdAndTransectId,
      {
        projectId,
        transectId: { eq: transectId },
        selectionSet: [
          'id',
          'width',
          'height',
          'timestamp',
          'cameraId',
          'boundaryStatus',
          'originalPath',
        ] as const,
      },
    ).then((rows) => {
      if (cancelled) return;
      setImages(
        (rows as unknown as ImageType[]).sort(
          (a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0),
        ),
      );
    }, onLoadError);
    return () => {
      cancelled = true;
    };
  }, [client, projectId, transectId, onLoadError]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetchAllPaginatedResults(
        client.models.Annotation.annotationsByImageIdAndSetId,
        {
          imageId,
          setId: { eq: annotationSetId },
          selectionSet: [
            'id',
            'x',
            'y',
            'categoryId',
            'objectId',
            'obscured',
          ] as const,
        },
      ),
      client.models.ImageFile.imagesByimageId({ imageId }),
    ]).then(([rows, files]) => {
      if (cancelled) return;
      setAnnotations(rows as PaneAnnotation[]);
      const jpg = (files.data ?? []).find((f) => f.type === 'image/jpeg');
      setSource({ imageId, key: jpg?.key ?? undefined });
    }, onLoadError);
    return () => {
      cancelled = true;
    };
  }, [client, imageId, annotationSetId, onLoadError]);

  const current = images?.find((image) => image.id === imageId);
  const sequence = useMemo(
    () =>
      locked && current
        ? (images ?? []).filter((image) => image.cameraId === current.cameraId)
        : (images ?? []),
    [images, locked, current],
  );
  const position = sequence.findIndex((image) => image.id === imageId);
  const cameraName = current?.cameraId
    ? (cameraNames[current.cameraId] ?? 'Camera')
    : 'Camera';

  const markers = useMemo<MapMarker[]>(
    () =>
      annotations.map((a) => {
        const inHerd = herd.has(a.id);
        return {
          candidateKey: a.id,
          side: 'A',
          x: a.x,
          y: a.y,
          color: categoryColors[a.categoryId] ?? DEFAULT_COLOR,
          status: 'pending',
          kind: a.objectId && a.objectId !== a.id ? 'secondary' : 'primary',
          identityKey: a.objectId ?? a.id,
          active: inHerd,
          foreign: !inHerd,
          obscured: !!a.obscured,
        };
      }),
    [annotations, herd, categoryColors],
  );
  const herdHere = annotations.filter((a) => herd.has(a.id)).length;

  const step = (delta: number) => {
    const next = sequence[position + delta];
    if (next) setImageId(next.id);
  };

  return (
    <div className='flex min-h-0 flex-1 flex-col'>
      <div className='flex items-center justify-between bg-[#20374c] px-3 py-2'>
        <span className='font-semibold'>{title}</span>
        {badge && (
          <span className='bg-primary/25 px-2 py-0.5 text-xs text-[#f3a36b]'>
            {badge}
          </span>
        )}
      </div>
      <div className='relative min-h-0 flex-1'>
        {current && source?.imageId === imageId ? (
          <IndividualIdMap
            key={imageId}
            image={current}
            sourceKey={source.key}
            markers={markers}
            onMarkerDrag={NOOP}
            onMarkerClick={NOOP}
            simplifiedActions
            markersDraggable={false}
          />
        ) : (
          <div className='flex h-full items-center justify-center'>
            {loadError || (images && !current) ? (
              <span className='text-sm text-muted-foreground'>
                Could not load this image.
              </span>
            ) : (
              <Spinner />
            )}
          </div>
        )}
        <button
          type='button'
          onClick={() => setLocked((value) => !value)}
          title={
            locked
              ? `Moving through ${cameraName} only`
              : 'Only move through this camera'
          }
          aria-pressed={locked}
          className={cn(
            'absolute top-2.5 right-2.5 z-10 flex items-center gap-1 px-2 py-1',
            locked
              ? 'bg-primary text-white'
              : 'border border-white/25 bg-[#20374c]/85 text-[#ebebeb]',
          )}
        >
          <Camera size={14} />
          {locked ? <Lock size={14} /> : <LockOpen size={14} />}
        </button>
      </div>
      <div className='flex items-center justify-between gap-2 bg-[#20374c] px-2 py-1.5'>
        <Button
          size='sm'
          onClick={() => step(-1)}
          disabled={position <= 0}
          title='Previous image on this transect'
        >
          <ChevronLeft size={16} />
        </Button>
        <span className='text-center text-xs text-muted-foreground'>
          {locked ? cameraName : 'All cameras'} · image {position + 1} of{' '}
          {sequence.length} · {herdHere} {categoryName} in herd
        </span>
        <Button
          size='sm'
          onClick={() => step(1)}
          disabled={position < 0 || position >= sequence.length - 1}
          title='Next image on this transect'
        >
          <ChevronRight size={16} />
        </Button>
      </div>
    </div>
  );
}
