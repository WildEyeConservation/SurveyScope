import pLimit from 'p-limit';
import { decodeRows, type RowChunk } from '../shared/rowChunk';
import {
  chunkFields,
  ROW_SOURCES,
  type FieldOf,
  type RowOf,
  type RowSource,
  type RowSourceName,
} from '../shared/rowSources';
import { fetchAllPaginatedResults } from './utils';

// Keep GraphQL request payloads well under AppSync's 1 MB limit.
const MAX_PARTITION_KEYS_PER_REQUEST = 1000;

type ChunkQuery = (
  input: {
    source: string;
    scopeId: string;
    fields: string[];
    partitionKeys?: string[];
    beginsWith?: string;
    between?: [number, number];
    betweenText?: [string, string];
    cursor?: string;
  },
  options: { signal?: AbortSignal },
) => Promise<{ data?: unknown; errors?: { message?: string }[] }>;

interface ChunkPage {
  data: string;
  count: number;
  cursor: string | null;
}

export interface RowQueryOptions {
  signal?: AbortSignal;
  // Partition keys to query when the source scopes on its sort key.
  partitionKeys?: readonly string[];
  // Prefix of the source's sort key, e.g. a detector name.
  beginsWith?: string;
  // Inclusive range of the sort key.
  between?: [number, number] | [string, string];
}

export interface LoadRowsOptions extends RowQueryOptions {
  onProgress?: (count: number) => void;
  fallback?: () => Promise<unknown[]>;
}

// Resolved at runtime because the generated client may predate this query.
function resolveChunkQuery(client: unknown): ChunkQuery | undefined {
  const queries = (client as { queries?: Record<string, unknown> }).queries;
  const query = queries?.getRowChunk;
  return typeof query === 'function' ? (query as ChunkQuery) : undefined;
}

async function gunzipJson(base64: string): Promise<RowChunk> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).json();
}

function resolvePartitionKeys(
  name: RowSourceName,
  partitionKeys: readonly string[] | undefined,
): string[] | undefined {
  const source = ROW_SOURCES[name] as RowSource;
  if (source.scopeOn === 'sortKey') {
    if (partitionKeys === undefined) {
      throw new Error(`${name} requires partitionKeys`);
    }
    return Array.from(new Set(partitionKeys));
  }
  if (partitionKeys !== undefined) {
    throw new Error(`${name} does not accept partitionKeys`);
  }
  return undefined;
}

// Resolves false when the deployed API has no chunk query.
export async function forEachRowChunk<
  S extends RowSourceName,
  F extends FieldOf<S>,
>(
  client: unknown,
  source: S,
  scopeId: string,
  fields: readonly F[],
  onRows: (rows: RowOf<S, F>[]) => void,
  { signal, partitionKeys, beginsWith, between }: RowQueryOptions = {},
): Promise<boolean> {
  const uniqueKeys = resolvePartitionKeys(source, partitionKeys);
  const query = resolveChunkQuery(client);
  if (!query) return false;
  const { fields: kinds } = ROW_SOURCES[source] as RowSource;

  const batches: (string[] | undefined)[] = [];
  if (uniqueKeys !== undefined) {
    if (uniqueKeys.length === 0) return true;
    for (
      let i = 0;
      i < uniqueKeys.length;
      i += MAX_PARTITION_KEYS_PER_REQUEST
    ) {
      batches.push(uniqueKeys.slice(i, i + MAX_PARTITION_KEYS_PER_REQUEST));
    }
  } else {
    batches.push(undefined);
  }

  for (const batch of batches) {
    let cursor: string | null = null;
    do {
      const { data, errors } = await query(
        {
          source,
          scopeId,
          fields: [...fields],
          ...(batch === undefined ? {} : { partitionKeys: batch }),
          ...(beginsWith === undefined ? {} : { beginsWith }),
          ...(between === undefined
            ? {}
            : typeof between[0] === 'string'
              ? { betweenText: between as [string, string] }
              : { between: between as [number, number] }),
          cursor: cursor ?? undefined,
        },
        { signal },
      );
      if (errors?.length) {
        throw new Error(
          errors.map((entry) => entry.message ?? 'Unknown error').join('; '),
        );
      }
      const page = (typeof data === 'string' ? JSON.parse(data) : data) as
        ChunkPage | undefined;
      if (!page) throw new Error(`Empty ${source} chunk response`);
      const chunk = await gunzipJson(page.data);
      signal?.throwIfAborted();
      onRows(decodeRows(chunk, kinds) as RowOf<S, F>[]);
      cursor = page.cursor;
    } while (cursor);
  }
  return true;
}

