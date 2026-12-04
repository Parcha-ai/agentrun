// How long npm takes to show a dist-tag move, beside the listing lag of the uploads (scripts/release-listing-lag.mjs). A launcher
// could go out at once under a tag nobody installs from, and become `latest` with one `npm dist-tag add` once npm lists its pins.
// That is worth it only if npm shows a moved tag in seconds, so each release times one move:
//   node scripts/release-tag-move.mjs --package <directory>   (after the launcher's upload, once the verification waited for it)
// It adds a throwaway tag, `probe-<run id>-<attempt>`, to the version this release uploaded. Then it reads the abbreviated packument
// (what `npm install` reads) and the full one every 2 s until each names that version under the tag, and removes the tag. No other
// tag moves and nothing installs from a probe tag, so the package's page and `latest` stay as the upload left them.
// npm refusing the add (E403: the package's trusted publisher does not allow `npm dist-tag`) is a result, not a failure. The
// script writes `.release/tag-move.json` (kept with the release's evidence) and prints a line for the step summary. It exits 1
// only when it could not measure at all (no plan, no such package, an evidence file it can't write), for the workflow to warn and
// go on.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isMain } from './is-main.mjs';
import { npmExecFile } from './npm-command.mjs';
import { minutes, REGISTRY } from './release-listing-lag.mjs';

/** What `npm install` asks for: the abbreviated packument, cached apart from the full one. */
export const ABBREVIATED = 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*';
export const FULL = 'application/json';
/** How often each packument is read, and for how long, before the move counts as not shown. */
export const EVERY_MS = 2_000;
export const LIMIT_MS = 10 * 60_000;

/** The throwaway tag for this run's attempt: never a version or a range, so npm takes it as a tag. */
export const probeTag = (env = process.env) => `probe-${env.GITHUB_RUN_ID ?? 'local'}-${env.GITHUB_RUN_ATTEMPT ?? '1'}`;

/** `npm dist-tag <args>` against the registry: `{ code, output }`, never a throw. */
export async function npmDistTag(args, { registry = REGISTRY } = {}) {
  try {
    const { stdout, stderr } = await npmExecFile(['dist-tag', ...args, `--registry=${registry}`], { timeout: 120_000 });
    return { code: 0, output: `${stdout}${stderr}` };
  } catch (error) {
    return { code: typeof error?.code === 'number' ? error.code : 1, output: `${error?.stdout ?? ''}${error?.stderr ?? ''}` || String(error?.message ?? error) };
  }
}

/** What a failed `npm dist-tag` says it was: `forbidden` (E403), `unauthorized` (E401), or `failed`. */
export const refusal = output => (/\bE403\b|\b403 Forbidden\b/i.test(output) ? 'forbidden' : /\bE401\b|\b401 Unauthorized\b/i.test(output) ? 'unauthorized' : 'failed');

