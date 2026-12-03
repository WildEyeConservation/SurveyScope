import assert from 'node:assert/strict';
import test from 'node:test';
import { awaitLatest, dataOrThrow, retryUntilDone } from './retryUntilDone';

const quiet = { firstDelayMs: 1, maxDelayMs: 1 };

test('retries until the call succeeds', async (t) => {
  t.mock.method(console, 'warn', () => {});
  let calls = 0;
  const result = await retryUntilDone(
    async () => {
      calls++;
      if (calls < 3) throw new Error('offline');
      return 'ok';
    },
    () => false,
    'load',
    quiet,
  );
  assert.equal(result, 'ok');
  assert.equal(calls, 3);
});

test('stops retrying once cancelled', async (t) => {
  t.mock.method(console, 'warn', () => {});
  let cancelled = false;
  let calls = 0;
  const result = await retryUntilDone(
    async () => {
      calls++;
      cancelled = true;
      throw new Error('offline');
    },
    () => cancelled,
    'load',
    quiet,
  );
  assert.equal(result, undefined);
  assert.equal(calls, 1);
});

test('treats GraphQL errors as failures', () => {
  assert.throws(
    () => dataOrThrow({ data: null, errors: [{ message: 'Network error' }] }),
    /Network error/,
  );
  assert.equal(dataOrThrow({ data: 5 }), 5);
});

test('follows a promise that is replaced while waiting', async () => {
  let finishSecond!: () => void;
  const second = new Promise<void>((resolve) => (finishSecond = resolve));
  const ref: { current: Promise<unknown> } = { current: Promise.resolve() };
  let done = false;
  ref.current = Promise.resolve().then(() => {
    ref.current = second;
  });
  const waiting = awaitLatest(ref).then(() => (done = true));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(done, false);
  finishSecond();
  await waiting;
  assert.equal(done, true);
});
