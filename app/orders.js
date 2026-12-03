'use strict';

// Optional order store: writes one small JSON blob per order to an Azure Blob
// Storage account. It is off unless ORDER_STORE_ACCOUNT_URL is set, so a release
// behaves exactly as it did before when you leave the setting out.

const STORAGE_API_VERSION = '2021-08-06';
const REQUEST_TIMEOUT_MS = 5000;
const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN']);
const CONNECT_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

class OrderStoreError extends Error {
  constructor(message, { kind, host, code, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'OrderStoreError';
    this.kind = kind;
    this.host = host;
    this.code = code;
    // Handler adds these to the exception telemetry, so the failing layer shows up in App Insights.
    this.telemetryProperties = {
      dependency: 'order-store', failureKind: kind,
      ...(host ? { target: host } : {}), ...(code ? { errorCode: code } : {}),
    };
  }
}

function errorCode(error) {
  for (let current = error; current; current = current.cause) {
    if (typeof current.code === 'string') return current.code;
  }
  return undefined;
}

function classify(error, host) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return new OrderStoreError(`Order store request to ${host} timed out after ${REQUEST_TIMEOUT_MS} ms`,
      { kind: 'timeout', host, code: 'TIMEOUT', cause: error });
  }
  const code = errorCode(error);
  if (DNS_CODES.has(code)) {
    return new OrderStoreError(`Order store unreachable: DNS lookup for ${host} failed (${code})`,
      { kind: 'dns', host, code, cause: error });
  }
  if (CONNECT_CODES.has(code)) {
    return new OrderStoreError(`Order store unreachable: connection to ${host} failed (${code})`,
      { kind: 'connect', host, code, cause: error });
  }
  return new OrderStoreError(
    `Order store unreachable: request to ${host} failed (${code || error?.message || 'unknown error'})`,
    { kind: 'network', host, code, cause: error });
}

function createOrderStore({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const accountUrl = env.ORDER_STORE_ACCOUNT_URL;
  if (!accountUrl) return undefined;

  const container = env.ORDER_STORE_CONTAINER || 'orders';
  let cachedToken;

  async function managedIdentityToken(host) {
    if (cachedToken && cachedToken.expiresAt - now() > 60000) return cachedToken.value;
    const endpoint = env.IDENTITY_ENDPOINT;
    if (!endpoint || !env.IDENTITY_HEADER) {
      throw new OrderStoreError(
        'Order store has no credentials: set ORDER_STORE_SAS_TOKEN or enable a managed identity',
        { kind: 'config', host });
    }
    const url = new URL(endpoint);
    url.searchParams.set('resource', 'https://storage.azure.com/');
    url.searchParams.set('api-version', '2019-08-01');
    if (env.ORDER_STORE_CLIENT_ID) url.searchParams.set('client_id', env.ORDER_STORE_CLIENT_ID);
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { 'X-IDENTITY-HEADER': env.IDENTITY_HEADER },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new OrderStoreError('Order store could not get a managed identity token',
        { kind: 'identity', host, code: errorCode(error), cause: error });
    }
    if (!response.ok) {
      throw new OrderStoreError(`Managed identity endpoint returned ${response.status}`,
        { kind: 'identity', host, code: String(response.status) });
    }
    const token = await response.json();
    const expiresAt = Number(token.expires_on) * 1000;
    cachedToken = { value: token.access_token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0 };
    return cachedToken.value;
  }

  return {
    // The storage host, for telemetry; undefined when the setting is not a URL.
    get host() {
      try {
        return new URL(accountUrl).host;
      } catch {
        return undefined;
      }
    },

    async save(order) {
      let base;
      try {
        base = new URL(accountUrl);
      } catch {
        throw new OrderStoreError('ORDER_STORE_ACCOUNT_URL is not a valid URL', { kind: 'config' });
      }
      if (base.protocol !== 'https:' && base.protocol !== 'http:') {
        throw new OrderStoreError('ORDER_STORE_ACCOUNT_URL must be an http or https URL',
          { kind: 'config', host: base.host });
      }
      const target = new URL(
        `${base.pathname.replace(/\/+$/, '')}/${encodeURIComponent(container)}/${encodeURIComponent(order.orderId)}.json`,
        base);
      const headers = {
        'Content-Type': 'application/json',
        'x-ms-blob-type': 'BlockBlob',
        'x-ms-version': STORAGE_API_VERSION,
      };
      const sas = env.ORDER_STORE_SAS_TOKEN;
      if (sas) {
        for (const [key, value] of new URLSearchParams(sas.replace(/^\?/, ''))) {
          target.searchParams.set(key, value);
        }
      } else {
        headers.Authorization = `Bearer ${await managedIdentityToken(base.host)}`;
      }

      let response;
      try {
        response = await fetchImpl(target, {
          method: 'PUT',
          headers,
          body: JSON.stringify(order),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw classify(error, base.host);
      }
      if (!response.ok) {
        throw new OrderStoreError(`Order store returned ${response.status} for ${base.host}`,
          { kind: 'http', host: base.host, code: String(response.status) });
      }
    },
  };
}

module.exports = { createOrderStore, OrderStoreError };
