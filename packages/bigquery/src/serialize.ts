/**
 * Turn what the Google client returns into plain JSON values.
 *
 * The client hands back wrapper objects for most non-text types: INT64 (when
 * asked to wrap), TIMESTAMP, DATETIME, DATE, TIME, GEOGRAPHY, NUMERIC (a `Big`
 * number) and BYTES (a Buffer). A wrapper would reach the API as an odd object
 * or lose precision as a JS number, so each becomes text:
 *   - whole numbers and decimals as exact digit strings, never as floats
 *   - dates and times as the text BigQuery itself writes
 *   - bytes as base64
 */

/** True for the client's wrapper classes: a plain object whose `value` is text. */
const isWrapper = (value: object): value is { value: unknown } => {
  const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
  return (
    typeof name === 'string' &&
    /^(BigQueryInt|BigQueryTimestamp|BigQueryDatetime|BigQueryDate|BigQueryTime|Geography)$/.test(
      name,
    ) &&
    'value' in value
  );
};

/** A `Big` (big.js) decimal: has coefficient, exponent and sign. */
const isBig = (
  value: object,
): value is { toFixed: () => string } =>
  typeof (value as { toFixed?: unknown }).toFixed === 'function' &&
  Array.isArray((value as { c?: unknown }).c);

export function toPlain(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (depth > 20) {
    return null; // a runaway nested value is not worth following
  }
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'bigint':
      return value.toString();
    case 'object':
      break;
    default:
      return null;
  }
  const object = value as object;
  if (Buffer.isBuffer(object)) {
    return object.toString('base64');
  }
  if (object instanceof Date) {
    return Number.isNaN(object.getTime()) ? null : object.toISOString();
  }
  if (Array.isArray(object)) {
    return object.map((item) => toPlain(item, depth + 1));
  }
  if (isWrapper(object)) {
    return object.value === null || object.value === undefined
      ? null
      : String(object.value);
  }
  if (isBig(object)) {
    return object.toFixed();
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(object)) {
    out[key] = toPlain(item, depth + 1);
  }
  return out;
}

/** Plain-JSON copy of every row. */
export const toPlainRows = (
  rows: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> =>
  rows.map((row) => toPlain(row) as Record<string, unknown>);
