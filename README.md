# Ticketing app

A small Node.js site for reserving tickets to a fictional concert. It serves one
page, a health endpoint and a simulated `POST /checkout`; no purchase is ever
made. This repository is the sample app for an Azure SRE Agent demo.

This repository holds the application only. The infrastructure that hosts it
lives elsewhere.

## Run it locally

You need Node.js 22 or later.

```sh
cd app
npm ci --ignore-scripts
npm start
```

Open <http://localhost:8080>. `GET /healthz` reports the version and release the
app is running, and every response carries them in the `X-App-Version` and
`X-Release-Sha` headers.

## Test it

```sh
cd app
npm test
npm run check
```

The tests run offline. `npm test` also runs the bug bank checks, which build on the
`v1.2.0` tag: in a shallow clone run `git fetch --tags --unshallow` first, or they
skip.

## Package it

```sh
cd app
npm ci --ignore-scripts
npm run package
```

This writes `app/dist/ticketing-app-v<version>.zip`. The zip holds the whole app
bundled into a single `server.js`, with its source map, a minimal `package.json`
and the `public` folder. It needs no `npm install` and runs from a read-only
folder.

## Configuration

You configure the app with environment variables.

| Variable | Meaning |
| --- | --- |
| `PORT` | Port to listen on. Defaults to `8080`. |
| `PAYMENT_GATEWAY_URL` | Base URL of the payment gateway. When it is unset, the authorisation is simulated and checkout is healthy (v1.3.0 threw instead). |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Optional. Sends telemetry to Application Insights when set. |
| `APP_VERSION` | Optional. The version the app reports when you run it from source. Defaults to `dev`. A packaged build reports its own. |
| `RELEASE_SHA` | Optional. The release (commit) the app reports when you run it from source. Defaults to `dev`. A packaged build reports its own. |
| `PAYMENT_GATEWAY_REQUIRED` | Optional, off by default. Set to `true` to fail checkout when `PAYMENT_GATEWAY_URL` is not set, as v1.3.0 did. |
| `ORDER_STORE_ACCOUNT_URL` | Optional, off by default. Blob endpoint of a storage account; turns on the order store. See [docs/scenario-lanes.md](docs/scenario-lanes.md#settings). |
| `ORDER_STORE_CONTAINER`, `ORDER_STORE_SAS_TOKEN`, `ORDER_STORE_CLIENT_ID` | Optional order store settings: the container (default `orders`), a SAS token, and a user-assigned identity. |
| `LOG_LINE_TEXT`, `LOG_LINE_POINT`, `LOG_LINE_LEVEL` | Optional, off by default. Write one configured test line to the console log. |

## Scenario lanes and the bug bank

Several demo scenarios share this repository. [docs/scenario-lanes.md](docs/scenario-lanes.md)
describes how releases are named so they never collide, the bug bank under `bank/`
(subtle regressions with the tests that prove them), how a script publishes a bank
build, and the commands the SRE repo calls. Incident regression tests go in
`app/test/regression/`; `npm test` runs them on every pull request.

## Releases and rollback

Pushes to `main` and pull requests run the tests and build the package. Every tag
that starts with `v` publishes a release: the release workflow checks that the tag
equals `v` plus the version in `app/package.json`, runs the tests, builds the
package and attaches `ticketing-app-<tag>.zip` to a GitHub release. You can
download it from:

```text
https://github.com/<owner>/<repo>/releases/download/<tag>/ticketing-app-<tag>.zip
```

The zip root holds the single-file bundle (`server.js` and `server.js.map`), a
minimal `package.json` and the `public` folder. The app runs from that package:
set the App Service setting `WEBSITE_RUN_FROM_PACKAGE` to the asset URL and
restart the app. To roll back, point `WEBSITE_RUN_FROM_PACKAGE` at an earlier
tag's asset.

`GET /healthz` reports the `version` and `release` the app is running, so you can
confirm which package is live.
