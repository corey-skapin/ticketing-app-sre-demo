// Bug bank tooling. A bank entry is a fault patch and a fix patch against the last
// good release, plus the tests that fail on the fault and pass on the fix. This
// script checks entries offline, builds their zips the way package.mjs does, and
// publishes a randomly chosen entry as a release build without showing which one.
//
//   node scripts/bank.mjs <command> [options]     (run from app/)
//
// Commands: list, verify, build, publish, reveal, publish-fix, release, compare, url.
// docs/scenario-lanes.md describes every command.

import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { unzipSync } from 'fflate';

const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(appRoot, '..');
const bankRoot = join(repoRoot, 'bank');

export const DEFAULT_BASE = 'v1.2.0';
export const DEFAULT_ZIP_FILES = [
  'package.json', 'public/app.js', 'public/index.html', 'public/styles.css',
  'server.js', 'server.js.map',
];
export const BLIND_MAJOR = 2;
export const DIFFICULTIES = ['easy', 'medium', 'hard'];
const REGRESSION_DIR = join('app', 'test', 'regression');

export class BankError extends Error {}

function git(args, { cwd = repoRoot, input, buffer = false } = {}) {
  try {
    const out = execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'gc.auto=0',
      '-c', 'gc.autoDetach=false', '-c', 'maintenance.auto=false', ...args], {
      cwd, input, encoding: buffer ? 'buffer' : 'utf8', maxBuffer: 1 << 28,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return buffer ? out : out.trim();
  } catch (error) {
    const detail = String(error.stderr || error.message).trim();
    throw new BankError(`git ${args[0]} failed: ${detail}`);
  }
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const lf = (text) => text.replace(/\r\n/g, '\n');

// ---------------------------------------------------------------- bank format

const REQUIRED_FILES = ['meta.json', 'fault.patch', 'fix.patch', 'reveal.md'];

export function validateMeta(meta, dirName) {
  const problems = [];
  const need = (condition, message) => { if (!condition) problems.push(message); };
  const text = (value) => typeof value === 'string' && value.trim().length > 0;
  need(meta && typeof meta === 'object', 'meta.json must be an object');
  if (problems.length) return problems;
  need(/^[a-z0-9][a-z0-9-]*$/.test(meta.id || ''), 'id must be lowercase letters, digits and hyphens');
  need(meta.id === dirName, `id must equal the folder name (${dirName})`);
  need(text(meta.title), 'title is required');
  need(/^v\d+\.\d+\.\d+$/.test(meta.base || ''), 'base must be a release tag such as v1.2.0');
  need(Number.isInteger(meta.difficulty?.level) && meta.difficulty.level >= 1 && meta.difficulty.level <= 5,
    'difficulty.level must be an integer from 1 to 5');
  need(DIFFICULTIES.includes(meta.difficulty?.label), `difficulty.label must be ${DIFFICULTIES.join(', ')}`);
  need(text(meta.symptom), 'symptom is required');
  need(text(meta.intermittent?.trigger), 'intermittent.trigger is required');
  need(typeof meta.intermittent?.ratePerRequest === 'number'
    && meta.intermittent.ratePerRequest > 0 && meta.intermittent.ratePerRequest < 1,
  'intermittent.ratePerRequest must be a number between 0 and 1');
  need(text(meta.intermittent?.firstOccurrence), 'intermittent.firstOccurrence is required');
  need(meta.intermittent?.deterministic === true, 'intermittent.deterministic must be true');
  need(typeof meta.intermittent?.needsParallelTraffic === 'boolean',
    'intermittent.needsParallelTraffic must be true or false');
  need(text(meta.appInsights?.where), 'appInsights.where is required');
  need(Array.isArray(meta.appInsights?.signals) && meta.appInsights.signals.length > 0
    && meta.appInsights.signals.every(text), 'appInsights.signals must list at least one signal');
  need(text(meta.culprit?.file) && Number.isInteger(meta.culprit?.line) && meta.culprit.line > 0
    && text(meta.culprit?.contains), 'culprit needs file, line and contains');
  need(text(meta.release?.commitMessage), 'release.commitMessage is required');
  need(text(meta.tests?.file) && /\.test\.js$/.test(meta.tests.file), 'tests.file must be a .test.js file');
  need(Array.isArray(meta.tests?.failOnFault) && meta.tests.failOnFault.length > 0,
    'tests.failOnFault must name at least one test');
  need(Array.isArray(meta.tests?.passOnFault), 'tests.passOnFault must be a list');
  return problems;
}

export function loadBank(root = bankRoot) {
  if (!existsSync(root)) return [];
  const entries = [];
  for (const name of readdirSync(root).sort()) {
    const dir = join(root, name);
    if (name.startsWith('_') || !statSync(dir).isDirectory()) continue;
    const problems = [];
    for (const file of REQUIRED_FILES) {
      if (!existsSync(join(dir, file))) problems.push(`missing ${file}`);
    }
    let meta;
    if (!problems.length) {
      try {
        meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
        problems.push(...validateMeta(meta, name));
        if (!existsSync(join(dir, 'tests', meta.tests?.file || ''))) problems.push('missing the tests file');
      } catch (error) {
        problems.push(`meta.json is not valid JSON: ${error.message}`);
      }
    }
    if (problems.length) throw new BankError(`Bank entry ${name} is invalid: ${problems.join('; ')}`);
    entries.push({ id: name, dir, meta, reveal: readFileSync(join(dir, 'reveal.md'), 'utf8').trim() });
  }
  return entries;
}

// ------------------------------------------------------------ working trees

// git archive must not apply this machine's autocrlf, or patches stop matching.
function extractRef(ref, dest, cwd = repoRoot) {
  const archive = git(['archive', '--format=zip', ref], { cwd, buffer: true });
  for (const [name, content] of Object.entries(unzipSync(new Uint8Array(archive)))) {
    if (name.endsWith('/')) continue;
    mkdirSync(dirname(join(dest, name)), { recursive: true });
    writeFileSync(join(dest, name), content);
  }
}

function requireRef(ref, cwd = repoRoot) {
  try {
    return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd });
  } catch {
    throw new BankError(`The base ${ref} is not in this clone. Run: git fetch --tags`);
  }
}

