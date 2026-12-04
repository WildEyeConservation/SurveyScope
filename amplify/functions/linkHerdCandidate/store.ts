import {
  BatchGetCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type BatchGetCommandOutput,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import type { ProjectRow } from '../../storage/shared/identity';
import {
  annotationInScope,
  type AnnotationState,
  type Candidate,
  type HerdLinkStore,
  type HerdScope,
  type LockKey,
  type Scope,
} from './core';

export type HerdLinkTables = {
  Project: string;
  HerdLinkCandidate: string;
  HerdLinkLock: string;
  Herd: string;
  Annotation: string;
  AnnotationSet: string;
  Category: string;
};

const heldBy = (token: string): Condition => ({
  expression: 'lockedBy = :token',
  values: { ':token': token },
});

const LOCK_TIMEOUT_MS = 2 * 60 * 1000;
const ANNOTATION_FIELDS =
  'id, projectId, setId, #sg, objectId, herdId, crossTransect';

const annotationIn = (scope: Scope): Condition => ({
  expression: 'projectId = :sp AND setId = :ss AND #sg = :sg',
  names: { '#sg': 'group' },
  values: {
    ':sp': scope.projectId,
    ':ss': scope.annotationSetId,
    ':sg': scope.group,
  },
});

const herdIn = (scope: Scope): Condition => ({
  expression: 'projectId = :sp AND annotationSetId = :ss AND #sg = :sg',
  names: { '#sg': 'group' },
  values: {
    ':sp': scope.projectId,
    ':ss': scope.annotationSetId,
    ':sg': scope.group,
  },
});

type Condition = {
  expression: string;
  names?: Record<string, string>;
  values?: Record<string, unknown>;
};

const isConditionFailure = (error: unknown) =>
  (error as { name?: string })?.name === 'ConditionalCheckFailedException';

export function createDynamoStore(
  db: DynamoDBDocumentClient,
  tables: HerdLinkTables,
): HerdLinkStore {
  const stamp = () => new Date().toISOString();

  async function get<T>(table: string, key: Record<string, string>) {
    return (
      await db.send(
        new GetCommand({ TableName: table, Key: key, ConsistentRead: true }),
      )
    ).Item as T | undefined;
  }

  async function update(
    table: string,
    key: Record<string, string>,
    fields: Record<string, unknown>,
    condition: Condition = { expression: 'attribute_exists(id)' },
  ) {
    const names: Record<string, string> = { ...condition.names };
    const values: Record<string, unknown> = { ...condition.values };
    const sets = Object.entries({ ...fields, updatedAt: stamp() }).map(
      ([field, value], i) => {
        names[`#f${i}`] = field;
        values[`:f${i}`] = value;
        return `#f${i} = :f${i}`;
      },
    );
    try {
      await db.send(
        new UpdateCommand({
          TableName: table,
          Key: key,
          UpdateExpression: `SET ${sets.join(', ')}`,
          ConditionExpression: condition.expression,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }),
      );
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  async function query(index: string, field: string, value: string) {
    const items: AnnotationState[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await db.send(
        new QueryCommand({
          TableName: tables.Annotation,
          IndexName: index,
          KeyConditionExpression: '#k = :v',
          ExpressionAttributeNames: { '#k': field },
          ExpressionAttributeValues: { ':v': value },
          ExclusiveStartKey: start,
        }),
      );
      items.push(...((page.Items ?? []) as AnnotationState[]));
      start = page.LastEvaluatedKey;
    } while (start);
    return items;
  }

  return {
    getCandidate: (id) => get<Candidate>(tables.HerdLinkCandidate, { id }),
    getProject: (id) => get<ProjectRow>(tables.Project, { id }),

    async projectOf(model, id) {
      const row = await get<{ projectId?: string }>(tables[model], { id });
      return row?.projectId;
    },

    updateCandidate: (id, fields, expect) =>
      update(
        tables.HerdLinkCandidate,
        { id },
        fields,
        expect.status === 'pending'
          ? {
              expression: '#cs = :cs AND #cu = :cu',
              names: { '#cs': 'status', '#cu': 'assignedUserId' },
              values: { ':cs': 'pending', ':cu': expect.assignedUserId },
            }
          : {
              expression: '#cs = :cs',
              names: { '#cs': 'status' },
              values: { ':cs': 'linking' },
            },
      ),

    async acquireLock(key: LockKey, token, group) {
      const now = Date.now();
      try {
        await db.send(
          new UpdateCommand({
            TableName: tables.HerdLinkLock,
            Key: key,
            UpdateExpression:
              'SET lockedBy = :token, lockedAt = :now, updatedAt = :now, ' +
              '#group = if_not_exists(#group, :group), ' +
              'createdAt = if_not_exists(createdAt, :now), ' +
              '#type = if_not_exists(#type, :type)',
            ConditionExpression:
              'attribute_not_exists(lockedAt) OR lockedAt < :stale',
            ExpressionAttributeNames: {
              '#group': 'group',
              '#type': '__typename',
            },
            ExpressionAttributeValues: {
              ':token': token,
              ':now': new Date(now).toISOString(),
              ':stale': new Date(now - LOCK_TIMEOUT_MS).toISOString(),
              ':group': group,
              ':type': 'HerdLinkLock',
            },
          }),
        );
        return true;
      } catch (error) {
        if (isConditionFailure(error)) return false;
        throw error;
      }
    },

    renewLock: (key, token) =>
      update(tables.HerdLinkLock, key, { lockedAt: stamp() }, heldBy(token)),

    async releaseLock(key, token) {
      await update(
        tables.HerdLinkLock,
        key,
        { lockedAt: new Date(0).toISOString() },
        heldBy(token),
      );
    },

    async getAnnotations(ids) {
      const found: AnnotationState[] = [];
      for (let i = 0; i < ids.length; i += 100) {
        let keys: Record<string, unknown>[] | undefined = ids
          .slice(i, i + 100)
          .map((id) => ({ id }));
        while (keys?.length) {
          const result: BatchGetCommandOutput = await db.send(
            new BatchGetCommand({
              RequestItems: {
                [tables.Annotation]: {
                  Keys: keys,
                  ProjectionExpression: ANNOTATION_FIELDS,
                  ExpressionAttributeNames: { '#sg': 'group' },
                  ConsistentRead: true,
                },
              },
            }),
          );
          found.push(
            ...((result.Responses?.[tables.Annotation] ??
              []) as AnnotationState[]),
          );
          keys = result.UnprocessedKeys?.[tables.Annotation]?.Keys;
        }
      }
      return found;
    },

    async chainMarkedOutside(objectId, scope) {
      const chain = await query('annotationsByObjectId', 'objectId', objectId);
      return chain.some(
        (a) =>
          annotationInScope(a, scope) &&
          !!(a as { outsideBoundary?: boolean }).outsideBoundary,
      );
    },

    herdMembers: (herdId) => query('annotationsByHerdId', 'herdId', herdId),

    getHerd: (id) => get<HerdScope>(tables.Herd, { id }),

    async createHerd(herd) {
      const time = stamp();
      await db.send(
        new PutCommand({
          TableName: tables.Herd,
          Item: {
            ...herd,
            createdAt: time,
            updatedAt: time,
            __typename: 'Herd',
          },
          ConditionExpression: 'attribute_not_exists(id)',
        }),
      );
    },

    async deleteHerd(id) {
      await db.send(new DeleteCommand({ TableName: tables.Herd, Key: { id } }));
    },

    async updateHerd(id, fields, scope) {
      if (!(await update(tables.Herd, { id }, fields, herdIn(scope)))) {
        throw new Error(`Herd ${id} is missing or in another survey`);
      }
    },

    updateAnnotation: ({ id, ...fields }, scope) =>
      update(tables.Annotation, { id }, fields, annotationIn(scope)),

    updateCrossTransect: (id, crossTransect, scope) =>
      update(tables.Annotation, { id }, { crossTransect }, annotationIn(scope)),
  };
}
