// The npm dist-tag a package goes out under, so a dist-tag only moves forward. The publish step runs it for each package right
// before its `npm publish`, with the tag it would publish under (latest, or next for a launcher held off latest for hosted):
//
//   node scripts/publish-dist-tag.mjs --package <directory> --tag <latest|next>
//
// A re-run of an older release's failed publish step, once a newer release has published the package under that tag, would
// otherwise move the tag back to the older version, and a fresh `npx` would install it. It reads the package's name and version
// from packages/<directory>/package.json and npm's dist-tags for that name (GET <registry>-/package/<name>/dist-tags, no
// token), then prints the tag to publish under on stdout and one line saying why on stderr:
//   - the tag it was given when npm has no such tag for the package (or no package: a 404), or that tag names an older version, in
//     semver order (0.4.38-beta.1 < 0.4.38 < 0.4.39), or the same version (the step skips a version npm already has, so it does
//     not reach here; the tag would not move);
//   - `superseded` when npm's value for that tag is newer than the version: it is published, and the tag stays where it is.
// An answer it can't read (not 200 or 404, not JSON, not an object, the tag naming something that is not a version, no answer)
// is tried DIST_TAGS_ATTEMPTS times in all, each request bounded by DIST_TAGS_TIMEOUT_MS, with DIST_TAGS_RETRY_MS between; then
// it exits 1, prints no tag, and says why, so the step stops without publishing the package: it never guesses.
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, parseVersion } from './release-version.mjs';
import { isMain } from './is-main.mjs';

export const REGISTRY = 'https://registry.npmjs.org/';
export const TAGS = ['latest', 'next'];
export const SUPERSEDED = 'superseded';
export const DIST_TAGS_ATTEMPTS = 4;
export const DIST_TAGS_RETRY_MS = [2_000, 4_000, 8_000];
export const DIST_TAGS_TIMEOUT_MS = 10_000;
const USAGE = 'Usage: node scripts/publish-dist-tag.mjs --package <directory> --tag <latest|next>';
const sleep = ms => new Promise(done => setTimeout(done, ms));

/** One read of npm's dist-tags document: `{ tags }` (empty when npm has no such package), or `{ why }` it could not be read. */
async function readOnce(url, tag, fetchImpl, timeoutMs) {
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
  if (tags[tag] !== undefined && (typeof tags[tag] !== 'string' || !parseVersion(tags[tag]))) return { why: `its ${tag} is ${JSON.stringify(tags[tag])}, not a version` };
  return { tags };
}

/** npm's dist-tags for `name`, `{ tags }`, or `{ why }` they could not be read after every try; `tag` must be a version or absent. */
export async function readDistTags(name, tag, { registry = REGISTRY, fetchImpl = fetch, wait = sleep, attempts = DIST_TAGS_ATTEMPTS, timeoutMs = DIST_TAGS_TIMEOUT_MS } = {}) {
  const url = `${registry}-/package/${name.replace('/', '%2f')}/dist-tags`;
  let read;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    read = await readOnce(url, tag, fetchImpl, timeoutMs);
    if (read.tags) return read;
    if (attempt < attempts) await wait(DIST_TAGS_RETRY_MS[Math.min(attempt, DIST_TAGS_RETRY_MS.length) - 1]);
  }
  return { why: `${read.why}, after ${attempts} tries` };
}

/** The tag `name` at `version` is published under, asked for `tag`, given npm's `current` for that tag (null when it has none). */
export function distTagVerdict({ name, version, tag, current }) {
  if (current == null) return { tag, line: `npm has no ${tag} ${name}; ${version} is published as ${tag}.` };
  const order = compareVersions(current, version);
  if (order > 0) return { tag: SUPERSEDED, line: `npm's ${tag} ${name} is ${current}, newer than ${version}; ${version} is published under the ${SUPERSEDED} tag so ${tag} stays on ${current}.` };
  if (order === 0) return { tag, line: `npm's ${tag} ${name} is ${current}, the version being published; ${tag} does not move.` };
  return { tag, line: `npm's ${tag} ${name} is ${current}, older than ${version}; ${version} is published as ${tag}.` };
}

/** `--package <directory> --tag <latest|next>`, in either order, or null. */
function parseArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    const key = { '--package': 'directory', '--tag': 'tag' }[flag];
    if (!key || !value || value.startsWith('--') || options[key] !== undefined) return null;
    options[key] = value;
  }
  return options.directory && TAGS.includes(options.tag) ? options : null;
}

/** The command (`argv` as process.argv) with packages/ under `root`: `{ code: 0, tag, line }`, or `{ code, line }` with no tag. */
export async function main(argv, { root, registry, fetchImpl, wait } = {}) {
  const options = parseArgs(argv.slice(2));
  if (!options) return { code: 2, line: USAGE };
  const { directory, tag } = options;
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(root, 'packages', directory, 'package.json'), 'utf8'));
    if (typeof manifest?.name !== 'string' || !parseVersion(manifest?.version)) throw new Error('it names no package name and version');
  } catch (error) {
    return { code: 1, line: `${directory} was not published: its manifest could not be read (${error instanceof Error ? error.message : String(error)}).` };
  }
  const { name, version } = manifest;
  const read = await readDistTags(name, tag, { registry, fetchImpl, wait });
  if (!read.tags) return { code: 1, line: `npm's dist-tags for ${name} could not be read (${read.why}), so ${version} was not published: without them it can't tell whether ${tag} is newer.` };
  return { code: 0, ...distTagVerdict({ name, version, tag, current: read.tags[tag] ?? null }) };
}

if (isMain(import.meta)) {
  const { code, tag, line } = await main(process.argv, { root: resolve(dirname(fileURLToPath(import.meta.url)), '..') });
  if (tag) console.log(tag);
  console.error(line);
  process.exitCode = code;
}
