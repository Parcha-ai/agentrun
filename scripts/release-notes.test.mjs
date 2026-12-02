import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fold } from './changes.mjs';
import { breakingEntries, cappedAdvisories, changelogSection, installLines, MAX_ADVISORIES, MAX_BODY, packageBreaking, releaseNotes, releaseVersions } from './release-notes.mjs';

const exec = promisify(execFile);

// The shape the release pull requests of beta.41 to beta.43 wrote: a release with blocks (beta.41), plain bullets with an
// "Upgrading:" sub-bullet (beta.42 and beta.43), and the old heading style below them.
const changelog = `# Changelog

## Unreleased

## 0.1.0-beta.43 (2026-11-17)

- The old learning promotion loop is gone. A learned workflow has one path to serving.
    - DSL: step guards are removed.
    - Upgrading: delete \`guard\` from every learned workflow.
- The Cloudflare relay no longer answers a create with a bare 500 when its container is slow to start.
- Reduce repeated work when importing large Codex histories.
- On Android, a compact \`ui.observe\` lists the rows of a clickable list.
- A tag carried this one past the release pull request's fold.

## 0.1.0-beta.42 (2026-11-17)

- A learned workflow is compiled once and checked once against the agent's own answers.
    - Upgrading: promotion is now by agreement with the agent's own answers.

## 0.1.0-beta.41 (2026-11-16)

**Upgrading and going back:**

- Keep the same data folder and start command, and change only the image. Upgrade the server first, then the runners.
- SQLite keeps schema version 11: the server adds the nullable \`runs.labels\` column.
  Going back is setting the image back to \`v0.1.0-beta.40\`.
- Postgres goes from schema version 14 to 16 at the server's start.
- Going back to beta.40 turns every feed trigger off.

**Breaking:**

- \`@parcha/agentrun-computer\`: \`MachineHost.exec\` is optional.

**Known issues:**

- A feed that answers slowly holds its poll.

**Changes:**

- A feed trigger starts a run for each new item <of a feed> & more.

## 0.1.0-beta.12, 2026-10-09

- Old style heading.
`;

test('the section is the version\'s, as the fold left it: every line under its heading up to the next version, and nothing of the others', () => {
  const beta43 = changelogSection(changelog, '0.1.0-beta.43');
  assert.match(beta43, /^- The old learning promotion loop is gone/);
  assert.match(beta43, /- A tag carried this one past the release pull request's fold\.$/, 'the bullet the publish job\'s fold added is in it');
  assert.doesNotMatch(beta43, /beta\.42|compiled once/);
  const beta41 = changelogSection(changelog, '0.1.0-beta.41');
  assert.match(beta41, /^\*\*Upgrading and going back:\*\*\n\n- Keep the same data folder/);
  assert.match(beta41, /\*\*Known issues:\*\*\n\n- A feed that answers slowly holds its poll\./);
  assert.match(beta41, /<of a feed> & more\.$/);
  assert.equal(changelogSection(changelog, '0.1.0-beta.12'), '- Old style heading.');
  assert.throws(() => changelogSection(changelog, '0.1.0-beta.44'), /CHANGELOG\.md has no section for 0\.1\.0-beta\.44/);
  assert.throws(() => changelogSection(changelog, '0.1.0-beta.4'), /no section for 0\.1\.0-beta\.4\b/, 'beta.4 is not beta.43 or beta.41');
  assert.throws(() => changelogSection('# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.44 (2026-11-18)\n\n## 0.1.0-beta.43 (2026-11-17)\n\n- x\n', '0.1.0-beta.44'), /section for 0\.1\.0-beta\.44 is empty/);
});

test('the section the notes and the post read carries no fragment marker: a marker after a line\'s words goes, a line of markers alone goes with them, and the rest is as written', () => {
  const marked = changelog
    .replace('- The Cloudflare relay no longer answers a create with a bare 500 when its container is slow to start.', '$& <!-- changes/relay-500.md -->')
    .replace('    - Upgrading: delete `guard` from every learned workflow.', '$&\n    <!-- changes/learning-guards.md --> <!-- changes/learning-loop.md -->')
    .replace('- Keep the same data folder and start command, and change only the image. Upgrade the server first, then the runners.', '$& <!-- changes/upgrade.md -->');
  assert.notEqual(marked, changelog);
  for (const version of ['0.1.0-beta.43', '0.1.0-beta.41']) {
    const section = changelogSection(marked, version);
    assert.doesNotMatch(section, /<!--|-->/, version);
    assert.equal(section, changelogSection(changelog, version), `${version} reads as it did before the markers`);
  }
  assert.doesNotMatch(releaseNotes({ section: changelogSection(marked, '0.1.0-beta.43'), install: '## Install\n\n- x', tag: 'v0.1.0-beta.43', repository: 'o/r' }), /<!--/);
});

