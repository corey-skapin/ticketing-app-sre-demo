'use strict';

// A template for incident regression tests, and a guard that this folder runs under
// `npm test`. Copy its shape for a new incident; see README.md in this folder.

const { test } = require('node:test');
const assert = require('node:assert/strict');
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

test('a checkout with a working reservation succeeds and returns an order reference', async () => {
  const handler = createHandler({
    release: { version: '9.8.7', sha: 'abc1234' },
    env: { PAYMENT_GATEWAY_URL: 'https://payments.example.test' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ authorized: true }) }),
    reserveTickets: async () => ({ reserved: true }),
  });
  const response = await checkout(handler);
  assert.equal(response.status, 200);
  assert.match(response.body.orderId, /^[0-9A-F]{8}$/);
});
