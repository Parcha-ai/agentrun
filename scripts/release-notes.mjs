// The GitHub release's notes: the version's section of CHANGELOG.md as the release workflow's fold left it (the publish job keeps
// that file as the release-changelog artifact, so the notes say what the published archives' changelogs say), then how to install
// the release: the npm version, the launcher's, the Python client's, and the server image with its platforms.
//   node scripts/release-notes.mjs --tag v0.1.0-beta.44 --changelog <folded CHANGELOG.md> --image <ref> --platforms linux/amd64,linux/arm64 --out <file>
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isVersionHeading, pythonVersionOf, withoutMarkers } from './changes.mjs';
import { isMain } from './is-main.mjs';
import { PROJECTS, unreleased } from './python-release.mjs';

// GitHub refuses a release body over 125,000 characters; the notes stay under it with room to spare.
export const MAX_BODY = 120_000;

/** The lines of `version`'s section of a changelog's text, its heading left out, the fold's fragment markers taken out (`withoutMarkers`)
 *  and blank lines trimmed: what the release notes show. Throws when it has none or it is empty. */
export function changelogSection(text, version) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const at = lines.findIndex(line => isVersionHeading(line, version));
  if (at < 0) throw new Error(`CHANGELOG.md has no section for ${version}`);
  let end = lines.findIndex((line, index) => index > at && /^## /.test(line));
  if (end < 0) end = lines.length;
  const section = withoutMarkers(lines.slice(at + 1, end).join('\n')).trim();
  if (!section) throw new Error(`CHANGELOG.md's section for ${version} is empty`);
  return section;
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
 * The body: the section, then the install block. A section that would take the body over MAX_BODY is cut after a whole line and
 * links the rest: the tag's changes/ fragments, which are what the section was folded from (the fold is not committed at the
 * tag, so CHANGELOG.md there has no section for this version).
 */
export function releaseNotes({ section, install, tag, repository }) {
  const whole = `${section}\n\n${install}\n`;
  if (whole.length <= MAX_BODY) return whole;
  const rest = `\n\nThe rest of this release's changes are in [its fragments in changes/ at ${tag}](https://github.com/${repository}/tree/${tag}/changes).\n\n${install}\n`;
  const kept = section.slice(0, MAX_BODY - rest.length);
  return `${kept.slice(0, kept.lastIndexOf('\n'))}${rest}`;
}

if (isMain(import.meta)) {
  const args = process.argv.slice(2);
  const option = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
  try {
    const tag = option('--tag');
    const versions = releaseVersions();
    if (tag !== `v${versions.version}`) throw new Error(`${tag} is not this checkout's version, v${versions.version}`);
    const section = changelogSection(readFileSync(option('--changelog'), 'utf8'), versions.version);
    const install = installLines({ ...versions, image: option('--image'), platforms: (option('--platforms') ?? '').split(',').filter(Boolean), chart: option('--chart') });
    writeFileSync(option('--out'), releaseNotes({ section, install, tag, repository: process.env.GITHUB_REPOSITORY ?? 'Parcha-ai/agentrun' }));
    console.log(`Wrote the notes of ${tag}: its CHANGELOG.md section (${section.split('\n').length} lines) and the install lines.`);
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
