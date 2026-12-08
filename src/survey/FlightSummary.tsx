import { GridTable } from '@/components/GridTable';
import { Button } from '@/components/ui/button';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { DownloadIcon, TriangleAlertIcon } from 'lucide-react';
import { DateTime } from 'luxon';
import { useMemo, useState, type ReactNode } from 'react';
import { escapeCsvValue } from '../../shared/csv';
import {
  buildFlightSummary,
  type CameraSpec,
  type FlightImage,
  type Grouping,
  type FlightSummary as Summary,
  type SummaryRow,
} from './flightSummary';
import { SectionTitle } from './SurveyStructure';

const AGL_SPREAD_WARNING_M = 20;

const GROUPINGS: {
  id: Grouping;
  label: string;
  column: string;
  total: string;
}[] = [
  { id: 'day', label: 'By day', column: 'Day', total: 'All days' },
  {
    id: 'aircraft',
    label: 'By aircraft',
    column: 'Aircraft',
    total: 'All aircraft',
  },
  { id: 'sortie', label: 'By sortie', column: 'Sortie', total: 'All sorties' },
  {
    id: 'transect',
    label: 'By transect',
    column: 'Transect',
    total: 'All transects',
  },
];

type Column = {
  id: string;
  header: string;
  right?: boolean;
  cell: (row: SummaryRow) => ReactNode;
  sort: (row: SummaryRow) => number | string;
  csv: (row: SummaryRow) => string | number;
};

const collator = new Intl.Collator(undefined, { numeric: true });

function plural(count: number, word: string, many = `${word}s`) {
  return `${count.toLocaleString()}\u00a0${count === 1 ? word : many}`;
}

