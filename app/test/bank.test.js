'use strict';

// Offline checks of the bug bank. Each entry must fail its tests on the fault and
// pass them on the fix, and the publish flow must work end to end against a local
// bare repository (nothing here touches the network or the real origin).
//
// The checks build on the last good release tag. A shallow clone does not have it:
// run `git fetch --tags --unshallow`. CI sets REQUIRE_BANK_BASE=1 so a missing tag
// fails instead of skipping.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const repoRoot = join(__dirname, '..', '..');
const bank = () => import(pathToFileURL(join(__dirname, '..', 'scripts', 'bank.mjs')).href);
const gitOut = (args, cwd = repoRoot) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Bare repositories need an explicit git dir under the default safe.bareRepository setting.
let bareDir;
const bareOut = (args) => gitOut(['--git-dir', bareDir, ...args]);

function baseMissing() {
  try {
    gitOut(['rev-parse', '--verify', '--quiet', 'v1.2.0^{commit}']);
    return false;
  } catch {
    return !process.env.REQUIRE_BANK_BASE && 'the v1.2.0 tag is not in this clone (git fetch --tags)';
  }
}
const skip = baseMissing();

test('every bank entry has valid metadata and the files a scenario needs', async () => {
  const { loadBank, DEFAULT_BASE } = await bank();
  const entries = loadBank();
  assert.ok(entries.length >= 3 && entries.length <= 5, 'the starter bank has 3 to 5 entries');
  assert.deepEqual(new Set(entries.map((entry) => entry.id)).size, entries.length);
  for (const entry of entries) {
    assert.equal(entry.meta.base, DEFAULT_BASE, `${entry.id} builds on the last good release`);
    assert.ok(entry.reveal.split(/\n\s*\n/).length === 1, `${entry.id} reveal is one paragraph`);
    assert.ok(entry.meta.intermittent.ratePerRequest < 0.5, `${entry.id} is intermittent`);
  }
});

test('the bank text has no em dashes and no identifiers that look real', () => {
  const walk = (dir) => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
  for (const file of walk(join(repoRoot, 'bank'))) {
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes('\u2014'), false, `${file} has an em dash`);
    assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text), false,
      `${file} has a GUID`);
    assert.equal(/@[a-z0-9-]+\.(?:com|net|org)\b/i.test(text), false, `${file} has an email address`);
  }
});

test('the picker is a seeded, repeatable choice that commits to its seed', async () => {
  const { loadBank, pick, choose, commitmentFor } = await bank();
  const entries = loadBank();
  const first = pick(entries, { seed: 'rehearsal-1' });
  assert.deepEqual(pick(entries, { seed: 'rehearsal-1' }), first);
  assert.equal(first.commitment, commitmentFor('rehearsal-1'));
  assert.equal(choose(first.candidates, 'rehearsal-1'), first.id);
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) seen.add(pick(entries, { seed: `seed-${i}` }).id);
  assert.equal(seen.size, entries.length, 'every entry can be chosen');
  const without = pick(entries, { seed: 'rehearsal-1', exclude: [first.id] });
  assert.notEqual(without.id, first.id);
  assert.ok(pick(entries).seed.length >= 32, 'a random seed is used when none is given');
});

test('every bank entry fails on the fault, passes on the fix and builds the default zip',
  { skip, concurrency: true }, async (t) => {
  const { loadBank, verifyEntry } = await bank();
  await Promise.all(loadBank().map((entry) => t.test(entry.id, async () => {
    const report = await verifyEntry(entry);
    assert.deepEqual(report.problems, []);
    assert.equal(report.ok, true);
  })));
});

