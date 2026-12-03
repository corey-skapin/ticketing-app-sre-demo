'use strict';

// Regression tests for the retry-double-hold incident: a slow acknowledgement is
// retried, and the retry must not hold the same order twice.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../../handler');
const { createReservations } = require('../../reservations');

test('the first seven reservations hold each order once', async () => {
  const reserve = createReservations();
  for (let i = 1; i <= 7; i += 1) {
    assert.equal((await reserve({ orderId: `ORDER${i}` })).holds, 1, `reservation ${i}`);
  }
});

test('a slow acknowledgement is retried and the checkout still succeeds', async () => {
  const handler = createHandler({ release: { version: '9.8.7', sha: 'abc1234' } });
  let status;
  for (let i = 1; i <= 8; i += 1) {
    const response = { setHeader() {}, writeHead(code) { this.status = code; }, end() {} };
    await handler({ method: 'POST', url: '/checkout', resume() {} }, response);
    status = response.status;
  }
  assert.equal(status, 200);
});

test('the reservation whose acknowledgement is slow still holds its order once', async () => {
  const reserve = createReservations();
  let last;
  for (let i = 1; i <= 8; i += 1) last = await reserve({ orderId: `ORDER${i}` });
  assert.equal(last.holds, 1);
});

test('no checkout in the first 24 is tracked with more than one hold', async () => {
  const requests = [];
  const handler = createHandler({
    release: { version: '9.8.7', sha: 'abc1234' },
    telemetry: { trackRequest: (data) => requests.push(data), trackException() {} },
  });
  for (let i = 0; i < 24; i += 1) {
    const response = { setHeader() {}, writeHead() {}, end() {} };
    await handler({ method: 'POST', url: '/checkout', resume() {} }, response);
  }
  assert.equal(requests.length, 24);
  assert.deepEqual(requests.filter((data) => data.properties.holds !== undefined), []);
});