function formatDuration(seconds: number) {
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes} min`;
  return `${hours} h ${String(minutes % 60).padStart(2, '0')} min`;
}

function formatKm(metres: number) {
  const km = metres / 1000;
  return `${km < 100 ? km.toFixed(1) : Math.round(km).toLocaleString()} km`;
}

const kmh = (speedMs: number | null) =>
  speedMs === null ? null : Math.round(speedMs * 3.6);

function columns(summary: Summary, grouping: Grouping): Column[] {
  const zone = summary.timeZone;
  const time = (t: number, row: SummaryRow) =>
    DateTime.fromSeconds(t, { zone }).toFormat(
      row.dayKeys.length > 1 ? 'd LLL HH:mm' : 'HH:mm',
    );
  const isoTime = (t: number) =>
    DateTime.fromSeconds(t, { zone }).toFormat("yyyy-MM-dd'T'HH:mm:ssZZ");
  const multipleAircraft = summary.aircraft.length > 1;

  const label: Column = {
    id: 'label',
    header: GROUPINGS.find((option) => option.id === grouping)!.column,
    cell: (row) => row.label,
    sort: (row) => (grouping === 'day' ? row.start : row.label),
    csv: (row) => row.label,
  };
  const day: Column = {
    id: 'day',
    header: 'Day',
    cell: (row) => row.day,
    sort: (row) => row.start,
    csv: (row) => row.day,
  };
  const aircraft: Column = {
    id: 'aircraft',
    header: 'Aircraft',
    cell: (row) => row.aircraft,
    sort: (row) => row.aircraft,
    csv: (row) => row.aircraft,
  };
  const sortie: Column = {
    id: 'sortie',
    header: 'Sortie',
    cell: (row) => row.sortie,
    sort: (row) => row.sortie,
    csv: (row) => row.sortie,
  };
  const count = (
    id: string,
    header: string,
    value: (row: SummaryRow) => number,
  ): Column => ({
    id,
    header,
    right: true,
    cell: (row) => value(row).toLocaleString(),
    sort: value,
    csv: value,
  });
  const days = count('days', 'Days', (row) => row.dayKeys.length);
  const sorties = count('sorties', 'Sorties', (row) => row.sortieKeys.length);
  const transects = count(
    'transects',
    'Transects',
    (row) => row.transectIds.length,
  );

  const metrics: Column[] = [
    {
      id: 'start',
      header: 'Start',
      cell: (row) => time(row.start, row),
      sort: (row) => row.start,
      csv: (row) => isoTime(row.start),
    },
    {
      id: 'stop',
      header: 'Stop',
      cell: (row) => time(row.stop, row),
      sort: (row) => row.stop,
      csv: (row) => isoTime(row.stop),
    },
    {
      id: 'duration',
      header: 'Duration',
      right: true,
      cell: (row) => formatDuration(row.durationS),
      sort: (row) => row.durationS,
      csv: (row) => Math.round(row.durationS / 60),
    },
    {
      id: 'distance',
      header: 'Distance',
      right: true,
      cell: (row) => formatKm(row.distanceM),
      sort: (row) => row.distanceM,
      csv: (row) => (row.distanceM / 1000).toFixed(2),
    },
    {
      id: 'speed',
      header: 'Avg speed',
      right: true,
      cell: (row) => (row.speedMs === null ? '—' : `${kmh(row.speedMs)} km/h`),
      sort: (row) => row.speedMs ?? -1,
      csv: (row) => kmh(row.speedMs) ?? '',
    },
    {
      id: 'agl',
      header: 'Avg AGL',
      right: true,
      cell: (row) => <AglCell row={row} />,
      sort: (row) => row.aglMean ?? -1,
      csv: (row) => (row.aglMean === null ? '' : row.aglMean.toFixed(1)),
    },
    {
      id: 'gsd',
      header: 'Avg GSD',
      right: true,
      cell: (row) =>
        row.gsdCm === null ? (
          '—'
        ) : (
          <span
            title={row.gsdByCamera
              .map((camera) => `${camera.name}: ${camera.gsdCm.toFixed(2)} cm`)
              .join('\n')}
          >
            {row.gsdCm.toFixed(2)} cm
          </span>
        ),
      sort: (row) => row.gsdCm ?? -1,
      csv: (row) => (row.gsdCm === null ? '' : row.gsdCm.toFixed(3)),
    },
    count('images', 'Images', (row) => row.imageCount),
  ];

  const context: Record<Grouping, Column[]> = {
    day: [sorties, transects],
    aircraft: [days, sorties, transects],
    sortie: [day, ...(multipleAircraft ? [aircraft] : []), transects],
    transect: [sortie, ...(multipleAircraft ? [aircraft] : [])],
  };
  return [label, ...context[grouping], ...metrics];
}

function AglCell({ row }: { row: SummaryRow }) {
  if (row.aglMean === null) return '—';
  const spread = Math.round(row.aglSd ?? 0);
  const varied = spread > AGL_SPREAD_WARNING_M;
  return (
    <span
      className={cn(varied && 'text-warning')}
      title={
        varied
          ? `AGL varied a lot (standard deviation ${spread} m)`
          : `Standard deviation ${spread} m`
      }
    >
      {Math.round(row.aglMean)} m{' '}
      <span className={cn(!varied && 'text-muted-foreground')}>± {spread}</span>
      {varied && <TriangleAlertIcon className='ml-1 inline size-3.5' />}
    </span>
  );
}

function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { id: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div
      role='radiogroup'
      aria-label={label}
      className='inline-flex w-fit border border-white/30'
    >
      {options.map((option) => (
        <button
          key={option.id}
          type='button'
          role='radio'
          aria-checked={value === option.id}
          onClick={() => onChange(option.id)}
          className={cn(
            'px-3 py-1.5 text-base leading-normal transition-colors',
            value === option.id ? 'bg-primary text-white' : 'hover:bg-white/10',
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function Tile({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail?: string;
}) {
  return (
    <div className='border border-white/15 bg-white/[0.07] px-3 py-2'>
      <div className='text-xs text-muted-foreground'>{label}</div>
      <div className='text-xl font-semibold tabular-nums'>{value}</div>
      {detail && <div className='text-xs text-muted-foreground'>{detail}</div>}
    </div>
  );
}

function downloadCsv(filename: string, cols: Column[], rows: SummaryRow[]) {
  const lines = [
    cols.map((column) => escapeCsvValue(column.header)).join(','),
    ...rows.map((row) =>
      cols.map((column) => escapeCsvValue(column.csv(row))).join(','),
    ),
  ];
  const blob = new Blob([lines.join('\n')], {
    type: 'text/csv;charset=utf-8;',
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

export default function FlightSummary({
  images,
  cameras,
  loading,
  projectName,
}: {
  images: FlightImage[];
  cameras: CameraSpec[];
  loading: boolean;
  projectName: string;
}) {
  const summary = useMemo(
    () => (loading ? null : buildFlightSummary(images, cameras)),
    [images, cameras, loading],
  );
  const [grouping, setGrouping] = useState<Grouping>('sortie');
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<{ id: string; asc: boolean } | null>(null);

  const groupings = useMemo(
    () =>
      summary
        ? GROUPINGS.filter((option) => summary.rows[option.id].length > 0)
        : [],
    [summary],
  );
  const shown = groupings.some((option) => option.id === grouping)
    ? grouping
    : 'day';
  const cols = useMemo(
    () => (summary ? columns(summary, shown) : []),
    [summary, shown],
  );
  const filterOptions = useMemo(() => {
    if (!summary) return [];
    if (shown === 'sortie')
      return [...summary.dayLabels].sort().map(([key, label]) => ({
        key,
        label,
      }));
    if (shown === 'transect')
      return summary.rows.sortie.map((row) => ({
        key: row.key,
        label: `${row.label} · ${row.day}${
          summary.aircraft.length > 1 ? ` · ${row.aircraft}` : ''
        }`,
      }));
    return [];
  }, [summary, shown]);

  const rows = useMemo(() => {
    if (!summary) return [];
    let list = summary.rows[shown];
    if (filter && shown === 'sortie')
      list = list.filter((row) => row.dayKeys.includes(filter));
    if (filter && shown === 'transect')
      list = list.filter((row) => row.sortieKeys.includes(filter));
    const column = sort && cols.find((col) => col.id === sort.id);
    if (!column) return list;
    return [...list].sort((a, b) => {
      const x = column.sort(a);
      const y = column.sort(b);
      const order =
        typeof x === 'number' && typeof y === 'number'
          ? x - y
          : collator.compare(String(x), String(y));
      return sort!.asc ? order : -order;
    });
  }, [summary, shown, filter, sort, cols]);

  const totalLabel = GROUPINGS.find((option) => option.id === shown)!.total;
  const totals = useMemo(
    () => (summary && rows.length ? summary.combine(rows, totalLabel) : null),
    [summary, rows, totalLabel],
  );

  const changeGrouping = (next: Grouping) => {
    setGrouping(next);
    setFilter('');
    setSort(null);
  };
  const changeSort = (id: string) =>
    setSort((current) =>
      current?.id === id ? { id, asc: !current.asc } : { id, asc: true },
    );

  const header = (
    <SectionTitle
      action={
        <Button
          variant='outline-light'
          size='sm'
          disabled={!totals}
          onClick={() =>
            downloadCsv(
              `${projectName || 'survey'}-flights-by-${shown}.csv`,
              cols,
              totals ? [...rows, totals] : rows,
            )
          }
        >
          <DownloadIcon className='size-3.5' />
          Export CSV
        </Button>
      }
      className='mt-6'
    >
      Flight summary
    </SectionTitle>
  );

  if (loading)
    return (
      <div className='flex flex-col gap-3'>
        {header}
        <div className='text-muted-foreground'>
          <Spinner animation='border' size='sm' /> Loading images...
        </div>
      </div>
    );
  if (!summary)
    return (
      <div className='flex flex-col gap-3'>
        {header}
        <div className='text-sm text-muted-foreground italic'>
          No image timestamps to summarise.
        </div>
      </div>
    );

  const { total, transectTotal } = summary;
  const zoneLabel = `${summary.timeZone}, ${DateTime.fromSeconds(total.start, {
    zone: summary.timeZone,
  }).toFormat("'UTC'Z")}`;
  const gapText = formatDuration(summary.sortieGapS);
  const between = summary.sortiesFromTransects ? 'transects' : 'images';
  const hints: Record<Grouping, string> = {
    day: 'Calendar days in the survey area.',
    aircraft: 'Cameras that take pictures together count as one aircraft.',
    sortie: `A new sortie starts after a gap of more than ${gapText} between ${between}.`,
    transect: `${
      summary.transectsDetected
        ? 'No transects saved yet, so they are detected the same way as Define Transects.'
        : 'Transects from Define Transects.'
    } One flown in more than one sortie has a row for each.`,
  };

  return (
    <div className='flex flex-col gap-3'>
      {header}
      <div className='grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6'>
        <Tile
          label='Flying time'
          value={formatDuration(total.durationS)}
          detail={[
            plural(total.dayKeys.length, 'day'),
            plural(total.sortieKeys.length, 'sortie'),
            ...(summary.aircraft.length > 1
              ? [plural(summary.aircraft.length, 'aircraft', 'aircraft')]
              : []),
          ].join(' · ')}
        />
        <Tile
          label='Distance'
          value={formatKm(total.distanceM)}
          detail={
            transectTotal
              ? `${formatKm(transectTotal.distanceM)} on transects`
              : undefined
          }
        />
        <Tile
          label='Avg ground speed'
          value={total.speedMs === null ? '—' : `${kmh(total.speedMs)} km/h`}
          detail={
            total.speedMs === null
              ? undefined
              : `${Math.round(total.speedMs * 1.943844)} kn`
          }
        />
        <Tile
          label='Avg AGL'
          value={
            total.aglMean === null ? '—' : `${Math.round(total.aglMean)} m`
          }
          detail={
            total.aglMean === null
              ? undefined
              : `${Math.round(total.aglMean * 3.28084)} ft · ± ${Math.round(
                  total.aglSd ?? 0,
                )} m`
          }
        />
        <Tile
          label='Avg GSD'
          value={total.gsdCm === null ? '—' : `${total.gsdCm.toFixed(2)} cm`}
          detail={
            total.gsdCm === null ? 'Camera specs missing' : 'At image centre'
          }
        />
        {transectTotal ? (
          <Tile
            label='Transects'
            value={transectTotal.transectIds.length.toLocaleString()}
            detail={
              summary.transectsDetected
                ? `Detected, not saved · ${plural(total.imageCount, 'image')}`
                : plural(total.imageCount, 'image')
            }
          />
        ) : (
          <Tile label='Images' value={total.imageCount.toLocaleString()} />
        )}
      </div>

      <div className='flex flex-wrap items-center gap-3'>
        <Segmented
          label='Group flights by'
          options={groupings}
          value={shown}
          onChange={changeGrouping}
        />
        {filterOptions.length > 1 && (
          <NativeSelect
            aria-label={shown === 'sortie' ? 'Day' : 'Sortie'}
            className='w-auto'
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          >
            <NativeSelectOption value=''>
              {shown === 'sortie' ? 'All days' : 'All sorties'}
            </NativeSelectOption>
            {filterOptions.map((option) => (
              <NativeSelectOption key={option.key} value={option.key}>
                {option.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
        <small className='text-muted-foreground'>{hints[shown]}</small>
      </div>

      <GridTable className='max-h-[480px] overflow-auto'>
        <table className='w-full border-collapse text-[13px] tabular-nums'>
          <thead className='sticky top-0 z-10'>
            <tr>
              {cols.map((column) => (
                <th
                  key={column.id}
                  aria-sort={
                    sort?.id === column.id
                      ? sort.asc
                        ? 'ascending'
                        : 'descending'
                      : undefined
                  }
                  className={cn(
                    'cursor-pointer bg-table-head px-2.5 py-2 text-sm font-bold whitespace-nowrap text-white select-none',
                    column.right ? 'text-right' : 'text-left',
                  )}
                  tabIndex={0}
                  onClick={() => changeSort(column.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      changeSort(column.id);
                    }
                  }}
                >
                  {column.header}
                  {sort?.id === column.id ? (sort.asc ? ' ▲' : ' ▼') : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr
                key={row.key}
                className={cn(
                  'border-b border-white/[0.08] hover:bg-white/[0.075]',
                  index % 2 === 0 && 'bg-black/5',
                )}
              >
                {cols.map((column) => (
                  <td
                    key={column.id}
                    className={cn(
                      'px-2.5 py-1.5 whitespace-nowrap',
                      column.right && 'text-right',
                    )}
                  >
                    {column.cell(row)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          {totals && (
            <tfoot className='sticky bottom-0'>
              <tr className='border-t-2 border-white/25 bg-table-head font-bold'>
                {cols.map((column) => (
                  <td
                    key={column.id}
                    className={cn(
                      'px-2.5 py-2 whitespace-nowrap',
                      column.right && 'text-right',
                    )}
                  >
                    {column.cell(totals)}
                  </td>
                ))}
              </tr>
            </tfoot>
          )}
        </table>
      </GridTable>

      <div className='flex flex-col gap-1 text-xs text-muted-foreground'>
        <span>
          Times are local to the survey area ({zoneLabel}). Start and stop are
          the first and last image, so duration is time spent taking pictures.
          Distance and speed follow one camera per aircraft; a gap of over a
          minute counts as a straight line.
        </span>
        <span>
          A sortie ends at a gap between {between} longer than mean + 3 SD of
          the usual gaps, and never shorter than 20 minutes ({gapText} for this
          survey). GSD = sensor width × AGL ÷ (focal length × image width),
          corrected for camera tilt.
        </span>
        {summary.aircraft.length > 1 && (
          <span>
            {summary.aircraft
              .map(
                (plane) =>
                  `${plane.label}: ${[...plane.cameras].sort().join(', ')}`,
              )
              .join(' · ')}
          </span>
        )}
        {summary.camerasWithoutSpecs.length > 0 && (
          <span className='text-warning'>
            <TriangleAlertIcon className='mr-1 inline size-3.5' />
            No focal length or sensor width for{' '}
            {summary.camerasWithoutSpecs.join(', ')}, so{' '}
            {summary.camerasWithoutSpecs.length === 1 ? 'its' : 'their'} images
            are left out of GSD. Add them on Edit Cameras.
          </span>
        )}
        {summary.untimedImages > 0 && (
          <span>
            {plural(summary.untimedImages, 'image')} without a timestamp{' '}
            {summary.untimedImages === 1 ? 'is' : 'are'} left out.
          </span>
        )}
      </div>
    </div>
  );
}