test('the notes of a section the fold gave a breaking change show the Breaking heading with its bullet under it, in a release pull request\'s section and in a plain one', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentrun-release-notes-fold-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'packages'));
  await mkdir(join(dir, 'changes'));
  const fragments = () => Promise.all([
    writeFile(join(dir, 'changes/late-break.md'), '---\npackages: repo\nkind: breaking\n---\nLate break.\n'),
    writeFile(join(dir, 'changes/late-fix.md'), '---\npackages: repo\nkind: fix\n---\nLate fix.\n'),
  ]);
  const install = '## Install\n\n- x';
  const notes = async version => releaseNotes({ section: changelogSection(await readFile(join(dir, 'CHANGELOG.md'), 'utf8'), version), install, tag: `v${version}`, repository: 'o/r' });
  // beta.41's section, its blocks written by its release pull request, takes what a tag carried past that pull request's fold.
  await writeFile(join(dir, 'CHANGELOG.md'), changelog);
  await fragments();
  await fold(dir, '0.1.0-beta.41', '2026-11-16', { previous: null });
  const curated = await notes('0.1.0-beta.41');
  assert.match(curated, /\n\*\*Breaking:\*\*\n\n- `@parcha\/agentrun-computer`: `MachineHost\.exec` is optional\.\n- Late break\.\n\n\*\*Known issues:\*\*\n/);
  assert.equal(curated.match(/\*\*Breaking:\*\*/g).length, 1, 'one Breaking heading');
  assert.match(curated, /- A feed trigger starts a run for each new item <of a feed> & more\.\n- Late fix\.\n\n## Install\n/);
  // A section of plain bullets, as the fold alone writes one, gets the heading.
  await fragments();
  await fold(dir, '0.1.0-beta.45', '2026-11-18', { previous: null });
  assert.equal(await notes('0.1.0-beta.45'), '**Breaking:**\n\n- Late break.\n\n**Changes:**\n\n- Late fix.\n\n## Install\n\n- x\n');
  // The changelog holds each folded bullet's marker; the notes made from it hold none.
  assert.equal((await readFile(join(dir, 'CHANGELOG.md'), 'utf8')).match(/^- Late fix\. <!-- changes\/late-fix\.md -->$/gm)?.length, 2, 'beta.41\'s and beta.45\'s');
});

test('the install lines name the npm version, the launcher\'s, the Python client\'s, the connector\'s, the image tag with its platforms, and the Helm chart', () => {
  const lines = installLines({ version: '0.1.0-beta.44', launcher: '0.4.12', python: '0.3.12', connector: '0.1.11', image: 'ghcr.io/parcha-ai/agentrun-server:v0.1.0-beta.44', platforms: ['linux/amd64', 'linux/arm64'], chart: 'oci://ghcr.io/parcha-ai/charts/agentrun' });
  assert.equal(lines, [
    '## Install',
    '',
    '- Server: `npx @parcha/agentrun-serve@0.1.0-beta.44`; every `@parcha/agentrun-*` package of this release is 0.1.0-beta.44 on npm',
    '- Launcher and CLI: `npx @parcha/agentrun@0.4.12`',
    '- Python client: `pip install parcha-agentrun==0.3.12`',
    '- Source connector: `pipx install parcha-agentrun-connector==0.1.11` (the `agentrun-connector` command)',
    '- Server image: `docker pull ghcr.io/parcha-ai/agentrun-server:v0.1.0-beta.44` (linux/amd64, linux/arm64)',
    '- Helm chart: `helm install agentrun oci://ghcr.io/parcha-ai/charts/agentrun --version 0.1.0-beta.44`',
  ].join('\n'));
  const held = installLines({ version: '0.1.0-beta.44', launcher: '0.4.12', python: '0.3.12', connector: '0.1.11.dev0', image: 'ghcr.io/parcha-ai/agentrun-server:v0.1.0-beta.44', platforms: ['linux/amd64', 'linux/arm64'], chart: 'oci://ghcr.io/parcha-ai/charts/agentrun' });
  assert.equal(held, lines.split('\n').filter(line => !line.startsWith('- Source connector:')).join('\n'), 'a connector at its development version is not released, so the notes name no version of it to install');
  assert.throws(() => installLines({ version: '0.1.0-beta.44', launcher: '0.4.12', python: '0.3.12', connector: '0.1.11', image: 'i:t', platforms: ['linux/amd64'] }), /chart/);
  assert.throws(() => installLines({ version: '0.1.0-beta.44', launcher: '0.4.12', python: '0.3.12', image: 'i:t', platforms: ['linux/amd64'], chart: 'oci://c' }), /connector/);
  assert.throws(() => installLines({ version: '0.1.0-beta.44', launcher: '0.4.12', python: undefined, image: 'i:t', platforms: ['linux/amd64'] }), /python/);
  assert.throws(() => installLines({ version: '0.1.0-beta.44', launcher: '0.4.12', python: '0.3.12', connector: '0.1.11', image: 'i:t', platforms: [], chart: 'oci://c' }), /platforms/);
});

