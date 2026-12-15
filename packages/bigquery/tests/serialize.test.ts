import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toPlain } from '../src/index.js';

// Stand-ins with the same class names as the Google client's wrappers.
const named = (name: string, value: unknown) => {
  const C = { [name]: class { constructor(public value: unknown) {} } }[name]!;
  return new C(value);
};

test('wrappers become exact text, never floats', () => {
  assert.equal(toPlain(named('BigQueryInt', '9007199254740993')), '9007199254740993');
  assert.equal(toPlain(named('BigQueryTimestamp', '2026-12-15T10:00:00.123456Z')), '2026-12-15T10:00:00.123456Z');
  assert.equal(toPlain(named('BigQueryDate', '2026-12-15')), '2026-12-15');
  assert.equal(toPlain(named('Geography', 'POINT(1 2)')), 'POINT(1 2)');
});

test('decimals, bytes, dates, nulls and nesting', () => {
  const big = { c: [1, 2, 3], e: 1, s: 1, toFixed: () => '123.45' };
  assert.equal(toPlain(big), '123.45');
  assert.equal(toPlain(Buffer.from('hi')), 'aGk=');
  assert.equal(toPlain(new Date('2026-01-02T03:04:05Z')), '2026-01-02T03:04:05.000Z');
  assert.equal(toPlain(undefined), null);
  assert.deepEqual(
    toPlain({ a: [named('BigQueryInt', '1'), null], b: { c: 2n } }),
    { a: ['1', null], b: { c: '2' } },
  );
  assert.equal(toPlain(Number.POSITIVE_INFINITY), 'Infinity');
  JSON.stringify(toPlain({ x: named('BigQueryTime', '10:00:00') }));
});
