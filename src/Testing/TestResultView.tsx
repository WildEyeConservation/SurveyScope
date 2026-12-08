import { Card, CardContent } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';
import { useQuery } from '@tanstack/react-query';
import { useContext, useMemo } from 'react';
import { useParams } from 'react-router-dom';
import MapLibreLightViewer, {
  type LightAnnotation,
} from '../annotator/MapLibreLightViewer';
import { TILE_VIEW_BOUNDS_SCALE } from '../annotator/viewTiles';
import { useUsers } from '../apiInterface';
import { GlobalContext } from '../Context';
import { hasModelField } from '../modelFields';
import PageHeader from '../PageHeader';
import { fetchAllPaginatedResults, isWithinLocationBounds } from '../utils';

const ANSWER_COLOR = '#5cb85c';
const MARK_COLOR = '#ff8c1a';

type Box = { x: number; y: number; width: number; height: number };
type Point = {
  id: string;
  x: number;
  y: number;
  category?: { name: string } | null;
};

type LoadedResult = {
  id: string;
  userId: string;
  createdAt: string;
  testAnimals: number;
  totalMissedAnimals: number;
  annotationSetId: string;
  testSetId?: string | null;
  boxX?: number | null;
  boxY?: number | null;
  boxWidth?: number | null;
  boxHeight?: number | null;
  testPreset?: { name: string } | null;
  categoryCounts: {
    categoryName: string;
    userCount: number;
    testCount: number;
  }[];
  location: Box & { image: { id: string; width: number; height: number } };
};

function marker(
  point: Point,
  fill: string,
  stroke: string,
  strokeWidth: number,
  opacity: number,
  popupLines: string[],
): LightAnnotation {
  return {
    id: point.id,
    x: point.x,
    y: point.y,
    color: fill,
    markerKind: 'primary',
    borderColor: stroke,
    borderWidth: strokeWidth,
    opacity,
    active: false,
    obscured: false,
    readonly: true,
    icon: '',
    statusIcon: '',
    popupLines,
  };
}