test('this checkout\'s versions: the workspace\'s, the launcher\'s own line, the Python client\'s and the connector\'s', () => {
  const { version, launcher, python, connector } = releaseVersions();
  for (const value of [version, launcher, python, connector]) assert.match(value, /^\d+\.\d+\.\d+/);
  assert.notEqual(launcher, version, '@parcha/agentrun is on a line of its own');
});

test('the notes are the section, then the install lines; a body over GitHub\'s limit is cut at a line and points at the change fragments at the tag', () => {
  const install = '## Install\n\n- x';
  const section = changelogSection(changelog, '0.1.0-beta.43');
  assert.equal(releaseNotes({ section, install, tag: 'v0.1.0-beta.43', repository: 'o/r' }), `${section}\n\n${install}\n`);
  const long = Array.from({ length: 5000 }, (_, i) => `- Entry ${i} ${'x'.repeat(40)}`).join('\n');
  const cut = releaseNotes({ section: long, install, tag: 'v0.1.0-beta.43', repository: 'o/r' });
  assert.ok(cut.length <= MAX_BODY, `${cut.length} characters`);
  assert.ok(MAX_BODY <= 125_000, 'under GitHub\'s release body limit');
  // CHANGELOG.md at the tag has no section for this version (the fold is not committed); the tag's changes/ fragments are its notes.
  assert.match(cut, /\n- Entry \d+ x+\n\nThe rest of this release's changes are in \[its fragments in changes\/ at v0\.1\.0-beta\.43\]\(https:\/\/github\.com\/o\/r\/tree\/v0\.1\.0-beta\.43\/changes\)\.\n\n## Install\n\n- x\n$/);
  assert.equal(cut.match(/\]\((https:[^)]+)\)/)[1], 'https://github.com/o/r/tree/v0.1.0-beta.43/changes', 'the cut body\'s link is the tag\'s changes/ folder');
});

test('the command writes the notes from a folded changelog and this checkout\'s versions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentrun-release-notes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { version } = releaseVersions();
  await writeFile(join(dir, 'CHANGELOG.md'), changelog.replace('0.1.0-beta.43 (', `${version} (`));
  const script = fileURLToPath(new URL('./release-notes.mjs', import.meta.url));
  await exec(process.execPath, [script, '--tag', `v${version}`, '--changelog', join(dir, 'CHANGELOG.md'), '--image', `ghcr.io/parcha-ai/agentrun-server:v${version}`, '--platforms', 'linux/amd64,linux/arm64', '--chart', 'oci://ghcr.io/parcha-ai/charts/agentrun', '--out', join(dir, 'notes.md')]);
  const notes = await readFile(join(dir, 'notes.md'), 'utf8');
  assert.match(notes, /^- The old learning promotion loop is gone/);
  assert.match(notes, new RegExp(`- Server image: \`docker pull ghcr\\.io/parcha-ai/agentrun-server:v${version.replace(/\./g, '\\.')}\` \\(linux/amd64, linux/arm64\\)\\n`));
  assert.match(notes, new RegExp(`- Helm chart: \`helm install agentrun oci://ghcr\\.io/parcha-ai/charts/agentrun --version ${version.replace(/\./g, '\\.')}\`\\n$`));
  const refused = await exec(process.execPath, [script, '--tag', 'v0.0.1', '--changelog', join(dir, 'CHANGELOG.md'), '--image', 'i:t', '--platforms', 'linux/amd64', '--chart', 'oci://c', '--out', join(dir, 'other.md')]).then(() => null, error => error);
  assert.ok(refused, 'a tag that is not this checkout\'s version stops');
  assert.match(refused.stderr, /v0\.0\.1 is not this checkout's version/);
});

