/**
 * Runs only when SETHUCMS_TEST_BIGQUERY_PROJECT and SETHUCMS_TEST_BIGQUERY_DATASET are set (and
 * Google credentials are available). It reads the dataset and checks a table with a key can be paged.
 * It has never been run: it needs a real BigQuery project.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BigQueryAdapter } from '../src/index.js';

const project = process.env['SETHUCMS_TEST_BIGQUERY_PROJECT'];
const dataset = process.env['SETHUCMS_TEST_BIGQUERY_DATASET'];
const keys = process.env['SETHUCMS_TEST_BIGQUERY_KEYS']; // for example "orders:order_id"
const key = process.env['SETHUCMS_TEST_BIGQUERY_KEY_JSON'];

test('live: introspects and pages a real dataset', { skip: !project || !dataset || !keys }, async () => {
  const adapter = new BigQueryAdapter();
  await adapter.connect({
    connectionId: 'live',
    config: { projectId: project, dataset, keys, maxBytesBilled: 100_000_000 },
    credentials: key ? { serviceAccount: key } : {},
    readOnly: true,
  });
  try {
    const collections = await adapter.introspect();
    assert.ok(collections.length > 0, 'a table with a declared key');
    const first = collections[0]!;
    const page = await adapter.find(
      first,
      { collection: first.name, page: { limit: 2 } } as never,
      undefined,
    );
    assert.ok(page.records.length <= 2);
  } finally {
    await adapter.close();
  }
});
