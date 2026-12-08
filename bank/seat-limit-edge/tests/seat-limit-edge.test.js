'use strict';

// Regression tests for the seat-limit-edge incident: a group that is exactly at the
// per-order limit is valid, and only a larger group is rejected.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../../handler');
const { validateQuantity, MAX_SEATS_PER_ORDER } = require('../../reservations');

async function checkouts(count, t) {
  t.mock.method(console, 'error', () => {});
  const exceptions = [];
  const handler = createHandler({
    release: { version: '9.8.7', sha: 'abc1234' },
    telemetry: { trackRequest() {}, trackException: (data) => exceptions.push(data) },
  });
  const statuses = [];
  for (let i = 0; i < count; i += 1) {
    const response = { setHeader() {}, writeHead(status) { this.status = status; }, end() {} };
    await handler({ method: 'POST', url: '/checkout', resume() {} }, response);
    statuses.push(response.status);
  }
  return { statuses, exceptions };
}

test('the first six checkouts succeed', async (t) => {
  const { statuses } = await checkouts(6, t);
  assert.deepEqual(statuses, Array(6).fill(200));
});

test('the seventh checkout, a group of eight, succeeds', async (t) => {
  const { statuses, exceptions } = await checkouts(7, t);
  assert.equal(statuses[6], 200);
  assert.deepEqual(exceptions.map((data) => data.exception.message), []);
});

test('twenty-four checkouts all succeed', async (t) => {
  const { statuses } = await checkouts(24, t);
  assert.deepEqual(statuses.filter((status) => status !== 200), []);
});

test('a group over the limit is still rejected', () => {
  assert.throws(() => validateQuantity(MAX_SEATS_PER_ORDER + 1, 'ORDER1'), RangeError);
});
