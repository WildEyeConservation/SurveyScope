import { Spinner } from '@/components/ui/spinner';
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
  markersHidden,
  onImageChange,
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
  markersHidden: boolean;
  onImageChange?: (images: ImageType[], imageId: string) => void;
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
          'latitude',
          'longitude',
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

  useEffect(() => {
    if (images) onImageChange?.(images, imageId);
  }, [images, imageId, onImageChange]);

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

  const divider = { borderLeft: '1px solid #ddd', borderTop: 'none' };

  return (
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
          homographyControl={false}
          markersHidden={markersHidden}
          badge={`${herdHere} ${categoryName}`}
        />
      ) : (
        <div className='flex h-full items-center justify-center rounded-lg bg-white'>
          {loadError || (images && !current) ? (
            <span className='text-sm text-[#333]'>
              Could not load this image.
            </span>
          ) : (
            <Spinner />
          )}
        </div>
      )}
      <div
        className='maplibregl-ctrl maplibregl-ctrl-group'
        style={{
          position: 'absolute',
          bottom: 10,
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: 10,
          display: 'flex',
          alignItems: 'stretch',
          maxWidth: 'calc(100% - 20px)',
          margin: 0,
        }}
      >
        <button
          type='button'
          onClick={() => step(-1)}
          disabled={position <= 0}
          title='Previous image on this transect'
          aria-label='Previous image on this transect'
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <ChevronLeft size={16} color='#333' />
        </button>
        <div
          className='flex items-center gap-1.5 px-2 text-xs whitespace-nowrap text-[#333]'
          style={{ ...divider, height: 29, fontVariantNumeric: 'tabular-nums' }}
        >
          <span className='font-semibold'>{title}</span>
          {badge && <span className='text-[#c55a11]'>{badge}</span>}
          <span className='overflow-hidden text-ellipsis opacity-75'>
            · {locked ? cameraName : 'All cameras'} {position + 1} /{' '}
            {sequence.length}
          </span>
        </div>
        <button
          type='button'
          onClick={() => step(1)}
          disabled={position < 0 || position >= sequence.length - 1}
          title='Next image on this transect'
          aria-label='Next image on this transect'
          style={{
            ...divider,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <ChevronRight size={16} color='#333' />
        </button>
        <button
          type='button'
          onClick={() => setLocked((value) => !value)}
          title={
            locked
              ? `Moving through ${cameraName} only`
              : 'Only move through this camera'
          }
          aria-label='Only move through this camera'
          aria-pressed={locked}
          style={{
            ...divider,
            width: 'auto',
            padding: '0 6px',
            display: 'flex',
            alignItems: 'center',
            gap: 2,
            background: locked ? 'var(--primary)' : undefined,
            color: locked ? '#fff' : '#333',
          }}
        >
          <Camera size={14} />
          {locked ? <Lock size={14} /> : <LockOpen size={14} />}
        </button>
      </div>
    </div>
  );
}
