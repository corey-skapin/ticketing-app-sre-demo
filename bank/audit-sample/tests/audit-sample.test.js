'use strict';

// Regression tests for the audit-sample incident: every tenth hold is summarized
// into the audit trail, and the summary must not fail the checkout.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../../handler');

async function checkoutResponses(count, t) {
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

test('the first 19 checkouts succeed', async (t) => {
  const { statuses } = await checkoutResponses(19, t);
  assert.deepEqual(statuses, Array(19).fill(200));
});

test('the 20th checkout succeeds even though it is audited', async (t) => {
  const { statuses } = await checkoutResponses(20, t);
  assert.equal(statuses[19], 200);
});

test('no checkout in the first 60 fails and none is tracked as an exception', async (t) => {
  const { statuses, exceptions } = await checkoutResponses(60, t);
  assert.deepEqual(statuses.filter((status) => status !== 200), []);
  assert.deepEqual(exceptions.map((data) => data.exception.message), []);
});