export default function TestResultView() {
  const { testResultId } = useParams();
  const { client } = useContext(GlobalContext)!;
  const { users } = useUsers();

  const query = useQuery({
    queryKey: ['test-result-view', testResultId],
    enabled: !!testResultId,
    meta: { persist: false },
    queryFn: async () => {
      const { data } = await client.models.TestResult.get(
        { id: testResultId! },
        {
          selectionSet: [
            'id',
            'userId',
            'createdAt',
            'testAnimals',
            'totalMissedAnimals',
            'annotationSetId',
            'testPreset.name',
            'categoryCounts.categoryName',
            'categoryCounts.userCount',
            'categoryCounts.testCount',
            'location.x',
            'location.y',
            'location.width',
            'location.height',
            'location.image.id',
            'location.image.width',
            'location.image.height',
            ...((hasModelField('TestResult', 'testSetId')
              ? ['testSetId', 'boxX', 'boxY', 'boxWidth', 'boxHeight']
              : []) as string[] as 'id'[]),
          ],
        },
      );
      const result = data as unknown as LoadedResult | null;
      if (!result?.location) return null;
      const image = result.location.image;

      const [files, answers, marks] = await Promise.all([
        client.models.ImageFile.imagesByimageId({ imageId: image.id }),
        fetchAllPaginatedResults(
          client.models.Annotation.annotationsByImageIdAndSetId,
          {
            imageId: image.id,
            setId: { eq: result.annotationSetId },
            selectionSet: ['id', 'x', 'y', 'category.name'] as const,
            limit: 10000,
          },
        ),
        result.testSetId
          ? fetchAllPaginatedResults(
              client.models.Annotation.annotationsByAnnotationSetId,
              {
                setId: result.testSetId,
                selectionSet: ['id', 'x', 'y', 'category.name'] as const,
              },
            )
          : Promise.resolve([]),
      ]);

      return {
        result,
        sourceKey:
          files.data?.find((f) => f.type === 'image/jpeg')?.key ??
          files.data?.[0]?.key ??
          null,
        answers: answers as Point[],
        marks: marks as Point[],
      };
    },
  });

  const data = query.data;
  const result = data?.result;
  const location = result?.location;
  const box: Box | null = useMemo(() => {
    if (!result || !location) return null;
    const { boxX: x, boxY: y, boxWidth: width, boxHeight: height } = result;
    return x != null && y != null && width && height
      ? { x, y, width, height }
      : location;
  }, [result, location]);
  const rects = useMemo(() => (box ? [{ ...box, color: 'blue' }] : []), [box]);

  const annotations = useMemo<LightAnnotation[]>(() => {
    if (!data || !box) return [];
    const label = (p: Point) => p.category?.name ?? 'Unknown label';
    const describe = (p: Point, kind: string) => {
      const inside = isWithinLocationBounds(p, box);
      return {
        opacity: inside ? 1 : 0.45,
        lines: [
          `${kind}: ${label(p)}`,
          ...(inside ? [] : ['Outside the box, not scored']),
        ],
      };
    };
    return [
      ...data.answers.map((a) => {
        const { opacity, lines: popup } = describe(a, 'Answer');
        return marker(a, ANSWER_COLOR, 'rgba(0, 0, 0, 0.7)', 1, opacity, popup);
      }),
      ...data.marks.map((m) => {
        const { opacity, lines: popup } = describe(m, 'Marked');
        return marker(m, 'rgba(0, 0, 0, 0)', MARK_COLOR, 3, opacity, popup);
      }),
    ];
  }, [data, box]);

  const grown =
    !!box &&
    !!location &&
    (box.width !== location.width || box.height !== location.height);
  const userName =
    users.find((u) => u.id === result?.userId)?.name ?? 'Unknown user';
  const marked = result ? result.testAnimals - result.totalMissedAnimals : 0;

  return (
    <div className='w-full max-w-[1555px] self-start pt-4 pb-4'>
      <Card>
        <PageHeader title='Test Result' />
        <CardContent className='flex flex-col gap-3'>
          {query.isLoading ? (
            <div className='flex items-center justify-center gap-2 px-4 py-6 text-muted-foreground'>
              <Spinner size='sm' />
              Loading test result...
            </div>
          ) : !result || !box || !location ? (
            <div className='px-4 py-6 text-center text-muted-foreground'>
              This test result could not be loaded.
            </div>
          ) : (
            <>
              <div className='flex flex-wrap items-center gap-x-6 gap-y-1'>
                <span className='font-semibold'>{userName}</span>
                <span>{new Date(result.createdAt).toLocaleString()}</span>
                {result.testPreset?.name && (
                  <span className='text-muted-foreground'>
                    {result.testPreset.name}
                  </span>
                )}
                <span className='tabular-nums'>
                  Marked {marked} of {result.testAnimals}
                </span>
                {result.categoryCounts.map((c) => (
                  <span key={c.categoryName} className='tabular-nums'>
                    {c.categoryName}: {c.userCount} of {c.testCount}
                  </span>
                ))}
              </div>
              <div className='flex flex-wrap items-center gap-x-6 gap-y-1 text-sm text-muted-foreground'>
                <span className='flex items-center gap-2'>
                  <span
                    className='inline-block size-3 rounded-full border border-black/70'
                    style={{ background: ANSWER_COLOR }}
                  />
                  Answer
                </span>
                <span className='flex items-center gap-2'>
                  <span
                    className='inline-block size-3 rounded-full border-2'
                    style={{ borderColor: MARK_COLOR }}
                  />
                  Their mark
                </span>
                <span className='flex items-center gap-2'>
                  <span className='inline-block h-3 w-4 border-2 border-[blue]' />
                  {grown ? 'Box shown (tile size)' : 'Box shown'}
                </span>
              </div>
              {!data?.sourceKey ? (
                <div className='px-4 py-6 text-center text-muted-foreground'>
                  The image could not be loaded.
                </div>
              ) : (
                <div className='h-[70vh]'>
                  <MapLibreLightViewer
                    image={location.image}
                    sourceKey={data.sourceKey}
                    annotations={annotations}
                    rects={rects}
                    fitRect={box}
                    fitScale={grown ? TILE_VIEW_BOUNDS_SCALE : 1.5}
                  />
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
