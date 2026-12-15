/**
 * Building BigQuery SQL from portable queries, and reading rows back.
 *
 * Two rules keep this safe:
 *  1. Values NEVER go into the SQL text. They are named parameters (`@p1`),
 *     sent separately with an explicit type.
 *  2. Names (project, dataset, table, column) come from validated settings and
 *     the collection definition, are checked against a strict pattern, and are
 *     quoted with backticks.
 * Only SELECT is ever built here. `assertSelect` is a last check before sending.
 */
import {
  errors,
  isSafeIdentifier,
  primaryKeyOf,
  type CanonicalType,
  type CollectionDefinition,
  type Filter,
  type Query,
} from '@sethucms/core';
import type { RecordData } from '@sethucms/adapter-sdk';

/** A statement ready to send. */
export interface CompiledSql {
  sql: string;
  params: Record<string, unknown>;
  types: Record<string, string>;
}

/** Where the data lives, and the real BigQuery type of each column (a `datetime` may be a TIMESTAMP or a DATETIME). */
export interface Target {
  projectId: string;
  dataset: string;
  collection: CollectionDefinition;
  /** `column name` to BigQuery type name, from introspection. */
  nativeTypes?: ReadonlyMap<string, string>;
}

const PROJECT = /^[a-z][a-z0-9\-]{4,28}[a-z0-9]$/;
const DATASET = /^[A-Za-z0-9_]{1,1024}$/;

function quote(name: string): string {
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,299}$/.test(name)) {
    throw errors.internal('Refused to use an unsafe identifier');
  }
  return `\`${name}\``;
}

/** `project.dataset.table` in one pair of backticks, every part checked. */
export function tableOf(target: Target): string {
  const table = target.collection.nativeName ?? target.collection.name;
  if (
    !PROJECT.test(target.projectId) ||
    !DATASET.test(target.dataset) ||
    !isSafeIdentifier(table)
  ) {
    throw errors.internal('Refused to use an unsafe identifier');
  }
  return `\`${target.projectId}.${target.dataset}.${table}\``;
}

/** The dataset's metadata views, for example `INFORMATION_SCHEMA.COLUMNS`. */
export function informationSchema(
  projectId: string,
  dataset: string,
  view: 'COLUMNS' | 'TABLES',
): string {
  if (!PROJECT.test(projectId) || !DATASET.test(dataset)) {
    throw errors.internal('Refused to use an unsafe identifier');
  }
  return `\`${projectId}.${dataset}\`.INFORMATION_SCHEMA.${view}`;
}

/** Defence in depth: nothing but a single SELECT ever leaves this adapter. */
export function assertSelect(sql: string): void {
  if (!/^SELECT\s/.test(sql) || sql.includes(';')) {
    throw errors.internal('Refused to run a statement that is not a SELECT');
  }
}

/** Escape LIKE wildcards. BigQuery's LIKE has no ESCAPE clause: a backslash escapes `%`, `_` and itself. */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

class Params {
  readonly values: Record<string, unknown> = {};
  readonly types: Record<string, string> = {};
  private count = 0;
  add(value: unknown, type: string): string {
    this.count += 1;
    const name = `p${this.count}`;
    this.values[name] = value;
    this.types[name] = type;
    return `@${name}`;
  }
}

/** The BigQuery parameter type that matches a column. */
function paramType(
  target: Target,
  field: { name: string; type: CanonicalType },
): string {
  switch (field.type) {
    case 'integer':
      return 'INT64';
    case 'decimal':
      return 'FLOAT64';
    case 'boolean':
      return 'BOOL';
    case 'date':
      return 'DATE';
    case 'datetime':
      return (
        (target.nativeTypes?.get(field.name) ?? 'TIMESTAMP').startsWith(
          'DATETIME',
        )
          ? 'DATETIME'
          : 'TIMESTAMP'
      );
    default:
      return 'STRING';
  }
}

/** A filter value in the form the driver wants for its type. */
function toParameter(type: string, value: unknown): unknown {
  if (value !== null && typeof value === 'object') {
    throw errors.validation('Filter values must be plain values');
  }
  if (type === 'INT64' && typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw errors.validation('Integer is too large for a filter');
    }
    return value;
  }
  if (type === 'DATETIME' && typeof value === 'string') {
    // DATETIME has no zone: send the UTC wall-clock time.
    return value.replace(/Z$/, '').replace(/\.0+$/, '');
  }
  return value;
}