// Package changelogs of one release, as the fold leaves them: serve's Breaking entry has nested bullets and a wrapped first line,
// pi-browser's names the same fragment as serve's second one, and computer's Breaking list is a version older.
const serveChangelog = `# Changelog

## Unreleased

## 0.1.0-beta.79 (2026-12-01)

**Breaking:**

- A server that serves others drops opencode by default. <!-- changes/serve-harnesses.md -->
  Setting \`AGENTRUN_SERVE_HARNESSES\` restores it.
  - \`AGENTRUN_SERVE_HARNESSES\` is a new setting: a comma list of harness ids.
  - A server serves others when any of these holds:
    - a public URL is set;
- Downloads go through the run's Workspace. <!-- changes/downloads-workspace.md -->
  - A long nested detail.

  A second paragraph of the bullet.

**Changes:**

- Jev runs through the gateway. <!-- changes/jev-gateway.md -->

## 0.1.0-beta.78 (2026-11-30)

**Breaking:**

- An older break. <!-- changes/older.md -->
`;
const piBrowserChangelog = `# Changelog

## Unreleased

## 0.1.0-beta.79 (2026-12-01)

**Breaking:**

- Downloads go through the run's Workspace. <!-- changes/downloads-workspace.md -->
- The root has this one already. <!-- changes/root-has-it.md -->

**Changes:**

- A fix.
`;
const computerChangelog = `# Changelog

## Unreleased

## 0.1.0-beta.79 (2026-12-01)

- A fix. <!-- changes/computer-fix.md -->

## 0.1.0-beta.78 (2026-11-30)

**Breaking:**

- An older break.
`;
const rootChangelog = `# Changelog

## Unreleased

## 0.1.0-beta.79 (2026-12-01)

**Breaking:**

- The root has this one already. <!-- changes/root-has-it.md -->

**Changes:**

- Jev runs through the gateway. <!-- changes/jev-gateway.md -->
`;
const packages = [
  { directory: 'computer', name: '@parcha/agentrun-computer', text: computerChangelog },
  { directory: 'pi-browser', name: '@parcha/pi-browser', text: piBrowserChangelog },
  { directory: 'serve', name: '@parcha/agentrun-serve', text: serveChangelog },
];
const at = (directory, tag = 'v0.1.0-beta.79') => `https://github.com/o/r/blob/${tag}/packages/${directory}/CHANGELOG.md`;

test('a package\'s Breaking entries are the top-level bullets of its version\'s Breaking list: a wrapped first line kept, nested bullets and later paragraphs dropped, markers kept for the caller', () => {
  assert.deepEqual(breakingEntries(serveChangelog, '0.1.0-beta.79'), [
    { text: 'A server that serves others drops opencode by default. Setting `AGENTRUN_SERVE_HARNESSES` restores it.', markers: ['serve-harnesses.md'] },
    { text: 'Downloads go through the run\'s Workspace.', markers: ['downloads-workspace.md'] },
  ]);
  assert.deepEqual(breakingEntries(serveChangelog, '0.1.0-beta.78'), [{ text: 'An older break.', markers: ['older.md'] }]);
  assert.deepEqual(breakingEntries(computerChangelog, '0.1.0-beta.79'), [], 'a section with no Breaking list has none');
  assert.deepEqual(breakingEntries(computerChangelog, '0.1.0-beta.80'), [], 'a changelog with no section for the version has none');
});

