import { perpendicularDistance } from './distanceSampling';

const HERD_GAP_M = 150;
// A long chained cluster should not make every neighbour reachable.
const MAX_RADIUS_M = 300;
// Assume one escape burst followed by walking.
const BURST_M = 500;
const WALK_MPS = 0.5;
const TURN_S = 5 * 60;
const SAME_LINE_M = 50;
const BASE_SIGMA_M = 30;
const NO_OPTICS_SIGMA_M = 250;
const EARTH_RADIUS_M = 6_371_000;

export type HerdImage = {
  id: string;
  transectId?: string | null;
  cameraId?: string | null;
  timestamp?: number | null;
  latitude?: number | null;
  longitude?: number | null;
  altitude_agl?: number | null;
  width?: number | null;
  height?: number | null;
};

export type HerdCamera = {
  id: string;
  name?: string | null;
  focalLengthMm?: number | null;
  sensorWidthMm?: number | null;
  tiltDegrees?: number | null;
};

export type HerdAnnotation = {
  id: string;
  imageId: string;
  categoryId: string;
  x: number;
  y: number;
  objectId?: string | null;
  outsideBoundary?: boolean | null;
  crossTransect?: boolean | null;
  source?: string | null;
};

export type Sighting = {
  key: string;
  transectId: string;
  primaryIds: string[];
  annotationIds: string[];
  count: number;
  x: number;
  y: number;
  radius: number;
  sigma: number;
  time: number;
  line: number;
  transectSeconds: number;
  bestImageId: string;
};

export type HerdCandidate = {
  earlier: Sighting;
  later: Sighting;
  distanceM: number;
  deltaSeconds: number;
};

type GroundPoint = { x: number; y: number; sigma: number };

function cameraSide(camera: HerdCamera | undefined): -1 | 1 | 0 {
  const name = camera?.name ?? '';
  if (/\b(left|port|l)\b/i.test(name)) return -1;
  if (/\b(right|starboard|stbd|r)\b/i.test(name)) return 1;
  return 0;
}

function toLocal(lat: number, lng: number, lat0: number): [number, number] {
  const rad = Math.PI / 180;
  return [
    EARTH_RADIUS_M * lng * rad * Math.cos(lat0 * rad),
    EARTH_RADIUS_M * lat * rad,
  ];
}

// Match Jolly's image eligibility rules.
function isCountable(image: HerdImage, camera: HerdCamera | undefined) {
  return (
    !!image.transectId &&
    Number.isFinite(image.latitude) &&
    Number.isFinite(image.longitude) &&
    Number.isFinite(image.timestamp) &&
    Number.isFinite(image.altitude_agl) &&
    image.altitude_agl! >= 0 &&
    !!camera &&
    Number.isFinite(camera.focalLengthMm) &&
    camera.focalLengthMm! > 0 &&
    Number.isFinite(camera.sensorWidthMm) &&
    camera.sensorWidthMm! > 0 &&
    Number.isFinite(camera.tiltDegrees)
  );
}

function trimmedMean(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const trim = Math.floor(sorted.length * 0.2);
  const kept = sorted.slice(trim, sorted.length - trim);
  const used = kept.length > 0 ? kept : sorted;
  return used.reduce((sum, value) => sum + value, 0) / used.length;
}