function fieldOf(collection: CollectionDefinition, name: string) {
  const field = collection.fields.find((candidate) => candidate.name === name);
  if (!field) {
    throw errors.validation('Unknown field');
  }
  return field;
}

function compileFilter(
  filter: Filter,
  target: Target,
  params: Params,
): string {
  const { collection } = target;
  if ('and' in filter) {
    return `(${filter.and.map((child) => compileFilter(child, target, params)).join(' AND ')})`;
  }
  if ('or' in filter) {
    return `(${filter.or.map((child) => compileFilter(child, target, params)).join(' OR ')})`;
  }
  // NOT of NULL is NULL, which would drop the row. Treat "unknown" as a match, like the other adapters.
  if ('not' in filter) {
    return `(NOT COALESCE(${compileFilter(filter.not, target, params)}, FALSE))`;
  }

  const field = fieldOf(collection, filter.field);
  const column = quote(field.name);
  const type = paramType(target, field);
  const value = filter.value;
  const param = (raw: unknown) => params.add(toParameter(type, raw), type);

  switch (filter.op) {
    case 'eq':
      return value === null ? `${column} IS NULL` : `${column} = ${param(value)}`;
    case 'ne':
      return value === null
        ? `${column} IS NOT NULL`
        : `${column} IS DISTINCT FROM ${param(value)}`;
    case 'lt':
      return `${column} < ${param(value)}`;
    case 'lte':
      return `${column} <= ${param(value)}`;
    case 'gt':
      return `${column} > ${param(value)}`;
    case 'gte':
      return `${column} >= ${param(value)}`;
    case 'in':
    case 'nin': {
      const list = value as unknown[];
      const hasNull = list.includes(null);
      const placeholders = list
        .filter((item) => item !== null)
        .map((item) => param(item));
      if (filter.op === 'in') {
        if (placeholders.length === 0) {
          return `${column} IS NULL`;
        }
        return hasNull
          ? `(${column} IN (${placeholders.join(', ')}) OR ${column} IS NULL)`
          : `${column} IN (${placeholders.join(', ')})`;
      }
      if (placeholders.length === 0) {
        return `${column} IS NOT NULL`;
      }
      return hasNull
        ? `(${column} IS NOT NULL AND ${column} NOT IN (${placeholders.join(', ')}))`
        : `(${column} IS NULL OR ${column} NOT IN (${placeholders.join(', ')}))`;
    }
    case 'contains': {
      if (field.type === 'array') {
        return `${param(value)} IN UNNEST(${column})`;
      }
      // BigQuery has no ILIKE: lower-case both sides. User text is escaped so '%' and '_' match literally.
      return `LOWER(${column}) LIKE LOWER(${params.add(`%${escapeLike(String(value))}%`, 'STRING')})`;
    }
    case 'startsWith':
      return `LOWER(${column}) LIKE LOWER(${params.add(`${escapeLike(String(value))}%`, 'STRING')})`;
    case 'exists':
      return value === false ? `${column} IS NULL` : `${column} IS NOT NULL`;
  }
}

function selectList(
  collection: CollectionDefinition,
  projection?: string[],
): string {
  const names = projection ?? collection.fields.map((field) => field.name);
  return names.map((name) => quote(fieldOf(collection, name).name)).join(', ');
}

/** List records. Reads one extra row so the adapter can tell whether another page exists. */
export function buildSelect(
  target: Target,
  query: Query,
  offset: number,
): CompiledSql {
  const { collection } = target;
  const params = new Params();
  const where = query.filter
    ? ` WHERE ${compileFilter(query.filter, target, params)}`
    : '';
  // Sort by the caller's fields, then by the key, so pages never overlap or skip.
  // BigQuery already puts NULL first when ascending and last when descending.
  const keyName = primaryKeyOf(collection).name;
  const sorts = [...(query.sort ?? [])];
  if (!sorts.some((sort) => sort.field === keyName)) {
    sorts.push({ field: keyName, dir: 'asc' });
  }
  const orderBy = sorts
    .map(
      (sort) =>
        `${quote(fieldOf(collection, sort.field).name)} ${sort.dir === 'asc' ? 'ASC' : 'DESC'}`,
    )
    .join(', ');
  const limit = params.add(query.page.limit + 1, 'INT64');
  const skip = params.add(offset, 'INT64');
  return {
    sql: `SELECT ${selectList(collection, query.projection)} FROM ${tableOf(target)}${where} ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${skip}`,
    params: params.values,
    types: params.types,
  };
}

