'use strict';

// Regression tests for the month-end-expiry incident: a hold placed at the end of a
// month must expire in the month after, on its last day when that month is shorter.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../../handler');
const { holdExpiry } = require('../../reservations');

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

const expiry = (isoDate) => holdExpiry(new Date(`${isoDate}T00:00:00Z`)).toISOString().slice(0, 10);

test('the first fourteen checkouts succeed', async (t) => {
  const { statuses } = await checkouts(14, t);
  assert.deepEqual(statuses, Array(14).fill(200));
});

test('a booking in the middle of a month expires on the same day of the next', () => {
  assert.equal(expiry('2026-01-15'), '2026-02-15');
  assert.equal(expiry('2026-11-30'), '2026-12-30');
});

test('a booking at the end of a month expires on the last day of a shorter next month', () => {
  assert.equal(expiry('2026-01-31'), '2026-02-28');
  assert.equal(expiry('2026-03-31'), '2026-04-30');
  assert.equal(expiry('2026-12-31'), '2027-01-31');
});

test('the fifteenth checkout, booked on 29 January, succeeds', async (t) => {
  const { statuses, exceptions } = await checkouts(15, t);
  assert.equal(statuses[14], 200);
  assert.deepEqual(exceptions.map((data) => data.exception.message), []);
});

test('a full year of checkouts all succeed', async (t) => {
  const { statuses } = await checkouts(365, t);
  assert.deepEqual(statuses.filter((status) => status !== 200), []);
});
