import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shuffle } from './shuffle';

test('shuffle keeps every item and leaves the input untouched', () => {
  const input = Array.from({ length: 50 }, (_, i) => i);
  const out = shuffle(input);
  assert.deepEqual(
    input,
    Array.from({ length: 50 }, (_, i) => i),
  );
  assert.deepEqual(
    [...out].sort((a, b) => a - b),
    input,
  );
});

test('shuffle reorders items', () => {
  const input = Array.from({ length: 50 }, (_, i) => i);
  let seed = 1;
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  assert.notDeepEqual(shuffle(input, random), input);
});
