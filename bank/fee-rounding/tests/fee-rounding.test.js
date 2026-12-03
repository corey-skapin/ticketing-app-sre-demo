'use strict';

// Regression tests for the fee-rounding incident: the booking fee shown on each
// ticket and the fee charged on the order must agree for every basket.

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

test('the first nine checkouts succeed', async (t) => {
  const { statuses } = await checkouts(9, t);
  assert.deepEqual(statuses, Array(9).fill(200));
});

test('the tenth checkout, three tickets at 65.00, reconciles its booking fee', async (t) => {
  const { statuses, exceptions } = await checkouts(10, t);
  assert.equal(statuses[9], 200);
  assert.deepEqual(exceptions.map((data) => data.exception.message), []);
});

test('a full cycle of 16 baskets reconciles every booking fee', async (t) => {
  const { statuses } = await checkouts(16, t);
  assert.deepEqual(statuses.filter((status) => status !== 200), []);
});
