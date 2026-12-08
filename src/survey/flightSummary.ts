import tzlookup from '@photostructure/tz-lookup';
import { DateTime } from 'luxon';
import { detectTransects } from '../../amplify/functions/shared/detectTransects';
import { isOnEffort, type BoundaryStatus } from '../../shared/boundaryStatus';
import { onEffortImages } from './transectStrata';

export type FlightImage = {
  id: string;
  cameraId: string | null;
  transectId: string | null;
  boundaryStatus: BoundaryStatus | null;
  latitude: number | null;
  longitude: number | null;
  altitude_agl: number | null;
  width: number | null;
  // Seconds since the epoch.
  timestamp: number | null;
};

export type CameraSpec = {
  id: string;
  name: string;
  focalLengthMm?: number | null;
  sensorWidthMm?: number | null;
  tiltDegrees?: number | null;
};

export type Grouping = 'day' | 'aircraft' | 'sortie' | 'transect';

type CameraGsd = { name: string; gsdCm: number; sum: number; count: number };

export type SummaryRow = {
  key: string;
  label: string;
  day: string;
  aircraft: string;
  sortie: string;
  dayKeys: string[];
  aircraftIds: number[];
  sortieKeys: string[];
  transectIds: string[];
  start: number;
  stop: number;
  durationS: number;
  distanceM: number;
  movingDistanceM: number;
  movingTimeS: number;
  speedMs: number | null;
  aglSum: number;
  aglSumSq: number;
  aglCount: number;
  aglMean: number | null;
  aglSd: number | null;
  gsdCm: number | null;
  gsdByCamera: CameraGsd[];
  imageCount: number;
};

export type FlightSummary = {
  timeZone: string;
  aircraft: { label: string; cameras: string[] }[];
  dayLabels: Map<string, string>;
  sortieLabels: Map<string, string>;
  rows: Record<Grouping, SummaryRow[]>;
  total: SummaryRow;
  transectTotal: SummaryRow | null;
  // Merges rows, e.g. for the totals of a filtered table.
  combine: (rows: SummaryRow[], label: string) => SummaryRow;
  sortieGapS: number;
  sortiesFromTransects: boolean;
  // No transects saved yet, so they were detected as Define Transects would.
  transectsDetected: boolean;
  camerasWithoutSpecs: string[];
  untimedImages: number;
};

export const MIN_SORTIE_GAP_S = 20 * 60;
const MAX_MOVING_GAP_S = 60;
const MAX_SPEED_MS = 100;
const SAME_TIME_S = 2;
const SAME_AIRCRAFT_M = 500;
const PAIR_SAMPLE = 3000;

type Timed = FlightImage & { t: number; camera: string; day: string };
type Tagged = Timed & { aircraft: number; sortie: string };

export function haversineM(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(a)));
}

const hasGps = (image: FlightImage) =>
  Number.isFinite(image.latitude) &&
  Number.isFinite(image.longitude) &&
  !(image.latitude === 0 && image.longitude === 0);

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function surveyTimeZone(images: Timed[]) {
  const located = images.filter(hasGps);
  if (located.length === 0)
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    return tzlookup(
      median(located.map((image) => image.latitude!)),
      median(located.map((image) => image.longitude!)),
    );
  } catch {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
}

function nearestIndex(times: number[], t: number) {
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(times[lo - 1] - t) <= Math.abs(times[lo] - t))
    return lo - 1;
  return lo;
}

// Cameras on one aircraft fire at the same moments from the same place.
function sameAircraft(a: Timed[], b: Timed[]) {
  const times = b.map((image) => image.t);
  const step = Math.max(1, Math.floor(a.length / PAIR_SAMPLE));
  let matched = 0;
  let located = 0;
  let together = 0;
  for (let i = 0; i < a.length; i += step) {
    const other = b[nearestIndex(times, a[i].t)];
    if (Math.abs(other.t - a[i].t) > SAME_TIME_S) continue;
    matched++;
    if (!hasGps(a[i]) || !hasGps(other)) continue;
    located++;
    const apart = haversineM(
      a[i].latitude!,
      a[i].longitude!,
      other.latitude!,
      other.longitude!,
    );
    if (apart <= SAME_AIRCRAFT_M) together++;
  }
  if (matched < 10) return false;
  return located >= 10 ? together / located >= 0.8 : true;
}

