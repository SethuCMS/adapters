/**
 * The BigQuery adapter. Read-only, always.
 *
 * BigQuery is a data warehouse, not an application database, so:
 *   - nothing is ever written: create, update and delete are refused here as
 *     well as by the guard, and only SELECT statements are ever sent;
 *   - every query is priced first with a dry run and refused when it would read
 *     more than `maxBytesBilled`; Google enforces the same limit on the real run;
 *   - BigQuery has no primary keys and no cheap lookup by key, so the key column
 *     of each table is declared in the connection settings (`keys`), and a
 *     table without one is not offered;
 *   - paging uses LIMIT/OFFSET, which still reads (and bills) the skipped
 *     rows' columns, so deep pages cost as much as the whole filter.
 */
import {
  defineCapabilities,
  defineCollection,
  errors,
  isSafeIdentifier,
  primaryKeyOf,
  type Capabilities,
  type CollectionDefinition,
  type FieldDefinition,
  type Query,
} from '@sethucms/core';
import type {
  Adapter,
  ConnectInput,
  FindResult,
  RecordData,
} from '@sethucms/adapter-sdk';
import {
  createBigQueryClient,
  type BigQueryClientFactory,
  type BigQueryHandle,
  type QueryRequest,
} from './client.js';
import { TOO_EXPENSIVE, mapBigQueryError } from './errors.js';
import { parseSettings, type BigQuerySettings } from './settings.js';
import {
  assertSelect,
  buildGet,
  buildSelect,
  informationSchema,
  mapType,
  toRecord,
  type CompiledSql,
  type Target,
} from './sql.js';

const CAPABILITIES: Capabilities = defineCapabilities({
  joins: false,
  transactions: 'none',
  filters: { or: true, inequality: 'full', fullText: false },
  sort: 'any-field',
  pagination: { offset: true },
  aggregations: false,
  realtime: false,
  schema: 'enforced',
  writes: false,
});

// More columns than this in one dataset is not a content model.
const MAX_COLUMN_ROWS = 50_000;

/** Options for {@link BigQueryAdapter}. */
export interface BigQueryAdapterOptions {
  /** Replace the real driver, for tests. */
  clientFactory?: BigQueryClientFactory;
}

/** Adapter implementation for BigQuery (SDK `Adapter` contract). */
export class BigQueryAdapter implements Adapter {
  readonly type = 'bigquery';
  private handle: BigQueryHandle | undefined;
  private settings: BigQuerySettings | undefined;
  /** table name -> column name -> BigQuery type, filled by introspect. */
  private readonly nativeTypes = new Map<string, Map<string, string>>();
  private readonly clientFactory: BigQueryClientFactory;

  constructor(options: BigQueryAdapterOptions = {}) {
    this.clientFactory = options.clientFactory ?? createBigQueryClient;
  }

  /** Validate settings, open the client, and prove the dataset can be read (a tiny metadata query). */
  async connect(input: ConnectInput): Promise<void> {
    this.settings = parseSettings(input); // fails early, with a message that never includes secrets
    try {
      this.handle = await this.clientFactory(input);
      const { projectId, dataset } = this.settings;
      await this.execute({
        sql: `SELECT table_name FROM ${informationSchema(projectId, dataset, 'TABLES')} LIMIT 1`,
        params: {},
        types: {},
      });
    } catch (error) {
      await this.close();
      throw mapBigQueryError(error);
    }
  }

  capabilities(): Capabilities {
    return CAPABILITIES;
  }

  /**
   * Describe the tables and views of the dataset that have a declared key
   * column. Column types come from INFORMATION_SCHEMA.
   */
  async introspect(): Promise<CollectionDefinition[]> {
    const settings = this.connectedSettings();
    const rows = await this.run(() =>
      this.execute({
        sql: `SELECT table_name, column_name, data_type, is_nullable FROM ${informationSchema(settings.projectId, settings.dataset, 'COLUMNS')} ORDER BY table_name, ordinal_position LIMIT ${MAX_COLUMN_ROWS}`,
        params: {},
        types: {},
      }),
    );

    const tables = new Map<string, Array<Record<string, unknown>>>();
    for (const row of rows) {
      const table = String(row['table_name']);
      const list = tables.get(table) ?? [];
      list.push(row);
      tables.set(table, list);
    }

    const found: CollectionDefinition[] = [];
    this.nativeTypes.clear();
    for (const [table, columns] of tables) {
      const keyName = settings.keys.get(table);
      if (!isSafeIdentifier(table) || keyName === undefined) {
        continue; // no declared key, so no row identity
      }
      const fields: FieldDefinition[] = [];
      const native = new Map<string, string>();
      for (const column of columns) {
        const name = String(column['column_name']);
        const dataType = String(column['data_type']);
        if (!isSafeIdentifier(name)) {
          continue;
        }
        const mapped = mapType(dataType);
        native.set(name, dataType.toUpperCase());
        fields.push({
          name,
          type: mapped.type,
          primaryKey: name === keyName,
          generated: false,
          required: false,
          lossy: mapped.lossy,
        });
      }
      const key = fields.find((field) => field.primaryKey);
      // A key has to be something an id can be written as.
      if (!key || (key.type !== 'string' && key.type !== 'integer')) {
        continue;
      }
      try {
        found.push(defineCollection({ name: table, fields, relations: [] }));
        this.nativeTypes.set(table, native);
      } catch {
        // A table the content model cannot hold is left out.
      }
    }
    return found;
  }