// Mirrors Jolly's calculateCameraStrip: a strip counts only when it covers positive area.
function usableStrips(
  images: HerdImage[],
  stripOf: (image: HerdImage) => string,
): Set<string> {
  const byTime = [...images].sort(
    (a, b) =>
      a.timestamp! - b.timestamp! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const sequence = new Map<string, number>();
  const trackLength = new Map<string, number>();
  const strips = new Map<string, HerdImage[]>();
  for (const image of byTime) {
    const track = `${image.transectId}|${image.cameraId}`;
    const index = trackLength.get(track) ?? 0;
    sequence.set(image.id, index);
    trackLength.set(track, index + 1);
    const key = stripOf(image);
    const strip = strips.get(key) ?? [];
    strip.push(image);
    strips.set(key, strip);
  }
  const usable = new Set<string>();
  for (const [key, strip] of strips) {
    if (!strip.some((image) => image.altitude_agl! > 0)) continue;
    const deltas = strip
      .slice(1)
      .map((image, i) => image.timestamp! - strip[i].timestamp!)
      .filter((delta) => delta > 0);
    const meanDelta = trimmedMean(deltas);
    let start = strip[0];
    for (let i = 1; i <= strip.length; i++) {
      const current = strip[i];
      const previous = strip[i - 1];
      const breaks =
        !current ||
        (meanDelta > 0 &&
          current.timestamp! - previous.timestamp! > 3 * meanDelta) ||
        sequence.get(current.id) !== sequence.get(previous.id)! + 1;
      if (!breaks) continue;
      if (
        previous !== start &&
        (previous.latitude !== start.latitude ||
          previous.longitude !== start.longitude)
      ) {
        usable.add(key);
        break;
      }
      start = current;
    }
  }
  return usable;
}

// Heading in radians, clockwise from north.
function headings(
  images: HerdImage[],
  local: Map<string, [number, number]>,
): Map<string, number> {
  const lines = new Map<string, HerdImage[]>();
  for (const image of images) {
    const key = `${image.transectId}|${image.cameraId ?? ''}`;
    const line = lines.get(key) ?? [];
    line.push(image);
    lines.set(key, line);
  }
  const result = new Map<string, number>();
  for (const line of lines.values()) {
    line.sort((a, b) => a.timestamp! - b.timestamp!);
    for (let i = 0; i < line.length; i++) {
      const before = local.get(line[Math.max(0, i - 1)].id)!;
      const after = local.get(line[Math.min(line.length - 1, i + 1)].id)!;
      const dx = after[0] - before[0];
      const dy = after[1] - before[1];
      if (dx !== 0 || dy !== 0) result.set(line[i].id, Math.atan2(dx, dy));
    }
  }
  return result;
}

function projectAnnotation(
  annotation: HerdAnnotation,
  image: HerdImage,
  camera: HerdCamera | undefined,
  origin: [number, number],
  heading: number | undefined,
): GroundPoint {
  const distance = perpendicularDistance({
    y: annotation.y,
    imageWidth: image.width,
    imageHeight: image.height,
    altitudeAgl: image.altitude_agl,
    camera,
  });
  if (distance === null) {
    return { x: origin[0], y: origin[1], sigma: NO_OPTICS_SIGMA_M };
  }
  const tilt = (Math.abs(camera!.tiltDegrees!) * Math.PI) / 180;
  const slant = image.altitude_agl! / Math.cos(Math.min(tilt, 1.4));
  const halfAlong =
    (slant * camera!.sensorWidthMm!) / (2 * camera!.focalLengthMm!);
  const side = cameraSide(camera);
  let sigma = BASE_SIGMA_M + 0.15 * distance + halfAlong;
  if (side === 0 || heading === undefined) {
    sigma += distance;
    return { x: origin[0], y: origin[1], sigma };
  }
  const bearing = heading + (side * Math.PI) / 2;
  return {
    x: origin[0] + distance * Math.sin(bearing),
    y: origin[1] + distance * Math.cos(bearing),
    sigma,
  };
}

// Pieces of the same flight line share a number.
export function transectLines(
  images: HerdImage[],
  lat0: number,
): Map<string, number> {
  const tracks = new Map<string, [number, number][]>();
  for (const image of [...images].sort(
    (a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0),
  )) {
    if (
      !image.transectId ||
      !Number.isFinite(image.latitude) ||
      !Number.isFinite(image.longitude)
    ) {
      continue;
    }
    const track = tracks.get(image.transectId) ?? [];
    track.push(toLocal(image.latitude!, image.longitude!, lat0));
    tracks.set(image.transectId, track);
  }
  // Doubled angles so lines flown in opposite directions agree.
  let sumX = 0;
  let sumY = 0;
  for (const track of tracks.values()) {
    const [x0, y0] = track[0];
    const [x1, y1] = track[track.length - 1];
    const angle = 2 * Math.atan2(x1 - x0, y1 - y0);
    const length = Math.hypot(x1 - x0, y1 - y0);
    sumX += length * Math.cos(angle);
    sumY += length * Math.sin(angle);
  }
  const axis = Math.atan2(sumY, sumX) / 2;
  const across = [Math.cos(axis), -Math.sin(axis)];
  const offsets = [...tracks].map(([id, track]) => ({
    id,
    offset:
      track.reduce((s, [x, y]) => s + x * across[0] + y * across[1], 0) /
      track.length,
  }));
  offsets.sort((a, b) => a.offset - b.offset);
  const gaps = offsets
    .slice(1)
    .map((o, i) => o.offset - offsets[i].offset)
    .filter((gap) => gap > SAME_LINE_M);
  const spacing = gaps.length ? median(gaps) : Infinity;
  const lines = new Map<string, number>();
  let line = 0;
  offsets.forEach((o, i) => {
    if (i > 0 && o.offset - offsets[i - 1].offset > spacing / 3) line += 1;
    lines.set(o.id, line);
  });
  return lines;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clusterPoints(points: GroundPoint[], gap: number): number[][] {
  const parent = points.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      if (
        Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y) <= gap
      ) {
        parent[find(i)] = find(j);
      }
    }
  }
  const groups = new Map<number, number[]>();
  points.forEach((_, i) => {
    const root = find(i);
    groups.set(root, [...(groups.get(root) ?? []), i]);
  });
  return [...groups.values()];
}

