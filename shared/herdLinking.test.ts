import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findHerdCandidates,
  findSightings,
  sizesCompatible,
  transectLines,
  type HerdAnnotation,
  type HerdImage,
} from './herdLinking';

// About 1 m of latitude in degrees.
const M = 1 / 111_195;
const camera = {
  id: 'cam',
  name: 'Left',
  focalLengthMm: 50,
  sensorWidthMm: 36,
  tiltDegrees: 0,
};

function image(
  id: string,
  transectId: string,
  xM: number,
  yM: number,
  t: number,
): HerdImage {
  return {
    id,
    transectId,
    cameraId: 'cam',
    timestamp: t,
    latitude: -24 + yM * M,
    longitude: 31 + (xM * M) / Math.cos((-24 * Math.PI) / 180),
    altitude_agl: 100,
    width: 6000,
    height: 4000,
  };
}

const images: HerdImage[] = [
  image('t1a', 't1', 1000, 0, 1000),
  image('t1b', 't1', 900, 0, 1010),
  image('t1c', 't1', 800, 0, 1020),
  image('t2a', 't2', 800, 500, 1200),
  image('t2b', 't2', 900, 500, 1210),
  image('t2c', 't2', 1000, 500, 1220),
];

function herd(
  prefix: string,
  imageId: string,
  count: number,
): HerdAnnotation[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${i}`,
    imageId,
    categoryId: 'buffalo',
    x: 2900 + i * 20,
    y: 2000,
    objectId: `${prefix}${i}`,
  }));
}

test('very different herd sizes are not compatible', () => {
  assert.ok(sizesCompatible(38, 35));
  assert.ok(sizesCompatible(1, 5));
  assert.ok(!sizesCompatible(40, 3));
});

test('nearby animals on one transect form one sighting shown on its own transect', () => {
  const annotations = [
    ...herd('a', 't1b', 5),
    {
      id: 'dup',
      imageId: 't1c',
      categoryId: 'buffalo',
      x: 2900,
      y: 2000,
      objectId: 'a0',
    },
    ...['a0', 'a1', 'a2', 'a3', 'a4', 'a1'].map((objectId, i) => ({
      id: `off${i}`,
      imageId: 't2a',
      categoryId: 'buffalo',
      x: 2900,
      y: 2000,
      objectId,
    })),
  ];
  const sightings = findSightings({
    images,
    cameras: [camera],
    annotations,
    categoryId: 'buffalo',
  });
  assert.equal(sightings.length, 1);
  assert.equal(sightings[0].count, 5);
  assert.equal(sightings[0].annotationIds.length, 12);
  assert.equal(sightings[0].bestImageId, 't1b');
});

test('a herd that could have moved between transects becomes a candidate', () => {
  const { candidates } = findHerdCandidates({
    images,
    cameras: [camera],
    annotations: [...herd('a', 't1b', 6), ...herd('b', 't2b', 5)],
    categoryId: 'buffalo',
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].earlier.transectId, 't1');
  assert.equal(candidates[0].later.transectId, 't2');
});

test('a herd that moved further than a burst plus walking is not offered', () => {
  const quick = images.map((i) =>
    i.transectId === 't2'
      ? { ...i, timestamp: i.timestamp! - 20, latitude: i.latitude! + 250 * M }
      : i,
  );
  const run = (survey: HerdImage[]) =>
    findHerdCandidates({
      images: survey,
      cameras: [camera],
      annotations: [...herd('a', 't1b', 6), ...herd('b', 't2b', 5)],
      categoryId: 'buffalo',
    }).candidates.length;
  assert.equal(run(quick), 0);
  const later = quick.map((i) =>
    i.transectId === 't2' ? { ...i, timestamp: i.timestamp! + 120 } : i,
  );
  assert.equal(run(later), 1);
});

test('chains already marked cross-transect or outside are left out', () => {
  const annotations = [
    ...herd('a', 't1b', 6),
    ...herd('b', 't2b', 5).map((a) => ({ ...a, crossTransect: true })),
  ];
  const { candidates } = findHerdCandidates({
    images,
    cameras: [camera],
    annotations,
    categoryId: 'buffalo',
  });
  assert.equal(candidates.length, 0);
});

test('a sighting with more than one plausible partner is not offered', () => {
  const extra = image('t1d', 't1', 650, 0, 1035);
  const { sightings, candidates } = findHerdCandidates({
    images: [...images, extra],
    cameras: [camera],
    annotations: [
      ...herd('a', 't1b', 5),
      ...herd('c', 't1d', 5),
      ...herd('b', 't2b', 5),
    ],
    categoryId: 'buffalo',
  });
  assert.equal(sightings.length, 3);
  assert.equal(candidates.length, 0);
});
test('a herd seen only in False Negatives review is not offered', () => {
  const { sightings, candidates } = findHerdCandidates({
    images,
    cameras: [camera],
    annotations: [
      ...herd('a', 't1b', 6).map((a) => ({
        ...a,
        source: 'manual-false-negative',
      })),
      ...herd('b', 't2b', 5),
    ],
    categoryId: 'buffalo',
  });
  assert.equal(sightings.length, 1);
  assert.equal(candidates.length, 0);
});

test('a rejected pair leaves the other match clear-cut', () => {
  const extra = image('t1d', 't1', 650, 0, 1035);
  const { candidates } = findHerdCandidates({
    images: [...images, extra],
    cameras: [camera],
    annotations: [
      ...herd('a', 't1b', 5),
      ...herd('c', 't1d', 5),
      ...herd('b', 't2b', 5),
    ],
    categoryId: 'buffalo',
    isBlocked: (earlier) => earlier.primaryIds.includes('a0'),
  });
  assert.equal(candidates.length, 1);
  assert.ok(candidates[0].earlier.primaryIds.includes('c0'));
});
test('a herd on an image Jolly cannot use is not offered', () => {
  const noAltitude = images.map((i) =>
    i.id === 't1b' ? { ...i, altitude_agl: null } : i,
  );
  const { candidates } = findHerdCandidates({
    images: noAltitude,
    cameras: [camera],
    annotations: [...herd('a', 't1b', 6), ...herd('b', 't2b', 5)],
    categoryId: 'buffalo',
  });
  assert.equal(candidates.length, 0);
});

test('a herd on a camera track Jolly drops is not offered', () => {
  const { candidates } = findHerdCandidates({
    images: [
      ...images.filter((i) => i.transectId === 't2'),
      image('t1b', 't1', 900, 0, 1010),
    ],
    cameras: [camera],
    annotations: [...herd('a', 't1b', 6), ...herd('b', 't2b', 5)],
    categoryId: 'buffalo',
  });
  assert.equal(candidates.length, 0);
});

function line(transectId: string, yM: number, t: number): HerdImage[] {
  return [800, 900, 1000].map((x, i) =>
    image(`${transectId}-${i}`, transectId, x, yM, t + i * 10),
  );
}

test('a herd is only followed to the next line', () => {
  const run = (survey: HerdImage[], imageId: string) =>
    findHerdCandidates({
      images: survey,
      cameras: [camera],
      annotations: [...herd('a', 't1b', 6), ...herd('b', imageId, 5)],
      categoryId: 'buffalo',
    }).candidates.length;
  const close = [...images, ...line('t3', 1000, 1400)];
  assert.equal(run(close, 't2b'), 1);
  assert.equal(run(close, 't3-1'), 0);
});

test('pieces of one survey line count as one line', () => {
  const lines = transectLines(
    [
      ...line('a', 0, 0),
      ...line('b', 500, 100),
      ...line('b2', 510, 200),
      ...line('c', 1000, 300),
    ],
    -24,
  );
  assert.equal(lines.get('b'), lines.get('b2'));
  assert.equal(Math.abs(lines.get('c')! - lines.get('a')!), 2);
});

test('pieces of the same line are not paired', () => {
  const { candidates } = findHerdCandidates({
    images: [...images, ...line('t2x', 505, 1300)],
    cameras: [camera],
    annotations: [...herd('b', 't2b', 5), ...herd('c', 't2x-1', 5)],
    categoryId: 'buffalo',
  });
  assert.equal(candidates.length, 0);
});

test('a herd on a camera track Jolly drops within its stratum is not offered', () => {
  const herdImage = images.find((i) => i.id === 't1b')!;
  const run = (stratumOf: (lat: number, lng: number) => string | null) =>
    findHerdCandidates({
      images,
      cameras: [camera],
      annotations: [...herd('a', 't1b', 6), ...herd('b', 't2b', 5)],
      categoryId: 'buffalo',
      stratumOf,
    }).candidates.length;
  assert.equal(
    run(() => 's1'),
    1,
  );
  assert.equal(
    run((_, lng) => (lng === herdImage.longitude ? 's2' : 's1')),
    0,
  );
  assert.equal(
    run((_, lng) => (lng === herdImage.longitude ? null : 's1')),
    0,
  );
});

test('a herd on a strip Jolly gives no area is not offered', () => {
  const extra = image('t1d', 't1', 650, 0, 1030);
  const inS2 = new Set(
    [images.find((i) => i.id === 't1b')!, extra].map((i) => i.longitude),
  );
  const run = (
    survey: HerdImage[],
    stratumOf?: (lat: number, lng: number) => string | null,
  ) =>
    findHerdCandidates({
      images: survey,
      cameras: [camera],
      annotations: [...herd('a', 't1b', 6), ...herd('b', 't2b', 5)],
      categoryId: 'buffalo',
      stratumOf,
    }).candidates.length;
  assert.equal(run([...images, extra]), 1);
  assert.equal(
    run([...images, extra], (_, lng) => (inS2.has(lng) ? 's2' : 's1')),
    0,
  );
  assert.equal(
    run(
      images.map((i) =>
        i.transectId === 't1' ? { ...i, altitude_agl: 0 } : i,
      ),
    ),
    0,
  );
});

test('tied timestamps split a strip the way Jolly does', () => {
  const track = [
    image('p', 't1', 1000, 0, 1000),
    image('q', 't1', 900, 0, 1010),
    image('r', 't1', 800, 0, 1020),
    image('k', 't1', 750, 0, 1020),
  ];
  const inA = new Set(
    ['q', 'r'].map((id) => track.find((i) => i.id === id)!.longitude),
  );
  const { candidates } = findHerdCandidates({
    images: [...track, ...images.filter((i) => i.transectId === 't2')],
    cameras: [camera],
    annotations: [...herd('a', 'q', 6), ...herd('b', 't2b', 5)],
    categoryId: 'buffalo',
    stratumOf: (_, lng) => (inA.has(lng) ? 'a' : 'b'),
  });
  assert.equal(candidates.length, 0);
});

test('a line flown in a later session does not compete with a quick match', () => {
  const nextDay = line('t0', -500, 1010 + 86_400);
  const { candidates } = findHerdCandidates({
    images: [...images, ...nextDay],
    cameras: [camera],
    annotations: [
      ...herd('a', 't1b', 6),
      ...herd('b', 't2b', 5),
      ...herd('c', 't0-1', 6),
    ],
    categoryId: 'buffalo',
  });
  assert.equal(candidates.length, 1);
  assert.ok(candidates[0].later.primaryIds.includes('b0'));
});