  async find(
    collection: CollectionDefinition,
    query: Query,
    position: unknown,
  ): Promise<FindResult> {
    const offset = readOffset(position);
    const rows = await this.run(() =>
      this.execute(buildSelect(this.targetOf(collection), query, offset)),
    );
    const page = rows.slice(0, query.page.limit);
    return {
      records: page.map((row) => project(toRecord(collection, row), query.projection)),
      ...(rows.length > query.page.limit
        ? { nextPosition: { offset: offset + page.length } }
        : {}),
    };
  }

  /** Fetch one record by key. A lookup reads the key column of the whole table, so it is priced like a scan. */
  async get(
    collection: CollectionDefinition,
    id: string,
  ): Promise<RecordData | null> {
    const key = primaryKeyOf(collection);
    let value: string | number = id;
    if (key.type === 'integer') {
      if (!/^-?\d{1,15}$/.test(id)) {
        return null;
      }
      value = Number(id);
    }
    const rows = await this.run(() =>
      this.execute(buildGet(this.targetOf(collection), value)),
    );
    const row = rows[0];
    return row ? toRecord(collection, row) : null;
  }

  async create(): Promise<RecordData> {
    throw errors.readOnly('BigQuery connections are read-only');
  }

  async update(): Promise<RecordData> {
    throw errors.readOnly('BigQuery connections are read-only');
  }

  async delete(): Promise<void> {
    throw errors.readOnly('BigQuery connections are read-only');
  }

  async close(): Promise<void> {
    const handle = this.handle;
    this.handle = undefined;
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }

  // -------------------------------------------------------------------------

  private connectedSettings(): BigQuerySettings {
    if (!this.handle || !this.settings) {
      throw errors.connectionFailed('Adapter is not connected');
    }
    return this.settings;
  }

  private targetOf(collection: CollectionDefinition): Target {
    const settings = this.connectedSettings();
    const native = this.nativeTypes.get(collection.nativeName ?? collection.name);
    return {
      projectId: settings.projectId,
      dataset: settings.dataset,
      collection,
      ...(native ? { nativeTypes: native } : {}),
    };
  }

  /**
   * The one place a statement is sent. Price it with a dry run first and refuse
   * it when it would read too much; then run it with Google's own byte limit.
   */
  private async execute(
    compiled: CompiledSql | { sql: string; params: object; types: object },
  ): Promise<Array<Record<string, unknown>>> {
    const settings = this.connectedSettings();
    const handle = this.handle!;
    assertSelect(compiled.sql);
    const request: QueryRequest = {
      sql: compiled.sql,
      params: compiled.params as Record<string, unknown>,
      types: compiled.types as Record<string, string>,
      location: settings.location,
    };
    const estimate = await this.limit(handle.dryRun(request));
    if (estimate.totalBytesProcessed > settings.maxBytesBilled) {
      throw errors.unsupported(
        `${TOO_EXPENSIVE}. Filter on fewer columns or rows, or raise the limit in the connection settings`,
      );
    }
    return this.limit(
      handle.query({
        ...request,
        maximumBytesBilled: settings.maxBytesBilled,
        timeoutMs: settings.statementTimeoutMs,
      }),
    );
  }

  // Single funnel for driver calls so failures are mapped to platform errors
  // and raw Google messages never reach callers.
  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      throw mapBigQueryError(error);
    }
  }

  /** Give a call a time limit, so a stuck connection cannot hold a request forever. */
  private limit<T>(promise: Promise<T>): Promise<T> {
    const ms = this.settings?.statementTimeoutMs ?? 30_000;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(errors.timeout('The database took too long to respond')),
        ms,
      );
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }
}

function project(record: RecordData, projection: string[] | undefined): RecordData {
  return projection
    ? Object.fromEntries(
        Object.entries(record).filter(([name]) => projection.includes(name)),
      )
    : record;
}

// Paging position is opaque to callers; anything malformed means "start".
function readOffset(position: unknown): number {
  if (typeof position === 'object' && position !== null && 'offset' in position) {
    const offset = (position as { offset: unknown }).offset;
    if (typeof offset === 'number' && Number.isInteger(offset) && offset >= 0) {
      return offset;
    }
  }
  return 0;
}
