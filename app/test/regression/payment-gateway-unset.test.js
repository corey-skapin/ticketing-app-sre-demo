'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { createHandler } = require('../../handler');

async function checkout(handler) {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status) { this.status = status; },
    end(body) { this.body = JSON.parse(body); },
  };
  await handler({ method: 'POST', url: '/checkout', resume() {} }, response);
  return response;
}

test('checkout with PAYMENT_GATEWAY_URL and PAYMENT_GATEWAY_REQUIRED unset returns 200 and an order reference', async (t) => {
  t.mock.method(crypto, 'randomUUID', () => 'a1b2c3d4-0000-4000-8000-000000000000');
  t.mock.method(performance, 'now', () => 0);
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const noNetwork = t.mock.method(globalThis, 'fetch', async () => assert.fail('checkout must stay offline'));
  const reserveTickets = t.mock.fn(async () => ({ reserved: true }));
  const handler = createHandler({
    release: { version: '9.8.7', sha: 'abc1234' },
    env: {},
    fetchImpl: noNetwork,
    reserveTickets,
  });

  const response = await checkout(handler);

  assert.equal(response.status, 200);
  assert.equal(response.body.success, true);
  assert.equal(response.body.orderId, 'A1B2C3D4');
  assert.equal(reserveTickets.mock.callCount(), 1);
  assert.deepEqual(reserveTickets.mock.calls[0].arguments, [{ orderId: 'A1B2C3D4' }]);
  assert.equal(noNetwork.mock.callCount(), 0);
});
