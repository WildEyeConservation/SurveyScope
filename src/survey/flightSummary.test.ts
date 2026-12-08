import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildFlightSummary,
  MIN_SORTIE_GAP_S,
  sortieGapThreshold,
  type CameraSpec,
  type FlightImage,
} from './flightSummary';

const cameras: CameraSpec[] = [
  {
    id: 'L',
    name: 'Left',
    focalLengthMm: 50,
    sensorWidthMm: 36,
    tiltDegrees: 0,
  },
  {
    id: 'R',
    name: 'Right',
    focalLengthMm: 50,
    sensorWidthMm: 36,
    tiltDegrees: 60,
  },
  { id: 'X', name: 'Other plane' },
];

// 10 Aug 2026 06:00 SAST.
const DAY = Date.UTC(2026, 7, 10, 4) / 1000;
const LAT = -24.4;
const LON = 27.5;
// 50 m of latitude.
const STEP = 50 / 111195;

type Leg = {
  start: number;
  seconds: number;
  transectId: string | null;
  camerasOn?: string[];
  lonOffset?: number;
  boundaryStatus?: FlightImage['boundaryStatus'];
};

// One image per second per camera, flying north at 50 m/s.
let nextId = 0;
function fly(legs: Leg[]): FlightImage[] {
  const images: FlightImage[] = [];
  for (const leg of legs)
    for (let s = 0; s < leg.seconds; s++)
      for (const cameraId of leg.camerasOn ?? ['L', 'R'])
        images.push({
          id: `image-${nextId++}`,
          cameraId,
          transectId: leg.transectId,
          boundaryStatus: leg.boundaryStatus ?? 'inside',
          latitude: LAT + s * STEP,
          longitude: LON + (leg.lonOffset ?? 0),
          altitude_agl: 100,
          width: 9000,
          timestamp: leg.start + s,
        });
  return images;
}

test('the threshold ignores the breaks it finds and never drops below the minimum', () => {
  const turns = Array.from({ length: 40 }, (_, i) => 60 + (i % 5) * 10);
  assert.equal(sortieGapThreshold([...turns, 7200]), MIN_SORTIE_GAP_S);
  const ferries = Array.from({ length: 40 }, (_, i) => 1500 + (i % 5) * 60);
  const threshold = sortieGapThreshold([...ferries, 9000]);
  assert.ok(threshold > 1740 && threshold < 9000);
});

test('splits sorties at a refuelling break and days at midnight', () => {
  const images = fly([
    { start: DAY, seconds: 600, transectId: 'a' },
    { start: DAY + 660, seconds: 600, transectId: 'b' },
    { start: DAY + 1320 + 5400, seconds: 600, transectId: 'c' },
    { start: DAY + 86400, seconds: 600, transectId: 'd' },
  ]);
  const summary = buildFlightSummary(images, cameras)!;
  assert.equal(summary.timeZone, 'Africa/Johannesburg');
  assert.equal(summary.aircraft.length, 1);
  assert.deepEqual(
    summary.rows.sortie.map((row) => [row.label, row.transectIds.length]),
    [
      ['Sortie 1', 2],
      ['Sortie 2', 1],
      ['Sortie 3', 1],
    ],
  );
  assert.equal(summary.rows.day.length, 2);
  assert.equal(summary.rows.day[0].sortieKeys.length, 2);
  assert.equal(summary.rows.day[0].label, 'Mon 10 Aug');
  assert.deepEqual(summary.rows.aircraft, []);
});

test('combines rows into totals for a filtered table', () => {
  const images = fly([
    { start: DAY, seconds: 601, transectId: 'a' },
    { start: DAY + 661, seconds: 601, transectId: 'b' },
  ]);
  const summary = buildFlightSummary(images, cameras)!;
  const both = summary.combine(summary.rows.transect, 'Both');
  assert.equal(both.durationS, 1200);
  assert.ok(Math.abs(both.distanceM - 60000) < 20);
  assert.equal(both.imageCount, images.length);
  assert.equal(both.transectIds.length, 2);
  assert.ok(Math.abs(both.gsdCm! - 1.2) < 1e-9);
  assert.equal(summary.total.sortieKeys.length, 1);
});

test('a transect that spans the break does not hide it', () => {
  const images = [
    ...fly([
      { start: DAY, seconds: 600, transectId: 'a' },
      { start: DAY + 600 + 5400, seconds: 600, transectId: 'b' },
    ]),
    ...fly([
      { start: DAY + 300, seconds: 1, transectId: 'wide' },
      { start: DAY + 6300, seconds: 1, transectId: 'wide' },
    ]),
  ];
  const summary = buildFlightSummary(images, cameras)!;
  assert.equal(summary.rows.sortie.length, 2);
  assert.deepEqual(
    summary.rows.transect
      .filter((row) => row.label.startsWith('Transect 2'))
      .map((row) => row.label),
    ['Transect 2 · part 1', 'Transect 2 · part 2'],
  );
});

