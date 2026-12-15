/**
 * The real BigQuery client, backed by `@google-cloud/bigquery` (loaded on first
 * use). The adapter only talks to the small {@link BigQueryHandle} below, so
 * tests can replace it and the driver stays an optional dependency.
 */
import { errors } from '@sethucms/core';
import type { ConnectInput } from '@sethucms/adapter-sdk';
import { toPlainRows } from './serialize.js';
import { parseSettings } from './settings.js';

/** One statement to run: SQL text plus named parameters and their BigQuery types. */
export interface QueryRequest {
  sql: string;
  params: Record<string, unknown>;
  /** BigQuery type name for every parameter, for example `STRING` or `INT64`. */
  types: Record<string, string>;
  location: string | undefined;
}

/** What the adapter needs from the driver. */
export interface BigQueryHandle {
  /** Ask BigQuery what the statement would read, without running it or paying for it. */
  dryRun(request: QueryRequest): Promise<{ totalBytesProcessed: number }>;
  /** Run the statement. Google itself refuses it if it would bill more than `maximumBytesBilled`. */
  query(
    request: QueryRequest & { maximumBytesBilled: number; timeoutMs: number },
  ): Promise<Array<Record<string, unknown>>>;
  close(): Promise<void>;
}

/** Builds a connected {@link BigQueryHandle}. Tests inject a fake one. */
export type BigQueryClientFactory = (
  input: ConnectInput,
) => Promise<BigQueryHandle>;

/**
 * Default {@link BigQueryClientFactory}: connects with the real driver.
 * @throws internal error if `@google-cloud/bigquery` is not installed.
 */
export const createBigQueryClient: BigQueryClientFactory = async (input) => {
  const settings = parseSettings(input);

  let driver: any;
  try {
    // Variable specifier keeps the optional driver out of build-time resolution.
    const moduleName = '@google-cloud/bigquery';
    driver = await import(moduleName);
    driver = driver.default?.BigQuery ? driver.default : driver;
  } catch {
    throw errors.internal('The "@google-cloud/bigquery" package is not installed');
  }

  const options: Record<string, unknown> = { projectId: settings.projectId };
  if (settings.location) {
    options['location'] = settings.location;
  }
  if (settings.serviceAccount) {
    options['credentials'] = settings.serviceAccount;
  }
  const bigquery = new driver.BigQuery(options);

  return {
    async dryRun(request) {
      const [job] = await bigquery.createQueryJob({
        query: request.sql,
        params: request.params,
        types: request.types,
        location: request.location,
        dryRun: true,
      });
      return {
        totalBytesProcessed: Number(
          job.metadata?.statistics?.totalBytesProcessed ?? 0,
        ),
      };
    },
    async query(request) {
      const [job] = await bigquery.createQueryJob({
        query: request.sql,
        params: request.params,
        types: request.types,
        location: request.location,
        maximumBytesBilled: String(request.maximumBytesBilled),
        jobTimeoutMs: request.timeoutMs,
        labels: { app: 'sethucms' },
      });
      // wrapIntegers keeps INT64 values above 2^53 exact (the default would
      // throw); toPlainRows then turns every wrapper into plain text.
      const [rows] = await job.getQueryResults({ wrapIntegers: true });
      return toPlainRows(rows as Array<Record<string, unknown>>);
    },
    // The driver holds no connection to close.
    async close() {},
  };
};