function linkModules(tree) {
  const modules = join(appRoot, 'node_modules');
  if (!existsSync(modules)) throw new BankError('Install dependencies first: cd app && npm ci --ignore-scripts');
  symlinkSync(modules, join(tree, 'app', 'node_modules'), 'junction');
}

function applyPatch(tree, patchFile) {
  git(['apply', '--whitespace=nowarn', '-'], { cwd: tree, input: lf(readFileSync(patchFile, 'utf8')) });
}

function installTests(tree, source, skipNames = []) {
  const target = join(tree, REGRESSION_DIR);
  mkdirSync(target, { recursive: true });
  const files = statSync(source).isDirectory()
    ? readdirSync(source).filter((name) => name.endsWith('.test.js') && !skipNames.includes(name))
      .map((name) => join(source, name))
    : [source];
  for (const file of files) {
    if (resolve(file) !== resolve(target, basename(file))) copyFileSync(file, join(target, basename(file)));
  }
  return files.map((file) => join('test', 'regression', basename(file)));
}

export function parseTap(output) {
  const results = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^(not ok|ok) \d+ - (.+?)(?: # (?:SKIP|TODO).*)?$/.exec(line);
    if (match) results.push({ name: match[2], ok: match[1] === 'ok' });
  }
  return results;
}

function runNode(args, { cwd, env }) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolveRun({ status: 1, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (status) => resolveRun({ status, stdout, stderr }));
  });
}

async function runTests(tree, files = []) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // A nested runner must not inherit the parent's test context.
  const result = await runNode(['--test', '--test-reporter=tap', ...files], { cwd: join(tree, 'app'), env });
  return { status: result.status, tests: parseTap(result.stdout), output: `${result.stdout}${result.stderr}` };
}

function existingTestFiles(tree) {
  return readdirSync(join(tree, 'app', 'test')).filter((name) => name.endsWith('.test.js'))
    .map((name) => join('test', name));
}

async function buildZip(tree, { version, releaseSha = 'bank000' } = {}) {
  if (version) bumpVersion(tree, version);
  const result = await runNode([join('scripts', 'package.mjs')], {
    cwd: join(tree, 'app'), env: { ...process.env, RELEASE_SHA: releaseSha },
  });
  if (result.status !== 0) throw new BankError(`package.mjs failed: ${result.stderr || result.stdout}`);
  const { version: built } = JSON.parse(readFileSync(join(tree, 'app', 'package.json'), 'utf8'));
  const bytes = readFileSync(join(tree, 'app', 'dist', `ticketing-app-v${built}.zip`));
  return { bytes, files: Object.keys(unzipSync(new Uint8Array(bytes))).sort(), sha256: sha256(bytes), version: built };
}