test('outside images stay out of transects but count towards the sortie', () => {
  const images = fly([
    { start: DAY, seconds: 600, transectId: 'a' },
    {
      start: DAY + 600,
      seconds: 120,
      transectId: 'junk',
      boundaryStatus: 'outside',
    },
  ]);
  const summary = buildFlightSummary(images, cameras)!;
  assert.deepEqual(
    summary.rows.transect.map((row) => row.label),
    ['Transect 1'],
  );
  assert.equal(summary.total.imageCount, images.length);
  assert.equal(summary.transectTotal!.imageCount, 1200);
});

test('measures distance and speed from one camera and GSD from the camera specs', () => {
  const images = fly([{ start: DAY, seconds: 601, transectId: 'a' }]);
  const row = buildFlightSummary(images, cameras)!.rows.sortie[0];
  assert.ok(Math.abs(row.distanceM - 30000) < 10);
  assert.ok(Math.abs(row.speedMs! - 50) < 0.1);
  assert.equal(row.durationS, 600);
  assert.equal(row.aglMean, 100);
  assert.equal(row.aglSd, 0);
  // 36 mm × 100 m / (50 mm × 9000 px) = 0.8 cm; the 60° tilt doubles it.
  assert.deepEqual(
    row.gsdByCamera.map((camera) => [camera.name, camera.gsdCm.toFixed(2)]),
    [
      ['Left', '0.80'],
      ['Right', '1.60'],
    ],
  );
  assert.ok(Math.abs(row.gsdCm! - 1.2) < 1e-9);
});

test('cameras flying at the same time far apart are separate aircraft', () => {
  const images = [
    ...fly([{ start: DAY, seconds: 600, transectId: 'a' }]),
    ...fly([
      {
        start: DAY + 30,
        seconds: 600,
        transectId: 'b',
        camerasOn: ['X'],
        lonOffset: 0.5,
      },
    ]),
  ];
  const summary = buildFlightSummary(images, cameras)!;
  assert.deepEqual(
    summary.aircraft.map((aircraft) => aircraft.cameras.sort()),
    [['Left', 'Right'], ['Other plane']],
  );
  assert.equal(summary.rows.aircraft.length, 2);
  assert.equal(summary.rows.sortie.length, 2);
  assert.deepEqual(summary.camerasWithoutSpecs, ['Other plane']);
  assert.ok(Math.abs(summary.total.distanceM - 2 * 29950) < 20);
});

test('detects transects as Define Transects does until some are saved', () => {
  const images = fly([
    { start: DAY, seconds: 600, transectId: null },
    { start: DAY + 660, seconds: 600, transectId: null, lonOffset: 0.05 },
    { start: DAY + 1320 + 5400, seconds: 600, transectId: null },
  ]);
  const summary = buildFlightSummary(images, cameras)!;
  assert.equal(summary.transectsDetected, true);
  assert.deepEqual(
    summary.rows.transect.map((row) => [row.label, row.sortie]),
    [
      ['Transect 1', 'Sortie 1'],
      ['Transect 2', 'Sortie 1'],
      ['Transect 3', 'Sortie 2'],
    ],
  );
  assert.deepEqual(
    summary.rows.sortie.map((row) => row.transectIds.length),
    [2, 1],
  );
  const saved = buildFlightSummary(
    images.map((image) => ({ ...image, transectId: 'saved' })),
    cameras,
  )!;
  assert.equal(saved.transectsDetected, false);
  assert.equal(saved.rows.transect.length, 2);
});

test('without GPS to detect transects, sorties split on gaps between images', () => {
  const images = fly([
    { start: DAY, seconds: 600, transectId: null },
    { start: DAY + 4200, seconds: 600, transectId: null },
  ]).map((image) => ({ ...image, latitude: null, longitude: null }));
  const summary = buildFlightSummary(images, cameras)!;
  assert.equal(summary.sortiesFromTransects, false);
  assert.equal(summary.transectsDetected, false);
  assert.equal(summary.rows.sortie.length, 2);
  assert.deepEqual(summary.rows.transect, []);
  assert.equal(summary.transectTotal, null);
});

test('returns nothing without timestamps', () => {
  const images = fly([{ start: DAY, seconds: 10, transectId: 'a' }]).map(
    (image) => ({ ...image, timestamp: null }),
  );
  assert.equal(buildFlightSummary(images, cameras), null);
});
