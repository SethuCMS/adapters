/**
 * Translate BigQuery errors into the platform's error codes. Only the HTTP
 * status and Google's short `reason` word are read, never the message: the
 * message can name tables, projects and query text.
 */
import { SethuError, errors, isSethuError } from '@sethucms/core';

/** Start of the message given when a query would read more than the connection allows. */
export const TOO_EXPENSIVE = 'This query would read more data than this connection allows';

/** Read the reason word Google attaches to an error, if any. */
function reasonOf(error: unknown): string {
  const list = (error as { errors?: unknown })?.errors;
  if (Array.isArray(list)) {
    const reason = (list[0] as { reason?: unknown } | undefined)?.reason;
    if (typeof reason === 'string') {
      return reason;
    }
  }
  return '';
}

export function mapBigQueryError(error: unknown): SethuError {
  if (isSethuError(error)) {
    return error;
  }
  const status =
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'number'
      ? (error as { code: number }).code
      : -1;
  const reason = reasonOf(error);
  // Only the two short codes go to the server log: they say what Google objected to without query text.
  if (status !== -1 || reason !== '') {
    console.error(
      JSON.stringify({
        level: 'warn',
        event: 'bigquery.error',
        status,
        reason: reason.slice(0, 60),
      }),
    );
  }

  if (reason === 'bytesBilledLimitExceeded') {
    return errors.unsupported(
      `${TOO_EXPENSIVE}. Filter on fewer columns or rows, or raise the limit in the connection settings`,
    );
  }
  if (
    reason === 'quotaExceeded' ||
    reason === 'rateLimitExceeded' ||
    status === 429
  ) {
    return errors.rateLimited('The database is rate limiting requests');
  }
  if (status === 401 || reason === 'authError' || reason === 'invalid_grant') {
    return errors.authFailed('The database rejected the credentials');
  }
  if (status === 403 || reason === 'accessDenied') {
    return errors.forbidden('The service account is not allowed to do this');
  }
  if (status === 404 || reason === 'notFound') {
    return errors.notFound(
      'The project, dataset or table was not found. Check the project, dataset and location',
    );
  }
  if (status === 400 || reason === 'invalidQuery' || reason === 'invalid') {
    return errors.validation('The database rejected the query');
  }
  if (reason === 'timeout' || reason === 'jobTimeout' || status === 408) {
    return errors.timeout('The database took too long to respond');
  }
  if (
    (status >= 500 && status < 600) ||
    reason === 'backendError' ||
    reason === 'internalError' ||
    reason === 'jobBackendError'
  ) {
    return errors.connectionFailed('Could not reach the database');
  }
  const nodeCode = (error as { code?: unknown } | null)?.code;
  if (
    typeof nodeCode === 'string' &&
    /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN)$/.test(nodeCode)
  ) {
    return errors.connectionFailed('Could not reach the database');
  }
  return errors.internal('Database error', { status: String(status) }, error);
}
