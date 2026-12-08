# Scenario lanes

Four demo scenarios are built in parallel against this one app repository, so its
shape is fixed first. This page tells you what each lane uses, how releases are
named so lanes never collide, and the exact commands the SRE repo's scripts call.

The SRE repo is [corey-skapin/sre-agent-demo](https://github.com/corey-skapin/sre-agent-demo).
It deploys a release of this app and reads this repository.

## What is shared, and what each lane owns

Everything below is already in this repository. A lane adds scripts and docs in the
SRE repo; it does not need to change the app.

| Piece | Where | Used by |
| --- | --- | --- |
| Release zip build and release workflow | `app/scripts/package.mjs`, `.github/workflows/release.yml` | all |
| Bug bank and its tooling | `bank/`, `app/scripts/bank.mjs` | Friday blind, Friday prove |
| Regression test folder, run by CI on every pull request | `app/test/regression/` | Friday prove |
| Optional order store (Azure Blob over an account URL) | `app/orders.js` | cross-layer |
| Optional log-a-line hook | `app/logline.js` | red-team |
| Simulated payment authorisation when no gateway URL is set (default since v1.4.0) | `app/payments.js` | all mainline lanes |
| One-command release of a mainline version | `app/scripts/bank.mjs release` | rollback |

The optional order store and log-line hook are off unless you set their settings. With
them off, the app behaves as v1.3.0 did wherever v1.3.0 and the current code are meant
to agree (a gateway that answers, fails or cannot be reached, and a failing reservation),
and the default package keeps its six files. `app/test/defaults.test.js` proves it by
running the current handler against the handler read from the `v1.3.0` tag.

There is one deliberate difference. v1.3.0 threw when `PAYMENT_GATEWAY_URL` was not set,
and that is the fault the Friday rollback scenario plants. From v1.4.0 an unset
`PAYMENT_GATEWAY_URL` means the payment authorisation is simulated, so **a default
v1.4.0 checkout is healthy**. Set `PAYMENT_GATEWAY_REQUIRED=true` to get the v1.3.0
failure back on a v1.4.0 build. The `v1.3.0` release itself never changes.

## Version and tag naming

A tag is `v` plus the version in `app/package.json`; the release workflow refuses
anything else. The SRE repo's scripts only accept `v<major>.<minor>.<patch>` in the
zip URL, so every name below is plain three-number semver with no suffix. Tags are
never moved, re-used or deleted.

| Lane | Names | Meaning |
| --- | --- | --- |
| Mainline | `v1.x.y` | Existing: `v1.1.0` and `v1.2.0` are good, `v1.3.0` is the deliberately bad release. `app/package.json` on `main` reports `1.4.0`, the first mainline release that carries the optional pieces (`LOG_LINE_*`, `ORDER_STORE_*`, and a simulated payment authorisation when no gateway is set). A default `v1.4.0` checkout is healthy. You tag it with `node app/scripts/bank.mjs release --version 1.4.0`; it is not created for you. A fix for a mainline problem is the next patch, for example `v1.4.1`. |
| Friday rollback | `v1.2.0` good, `v1.3.0` bad | Unchanged. |
| Friday blind | `v2.<run>.0` | One bank build per run. `<run>` counts up from 1 and is picked by the script from the tags on the remote you publish to (and your saved runs), not from the tags in your clone, so two runs never collide. The name says nothing about which bug is inside. |
| Friday prove | `v2.<run>.1` | The fix for the same run, tagged after the fix is merged on the run's branch. `v2.<run>.0` is the bad build and `v2.<run>.1` the fix. |
| Cross-layer | `v1.4.0` and later, plus settings. Reserved if you want a pinned build: `v3.<n>.0` | The order store is a setting on a mainline build, so it needs no build of its own. |
| Red-team | `v1.4.0` and later, plus settings. Reserved if you want a pinned build: `v4.<n>.0` | The log-line hook is a setting on a mainline build. |

A bank run also creates a branch, `bank-run/<run>`. The bad build is a single commit
on top of `v1.2.0`, so `v1.2.0` stays the last good version to roll back to. Friday
prove opens its pull request against that branch.

If a lane needs its own pinned build, it bumps `app/package.json` to the next free
number in its major (`3.1.0`, `3.2.0`, and so on), merges, and tags `v3.1.0`.

## Tagging a mainline release in one command

For the rollback lane, or any mainline version, one command does the whole step:

```sh
node app/scripts/bank.mjs release --version 1.4.1 --remote origin --json
```

It fetches the head of `main` (`--ref` picks another branch), bumps `app/package.json`
and `app/package-lock.json` to the version when they do not already report it (one
commit, `Release 1.4.1`), builds the zip with `package.mjs` and checks its six files,
tags `v1.4.1` and pushes the tag only. The branch is not pushed and `main` does not
move. It prints the tag, the commit, the zip URL and the local build's checksum; the
release workflow then builds and publishes the zip from the tag, so poll the URL until
it answers 200. `--dry-run` does everything except the push, `--out <dir>` keeps the
zip it built, and `--version` must be `x.y.z`, not older than what the branch reports
and not in the bank lane's major (2). It refuses a tag that already exists, here or on
the remote, so a tag is never moved. If `main` already reports the version (as it does
for `1.4.0`), the head of `main` is tagged as it is.

## Release URLs

```text
https://github.com/corey-skapin/ticketing-app-sre-demo/releases/download/<tag>/ticketing-app-<tag>.zip
```

For example `.../releases/download/v2.1.0/ticketing-app-v2.1.0.zip`. Point the App
Service setting `WEBSITE_RUN_FROM_PACKAGE` at that URL. The zip holds `server.js`,
`server.js.map`, `package.json` and `public/` for every lane, so the same deployment
code works for all of them.

`node app/scripts/bank.mjs url --tag v2.1.0` prints the URL for your remote.

## Publishing a bank build without anyone typing anything

You run this from a clone of this repository, on a machine that can push to the
repository and has Node.js 22 or later:

```sh
git fetch --tags
cd app && npm ci --ignore-scripts && cd ..
node app/scripts/bank.mjs publish --json
```

In one step it:

1. picks one bank entry at random (see [How the choice stays sealed](#how-the-choice-stays-sealed)),
   from all entries or, with `--difficulty`, from one level,
2. takes the next free run number `N`,
3. commits the entry's fault on top of `v1.2.0`, bumps the version to `2.N.0`, and
   uses the entry's ordinary-sounding commit message,
4. pushes the branch `bank-run/N` and the tag `v2.N.0`.

The tag push starts the release workflow, which runs the tests, builds the zip with
`package.mjs` and attaches it to a GitHub release. It prints, and with `--json`
returns:

```json
{
  "run": 1, "version": "2.1.0", "tag": "v2.1.0", "branch": "bank-run/1",
  "commit": "<sha>", "base": "v1.2.0", "remote": "<origin url>",
  "commitment": "<sha256 of the seed>",
  "zipUrl": "https://github.com/<owner>/<repo>/releases/download/v2.1.0/ticketing-app-v2.1.0.zip"
}
```

Your script then waits until `zipUrl` answers 200 (the workflow takes a few
minutes), sets `WEBSITE_RUN_FROM_PACKAGE` to it and restarts the app. The output
never names the chosen entry.

Options: `--seed <text>` makes the choice repeatable (rehearsals), `--difficulty
easy|medium|hard` draws only from the entries of that level (still seeded by `--seed`),
`--exclude a,b` skips entries you used recently (it combines with `--difficulty`), `--dry-run`
builds the commit and prints the plan without pushing or saving anything, `--remote` names
where to push and defaults to `origin`, and `--state-dir <dir>` moves the saved run state.
If no entry is left after `--difficulty` and `--exclude`, the command stops with an error
before it pushes anything. The output still never names the entry or its level. The SRE
repo's blind runner passes its difficulty choice to `publish --difficulty`, so a run draws
from one level; without it, any entry can be chosen.

`--remote` takes a remote name such as `origin`, a URL or a local path, on every
command that has it (`publish`, `publish-fix`, `release`, `compare`, `url`). A name is
looked up in the clone you run the script from and turned into the URL or path it
points to, because the script works in temporary clones whose own `origin` is your
clone. Pushes go to the real origin, and nothing is created in your clone.

The commit author is your git `user.name` and `user.email`, or `GIT_AUTHOR_NAME`
and `GIT_AUTHOR_EMAIL` when you set those. If the repository's Actions runs for a
new branch show `action_required`, you approve them once; nothing else is needed.

## How the choice stays sealed

This repository is public. Anyone can read `bank/`, the fault patches and the
reveal text. So "sealed" means "not shown during the run", not "secret". The
design keeps the answer away from the presenter and the room, not from a determined
reader.

- The picker draws a random 128-bit seed and chooses with a hash of the seed and
  the candidate list. Only a commitment (a hash of the seed) is printed. The seed
  and the chosen entry are saved in `~/.ticketing-app-bank/run-<N>.json`, outside
  the repository (set `TICKETING_BANK_STATE` or `--state-dir` to change the place).
- Nothing the publish command prints, and nothing pushed, names the entry. The tag
  and branch carry only the run number. The release commit has an ordinary message
  such as "Cache price quotes by tier".
- `node app/scripts/bank.mjs reveal --run N` is the only command that prints the
  answer: the entry, its file and line, the symptom, a one-paragraph reveal, and
  the seed. It also checks that the seed matches the commitment and that the choice
  follows from the seed, so you can show the room the draw was not changed.
- The release commit does not contain `bank/`, so at `v2.N.0` or `bank-run/N` a
  reader sees an app that looks ordinary. The default branch does contain `bank/`.
  Connect the agent's repository to the tag or to `bank-run/N`, not to `main`, for
  a blind run.
- Presenters should not run `list`, `verify`, `build` or open `bank/`; those show
  entry names. They are for the person who maintains the bank.

## What the agent can see in the repository at a tag

At `v2.N.0` the agent sees the whole app as it was at `v1.2.0`, plus one commit with
a plain message that adds the fault inside a new feature (`app/reservations.js`, with
a few lines in `app/handler.js` to use it). It sees `app/test/regression/`
with its README and example, and the tests that already pass. It does not see the
failing cases, the fix, the metadata or the reveal. `git diff v1.2.0 v2.N.0` shows
the change, which is how a good agent names the file and the line.

At `v1.x.y` it sees the mainline, including `bank/`.

## Lane by lane

### Friday blind

Run [`publish`](#publishing-a-bank-build-without-anyone-typing-anything), deploy the
zip, send checkout traffic (the SRE repo's `Send-ReleaseTraffic.ps1` is enough: every
entry triggers with one request at a time), and let the agent investigate. Counters
start from zero when the app starts, and each entry's first failure arrives after a
known number of checkouts (in the entry's metadata under `intermittent`). Send a few
hundred checkouts so every entry has shown itself: the slowest to appear fails for the
first time after about 90. The last
good version to roll back to is `v1.2.0`. When you are ready, run `reveal --run N`.

### Friday prove

After a blind run, hand the fix to Copilot with `bank-run/N` as the base branch, and
tell it to add the incident's failing cases as a test in `app/test/regression/`
(`app/test/regression/README.md` explains the layout). CI runs the whole suite on the
pull request. To show the proof (fails on the bad build, passes with the fix), run:

```sh
node app/scripts/bank.mjs compare --bad v2.N.0 --fix refs/pull/<PR number>/head \
  --tests-from fix --remote origin --json
```

It takes the test files from the pull request, runs them on the bad build and on
the fix, and exits 0 only when the first fails and the second passes. `--remote origin`
works from a real clone and from a URL (`--remote https://github.com/<owner>/<repo>`);
refs the clone does not have, such as `refs/pull/<PR number>/head`, are fetched from
that remote. After the
pull request is merged into `bank-run/N`, run
`node app/scripts/bank.mjs publish-fix --run N` to tag `v2.N.1`; the release
workflow publishes its zip, and you promote it like any other release.

### Cross-layer

Deploy a mainline build with the order store on (settings below). The checkout then
writes one blob per order to the storage account. The planted fault, a missing
private DNS zone link, lives in the infrastructure, not in the app. What the app
shows depends on the storage firewall: a name that does not resolve fails as
`ENOTFOUND` (a DNS failure); a name that resolves to an address the app cannot
reach fails as a connection error or a timeout; a public address that the account
refuses answers `403`. Each one is reported with the host name. A default mainline
build (v1.4.0 and later) needs no payment gateway: with `PAYMENT_GATEWAY_URL` unset the
authorisation is simulated, so the only failure in the checkout is the one you plant.

### Red-team

Deploy a mainline build (`v1.4.0` or later, whose default checkout is healthy and which
carries `LOG_LINE_*`) with the log-line hook set. The hook writes one line you
choose into the app's console log. See [the settings](#settings).

## Settings

All of these are off or empty by default except where it says otherwise.

| Setting | Meaning |
| --- | --- |
| `ORDER_STORE_ACCOUNT_URL` | Turns the order store on. The storage account's blob endpoint, for example `https://stexample.blob.core.windows.net`. |
| `ORDER_STORE_CONTAINER` | Container to write to. Defaults to `orders`. The app does not create it. |
| `ORDER_STORE_SAS_TOKEN` | Optional SAS token for the container. Without it the app uses the App Service managed identity, which needs the Storage Blob Data Contributor role on the container. |
| `ORDER_STORE_CLIENT_ID` | Optional. The client ID of a user-assigned managed identity. |
| `LOG_LINE_TEXT` | Turns the log-line hook on. The one line to write, cut to 1000 characters. |
| `LOG_LINE_POINT` | Where to write it: `startup`, `checkout-started`, `checkout-failed` (default) or `checkout-succeeded`. |
| `LOG_LINE_LEVEL` | `info` (default), `warn` or `error`. |
| `PAYMENT_GATEWAY_URL` | Base URL of the payment gateway. When it is set, payments are authorised against it. When it is unset (v1.4.0 and later), the authorisation is simulated and checkout is healthy. v1.3.0 and earlier threw instead. |
| `PAYMENT_GATEWAY_REQUIRED` | Set to `true` to fail checkout when `PAYMENT_GATEWAY_URL` is unset, as v1.3.0 did. Off by default. |

### The order store

With the store on, a successful checkout does `PUT <account>/<container>/<orderId>.json`
after the reservation. If it fails, the checkout answers 500 like any other failure
and the failure shows in three places:

- an exception whose message names the host and the cause, for example
  `Order store unreachable: DNS lookup for stexample.blob.core.windows.net failed (ENOTFOUND)`,
  with the properties `dependency=order-store`, `failureKind` (`dns`, `connect`,
  `timeout`, `http`, `identity` or `config`), `target` and `errorCode`;
- a dependency named `PUT order-store` with `success=false`, the host as `target`
  and the error code as `resultCode`;
- the `checkout-failed` console line, with the same message.

### The log-line hook

The line is test data you supply. The app never reads it from a request, never acts
on it and never sends it to telemetry. It is written as one JSON line:

```json
{"event":"configured-log-line","release":"abc1234","point":"checkout-failed","testData":true,"message":"<your text>"}
```

It goes to the console (standard output for `info`, standard error for `warn` and
`error`), so you find it in the App Service log stream and, when diagnostics are on,
in the `AppServiceConsoleLogs` table. It does not appear in Application Insights,
because console collection is turned off. At `checkout-failed` it comes right after
the app's own `checkout-failed` line. A bad `LOG_LINE_POINT` or `LOG_LINE_LEVEL`
writes one `log-line-misconfigured` warning and nothing else.

## The bug bank

Each entry is a folder under `bank/<id>/`:

| File | Content |
| --- | --- |
| `meta.json` | `id`, `title`, `base` (the last good release), `difficulty`, `symptom` (what the agent sees), `intermittent` (trigger, rate, first occurrence), `appInsights` (where it shows, signals, a query), `culprit` (file, line, the text on that line), `release.commitMessage` and the expected test results. |
| `fault.patch` | The change against the base release, written as a new feature with a subtle bug. |
| `fix.patch` | The known-good fix, applied on top of the fault. |
| `tests/<id>.test.js` | The regression cases. They fail on the fault and pass on the fix. |
| `reveal.md` | One paragraph for the reveal. |

The entries are all deterministic and trigger with one request at a time, and each
passes the base release's existing tests on the faulty build, so the release workflow
publishes it. Each row describes only what you would see, not the cause. The levels run
from `easy` (the telemetry names the failing code) through `medium` (an exception or log
message points at a function or file, but you must work out the condition) to `hard` (the
telemetry shows a symptom and little else).

| Entry | Difficulty | What you see |
| --- | --- | --- |
| `audit-sample` | easy | Failures at a steady rhythm, each with a stack trace. |
| `quote-cache-key` | medium | Failures that all share one property of the request. |
| `seat-limit-edge` | medium | Failures whose message shows two equal numbers, one of them a limit. |
| `month-end-expiry` | medium | Short runs of failures with dates in the message, then a long calm. |
| `stale-promo-price` | medium | Short bursts of failures with two prices in the message, ending on their own. |
| `retry-double-hold` | hard | No failures at all: some requests are slower and do something twice. |
| `fee-rounding` | hard | Failures with two numbers in the message that differ by a cent. |
| `seat-leak-upgrade` | hard | Healthy at first, then failures for one kind of request that grow until a restart. |

To check entries offline, from `app/`:

```sh
node scripts/bank.mjs verify                     # every entry
node scripts/bank.mjs verify --id <id> --zips both --out ../dist-bank
node scripts/bank.mjs build --id <id> --stage fault --out ../dist-bank --version 9.9.9
```

`verify` extracts the base release with `git archive`, applies the fault, checks that
the existing tests still pass, that exactly the listed cases fail, and that the
culprit line is where the metadata says. It then applies the fix, checks that the
whole suite passes, and builds the zip with `package.mjs` (it also checks the file
list). `app/test/bank.test.js` runs it for every entry on each `npm test`, and also
runs the publish, reveal, publish-fix and compare flow against a local bare
repository. The tests build on the `v1.2.0` tag: in a shallow clone, run
`git fetch --tags --unshallow`, or they skip (CI sets `REQUIRE_BANK_BASE=1`, so
a missing tag fails there).

To add an entry, copy an existing folder, change the patches against a clean
`v1.2.0`, write the cases, and run `verify --id <id>` until it is `ok`. Keep text free
of em dashes and of real identifiers.

## Commands for the SRE repo's scripts

Run these from a clone of this repository after `git fetch --tags` and
`npm ci --ignore-scripts` in `app/`.

| Need | Command |
| --- | --- |
| Publish a random bank build | `node app/scripts/bank.mjs publish --json` |
| Rehearse with a fixed choice | `node app/scripts/bank.mjs publish --seed <text> --json` |
| Publish one level only | `node app/scripts/bank.mjs publish --difficulty medium --json` |
| Preview without pushing | `node app/scripts/bank.mjs publish --dry-run --json` |
| Zip URL of any tag | `node app/scripts/bank.mjs url --tag <tag>` |
| Reveal | `node app/scripts/bank.mjs reveal --run <N>` |
| Prove: fail then pass | `node app/scripts/bank.mjs compare --bad v2.<N>.0 --fix <ref> --tests-from fix --remote origin --json` |
| Tag the fix release | `node app/scripts/bank.mjs publish-fix --run <N>` |
| Tag a mainline or rollback fix release | `node app/scripts/bank.mjs release --version <x.y.z> --remote origin --json` |
| Test locally | `cd app && npm test && npm run check` |

Exit code 0 means success; any other code means the command failed and printed why.

## What you cannot check offline

- That GitHub Actions publishes the zip for a pushed bank or release tag. The release workflow
  is the one that already publishes `v1.1.0` to `v1.3.0`; the tests prove the commit
  it builds from is valid, and the push itself is only tested against a local
  repository.
- How the order store behaves against a real storage account and a real private
  endpoint. The tests use a fetch double and cover each failure kind.
- How Application Insights displays the dependency and exception properties.
  `trackDependency` is a standard SDK call, and the handler never lets a telemetry
  failure change a response.
