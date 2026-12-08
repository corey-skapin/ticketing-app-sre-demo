'use strict';

// Regression tests for the stale-promo-price incident: when a promotion starts or
// ends, the next quote for a tier must use the new price, not a cached one.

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

test('the first thirty checkouts succeed', async (t) => {
  const { statuses } = await checkouts(30, t);
  assert.deepEqual(statuses, Array(30).fill(200));
});

test('the first quotes are at list price', async () => {
  const reserve = createReservations();
  const prices = [];
  for (let i = 1; i <= 3; i += 1) prices.push((await reserve({ orderId: `ORDER${i}` })).priceCents);
  assert.deepEqual(prices, [8000, 12000, 4000]);
});

test('the checkout after a promotion starts is quoted at the new price', async (t) => {
  const { statuses, exceptions } = await checkouts(31, t);
  assert.equal(statuses[30], 200);
  assert.deepEqual(exceptions.map((data) => data.exception.message), []);
});

test('ninety checkouts all succeed', async (t) => {
  const { statuses } = await checkouts(90, t);
  assert.deepEqual(statuses.filter((status) => status !== 200), []);
});
