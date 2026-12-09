import assert from 'node:assert/strict';
import { test } from 'node:test';
import { falseNegativeTileHasAnnotations } from './falseNegativeSkip';

const tile = { x: 2000, y: 2000, width: 1000, height: 1000 };

test('a false negative find inside the tile counts', () => {
  const find = {
    x: 1800,
    y: 1700,
    source: 'manual-Primary - False Negatives-false-negative',
  };
  assert.equal(falseNegativeTileHasAnnotations([find], tile), true);
});

test('annotations outside the tile do not count', () => {
  assert.equal(
    falseNegativeTileHasAnnotations([{ x: 500, y: 500 }], tile),
    false,
  );
});

test('a tile with no annotations is kept', () => {
  assert.equal(falseNegativeTileHasAnnotations([], tile), false);
});