export function sizesCompatible(a: number, b: number): boolean {
  const small = Math.min(a, b);
  const large = Math.max(a, b);
  return large <= 3 * small + 2;
}

export function findSightings(input: {
  images: HerdImage[];
  cameras: HerdCamera[];
  annotations: HerdAnnotation[];
  categoryId: string;
  excludedImageIds?: Set<string>;
  stratumOf?: (latitude: number, longitude: number) => string | null;
}): Sighting[] {
  const camerasById = new Map(input.cameras.map((c) => [c.id, c]));
  const stratumOf = new Map<string, string>();
  let images = input.images.filter((image) => {
    if (
      !isCountable(image, camerasById.get(image.cameraId ?? '')) ||
      input.excludedImageIds?.has(image.id)
    ) {
      return false;
    }
    const stratum = input.stratumOf
      ? input.stratumOf(image.latitude!, image.longitude!)
      : '';
    if (stratum === null) return false;
    stratumOf.set(image.id, stratum);
    return true;
  });
  const strip = (image: HerdImage) =>
    `${image.transectId}|${stratumOf.get(image.id)}|${image.cameraId}`;
  const usable = usableStrips(images, strip);
  images = images.filter((image) => usable.has(strip(image)));
  if (images.length === 0) return [];
  const imagesById = new Map(images.map((image) => [image.id, image]));
  const allImages = new Map(input.images.map((image) => [image.id, image]));
  const lat0 = images[0].latitude!;
  const local = new Map(
    images.map((image) => [
      image.id,
      toLocal(image.latitude!, image.longitude!, lat0),
    ]),
  );
  const headingById = headings(images, local);
  const lineOf = transectLines(input.images, lat0);
  const span = new Map<string, [number, number]>();
  for (const image of input.images) {
    if (!image.transectId || !Number.isFinite(image.timestamp)) continue;
    const [first, last] = span.get(image.transectId) ?? [Infinity, -Infinity];
    span.set(image.transectId, [
      Math.min(first, image.timestamp!),
      Math.max(last, image.timestamp!),
    ]);
  }

  const members = new Map<string, HerdAnnotation[]>();
  const excludedChains = new Set<string>();
  const primaryWorkChains = new Set<string>();
  for (const annotation of input.annotations) {
    const chain = annotation.objectId ?? annotation.id;
    if (annotation.outsideBoundary || annotation.crossTransect) {
      excludedChains.add(chain);
    }
    if (!(annotation.source ?? '').includes('false-negative')) {
      primaryWorkChains.add(chain);
    }
    const list = members.get(chain) ?? [];
    list.push(annotation);
    members.set(chain, list);
  }

  const byTransect = new Map<
    string,
    { annotation: HerdAnnotation; image: HerdImage }[]
  >();
  for (const annotation of input.annotations) {
    if (
      annotation.objectId !== annotation.id ||
      annotation.categoryId !== input.categoryId ||
      excludedChains.has(annotation.id) ||
      !primaryWorkChains.has(annotation.id)
    ) {
      continue;
    }
    const image = imagesById.get(annotation.imageId);
    if (!image) continue;
    const list = byTransect.get(image.transectId!) ?? [];
    list.push({ annotation, image });
    byTransect.set(image.transectId!, list);
  }

  const sightings: Sighting[] = [];
  for (const [transectId, primaries] of byTransect) {
    const points = primaries.map(({ annotation, image }) =>
      projectAnnotation(
        annotation,
        image,
        camerasById.get(image.cameraId ?? ''),
        local.get(image.id)!,
        headingById.get(image.id),
      ),
    );
    for (const group of clusterPoints(points, HERD_GAP_M)) {
      const groupPoints = group.map((i) => points[i]);
      const x = groupPoints.reduce((s, p) => s + p.x, 0) / group.length;
      const y = groupPoints.reduce((s, p) => s + p.y, 0) / group.length;
      const primaryIds = group.map((i) => primaries[i].annotation.id);
      const annotationIds = primaryIds.flatMap((id) =>
        (members.get(id) ?? []).map((a) => a.id),
      );
      const perImage = new Map<string, number>();
      for (const id of primaryIds) {
        for (const member of members.get(id) ?? []) {
          // Chains can run into off-effort images on other lines.
          if (allImages.get(member.imageId)?.transectId !== transectId)
            continue;
          perImage.set(member.imageId, (perImage.get(member.imageId) ?? 0) + 1);
        }
      }
      let bestImageId = primaries[group[0]].image.id;
      let bestCount = -1;
      for (const [imageId, count] of perImage) {
        const time = allImages.get(imageId)?.timestamp ?? Infinity;
        const bestTime = allImages.get(bestImageId)?.timestamp ?? Infinity;
        if (count > bestCount || (count === bestCount && time < bestTime)) {
          bestImageId = imageId;
          bestCount = count;
        }
      }
      sightings.push({
        key: `${transectId}:${[...primaryIds].sort()[0]}`,
        transectId,
        primaryIds,
        annotationIds,
        count: group.length,
        x,
        y,
        radius: Math.max(
          ...groupPoints.map((p) => Math.hypot(p.x - x, p.y - y)),
        ),
        sigma: median(groupPoints.map((p) => p.sigma)),
        time: median(group.map((i) => primaries[i].image.timestamp!)),
        line: lineOf.get(transectId) ?? 0,
        transectSeconds: span.get(transectId)![1] - span.get(transectId)![0],
        bestImageId,
      });
    }
  }
  return sightings;
}

