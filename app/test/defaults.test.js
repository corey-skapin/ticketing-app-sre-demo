'use strict';

// Guards the promise that the optional pieces (order store, log-line hook, bug bank) are
// off by default: with them off, the app behaves as the shipped v1.3.0 did wherever v1.3.0
// and the current code are meant to agree, and the default package keeps its file list.
//
// The v1.3.0 behaviour is read from the v1.3.0 tag, not from the current source, so a
// correct fix to the v1.3.0 fault (an unset PAYMENT_GATEWAY_URL, fixed in v1.4.0) cannot
// turn this red. The fault path itself is pinned against the tagged handler.
//
// These checks need the v1.3.0 tag: in a shallow clone run `git fetch --tags --unshallow`,
// or they skip. CI sets REQUIRE_BANK_BASE=1, so a missing tag fails there.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { createHandler } = require('../handler');

const appRoot = join(__dirname, '..');
const repoRoot = join(appRoot, '..');
const DEFAULT_ZIP_FILES = [
  'package.json', 'public/app.js', 'public/index.html', 'public/styles.css',
  'server.js', 'server.js.map',
];
const release = { version: '9.8.7', sha: 'abc1234' };
const gatewayEnv = { PAYMENT_GATEWAY_URL: 'https://payments.example.test' };
const expectedFailure = {
  success: false, simulated: true, message: 'Simulated checkout failed. Please try again shortly.',
};

function tagMissing() {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', 'v1.3.0^{commit}'],
      { cwd: repoRoot, stdio: 'ignore' });
    return false;
  } catch {
    return !process.env.REQUIRE_BANK_BASE && 'the v1.3.0 tag is not in this clone (git fetch --tags)';
  }
}
const skip = tagMissing();

// The v1.3.0 sources, exactly as tagged, in a temporary folder. The handler needs no packages.
function extractV130(t) {
  const { unzipSync } = require('fflate');
  const dir = mkdtempSync(join(tmpdir(), 'ticketing-v130-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = execFileSync('git', ['-c', 'core.autocrlf=false', 'archive', '--format=zip', 'v1.3.0', 'app'],
    { cwd: repoRoot, maxBuffer: 1 << 26 });
  for (const [name, content] of Object.entries(unzipSync(new Uint8Array(archive)))) {
    if (name.endsWith('/')) continue;
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return require(join(dir, 'app', 'handler.js')).createHandler;
}

async function checkout(handler) {
  const response = { headers: {}, setHeader() {}, writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
  await handler({ method: 'POST', url: '/checkout', resume() {} }, response);
  return response;
}

// Records everything a checkout emits, so two handlers can be compared line for line.
function recorder(t) {
  const calls = [];
  for (const method of ['log', 'info', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => calls.push([method, ...args]));
  }
  const tracked = [];
  const telemetry = new Proxy({}, { get: (_, method) => (data) => tracked.push([method, data]) });
  const normalize = ([method, data]) => [method, {
    ...data,
    ...(data.duration === undefined ? {} : { duration: typeof data.duration }),
    ...(data.exception ? { exception: { name: data.exception.name, message: data.exception.message } } : {}),
  }];
  return {
    telemetry,
    async run(createHandlerFn, options) {
      calls.length = 0;
      tracked.length = 0;
      const response = await checkout(createHandlerFn({ release, telemetry, ...options }));
      return { status: response.status, body: response.body, tracked: tracked.map(normalize), logs: [...calls] };
    },
  };
}

const scenarios = {
  'a gateway that answers 503': { env: gatewayEnv, fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }) },
  'a gateway that cannot be reached': { env: gatewayEnv, fetchImpl: async () => { throw new TypeError('fetch failed'); } },
  'a gateway that authorises': { env: gatewayEnv, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ authorized: true }) }) },
  'a reservation that throws': {
    env: gatewayEnv,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    reserveTickets: async () => { throw new Error('reservation backend rejected the order'); },
  },
};

test('with every optional piece off, the current handler matches the tagged v1.3.0 handler', { skip }, async (t) => {
  t.mock.method(crypto, 'randomUUID', () => 'a1b2c3d4-test');
  const v130 = extractV130(t);
  const rec = recorder(t);
  for (const [name, options] of Object.entries(scenarios)) {
    const was = await rec.run(v130, options);
    const now = await rec.run(createHandler, options);
    assert.deepEqual(now, was, name);
    assert.ok(now.status === 200 || now.status === 500, name);
  }
  const ok = await rec.run(createHandler, scenarios['a gateway that authorises']);
  assert.deepEqual(ok.tracked.map(([method]) => method), ['trackRequest'], 'no dependency telemetry by default');
  assert.deepEqual(ok.logs, [], 'no log line by default');
});

test('the tagged v1.3.0 handler still fails an unconfigured gateway the way the demo depends on', { skip }, async (t) => {
  const v130 = extractV130(t);
  const rec = recorder(t);
  const result = await rec.run(v130, { env: {} });
  assert.equal(result.status, 500);
  assert.deepEqual(JSON.parse(result.body), expectedFailure);
  assert.deepEqual(result.tracked.map(([method]) => method), ['trackException', 'trackRequest']);
  assert.equal(result.tracked[0][1].exception.message, 'PAYMENT_GATEWAY_URL is not configured');
  assert.deepEqual(result.tracked[0][1].properties,
    { releaseSha: 'abc1234', appVersion: '9.8.7', operation: 'POST /checkout' });
  assert.equal(result.tracked[1][1].resultCode, '500');
  assert.equal(result.logs.length, 1);
  assert.deepEqual(JSON.parse(result.logs[0][1]), {
    event: 'checkout-failed', release: 'abc1234', message: 'PAYMENT_GATEWAY_URL is not configured',
  });
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('the default package has the same files, and the packaged server behaves with a gateway', async (t) => {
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
  let gatewayStatus = 200;
  const gateway = createServer((request, response) => {
    request.resume();
    response.writeHead(gatewayStatus, { 'Content-Type': 'application/json' });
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

  const gatewayAddress = { PAYMENT_GATEWAY_URL: `http://127.0.0.1:${gatewayPort}` };
  const ok = await run(gatewayAddress);
  assert.deepEqual(ok.health, { status: 'healthy', version, release: 'abc1234' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.success, true);
  assert.equal(ok.stderr, '');
  assert.equal(ok.stdout.trim().split('\n').length, 1, 'only the startup line');

  gatewayStatus = 503;
  const failed = await run(gatewayAddress);
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, expectedFailure);
  assert.deepEqual(failed.stderr.trim().split('\n').map((line) => JSON.parse(line)), [{
    event: 'checkout-failed', release: 'abc1234', message: 'Payment gateway returned 503',
  }]);
});
