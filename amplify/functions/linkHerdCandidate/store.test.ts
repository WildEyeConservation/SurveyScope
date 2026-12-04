import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDynamoStore, type HerdLinkTables } from './store';

const SCOPE = {
  projectId: 'p1',
  annotationSetId: 's1',
  categoryId: 'k1',
  group: 'org-1',
};
const TABLES = Object.fromEntries(
  [
    'Project',
    'HerdLinkCandidate',
    'HerdLinkLock',
    'Herd',
    'Annotation',
    'AnnotationSet',
    'Category',
  ].map((t) => [t, t]),
) as HerdLinkTables;

type Input = {
  ConditionExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
};

function stubStore(reply: (input: Input) => unknown) {
  const sent: Input[] = [];
  const db = {
    send: async (command: { input: Input }) => {
      sent.push(command.input);
      return reply(command.input);
    },
  } as unknown as DynamoDBDocumentClient;
  return { store: createDynamoStore(db, TABLES), sent };
}

test('outside marks from another organisation are ignored', async () => {
  const rows = [
    {
      id: 'z1',
      objectId: 'b1',
      projectId: 'p1',
      setId: 's1',
      group: 'org-2',
      outsideBoundary: true,
    },
    { id: 'b1', objectId: 'b1', projectId: 'p1', setId: 's1', group: 'org-1' },
  ];
  const { store } = stubStore(() => ({ Items: rows }));
  assert.equal(await store.chainMarkedOutside('b1', SCOPE), false);

  const own = { ...rows[1], outsideBoundary: true };
  const { store: marked } = stubStore(() => ({ Items: [rows[0], own] }));
  assert.equal(await marked.chainMarkedOutside('b1', SCOPE), true);
});

test('annotation writes only apply inside the organisation and survey', async () => {
  const { store, sent } = stubStore(() => ({}));
  await store.updateAnnotation(
    { id: 'b1', herdId: 'h1', crossTransect: true },
    SCOPE,
  );
  const [input] = sent;
  assert.match(
    input.ConditionExpression!,
    /projectId = :sp AND setId = :ss AND #sg = :sg/,
  );
  assert.equal(input.ExpressionAttributeNames!['#sg'], 'group');
  assert.equal(input.ExpressionAttributeValues![':sg'], 'org-1');
  assert.equal(input.ExpressionAttributeValues![':sp'], 'p1');
  assert.equal(input.ExpressionAttributeValues![':ss'], 's1');
});

test('a write refused by its scope condition reports false', async () => {
  const { store } = stubStore(() => {
    throw Object.assign(new Error('failed'), {
      name: 'ConditionalCheckFailedException',
    });
  });
  assert.equal(
    await store.updateAnnotation({ id: 'z2', herdId: 'h1' }, SCOPE),
    false,
  );
});

test('herd writes check the survey and organisation but not the label', async () => {
  const { store, sent } = stubStore(() => ({}));
  await store.updateHerd('h1', { mainTransectId: 't1' }, SCOPE);
  const [input] = sent;
  assert.match(
    input.ConditionExpression!,
    /projectId = :sp AND annotationSetId = :ss AND #sg = :sg/,
  );
  assert.doesNotMatch(input.ConditionExpression!, /categoryId/);
  assert.ok(
    !Object.values(input.ExpressionAttributeNames ?? {}).includes('categoryId'),
  );
  assert.equal(input.ExpressionAttributeValues![':sg'], 'org-1');
});
