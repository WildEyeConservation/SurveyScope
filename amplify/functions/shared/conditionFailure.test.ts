import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { isConditionFailure } from './conditionFailure.ts';

test('detects a rejected AppSync response', () => {
  assert.ok(
    isConditionFailure({
      data: null,
      errors: [
        {
          errorType: 'DynamoDB:ConditionalCheckFailedException',
          message: 'The conditional request failed',
        },
      ],
    }),
  );
  assert.ok(
    isConditionFailure({ errors: [{ message: 'The conditional request failed' }] }),
  );
});

test('ignores other errors', () => {
  assert.ok(!isConditionFailure({ errors: [{ errorType: 'Unauthorized' }] }));
  assert.ok(!isConditionFailure(new Error('network down')));
  assert.ok(isConditionFailure(new Error('ConditionalCheckFailedException')));
});
