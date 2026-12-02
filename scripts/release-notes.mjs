// The GitHub release's notes: the Breaking entries of the version's package changelogs, then the version's section of CHANGELOG.md
// as the release workflow's fold left it (the publish job keeps CHANGELOG.md and packages/*/CHANGELOG.md as the release-changelog
// artifact, so the notes say what the published archives' changelogs say), then the dependency advisories the release's audit reported (report only: they did not stop it), then how to install the release: the npm version, the
// launcher's, the Python client's, and the server image with its platforms.
//   node scripts/release-notes.mjs --tag v0.1.0-beta.44 --changelog <folded CHANGELOG.md> [--changelog-root <folder holding packages/*/CHANGELOG.md>]
//     --image <ref> --platforms linux/amd64,linux/arm64 [--advisories <the gate's audit-advisories.md> --advisories-url <the release run>] --out <file>
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blockLabel, isBreakingLabel, isVersionHeading, markersIn, pythonVersionOf, withoutMarkers } from './changes.mjs';
import { isMain } from './is-main.mjs';
import { PROJECTS, unreleased } from './python-release.mjs';

// GitHub refuses a release body over 125,000 characters; the notes stay under it with room to spare.
export const MAX_BODY = 120_000;

/** The most characters of the advisory section: a longer report is cut after a whole line, and its last line says how many
 *  were left out and links the full report (the release run, whose release-audit artifact holds it). */
export const MAX_ADVISORIES = 20_000;

/** `report` held to MAX_ADVISORIES, as above. */
export function cappedAdvisories(report, url = '') {
  if (report.length <= MAX_ADVISORIES) return report;
  const lines = report.split('\n');
  const where = url ? `[the release run's release-audit artifact](${url})` : "the release run's release-audit artifact";
  const note = left => `- ...and ${left} more line${left === 1 ? '' : 's'}: the full report is ${where}.`;
  let kept = 0;
  let length = 0;
  while (kept < lines.length && length + lines[kept].length + 1 + note(lines.length - kept - 1).length <= MAX_ADVISORIES) length += lines[kept++].length + 1;
  return [...lines.slice(0, kept), note(lines.length - kept)].join('\n');
}

/** The lines of `version`'s section of a changelog's text as written, its heading left out; undefined when it has none. */
function sectionLines(text, version) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const at = lines.findIndex(line => isVersionHeading(line, version));
  if (at < 0) return undefined;
  let end = lines.findIndex((line, index) => index > at && /^## /.test(line));
  if (end < 0) end = lines.length;
  return lines.slice(at + 1, end);
}

/** The lines of `version`'s section of a changelog's text, its heading left out, the fold's fragment markers taken out (`withoutMarkers`)
 *  and blank lines trimmed: what the release notes show. Throws when it has none or it is empty. */
export function changelogSection(text, version) {
  const lines = sectionLines(text, version);
  if (!lines) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const section = withoutMarkers(lines.join('\n')).trim();
  if (!section) throw new Error(`CHANGELOG.md's section for ${version} is empty`);
  return section;
}

/** The top-level bullets of `lines`, each `{ text, markers }`: the bullet's first paragraph on one line with the markers taken out, and
 *  the fragment markers its entry carries anywhere, nested lines included (a curated entry may keep them there). A nested bullet and a
 *  later paragraph are not part of the text; a block heading ends the entry. */
function topLevelBullets(lines) {
  const bullets = [];
  let bullet;
  let open = false;
  for (const line of lines) {
    if (/^[-*+]\s/.test(line)) {
      bullets.push(bullet = { shown: [line.replace(/^[-*+]\s+/, '')], all: [line] });
      open = true;
    } else if (blockLabel.test(line)) bullet = undefined;
    else if (bullet) {
      bullet.all.push(line);
      if (!line.trim() || /^\s*(?:[-*+]|\d+[.)])\s/.test(line)) open = false;
      else if (open) bullet.shown.push(line);
    }
  }
  return bullets.map(({ shown, all }) => ({
    text: withoutMarkers(shown.join('\n')).split('\n').map(part => part.trim()).filter(Boolean).join(' '),
    markers: markersIn(all.join('\n')),
  }));
}

/** The entries of the **Breaking:** list in `version`'s section of a changelog's text (`topLevelBullets`); none when the section or the
 *  list is missing. */
export function breakingEntries(text, version) {
  const lines = sectionLines(text, version) ?? [];
  const start = lines.findIndex(line => isBreakingLabel(line));
  if (start < 0) return [];
  let end = lines.findIndex((line, index) => index > start && blockLabel.test(line));
  if (end < 0) end = lines.length;
  return topLevelBullets(lines.slice(start + 1, end));
}

