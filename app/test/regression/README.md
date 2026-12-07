# Regression tests

This folder is where you add a regression test for an incident. `npm test` runs
every `*.test.js` file here along with the rest of `app/test`, so continuous
integration runs your test on every pull request, including a pull request that
Copilot opens.

## Add a test for an incident

1. Create `app/test/regression/<short-incident-name>.test.js`. Use the incident's
   own words for the name, for example `quote-cache-key.test.js`.
2. Drive the real handler, the way `example.test.js` does, and assert the behaviour
   the incident broke. Write each case so it fails on the build that has the
   incident and passes on the fix.
3. Keep the test offline and deterministic: no network, no real clock or random
   values, no waiting for traffic. Use counters and injected doubles instead.
4. Run it from `app/` with `node --test test/regression/<name>.test.js`, then run
   `npm test` for the whole suite.

A pull request that adds the test and the fix together shows the proof: the test
fails when you run it against the build with the incident (copy the file onto that
build) and passes with the fix. `node scripts/bank.mjs compare` does that run for
two builds; `docs/scenario-lanes.md` explains it.

## Rules

- One file per incident. Do not edit another incident's file.
- Leave `example.test.js` alone; it checks that this folder stays wired into
  `npm test`.
- Do not put secrets, real identifiers or real customer data in a test.