test('the Breaking block names each package and links its CHANGELOG.md at the tag; an entry the root section holds is left to it, and one fragment breaking in two packages is one entry', () => {
  const block = packageBreaking({ packages, root: rootChangelog, version: '0.1.0-beta.79', tag: 'v0.1.0-beta.79', repository: 'o/r' });
  assert.equal(block, [
    '**Breaking, by package:**',
    '',
    `- [\`@parcha/pi-browser\`](${at('pi-browser')}), [\`@parcha/agentrun-serve\`](${at('serve')}): Downloads go through the run's Workspace.`,
    `- [\`@parcha/agentrun-serve\`](${at('serve')}): A server that serves others drops opencode by default. Setting \`AGENTRUN_SERVE_HARNESSES\` restores it.`,
  ].join('\n'));
  assert.doesNotMatch(block, /<!--|-->/, 'no fragment marker');
  assert.doesNotMatch(block, /new setting|public URL|nested detail|second paragraph/, 'no nested bullet or later paragraph');
  assert.doesNotMatch(block, /root has this one/, 'the root section\'s own Breaking entry is not repeated');
  // An entry with no marker is matched on its words.
  const unmarked = packageBreaking({ packages: [{ directory: 'serve', name: 's', text: serveChangelog.replace(' <!-- changes/serve-harnesses.md -->', '') }], root: rootChangelog.replace('- The root has this one already.', '- A server that serves others drops opencode by default.\n  Setting `AGENTRUN_SERVE_HARNESSES` restores it.\n$&'), version: '0.1.0-beta.79', tag: 'v0.1.0-beta.79', repository: 'o/r' });
  assert.equal(unmarked, `**Breaking, by package:**\n\n- [\`s\`](${at('serve')}): Downloads go through the run's Workspace.`);
});

test('a release with no package Breaking entries has no block, and its notes are what they were', () => {
  const none = packageBreaking({ packages, root: rootChangelog, version: '0.1.0-beta.78', tag: 'v0.1.0-beta.78', repository: 'o/r' });
  assert.equal(packageBreaking({ packages: [packages[0]], root: rootChangelog, version: '0.1.0-beta.79', tag: 'v0.1.0-beta.79', repository: 'o/r' }), '');
  assert.equal(packageBreaking({ packages: [], root: rootChangelog, version: '0.1.0-beta.79', tag: 'v0.1.0-beta.79', repository: 'o/r' }), '');
  assert.equal(none, `**Breaking, by package:**\n\n- [\`@parcha/agentrun-computer\`](${at('computer', 'v0.1.0-beta.78')}), [\`@parcha/agentrun-serve\`](${at('serve', 'v0.1.0-beta.78')}): An older break.`, 'an entry with no marker is one with a marked entry of the same words');
  const section = changelogSection(changelog, '0.1.0-beta.43');
  const install = '## Install\n\n- x';
  assert.equal(releaseNotes({ breaking: '', section, install, tag: 'v0.1.0-beta.43', repository: 'o/r' }), `${section}\n\n${install}\n`);
  assert.equal(releaseNotes({ breaking: '', section, install, tag: 'v0.1.0-beta.43', repository: 'o/r' }), releaseNotes({ section, install, tag: 'v0.1.0-beta.43', repository: 'o/r' }));
});