/**
 * The notes' opening block: every package changelog's Breaking entries for `version` (`breakingEntries`), each led by the packages it
 * is breaking in, linked to their CHANGELOG.md at the tag, where the entry's details are. An entry whose fragment is in `late` (still in
 * changes/ at the tag: it merged after the release pull request's fold, and the publish job folded it uncommitted) links that fragment
 * at the tag instead, since the tag's CHANGELOG.md does not hold it. An entry the root section holds already (a marker of its, or its
 * words) is left to the root section, which keeps its own Breaking list as written. Entries that share a marker or their words (one
 * fragment naming two packages) are one entry, and an entry that tells two fragments joins the entries of both. `packages` is
 * `[{ directory, name, text }]`; '' when nothing is left.
 */
export function packageBreaking({ packages, root, version, tag, repository, late = new Set() }) {
  const inRoot = topLevelBullets(sectionLines(root, version) ?? []);
  const rootMarkers = new Set(inRoot.flatMap(bullet => bullet.markers));
  const rootWords = new Set(inRoot.map(bullet => bullet.text));
  const same = (a, b) => a.text === b.text || a.markers.some(marker => b.markers.includes(marker));
  const entries = [];
  for (const changelog of packages) {
    for (const entry of breakingEntries(changelog.text, version)) {
      if (rootWords.has(entry.text) || entry.markers.some(marker => rootMarkers.has(marker))) continue;
      const [into, ...joined] = entries.filter(other => same(other, entry));
      if (!into) {
        entries.push({ ...entry, packages: [changelog] });
        continue;
      }
      for (const other of [...joined, { ...entry, packages: [changelog] }]) {
        into.markers.push(...other.markers);
        into.packages.push(...other.packages.filter(one => !into.packages.includes(one)));
        if (entries.includes(other)) entries.splice(entries.indexOf(other), 1);
      }
      into.packages.sort((a, b) => packages.indexOf(a) - packages.indexOf(b));
    }
  }
  if (!entries.length) return '';
  const base = `https://github.com/${repository}/blob/${tag}`;
  const line = ({ text, markers, packages: names }) => {
    const fragment = markers.find(marker => late.has(marker));
    const link = ({ directory, name }) => `[\`${name}\`](${fragment ? `${base}/changes/${fragment}` : `${base}/packages/${directory}/CHANGELOG.md`})`;
    return `- ${names.map(link).join(', ')}: ${text}`;
  };
  return ['**Breaking, by package:**', '', ...entries.map(line)].join('\n');
}

/** The fragments the checkout at `checkout` still has in changes/: at a release tag, the ones that merged after its release pull request's
 *  fold (`packageBreaking`'s `late`). */
export function lateFragments(checkout = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  const folder = join(checkout, 'changes');
  return new Set(existsSync(folder) ? readdirSync(folder).filter(file => file.endsWith('.md') && file !== 'README.md') : []);
}

/** The package changelogs under `changelogRoot` (`packages/<directory>/CHANGELOG.md`, as the release-changelog artifact lays them out),
 *  by directory, each named by its package.json in the checkout at `checkout` (else by its directory). Throws when there are none. */
export function packageChangelogs(changelogRoot, checkout = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  const folder = join(changelogRoot, 'packages');
  const directories = existsSync(folder) ? readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort() : [];
  const changelogs = directories.filter(directory => existsSync(join(folder, directory, 'CHANGELOG.md'))).map(directory => {
    const manifest = join(checkout, 'packages', directory, 'package.json');
    return { directory, name: existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).name : directory, text: readFileSync(join(folder, directory, 'CHANGELOG.md'), 'utf8') };
  });
  if (!changelogs.length) throw new Error(`${folder} holds no package's CHANGELOG.md`);
  return changelogs;
}

/** The release's versions in the checkout at `root`: the workspace's (the server's), the launcher's own line, the Python client's
 *  and the connector's. */
export function releaseVersions(root = resolve(dirname(fileURLToPath(import.meta.url)), '..')) {
  const manifest = path => JSON.parse(readFileSync(join(root, path), 'utf8')).version;
  return { version: manifest('packages/serve/package.json'), launcher: manifest('packages/agentrun/package.json'), python: pythonVersionOf(readFileSync(join(root, 'python/pyproject.toml'), 'utf8')), connector: pythonVersionOf(readFileSync(join(root, 'connector/pyproject.toml'), 'utf8')) };
}