function bumpVersion(tree, version) {
  const pkgFile = join(tree, 'app', 'package.json');
  const lockFile = join(tree, 'app', 'package-lock.json');
  const pkg = readFileSync(pkgFile, 'utf8');
  const old = JSON.parse(pkg).version;
  const swap = (text, count) => {
    let seen = 0;
    return text.replace(new RegExp(`"version": "${old.replace(/\./g, '\\.')}"`, 'g'),
      (match) => (++seen <= count ? `"version": "${version}"` : match));
  };
  writeFileSync(pkgFile, swap(pkg, 1));
  if (existsSync(lockFile)) writeFileSync(lockFile, swap(readFileSync(lockFile, 'utf8'), 2));
}

async function withTempDir(prefix, callback, { keep = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await callback(dir);
  } finally {
    if (!keep) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// -------------------------------------------------------------- verification

// Proves the entry: the fault passes the existing tests but fails exactly the listed
// regression tests, and the fix passes everything. Returns the problems found.
// zips: 'fault' builds the zip that ships (default), 'both' also builds the fixed one, 'none' skips packaging.
export async function verifyEntry(entry, { base = entry.meta.base, outDir, keep = false, zips: zipMode = 'fault' } = {}) {
  requireRef(base);
  const problems = [];
  const zips = {};
  await withTempDir(`bank-verify-${entry.id}-`, async (tree) => {
    extractRef(base, tree);
    linkModules(tree);
    applyPatch(tree, join(entry.dir, 'fault.patch'));

    const { file, line, contains } = entry.meta.culprit;
    const culpritLine = (readFileSync(join(tree, file), 'utf8').split('\n')[line - 1] || '');
    if (!culpritLine.includes(contains)) {
      problems.push(`culprit ${file}:${line} does not contain "${contains}" on the faulty build`);
    }

    const existing = existingTestFiles(tree);
    const faultyExisting = await runTests(tree, existing);
    if (faultyExisting.status !== 0) problems.push('the faulty build fails the existing tests');

    const [testFile] = installTests(tree, join(entry.dir, 'tests', entry.meta.tests.file));
    const faulty = await runTests(tree, [testFile]);
    const failed = faulty.tests.filter((t) => !t.ok).map((t) => t.name).sort();
    const passed = faulty.tests.filter((t) => t.ok).map((t) => t.name).sort();
    const same = (a, b) => JSON.stringify(a) === JSON.stringify([...b].sort());
    if (!same(failed, entry.meta.tests.failOnFault)) {
      problems.push(`on the fault the failing tests were ${JSON.stringify(failed)}, expected ${JSON.stringify(entry.meta.tests.failOnFault)}`);
    }
    if (!same(passed, entry.meta.tests.passOnFault)) {
      problems.push(`on the fault the passing tests were ${JSON.stringify(passed)}, expected ${JSON.stringify(entry.meta.tests.passOnFault)}`);
    }
    if (zipMode !== 'none') zips.fault = await buildZip(tree);

    applyPatch(tree, join(entry.dir, 'fix.patch'));
    const fixed = await runTests(tree);
    if (fixed.status !== 0) {
      problems.push(`the fixed build fails its tests: ${fixed.tests.filter((t) => !t.ok).map((t) => t.name).join(', ') || 'see output'}`);
    }
    const regression = new Set([...entry.meta.tests.failOnFault, ...entry.meta.tests.passOnFault]);
    const fixedNames = new Set(fixed.tests.filter((t) => t.ok).map((t) => t.name));
    for (const name of regression) {
      if (!fixedNames.has(name)) problems.push(`the test "${name}" did not pass on the fixed build`);
    }
    if (zipMode === 'both') zips.fix = await buildZip(tree);

    for (const [stage, zip] of Object.entries(zips)) {
      if (JSON.stringify(zip.files) !== JSON.stringify(DEFAULT_ZIP_FILES)) {
        problems.push(`the ${stage} zip holds ${JSON.stringify(zip.files)}, expected ${JSON.stringify(DEFAULT_ZIP_FILES)}`);
      }
    }
    if (zips.fault && zips.fix && zips.fault.sha256 === zips.fix.sha256) problems.push('the fault and fix zips are identical');
    if (outDir) {
      mkdirSync(outDir, { recursive: true });
      for (const [stage, zip] of Object.entries(zips)) {
        writeFileSync(join(outDir, `${entry.id}-${stage}.zip`), zip.bytes);
      }
    }
  }, { keep });
  return { id: entry.id, ok: problems.length === 0, problems, zips: Object.fromEntries(
    Object.entries(zips).map(([stage, zip]) => [stage, { sha256: zip.sha256, files: zip.files }])) };
}

export async function buildEntry(entry, { stage = 'fault', out, version, base = entry.meta.base }) {
  requireRef(base);
  return withTempDir(`bank-build-${entry.id}-`, async (tree) => {
    extractRef(base, tree);
    linkModules(tree);
    applyPatch(tree, join(entry.dir, 'fault.patch'));
    if (stage === 'fix') applyPatch(tree, join(entry.dir, 'fix.patch'));
    const zip = await buildZip(tree, { version });
    mkdirSync(out, { recursive: true });
    const file = join(out, `ticketing-app-v${zip.version}.zip`);
    writeFileSync(file, zip.bytes);
    return { file, version: zip.version, sha256: zip.sha256, files: zip.files };
  });
}

// ------------------------------------------------------------------- picking

export function choose(ids, seed) {
  const sorted = [...ids].sort();
  if (!sorted.length) throw new BankError('There is no bank entry to choose from.');
  return sorted[createHash('sha256').update(`${seed}\n${sorted.join(',')}`).digest().readUInt32BE(0) % sorted.length];
}

export const commitmentFor = (seed) => sha256(`commit\n${seed}`);

// difficulty narrows the draw to the entries with that label before --exclude is applied.
export function pick(entries, { seed = randomBytes(16).toString('hex'), exclude = [], difficulty } = {}) {
  if (difficulty !== undefined && !DIFFICULTIES.includes(difficulty)) {
    throw new BankError(`Give --difficulty as ${DIFFICULTIES.join(', ')}.`);
  }
  const pool = difficulty ? entries.filter((entry) => entry.meta.difficulty.label === difficulty) : entries;
  const candidates = pool.map((entry) => entry.id).filter((id) => !exclude.includes(id));
  if (difficulty && !candidates.length) {
    throw new BankError(`No bank entry is left at difficulty ${difficulty}${exclude.length ? ' after --exclude' : ''}.`);
  }
  return { id: choose(candidates, seed), seed, commitment: commitmentFor(seed), candidates: candidates.sort() };
}

// ---------------------------------------------------------- run state / tags

export function stateDirFor(options = {}) {
  return resolve(options.stateDir || process.env.TICKETING_BANK_STATE || join(homedir(), '.ticketing-app-bank'));
}

function readRun(stateDir, run) {
  const file = join(stateDir, `run-${run}.json`);
  if (!existsSync(file)) throw new BankError(`No saved run ${run} in ${stateDir}.`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

function writeRun(stateDir, state) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, `run-${state.run}.json`), `${JSON.stringify(state, null, 2)}\n`);
}

// Work happens in temporary clones whose own "origin" is this clone, so a remote given by
// name (or defaulted to origin) must be turned into the URL or path it points to here.
export function resolveRemote(remote) {
  const given = remote || 'origin';
  if (/^[\w.-]+$/.test(given)) {
    let url;
    try {
      url = git(['remote', 'get-url', given]);
    } catch {
      url = undefined;
    }
    if (url) return existsSync(resolve(repoRoot, url)) ? resolve(repoRoot, url) : url;
  }
  if (existsSync(resolve(given))) return resolve(given);
  if (!remote) throw new BankError('This clone has no origin remote. Pass --remote <url-or-path>.');
  return given;
}

// The run number comes from the remote being published to and the saved run state, never from
// the tags of the clone this runs in: a clone also holds tags fetched from the real origin.
export function nextRun(remote, stateDir) {
  const used = new Set();
  const scan = (text) => {
    for (const match of text.matchAll(new RegExp(`(?:refs/tags/)?v${BLIND_MAJOR}\\.(\\d+)\\.\\d+\\s*$`, 'gm'))) {
      used.add(Number(match[1]));
    }
  };
  scan(git(['ls-remote', '--tags', remote]));
  if (existsSync(stateDir)) {
    for (const name of readdirSync(stateDir)) {
      const match = /^run-(\d+)\.json$/.exec(name);
      if (match) used.add(Number(match[1]));
    }
  }
  return Math.max(0, ...used) + 1;
}

export function zipUrlFor(remote, tag) {
  const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(remote);
  return match ? `https://github.com/${match[1]}/${match[2]}/releases/download/${tag}/ticketing-app-${tag}.zip` : null;
}

function identity() {
  const configured = (key) => { try { return git(['config', key]); } catch { return ''; } };
  const name = process.env.GIT_AUTHOR_NAME || configured('user.name');
  const email = process.env.GIT_AUTHOR_EMAIL || configured('user.email');
  if (!name || !email) throw new BankError('Set git user.name and user.email so the release commit has an author.');
  return ['-c', `user.name=${name}`, '-c', `user.email=${email}`];
}

// The work clone starts with no tags, so a tag the script creates cannot collide with one this
// clone fetched from the real origin. Name the tags it needs, or 'all'.
function cloneForWork(dir, { tags = [] } = {}) {
  git(['clone', '--quiet', '--no-checkout', '--no-tags', repoRoot, dir]);
  git(['config', 'core.autocrlf', 'false'], { cwd: dir });
  const wanted = tags === 'all' ? ['*'] : tags.filter((tag) => {
    try {
      git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]);
      return true;
    } catch {
      return false;
    }
  });
  for (const tag of wanted) git(['fetch', '--quiet', '--no-tags', repoRoot, `+refs/tags/${tag}:refs/tags/${tag}`], { cwd: dir });
  return dir;
}

