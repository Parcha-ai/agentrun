// Holds a package whose manifest names the oldest hosted serve it needs (`agentrun.hostedServeFloor`; the launcher's names the
// serve that first answers every route in its `agentrun.hostedRoutes`) until hosted runs that serve or newer. The release's
// publish step runs it before each package's `npm publish`, and the launcher-after-hosted job before it publishes what the
// publish step held:
//
//   node scripts/hosted-serve-floor.mjs --package <directory> --hosted <capabilities URL>
//
// A package that names no floor passes without a request. Otherwise it reads GET <URL> with no token, whose `server.version`
// is the serve hosted runs, and passes when that is at or above the floor in semver order (0.1.0-beta.67 < 0.1.0-beta.68 <
// 0.1.0). An answer it can't read (not 200, not JSON, no server.version, no answer) is tried HOSTED_ATTEMPTS times in all, each
// request bounded by HOSTED_TIMEOUT_MS, with HOSTED_RETRY_MS between, then holds. Exit 0 passes and 1 holds, each with one line
// on stdout; a hold's line names the floor, hosted's version or why it could not be read, and the re-run that publishes it. The URL
// has no default here: the workflow names it.
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, parseVersion } from './release-version.mjs';
import { isMain } from './is-main.mjs';

export const HOSTED_ATTEMPTS = 4;
export const HOSTED_RETRY_MS = [2_000, 4_000, 8_000];
export const HOSTED_TIMEOUT_MS = 10_000;
const USAGE = 'Usage: node scripts/hosted-serve-floor.mjs --package <directory> --hosted <capabilities URL>';
const sleep = ms => new Promise(done => setTimeout(done, ms));

/** The oldest hosted serve version `manifest` needs (its `agentrun.hostedServeFloor`), or null when it names none. Throws when
 *  the field is there and is not a plain version. */
export function hostedServeFloor(manifest) {
  const floor = manifest?.agentrun?.hostedServeFloor;
  if (floor === undefined) return null;
  if (typeof floor !== 'string' || floor.startsWith('v') || !parseVersion(floor)) throw new Error(`agentrun.hostedServeFloor is ${JSON.stringify(floor)}, not a version such as 0.1.0-beta.68`);
  return floor;
}

/** One read of the capabilities answer: `{ version }`, or `{ why }` it could not be read. */
async function readOnce(url, fetchImpl, timeoutMs) {
  let response;
  try {
    response = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error?.name === 'TimeoutError') return { why: `no answer in ${timeoutMs / 1000} s` };
    return { why: `the request failed: ${error?.cause?.code ?? error?.cause?.message ?? error?.message ?? String(error)}` };
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    return { why: `HTTP ${response.status}` };
  }
  let body;
  try {
    body = JSON.parse(await response.text());
  } catch (error) {
    return { why: error?.name === 'TimeoutError' ? `no answer in ${timeoutMs / 1000} s` : 'the answer is not JSON' };
  }
  const version = body?.server?.version;
  if (typeof version !== 'string') return { why: 'the answer has no server.version' };
  if (!parseVersion(version)) return { why: `server.version ${JSON.stringify(version.slice(0, 40))} is not a version` };
  return { version };
}

/** The serve version hosted runs, `{ version }`, or `{ why }` it could not be read after every try. */
export async function readHostedServeVersion(url, { fetchImpl = fetch, wait = sleep, attempts = HOSTED_ATTEMPTS, timeoutMs = HOSTED_TIMEOUT_MS } = {}) {
  let read;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    read = await readOnce(url, fetchImpl, timeoutMs);
    if (read.version) return read;
    if (attempt < attempts) await wait(HOSTED_RETRY_MS[Math.min(attempt, HOSTED_RETRY_MS.length) - 1]);
  }
  return { why: `${read.why}, after ${attempts} tries` };
}

/** Whether the package `name` at `version` (in packages/<directory>) goes out with hosted's read `hosted` against `floor`:
 *  `{ code: 0, line }` to publish, `{ code: 1, line }` to hold it. */
export function holdVerdict({ name, version, directory, floor, url, hosted }) {
  if (hosted.version && compareVersions(hosted.version, floor) >= 0) {
    return { code: 0, line: `${name} ${version}: hosted serves ${hosted.version} (${url}), at or above ${floor}, the oldest serve its hosted routes need; publishing it.` };
  }
  const found = hosted.version
    ? `hosted serves ${hosted.version} (${url}), older than ${floor}`
    : `hosted's serve version could not be read from ${url} (${hosted.why}), so it can't be checked against ${floor}`;
  return { code: 1, line: `${name} ${version} was not published: ${found}, the oldest serve its hosted routes need (agentrun.hostedServeFloor in packages/${directory}/package.json). Once hosted serves ${floor} or newer, use "Re-run failed jobs" on this run: it re-runs launcher-after-hosted, which publishes ${name}.` };
}

/** The command (`argv` as process.argv) with packages/ under `root`: `{ code, line }`, the line for stdout. */
export async function main(argv, { root, fetchImpl, wait } = {}) {
  const [flag, directory, hostedFlag, url, ...rest] = argv.slice(2);
  if (flag !== '--package' || !directory || hostedFlag !== '--hosted' || !/^https?:\/\/[^/]/.test(url ?? '') || rest.length) return { code: 2, line: USAGE };
  try {
    const manifest = JSON.parse(await readFile(join(root, 'packages', directory, 'package.json'), 'utf8'));
    const floor = hostedServeFloor(manifest);
    if (floor === null) return { code: 0, line: `${manifest.name} names no hosted serve floor.` };
    const hosted = await readHostedServeVersion(url, { fetchImpl, wait });
    return holdVerdict({ name: manifest.name, version: manifest.version, directory, floor, url, hosted });
  } catch (error) {
    return { code: 1, line: `${directory} was not published: its hosted serve floor could not be checked (${error instanceof Error ? error.message : String(error)}).` };
  }
}

if (isMain(import.meta)) {
  const { code, line } = await main(process.argv, { root: resolve(dirname(fileURLToPath(import.meta.url)), '..') });
  console.log(line);
  process.exitCode = code;
}