/** Whether the packument `accept` names asks shows `version` under `tag`; a read that fails is false. */
export async function shows(name, tag, version, accept, { registry = REGISTRY, fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  try {
    const response = await fetchImpl(`${registry}${encodeURIComponent(name)}`, { headers: { accept }, signal: AbortSignal.timeout(timeoutMs) });
    return response.ok && (await response.json())?.['dist-tags']?.[tag] === version;
  } catch {
    return false;
  }
}

/**
 * When each packument first showed `version` under `tag`: `{ abbreviated, full }`, ISO times, null for one that never did within
 * `limitMs` of `since` (a ms time).
 */
export async function firstShown(name, tag, version, { since, registry, fetchImpl, now = Date.now, wait = sleep, every = EVERY_MS, limitMs = LIMIT_MS } = {}) {
  const shown = { abbreviated: null, full: null };
  const accepts = { abbreviated: ABBREVIATED, full: FULL };
  for (;;) {
    const pending = Object.keys(shown).filter(key => shown[key] === null);
    // Each read is timed when it comes back, so a slow full packument never makes a fast abbreviated one look slow.
    await Promise.all(pending.map(key => shows(name, tag, version, accepts[key], { registry, fetchImpl }).then(ok => { if (ok) shown[key] = new Date(now()).toISOString(); })));
    if (shown.abbreviated !== null && shown.full !== null) return shown;
    if (now() - since >= limitMs) return shown;
    await wait(every);
  }
}

/**
 * One timed move: add `tag` to `name@version`, wait for both packuments to show it, remove it. `distTag` runs `npm dist-tag`.
 * The result keeps every time, so the lag can be read from the add's start or its end.
 */
export async function tagMove({ name, version, tag, distTag = npmDistTag, registry, fetchImpl, now = Date.now, wait, every, limitMs }) {
  const result = { package: name, version, tag, added: null, addStarted: new Date(now()).toISOString(), addEnded: null, abbreviatedShown: null, fullShown: null, lagAbbreviatedMs: null, lagFullMs: null, removed: null, said: null };
  const add = await distTag(['add', `${name}@${version}`, tag], { registry });
  result.addEnded = new Date(now()).toISOString();
  if (add.code !== 0) {
    result.added = refusal(add.output);
    // The line that names the status (`403 Forbidden - PUT ...`), else the first error line.
    const lines = add.output.trim().split('\n').map(line => line.trim());
    result.said = lines.find(line => /\b[45]\d\d\b/.test(line) && !/\bcode\b/.test(line)) ?? lines.find(line => /err/i.test(line)) ?? lines[0] ?? '';
    // A 403 or 401 moved nothing. Any other failure (a timeout, an answer lost on the way back) may have come after npm applied
    // the add, so the tag is removed anyway, and the summary says how that went.
    if (result.added === 'failed') {
      const remove = await distTag(['rm', name, tag], { registry });
      result.removed = remove.code === 0 ? 'removed' : refusal(remove.output);
    }
    return result;
  }
  result.added = 'added';
  const shown = await firstShown(name, tag, version, { since: Date.parse(result.addEnded), registry, fetchImpl, now, wait, every, limitMs });
  result.abbreviatedShown = shown.abbreviated;
  result.fullShown = shown.full;
  result.lagAbbreviatedMs = shown.abbreviated ? Date.parse(shown.abbreviated) - Date.parse(result.addEnded) : null;
  result.lagFullMs = shown.full ? Date.parse(shown.full) - Date.parse(result.addEnded) : null;
  const remove = await distTag(['rm', name, tag], { registry });
  result.removed = remove.code === 0 ? 'removed' : refusal(remove.output);
  return result;
}

/** The step summary's lines for `result`. */
export function moveSummary(result) {
  const head = `### How long npm took to show a dist-tag move\n\n`;
  if (result.added !== 'added') {
    const why = result.added === 'forbidden' ? 'npm refused it (E403): the package\'s trusted publisher does not allow `npm dist-tag`' : `npm refused it (${result.added})`;
    const after = result.removed === null ? 'Nothing was measured, and no tag moved.'
      : result.removed === 'removed' ? 'Nothing was measured. The add may have gone through before it failed, so the probe tag was removed.'
      : `Nothing was measured. The add may have gone through before it failed, and \`npm dist-tag rm ${result.package} ${result.tag}\` failed too (${result.removed}) (the tag may never have been added): \`npm dist-tag ls ${result.package}\` shows whether it is there, and an npm owner can remove it.`;
    return `${head}\`npm dist-tag add ${result.package}@${result.version} ${result.tag}\`: ${why}. ${after}${result.said ? `\n\n> ${result.said}` : ''}\n`;
  }
  const lines = [head.trimEnd(), '', '| Package | Version | Tag | Added | Abbreviated packument | Full packument | Removed |', '|---|---|---|---|---|---|---|'];
  const shown = (at, ms) => (at ? `${at} (${minutes(ms)})` : 'not within 10 min');
  lines.push(`| ${result.package} | ${result.version} | ${result.tag} | ${result.addEnded} | ${shown(result.abbreviatedShown, result.lagAbbreviatedMs)} | ${shown(result.fullShown, result.lagFullMs)} | ${result.removed} |`);
  const warn = result.removed === 'removed' ? '' : `\n\`npm dist-tag rm ${result.package} ${result.tag}\` failed (${result.removed}): the probe tag is still there, and an npm owner can remove it.\n`;
  return `${lines.join('\n')}\n${warn}`;
}

/** `{ measured, summary }` for `--package <directory>`: the move, or why it could not be measured at all. */
export async function main(argv = process.argv, { root = process.cwd(), env = process.env, distTag, registry, fetchImpl, now, wait, every, limitMs } = {}) {
  let result;
  try {
    const at = argv.indexOf('--package');
    const directory = at < 0 ? undefined : argv[at + 1];
    if (!directory) throw new Error('--package <directory> is required');
    const plan = JSON.parse(readFileSync(join(root, '.release/release-plan.json'), 'utf8')).packages;
    const { name, version } = plan.find(pkg => pkg.directory === directory) ?? {};
    if (!name || !version) throw new Error(`no package ${directory} in the release plan`);
    result = await tagMove({ name, version, tag: probeTag(env), distTag, registry, fetchImpl, now, wait, every, limitMs });
    writeFileSync(join(root, '.release/tag-move.json'), `${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    return { measured: false, summary: `npm's dist-tag move was not measured (${error instanceof Error ? error.message : 'unknown error'}).\n` };
  }
  return { measured: true, summary: moveSummary(result) };
}

if (isMain(import.meta)) {
  const { measured, summary } = await main();
  process.stdout.write(summary);
  process.exitCode = measured ? 0 : 1;
}
