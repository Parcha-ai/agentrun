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
const USAGE = 'Usage: node scripts/publish-dist-tag.mjs --package <directory> --tag <latest|next> [--read-back [--resumed]]';
// The read-back's wait for npm's dist-tags to show the publish: npm moves the tag when it lists the version, which the step's byte
// check has already waited for, so this is the margin for the dist-tags document catching up.
export const READ_BACK_MS = 5 * 60_000;
export const READ_BACK_EVERY_MS = 5_000;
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

/**
 * After `version` of `name` went out under `tag`: npm's `tag` must name it or a newer version. Releases upload their launchers in
 * order (release-cut.mjs, waitForOlderLaunchers), but this workflow can't move a dist-tag (a trusted publisher can only publish), so
 * if an older version holds the tag anyway, it says so and names the command an npm owner runs. It polls the dist-tags every `everyMs`
 * until they name `version` or newer, or `budgetMs` passes: `{ code: 0, line }`, or `{ code: 1, line }`.
 * `resumed`: a re-run found `version` on npm already, from an earlier try of this release whose tag the re-run can't know (that try's
 * files are gone, and hosted may answer otherwise now). It passed if another tag the publish step uses (next, superseded) names
 * exactly `version`: that try published it there. Otherwise the earlier try published it as `tag`, and `tag` is read back as above, so
 * a re-run after a failed read-back fails again until an npm owner moves the tag.
 */
export async function readBack({ name, version, tag, resumed = false, registry = REGISTRY, fetchImpl = fetch, wait = sleep, now = Date.now, budgetMs = READ_BACK_MS, everyMs = READ_BACK_EVERY_MS }) {
  const started = now();
  let last;
  for (;;) {
    const read = await readOnce(`${registry}-/package/${name.replace('/', '%2f')}/dist-tags`, tag, fetchImpl, DIST_TAGS_TIMEOUT_MS);
    last = read;
    const current = read.tags?.[tag];
    const under = resumed && read.tags ? [...TAGS, SUPERSEDED].find(other => other !== tag && read.tags[other] === version) : undefined;
    if (under) return { code: 0, line: `npm's ${under} ${name} is ${version}: an earlier try of this release published it under ${under}, not ${tag}.` };
    if (current != null && compareVersions(current, version) >= 0) {
      return { code: 0, line: `npm's ${tag} ${name} is ${current}${current === version ? ', the version this release published' : `, newer than ${version}`}.` };
    }
    if (now() - started + everyMs > budgetMs) break;
    await wait(everyMs);
  }
  const held = last.tags ? `is ${last.tags[tag] ?? 'unset'}` : `could not be read (${last.why})`;
  return { code: 1, line: `npm's ${tag} ${name} ${held} ${Math.round(budgetMs / 60_000)} minutes after ${version} went out as ${tag}, so an older version may hold ${tag}. This workflow can't move it (a trusted publisher can only publish); an npm owner runs: npm dist-tag add ${name}@${version} ${tag}` };
}

/** `--package <directory> --tag <latest|next>`, in either order, and `--read-back` (or `--read-back --resumed`) anywhere, or null. */
function parseArgs(argv) {
  const options = {};
  const args = argv.filter(arg => arg !== '--read-back' && arg !== '--resumed');
  const count = flag => argv.filter(arg => arg === flag).length;
  if (count('--read-back') > 1 || count('--resumed') > 1 || (count('--resumed') && !count('--read-back'))) return null;
  if (count('--read-back')) options.readBack = true;
  if (count('--resumed')) options.resumed = true;
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    const key = { '--package': 'directory', '--tag': 'tag' }[flag];
    if (!key || !value || value.startsWith('--') || options[key] !== undefined) return null;
    options[key] = value;
  }
  return options.directory && TAGS.includes(options.tag) ? options : null;
}

/** The command (`argv` as process.argv) with packages/ under `root`: `{ code: 0, tag, line }`, or `{ code, line }` with no tag. */
export async function main(argv, { root, registry, fetchImpl, wait, now } = {}) {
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
  if (options.readBack) return readBack({ name, version, tag, resumed: options.resumed, registry, fetchImpl, wait, now });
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
