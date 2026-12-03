'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createOrderStore, OrderStoreError } = require('../orders');
const { createHandler } = require('../handler');

// Every test here runs with a fetch double: nothing opens a socket.
const accountUrl = 'https://stexample.blob.core.windows.net';
const order = { orderId: 'A1B2C3D4', amountCents: 16800, createdAt: '2026-01-02T03:04:05.000Z' };
const created = async () => ({ ok: true, status: 201 });

function networkFailure(code) {
  const cause = Object.assign(new Error(`getaddrinfo ${code}`), { code });
  return Object.assign(new TypeError('fetch failed'), { cause });
}

test('the store is off unless an account URL is configured', () => {
  assert.equal(createOrderStore({ env: {} }), undefined);
  assert.equal(createOrderStore({ env: { ORDER_STORE_CONTAINER: 'orders' } }), undefined);
});

test('an order is written as one blob with a SAS token', async () => {
  const calls = [];
  const store = createOrderStore({
    env: { ORDER_STORE_ACCOUNT_URL: `${accountUrl}/`, ORDER_STORE_SAS_TOKEN: '?sv=2021&sig=fake%2Bsig' },
    fetchImpl: async (url, init) => { calls.push({ url, init }); return created(); },
  });
  await store.save(order);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.origin, accountUrl);
  assert.equal(url.pathname, '/orders/A1B2C3D4.json');
  assert.equal(url.searchParams.get('sig'), 'fake+sig');
  assert.equal(calls[0].init.method, 'PUT');
  assert.equal(calls[0].init.headers['x-ms-blob-type'], 'BlockBlob');
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(calls[0].init.body), order);
  assert.equal(store.host, 'stexample.blob.core.windows.net');
});

test('without a SAS token the store uses the managed identity endpoint and caches the token', async () => {
  const calls = [];
  const env = {
    ORDER_STORE_ACCOUNT_URL: accountUrl, ORDER_STORE_CONTAINER: 'tickets', ORDER_STORE_CLIENT_ID: 'client-1',
    IDENTITY_ENDPOINT: 'http://127.0.0.1:41000/msi/token', IDENTITY_HEADER: 'header-value',
  };
  const store = createOrderStore({
    env,
    now: () => 1_000_000,
    fetchImpl: async (url, init) => {
      calls.push({ url: new URL(url), init });
      if (String(url).startsWith('http://127.0.0.1')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'token-1', expires_on: '5000' }) };
      }
      return created();
    },
  });
  await store.save(order);
  await store.save({ ...order, orderId: 'E5F6A7B8' });
  const [tokenCall, firstPut, secondPut] = calls;
  assert.equal(calls.length, 3);
  assert.equal(tokenCall.url.searchParams.get('resource'), 'https://storage.azure.com/');
  assert.equal(tokenCall.url.searchParams.get('client_id'), 'client-1');
  assert.equal(tokenCall.init.headers['X-IDENTITY-HEADER'], 'header-value');
  assert.equal(firstPut.url.pathname, '/tickets/A1B2C3D4.json');
  assert.equal(firstPut.init.headers.Authorization, 'Bearer token-1');
  assert.equal(secondPut.init.headers.Authorization, 'Bearer token-1');
});

test('a name that cannot be resolved is reported as a DNS failure naming the host', async () => {
  const store = createOrderStore({
    env: { ORDER_STORE_ACCOUNT_URL: accountUrl, ORDER_STORE_SAS_TOKEN: 'sig=x' },
    fetchImpl: async () => { throw networkFailure('ENOTFOUND'); },
  });
  await assert.rejects(store.save(order), (error) => {
    assert.ok(error instanceof OrderStoreError);
    assert.equal(error.message,
      'Order store unreachable: DNS lookup for stexample.blob.core.windows.net failed (ENOTFOUND)');
    assert.deepEqual(error.telemetryProperties, {
      dependency: 'order-store', failureKind: 'dns',
      target: 'stexample.blob.core.windows.net', errorCode: 'ENOTFOUND',
    });
    return true;
  });
});

