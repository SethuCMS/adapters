/**
 * Tests for the BigQuery adapter, run against an in-memory stand-in (see the
 * note in the fake: this is not proof for real BigQuery).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSethuError, parseQuery } from '@sethucms/core';
import {
  defineConformanceSuite,
  conformanceCollection,
} from '@sethucms/adapter-sdk/testing';
import {
  BigQueryAdapter,
  buildSelect,
  escapeLike,
  mapBigQueryError,
  mapType,
  parseSettings,
} from '../src/index.js';
// node:sqlite arrived in Node 22.5, so tests that use the fake are skipped on older Node.
const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split('.').map(Number);
const hasNodeSqlite = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 5);
const sqliteTest = (name: string, run: () => void | Promise<void>) =>
  test(name, { skip: !hasNodeSqlite && 'needs Node 22.5+ (node:sqlite)' }, run);
import { createFakeBigQuery, type FakeTable } from './helpers/fake-bigquery.js';

const PROJECT = 'demo-project';
const DATASET = 'shop';

const input = (extra: Record<string, unknown> = {}, readOnly = true) => ({
  connectionId: 'c',
  config: {
    projectId: PROJECT,
    dataset: DATASET,
    keys: 'items:id, orders:order_id',
    ...extra,
  },
  credentials: {},
  readOnly,
});

const itemsTable = (rows: FakeTable['rows'] = []): FakeTable => ({
  name: 'items',
  columns: [
    { name: 'id', type: 'INT64', sqlite: 'INTEGER' },
    { name: 'title', type: 'STRING' },
    { name: 'score', type: 'INT64', sqlite: 'INTEGER' },
    { name: 'status', type: 'STRING' },
  ],
  rows,
});

async function open(tables: FakeTable[], extra: Record<string, unknown> = {}) {
  const fake = createFakeBigQuery(PROJECT, DATASET, tables);
  const adapter = new BigQueryAdapter({ clientFactory: async () => fake });
  await adapter.connect(input(extra));
  fake.calls.length = 0;
  return { adapter, fake };
}

// ---- Conformance kit --------------------------------------------------------
// BigQuery is read-only, so only the scenarios that do not write apply: the
// shape of introspection and the refusal of every write. The scenarios that
// create records first (round trip, paging, filters, injection, cursors) cannot
// run; the same behaviours are covered below with seeded rows instead.
const readOnlyScenarios = (name: string, run: () => Promise<void>) => {
  if (/introspect describes|read-only connections reject/.test(name)) {
    sqliteTest(name, run);
  }
};
defineConformanceSuite(readOnlyScenarios, {
  label: 'bigquery (fake)',
  async prepare() {
    const fake = createFakeBigQuery(PROJECT, DATASET, [itemsTable()]);
    const adapter = new BigQueryAdapter({ clientFactory: async () => fake });
    await adapter.connect(input());
    return { adapter };
  },
});

// ---- Reading ---------------------------------------------------------------

const seeded = itemsTable([
  { id: 1, title: 'Alpha', score: 5, status: 'open' },
  { id: 2, title: 'Beta', score: 20, status: 'open' },
  { id: 3, title: 'Gamma', score: 35, status: 'closed' },
  { id: 4, title: '100% sure', score: 2, status: null as never },
  { id: 5, title: `'; DROP TABLE items; --`, score: 1, status: 'x' },
]);
const q = (body: object = {}) => parseQuery({ collection: 'items', ...body });

async function titles(adapter: BigQueryAdapter, body: object) {
  const collection = (await adapter.introspect())[0]!;
  const out: unknown[] = [];
  let position: unknown;
  for (let page = 0; page < 20; page++) {
    const result = await adapter.find(collection, q({ page: { limit: 2 }, ...body }), position);
    out.push(...result.records.map((r) => r['title']));
    position = result.nextPosition;
    if (!position) {
      return out;
    }
  }
  throw new Error('did not finish');
}

sqliteTest('lists, filters, sorts and pages through every page', async () => {
  const { adapter } = await open([seeded]);
  assert.equal((await titles(adapter, {})).length, 5);
  assert.deepEqual(
    await titles(adapter, { filter: { field: 'status', op: 'eq', value: 'open' }, sort: [{ field: 'score', dir: 'desc' }] }),
    ['Beta', 'Alpha'],
  );
  assert.deepEqual(
    await titles(adapter, { filter: { field: 'score', op: 'gte', value: 20 }, sort: [{ field: 'score' }] }),
    ['Beta', 'Gamma'],
  );
  assert.deepEqual(
    await titles(adapter, { filter: { field: 'title', op: 'startsWith', value: 'be' } }),
    ['Beta'],
  );
  assert.deepEqual(
    await titles(adapter, { filter: { field: 'status', op: 'in', value: ['closed', null] } }),
    ['Gamma', '100% sure'],
  );
  // "ne" is true for null; NOT of unknown counts as a match, like the SQL adapters.
  assert.deepEqual(
    await titles(adapter, { filter: { field: 'status', op: 'ne', value: 'open' } }),
    ['Gamma', '100% sure', `'; DROP TABLE items; --`],
  );
  assert.deepEqual(
    await titles(adapter, { filter: { not: { field: 'status', op: 'eq', value: 'open' } } }),
    ['Gamma', '100% sure', `'; DROP TABLE items; --`],
  );
  assert.deepEqual(
    await titles(adapter, { filter: { field: 'status', op: 'exists', value: false } }),
    ['100% sure'],
  );
});

sqliteTest('LIKE wildcards in user text match literally', async () => {
  const { adapter } = await open([seeded]);
  assert.deepEqual(
    await titles(adapter, { filter: { field: 'title', op: 'contains', value: '%' } }),
    ['100% sure'],
  );
  assert.equal(escapeLike('a_b%c\\d'), 'a\\_b\\%c\\\\d');
});

sqliteTest('hostile text is a bound parameter, never part of the SQL', async () => {
  const { adapter, fake } = await open([seeded]);
  const nasty = `'; DROP TABLE items; --`;
  assert.deepEqual(
    await titles(adapter, { filter: { field: 'title', op: 'eq', value: nasty } }),
    [nasty],
  );
  assert.equal((await titles(adapter, {})).length, 5, 'the table is intact');
  for (const call of fake.calls) {
    assert.ok(!call.request.sql.includes('DROP'), call.request.sql);
    assert.ok(/^SELECT /.test(call.request.sql));
  }
});

sqliteTest('get reads one record by key, and a bad id is simply absent', async () => {
  const { adapter } = await open([seeded]);
  const items = (await adapter.introspect())[0]!;
  assert.equal((await adapter.get(items, '2'))!['title'], 'Beta');
  assert.equal(await adapter.get(items, '99'), null);
  assert.equal(await adapter.get(items, "1 OR 1=1"), null);
});

sqliteTest('projection keeps only the asked-for fields', async () => {
  const { adapter } = await open([seeded]);
  const items = (await adapter.introspect())[0]!;
  const result = await adapter.find(items, q({ projection: ['title'], page: { limit: 1 } }), undefined);
  assert.deepEqual(Object.keys(result.records[0]!), ['title']);
});

// ---- Cost guards -----------------------------------------------------------

sqliteTest('a query priced above the limit is refused before it runs', async () => {
  const { adapter, fake } = await open([seeded], { maxBytesBilled: 5_000_000 });
  fake.bytesPerQuery = 6_000_000;
  const items = (await adapter.introspect().catch(() => []))[0];
  assert.equal(items, undefined, 'even introspection is priced');
  assert.ok(fake.calls.every((call) => call.kind === 'dryRun'), 'nothing ran');
});

sqliteTest('every real run carries the byte limit and follows a dry run', async () => {
  const { adapter, fake } = await open([seeded], { maxBytesBilled: 5_000_000 });
  const items = (await adapter.introspect())[0]!;
  fake.calls.length = 0;
  await adapter.find(items, q(), undefined);
  assert.deepEqual(fake.calls.map((c) => c.kind), ['dryRun', 'query']);
  assert.equal(fake.calls[1]!.maximumBytesBilled, 5_000_000);
});

sqliteTest('the refusal says what to do and carries no query text', async () => {
  const { adapter, fake } = await open([seeded], { maxBytesBilled: 5_000_000 });
  const items = (await adapter.introspect())[0]!;
  fake.bytesPerQuery = 9_000_000;
  await assert.rejects(adapter.find(items, q(), undefined), (error) => {
    assert.ok(isSethuError(error));
    assert.equal(error.code, 'CAPABILITY_UNSUPPORTED');
    assert.match(error.message, /more data than this connection allows/);
    assert.ok(!error.message.includes('items'));
    return true;
  });
});

// ---- Read-only -------------------------------------------------------------

sqliteTest('writes are refused even when the connection is not marked read-only', async () => {
  const fake = createFakeBigQuery(PROJECT, DATASET, [seeded]);
  const adapter = new BigQueryAdapter({ clientFactory: async () => fake });
  await adapter.connect(input({}, false));
  assert.equal(adapter.capabilities().writes, false);
  for (const action of [() => adapter.create(), () => adapter.update(), () => adapter.delete()]) {
    await assert.rejects(action(), (error) => isSethuError(error) && error.code === 'READ_ONLY');
  }
  assert.ok(!fake.calls.some((call) => !/^SELECT /.test(call.request.sql)));
});

// ---- Introspection ---------------------------------------------------------

sqliteTest('only tables with a declared, usable key are offered, with mapped types', async () => {
  const tables: FakeTable[] = [
    {
      name: 'orders',
      columns: [
        { name: 'order_id', type: 'STRING' },
        { name: 'placed', type: 'TIMESTAMP' },
        { name: 'day', type: 'DATE' },
        { name: 'total', type: 'NUMERIC' },
        { name: 'tags', type: 'ARRAY<STRING>' },
        { name: 'payload', type: 'JSON' },
        { name: 'bad-name', type: 'STRING' },
      ],
    },
    { name: 'no_key', columns: [{ name: 'a', type: 'STRING' }] },
    { name: 'json_key', columns: [{ name: 'id', type: 'JSON' }] },
    { name: 'bad-table', columns: [{ name: 'id', type: 'STRING' }] }, // keys can only name safe identifiers, so it is never offered
  ];
  const { adapter } = await open(tables, { keys: 'orders:order_id, json_key:id' });
  const found = await adapter.introspect();
  assert.deepEqual(found.map((c) => c.name), ['orders']);
  const types = Object.fromEntries(found[0]!.fields.map((f) => [f.name, f.type]));
  assert.deepEqual(types, {
    order_id: 'string',
    placed: 'datetime',
    day: 'date',
    total: 'decimal',
    tags: 'array',
    payload: 'json',
  });
  assert.equal(found[0]!.fields.find((f) => f.primaryKey)!.name, 'order_id');
  assert.equal(mapType('STRUCT<a INT64>').type, 'json');
  assert.equal(mapType('NUMERIC(10, 2)').lossy, true);
});

// ---- SQL shape -------------------------------------------------------------

sqliteTest('SQL text holds no values, only named parameters', async () => {
  const { adapter } = await open([seeded]);
  const items = (await adapter.introspect())[0]!;
  const compiled = buildSelect(
    { projectId: PROJECT, dataset: DATASET, collection: items },
    q({ filter: { and: [{ field: 'title', op: 'contains', value: 'x' }, { field: 'score', op: 'in', value: [1, 2] }] } }),
    0,
  );
  assert.ok(!compiled.sql.includes("'x'"));
  assert.match(compiled.sql, /LIKE LOWER\(@p1\)/);
  assert.match(compiled.sql, /LIMIT @p4 OFFSET @p5$/);
  assert.equal(compiled.params['p1'], '%x%');
  assert.deepEqual(compiled.types['p2'], 'INT64');
});

// ---- Errors ----------------------------------------------------------------

test('Google errors become platform errors without their message', async () => {
  const google = (code: number, reason: string) =>
    Object.assign(new Error('secret table projects/acme/datasets/x'), {
      code,
      errors: [{ reason }],
    });
  const cases: Array<[unknown, string]> = [
    [google(400, 'bytesBilledLimitExceeded'), 'CAPABILITY_UNSUPPORTED'],
    [google(403, 'quotaExceeded'), 'RATE_LIMITED'],
    [google(403, 'accessDenied'), 'FORBIDDEN'],
    [google(401, 'authError'), 'AUTH_FAILED'],
    [google(404, 'notFound'), 'NOT_FOUND'],
    [google(400, 'invalidQuery'), 'VALIDATION_FAILED'],
    [google(503, 'backendError'), 'CONNECTION_FAILED'],
    [Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), 'CONNECTION_FAILED'],
    [new Error('boom'), 'INTERNAL'],
  ];
  const log = console.error;
  console.error = () => undefined;
  try {
    for (const [error, code] of cases) {
      const mapped = mapBigQueryError(error);
      assert.equal(mapped.code, code);
      assert.ok(!mapped.message.includes('secret'), mapped.message);
      assert.ok(!mapped.message.includes('acme'), mapped.message);
    }
  } finally {
    console.error = log;
  }
});

sqliteTest('a driver failure during a read never shows its message', async () => {
  const { adapter, fake } = await open([seeded]);
  const items = (await adapter.introspect())[0]!;
  fake.failNextQueryWith = Object.assign(new Error('table acme.shop.items denied'), { code: 403, errors: [{ reason: 'accessDenied' }] });
  const log = console.error;
  console.error = () => undefined;
  try {
    await assert.rejects(adapter.find(items, q(), undefined), (error) => {
      assert.ok(isSethuError(error));
      assert.ok(!error.message.includes('acme'));
      return true;
    });
  } finally {
    console.error = log;
  }
});

// ---- Settings --------------------------------------------------------------

test('settings are checked and errors never include the credential', () => {
  const secret = 'PRIVATE-KEY-VALUE';
  const bad = (config: object, credentials: object = {}) =>
    parseSettings({ connectionId: 'c', config: config as never, credentials: credentials as never, readOnly: true });
  assert.throws(() => bad({ projectId: 'x', dataset: 'd' }), /projectId/);
  assert.throws(() => bad({ projectId: PROJECT, dataset: 'a-b' }), /dataset/);
  assert.throws(() => bad({ projectId: PROJECT, dataset: 'd', maxBytesBilled: 5 }), /maxBytesBilled/);
  assert.throws(() => bad({ projectId: PROJECT, dataset: 'd', keys: 'orders' }), /keys/);
  assert.throws(() => bad({ projectId: PROJECT, dataset: 'd', keys: 'o; DROP:id' }), /keys/);
  assert.throws(
    () => bad({ projectId: PROJECT, dataset: 'd' }, { serviceAccount: `{"client_email":1,"private_key":"${secret}"}` }),
    (error: Error) => /credentials.serviceAccount/.test(error.message) && !error.message.includes(secret),
  );
  const ok = bad({ projectId: PROJECT, dataset: 'd', keys: { orders: 'id' } });
  assert.equal(ok.maxBytesBilled, 1_000_000_000);
  assert.equal(ok.keys.get('orders'), 'id');
});

sqliteTest('the conformance collection exists in the fake for the kit', () => {
  assert.equal(conformanceCollection.name, 'items');
});