// -------------------------------------------------------------------- publish

// Chooses an entry, commits its fault on top of the good release and pushes a branch
// and a tag. The release workflow builds and publishes the zip from the tag. Nothing
// printed or stored in the repository says which entry was chosen.
export async function publish({ remote, seed, exclude = [], difficulty, base = DEFAULT_BASE, dryRun = false, stateDir } = {}) {
  const entries = loadBank();
  const chosen = pick(entries, { seed, exclude, difficulty });
  const target = resolveRemote(remote);
  const dir = stateDirFor({ stateDir });
  requireRef(base);
  const entry = entries.find((candidate) => candidate.id === chosen.id);
  const run = nextRun(target, dir);
  const version = `${BLIND_MAJOR}.${run}.0`;
  const tag = `v${version}`;
  const branch = `bank-run/${run}`;
  const author = identity();

  return withTempDir('bank-publish-', async (work) => {
    const clone = cloneForWork(join(work, 'repo'), { tags: [base] });
    git(['checkout', '-q', '-b', branch, base], { cwd: clone });
    applyPatch(clone, join(entry.dir, 'fault.patch'));
    bumpVersion(clone, version);
    const scaffoldDir = join(appRoot, 'test', 'regression');
    for (const name of ['README.md', 'example.test.js']) {
      if (!existsSync(join(scaffoldDir, name))) continue;
      mkdirSync(join(clone, REGRESSION_DIR), { recursive: true });
      copyFileSync(join(scaffoldDir, name), join(clone, REGRESSION_DIR, name));
    }
    git(['add', '-A'], { cwd: clone });
    git([...author, 'commit', '-q', '-m', entry.meta.release.commitMessage], { cwd: clone });
    const commit = git(['rev-parse', 'HEAD'], { cwd: clone });
    const result = {
      run, version, tag, branch, commit, base, remote: target, commitment: chosen.commitment,
      zipUrl: zipUrlFor(target, tag), dryRun,
    };
    if (dryRun) return result;

    writeRun(dir, { ...result, id: entry.id, seed: chosen.seed, candidates: chosen.candidates,
      createdAt: new Date().toISOString(), pushed: false });
    git(['tag', tag], { cwd: clone });
    git(['push', '--quiet', target, `refs/heads/${branch}:refs/heads/${branch}`, `refs/tags/${tag}:refs/tags/${tag}`],
      { cwd: clone });
    writeRun(dir, { ...readRun(dir, run), pushed: true });
    return result;
  });
}