async function paginate(
  client: unknown,
  name: RowSourceName,
  scopeId: string,
  fields: readonly string[],
  { signal, partitionKeys, beginsWith, between }: RowQueryOptions,
  onProgress?: (count: number) => void,
): Promise<unknown[]> {
  const source = ROW_SOURCES[name] as RowSource;
  const models = (client as { models: Record<string, Record<string, never>> })
    .models;
  const selection = chunkFields(source, fields);
  let rows: Record<string, unknown>[];
  if (source.scopeOn === 'sortKey') {
    let fetched = 0;
    const limit = pLimit(16);
    const perKey = await Promise.all(
      (partitionKeys ?? []).map((key) =>
        limit(async () => {
          signal?.throwIfAborted();
          let keyCount = 0;
          return fetchAllPaginatedResults<Record<string, unknown>>(
            models[source.model][name],
            {
              [source.partitionKey]: key,
              [source.sortKey!]: { eq: scopeId },
              selectionSet: selection,
              limit: 1000,
              signal,
            },
            (count) => {
              fetched += count - keyCount;
              keyCount = count;
              onProgress?.(fetched);
            },
          );
        }),
      ),
    );
    rows = perKey.flat();
  } else {
    const sortCondition =
      beginsWith !== undefined ? { beginsWith } : between && { between };
    rows = await fetchAllPaginatedResults<Record<string, unknown>>(
      models[source.model][name],
      {
        [source.partitionKey]: scopeId,
        ...(sortCondition && source.sortKey
          ? { [source.sortKey]: sortCondition }
          : {}),
        selectionSet: selection,
        limit: 10000,
        signal,
      },
      onProgress,
    );
  }
  // Joined fields come back nested; chunks carry them flat.
  const nested = selection.filter((field) => field.includes('.'));
  if (!nested.length) return rows;
  return rows.map((row) => {
    const flat = { ...row };
    for (const field of nested) {
      flat[field] = field
        .split('.')
        .reduce<unknown>(
          (value, key) => (value as Record<string, unknown> | null)?.[key],
          row,
        );
    }
    return flat;
  });
}

export async function loadRows<S extends RowSourceName, F extends FieldOf<S>>(
  client: unknown,
  source: S,
  scopeId: string,
  fields: readonly F[],
  options: LoadRowsOptions = {},
): Promise<RowOf<S, F>[]> {
  const partitionKeys = resolvePartitionKeys(source, options.partitionKeys);
  if (partitionKeys?.length === 0) return [];
  const resolved = partitionKeys ? { ...options, partitionKeys } : options;
  const { signal, onProgress, fallback } = resolved;
  const rows: RowOf<S, F>[] = [];
  try {
    const loaded = await forEachRowChunk(
      client,
      source,
      scopeId,
      fields,
      (page) => {
        for (const row of page) rows.push(row);
        onProgress?.(rows.length);
      },
      resolved,
    );
    if (loaded) return rows;
  } catch (error) {
    if (signal?.aborted) throw error;
    console.warn(`${source} chunks failed, paginating instead`, error);
  }
  const fallbackRows = fallback
    ? await fallback()
    : await paginate(client, source, scopeId, fields, resolved, onProgress);
  return fallbackRows as RowOf<S, F>[];
}

// Falling back after delivery would duplicate rows.
export async function streamRows<S extends RowSourceName, F extends FieldOf<S>>(
  client: unknown,
  source: S,
  scopeId: string,
  fields: readonly F[],
  onRows: (rows: RowOf<S, F>[]) => void,
  options: RowQueryOptions & {
    fallback: (onRows: (rows: RowOf<S, F>[]) => void) => Promise<void>;
  },
): Promise<void> {
  const partitionKeys = resolvePartitionKeys(source, options.partitionKeys);
  if (partitionKeys?.length === 0) return;
  const resolved = partitionKeys ? { ...options, partitionKeys } : options;
  let delivered = false;
  try {
    const loaded = await forEachRowChunk(
      client,
      source,
      scopeId,
      fields,
      (rows) => {
        delivered = true;
        onRows(rows);
      },
      resolved,
    );
    if (loaded) return;
  } catch (error) {
    if (resolved.signal?.aborted || delivered) throw error;
    console.warn(`${source} chunks failed, paginating instead`, error);
  }
  await resolved.fallback(onRows);
}