test('connection failures, timeouts and HTTP errors each say what failed', async () => {
  const cases = [
    [() => networkFailure('ECONNREFUSED'), /connection to stexample\.blob\.core\.windows\.net failed \(ECONNREFUSED\)/, 'connect'],
    [() => networkFailure('UND_ERR_CONNECT_TIMEOUT'), /\(UND_ERR_CONNECT_TIMEOUT\)/, 'connect'],
    [() => Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' }), /timed out after 5000 ms/, 'timeout'],
  ];
  for (const [make, pattern, kind] of cases) {
    const store = createOrderStore({
      env: { ORDER_STORE_ACCOUNT_URL: accountUrl, ORDER_STORE_SAS_TOKEN: 'sig=x' },
      fetchImpl: async () => { throw make(); },
    });
    await assert.rejects(store.save(order), (error) => {
      assert.match(error.message, pattern);
      assert.equal(error.kind, kind);
      return true;
    });
  }
  const denied = createOrderStore({
    env: { ORDER_STORE_ACCOUNT_URL: accountUrl, ORDER_STORE_SAS_TOKEN: 'sig=x' },
    fetchImpl: async () => ({ ok: false, status: 403 }),
  });
  await assert.rejects(denied.save(order), /Order store returned 403 for stexample\.blob\.core\.windows\.net/);
});

test('missing credentials and a bad account URL fail with a clear message, without a request', async () => {
  const noRequest = async () => assert.fail('must not call the network');
  await assert.rejects(
    createOrderStore({ env: { ORDER_STORE_ACCOUNT_URL: accountUrl }, fetchImpl: noRequest }).save(order),
    /no credentials/);
  await assert.rejects(
    createOrderStore({ env: { ORDER_STORE_ACCOUNT_URL: 'not a url' }, fetchImpl: noRequest }).save(order),
    /not a valid URL/);
  await assert.rejects(
    createOrderStore({ env: { ORDER_STORE_ACCOUNT_URL: 'ftp://example.test' }, fetchImpl: noRequest }).save(order),
    /http or https/);
});

function checkout(handler) {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status) { this.status = status; },
    end(body) { this.body = String(body); },
  };
  return handler({ method: 'POST', url: '/checkout', resume() {} }, response).then(() => response);
}

test('with the store on, checkout saves the order and tracks a dependency', async () => {
  const requests = [];
  const dependencies = [];
  const saved = [];
  const handler = createHandler({
    release: { version: '9.8.7', sha: 'abc1234' },
    telemetry: { trackRequest: (d) => requests.push(d), trackDependency: (d) => dependencies.push(d) },
    env: { PAYMENT_GATEWAY_URL: 'https://payments.example.test' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    orderStore: { host: 'stexample.blob.core.windows.net', save: async (o) => saved.push(o) },
  });
  const response = await checkout(handler);
  assert.equal(response.status, 200);
  const { orderId } = JSON.parse(response.body);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].orderId, orderId);
  assert.equal(requests[0].success, true);
  assert.equal(dependencies.length, 1);
  assert.equal(dependencies[0].success, true);
  assert.equal(dependencies[0].target, 'stexample.blob.core.windows.net');
});

test('with the store on, a DNS failure fails the checkout and shows in the telemetry and the log', async (t) => {
  const lines = [];
  t.mock.method(console, 'error', (line) => lines.push(line));
  const exceptions = [];
  const dependencies = [];
  const requests = [];
  const store = createOrderStore({
    env: { ORDER_STORE_ACCOUNT_URL: accountUrl, ORDER_STORE_SAS_TOKEN: 'sig=x' },
    fetchImpl: async () => { throw networkFailure('ENOTFOUND'); },
  });
  const handler = createHandler({
    release: { version: '9.8.7', sha: 'abc1234' },
    telemetry: {
      trackRequest: (d) => requests.push(d),
      trackException: (d) => exceptions.push(d),
      trackDependency: (d) => dependencies.push(d),
    },
    env: { PAYMENT_GATEWAY_URL: 'https://payments.example.test' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    orderStore: store,
  });
  const response = await checkout(handler);
  assert.equal(response.status, 500);
  assert.equal(response.body.includes('ENOTFOUND'), false);
  assert.equal(requests[0].success, false);
  assert.equal(exceptions.length, 1);
  assert.equal(exceptions[0].properties.dependency, 'order-store');
  assert.equal(exceptions[0].properties.failureKind, 'dns');
  assert.equal(exceptions[0].properties.operation, 'POST /checkout');
  assert.equal(dependencies[0].success, false);
  assert.equal(dependencies[0].resultCode, 'ENOTFOUND');
  assert.match(JSON.parse(lines[0]).message, /DNS lookup for stexample\.blob\.core\.windows\.net failed \(ENOTFOUND\)/);
});

test('the handler builds the store from ORDER_STORE_ACCOUNT_URL', async (t) => {
  t.mock.method(console, 'error', () => {});
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    if (String(url).includes('payments.example.test')) return { ok: true, status: 200, json: async () => ({}) };
    throw networkFailure('ENOTFOUND');
  };
  t.after(() => { globalThis.fetch = original; });
  const handler = createHandler({
    release: { version: '9.8.7', sha: 'abc1234' },
    env: {
      PAYMENT_GATEWAY_URL: 'https://payments.example.test',
      ORDER_STORE_ACCOUNT_URL: accountUrl, ORDER_STORE_SAS_TOKEN: 'sig=x',
    },
  });
  assert.equal((await checkout(handler)).status, 500);
  assert.equal(urls.length, 2);
  assert.match(urls[1], /^https:\/\/stexample\.blob\.core\.windows\.net\/orders\/[0-9A-F]{8}\.json\?sig=x$/);
});