// Tags the head of a run's branch as its fix release, once the fix has been merged there.
export async function publishFix({ run, remote, stateDir, dryRun = false } = {}) {
  if (!Number.isInteger(run) || run < 1) throw new BankError('Give the run number with --run.');
  const target = resolveRemote(remote);
  const branch = `bank-run/${run}`;
  const version = `${BLIND_MAJOR}.${run}.1`;
  const tag = `v${version}`;
  const author = identity();
  return withTempDir('bank-fix-', async (work) => {
    const clone = cloneForWork(join(work, 'repo'));
    git(['fetch', '--quiet', target, `refs/heads/${branch}:refs/heads/${branch}`], { cwd: clone });
    git(['checkout', '-q', branch], { cwd: clone });
    const current = JSON.parse(readFileSync(join(clone, 'app', 'package.json'), 'utf8')).version;
    if (current === version) throw new BankError(`${branch} already reports ${version}.`);
    bumpVersion(clone, version);
    git(['add', '-A'], { cwd: clone });
    git([...author, 'commit', '-q', '-m', `Release ${version}`], { cwd: clone });
    const commit = git(['rev-parse', 'HEAD'], { cwd: clone });
    const result = { run, version, tag, branch, commit, remote: target, zipUrl: zipUrlFor(target, tag), dryRun };
    if (dryRun) return result;
    git(['tag', tag], { cwd: clone });
    git(['push', '--quiet', target, `refs/heads/${branch}:refs/heads/${branch}`, `refs/tags/${tag}:refs/tags/${tag}`],
      { cwd: clone });
    return result;
  });
}