function groupAircraft(byCamera: Map<string, Timed[]>) {
  const cameras = [...byCamera.keys()];
  const parent = new Map(cameras.map((camera) => [camera, camera]));
  const find = (camera: string): string => {
    const up = parent.get(camera)!;
    if (up === camera) return camera;
    const root = find(up);
    parent.set(camera, root);
    return root;
  };
  for (let i = 0; i < cameras.length; i++) {
    for (let j = i + 1; j < cameras.length; j++) {
      if (find(cameras[i]) === find(cameras[j])) continue;
      const a = byCamera.get(cameras[i])!;
      const b = byCamera.get(cameras[j])!;
      const [small, large] = a.length <= b.length ? [a, b] : [b, a];
      if (sameAircraft(small, large))
        parent.set(find(cameras[i]), find(cameras[j]));
    }
  }
  const groups = new Map<string, string[]>();
  for (const camera of cameras) {
    const root = find(camera);
    groups.set(root, [...(groups.get(root) ?? []), camera]);
  }
  const firstTime = (members: string[]) =>
    Math.min(...members.map((camera) => byCamera.get(camera)![0].t));
  return [...groups.values()].sort((a, b) => firstTime(a) - firstTime(b));
}

const meanSd = (sum: number, sumSq: number, count: number) => {
  const mean = sum / count;
  return { mean, sd: Math.sqrt(Math.max(0, sumSq / count - mean ** 2)) };
};

// Mean + 3 SD of the usual gaps. Each gap is judged against the others, and
// flagged gaps are dropped round by round so breaks cannot mask each other.
export function sortieGapThreshold(gaps: number[]) {
  let kept = gaps;
  while (kept.length > 1) {
    const sum = kept.reduce((total, gap) => total + gap, 0);
    const sumSq = kept.reduce((total, gap) => total + gap * gap, 0);
    const next = kept.filter((gap) => {
      const others = meanSd(sum - gap, sumSq - gap * gap, kept.length - 1);
      return gap <= others.mean + 3 * others.sd;
    });
    if (next.length === kept.length || next.length === 0) break;
    kept = next;
  }
  if (kept.length === 0) return MIN_SORTIE_GAP_S;
  const { mean, sd } = meanSd(
    kept.reduce((total, gap) => total + gap, 0),
    kept.reduce((total, gap) => total + gap * gap, 0),
    kept.length,
  );
  return Math.max(mean + 3 * sd, MIN_SORTIE_GAP_S);
}

// Outside images are left out of transects, as on the Transects tab.
const transectOf = (image: FlightImage) =>
  image.transectId && isOnEffort(image.boundaryStatus)
    ? image.transectId
    : null;

type Gap = {
  group: string;
  size: number;
  cut: number;
  betweenTransects: boolean;
};

// Gaps along each aircraft's image timeline for the day, so a transect that
// spans a break cannot hide it.
function timelineGaps(images: Timed[], groupOf: (image: Timed) => string) {
  const last = new Map<string, Timed>();
  const gaps: Gap[] = [];
  for (const image of images) {
    const group = groupOf(image);
    const previous = last.get(group);
    last.set(group, image);
    if (!previous) continue;
    gaps.push({
      group,
      size: image.t - previous.t,
      cut: (image.t + previous.t) / 2,
      betweenTransects: transectOf(image) !== transectOf(previous),
    });
  }
  return gaps;
}

function gsdCm(image: FlightImage, spec: CameraSpec | undefined) {
  const agl = image.altitude_agl;
  const width = image.width;
  const focal = spec?.focalLengthMm;
  const sensor = spec?.sensorWidthMm;
  if (!agl || agl <= 0 || !width || !focal || !sensor) return null;
  const tilt = ((spec?.tiltDegrees ?? 0) * Math.PI) / 180;
  return (sensor * agl * 100) / (focal * width * Math.cos(tilt));
}

function track(images: Tagged[]) {
  const counts = new Map<string, number>();
  for (const image of images)
    if (hasGps(image))
      counts.set(image.camera, (counts.get(image.camera) ?? 0) + 1);
  const camera = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  const points = images
    .filter((image) => image.camera === camera && hasGps(image))
    .sort((a, b) => a.t - b.t);
  let distance = 0;
  let movingDistance = 0;
  let movingTime = 0;
  for (let i = 1; i < points.length; i++) {
    const dt = points[i].t - points[i - 1].t;
    if (dt <= 0) continue;
    const d = haversineM(
      points[i - 1].latitude!,
      points[i - 1].longitude!,
      points[i].latitude!,
      points[i].longitude!,
    );
    if (d / dt > MAX_SPEED_MS) continue;
    distance += d;
    if (dt <= MAX_MOVING_GAP_S) {
      movingDistance += d;
      movingTime += dt;
    }
  }
  return { distance, movingDistance, movingTime };
}

