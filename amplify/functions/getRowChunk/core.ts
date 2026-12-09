import { gzipSync } from 'node:zlib';
import { encodeRows } from '../../../shared/rowChunk';
import { chunkFields, type RowSource } from '../../../shared/rowSources';

export type QueryPage = (
  startKey: Record<string, unknown> | undefined,
  limit: number
) => Promise<{
  Items?: Record<string, unknown>[];
  LastEvaluatedKey?: Record<string, unknown>;
}>;

export type PartitionedQueryPage = (
  partitionKey: string,
  startKey: Record<string, unknown> | undefined,
  limit: number
) => Promise<{
  Items?: Record<string, unknown>[];
  LastEvaluatedKey?: Record<string, unknown>;
}>;

export interface ChunkOptions {
  maxPayloadBytes: number;
  rowTarget: number;
  readDeadlineMs: number;
  concurrency?: number;
  now?: () => number;
}

export interface PartitionedCursor {
  index: number;
  startKey?: Record<string, unknown>;
}

type Row = Record<string, unknown>;

const pick = (row: Row, attributes: readonly string[]) =>
  Object.fromEntries(attributes.map((name) => [name, row[name]]));

const isKeyMap = (
  value: unknown,
  attributes: readonly string[]
): value is Record<string, string | number> =>
  Boolean(value) &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value as Record<string, unknown>).length === attributes.length &&
  attributes.every((name) =>
    ['string', 'number'].includes(
      typeof (value as Record<string, unknown>)[name]
    )
  );

// The cursor never carries the partition key, so it cannot leave the scope.
export function decodeCursor(
  source: RowSource,
  scopeId: string,
  cursor: string | null | undefined
): Record<string, unknown> | undefined {
  if (!cursor) return undefined;
  const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString());
  if (!isKeyMap(parsed, source.key)) throw new Error('Invalid cursor');
  return { ...pick(parsed, source.key), [source.partitionKey]: scopeId };
}

const encodeCursor = (source: RowSource, row: Row) =>
  Buffer.from(JSON.stringify(pick(row, source.key))).toString('base64url');

// Use the request's partitionKeys and scopeId so the cursor cannot escape scope.
export function decodePartitionedCursor(
  source: RowSource,
  scopeId: string,
  partitionKeys: readonly string[],
  cursor: string | null | undefined
): PartitionedCursor {
  if (!cursor) return { index: 0 };
  if (!source.sortKey) throw new Error('This source has no sort key');
  const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString());
  const keys =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.keys(parsed)
      : [];
  const valid =
    keys.length > 0 &&
    keys.every((name) => name === 'i' || name === 'k') &&
    typeof parsed.i === 'number' &&
    Number.isInteger(parsed.i) &&
    parsed.i >= 0 &&
    parsed.i < partitionKeys.length &&
    (parsed.k === undefined || isKeyMap(parsed.k, source.key));
  if (!valid) throw new Error('Invalid cursor');
  return {
    index: parsed.i,
    startKey: parsed.k
      ? {
          ...pick(parsed.k, source.key),
          [source.partitionKey]: partitionKeys[parsed.i],
          [source.sortKey]: scopeId,
        }
      : undefined,
  };
}

const encodePartitionedCursor = (
  source: RowSource,
  index: number,
  row?: Row
) =>
  Buffer.from(
    JSON.stringify(
      row ? { i: index, k: pick(row, source.key) } : { i: index }
    )
  ).toString('base64url');

function packChunk(
  rows: Row[],
  source: RowSource,
  fields: readonly string[],
  maxPayloadBytes: number,
  initialCount = rows.length
) {
  const pack = (slice: Row[]) =>
    gzipSync(
      JSON.stringify(encodeRows(slice, source.fields, fields, source.sortBy))
    ).toString('base64');
  let count = initialCount;
  let data = pack(count === rows.length ? rows : rows.slice(0, count));
  while (data.length > maxPayloadBytes) {
    count = Math.floor((count * maxPayloadBytes * 0.9) / data.length);
    if (count === 0) throw new Error('A single row exceeds the chunk budget');
    data = pack(rows.slice(0, count));
  }
  return { data, count };
}

export async function readChunk(
  queryPage: QueryPage,
  source: RowSource,
  startKey: Record<string, unknown> | undefined,
  requested: readonly string[],
  { maxPayloadBytes, rowTarget, readDeadlineMs, now = Date.now }: ChunkOptions
) {
  const fields = chunkFields(source, requested);
  const rows: Row[] = [];
  const started = now();
  do {
    const page = await queryPage(startKey, rowTarget - rows.length);
    rows.push(...(page.Items ?? []));
    startKey = page.LastEvaluatedKey;
  } while (
    startKey &&
    rows.length < rowTarget &&
    now() - started < readDeadlineMs
  );

  const { data, count } = packChunk(rows, source, fields, maxPayloadBytes);
  const next = count < rows.length ? rows[count - 1] : startKey;
  return { data, count, cursor: next ? encodeCursor(source, next) : null };
}