const compareVersions = (a, b) => {
  const [x, y] = [a, b].map((text) => text.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

// Tags a mainline release in one step, for the rollback lane: takes the head of a branch
// (main by default), bumps app/package.json when it does not already report the version,
// checks that the package builds, tags the result and pushes the tag only. The branch is
// never pushed, and an existing tag is never moved. The release workflow publishes the zip.
export async function release({ version, ref = 'main', remote, out, dryRun = false } = {}) {
  if (!/^\d+\.\d+\.\d+$/.test(version || '')) throw new BankError('Give --version as x.y.z, for example 1.3.1.');
  if (Number(version.split('.')[0]) === BLIND_MAJOR) {
    throw new BankError(`Major version ${BLIND_MAJOR} is the bank lane; use publish and publish-fix for it.`);
  }
  const target = resolveRemote(remote);
  const tag = `v${version}`;
  const author = identity();
  const taken = git(['ls-remote', '--tags', target, `refs/tags/${tag}`]) || git(['tag', '--list', tag]);
  if (taken) throw new BankError(`The tag ${tag} already exists. Tags are never moved; choose the next version.`);

  return withTempDir('bank-release-', async (work) => {
    const clone = cloneForWork(join(work, 'repo'));
    git(['fetch', '--quiet', target, `+${ref}:refs/bankrelease/source`], { cwd: clone });
    git(['checkout', '-q', '--detach', 'refs/bankrelease/source'], { cwd: clone });
    const current = JSON.parse(readFileSync(join(clone, 'app', 'package.json'), 'utf8')).version;
    if (compareVersions(version, current) < 0) {
      throw new BankError(`${ref} already reports ${current}, which is newer than ${version}.`);
    }
    if (current !== version) {
      bumpVersion(clone, version);
      git(['add', '-A'], { cwd: clone });
      git([...author, 'commit', '-q', '-m', `Release ${version}`], { cwd: clone });
    }
    const commit = git(['rev-parse', 'HEAD'], { cwd: clone });
    linkModules(clone);
    const zip = await buildZip(clone, { releaseSha: commit.slice(0, 7) });
    if (JSON.stringify(zip.files) !== JSON.stringify(DEFAULT_ZIP_FILES)) {
      throw new BankError(`The package holds ${JSON.stringify(zip.files)}, expected ${JSON.stringify(DEFAULT_ZIP_FILES)}.`);
    }
    if (out) {
      mkdirSync(resolve(out), { recursive: true });
      writeFileSync(join(resolve(out), `ticketing-app-${tag}.zip`), zip.bytes);
    }
    const result = {
      version, tag, ref, commit, remote: target, bumped: current !== version,
      zipUrl: zipUrlFor(target, tag), zipSha256: zip.sha256, files: zip.files, dryRun,
    };
    if (dryRun) return result;
    git(['tag', tag], { cwd: clone });
    git(['push', '--quiet', target, `refs/tags/${tag}:refs/tags/${tag}`], { cwd: clone });
    return result;
  });
}

export function reveal({ run, stateDir }) {
  const state = readRun(stateDirFor({ stateDir }), run);
  if (commitmentFor(state.seed) !== state.commitment) throw new BankError('The saved seed does not match its commitment.');
  if (choose(state.candidates, state.seed) !== state.id) throw new BankError('The saved choice does not follow from the seed.');
  const entry = loadBank().find((candidate) => candidate.id === state.id);
  if (!entry) throw new BankError(`Bank entry ${state.id} is no longer in the bank.`);
  return {
    run, id: entry.id, title: entry.meta.title, difficulty: entry.meta.difficulty,
    culprit: entry.meta.culprit, symptom: entry.meta.symptom, reveal: entry.reveal,
    seed: state.seed, commitment: state.commitment, tag: state.tag,
  };
}

// Runs regression tests (for example the ones in a Copilot pull request) against two builds.
// A ref can be a tag, a branch or a pull request head such as refs/pull/12/head; refs the
// clone does not have are fetched from the remote. With testsFrom, the tests are the
// incident files in that side's app/test/regression folder, copied onto the other side.
export async function compare({ bad, fix, tests, testsFrom, remote }) {
  if (!bad || !fix) throw new BankError('Give --bad and --fix.');
  if (!tests && !['bad', 'fix'].includes(testsFrom)) {
    throw new BankError('Give --tests, or --tests-from bad|fix to take them from one of the builds.');
  }
  const testsPath = tests ? resolve(tests) : undefined;
  if (testsPath && !existsSync(testsPath)) throw new BankError(`Tests not found: ${testsPath}`);
  return withTempDir('bank-compare-', async (work) => {
    const clone = cloneForWork(join(work, 'repo'), { tags: 'all' });
    const target = remote ? resolveRemote(remote) : undefined;
    if (target) git(['fetch', '--quiet', target, '+refs/tags/*:refs/tags/*'], { cwd: clone });
    const trees = {};
    const refs = { bad, fix };
    for (const label of ['bad', 'fix']) {
      let ref = refs[label];
      try {
        requireRef(ref, clone);
      } catch (error) {
        if (!target) throw error;
        git(['fetch', '--quiet', target, `+${ref}:refs/bankcompare/${label}`], { cwd: clone });
        ref = `refs/bankcompare/${label}`;
      }
      trees[label] = join(work, label);
      extractRef(ref, trees[label], clone);
      linkModules(trees[label]);
    }
    const source = testsPath || join(trees[testsFrom], REGRESSION_DIR);
    const skipNames = testsPath ? [] : ['example.test.js'];
    const out = {};
    for (const label of ['bad', 'fix']) {
      const files = installTests(trees[label], source, skipNames);
      if (!files.length) throw new BankError('There are no regression tests to run.');
      const run = await runTests(trees[label], files);
      out[label] = {
        ref: refs[label], status: run.status === 0 ? 'passed' : 'failed',
        passed: run.tests.filter((t) => t.ok).map((t) => t.name),
        failed: run.tests.filter((t) => !t.ok).map((t) => t.name),
      };
    }
    out.ok = out.bad.status === 'failed' && out.fix.status === 'passed';
    return out;
  });
}

// ------------------------------------------------------------------------ CLI

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) { args._.push(argv[i]); continue; }
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else { args[key] = next; i += 1; }
  }
  return args;
}

