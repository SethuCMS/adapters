// The one-connection-per-statement client (for Cloudflare Workers) against a
// real PostgreSQL. Skipped unless SETHUCMS_TEST_PG_URL is set.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { createPgClientPerQuery } from '../src/index.js';

const url = process.env['SETHUCMS_TEST_PG_URL'];
const skip = url ? false : 'set SETHUCMS_TEST_PG_URL to run';

const input = (readOnly: boolean) => {
  const parsed = new URL(url as string);
  return {
    connectionId: 'live',
    config: {
      host: parsed.hostname,
      port: Number(parsed.port || 5432),
      database: parsed.pathname.slice(1),
      ssl: false,
    },
    credentials: {
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
    },
    readOnly,
  };
};

test('per-query client: reads, and the database itself refuses writes when read-only', { skip }, async () => {
  const client = await createPgClientPerQuery(input(true));
  const read = await client.query('select $1::int + 1 as n', [41]);
  assert.deepEqual(read.rows, [{ n: 42 }]);
  await assert.rejects(client.query('create temp table t (a int)'), /read-only/i);
  await client.close();
});

test('per-query client: leaves no connection open between statements', { skip }, async () => {
  const client = await createPgClientPerQuery(input(false));
  // Other tests may use the same database at the same time, so look only for
  // sessions whose last statement carries this run's own marker.
  const marker = `marker_${randomBytes(6).toString('hex')}`;
  for (let i = 0; i < 5; i += 1) {
    await client.query(`select '${marker}' as m`);
  }
  const left = await client.query(
    "select count(*)::int as n from pg_stat_activity where query like $1 and pid <> pg_backend_pid()",
    [`%${marker}%`],
  );
  assert.equal((left.rows[0] as { n: number }).n, 0, 'statements must not leave connections behind');
  await client.close();
});
