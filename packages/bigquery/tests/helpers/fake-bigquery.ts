/**
 * An in-memory stand-in for BigQuery, for tests.
 *
 * It runs the SQL the adapter builds against SQLite (which accepts backtick
 * names and `@name` parameters), and answers the INFORMATION_SCHEMA queries
 * from a table list. It is NOT BigQuery: it proves our SQL is well formed and
 * parameterised, and that paging, filters and cost checks behave, but says
 * nothing about BigQuery's own SQL dialect, pricing or API.
 */
import { createRequire } from 'node:module';
// node:sqlite arrived in Node 22.5. It is loaded when a fake is made, not when
// this file is imported, so tests can skip cleanly on older Node (CI runs 20).
const loadSqlite = () =>
  (createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')).DatabaseSync;
import type {
  BigQueryHandle,
  QueryRequest,
} from '../../src/client.js';

export interface FakeTable {
  name: string;
  /** `type` is the BigQuery type name that INFORMATION_SCHEMA would report. */
  columns: Array<{ name: string; type: string; sqlite?: string }>;
  rows?: Array<Record<string, unknown>>;
}

export interface FakeBigQuery extends BigQueryHandle {
  /** Every request, in order, whether it was a dry run or a real run. */
  calls: Array<{ kind: 'dryRun' | 'query'; request: QueryRequest; maximumBytesBilled?: number }>;
  /** What each dry run reports. */
  bytesPerQuery: number;
  /** Make the next real run fail with this. */
  failNextQueryWith?: unknown;
}

export function createFakeBigQuery(
  projectId: string,
  dataset: string,
  tables: FakeTable[],
): FakeBigQuery {
  const db = new (loadSqlite())(':memory:');
  for (const table of tables) {
    const columns = table.columns
      .map((column) => `\`${column.name}\` ${column.sqlite ?? 'TEXT'}`)
      .join(', ');
    db.exec(`CREATE TABLE \`${projectId}.${dataset}.${table.name}\` (${columns})`);
    for (const row of table.rows ?? []) {
      const names = Object.keys(row);
      db.prepare(
        `INSERT INTO \`${projectId}.${dataset}.${table.name}\` (${names.map((n) => `\`${n}\``).join(', ')}) VALUES (${names.map((n) => `@${n}`).join(', ')})`,
      ).run(row as Record<string, never>);
    }
  }

  // SQLite cannot bind booleans.
  const bind = (params: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(params).map(([name, value]) => [
        name,
        typeof value === 'boolean' ? (value ? 1 : 0) : value,
      ]),
    ) as Record<string, never>;

  const fake: FakeBigQuery = {
    calls: [],
    bytesPerQuery: 1000,
    async dryRun(request) {
      fake.calls.push({ kind: 'dryRun', request });
      return { totalBytesProcessed: fake.bytesPerQuery };
    },
    async query(request) {
      fake.calls.push({
        kind: 'query',
        request,
        maximumBytesBilled: request.maximumBytesBilled,
      });
      if (fake.failNextQueryWith !== undefined) {
        const failure = fake.failNextQueryWith;
        fake.failNextQueryWith = undefined;
        throw failure;
      }
      if (/INFORMATION_SCHEMA\.TABLES/.test(request.sql)) {
        return tables.map((table) => ({ table_name: table.name }));
      }
      if (/INFORMATION_SCHEMA\.COLUMNS/.test(request.sql)) {
        return tables.flatMap((table) =>
          table.columns.map((column) => ({
            table_name: table.name,
            column_name: column.name,
            data_type: column.type,
            is_nullable: 'YES',
          })),
        );
      }
      // BigQuery's LIKE escapes with a backslash by default; SQLite needs it said.
      const sql = request.sql.replace(
        /LIKE (LOWER\(@\w+\))/g,
        "LIKE $1 ESCAPE '\\'",
      );
      return db.prepare(sql).all(bind(request.params)) as Array<
        Record<string, unknown>
      >;
    },
    async close() {},
  };
  return fake;
}
