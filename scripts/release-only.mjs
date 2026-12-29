// A release-only diff: the release's version moves and changelog folds, and nothing else. CI runs lean on one (ci.yml's plan
// job skips the any pool's shards, the store's suite on Postgres, the console and the import scanner's rebuild), and the
// required check, verify, classifies the same diff again in its own job before it accounts for a job the plan skipped.
//   node scripts/release-only.mjs --base <rev> --paths    by path alone: could the diff from <rev> to HEAD be release-only?
//   node scripts/release-only.mjs --base <rev>            the classification, read file by file
//   node scripts/release-only.mjs --base <rev> --verify   verify's release-only path: exits 0 only when the diff classifies
//                                                         as release-only here and the jobs left running passed
// With GITHUB_OUTPUT set, the first two write `candidate` or `release_only` and `test_exclude` (the test job's matrix
// exclusions: every shard of the any pool when release-only, else none). A diff that cannot be read is not release-only.
// What a release changes, as the release commits do (scripts/changes.mjs --fold, the version bump, and the files
// scripts/release-gated-cut.mjs counts as the release's own):
// - changes/<name>.md fragments deleted by the fold;
// - CHANGELOG.md files added, or gaining lines only;
// - package.json files that, read as JSON, differ only in `version` and in `@parcha/*` dependency specifiers moved from the
//   workspace's old version to its new one;
// - pnpm-lock.yaml, which, read as YAML, differs only in the specifiers of importers' `@parcha/*` workspace links, moved
//   the same way;
// - the version pins outside npm (render.yaml, deploy/, each Python project's pyproject.toml and __init__.py): every changed
//   line is the old line with the release's version moves applied, and no line is added or removed.
// The release's version is the root package.json's new one: a diff that does not move it is no release. Anything else (a
// script, a lockfile resolution, a new dependency, a specifier outside @parcha/*, a mode change) is not release-only.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { isMain } from './is-main.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEPENDENCIES = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const PINS = [/^render\.yaml$/, /^deploy\//, /^python\/pyproject\.toml$/, /^python\/agentrun\/__init__\.py$/, /^connector\/pyproject\.toml$/, /^connector\/src\/agentrun_connector\/__init__\.py$/];
const PYPROJECTS = ['python/pyproject.toml', 'connector/pyproject.toml'];

const isManifest = (path) => posix.basename(path) === 'package.json';
const isLockfile = (path) => path === 'pnpm-lock.yaml';
const isChangelog = (path) => posix.basename(path) === 'CHANGELOG.md';
const isFragment = (path) => posix.dirname(path) === 'changes' && path.endsWith('.md') && path !== 'changes/README.md';
const isPin = (path) => PINS.some((pattern) => pattern.test(path));
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The changed path that no release changes, judged by its path alone, or undefined when every one might be a release's. */
export function notReleasePath(paths) {
  return paths.find((path) => !(isFragment(path) || isChangelog(path) || isManifest(path) || isLockfile(path) || isPin(path)));
}

const pythonVersion = (text) => /^\[project\][\s\S]*?^version\s*=\s*"([^"]*)"/m.exec(text ?? '')?.[1];
function jsonOf(text) { try { return JSON.parse(text); } catch { return undefined; } }

/** The version moves `[from, to]` the diff makes: every package.json `version` and Python project version that changed. */
function versionMoves(changes) {
  const moves = new Map();
  for (const { path, before, after } of changes) {
    const read = isManifest(path) ? (text) => jsonOf(text)?.version : PYPROJECTS.includes(path) ? pythonVersion : null;
    if (!read) continue;
    const [from, to] = [read(before), read(after)];
    if (typeof from !== 'string' || typeof to !== 'string' || from === to) continue;
    if (moves.has(from) && moves.get(from) !== to) return { why: `${path} moves ${from} to ${to}, another file to ${moves.get(from)}` };
    moves.set(from, to);
  }
  return { moves };
}