export async function readPartitionedChunk(
  queryPage: PartitionedQueryPage,
  source: RowSource,
  partitionKeys: readonly string[],
  cursor: PartitionedCursor,
  requested: readonly string[],
  {
    maxPayloadBytes,
    rowTarget,
    readDeadlineMs,
    concurrency = 24,
    now = Date.now,
  }: ChunkOptions
) {
  const fields = chunkFields(source, requested);
  const rows: Row[] = [];
  const rowPartitions: number[] = [];
  const started = now();
  let nextIndex = cursor.index;
  let incomplete: { index: number; key: Row } | undefined;

  const append = (index: number, items: readonly Row[]) => {
    for (const row of items) {
      rows.push(row);
      rowPartitions.push(index);
    }
  };

  const drainPartition = async (
    index: number,
    startKey: Record<string, unknown> | undefined,
    budget: number
  ) => {
    const partitionRows: Row[] = [];
    let key = startKey;
    const pk = partitionKeys[index];
    do {
      const page = await queryPage(
        pk,
        key,
        Math.max(1, budget - partitionRows.length)
      );
      partitionRows.push(...(page.Items ?? []));
      key = page.LastEvaluatedKey;
    } while (
      key &&
      partitionRows.length < budget &&
      now() - started < readDeadlineMs
    );
    return { index, rows: partitionRows, lastKey: key };
  };

  if (cursor.startKey) {
    const resumed = await drainPartition(nextIndex, cursor.startKey, rowTarget);
    append(resumed.index, resumed.rows);
    if (resumed.lastKey) {
      incomplete = { index: resumed.index, key: resumed.lastKey };
    } else {
      nextIndex++;
    }
  }

  while (
    !incomplete &&
    nextIndex < partitionKeys.length &&
    rows.length < rowTarget &&
    now() - started < readDeadlineMs
  ) {
    const waveEnd = Math.min(partitionKeys.length, nextIndex + concurrency);
    const waveSize = waveEnd - nextIndex;
    const perKeyBudget = Math.max(
      1,
      Math.ceil((rowTarget - rows.length) / waveSize)
    );
    const wave = await Promise.all(
      Array.from({ length: waveSize }, (_, offset) =>
        drainPartition(nextIndex + offset, undefined, perKeyBudget)
      )
    );
    for (const part of wave) {
      append(part.index, part.rows);
      let lastKey = part.lastKey;
      if (lastKey && rows.length < rowTarget && now() - started < readDeadlineMs) {
        const rest = await drainPartition(
          part.index,
          lastKey,
          rowTarget - rows.length
        );
        append(rest.index, rest.rows);
        lastKey = rest.lastKey;
      }
      nextIndex = part.index + 1;
      if (lastKey) {
        incomplete = { index: part.index, key: lastKey };
        break;
      }
      if (rows.length >= rowTarget) break;
    }
  }

  const { data, count } = packChunk(
    rows,
    source,
    fields,
    maxPayloadBytes,
    Math.min(rows.length, rowTarget)
  );

  let nextCursor: string | null = null;
  if (count < rows.length) {
    const lastPartition = rowPartitions[count - 1];
    if (
      rowPartitions[count] === lastPartition ||
      incomplete?.index === lastPartition
    ) {
      nextCursor = encodePartitionedCursor(
        source,
        lastPartition,
        rows[count - 1]
      );
    } else {
      nextCursor = encodePartitionedCursor(source, rowPartitions[count]);
    }
  } else if (incomplete) {
    nextCursor = encodePartitionedCursor(
      source,
      incomplete.index,
      incomplete.key
    );
  } else if (nextIndex < partitionKeys.length) {
    nextCursor = encodePartitionedCursor(source, nextIndex);
  }

  return { data, count, cursor: nextCursor };
}

export type BatchGet = (
  ids: string[]
) => Promise<{ items: Row[]; unprocessed: string[] }>;

const BATCH_GET_LIMIT = 100;

export async function joinRows(
  rows: Row[],
  join: NonNullable<RowSource['join']>,
  attributes: readonly string[],
  batchGet: BatchGet,
  accept: (item: Row) => boolean,
  { concurrency = 8, attempts = 5, backoffMs = 50 } = {}
): Promise<Row[]> {
  const ids = Array.from(
    new Set(
      rows
        .map((row) => row[join.foreignKey])
        .filter((id): id is string => typeof id === 'string')
    )
  );
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += BATCH_GET_LIMIT) {
    batches.push(ids.slice(i, i + BATCH_GET_LIMIT));
  }
  const found = new Map<string, Row>();
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      let pending = batches[next++];
      for (let attempt = 0; pending.length; attempt++) {
        if (attempt === attempts) {
          throw new Error(`${join.model} lookups were not processed`);
        }
        if (attempt > 0) {
          await new Promise((r) => setTimeout(r, backoffMs * 2 ** attempt));
        }
        const { items, unprocessed } = await batchGet(pending);
        for (const item of items) {
          if (accept(item)) found.set(String(item.id), item);
        }
        pending = unprocessed;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, batches.length) }, worker)
  );
  return rows.map((row) => {
    const item = found.get(String(row[join.foreignKey]));
    const joined = Object.fromEntries(
      attributes.map((name) => [`${join.prefix}.${name}`, item?.[name]])
    );
    return { ...row, ...joined };
  });
}