test('publish, reveal, publish-fix and compare work against a local remote', { skip }, async (t) => {
  const { publish, publishFix, reveal, compare, loadBank, nextRun } = await bank();
  const work = mkdtempSync(join(tmpdir(), 'bank-flow-'));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
  const remote = join(work, 'remote.git');
  const stateDir = join(work, 'state');
  gitOut(['init', '--quiet', '--bare', remote]);
  bareDir = remote;
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: 'Bank Test', GIT_AUTHOR_EMAIL: 'bank-test@example.test',
  });

  const dry = await publish({ remote, seed: 'flow-seed', dryRun: true, stateDir });
  assert.equal(dry.tag, 'v2.1.0');
  assert.equal(gitOut(['ls-remote', remote]), '', 'a dry run pushes nothing');
  assert.equal(existsSync(stateDir), false, 'a dry run saves nothing');

  const result = await publish({ remote, seed: 'flow-seed', stateDir });
  assert.deepEqual([result.run, result.version, result.tag, result.branch],
    [1, '2.1.0', 'v2.1.0', 'bank-run/1']);
  assert.equal(result.commit.length, 40);

  const sealed = loadBank().map((entry) => entry.id);
  for (const id of sealed) {
    assert.equal(JSON.stringify(result).includes(id), false, 'the result does not name an entry');
  }
  const refs = gitOut(['ls-remote', remote]);
  assert.match(refs, /refs\/heads\/bank-run\/1/);
  assert.match(refs, /refs\/tags\/v2\.1\.0/);
  assert.equal(bareOut(['rev-parse', 'v2.1.0^{commit}']), result.commit);
  assert.equal(bareOut(['rev-parse', `${result.commit}~1`]), gitOut(['rev-parse', 'v1.2.0^{commit}']),
    'the release commit sits directly on the last good release');
  const pkg = JSON.parse(bareOut(['show', 'v2.1.0:app/package.json']));
  assert.equal(pkg.version, '2.1.0');
  const tree = bareOut(['ls-tree', '-r', '--name-only', 'v2.1.0']).split('\n');
  assert.ok(tree.includes('app/test/regression/README.md'));
  assert.ok(tree.every((file) => !file.startsWith('bank/')), 'the release carries no bank files');
  assert.equal(await nextRun(remote, stateDir), 2, 'the next run number skips used tags');

  const revealed = await reveal({ run: 1, stateDir });
  const entry = loadBank().find((candidate) => candidate.id === revealed.id);
  assert.equal(bareOut(['log', '-1', '--format=%s', 'v2.1.0']), entry.meta.release.commitMessage);
  assert.equal(revealed.seed, 'flow-seed');

  // Play the part of Copilot: merge the fix and its regression test into the run's branch.
  const fixClone = join(work, 'fix');
  gitOut(['clone', '--quiet', remote, fixClone]);
  gitOut(['checkout', '--quiet', 'bank-run/1'], fixClone);
  execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', '-'], {
    cwd: fixClone, input: readFileSync(join(entry.dir, 'fix.patch'), 'utf8').replace(/\r\n/g, '\n'),
  });
  mkdirSync(join(fixClone, 'app', 'test', 'regression'), { recursive: true });
  copyFileSync(join(entry.dir, 'tests', entry.meta.tests.file),
    join(fixClone, 'app', 'test', 'regression', entry.meta.tests.file));
  gitOut(['add', '-A'], fixClone);
  gitOut(['-c', 'user.name=Bank Test', '-c', 'user.email=bank-test@example.test', 'commit', '--quiet', '-m', 'Fix'], fixClone);
  gitOut(['push', '--quiet', 'origin', 'bank-run/1'], fixClone);

  const fix = await publishFix({ run: 1, remote });
  assert.deepEqual([fix.version, fix.tag], ['2.1.1', 'v2.1.1']);
  assert.equal(JSON.parse(bareOut(['show', 'v2.1.1:app/package.json'])).version, '2.1.1');
  assert.equal(bareOut(['rev-parse', 'v2.1.1^{commit}']), fix.commit);
  await assert.rejects(publishFix({ run: 1, remote }), /already reports 2\.1\.1/);

  const proof = await compare({
    bad: 'v2.1.0', fix: 'v2.1.1', tests: join(entry.dir, 'tests'), remote,
  });
  assert.equal(proof.ok, true, JSON.stringify(proof));
  assert.equal(proof.bad.status, 'failed');
  assert.equal(proof.fix.status, 'passed');

  // The same proof, taking the tests from the branch head, as for a Copilot pull request.
  const fromBranch = await compare({ bad: 'v2.1.0', fix: 'bank-run/1', testsFrom: 'fix', remote });
  assert.equal(fromBranch.ok, true, JSON.stringify(fromBranch));
  assert.deepEqual(fromBranch.fix.failed, []);
  assert.ok(fromBranch.bad.failed.length > 0);
});