test('the Breaking block opens the notes, before the root section, and stays whole when a long section is cut under MAX_BODY', () => {
  const breaking = packageBreaking({ packages, root: rootChangelog, version: '0.1.0-beta.79', tag: 'v0.1.0-beta.79', repository: 'o/r' });
  const section = changelogSection(rootChangelog, '0.1.0-beta.79');
  const install = '## Install\n\n- x';
  assert.equal(releaseNotes({ breaking, section, install, tag: 'v0.1.0-beta.79', repository: 'o/r' }), `${breaking}\n\n${section}\n\n${install}\n`);
  const long = Array.from({ length: 5000 }, (_, i) => `- Entry ${i} ${'x'.repeat(40)}`).join('\n');
  const cut = releaseNotes({ breaking, section: long, install, tag: 'v0.1.0-beta.79', repository: 'o/r' });
  assert.ok(cut.length <= MAX_BODY, `${cut.length} characters`);
  assert.ok(cut.startsWith(`${breaking}\n\n**Changes:**\n\n- Entry 0 `), 'the block, then the section under its label');
  assert.match(cut, /\n- Entry \d+ x+\n\nThe rest of this release's changes are in \[its fragments in changes\/ at v0\.1\.0-beta\.79\]\(https:\/\/github\.com\/o\/r\/tree\/v0\.1\.0-beta\.79\/changes\)\.\n\n## Install\n\n- x\n$/);
});

test('after the Breaking block, a root section that opens with bare bullets is labelled **Changes:**; one that opens with a block label of its own is left as written', () => {
  const breaking = packageBreaking({ packages, root: rootChangelog, version: '0.1.0-beta.79', tag: 'v0.1.0-beta.79', repository: 'o/r' });
  const install = '## Install\n\n- x';
  const bare = changelogSection('## 0.1.0-beta.80\n\n- A fix. <!-- changes/fix.md -->\n- Another.\n', '0.1.0-beta.80');
  assert.equal(releaseNotes({ breaking, section: bare, install, tag: 'v0.1.0-beta.80', repository: 'o/r' }), `${breaking}\n\n**Changes:**\n\n${bare}\n\n${install}\n`);
  const labelled = changelogSection(rootChangelog, '0.1.0-beta.79');
  assert.equal(releaseNotes({ breaking, section: labelled, install, tag: 'v0.1.0-beta.79', repository: 'o/r' }), `${breaking}\n\n${labelled}\n\n${install}\n`, 'the root section\'s own **Breaking:** and **Changes:** labels stay as they are');
  assert.equal(releaseNotes({ section: bare, install, tag: 'v0.1.0-beta.80', repository: 'o/r' }), `${bare}\n\n${install}\n`, 'with no Breaking block the section has no label added');
});

test('the command reads the package changelogs under --changelog-root and opens the notes with their Breaking entries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentrun-release-notes-root-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { version } = releaseVersions();
  const as = text => text.replaceAll('0.1.0-beta.79', version);
  await writeFile(join(dir, 'CHANGELOG.md'), as(rootChangelog));
  for (const { directory, text } of packages) {
    await mkdir(join(dir, 'packages', directory), { recursive: true });
    await writeFile(join(dir, 'packages', directory, 'CHANGELOG.md'), as(text));
  }
  const script = fileURLToPath(new URL('./release-notes.mjs', import.meta.url));
  const run = extra => exec(process.execPath, [script, '--tag', `v${version}`, '--changelog', join(dir, 'CHANGELOG.md'), ...extra, '--image', `i:v${version}`, '--platforms', 'linux/amd64', '--chart', 'oci://c', '--out', join(dir, 'notes.md')], { env: { ...process.env, GITHUB_REPOSITORY: 'o/r' } }).then(() => readFile(join(dir, 'notes.md'), 'utf8'));
  const notes = await run(['--changelog-root', dir]);
  assert.ok(notes.startsWith(`**Breaking, by package:**\n\n- [\`@parcha/pi-browser\`](${at('pi-browser', `v${version}`)}), [\`@parcha/agentrun-serve\`](${at('serve', `v${version}`)}): Downloads go`), notes.slice(0, 300));
  assert.match(notes, /\): A server that serves others drops opencode by default\. Setting `AGENTRUN_SERVE_HARNESSES` restores it\.\n\n\*\*Breaking:\*\*\n\n- The root has this one already\.\n/);
  assert.ok(!(await run([])).includes('by package'), 'without --changelog-root the notes are the root section alone');
});

test('an entry\'s markers count wherever the entry holds them: a curated root entry with its marker under its first paragraph still keeps the fragment out of the block', () => {
  const curated = rootChangelog.replace('- The root has this one already. <!-- changes/root-has-it.md -->', '- The root says it in its own words.\n  - Upgrading: nothing to do.\n    <!-- changes/root-has-it.md --> <!-- changes/serve-harnesses.md -->');
  assert.equal(packageBreaking({ packages, root: curated, version: '0.1.0-beta.79', tag: 'v0.1.0-beta.79', repository: 'o/r' }),
    `**Breaking, by package:**\n\n- [\`@parcha/pi-browser\`](${at('pi-browser')}), [\`@parcha/agentrun-serve\`](${at('serve')}): Downloads go through the run's Workspace.`);
  assert.deepEqual(breakingEntries('## 1.0.0\n\n**Breaking:**\n\n- Words.\n  - Detail.\n  <!-- changes/a.md -->\n- Next. <!-- changes/b.md -->\n', '1.0.0'), [{ text: 'Words.', markers: ['a.md'] }, { text: 'Next.', markers: ['b.md'] }]);
});