const emit = (args, value, human) => console.log(args.json ? JSON.stringify(value, null, 2) : human(value));

async function main(argv) {
  const args = parseArgs(argv);
  const [command] = args._;
  const entryFor = (id) => {
    const entry = loadBank().find((candidate) => candidate.id === id);
    if (!entry) throw new BankError(`No bank entry named ${id}.`);
    return entry;
  };
  const runNumber = args.run === undefined ? undefined : Number(args.run);
  const exclude = typeof args.exclude === 'string' ? args.exclude.split(',').filter(Boolean) : [];
  const difficulty = typeof args.difficulty === 'string' ? args.difficulty.toLowerCase() : args.difficulty;
  if (difficulty === true) throw new BankError(`Give --difficulty as ${DIFFICULTIES.join(', ')}.`);

  switch (command) {
    case 'list': {
      const entries = loadBank();
      emit(args, entries.map((e) => ({ id: e.id, title: e.meta.title, difficulty: e.meta.difficulty.label })),
        (rows) => rows.map((row) => `${row.id}\t${row.difficulty}\t${row.title}`).join('\n'));
      return 0;
    }
    case 'verify': {
      const entries = args.id ? [entryFor(args.id)] : loadBank();
      let failed = 0;
      for (const entry of entries) {
        const report = await verifyEntry(entry, { base: args.base, outDir: args.out, keep: Boolean(args.keep), zips: args.zips || 'fault' });
        console.log(`${report.ok ? 'ok' : 'FAIL'} ${entry.id}`);
        for (const problem of report.problems) console.log(`  - ${problem}`);
        if (!report.ok) failed += 1;
      }
      return failed ? 1 : 0;
    }
    case 'build': {
      if (!args.id || !args.out) throw new BankError('Give --id and --out.');
      const stage = args.stage || 'fault';
      if (!['fault', 'fix'].includes(stage)) throw new BankError('--stage must be fault or fix.');
      const built = await buildEntry(entryFor(args.id), { stage, out: resolve(args.out), version: args.version, base: args.base });
      emit(args, built, (b) => `${b.file}\n  version ${b.version}, sha256 ${b.sha256}`);
      return 0;
    }
    case 'publish': {
      const result = await publish({ remote: args.remote, seed: args.seed, exclude, difficulty, base: args.base,
        dryRun: Boolean(args['dry-run']), stateDir: args['state-dir'] });
      emit(args, result, (r) => [
        `run ${r.run}${r.dryRun ? ' (dry run, nothing pushed)' : ''}`,
        `tag ${r.tag}`, `branch ${r.branch}`, `commit ${r.commit}`,
        `zip ${r.zipUrl || '(no GitHub URL for this remote)'}`,
        `commitment ${r.commitment}`,
        'The chosen entry is sealed. Run "reveal --run N" when you are ready.',
      ].join('\n'));
      return 0;
    }
    case 'publish-fix': {
      const result = await publishFix({ run: runNumber, remote: args.remote, dryRun: Boolean(args['dry-run']) });
      emit(args, result, (r) => `run ${r.run}${r.dryRun ? ' (dry run, nothing pushed)' : ''}\ntag ${r.tag}\nbranch ${r.branch}\ncommit ${r.commit}\nzip ${r.zipUrl || '(no GitHub URL for this remote)'}`);
      return 0;
    }
    case 'release': {
      const result = await release({ version: args.version, ref: args.ref, remote: args.remote,
        out: args.out, dryRun: Boolean(args['dry-run']) });
      emit(args, result, (r) => [
        `version ${r.version}${r.dryRun ? ' (dry run, nothing pushed)' : ''}`,
        `tag ${r.tag}`, `from ${r.ref}${r.bumped ? ' with the version bumped' : ''}`, `commit ${r.commit}`,
        `zip ${r.zipUrl || '(no GitHub URL for this remote)'}`, `local build sha256 ${r.zipSha256}`,
      ].join('\n'));
      return 0;
    }
    case 'reveal': {
      const result = reveal({ run: runNumber, stateDir: args['state-dir'] });
      emit(args, result, (r) => [
        `Run ${r.run} (${r.tag}): ${r.id}, ${r.title}`,
        `Difficulty: ${r.difficulty.label}`,
        `File and line: ${r.culprit.file}:${r.culprit.line}`,
        `Symptom: ${r.symptom}`, '', r.reveal, '',
        `Seed ${r.seed} matches commitment ${r.commitment}.`,
      ].join('\n'));
      return 0;
    }
    case 'compare': {
      const result = await compare({ bad: args.bad, fix: args.fix, tests: args.tests,
        testsFrom: args['tests-from'], remote: args.remote });
      emit(args, result, (r) => [
        `${r.bad.ref}: ${r.bad.status} (${r.bad.failed.length} failing)`,
        `${r.fix.ref}: ${r.fix.status} (${r.fix.failed.length} failing)`,
        r.ok ? 'The tests fail on the bad build and pass on the fix.' : 'The tests do NOT show the expected fail then pass.',
      ].join('\n'));
      return result.ok ? 0 : 1;
    }
    case 'url': {
      const url = zipUrlFor(resolveRemote(args.remote), args.tag);
      if (!args.tag || !url) throw new BankError('Give --tag, and use a GitHub remote.');
      console.log(url);
      return 0;
    }
    default:
      console.error('Usage: node scripts/bank.mjs <list|verify|build|publish|reveal|publish-fix|release|compare|url> [options]');
      return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(error instanceof BankError ? error.message : error);
    process.exitCode = 1;
  });
}