/** SELECT one record by key. The id is bound, never written into the text. */
export function buildGet(target: Target, id: string | number): CompiledSql {
  const { collection } = target;
  const key = fieldOf(collection, primaryKeyOf(collection).name);
  const params = new Params();
  const marker = params.add(id, paramType(target, key));
  return {
    sql: `SELECT ${selectList(collection)} FROM ${tableOf(target)} WHERE ${quote(key.name)} = ${marker} LIMIT 1`,
    params: params.values,
    types: params.types,
  };
}

// ---------------------------------------------------------------------------
// Types and rows
// ---------------------------------------------------------------------------

/** Map a BigQuery column type (as INFORMATION_SCHEMA writes it) to a canonical type. */
export function mapType(dataType: string): { type: CanonicalType; lossy: boolean } {
  const upper = dataType.toUpperCase();
  if (upper.startsWith('ARRAY<')) {
    return { type: 'array', lossy: false };
  }
  const base = upper.replace(/\(.*$/, '').replace(/<.*$/, '').trim();
  switch (base) {
    case 'STRING':
      return { type: 'string', lossy: false };
    case 'INT64':
    case 'INT':
    case 'SMALLINT':
    case 'INTEGER':
    case 'BIGINT':
    case 'TINYINT':
    case 'BYTEINT':
      return { type: 'integer', lossy: false };
    case 'FLOAT64':
    case 'FLOAT':
      return { type: 'decimal', lossy: false };
    // NUMERIC is exact in BigQuery but arrives as a JS number here, so very long values can lose digits.
    case 'NUMERIC':
    case 'DECIMAL':
    case 'BIGNUMERIC':
    case 'BIGDECIMAL':
      return { type: 'decimal', lossy: true };
    case 'BOOL':
    case 'BOOLEAN':
      return { type: 'boolean', lossy: false };
    case 'TIMESTAMP':
    case 'DATETIME':
      return { type: 'datetime', lossy: false };
    case 'DATE':
      return { type: 'date', lossy: false };
    case 'BYTES':
      return { type: 'binary', lossy: false };
    case 'JSON':
    case 'STRUCT':
    case 'RECORD':
      return { type: 'json', lossy: false };
    // GEOGRAPHY, TIME, INTERVAL, RANGE: shown as plain values, but not filterable.
    default:
      return { type: 'json', lossy: true };
  }
}

function isWrapped(value: unknown): value is { value: unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof Uint8Array) &&
    Object.keys(value).length === 1 &&
    'value' in value
  );
}

/** One driver value as a canonical value. */
export function fromStored(type: CanonicalType, value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return type === 'date' ? value.toISOString().slice(0, 10) : value.toISOString();
  }
  // The driver wraps TIMESTAMP, DATETIME, DATE and TIME values as `{ value: "..." }`.
  if (isWrapped(value) && typeof value.value === 'string') {
    const text = value.value;
    if (type === 'datetime') {
      // A DATETIME has no zone; it is read as UTC.
      const date = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`);
      return Number.isNaN(date.getTime()) ? text : date.toISOString();
    }
    if (type === 'date') {
      return text.slice(0, 10);
    }
    return text;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64');
  }
  if (type === 'integer' && typeof value === 'string' && /^-?\d+$/.test(value)) {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : value;
  }
  // NUMERIC values arrive as Big.js objects.
  if (
    type === 'decimal' &&
    typeof value === 'object' &&
    typeof (value as { toString?: unknown }).toString === 'function'
  ) {
    const asNumber = Number(String(value));
    return Number.isNaN(asNumber) ? String(value) : asNumber;
  }
  if (type === 'boolean' && (value === 0 || value === 1)) {
    return value === 1;
  }
  return value;
}

/** A driver row as a portable record. Only the collection's own columns are copied. */
export function toRecord(
  collection: CollectionDefinition,
  row: Record<string, unknown>,
): RecordData {
  const record: RecordData = {};
  for (const field of collection.fields) {
    if (Object.hasOwn(row, field.name)) {
      record[field.name] = fromStored(field.type, row[field.name]);
    }
  }
  return record;
}
