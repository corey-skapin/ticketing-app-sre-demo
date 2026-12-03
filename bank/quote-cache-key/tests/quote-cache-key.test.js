'use strict';

// Regression tests for the quote-cache-key incident: a cached quote must only be
// reused for the same tier and the same number of seats.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../../handler');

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

test('the first six checkouts, all for two seats, succeed', async (t) => {
  const { statuses } = await checkouts(6, t);
  assert.deepEqual(statuses, Array(6).fill(200));
});

test('the seventh checkout, a four-seat basket, succeeds', async (t) => {
  const { statuses, exceptions } = await checkouts(7, t);
  assert.equal(statuses[6], 200);
  assert.deepEqual(exceptions.map((data) => data.exception.message), []);
});

test('twenty checkouts all succeed, whatever their seat count', async (t) => {
  const { statuses } = await checkouts(20, t);
  assert.deepEqual(statuses.filter((status) => status !== 200), []);
});
