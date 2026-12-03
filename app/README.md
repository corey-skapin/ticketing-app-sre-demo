# Ticketing app

Tiny plain-JavaScript Node.js >=22 app that runs on **Linux App Service**. It
serves one page, a health endpoint and a simulated checkout. There is no
database, Docker image, React build or real purchase.

## Start and validate

From this folder:

```sh
npm ci --ignore-scripts
npm test
npm run check
npm start
```

The HTTP server binds to `0.0.0.0` on `PORT`, default `8080`. Do not commit
credentials or put them in browser code.

## Environment

| Variable | Meaning |
| --- | --- |
| `PORT` | HTTP listening port; default `8080` |
| `PAYMENT_GATEWAY_URL` | Base URL of the payment gateway; when unset, the authorisation is simulated and checkout is healthy (v1.3.0 threw instead) |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Server-side SDK connection string; omit for local offline use |
| `APP_VERSION` | Version to report when you run from source; default `dev`. A packaged build reports its own. |
| `RELEASE_SHA` | Release (commit) to report when you run from source; default `dev`. A packaged build reports its own. |
| `PAYMENT_GATEWAY_REQUIRED` | Optional, off by default. `true` fails checkout when `PAYMENT_GATEWAY_URL` is not set, as v1.3.0 did |
| `ORDER_STORE_ACCOUNT_URL` | Optional, off by default. Blob endpoint of a storage account; turns on the order store |
| `ORDER_STORE_CONTAINER` | Order store container; default `orders` |
| `ORDER_STORE_SAS_TOKEN` | Optional SAS token; without it the store uses the managed identity |
| `ORDER_STORE_CLIENT_ID` | Optional client ID of a user-assigned managed identity |
| `LOG_LINE_TEXT` | Optional, off by default. The one test line to write to the console log |
| `LOG_LINE_POINT` | `startup`, `checkout-started`, `checkout-failed` (default) or `checkout-succeeded` |
| `LOG_LINE_LEVEL` | `info` (default), `warn` or `error` |

## Release

The app reports the version and release (commit) it is running. `release.js`
resolves them from values baked in at bundling time (esbuild defines
`__APP_VERSION__` and `__RELEASE_SHA__`), then from `APP_VERSION` and
`RELEASE_SHA`, then falls back to `dev`. Every response, including 404 and 405,
carries `X-App-Version` and `X-Release-Sha` headers, and the page shows the
release next to the health status.

## Package

```sh
npm ci --ignore-scripts
npm run package
```

`scripts/package.mjs` bundles `server.js` and everything it requires, including
the Application Insights SDK, into one file with esbuild (Node 22, CommonJS, not
minified, with a source map in a separate file). It writes
`dist/ticketing-app-v<version>.zip`, which is ignored by git. The zip has no
parent folder; its root holds `server.js`, `server.js.map`, a minimal
`package.json` (name, version, `npm start` and no dependencies) and
`public/index.html`, `public/app.js` and `public/styles.css`.

The version baked into the bundle comes from `package.json`, and the release is
the first seven characters of `RELEASE_SHA`, `GITHUB_SHA` or `git rev-parse HEAD`,
in that order. The zip is deterministic: entries are sorted, timestamps are fixed
and line endings are normalized, so one commit always builds the same bytes.

The package needs no `npm install` on the host and writes nothing at runtime, so
it runs from a read-only folder, for example with App Service's run from package.
Set `NODE_OPTIONS=--enable-source-maps` to get the original file names and line
numbers in stack traces. `server.js` links to `server.js.map`, so keep the two
files side by side. The map holds file names and positions, not the sources. The
root README describes how tags publish the zip as a release.

## Checkout

`POST /checkout` authorises the order with the payment gateway, then reserves
tickets through `reserveTickets({ orderId })`, which `createHandler` accepts as an
option so tests can replace it. The built-in reservation is simulated and always
succeeds; no purchase is made.

The authorisation (`payments.js`) posts the `orderId` and a fixed amount to
`/v1/authorize` under `PAYMENT_GATEWAY_URL` and gives the gateway three seconds to
answer. A non-2xx answer or a timeout fails the checkout like any
other error, and nothing is reserved. When `PAYMENT_GATEWAY_URL` is unset the
authorisation is simulated and makes no request (v1.3.0 threw here; set
`PAYMENT_GATEWAY_REQUIRED=true` for that). `createHandler` accepts `env` and
`fetchImpl` options so tests can supply their own.

