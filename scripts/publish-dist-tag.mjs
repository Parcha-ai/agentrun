// The npm dist-tag a held package goes out under, so `latest` only moves forward. The launcher-after-hosted job runs it right
// before it publishes a package the publish step held:
//
//   node scripts/publish-dist-tag.mjs --package <directory>
//
// That job can run long after its release: a re-run of an older release's job, once a newer release has published the package
// as latest, would otherwise publish the older version as latest and a fresh `npx` would install it. It reads the package's
// name and version from packages/<directory>/package.json and npm's dist-tags for that name (GET
// <registry>-/package/<name>/dist-tags, no token), then prints the tag on stdout and one line saying why on stderr:
//   - `latest` when npm has no latest for the package (or no package: a 404), or its latest is older than the version, in semver
//     order (0.4.38-beta.1 < 0.4.38 < 0.4.39), or the same version (the job skips a version npm already has, so it does not
//     reach here; latest would not move);
//   - `superseded` when npm's latest is newer than the version: it is published, latest stays where it is.
// An answer it can't read (not 200 or 404, not JSON, not an object, a latest that is not a version, no answer) is tried
// DIST_TAGS_ATTEMPTS times in all, each request bounded by DIST_TAGS_TIMEOUT_MS, with DIST_TAGS_RETRY_MS between; then it exits
// 1, prints no tag, and says why, so the job fails without publishing: it never guesses latest.
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, parseVersion } from './release-version.mjs';
import { isMain } from './is-main.mjs';

export const REGISTRY = 'https://registry.npmjs.org/';
export const SUPERSEDED = 'superseded';
export const DIST_TAGS_ATTEMPTS = 4;
export const DIST_TAGS_RETRY_MS = [2_000, 4_000, 8_000];
export const DIST_TAGS_TIMEOUT_MS = 10_000;
const USAGE = 'Usage: node scripts/publish-dist-tag.mjs --package <directory>';
const sleep = ms => new Promise(done => setTimeout(done, ms));

/** One read of npm's dist-tags document: `{ tags }` (empty when npm has no such package), or `{ why }` it could not be read. */
async function readOnce(url, fetchImpl, timeoutMs) {
  let response;
  try {
    response = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error?.name === 'TimeoutError') return { why: `no answer in ${timeoutMs / 1000} s` };
    return { why: `the request failed: ${error?.cause?.code ?? error?.cause?.message ?? error?.message ?? String(error)}` };
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return { tags: {} };
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    return { why: `HTTP ${response.status}` };
  }
  let tags;
  try {
    tags = JSON.parse(await response.text());
  } catch (error) {
    return { why: error?.name === 'TimeoutError' ? `no answer in ${timeoutMs / 1000} s` : 'the answer is not JSON' };
  }
  if (tags === null || typeof tags !== 'object' || Array.isArray(tags)) return { why: 'the answer is not an object' };
  if (tags.latest !== undefined && (typeof tags.latest !== 'string' || !parseVersion(tags.latest))) return { why: `its latest is ${JSON.stringify(tags.latest)}, not a version` };
  return { tags };
}

/** npm's dist-tags for `name`, `{ tags }`, or `{ why }` they could not be read after every try. */
export async function readDistTags(name, { registry = REGISTRY, fetchImpl = fetch, wait = sleep, attempts = DIST_TAGS_ATTEMPTS, timeoutMs = DIST_TAGS_TIMEOUT_MS } = {}) {
  const url = `${registry}-/package/${name.replace('/', '%2f')}/dist-tags`;
  let read;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    read = await readOnce(url, fetchImpl, timeoutMs);
    if (read.tags) return read;
    if (attempt < attempts) await wait(DIST_TAGS_RETRY_MS[Math.min(attempt, DIST_TAGS_RETRY_MS.length) - 1]);
  }
  return { why: `${read.why}, after ${attempts} tries` };
}

/** The tag `name` at `version` is published under, given npm's `latest` (null when it has none): `{ tag, line }`. */
export function distTagVerdict({ name, version, latest }) {
  if (latest == null) return { tag: 'latest', line: `npm has no latest ${name}; ${version} is published as latest.` };
  const order = compareVersions(latest, version);
  if (order > 0) return { tag: SUPERSEDED, line: `npm's latest ${name} is ${latest}, newer than ${version}; ${version} is published under the ${SUPERSEDED} tag so latest stays on ${latest}.` };
  if (order === 0) return { tag: 'latest', line: `npm's latest ${name} is ${latest}, the version being published; latest does not move.` };
  return { tag: 'latest', line: `npm's latest ${name} is ${latest}, older than ${version}; ${version} is published as latest.` };
}

/** The command (`argv` as process.argv) with packages/ under `root`: `{ code: 0, tag, line }`, or `{ code, line }` with no tag. */
export async function main(argv, { root, registry, fetchImpl, wait } = {}) {
  const [flag, directory, ...rest] = argv.slice(2);
  if (flag !== '--package' || !directory || rest.length) return { code: 2, line: USAGE };
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(root, 'packages', directory, 'package.json'), 'utf8'));
    if (typeof manifest?.name !== 'string' || !parseVersion(manifest?.version)) throw new Error('it names no package name and version');
  } catch (error) {
    return { code: 1, line: `${directory} was not published: its manifest could not be read (${error instanceof Error ? error.message : String(error)}).` };
  }
  const { name, version } = manifest;
  const read = await readDistTags(name, { registry, fetchImpl, wait });
  if (!read.tags) return { code: 1, line: `npm's dist-tags for ${name} could not be read (${read.why}), so ${version} was not published: without them it can't tell whether latest is newer.` };
  return { code: 0, ...distTagVerdict({ name, version, latest: read.tags.latest ?? null }) };
}

if (isMain(import.meta)) {
  const { code, tag, line } = await main(process.argv, { root: resolve(dirname(fileURLToPath(import.meta.url)), '..') });
  if (tag) console.log(tag);
  console.error(line);
  process.exitCode = code;
}
