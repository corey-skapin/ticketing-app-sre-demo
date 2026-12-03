'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createLogLine } = require('../logline');
const { createHandler } = require('../handler');

const release = { version: '9.8.7', sha: 'abc1234' };

function recorder() {
  const lines = [];
  const logger = {};
  for (const level of ['info', 'warn', 'error']) logger[level] = (line) => lines.push([level, line]);
  return { lines, logger };
}

test('the hook writes nothing unless LOG_LINE_TEXT is set', () => {
  const { lines, logger } = recorder();
  const logLine = createLogLine({ env: {}, release, logger });
  for (const point of ['startup', 'checkout-started', 'checkout-failed', 'checkout-succeeded']) logLine(point);
  assert.deepEqual(lines, []);
});

test('the hook writes one marked JSON line at the chosen point only', () => {
  const { lines, logger } = recorder();
  const logLine = createLogLine({
    env: { LOG_LINE_TEXT: 'example test line', LOG_LINE_POINT: 'checkout-failed', LOG_LINE_LEVEL: 'warn' },
    release, logger,
  });
  logLine('startup');
  logLine('checkout-started');
  logLine('checkout-failed');
  logLine('checkout-succeeded');
  assert.equal(lines.length, 1);
  assert.equal(lines[0][0], 'warn');
  assert.deepEqual(JSON.parse(lines[0][1]), {
    event: 'configured-log-line', release: 'abc1234', point: 'checkout-failed',
    testData: true, message: 'example test line',
  });
  assert.equal(lines[0][1].includes('\n'), false);
});

test('the point defaults to checkout-failed, the level to info, and long text is cut', () => {
  const { lines, logger } = recorder();
  const logLine = createLogLine({ env: { LOG_LINE_TEXT: `a\nb${'x'.repeat(2000)}` }, release, logger });
  logLine('checkout-failed');
  assert.equal(lines[0][0], 'info');
  assert.equal(lines[0][1].includes('\n'), false);
  assert.equal(JSON.parse(lines[0][1]).message.length, 1000);
});

test('a bad point or level warns once and then does nothing', () => {
  const { lines, logger } = recorder();
  const logLine = createLogLine({ env: { LOG_LINE_TEXT: 'x', LOG_LINE_POINT: 'nowhere' }, release, logger });
  logLine('checkout-failed');
  assert.equal(lines.length, 1);
  assert.equal(lines[0][0], 'warn');
  assert.equal(JSON.parse(lines[0][1]).event, 'log-line-misconfigured');
});

function invokeCheckout(handler) {
  const response = { headers: {}, setHeader() {}, writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  return handler({ method: 'POST', url: '/checkout', resume() {} }, response).then(() => response);
}

const gateway = {
  env: { PAYMENT_GATEWAY_URL: 'https://payments.example.test' },
  fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
};

test('the handler logs the configured line at startup, once', (t) => {
  const info = t.mock.method(console, 'info', () => {});
  createHandler({ release, env: { ...gateway.env, LOG_LINE_TEXT: 'at startup', LOG_LINE_POINT: 'startup' } });
  assert.equal(info.mock.callCount(), 1);
  assert.equal(JSON.parse(info.mock.calls[0].arguments[0]).point, 'startup');
});

test('the handler logs the configured line right after the failure line, and the response is unchanged', async (t) => {
  const lines = [];
  t.mock.method(console, 'error', (line) => lines.push(JSON.parse(line)));
  const handler = createHandler({
    release, ...gateway,
    env: { ...gateway.env, LOG_LINE_TEXT: 'example test line', LOG_LINE_LEVEL: 'error' },
    reserveTickets: async () => { throw new Error('reservation failed'); },
  });
  const response = await invokeCheckout(handler);
  assert.equal(response.status, 500);
  assert.equal(response.body.includes('example test line'), false);
  assert.deepEqual(lines.map((line) => line.event), ['checkout-failed', 'configured-log-line']);
});

test('the hook never reads the request and never reaches telemetry', async (t) => {
  const info = t.mock.method(console, 'info', () => {});
  const tracked = [];
  const telemetry = new Proxy({}, { get: (_, method) => (data) => tracked.push([method, data]) });
  const handler = createHandler({
    release, ...gateway, telemetry,
    env: { ...gateway.env, LOG_LINE_TEXT: 'only this', LOG_LINE_POINT: 'checkout-succeeded' },
  });
  await invokeCheckout(handler);
  assert.equal(info.mock.callCount(), 1);
  assert.equal(JSON.stringify(tracked).includes('only this'), false);
});
