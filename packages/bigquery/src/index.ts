/**
 * Public entry point of the BigQuery adapter package: the adapter, the client
 * factory, the settings parser and the SQL builders.
 */
export * from './bigquery-adapter.js';
export {
  createBigQueryClient,
  type BigQueryClientFactory,
  type BigQueryHandle,
  type QueryRequest,
} from './client.js';
export {
  parseSettings,
  DEFAULT_MAX_BYTES_BILLED,
  type BigQuerySettings,
} from './settings.js';
export { buildSelect, buildGet, mapType, escapeLike } from './sql.js';
export { mapBigQueryError, TOO_EXPENSIVE } from './errors.js';
export { toPlain, toPlainRows } from './serialize.js';