export function pairSightings(
  sightings: Sighting[],
  isBlocked?: (earlier: Sighting, later: Sighting) => boolean,
): HerdCandidate[] {
  const pairs: HerdCandidate[] = [];
  for (const earlier of sightings) {
    for (const later of sightings) {
      if (earlier.transectId === later.transectId) continue;
      if (Math.abs(later.line - earlier.line) !== 1) continue;
      const deltaSeconds = later.time - earlier.time;
      if (
        deltaSeconds <= 0 ||
        deltaSeconds > earlier.transectSeconds + later.transectSeconds + TURN_S
      ) {
        continue;
      }
      if (!sizesCompatible(earlier.count, later.count)) continue;
      if (isBlocked?.(earlier, later)) continue;
      const distanceM = Math.hypot(later.x - earlier.x, later.y - earlier.y);
      const gap =
        distanceM -
        Math.min(earlier.radius, MAX_RADIUS_M) -
        Math.min(later.radius, MAX_RADIUS_M) -
        earlier.sigma -
        later.sigma;
      if (gap > BURST_M + WALK_MPS * deltaSeconds) continue;
      pairs.push({ earlier, later, distanceM, deltaSeconds });
    }
  }

  const count = (key: (p: HerdCandidate) => string) => {
    const counts = new Map<string, number>();
    for (const p of pairs) counts.set(key(p), (counts.get(key(p)) ?? 0) + 1);
    return counts;
  };
  const fromEarlier = count((p) => p.earlier.key);
  const intoLater = count((p) => p.later.key);
  return pairs
    .filter(
      (p) =>
        fromEarlier.get(p.earlier.key) === 1 &&
        intoLater.get(p.later.key) === 1,
    )
    .sort((a, b) => a.earlier.time - b.earlier.time);
}

export function findHerdCandidates(input: {
  images: HerdImage[];
  cameras: HerdCamera[];
  annotations: HerdAnnotation[];
  categoryId: string;
  excludedImageIds?: Set<string>;
  stratumOf?: (latitude: number, longitude: number) => string | null;
  isBlocked?: (earlier: Sighting, later: Sighting) => boolean;
}): { sightings: Sighting[]; candidates: HerdCandidate[] } {
  const sightings = findSightings(input);
  return {
    sightings,
    candidates: pairSightings(sightings, input.isBlocked),
  };
}

export function chainsCrossTransect(
  annotations: Iterable<{
    id: string;
    objectId?: string | null;
    crossTransect?: boolean | null;
  }>,
): Set<string> {
  const chains = new Set<string>();
  for (const a of annotations) {
    if (a.crossTransect) chains.add(a.objectId ?? a.id);
  }
  return chains;
}