test('an entry that tells two fragments joins every entry of either: one fragment is never split over two entries', () => {
  const section = bullets => `## 1.0.0\n\n**Breaking:**\n\n${bullets}\n`;
  const block = packageBreaking({ packages: [
    { directory: 'a', name: 'a', text: section('- Fragment A. <!-- changes/a.md -->') },
    { directory: 'b', name: 'b', text: section('- Fragment B. <!-- changes/b.md -->') },
    { directory: 'c', name: 'c', text: section('- A and B, told together. <!-- changes/a.md --> <!-- changes/b.md -->') },
  ], root: '## 1.0.0\n\n- Other.\n', version: '1.0.0', tag: 'v1.0.0', repository: 'o/r' });
  const link = directory => `[\`${directory}\`](${at(directory, 'v1.0.0')})`;
  assert.equal(block, `**Breaking, by package:**\n\n- ${link('a')}, ${link('b')}, ${link('c')}: Fragment A.`);
});

test('an entry the tag still carries as a fragment, folded at the tag after the release pull request\'s fold, links its fragment at the tag: the package changelog there does not hold it', () => {
  const block = packageBreaking({ packages, root: rootChangelog, version: '0.1.0-beta.79', tag: 'v0.1.0-beta.79', repository: 'o/r', late: new Set(['serve-harnesses.md']) });
  assert.equal(block, [
    '**Breaking, by package:**',
    '',
    `- [\`@parcha/pi-browser\`](${at('pi-browser')}), [\`@parcha/agentrun-serve\`](${at('serve')}): Downloads go through the run's Workspace.`,
    '- [`@parcha/agentrun-serve`](https://github.com/o/r/blob/v0.1.0-beta.79/changes/serve-harnesses.md): A server that serves others drops opencode by default. Setting `AGENTRUN_SERVE_HARNESSES` restores it.',
  ].join('\n'));
});

test("the notes list the release audit's advisories before the install lines, and a cut keeps them", () => {
  const section = '- #1: a change.';
  const install = '## Install\n\n- x';
  const advisories = "npm audit names 1 advisory in a clean consumer's production dependencies.\n\n- tar (high): [GHSA-aaaa-bbbb-cccc](u) t, <8.0.0: accepted until 2026-12-15\n";
  assert.equal(releaseNotes({ section, install, advisories, tag: 'v0.1.0-beta.43', repository: 'o/r' }), `${section}\n\n## Dependency advisories\n\n${advisories.trim()}\n\n${install}\n`);
  assert.equal(releaseNotes({ section, install, advisories: '  \n', tag: 'v0.1.0-beta.43', repository: 'o/r' }), `${section}\n\n${install}\n`);
  const cut = releaseNotes({ section: `${'- a long entry.\n'.repeat(MAX_BODY / 8)}`, install, advisories, tag: 'v0.1.0-beta.43', repository: 'o/r' });
  assert.ok(cut.length <= MAX_BODY && cut.endsWith(`## Dependency advisories\n\n${advisories.trim()}\n\n${install}\n`));
});

test('a long advisory report is cut after a whole line to MAX_ADVISORIES, says how many lines it left out and links the full report; the notes stay under MAX_BODY', () => {
  const line = i => `- tar (high): [GHSA-${String(i).padStart(4, '0')}-bbbb-cccc](https://github.com/advisories/x) ${'a title '.repeat(10)}, <8.0.0: not accepted`;
  const report = ['npm audit names 5000 advisories.', '', ...Array.from({ length: 5000 }, (_, i) => line(i))].join('\n');
  const url = 'https://github.com/o/r/actions/runs/1';
  const capped = cappedAdvisories(report, url);
  assert.ok(capped.length <= MAX_ADVISORIES, `${capped.length}`);
  const lines = capped.split('\n');
  assert.ok(report.startsWith(lines.slice(0, -1).join('\n') + '\n'), 'whole lines, from the start');
  const left = report.split('\n').length - (lines.length - 1);
  assert.equal(lines.at(-1), `- ...and ${left} more lines: the full report is [the release run's release-audit artifact](${url}).`);
  assert.equal(cappedAdvisories('short', url), 'short');
  const notes = releaseNotes({ section: `${'- a long entry.\n'.repeat(MAX_BODY / 8)}`, install: '## Install\n\n- x', advisories: report, advisoriesUrl: url, tag: 'v0.1.0-beta.43', repository: 'o/r' });
  assert.ok(notes.length <= MAX_BODY, `${notes.length}`);
  assert.ok(notes.endsWith(`## Dependency advisories\n\n${capped}\n\n## Install\n\n- x\n`));
});
