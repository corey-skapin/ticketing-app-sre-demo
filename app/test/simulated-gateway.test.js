'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { authorizePayment } = require('../payments');
const { createHandler } = require('../handler');

const noNetwork = async () => assert.fail('the simulated gateway must not call the network');

test('the simulated gateway authorises without a URL and without the network', async () => {
  const result = await authorizePayment({
    env: { PAYMENT_GATEWAY_SIMULATE: 'true' }, orderId: 'A1B2C3D4', amountCents: 16800, fetchImpl: noNetwork,
  });
  assert.deepEqual(result, { authorized: true, simulated: true });
});

test('without the setting, or with any other value, a missing URL still fails', async () => {
  for (const env of [{}, { PAYMENT_GATEWAY_SIMULATE: 'false' }, { PAYMENT_GATEWAY_SIMULATE: '1' }]) {
    await assert.rejects(
      authorizePayment({ env, orderId: 'A1B2C3D4', amountCents: 16800, fetchImpl: noNetwork }),
      /PAYMENT_GATEWAY_URL is not configured/);
  }
});

test('a configured URL always wins over the simulated gateway', async () => {
  const calls = [];
  await authorizePayment({
    env: { PAYMENT_GATEWAY_URL: 'https://payments.example.test', PAYMENT_GATEWAY_SIMULATE: 'true' },
    orderId: 'A1B2C3D4', amountCents: 16800,
    fetchImpl: async (url) => { calls.push(String(url)); return { ok: true, json: async () => ({}) }; },
  });
  assert.deepEqual(calls, ['https://payments.example.test/v1/authorize']);
});

test('checkout succeeds with the simulated gateway and fails without it', async (t) => {
  t.mock.method(console, 'error', () => {});
  const statuses = [];
  for (const env of [{ PAYMENT_GATEWAY_SIMULATE: 'true' }, {}]) {
    const handler = createHandler({ release: { version: '9.8.7', sha: 'abc1234' }, env });
    const response = { setHeader() {}, writeHead(status) { this.status = status; }, end() {} };
    await handler({ method: 'POST', url: '/checkout', resume() {} }, response);
    statuses.push(response.status);
  }
  assert.deepEqual(statuses, [200, 500]);
});
