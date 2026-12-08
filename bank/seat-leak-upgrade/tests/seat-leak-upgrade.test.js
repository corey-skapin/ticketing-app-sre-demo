'use strict';

// Regression tests for the seat-leak-upgrade incident: a hold that is upgraded to a
// higher tier must still give its seats back to the tier they were taken from.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../../handler');
const { createReservations } = require('../../reservations');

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

test('the first eighty-nine checkouts succeed', async (t) => {
  const { statuses } = await checkouts(89, t);
  assert.deepEqual(statuses, Array(89).fill(200));
});

test('an upgraded hold is reported in the tier it was upgraded to', async () => {
  const reserve = createReservations();
  const tiers = [];
  for (let i = 1; i <= 15; i += 1) tiers.push((await reserve({ orderId: `ORDER${i}` })).tier);
  assert.equal(tiers[9], 'vip');
  assert.equal(tiers[14], 'premium');
  assert.equal(tiers[0], 'premium');
});

test('the ninetieth checkout succeeds', async (t) => {
  const { statuses, exceptions } = await checkouts(90, t);
  assert.equal(statuses[89], 200);
  assert.deepEqual(exceptions.map((data) => data.exception.message), []);
});

test('three hundred checkouts all succeed', async (t) => {
  const { statuses } = await checkouts(300, t);
  assert.deepEqual(statuses.filter((status) => status !== 200), []);
});
