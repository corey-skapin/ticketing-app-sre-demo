'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { createHandler } = require('../../handler');

test('checkout succeeds without a configured payment gateway', async (t) => {
  t.mock.method(crypto, 'randomUUID', () => 'a1b2c3d4-test');
  t.mock.method(performance, 'now', () => 0);
  t.mock.method(console, 'error', () => {});
  const reservations = [];
  let gatewayCalls = 0;
  const handler = createHandler({
    env: {},
    fetchImpl: async () => { gatewayCalls += 1; throw new Error('unexpected gateway call'); },
    reserveTickets: async (reservation) => { reservations.push(reservation); },
  });
  const response = {
    setHeader() {},
    writeHead(status) { this.status = status; },
    end(body) { this.body = String(body); },
  };

  await handler({ method: 'POST', url: '/checkout', resume() {} }, response);

  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).orderId, 'A1B2C3D4');
  assert.deepEqual(reservations, [{ orderId: 'A1B2C3D4' }]);
  assert.equal(gatewayCalls, 0);
});
