'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { authorizePayment } = require('../payments');
const { createHandler } = require('../handler');

const noNetwork = async () => assert.fail('the simulated gateway must not call the network');
const order = { orderId: 'A1B2C3D4', amountCents: 16800, fetchImpl: noNetwork };

test('without a gateway URL the authorisation is simulated, with no network', async () => {
  assert.deepEqual(await authorizePayment({ env: {}, ...order }), { authorized: true, simulated: true });
});

test('PAYMENT_GATEWAY_REQUIRED=true brings back the v1.3.0 failure, and only that exact value does', async () => {
  await assert.rejects(authorizePayment({ env: { PAYMENT_GATEWAY_REQUIRED: 'true' }, ...order }),
    /PAYMENT_GATEWAY_URL is not configured/);
  for (const value of ['false', '1', '']) {
    assert.equal((await authorizePayment({ env: { PAYMENT_GATEWAY_REQUIRED: value }, ...order })).simulated, true);
  }
});

test('a configured URL always wins over the simulated gateway', async () => {
  const calls = [];
  await authorizePayment({
    env: { PAYMENT_GATEWAY_URL: 'https://payments.example.test', PAYMENT_GATEWAY_REQUIRED: 'false' },
    orderId: 'A1B2C3D4', amountCents: 16800,
    fetchImpl: async (url) => { calls.push(String(url)); return { ok: true, json: async () => ({}) }; },
  });
  assert.deepEqual(calls, ['https://payments.example.test/v1/authorize']);
});

test('the default checkout is healthy, and fails only when the gateway is required', async (t) => {
  t.mock.method(console, 'error', () => {});
  const statuses = [];
  for (const env of [{}, { PAYMENT_GATEWAY_REQUIRED: 'true' }]) {
    const handler = createHandler({ release: { version: '9.8.7', sha: 'abc1234' }, env });
    const response = { setHeader() {}, writeHead(status) { this.status = status; }, end() {} };
    await handler({ method: 'POST', url: '/checkout', resume() {} }, response);
    statuses.push(response.status);
  }
  assert.deepEqual(statuses, [200, 500]);
});
