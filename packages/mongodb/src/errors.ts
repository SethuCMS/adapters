/** Translate MongoDB errors into the platform's error codes. Only codes are used, never driver text. */
import { SethuError, errors, isSethuError } from '@sethucms/core';

/**
 * Map any thrown value to a {@link SethuError}. Already-mapped errors pass
 * through so nested `run()` calls do not double-wrap.
 */
export function mapMongoError(error: unknown): SethuError {
  if (isSethuError(error)) {
    return error;
  }
  const e = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown;
    name?: unknown;
    syscall?: unknown;
    message?: unknown;
  };
  const code = typeof e.code === 'number' ? e.code : 0;
  const name = typeof e.name === 'string' ? e.name : '';

  // 11000/11001: duplicate key on a unique index.
  if (code === 11000 || code === 11001) {
    return errors.conflict(
      'A record with the same unique value already exists',
    );
  }
  // 18 AuthenticationFailed, 8000 Atlas auth failure.
  if (code === 18 || code === 8000) {
    return errors.authFailed(
      'The database rejected the user name or password. Check them, and that the login database (authSource) is the one the user was created in, usually admin',
    );
  }
  // 13 Unauthorized, 31 RoleNotFound, 20 IllegalOperation, 97 read-only
  // style permission failures: the user lacks privileges.
  if (code === 13 || code === 31 || code === 20 || code === 97) {
    return errors.forbidden(
      'The database user is not allowed to do this. Give it the read role on this database',
    );
  }
  // 50 MaxTimeMSExpired: our maxTimeMS cap on a statement fired.
  if (code === 50 || name === 'MongoNetworkTimeoutError') {
    return errors.timeout('The database took too long to respond');
  }
  // 121 DocumentValidationFailure and related schema/type errors.
  if (code === 121 || code === 2 || code === 14 || code === 52 || code === 53) {
    return errors.validation('The database rejected the value');
  }
  // The driver text is read here only to tell the cases apart. It is never
  // returned: the messages below are fixed words.
  const text = typeof e.message === 'string' ? e.message : '';
  // querySrv lookups for mongodb+srv hosts failed: a wrong name, a paused or
  // deleted Atlas cluster, or a resolver that cannot answer SRV records.
  if (e.syscall === 'querySrv' || e.syscall === 'queryTxt' || /querySrv|queryTxt/.test(text)) {
    return errors.connectionFailed(
      'The host name could not be looked up. Check the cluster address, and that the Atlas cluster is not paused or deleted',
    );
  }
  // A certificate or protocol problem, not a network one.
  if (
    /^ERR_(TLS|SSL)|CERT_|SELF_SIGNED|certificate|altnames|ssl3_|wrong version number/i.test(
      `${typeof e.code === 'string' ? e.code : ''} ${text}`,
    )
  ) {
    return errors.connectionFailed(
      'The secure connection (TLS) failed. Check that the host name matches the certificate; for a database on your own machine, turn encryption off',
    );
  }
  if (name === 'MongoParseError' || name === 'MongoAPIError') {
    return errors.validation('The connection settings were not accepted. Check the host, database and login database');
  }
  if (name === 'MongoServerSelectionError') {
    return errors.connectionFailed(
      'Could not reach the database. Check the host name, that this gateway is allowed by the database firewall (for Atlas, the IP access list), and that the cluster is running',
    );
  }
  if (
    name === 'MongoServerSelectionError' ||
    name === 'MongoNetworkError' ||
    name === 'MongoNotConnectedError' ||
    name === 'MongoTopologyClosedError'
  ) {
    return errors.connectionFailed('Could not reach the database');
  }
  if (
    name === 'MongoServerError' &&
    /auth/i.test(String((error as { codeName?: unknown }).codeName ?? ''))
  ) {
    return errors.authFailed('The database rejected the credentials');
  }
  return errors.internal(
    'Database error',
    { code: String(code || name) },
    error,
  );
}
