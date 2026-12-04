import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';
import { createLinkHerdService } from './core';
import { createDynamoStore, type HerdLinkTables } from './store';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const link = createLinkHerdService({
  store: createDynamoStore(
    db,
    JSON.parse(process.env.HERD_LINK_TABLES!) as HerdLinkTables,
  ),
  newId: randomUUID,
});

export const handler = (event: {
  identity?: unknown;
  arguments: { candidateId?: string };
}) => link(event.identity, event.arguments?.candidateId);
