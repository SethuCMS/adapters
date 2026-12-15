/**
 * Parses and validates BigQuery connection settings from the generic
 * `ConnectInput`, including the service-account credential.
 */
import { errors, isSafeIdentifier } from '@sethucms/core';
import type { ConnectInput } from '@sethucms/adapter-sdk';

/** Validated, defaulted settings, produced only by {@link parseSettings}. */
export interface BigQuerySettings {
  projectId: string;
  dataset: string;
  /** Where the dataset lives (for example `US`, `EU`, `europe-west2`). Unset lets Google decide. */
  location: string | undefined;
  /** No query may read more than this many bytes. Checked by a dry run first, then enforced by Google. */
  maxBytesBilled: number;
  statementTimeoutMs: number;
  /** Table name to key column name. A table without an entry is not offered. */
  keys: Map<string, string>;
  serviceAccount: { client_email: string; private_key: string } | undefined;
}

// Allow-lists that mirror Google's naming rules. Names go into SQL text, so they are never looser than this.
const PROJECT = /^[a-z][a-z0-9\-]{4,28}[a-z0-9]$/;
const DATASET = /^[A-Za-z0-9_]{1,1024}$/;
const LOCATION = /^[A-Za-z][A-Za-z0-9\-]{1,40}$/;

/** Default cost cap: 1 GB per query (about 0.006 USD at on-demand prices). */
export const DEFAULT_MAX_BYTES_BILLED = 1_000_000_000;
const MIN_MAX_BYTES = 1_000_000;
const MAX_MAX_BYTES = 10_000_000_000_000;

/**
 * Read the declared key columns. Accepts a list like `orders:id, customers:customer_id`
 * (what the admin form sends) or an object `{ "orders": "id" }`.
 */
function parseKeys(raw: unknown): Map<string, string> | undefined {
  const pairs: Array<[unknown, unknown]> = [];
  if (raw === undefined || raw === null || raw === '') {
    return new Map();
  }
  if (typeof raw === 'string') {
    for (const part of raw.split(/[,;\n]/)) {
      const text = part.trim();
      if (text === '') {
        continue;
      }
      const match = /^([^:=\s]+)\s*[:=]\s*([^:=\s]+)$/.exec(text);
      if (!match) {
        return undefined;
      }
      pairs.push([match[1], match[2]]);
    }
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    pairs.push(...Object.entries(raw as Record<string, unknown>));
  } else {
    return undefined;
  }
  if (pairs.length > 500) {
    return undefined;
  }
  const keys = new Map<string, string>();
  for (const [table, column] of pairs) {
    if (
      typeof table !== 'string' ||
      typeof column !== 'string' ||
      !isSafeIdentifier(table) ||
      !isSafeIdentifier(column)
    ) {
      return undefined;
    }
    keys.set(table, column);
  }
  return keys;
}

/** Check connection settings. Messages say which setting is wrong and never include credential values. */
export function parseSettings(input: ConnectInput): BigQuerySettings {
  const { config, credentials } = input;
  const problems: string[] = [];

  const projectId = config['projectId'];
  if (typeof projectId !== 'string' || !PROJECT.test(projectId)) {
    problems.push('projectId');
  }
  const dataset = config['dataset'];
  if (typeof dataset !== 'string' || !DATASET.test(dataset)) {
    problems.push('dataset');
  }
  const location = config['location'];
  if (
    location !== undefined &&
    (typeof location !== 'string' || !LOCATION.test(location))
  ) {
    problems.push('location');
  }
  const maxBytesBilled = config['maxBytesBilled'] ?? DEFAULT_MAX_BYTES_BILLED;
  if (
    typeof maxBytesBilled !== 'number' ||
    !Number.isInteger(maxBytesBilled) ||
    maxBytesBilled < MIN_MAX_BYTES ||
    maxBytesBilled > MAX_MAX_BYTES
  ) {
    problems.push('maxBytesBilled');
  }
  const statementTimeoutMs = config['statementTimeoutMs'] ?? 30_000;
  if (
    typeof statementTimeoutMs !== 'number' ||
    !Number.isInteger(statementTimeoutMs) ||
    statementTimeoutMs < 1000 ||
    statementTimeoutMs > 300_000
  ) {
    problems.push('statementTimeoutMs');
  }
  const keys = parseKeys(config['keys']);
  if (keys === undefined) {
    problems.push('keys');
  }

  // The service account key (JSON text or an object). Without one, Google's default credentials are used.
  let serviceAccount: BigQuerySettings['serviceAccount'];
  let raw = credentials['serviceAccount'];
  let badKey = false;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      badKey = true;
      raw = undefined;
    }
  }
  if (raw !== undefined && raw !== null) {
    const key = raw as { client_email?: unknown; private_key?: unknown };
    if (
      typeof key.client_email === 'string' &&
      typeof key.private_key === 'string'
    ) {
      serviceAccount = {
        client_email: key.client_email,
        private_key: key.private_key,
      };
    } else {
      badKey = true;
    }
  }
  if (badKey) {
    problems.push('credentials.serviceAccount');
  }

  if (problems.length > 0) {
    throw errors.validation(
      `Invalid BigQuery connection settings: ${problems.join(', ')}`,
    );
  }
  return {
    projectId: projectId as string,
    dataset: dataset as string,
    location: location as string | undefined,
    maxBytesBilled: maxBytesBilled as number,
    statementTimeoutMs: statementTimeoutMs as number,
    keys: keys as Map<string, string>,
    serviceAccount,
  };
}
