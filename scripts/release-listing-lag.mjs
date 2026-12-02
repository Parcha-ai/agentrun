// How long npm took to list each package a release uploaded: the time each upload ended (the publish step writes
// `.release/publish/uploaded`, one `<directory> <ISO time>` line per upload npm accepted) against npm's own time for that version
// (`time[version]` in the package's full packument), which npm sets once it lists the version. The launcher goes up only once npm
// lists every package it pins, so a release's time from upload to installable is the slowest pin's lag plus the launcher's own.
//   node scripts/release-listing-lag.mjs   (the checkout's .release/, after the verification waited for every package)
// It writes `.release/listing-lag.json` (kept with the release's evidence, so lags can be compared across releases) and prints a
// Markdown table for the step summary. It only measures: it exits 0 whatever it reads, and a package npm's time can't be read for
// says so in its row.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMain } from './is-main.mjs';

export const REGISTRY = 'https://registry.npmjs.org/';

/** `m:ss` for a span in ms (negative spans keep their sign), or `-` for none. */
export const minutes = ms => {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '-';
  const seconds = Math.round(Math.abs(ms) / 1000);
  return `${ms < 0 ? '-' : ''}${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** npm's time for `name@version`, or undefined when it can't be read: two tries, each bounded by `timeoutMs`. */
export async function listedAt(name, version, { registry = REGISTRY, fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetchImpl(`${registry}${encodeURIComponent(name)}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) {
        const at = (await response.json())?.time?.[version];
        return typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? at : undefined;
      }
    } catch {
      // A read that fails is tried once more, then left unread.
    }
  }
  return undefined;
}

/**
 * The lag of each upload: `[{ package, version, uploaded, listed, lagMs }]`, slowest first, packages npm's time can't be read for
 * last. `plan` is the release plan's packages; `uploads` is the publish step's lines.
 */
export async function listingLags({ plan, uploads, registry, fetchImpl }) {
  const byDirectory = new Map(plan.map(pkg => [pkg.directory, pkg]));
  const rows = await Promise.all(uploads.split('\n').filter(Boolean).map(async line => {
    const [directory, uploaded] = line.trim().split(/\s+/);
    const pkg = byDirectory.get(directory);
    if (!pkg || Number.isNaN(Date.parse(uploaded))) return undefined;
    const listed = await listedAt(pkg.name, pkg.version, { registry, fetchImpl });
    return { package: pkg.name, version: pkg.version, uploaded, listed: listed ?? null, lagMs: listed ? Date.parse(listed) - Date.parse(uploaded) : null };
  }));
  return rows.filter(Boolean).sort((a, b) => (b.lagMs ?? -Infinity) - (a.lagMs ?? -Infinity));
}

/** The step summary's table of `rows`. */
export function lagTable(rows) {
  if (!rows.length) return 'No upload to measure npm\'s listing lag for.\n';
  const lines = ['### How long npm took to list each upload', '', '| Package | Version | Uploaded | Listed by npm | Lag |', '|---|---|---|---|---|'];
  for (const row of rows) lines.push(`| ${row.package} | ${row.version} | ${row.uploaded} | ${row.listed ?? 'could not be read'} | ${minutes(row.lagMs ?? undefined)} |`);
  return `${lines.join('\n')}\n`;
}

export async function main({ root = process.cwd(), registry, fetchImpl } = {}) {
  let rows = [];
  try {
    const plan = JSON.parse(readFileSync(join(root, '.release/release-plan.json'), 'utf8')).packages;
    const uploads = readFileSync(join(root, '.release/publish/uploaded'), 'utf8');
    rows = await listingLags({ plan, uploads, registry, fetchImpl });
    writeFileSync(join(root, '.release/listing-lag.json'), `${JSON.stringify(rows, null, 2)}\n`);
  } catch (error) {
    return `npm's listing lag was not measured (${error instanceof Error ? error.message : 'unknown error'}).\n`;
  }
  return lagTable(rows);
}

if (isMain(import.meta)) process.stdout.write(await main());