export function buildFlightSummary(
  images: FlightImage[],
  cameras: CameraSpec[],
): FlightSummary | null {
  const transectsDetected = !images.some((image) => transectOf(image));
  const detected = transectsDetected
    ? new Map(
        detectTransects(onEffortImages(images).images).map(
          ({ id, transectIndex }) => [id, `detected-${transectIndex}`],
        ),
      )
    : null;
  const timed: Timed[] = [];
  for (const image of images)
    if (Number.isFinite(image.timestamp) && image.timestamp! > 0)
      timed.push({
        ...image,
        transectId: detected
          ? (detected.get(image.id) ?? null)
          : image.transectId,
        t: image.timestamp!,
        camera: image.cameraId ?? 'none',
        day: '',
      });
  if (timed.length === 0) return null;
  timed.sort((a, b) => a.t - b.t);

  const specById = new Map(cameras.map((camera) => [camera.id, camera]));
  const cameraName = (camera: string) =>
    specById.get(camera)?.name ?? 'Survey camera';
  const timeZone = surveyTimeZone(timed);
  const years = new Set(
    [timed[0].t, timed[timed.length - 1].t].map(
      (t) => DateTime.fromSeconds(t, { zone: timeZone }).year,
    ),
  );
  const dayPattern = years.size > 1 ? 'ccc d LLL yyyy' : 'ccc d LLL';
  const dayFormat = new Map<string, string>();
  const dayByMinute = new Map<number, string>();
  for (const image of timed) {
    const minute = Math.floor(image.t / 60);
    let key = dayByMinute.get(minute);
    if (key === undefined) {
      const date = DateTime.fromSeconds(minute * 60, { zone: timeZone });
      key = date.toISODate()!;
      dayByMinute.set(minute, key);
      if (!dayFormat.has(key)) dayFormat.set(key, date.toFormat(dayPattern));
    }
    image.day = key;
  }

  const byCamera = new Map<string, Timed[]>();
  for (const image of timed) {
    const list = byCamera.get(image.camera);
    if (list) list.push(image);
    else byCamera.set(image.camera, [image]);
  }
  const aircraftGroups = groupAircraft(byCamera);
  const aircraftOf = new Map<string, number>();
  aircraftGroups.forEach((members, index) =>
    members.forEach((camera) => aircraftOf.set(camera, index)),
  );
  const multipleAircraft = aircraftGroups.length > 1;
  const aircraftLabel = (index: number) => `Aircraft ${index + 1}`;

  const groupOf = (image: Timed) =>
    `${aircraftOf.get(image.camera)}|${image.day}`;
  const sortiesFromTransects = timed.some((image) => transectOf(image));
  const gaps = timelineGaps(timed, groupOf);
  const sortieGapS = sortieGapThreshold(
    gaps
      .filter((gap) => !sortiesFromTransects || gap.betweenTransects)
      .map((gap) => gap.size),
  );
  const cuts = new Map<string, number[]>();
  for (const gap of gaps) {
    if (gap.size <= sortieGapS) continue;
    const list = cuts.get(gap.group);
    if (list) list.push(gap.cut);
    else cuts.set(gap.group, [gap.cut]);
  }

  const localSortie = (image: Timed) => {
    const group = groupOf(image);
    const list = cuts.get(group) ?? [];
    let index = 0;
    while (index < list.length && image.t > list[index]) index++;
    return `${group}|${index}`;
  };
  const sortieFirst = new Map<string, number>();
  for (const image of timed) {
    const sortie = localSortie(image);
    if (!sortieFirst.has(sortie)) sortieFirst.set(sortie, image.t);
  }
  const sortieNumber = new Map(
    [...sortieFirst]
      .sort((a, b) => a[1] - b[1])
      .map(([sortie], index) => [sortie, index + 1]),
  );

  const tagged: Tagged[] = timed.map((image) => ({
    ...image,
    aircraft: aircraftOf.get(image.camera)!,
    sortie: localSortie(image),
  }));

  // Same numbering as the Transects tab: by the first on-effort image.
  const transectFirst = new Map<string, number>();
  for (const image of tagged) {
    const transect = transectOf(image);
    if (transect && !transectFirst.has(transect))
      transectFirst.set(transect, image.t);
  }
  const transectNumber = new Map(
    [...transectFirst]
      .sort((a, b) => a[1] - b[1])
      .map(([id], index) => [id, index + 1]),
  );

  const sortieLabel = (sortie: string) => `Sortie ${sortieNumber.get(sortie)}`;
  const join = (labels: string[], plural: string) =>
    labels.length === 1 ? labels[0] : `${labels.length} ${plural}`;

  type Raw = Omit<
    SummaryRow,
    'day' | 'aircraft' | 'sortie' | 'speedMs' | 'aglMean' | 'aglSd' | 'gsdCm'
  >;
  const finish = (raw: Raw): SummaryRow => {
    const aglMean = raw.aglCount ? raw.aglSum / raw.aglCount : null;
    const gsd = raw.gsdByCamera.reduce(
      (total, camera) => ({
        sum: total.sum + camera.sum,
        count: total.count + camera.count,
      }),
      { sum: 0, count: 0 },
    );
    return {
      ...raw,
      day: join(
        raw.dayKeys.map((day) => dayFormat.get(day)!),
        'days',
      ),
      aircraft: join(raw.aircraftIds.map(aircraftLabel), 'aircraft'),
      sortie: join(raw.sortieKeys.map(sortieLabel), 'sorties'),
      speedMs:
        raw.movingTimeS > 0 ? raw.movingDistanceM / raw.movingTimeS : null,
      aglMean,
      aglSd:
        aglMean === null
          ? null
          : Math.sqrt(Math.max(0, raw.aglSumSq / raw.aglCount - aglMean ** 2)),
      gsdCm: gsd.count ? gsd.sum / gsd.count : null,
    };
  };
  const bySortieNumber = (a: string, b: string) =>
    sortieNumber.get(a)! - sortieNumber.get(b)!;
  const cameraGsd = (entries: Map<string, { sum: number; count: number }>) =>
    [...entries]
      .map(([name, entry]) => ({
        name,
        gsdCm: entry.sum / entry.count,
        ...entry,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

  const summarise = (key: string, label: string, rows: Tagged[]) => {
    const bySortie = new Map<string, Tagged[]>();
    const days = new Set<string>();
    const aircraft = new Set<number>();
    const transects = new Set<string>();
    let aglSum = 0;
    let aglSumSq = 0;
    let aglCount = 0;
    const gsdCamera = new Map<string, { sum: number; count: number }>();
    for (const image of rows) {
      const list = bySortie.get(image.sortie);
      if (list) list.push(image);
      else bySortie.set(image.sortie, [image]);
      days.add(image.day);
      aircraft.add(image.aircraft);
      const transect = transectOf(image);
      if (transect) transects.add(transect);
      if (image.altitude_agl && image.altitude_agl > 0) {
        aglSum += image.altitude_agl;
        aglSumSq += image.altitude_agl ** 2;
        aglCount++;
      }
      const gsd = gsdCm(image, specById.get(image.camera));
      if (gsd !== null) {
        const name = cameraName(image.camera);
        const entry = gsdCamera.get(name) ?? { sum: 0, count: 0 };
        entry.sum += gsd;
        entry.count++;
        gsdCamera.set(name, entry);
      }
    }
    let durationS = 0;
    let distanceM = 0;
    let movingDistanceM = 0;
    let movingTimeS = 0;
    for (const list of bySortie.values()) {
      durationS += list[list.length - 1].t - list[0].t;
      const stats = track(list);
      distanceM += stats.distance;
      movingDistanceM += stats.movingDistance;
      movingTimeS += stats.movingTime;
    }
    return finish({
      key,
      label,
      dayKeys: [...days].sort(),
      aircraftIds: [...aircraft].sort((a, b) => a - b),
      sortieKeys: [...bySortie.keys()].sort(bySortieNumber),
      transectIds: [...transects],
      start: rows[0].t,
      stop: rows[rows.length - 1].t,
      durationS,
      distanceM,
      movingDistanceM,
      movingTimeS,
      aglSum,
      aglSumSq,
      aglCount,
      gsdByCamera: cameraGsd(gsdCamera),
      imageCount: rows.length,
    });
  };

  const combine = (rows: SummaryRow[], label: string): SummaryRow => {
    const union = <T>(pick: (row: SummaryRow) => T[]) => [
      ...new Set(rows.flatMap(pick)),
    ];
    const sum = (pick: (row: SummaryRow) => number) =>
      rows.reduce((total, row) => total + pick(row), 0);
    const gsdCamera = new Map<string, { sum: number; count: number }>();
    for (const row of rows)
      for (const camera of row.gsdByCamera) {
        const entry = gsdCamera.get(camera.name) ?? { sum: 0, count: 0 };
        entry.sum += camera.sum;
        entry.count += camera.count;
        gsdCamera.set(camera.name, entry);
      }
    return finish({
      key: label,
      label,
      dayKeys: union((row) => row.dayKeys).sort(),
      aircraftIds: union((row) => row.aircraftIds).sort((a, b) => a - b),
      sortieKeys: union((row) => row.sortieKeys).sort(bySortieNumber),
      transectIds: union((row) => row.transectIds),
      start: Math.min(...rows.map((row) => row.start)),
      stop: Math.max(...rows.map((row) => row.stop)),
      durationS: sum((row) => row.durationS),
      distanceM: sum((row) => row.distanceM),
      movingDistanceM: sum((row) => row.movingDistanceM),
      movingTimeS: sum((row) => row.movingTimeS),
      aglSum: sum((row) => row.aglSum),
      aglSumSq: sum((row) => row.aglSumSq),
      aglCount: sum((row) => row.aglCount),
      gsdByCamera: cameraGsd(gsdCamera),
      imageCount: sum((row) => row.imageCount),
    });
  };

  const groupRows = (
    keyOf: (image: Tagged) => string | null,
    labelOf: (key: string, first: Tagged) => string,
  ) => {
    const groups = new Map<string, Tagged[]>();
    for (const image of tagged) {
      const key = keyOf(image);
      if (key === null) continue;
      const list = groups.get(key);
      if (list) list.push(image);
      else groups.set(key, [image]);
    }
    return [...groups]
      .map(([key, rows]) => summarise(key, labelOf(key, rows[0]), rows))
      .sort((a, b) => a.start - b.start);
  };

  const transectParts = new Map<string, Set<string>>();
  for (const image of tagged) {
    const transect = transectOf(image);
    if (transect)
      transectParts.set(
        transect,
        (transectParts.get(transect) ?? new Set()).add(image.sortie),
      );
  }
  // A transect flown in more than one sortie gets a row per sortie.
  const transectLabel = (id: string, first: Tagged) => {
    const base = `Transect ${transectNumber.get(id)}`;
    const parts = [...transectParts.get(id)!].map((sortie) => {
      const [aircraft, day] = sortie.split('|');
      return { sortie, aircraft, day };
    });
    if (parts.length === 1) return base;
    const [aircraft, day] = first.sortie.split('|');
    const suffix: string[] = [];
    if (new Set(parts.map((part) => part.day)).size > 1)
      suffix.push(
        DateTime.fromSeconds(first.t, { zone: timeZone }).toFormat('d LLL'),
      );
    if (new Set(parts.map((part) => part.aircraft)).size > 1)
      suffix.push(aircraftLabel(first.aircraft));
    const same = parts
      .filter((part) => part.aircraft === aircraft && part.day === day)
      .map((part) => sortieNumber.get(part.sortie)!)
      .sort((a, b) => a - b);
    if (same.length > 1)
      suffix.push(`part ${same.indexOf(sortieNumber.get(first.sortie)!) + 1}`);
    return `${base} · ${suffix.join(' · ')}`;
  };

  const rows: Record<Grouping, SummaryRow[]> = {
    day: groupRows(
      (image) => image.day,
      (key) => dayFormat.get(key)!,
    ),
    aircraft: multipleAircraft
      ? groupRows(
          (image) => String(image.aircraft),
          (key) => aircraftLabel(Number(key)),
        )
      : [],
    sortie: groupRows(
      (image) => image.sortie,
      (key) => sortieLabel(key),
    ),
    transect: groupRows(
      (image) => {
        const transect = transectOf(image);
        return transect ? `${transect}|${image.sortie}` : null;
      },
      (_key, first) => transectLabel(transectOf(first)!, first),
    ),
  };

  return {
    timeZone,
    aircraft: aircraftGroups.map((members, index) => ({
      label: aircraftLabel(index),
      cameras: members.map(cameraName),
    })),
    dayLabels: dayFormat,
    sortieLabels: new Map(
      [...sortieNumber.keys()].map((sortie) => [sortie, sortieLabel(sortie)]),
    ),
    rows,
    total: combine(rows.sortie, 'Total'),
    transectTotal: rows.transect.length
      ? combine(rows.transect, 'All transects')
      : null,
    combine,
    sortieGapS,
    sortiesFromTransects,
    transectsDetected: transectsDetected && sortiesFromTransects,
    camerasWithoutSpecs: [...byCamera.keys()]
      .filter((camera) => {
        const spec = specById.get(camera);
        return !spec?.focalLengthMm || !spec?.sensorWidthMm;
      })
      .map(cameraName),
    untimedImages: images.length - timed.length,
  };
}
