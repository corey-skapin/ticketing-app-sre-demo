'use strict';

// Guards the promise that every optional piece (order store, log-line hook, bug bank)
// is off by default: a default build ships the same files and fails checkout the same
// way v1.3.0 did.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { createHandler } = require('../handler');

const appRoot = join(__dirname, '..');
const DEFAULT_ZIP_FILES = [
  'package.json', 'public/app.js', 'public/index.html', 'public/styles.css',
  'server.js', 'server.js.map',
];
const release = { version: '9.8.7', sha: 'abc1234' };

async function checkout(handler) {
  const response = { headers: {}, setHeader() {}, writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  await handler({ method: 'POST', url: '/checkout', resume() {} }, response);
  return response;
}

function recordEverything(t) {
  const calls = [];
  for (const method of ['log', 'info', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => calls.push([method, ...args]));
  }
  const tracked = [];
  const telemetry = new Proxy({}, { get: (_, method) => (data) => tracked.push([method, data]) });
  return { calls, tracked, telemetry };
}

const expectedFailure = {
  success: false, simulated: true, message: 'Simulated checkout failed. Please try again shortly.',
};
const expectedRequestProperties = {
  simulated: 'true', outcome: 'failed', 'http.method': 'POST', releaseSha: 'abc1234', appVersion: '9.8.7',
};

test('by default, an unconfigured payment gateway fails checkout exactly as v1.3.0 did', async (t) => {
  const { calls, tracked, telemetry } = recordEverything(t);
  const handler = createHandler({ release, telemetry, env: {} });
  const response = await checkout(handler);
  assert.equal(response.status, 500);
  assert.deepEqual(JSON.parse(response.body), expectedFailure);

  assert.deepEqual(tracked.map(([method]) => method), ['trackException', 'trackRequest']);
  const [[, exception], [, request]] = tracked;
  assert.equal(exception.exception.message, 'PAYMENT_GATEWAY_URL is not configured');
  assert.deepEqual(exception.properties, {
    releaseSha: 'abc1234', appVersion: '9.8.7', operation: 'POST /checkout',
  });
  assert.equal(request.name, 'POST /checkout');
  assert.equal(request.resultCode, '500');
  assert.equal(request.success, false);
  assert.deepEqual(request.properties, expectedRequestProperties);

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'error');
  assert.deepEqual(JSON.parse(calls[0][1]), {
    event: 'checkout-failed', release: 'abc1234', message: 'PAYMENT_GATEWAY_URL is not configured',
  });
});

test('by default, a failing gateway fails checkout with the same telemetry and one log line', async (t) => {
  const { calls, tracked, telemetry } = recordEverything(t);
  const handler = createHandler({
    release, telemetry, env: { PAYMENT_GATEWAY_URL: 'https://payments.example.test' },
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  });
  const response = await checkout(handler);
  assert.equal(response.status, 500);
  assert.deepEqual(JSON.parse(response.body), expectedFailure);
  assert.deepEqual(tracked.map(([method]) => method), ['trackException', 'trackRequest']);
  assert.equal(tracked[0][1].exception.message, 'Payment gateway returned 503');
  assert.deepEqual(tracked[0][1].properties,
    { releaseSha: 'abc1234', appVersion: '9.8.7', operation: 'POST /checkout' });
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0][1]), {
    event: 'checkout-failed', release: 'abc1234', message: 'Payment gateway returned 503',
  });
});

test('by default, a successful checkout adds no dependency telemetry and no log line', async (t) => {
  const { calls, tracked, telemetry } = recordEverything(t);
  const handler = createHandler({
    release, telemetry, env: { PAYMENT_GATEWAY_URL: 'https://payments.example.test' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  });
  assert.equal((await checkout(handler)).status, 200);
  assert.deepEqual(tracked.map(([method]) => method), ['trackRequest']);
  assert.deepEqual(calls, []);
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('the default package has the same files, and the packaged server fails checkout the same way', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ticketing-default-zip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { unzipSync } = require('fflate');

  execFileSync(process.execPath, [join(appRoot, 'scripts', 'package.mjs')], {
    cwd: appRoot, env: { ...process.env, RELEASE_SHA: 'abc1234def' }, stdio: 'pipe',
  });
  const { version } = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8'));
  const files = unzipSync(readFileSync(join(appRoot, 'dist', `ticketing-app-v${version}.zip`)));
  assert.deepEqual(Object.keys(files).sort(), DEFAULT_ZIP_FILES);

  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  const gateway = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{}');
  });
  const gatewayPort = await listen(gateway);
  t.after(() => gateway.close());
  const probe = createServer();
  const appPort = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));

  async function run(env) {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, PORT: String(appPort), ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    try {
      for (let attempt = 0; attempt < 100 && !stdout.includes('listening'); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const health = await fetch(`http://127.0.0.1:${appPort}/healthz`);
      const result = await fetch(`http://127.0.0.1:${appPort}/checkout`, { method: 'POST' });
      return { health: await health.json(), status: result.status, body: await result.json(), stdout, stderr };
    } finally {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }

  const failed = await run({});
  assert.deepEqual(failed.health, { status: 'healthy', version, release: 'abc1234' });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, expectedFailure);
  assert.deepEqual(failed.stderr.trim().split('\n').map((line) => JSON.parse(line)), [{
    event: 'checkout-failed', release: 'abc1234', message: 'PAYMENT_GATEWAY_URL is not configured',
  }]);
  assert.equal(failed.stdout.trim().split('\n').length, 1);

  const ok = await run({ PAYMENT_GATEWAY_URL: `http://127.0.0.1:${gatewayPort}` });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.success, true);
  assert.equal(ok.stderr, '');
});