/** Why a package.json is more than a release's version moves, or undefined when it is not. */
function manifestWhy(path, before, after, moves, release) {
  const [was, is] = [jsonOf(before), jsonOf(after)];
  if (!isPlainObject(was) || !isPlainObject(is)) return `${path} is not a JSON object on both sides`;
  const moved = structuredClone(was);
  if (was.version !== is.version) {
    if (moves.get(was.version) !== is.version) return `${path} moves its version ${was.version} to ${is.version}, not a release's move`;
    moved.version = is.version;
  }
  for (const key of DEPENDENCIES) {
    if (!isPlainObject(was[key]) || !isPlainObject(is[key])) continue;
    for (const [name, spec] of Object.entries(was[key])) {
      if (!Object.hasOwn(is[key], name) || is[key][name] === spec) continue;
      if (!name.startsWith('@parcha/')) return `${path} changes the ${key} specifier of ${name}, which is not a @parcha/* package`;
      if (spec !== release.from || is[key][name] !== release.to) return `${path} moves ${name} from ${spec} to ${is[key][name]}, not ${release.from} to ${release.to}`;
      moved[key][name] = is[key][name];
    }
  }
  return isDeepStrictEqual(moved, is) ? undefined : `${path} changes more than its version and @parcha/* specifiers`;
}

/** Why pnpm-lock.yaml is more than the release's moves of the workspace links' specifiers, or undefined when it is not. Its
 *  YAML holds more than one document (pnpm's own pin, then the workspace's), each read and compared. */