Each reservation gets a short `orderId`: the first eight characters of a random
UUID, in upper case. The success response returns it, and the page shows it after
"Tickets reserved".

If the reservation throws, checkout answers `500` with a generic message and no
error details. The failure is tracked as an exception (message and stack) and as
a request with `resultCode` `500` and `outcome` `failed`, and the app writes one
`checkout-failed` JSON line to the console with the release and the error
message, never the stack. Health stays available.

## Optional order store

Off by default; a release without `ORDER_STORE_ACCOUNT_URL` behaves exactly as before.
When you set it, a successful reservation is followed by
`PUT <account>/<container>/<orderId>.json` (`orders.js`, plain `fetch`, no storage SDK).
Authentication is the SAS token if you set one, otherwise the App Service managed
identity (`IDENTITY_ENDPOINT` and `IDENTITY_HEADER`, which App Service sets), which
needs the Storage Blob Data Contributor role. The call has a five second timeout.

A failure fails the checkout like any other error and names the host and the cause:
`Order store unreachable: DNS lookup for <host> failed (ENOTFOUND)`, a connection
error such as `ECONNREFUSED`, a timeout, or `Order store returned 403 for <host>`.
The exception carries the properties `dependency=order-store`, `failureKind`,
`target` and `errorCode`; a `PUT order-store` dependency is tracked with the host as
its target; and the `checkout-failed` console line carries the same message. Tests
use a fetch double, so they need no network. `createHandler` accepts an `orderStore`
option so tests can replace the store.

## Optional log-a-line hook

Off by default. When you set `LOG_LINE_TEXT`, the app writes that one line to its
console log at `LOG_LINE_POINT` (`logline.js`), as
`{"event":"configured-log-line","release":"...","point":"...","testData":true,"message":"..."}`.
The line is test data you supply: it is never read from a request, nothing in the
app acts on it, and it never goes to telemetry. It appears in the App Service log
stream and in `AppServiceConsoleLogs` when diagnostics are on, not in Application
Insights (console collection is off). At `checkout-failed` it follows the app's own
`checkout-failed` line. An invalid point or level writes one `log-line-misconfigured`
warning.

## Bug bank and regression tests

`../bank/` holds subtle, intermittent regressions as patches against `v1.2.0`, with
the tests that fail on the fault and pass on the fix. `scripts/bank.mjs` verifies
entries, builds their zips with `package.mjs` and publishes a randomly chosen one
without showing which; `test/bank.test.js` runs those checks on every `npm test`.
Put a regression test for an incident in `test/regression/` (see its README);
`npm test` runs it, so CI runs it on every pull request. The scenario lanes page,
[../docs/scenario-lanes.md](../docs/scenario-lanes.md), has the commands.

## Routes and telemetry

| Method | Path | Result |
| --- | --- | --- |
| GET | `/` | Self-contained UI |
| GET | `/app.js`, `/styles.css` | Only explicitly allowlisted static assets |
| GET | `/healthz` | 200 JSON: `status`, `version` and `release` |
| POST | `/checkout` | 200 JSON with an `orderId` for a simulated reservation, or 500 JSON if it fails |

Known paths with other methods return 405 with `Allow`; unknown paths return
404. Bodies are ignored.

SDK telemetry is manual-only, unsampled (`samplingPercentage: 100`): one request
named `POST /checkout` for each checkout, with its success, duration and HTTP
status, plus an exception for each failed checkout. Every request, exception and
event carries `releaseSha` and `appVersion` properties, and startup sends a
`ReleaseStarted` event when telemetry is configured. No request bodies, query
parameters, host headers or access tokens are recorded. Automatic dependency,
request, exception, console and live-metrics collection are disabled to prevent
duplicates and sensitive diagnostics. Missing telemetry config disables
telemetry without blocking the app. Unavailable telemetry never changes a
checkout response.

## Traffic

Manual checkout makes one request. The traffic loop waits for each request to
finish, then waits three seconds; it automatically stops at ten minutes. Stop
aborts the browser request and prevents subsequent attempts. No traffic starts on
load.