/** The notes' install block. Every field is required. A connector at a development or pre-release version is not released (the
 *  pypi job leaves it out, scripts/python-release.mjs), so its line is left out too: PyPI has no such version to install. */
export function installLines({ version, launcher, python, connector, image, platforms, chart }) {
  for (const [name, value] of Object.entries({ version, launcher, python, connector, image, chart })) if (typeof value !== 'string' || !value) throw new Error(`the install lines need the ${name}`);
  if (!Array.isArray(platforms) || !platforms.length) throw new Error('the install lines need the image\'s platforms');
  return [
    '## Install',
    '',
    `- Server: \`npx @parcha/agentrun-serve@${version}\`; every \`@parcha/agentrun-*\` package of this release is ${version} on npm`,
    `- Launcher and CLI: \`npx @parcha/agentrun@${launcher}\``,
    `- Python client: \`pip install parcha-agentrun==${python}\``,
    ...(unreleased(connector, PROJECTS.connector) ? [] : [`- Source connector: \`pipx install parcha-agentrun-connector==${connector}\` (the \`agentrun-connector\` command)`]),
    `- Server image: \`docker pull ${image}\` (${platforms.join(', ')})`,
    `- Helm chart: \`helm install agentrun ${chart} --version ${version}\``,
  ].join('\n');
}

/**
 * The body: the packages' Breaking block (`packageBreaking`) when there is one, the section, then the install block. After the block, a
 * section that opens with bare bullets is labelled **Changes:**, so its entries don't read as more of the block; a section that opens
 * with a block label of its own (the fold's **Breaking:**) already says what follows. A body over
 * MAX_BODY is cut after a whole line of the block and the section and links the rest: the tag's changes/ fragments, which are what the
 * section was folded from (the fold is not committed at the tag, so CHANGELOG.md there has no section for this version).
 */
export function releaseNotes({ breaking = '', section, install: installOnly, advisories = '', advisoriesUrl = '', tag, repository }) {
  // The release's dependency advisories (the gate's .release/audit-advisories.md), kept with the install lines so a cut
  // never drops them, and held to MAX_ADVISORIES so that kept part always fits.
  const listed = cappedAdvisories(advisories.trim(), advisoriesUrl);
  const install = listed ? `## Dependency advisories\n\n${listed}\n\n${installOnly}` : installOnly;
  const labelled = blockLabel.test(section.split('\n', 1)[0]) ? section : `**Changes:**\n\n${section}`;
  const notes = breaking ? `${breaking}\n\n${labelled}` : section;
  const whole = `${notes}\n\n${install}\n`;
  if (whole.length <= MAX_BODY) return whole;
  const rest = `\n\nThe rest of this release's changes are in [its fragments in changes/ at ${tag}](https://github.com/${repository}/tree/${tag}/changes).\n\n${install}\n`;
  const kept = notes.slice(0, MAX_BODY - rest.length);
  return `${kept.slice(0, kept.lastIndexOf('\n'))}${rest}`;
}

if (isMain(import.meta)) {
  const args = process.argv.slice(2);
  const option = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
  try {
    const tag = option('--tag');
    const versions = releaseVersions();
    if (tag !== `v${versions.version}`) throw new Error(`${tag} is not this checkout's version, v${versions.version}`);
    const repository = process.env.GITHUB_REPOSITORY ?? 'Parcha-ai/agentrun';
    const root = readFileSync(option('--changelog'), 'utf8');
    const section = changelogSection(root, versions.version);
    const changelogRoot = option('--changelog-root');
    const breaking = changelogRoot ? packageBreaking({ packages: packageChangelogs(changelogRoot), root, version: versions.version, tag, repository, late: lateFragments() }) : '';
    const install = installLines({ ...versions, image: option('--image'), platforms: (option('--platforms') ?? '').split(',').filter(Boolean), chart: option('--chart') });
    // --advisories: the gate's report (verify-packages' .release/audit-advisories.md, the publish job's release-audit artifact).
    const advisories = option('--advisories') ? readFileSync(option('--advisories'), 'utf8') : '';
    writeFileSync(option('--out'), releaseNotes({ breaking, section, install, advisories, advisoriesUrl: option('--advisories-url') ?? '', tag, repository }));
    console.log(`Wrote the notes of ${tag}: ${breaking ? `${breaking.split('\n').length - 2} package Breaking entries, ` : ''}its CHANGELOG.md section (${section.split('\n').length} lines) and the install lines.`);
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