function lockfileWhy(path, before, after, release, parseYaml) {
  let was, is;
  try { [was, is] = [parseYaml(before), parseYaml(after)]; } catch (error) { return `${path} does not parse: ${error.message.split('\n')[0]}`; }
  if (!Array.isArray(was) || !Array.isArray(is) || was.length !== is.length) return `${path} adds or removes a YAML document`;
  const moved = structuredClone(was);
  moved.forEach((document, at) => {
    for (const [importer, entry] of Object.entries(document?.importers ?? {})) {
      for (const key of DEPENDENCIES) {
        for (const [name, dep] of Object.entries(entry?.[key] ?? {})) {
          const now = is[at]?.importers?.[importer]?.[key]?.[name];
          if (!name.startsWith('@parcha/') || !String(dep?.version).startsWith('link:') || now?.version !== dep.version) continue;
          if (dep.specifier === release.from && now.specifier === release.to) dep.specifier = release.to;
        }
      }
    }
  });
  return isDeepStrictEqual(moved, is) ? undefined : `${path} changes more than the @parcha/* workspace links' specifiers`;
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Why a version pin file is more than the version moves, line for line, or undefined when it is not. */
function pinWhy(path, before, after, moves) {
  const [was, is] = [before.split('\n'), after.split('\n')];
  if (was.length !== is.length) return `${path} adds or removes lines`;
  const olds = [...moves.keys()].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(?<![0-9.])(${olds.map(escape).join('|')})(?![0-9A-Za-z])`, 'g');
  const at = was.findIndex((line, i) => line !== is[i] && line.replace(pattern, (from) => moves.get(from)) !== is[i]);
  return at === -1 ? undefined : `${path} line ${at + 1} changes more than a version`;
}

/** A changelog only gains lines: every line it had is still there, in the same order. */
function gainsOnly(before, after) {
  const had = before.split('\n');
  let at = 0;
  for (const line of after.split('\n')) if (at < had.length && line === had[at]) at += 1;
  return at === had.length;
}

/** The yaml package's reader of every document in a text, as plain values; it throws on the first error. */
async function loadYaml() {
  const { parseAllDocuments } = await import('yaml');
  return (text) => parseAllDocuments(text).map((document) => {
    if (document.errors.length) throw document.errors[0];
    return document.toJS();
  });
}

/**
 * Whether the changed `paths` are a release's own and nothing else: `{ release: true, version }` or `{ release: false, why }`.
 * `diffOf(path)` gives `{ status, before, after, modes }`: git's status letter (A, M, D...), the text on each side (undefined
 * where there is none) and the modes `[before, after]`.
 */
export async function classify(paths, diffOf, { parseYaml } = {}) {
  if (!paths.length) return { release: false, why: 'nothing changed' };
  const other = notReleasePath(paths);
  if (other) return { release: false, why: `${other} is not a release file` };
  const changes = paths.map((path) => ({ path, ...diffOf(path) }));
  const changed = changes.find(({ status, modes = [] }) => status === 'M' && modes[0] !== modes[1]);
  if (changed) return { release: false, why: `${changed.path} changes its mode` };
  const top = changes.find(({ path }) => path === 'package.json');
  const release = { from: jsonOf(top?.before)?.version, to: jsonOf(top?.after)?.version };
  if (top?.status !== 'M' || typeof release.from !== 'string' || typeof release.to !== 'string' || release.from === release.to) {
    return { release: false, why: "the root package.json's version does not move: no release" };
  }
  const { moves, why: conflict } = versionMoves(changes);
  if (conflict) return { release: false, why: conflict };
  for (const { path, status, before, after } of changes) {
    let why;
    if (isFragment(path)) why = status === 'D' ? undefined : `${path} is a changelog fragment the diff ${status === 'A' ? 'adds' : 'edits'}`;
    else if (isChangelog(path)) why = status === 'A' || (status === 'M' && gainsOnly(before, after)) ? undefined : `${path} loses or changes lines`;
    else if (status !== 'M') why = `${path} is ${status === 'A' ? 'added' : status === 'D' ? 'deleted' : `changed (${status})`}, not edited`;
    else if (isManifest(path)) why = manifestWhy(path, before, after, moves, release);
    else if (isLockfile(path)) why = lockfileWhy(path, before, after, release, parseYaml ?? (parseYaml = await loadYaml()));
    else why = pinWhy(path, before, after, moves);
    if (why) return { release: false, why };
  }
  return { release: true, version: release.to };
}

/** Whether the changed `paths` are a release's own and nothing else (classify's verdict as a boolean). */
export async function releaseOnly(paths, diffOf, options) {
  return (await classify(paths, diffOf, options)).release;
}

const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

/** The diff from `base` to `head` in the checkout at `cwd`: `{ paths, diffOf }`, every file's text read from git in one
 *  `git cat-file --batch` at the first diffOf. */
export function gitDiff(cwd, base, head = 'HEAD') {
  const fields = git(cwd, ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', base, head]).split('\0');
  const entries = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [modeBefore, modeAfter, blobBefore, blobAfter, status] = fields[i].replace(/^:/, '').split(' ');
    entries.set(fields[i + 1], { status: status[0], modes: [modeBefore, modeAfter], blobs: [blobBefore, blobAfter] });
  }
  let texts;
  const read = () => {
    const shas = [...new Set([...entries.values()].flatMap(({ blobs }) => blobs).filter((sha) => !/^0+$/.test(sha)))];
    const out = execFileSync('git', ['-C', cwd, 'cat-file', '--batch'], { input: shas.map((sha) => `${sha}\n`).join(''), maxBuffer: 1024 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
    const found = new Map();
    for (let at = 0; at < out.length;) {
      const end = out.indexOf(10, at);
      const [sha, type, size] = out.subarray(at, end).toString().split(' ');
      if (type !== 'blob') throw new Error(`git cat-file: ${sha} is ${type ?? 'unreadable'}`);
      found.set(sha, out.subarray(end + 1, end + 1 + Number(size)).toString('utf8'));
      at = end + 2 + Number(size);
    }
    return found;
  };
  const diffOf = (path) => {
    const { status, modes, blobs } = entries.get(path);
    texts ??= read();
    return { status, modes, before: texts.get(blobs[0]), after: texts.get(blobs[1]) };
  };
  return { paths: [...entries.keys()].sort(), diffOf };
}

/** The test job's matrix exclusions for a release-only diff: every shard of the any pool (scripts/ci-shards.json). */
export function anyShards(at = root) {
  const { pools } = JSON.parse(readFileSync(join(at, 'scripts/ci-shards.json'), 'utf8'));
  return Array.from({ length: pools.any.shards }, (_, i) => ({ shard: `any-${i + 1}` }));
}

/** The jobs ci.yml's plan skips for a release-only diff, and those verify then requires to have passed. */
export const SKIPPED = ['serve-postgres', 'console', 'import-wasm'];
export const REQUIRED = ['plan', 'changes', 'test', 'test-lean'];

/**
 * verify's release-only verdict, `{ pass, say }`: the classification this job ran, the plan's exclusions, and `results`, each
 * needed job's result by name. It passes only when this job classified the diff as release-only, the plan excluded the any
 * pool's shards and nothing else, every job left running succeeded, and each job the plan skips was skipped or succeeded.
 * On a pull request (`event`) the changes job may have left test-lean to the merge queue, where it is required.
 */
export function verifyVerdict({ classification, exclude, expected, results, event }) {
  if (!classification?.release) return { pass: false, say: `the plan said release-only, and verify's own classification says not: ${classification?.why ?? 'none ran'}` };
  if (!isDeepStrictEqual(exclude, expected)) return { pass: false, say: `the plan excluded ${JSON.stringify(exclude)} from the test job, not the any pool's shards ${JSON.stringify(expected)}` };
  const red = REQUIRED.filter((job) => results[job] !== 'success' && !(event === 'pull_request' && job === 'test-lean' && results[job] === 'skipped'));
  if (red.length) return { pass: false, say: `release-only, and ${red.map((job) => `${job} is ${results[job] || 'missing'}`).join(', ')}` };
  const off = SKIPPED.filter((job) => !['skipped', 'success'].includes(results[job]));
  if (off.length) return { pass: false, say: `release-only, and ${off.map((job) => `${job} is ${results[job] || 'missing'}`).join(', ')}` };
  return { pass: true, say: `release-only (${classification.version}), classified here; ${[...REQUIRED, ...SKIPPED].map((job) => `${job} ${results[job]}`).join(', ')}` };
}

async function main(argv) {
  const { values } = parseArgs({ args: argv, options: { base: { type: 'string' }, paths: { type: 'boolean' }, verify: { type: 'boolean' } } });
  if (!values.base) throw new Error('usage: release-only.mjs --base <rev> [--paths | --verify]');
  const output = (pairs) => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(pairs).map(([key, value]) => `${key}=${value}\n`).join('')); };
  let diff;
  try { diff = gitDiff(process.cwd(), values.base); } catch (error) { diff = { error: (error.stderr?.toString().trim() || error.message).split('\n')[0] }; }
  if (values.paths) {
    const path = diff.paths && notReleasePath(diff.paths);
    const why = diff.error ? `the diff from ${values.base} cannot be read: ${diff.error}` : !diff.paths.length ? 'nothing changed' : path && `${path} is not a release file`;
    console.log(why ? `not release-only: ${why}` : `every changed path may be a release's (${diff.paths.length}); reading each`);
    output({ candidate: String(!why) });
    return 0;
  }
  let classification;
  try { classification = diff.error ? { release: false, why: `the diff from ${values.base} cannot be read: ${diff.error}` } : await classify(diff.paths, diff.diffOf); }
  catch (error) { classification = { release: false, why: `the classification failed: ${error.message.split('\n')[0]}` }; }
  if (values.verify) {
    const results = { plan: process.env.PLAN, changes: process.env.CHANGES, test: process.env.RESULT, 'test-lean': process.env.LEAN_SHARDS, 'serve-postgres': process.env.POSTGRES, console: process.env.CONSOLE, 'import-wasm': process.env.IMPORT_WASM };
    const exclude = jsonOf(process.env.EXCLUDE ?? '');
    const { pass, say } = verifyVerdict({ classification, exclude, expected: anyShards(), results, event: process.env.EVENT });
    console.log(say);
    return pass ? 0 : 1;
  }
  console.log(classification.release ? `release-only: ${classification.version}` : `not release-only: ${classification.why}`);
  output({ release_only: String(classification.release), test_exclude: JSON.stringify(classification.release ? anyShards() : []) });
  return 0;
}

if (isMain(import.meta)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(error.message); process.exitCode = 2; });
}
