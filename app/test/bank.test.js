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
const { execFileSync, spawnSync } = require('node:child_process');
const {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync: removePath, statSync, symlinkSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

// Git's background work (auto gc, maintenance, receive-pack's gc) can write into a temp repo
// while a test removes it, which fails with ENOTEMPTY. Turn it off for every git this file
// starts, including the ones the scripts under test start, and retry the removal.
const GIT_QUIET = [['gc.auto', '0'], ['gc.autoDetach', 'false'], ['maintenance.auto', 'false'], ['receive.autogc', 'false']];
process.env.GIT_CONFIG_COUNT = String(GIT_QUIET.length);
GIT_QUIET.forEach(([key, value], i) => {
  process.env[`GIT_CONFIG_KEY_${i}`] = key;
  process.env[`GIT_CONFIG_VALUE_${i}`] = value;
});
const rmSync = (dir, options) => removePath(dir, { ...options, maxRetries: 5, retryDelay: 100 });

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
  const { loadBank, DEFAULT_BASE, DIFFICULTIES } = await bank();
  const entries = loadBank();
  assert.ok(entries.length >= 8 && entries.length <= 12, 'the bank has 8 to 12 entries');
  assert.deepEqual(new Set(entries.map((entry) => entry.id)).size, entries.length);
  for (const level of DIFFICULTIES) {
    assert.ok(entries.some((entry) => entry.meta.difficulty.label === level), `the bank has a ${level} entry`);
  }
  assert.ok(entries.filter((entry) => entry.meta.difficulty.label === 'medium').length >= 4, 'at least four medium entries');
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

test('the picker narrows by difficulty, composes with exclude and fails clearly', async () => {
  const { loadBank, pick, choose, commitmentFor, DIFFICULTIES } = await bank();
  const entries = loadBank();
  const idsAt = (level) => entries.filter((entry) => entry.meta.difficulty.label === level).map((entry) => entry.id);
  for (const level of DIFFICULTIES) {
    const seen = new Set();
    for (let i = 0; i < 300; i += 1) seen.add(pick(entries, { seed: `level-${i}`, difficulty: level }).id);
    assert.deepEqual([...seen].sort(), idsAt(level).sort(), `${level}: only its entries, and every one of them, can be chosen`);
  }

  const first = pick(entries, { seed: 'rehearsal-2', difficulty: 'medium' });
  assert.deepEqual(pick(entries, { seed: 'rehearsal-2', difficulty: 'medium' }), first, 'seeded and repeatable');
  assert.equal(first.commitment, commitmentFor('rehearsal-2'));
  assert.equal(choose(first.candidates, 'rehearsal-2'), first.id, 'a reveal can re-check the draw');
  assert.deepEqual(first.candidates, idsAt('medium').sort());

  const without = pick(entries, { seed: 'rehearsal-2', difficulty: 'medium', exclude: [first.id] });
  assert.notEqual(without.id, first.id);
  assert.ok(idsAt('medium').includes(without.id));
  assert.deepEqual(pick(entries, { seed: 'rehearsal-2', exclude: [first.id] }).candidates.includes(first.id), false);

  assert.throws(() => pick(entries, { difficulty: 'hard', exclude: idsAt('hard') }), /No bank entry is left at difficulty hard after --exclude/);
  assert.throws(() => pick(entries.filter((entry) => entry.meta.difficulty.label !== 'easy'), { difficulty: 'easy' }),
    /No bank entry is left at difficulty easy/);
  assert.throws(() => pick(entries, { difficulty: 'impossible' }), /--difficulty as easy, medium, hard/);
  assert.throws(() => pick(entries, { difficulty: '' }), /--difficulty/);
});

test('publish --difficulty rejects an unknown level and an empty draw', () => {
  const run = (...args) => spawnSync(process.execPath, [join(__dirname, '..', 'scripts', 'bank.mjs'), 'publish', '--dry-run', ...args],
    { cwd: repoRoot, encoding: 'utf8' });
  const bad = run('--difficulty', 'impossible');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--difficulty as easy, medium, hard/);
  const none = run('--difficulty', 'easy', '--exclude', 'audit-sample');
  assert.equal(none.status, 1);
  assert.match(none.stderr, /No bank entry is left at difficulty easy after --exclude/);
  const missing = run('--difficulty');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--difficulty as easy, medium, hard/);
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
    cwd: fixClone, input: readFileSync(join(entry.dir, 'fix.patch'), 'utf8').replace(/\r\n/g, "\n"),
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

test('publish --difficulty draws from that level and still seals the choice', { skip }, async (t) => {
  const { publish, reveal, loadBank } = await bank();
  Object.assign(process.env, { GIT_AUTHOR_NAME: 'Bank Test', GIT_AUTHOR_EMAIL: 'bank-test@example.test' });
  const work = mkdtempSync(join(tmpdir(), 'bank-level-'));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
  const remote = join(work, 'remote.git');
  const stateDir = join(work, 'state');
  gitOut(['init', '--quiet', '--bare', remote]);

  const result = await publish({ remote, seed: 'level-seed', difficulty: 'medium', stateDir, dryRun: true });
  assert.deepEqual(Object.keys(result).sort(),
    ['base', 'branch', 'commit', 'commitment', 'dryRun', 'remote', 'run', 'tag', 'version', 'zipUrl']);
  for (const entry of loadBank()) assert.equal(JSON.stringify(result).includes(entry.id), false);

  await publish({ remote, seed: 'level-seed', difficulty: 'hard', stateDir });
  assert.equal(reveal({ run: 1, stateDir }).difficulty.label, 'hard');
  await publish({ remote, seed: 'level-seed', difficulty: 'medium', stateDir });
  assert.equal(reveal({ run: 2, stateDir }).difficulty.label, 'medium');
  await assert.rejects(publish({ remote, difficulty: 'impossible', stateDir }), /--difficulty/);
  assert.equal(gitOut(['--git-dir', remote, 'tag', '--list']), 'v2.1.0\nv2.2.0', 'a refused draw pushes nothing');
});

const bare = (dir, args) => gitOut(['--git-dir', dir, ...args]);
const GIT_IDENTITY = { GIT_AUTHOR_NAME: 'Bank Test', GIT_AUTHOR_EMAIL: 'bank-test@example.test' };

// A clone of this checkout with a controlled tag set: only the v1 mainline tags the bank
// builds on, never the bank-run tags (v2.*) that the real origin gains from live runs.
function controlledClone(dest) {
  gitOut(['clone', '--quiet', '--no-tags', repoRoot, dest]);
  gitOut(['fetch', '--quiet', '--no-tags', repoRoot, '+refs/tags/v1.*:refs/tags/v1.*'], dest);
  return dest;
}

test('the run number comes from the remote, not from unrelated tags in the working clone', { skip }, async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'bank-runno-'));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
  const remote = join(work, 'remote.git');
  const clone = controlledClone(join(work, 'clone'));
  gitOut(['init', '--quiet', '--bare', remote]);
  cpSync(join(repoRoot, 'bank'), join(clone, 'bank'), { recursive: true });
  cpSync(join(repoRoot, 'app', 'scripts'), join(clone, 'app', 'scripts'), { recursive: true });
  cpSync(join(repoRoot, 'app', 'test', 'regression'), join(clone, 'app', 'test', 'regression'), { recursive: true });
  symlinkSync(join(repoRoot, 'app', 'node_modules'), join(clone, 'app', 'node_modules'), 'junction');
  // What a CI checkout with fetch-depth 0 holds: bank tags from earlier live runs.
  const base = gitOut(['rev-parse', 'v1.2.0^{commit}'], clone);
  for (const tag of ['v2.1.0', 'v2.2.0', 'v2.7.1']) gitOut(['tag', tag, base], clone);

  const env = { ...process.env, ...GIT_IDENTITY, TICKETING_BANK_STATE: join(work, 'state') };
  const dryRun = () => {
    const result = spawnSync(process.execPath, [join(clone, 'app', 'scripts', 'bank.mjs'), 'publish', '--remote', remote,
      '--seed', 'run-number', '--dry-run', '--json'], { cwd: clone, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual([dryRun().run, dryRun().tag], [1, 'v2.1.0'], 'an empty remote starts at run 1');

  const real = spawnSync(process.execPath, [join(clone, 'app', 'scripts', 'bank.mjs'), 'publish', '--remote', remote,
    '--seed', 'run-number', '--json'], { cwd: clone, env, encoding: 'utf8' });
  assert.equal(real.status, 0, real.stderr + real.stdout);
  assert.equal(JSON.parse(real.stdout).tag, 'v2.1.0', 'a tag already in the clone does not block the push');
  assert.equal(bare(remote, ['tag', '--list']), 'v2.1.0');
  assert.equal(dryRun().tag, 'v2.2.0', 'the next run follows what the remote holds');
  assert.equal(gitOut(['tag', '--list', 'v2.*'], clone), 'v2.1.0\nv2.2.0\nv2.7.1', 'the clone keeps its own tags untouched');
});

test('release tags a mainline version in one command, and never moves a tag', { skip }, async (t) => {
  const { release } = await bank();
  Object.assign(process.env, GIT_IDENTITY);
  const work = mkdtempSync(join(tmpdir(), 'bank-release-'));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
  const remote = join(work, 'remote.git');
  gitOut(['init', '--quiet', '--bare', remote]);
  // A main that reports 7.7.7, so no version here can collide with a real tag in this clone.
  const source = controlledClone(join(work, 'source'));
  const pkgFile = join(source, 'app', 'package.json');
  const pkgText = readFileSync(pkgFile, 'utf8');
  writeFileSync(pkgFile, pkgText.replace(/"version": "[^"]+"/, '"version": "7.7.7"'));
  gitOut(['-c', 'user.name=Bank Test', '-c', 'user.email=bank-test@example.test', 'commit', '--quiet', '-am', 'Seven'], source);
  gitOut(['push', '--quiet', remote, 'HEAD:refs/heads/main'], source);
  const headCommit = gitOut(['rev-parse', 'HEAD'], source);
  const [major, minor, patch] = [7, 7, 7];
  const current = '7.7.7';
  const next = `${major}.${minor}.${patch + 1}`;

  const dry = await release({ version: next, remote, dryRun: true });
  assert.equal(bare(remote, ['tag', '--list']), '', 'a dry run pushes nothing');
  assert.equal(dry.tag, `v${next}`);
  assert.equal(dry.bumped, true);

  const result = await release({ version: next, remote, out: join(work, 'out') });
  assert.equal(result.tag, `v${next}`);
  assert.equal(bare(remote, ['rev-parse', `v${next}^{commit}`]), result.commit);
  assert.equal(bare(remote, ['rev-parse', `${result.commit}~1`]), headCommit, 'one commit on the head of main');
  assert.equal(bare(remote, ['rev-parse', 'main']), headCommit, 'the branch is not pushed');
  assert.equal(JSON.parse(bare(remote, ['show', `v${next}:app/package.json`])).version, next);
  assert.equal(bare(remote, ['log', '-1', '--format=%s', `v${next}`]), `Release ${next}`);
  assert.equal(result.files.length, 6);
  assert.ok(existsSync(join(work, 'out', `ticketing-app-v${next}.zip`)));

  await assert.rejects(release({ version: next, remote }), /already exists/);
  await assert.rejects(release({ version: `${major}.${minor}.${patch}x`, remote }), /x\.y\.z/);
  await assert.rejects(release({ version: `2.${minor}.0`, remote }), /bank lane/);
  if (patch > 0) await assert.rejects(release({ version: `${major}.${minor}.${patch - 1}`, remote }), /newer than/);

  // A version main already reports needs no commit: the head of main is tagged as it is.
  const same = await release({ version: current, remote });
  assert.equal(same.bumped, false);
  assert.equal(bare(remote, ['rev-parse', `v${current}^{commit}`]), headCommit);
});

test('every remote command works from a real clone whose origin is a URL or path', { skip }, async (t) => {
  const { reveal, loadBank } = await bank();
  const work = mkdtempSync(join(tmpdir(), 'bank-clone-'));
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
  const remote = join(work, 'remote.git');
  const stateDir = join(work, 'state');
  const clone = join(work, 'clone');
  gitOut(['init', '--quiet', '--bare', remote]);
  // A real clone: its own origin is the remote, and it holds the v1 tags but none of the bank runs.
  controlledClone(clone);
  gitOut(['remote', 'set-url', 'origin', remote], clone);
  // Run the script and bank under test, which may be newer than the committed ones.
  cpSync(join(repoRoot, 'bank'), join(clone, 'bank'), { recursive: true });
  cpSync(join(repoRoot, 'app', 'scripts'), join(clone, 'app', 'scripts'), { recursive: true });
  cpSync(join(repoRoot, 'app', 'test', 'regression'), join(clone, 'app', 'test', 'regression'), { recursive: true });
  symlinkSync(join(repoRoot, 'app', 'node_modules'), join(clone, 'app', 'node_modules'), 'junction');

  const env = { ...process.env, ...GIT_IDENTITY, TICKETING_BANK_STATE: stateDir };
  const cli = (...args) => spawnSync(process.execPath, [join(clone, 'app', 'scripts', 'bank.mjs'), ...args],
    { cwd: clone, env, encoding: 'utf8' });

  const published = cli('publish', '--remote', 'origin', '--seed', 'clone-seed', '--json');
  assert.equal(published.status, 0, published.stderr);
  const result = JSON.parse(published.stdout);
  assert.equal(result.remote, remote, 'the name origin is resolved to the URL or path it points to');
  assert.equal(bare(remote, ['rev-parse', 'v2.1.0^{commit}']), result.commit, 'pushed to the real origin');
  assert.equal(gitOut(['tag', '--list', 'v2.*'], clone), '', 'nothing lands in the clone itself');
  assert.equal(gitOut(['branch', '--list', 'bank-run/*'], clone), '');

  const entry = loadBank().find((candidate) => candidate.id === reveal({ run: 1, stateDir }).id);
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

  const proof = cli('compare', '--bad', 'v2.1.0', '--fix', 'bank-run/1', '--tests-from', 'fix',
    '--remote', 'origin', '--json');
  assert.equal(proof.status, 0, proof.stdout + proof.stderr);
  const parsed = JSON.parse(proof.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.bad.status, 'failed');
  assert.equal(parsed.fix.status, 'passed');

  const fix = cli('publish-fix', '--run', '1', '--remote', 'origin', '--json');
  assert.equal(fix.status, 0, fix.stderr);
  assert.equal(bare(remote, ['rev-parse', 'v2.1.1^{commit}']), JSON.parse(fix.stdout).commit);
  assert.equal(gitOut(['tag', '--list', 'v2.*'], clone), '', 'still nothing in the clone');

  // Giving the same URL or path directly works too.
  const direct = cli('compare', '--bad', 'v2.1.0', '--fix', 'v2.1.1', '--tests-from', 'fix', '--remote', remote, '--json');
  assert.equal(direct.status, 0, direct.stdout + direct.stderr);
});
