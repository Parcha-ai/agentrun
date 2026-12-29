import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { bulletOf, fold, hasVersionSection, loadFragments, movedPython, ownVersionPackages, parseFragment, previousRelease, releaseCommit, sectionDate, stalePython, staleOwnVersions, unreleasedEdits, unreleasedSection } from './changes.mjs';
import { packageBreaking } from './release-notes.mjs';

const exec = promisify(execFile);
const script = join(dirname(fileURLToPath(import.meta.url)), 'changes.mjs');
/** changes.mjs and the module it decides it is the command with, into the fixture repository's scripts/. */
const copyScript = async (root) => {
  for (const name of ['changes.mjs', 'is-main.mjs']) await writeFile(join(root, 'scripts', name), await readFile(join(dirname(script), name), 'utf8'));
};
const known = new Set(['@parcha/agentrun-dsl', '@parcha/agentrun-kernel']);
const fragment = (packages, kind, body) => `---\npackages: ${packages}\nkind: ${kind}\n---\n${body}\n`;
/** A changelog's text with the fold's fragment markers taken out: the tests of where a bullet goes read it so; the marker tests read the file whole. */
const readPlain = async path => (await readFile(path, 'utf8')).replace(/ <!-- changes\/[a-z0-9-]+\.md -->/g, '');

const rootLog = '# Changelog\n\n## Unreleased\n\n- Existing root bullet.\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n';
const kernelLog = '# Changelog\n\n## Unreleased\n\n- Existing kernel bullet.\n';

async function repo(fn) {
  const root = await mkdtemp(join(tmpdir(), 'agentrun-changes-'));
  try {
    for (const [directory, name] of [['dsl', '@parcha/agentrun-dsl'], ['run-adapters', '@parcha/agentrun-kernel']]) {
      await mkdir(join(root, 'packages', directory), { recursive: true });
      await writeFile(join(root, 'packages', directory, 'package.json'), JSON.stringify({ name }));
    }
    await mkdir(join(root, 'changes'));
    await writeFile(join(root, 'changes/README.md'), 'How to add a change.\n');
    await writeFile(join(root, 'CHANGELOG.md'), rootLog);
    await writeFile(join(root, 'packages/run-adapters/CHANGELOG.md'), kernelLog);
    // No background maintenance: a commit's detached `git maintenance run --auto` can write in .git while the rm below
    // empties it (ENOTEMPTY). maxRetries covers any other late writer.
    const git = (...args) => exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: root });
    await git('init', '-q', '-b', 'main'); await git('add', '-A'); await git('commit', '-q', '-m', 'base');
    await fn(root, git);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
}

test('a fragment needs front matter, a known package, a known kind and a body without a bullet', () => {
  assert.deepEqual(parseFragment(fragment('@parcha/agentrun-kernel, repo', 'fix', 'Text.'), 'f', known), { packages: ['@parcha/agentrun-kernel', 'repo'], kind: 'fix', body: 'Text.' });
  assert.throws(() => parseFragment('Text.\n', 'f', known), /front matter/);
  assert.throws(() => parseFragment(fragment('@parcha/nope', 'fix', 'Text.'), 'f', known), /not repo or a workspace package/);
  assert.throws(() => parseFragment(fragment('repo', 'chore', 'Text.'), 'f', known), /kind is one of/);
  assert.throws(() => parseFragment(fragment('repo', 'fix', ''), 'f', known), /empty/);
  assert.throws(() => parseFragment(fragment('repo', 'fix', '- Text.'), 'f', known), /without the leading bullet/);
  assert.throws(() => parseFragment('---\npackages: repo\nkind: fix\nextra: 1\n---\nText.\n', 'f', known), /only packages and kind/);
});

test('loadFragments reads changes/ and skips its README', () => repo(async root => {
  await writeFile(join(root, 'changes/b-change.md'), fragment('repo', 'ci', 'B.'));
  await writeFile(join(root, 'changes/a-change.md'), fragment('@parcha/agentrun-dsl', 'feature', 'A.'));
  assert.deepEqual((await loadFragments(root)).map(entry => entry.file), ['a-change.md', 'b-change.md']);
  await writeFile(join(root, 'changes/Bad Name.md'), fragment('repo', 'fix', 'X.'));
  await assert.rejects(loadFragments(root), /lowercase letters/);
}));

test('a fold turns Unreleased into the version, bullets first, and opens a new Unreleased above it', () => repo(async root => {
  await writeFile(join(root, 'changes/runner-fix.md'), fragment('@parcha/agentrun-kernel', 'fix', 'Kernel fix.\n\n- Detail.'));
  await writeFile(join(root, 'changes/dsl-feature.md'), fragment('@parcha/agentrun-dsl', 'feature', 'Core feature.'));
  await writeFile(join(root, 'changes/breaking.md'), fragment('repo', 'breaking', 'Breaking change.'));
  const result = await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.equal(result.folded, 3);
  assert.equal(await readPlain(join(root, 'CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n**Breaking:**\n\n- Breaking change.\n\n**Changes:**\n\n- Existing root bullet.\n- Core feature.\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n');
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Existing kernel bullet.\n- Kernel fix.\n\n  - Detail.\n');
  assert.deepEqual(await loadFragments(root), []);
  const log = await readPlain(join(root, 'CHANGELOG.md'));
  assert.ok(hasVersionSection(log, '0.1.0-beta.13') && !hasVersionSection(log, '0.1.0-beta.1'));
}));

test('a package changelog that holds bullets and gets no fragment is dated by the fold, and a fresh Unreleased opens above it', () => repo(async root => {
  await writeFile(join(root, 'changes/one.md'), fragment('repo', 'fix', 'One.'));
  const result = await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.deepEqual(result.files, ['CHANGELOG.md', 'packages/run-adapters/CHANGELOG.md']);
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Existing kernel bullet.\n');
}));

test('with no fragment at all, a changelog that holds bullets is still dated', () => repo(async root => {
  const result = await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.deepEqual(result.files, ['CHANGELOG.md', 'packages/run-adapters/CHANGELOG.md']);
  assert.match(await readPlain(join(root, 'CHANGELOG.md')), /## Unreleased\n\n## 0\.1\.0-beta\.13 \(2026-10-20\)\n\n- Existing root bullet\.\n/);
}));

test('a package changelog with nothing held and no fragment is untouched, also when it has no Unreleased heading or no file', () => repo(async root => {
  await writeFile(join(root, 'changes/one.md'), fragment('repo', 'fix', 'One.'));
  const emptyLog = '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n';
  await writeFile(join(root, 'packages/run-adapters/CHANGELOG.md'), emptyLog);
  assert.deepEqual((await fold(root, '0.1.0-beta.13', '2026-10-20')).files, ['CHANGELOG.md']);
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')), emptyLog);
  const noHeading = '# Changelog\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n';
  await writeFile(join(root, 'packages/run-adapters/CHANGELOG.md'), noHeading);
  await writeFile(join(root, 'changes/two.md'), fragment('repo', 'fix', 'Two.'));
  await fold(root, '0.1.0-beta.14', '2026-10-21');
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')), noHeading);
  // packages/dsl has no CHANGELOG.md in this repo: the fold does not look for one it was not given.
}));

/** A held package under `root`: its manifest says private, and its changelog holds `log`. */
async function heldPackage(root, log) {
  await mkdir(join(root, 'packages/pi-transport'), { recursive: true });
  await writeFile(join(root, 'packages/pi-transport/package.json'), JSON.stringify({ name: '@parcha/pi-transport', private: true }));
  await writeFile(join(root, 'packages/pi-transport/CHANGELOG.md'), log);
}
const heldLog = '# Changelog\n\n## [Unreleased]\n\n- Held entry.\n';

test("a held package's changelog is never dated: its fragments join its Unreleased section, and a published one is dated as before", () => repo(async root => {
  await heldPackage(root, heldLog);
  await writeFile(join(root, 'changes/held.md'), fragment('@parcha/pi-transport', 'feature', 'Held fragment.\n\n- Detail.'));
  await writeFile(join(root, 'changes/runner.md'), fragment('@parcha/agentrun-kernel', 'fix', 'Kernel fix.'));
  const result = await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.deepEqual(result.files, ['CHANGELOG.md', 'packages/pi-transport/CHANGELOG.md', 'packages/run-adapters/CHANGELOG.md']);
  assert.equal(await readPlain(join(root, 'packages/pi-transport/CHANGELOG.md')),
    '# Changelog\n\n## [Unreleased]\n\n- Held entry.\n- Held fragment.\n\n  - Detail.\n', 'no version heading, the entry kept, the fragment appended');
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Existing kernel bullet.\n- Kernel fix.\n', 'a published package is dated');
  assert.deepEqual(await loadFragments(root), [], 'the held fragment is deleted like every other');
}));

test("held means the manifest says private, not a package's name: a private package is undated, and pi-transport is dated once its hold is lifted", () => repo(async root => {
  await writeFile(join(root, 'packages/run-adapters/package.json'), JSON.stringify({ name: '@parcha/agentrun-kernel', private: true }));
  await heldPackage(root, heldLog);
  await writeFile(join(root, 'packages/pi-transport/package.json'), JSON.stringify({ name: '@parcha/pi-transport' }));
  await writeFile(join(root, 'changes/runner.md'), fragment('@parcha/agentrun-kernel', 'fix', 'Kernel fix.'));
  await writeFile(join(root, 'changes/transport.md'), fragment('@parcha/pi-transport', 'fix', 'Transport fix.'));
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')), '# Changelog\n\n## Unreleased\n\n- Existing kernel bullet.\n- Kernel fix.\n');
  assert.equal(await readPlain(join(root, 'packages/pi-transport/CHANGELOG.md')), '# Changelog\n\n## [Unreleased]\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Held entry.\n- Transport fix.\n');
}));

/** A committed tree with a held package, its entry and `fragments` (name to text); the held changelog is `heldLog`. */
async function heldTree(root, git, fragments) {
  await heldPackage(root, heldLog);
  for (const [name, text] of Object.entries(fragments)) await writeFile(join(root, 'changes', name), text);
  await git('add', '-A'); await git('commit', '-q', '-m', 'held package and its fragments');
}
const heldPath = 'packages/pi-transport/CHANGELOG.md';
/** `heldLog` as the fold leaves it when it adds a breaking change: `breaking` under a Breaking heading, `rest` under Changes. */
const heldBroken = (breaking, rest) => `# Changelog\n\n## [Unreleased]\n\n**Breaking:**\n\n${breaking}\n\n**Changes:**\n\n${rest}\n`;

test("the fold's own change passes the Unreleased check, a held package's appended fragments included", () => repo(async (root, git) => {
  await heldTree(root, git, { 'a-feature.md': fragment('@parcha/pi-transport', 'feature', 'Held feature.'), 'b-breaking.md': fragment('@parcha/pi-transport', 'breaking', 'Held breaking.') });
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.equal(await readPlain(join(root, heldPath)), heldBroken('- Held breaking.', '- Held entry.\n- Held feature.'), 'the breaking change under its heading, the rest under Changes');
  assert.deepEqual(await unreleasedEdits(root, 'HEAD'), { fold: true, edited: [] });
}));

test("a fold that changes only a held package's changelog is still the fold", () => repo(async (root, git) => {
  await heldTree(root, git, { 'held.md': fragment('@parcha/pi-transport', 'fix', 'Held fix.') });
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  await git('checkout', '-q', 'HEAD', '--', 'CHANGELOG.md', 'packages/run-adapters/CHANGELOG.md');
  assert.deepEqual(await unreleasedEdits(root, 'HEAD'), { fold: true, edited: [] });
}));

test("an edit of a held package's Unreleased is still refused: appended by hand, without the fragment gone, or not the fragment's text, or out of the fold's order", () => repo(async (root, git) => {
  await heldTree(root, git, { 'a-feature.md': fragment('@parcha/pi-transport', 'feature', 'Held feature.'), 'b-breaking.md': fragment('@parcha/pi-transport', 'breaking', 'Held breaking.') });
  const append = text => writeFile(join(root, heldPath), text);
  // by hand, no fragment deleted
  await append(`${heldLog}- Written by hand.\n`);
  assert.deepEqual((await unreleasedEdits(root, 'HEAD')).edited, [heldPath]);
  // the fragments deleted, the text appended is not theirs
  await rm(join(root, 'changes/a-feature.md')); await rm(join(root, 'changes/b-breaking.md'));
  await append(`${heldLog}- Something else.\n`);
  assert.deepEqual((await unreleasedEdits(root, 'HEAD')).edited, [heldPath]);
  // their text, headless, as the fold wrote it before a breaking change got its heading
  await append(`${heldLog}- Held breaking.\n- Held feature.\n`);
  assert.deepEqual((await unreleasedEdits(root, 'HEAD')).edited, [heldPath], 'the fold puts a breaking change under its heading');
  // their text, under the headings the other way round
  await append(heldBroken('- Held feature.', '- Held entry.\n- Held breaking.'));
  assert.deepEqual((await unreleasedEdits(root, 'HEAD')).edited, [heldPath]);
  // their text, in the fold's shape, plus a line of the author's
  await append(heldBroken('- Held breaking.', '- Held entry.\n- Held feature.\n- And one more.'));
  assert.deepEqual((await unreleasedEdits(root, 'HEAD')).edited, [heldPath]);
  // the fold's words and shape, without the fragments' markers: the check recomputes what the fold writes, markers included
  await append(heldBroken('- Held breaking.', '- Held entry.\n- Held feature.'));
  assert.deepEqual((await unreleasedEdits(root, 'HEAD')).edited, [heldPath], 'the fold writes each bullet with its marker');
  // exactly the fold's result
  await append(heldBroken('- Held breaking. <!-- changes/b-breaking.md -->', '- Held entry.\n- Held feature. <!-- changes/a-feature.md -->'));
  assert.deepEqual(await unreleasedEdits(root, 'HEAD'), { fold: true, edited: [] });
}));

test("a fragment deleted for another package does not excuse an edit of a held changelog, and a published changelog is never excused by one", () => repo(async (root, git) => {
  await heldTree(root, git, { 'runner.md': fragment('@parcha/agentrun-kernel', 'fix', 'Kernel fix.') });
  await rm(join(root, 'changes/runner.md'));
  await writeFile(join(root, heldPath), `${heldLog}- Kernel fix.\n`);
  assert.deepEqual((await unreleasedEdits(root, 'HEAD')).edited, [heldPath], 'the deleted fragment names run-adapters, not the held package');
  await writeFile(join(root, heldPath), heldLog);
  await writeFile(join(root, 'packages/run-adapters/CHANGELOG.md'), `${kernelLog}- Kernel fix.\n`);
  assert.deepEqual((await unreleasedEdits(root, 'HEAD')).edited, ['packages/run-adapters/CHANGELOG.md'], 'appending to a published changelog is an edit even with its fragment gone');
}));

test("a held package with an empty Unreleased gets its fragment under it, undated", () => repo(async root => {
  await heldPackage(root, '# Changelog\n\n## Unreleased\n');
  await writeFile(join(root, 'changes/held.md'), fragment('@parcha/pi-transport', 'feature', 'First entry.'));
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.equal(await readPlain(join(root, 'packages/pi-transport/CHANGELOG.md')), '# Changelog\n\n## Unreleased\n\n- First entry.\n');
}));

test("a held package with entries and no fragment is left as it is, never dated", () => repo(async root => {
  await heldPackage(root, heldLog);
  await writeFile(join(root, 'changes/one.md'), fragment('repo', 'fix', 'One.'));
  const result = await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.ok(!result.files.includes('packages/pi-transport/CHANGELOG.md'));
  assert.equal(await readPlain(join(root, 'packages/pi-transport/CHANGELOG.md')), heldLog);
}));

test("a held package whose changelog already has the version's section still gets its fragments under Unreleased", () => repo(async root => {
  const dated = '# Changelog\n\n## [Unreleased]\n\n## 0.1.0-beta.13 (2026-10-19)\n\n- Dated by mistake.\n';
  await heldPackage(root, dated);
  await writeFile(join(root, 'changes/held.md'), fragment('@parcha/pi-transport', 'fix', 'Held fix.'));
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.equal(await readPlain(join(root, 'packages/pi-transport/CHANGELOG.md')),
    '# Changelog\n\n## [Unreleased]\n\n- Held fix.\n\n## 0.1.0-beta.13 (2026-10-19)\n\n- Dated by mistake.\n');
}));

test("a held package's changelog without an Unreleased heading is refused when a fragment names it, never silently dropped", () => repo(async root => {
  await heldPackage(root, '# Changelog\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n');
  await writeFile(join(root, 'changes/held.md'), fragment('@parcha/pi-transport', 'fix', 'Held fix.'));
  await assert.rejects(fold(root, '0.1.0-beta.13', '2026-10-20'), /no Unreleased heading to add to/);
  assert.equal((await loadFragments(root)).length, 1, 'nothing was written and the fragment is still there');
}));

test('a second fold with no fragments and an empty Unreleased does nothing', () => repo(async root => {
  await writeFile(join(root, 'changes/one.md'), fragment('repo', 'fix', 'One.'));
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  const folded = await readPlain(join(root, 'CHANGELOG.md'));
  assert.deepEqual((await fold(root, '0.1.0-beta.13', '2026-10-21')).files, []);
  assert.deepEqual((await fold(root, '0.1.0-beta.14', '2026-10-22')).files, []);
  assert.equal(await readPlain(join(root, 'CHANGELOG.md')), folded);
}));

/** `text` with its Unreleased section emptied: the state of a changelog right after a release fold. */
const withEmptyUnreleased = text => text.replace(/(^## Unreleased\n)[\s\S]*?(?=^## )/m, '$1\n');

// A version the real changelog can never hold: a release commit already has its own version's section, and folding that version would take
// the append-to-an-existing-section path instead of the one these tests are about.
const FOLDED = '0.0.0-test.1';
for (const [name, prepare] of [
  ["the repository's own CHANGELOG plus two fragments folds into the released shape", text => text],
  ["the repository's own CHANGELOG with an empty Unreleased plus two fragments folds into the released shape", withEmptyUnreleased],
]) {
  test(name, () => repo(async root => {
    const real = prepare(await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'CHANGELOG.md'), 'utf8'));
    await writeFile(join(root, 'CHANGELOG.md'), real);
    await writeFile(join(root, 'changes/a.md'), fragment('repo', 'feature', 'First new change.'));
    await writeFile(join(root, 'changes/b.md'), fragment('@parcha/agentrun-dsl', 'fix', 'Second new change.'));
    await fold(root, FOLDED, '2026-10-20');
    const folded = await readFile(join(root, 'CHANGELOG.md'), 'utf8');
    const held = unreleasedSection(real).split('\n').slice(1).join('\n').trim();
    const rest = real.slice(real.indexOf('\n## ', real.indexOf('## Unreleased') + 1) + 1);
    assert.equal(folded, `# Changelog\n\n## Unreleased\n\n## ${FOLDED} (2026-10-20)\n\n${held ? `${held}\n` : ''}- First new change. <!-- changes/a.md -->\n- Second new change. <!-- changes/b.md -->\n\n${rest}`.replace(/\n*$/, '\n'));
    assert.equal(unreleasedSection(folded), '## Unreleased\n');
  }));
}

test('a second fold of the same version appends to its section', () => repo(async root => {
  await writeFile(join(root, 'changes/one.md'), fragment('repo', 'fix', 'One.'));
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  await writeFile(join(root, 'changes/two.md'), fragment('repo', 'fix', 'Two.'));
  await fold(root, '0.1.0-beta.13', '2026-10-21');
  const log = await readPlain(join(root, 'CHANGELOG.md'));
  assert.equal(log.match(/## 0\.1\.0-beta\.13/g).length, 1);
  assert.match(log, /- One\.\n- Two\.\n\n## 0\.1\.0-beta\.12/);
}));

const breakingHeadings = text => text.match(/^\*\*Breaking:\*\*$/gm)?.length ?? 0;

test('a breaking change opens a Breaking heading at the top of its section, in the root and a package changelog, and the rest goes under Changes', () => repo(async root => {
  await writeFile(join(root, 'packages/run-adapters/CHANGELOG.md'), '# Changelog\n\n## Unreleased\n');
  await writeFile(join(root, 'changes/a-fix.md'), fragment('repo, @parcha/agentrun-kernel', 'fix', 'A fix.'));
  await writeFile(join(root, 'changes/b-breaks.md'), fragment('repo, @parcha/agentrun-kernel', 'breaking', 'Breaks both.\n\n- What an upgrader does.'));
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.equal(await readPlain(join(root, 'CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n**Breaking:**\n\n- Breaks both.\n\n  - What an upgrader does.\n\n**Changes:**\n\n- Existing root bullet.\n- A fix.\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n');
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n**Breaking:**\n\n- Breaks both.\n\n  - What an upgrader does.\n\n**Changes:**\n\n- A fix.\n');
}));

test('a section of breaking changes alone gets the Breaking heading and nothing else, and a later fix to it goes under a Changes heading, never under Breaking', () => repo(async root => {
  await writeFile(join(root, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n');
  await writeFile(join(root, 'changes/only.md'), fragment('repo', 'breaking', 'Only a break.'));
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.equal(await readPlain(join(root, 'CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n**Breaking:**\n\n- Only a break.\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n');
  await writeFile(join(root, 'changes/then.md'), fragment('repo', 'fix', 'Then a fix.'));
  await writeFile(join(root, 'changes/then-break.md'), fragment('repo', 'breaking', 'Then a break.'));
  await fold(root, '0.1.0-beta.13', '2026-10-21');
  assert.equal(await readPlain(join(root, 'CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n**Breaking:**\n\n- Only a break.\n- Then a break.\n\n**Changes:**\n\n- Then a fix.\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n');
}));

// A release pull request's section, as beta.44's was written: its blocks under bold headings, Breaking among them.
const curated = version => `## ${version} (2026-10-20)\n\n**Upgrading and going back:**\n\n- Keep the data folder.\n\n**Breaking:**\n\n- Curated break.\n\n**Known issues:**\n\n- None new in this release.\n\n**Changes:**\n\n- Curated change.\n`;
const curatedAfter = version => `## ${version} (2026-10-20)\n\n**Upgrading and going back:**\n\n- Keep the data folder.\n\n**Breaking:**\n\n- Curated break.\n- Late break.\n\n  - Detail.\n\n**Known issues:**\n\n- None new in this release.\n\n**Changes:**\n\n- Curated change.\n- Late fix.\n`;

test("a fold into a release pull request's section adds a breaking change under its Breaking heading, never a second one, in the root and a package changelog", () => repo(async root => {
  await writeFile(join(root, 'CHANGELOG.md'), `# Changelog\n\n## Unreleased\n\n${curated('0.1.0-beta.13')}\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n`);
  await writeFile(join(root, 'packages/run-adapters/CHANGELOG.md'), `# Changelog\n\n## Unreleased\n\n${curated('0.1.0-beta.13')}`);
  // What a tag carries past its release pull request's fold, folded by the release workflow into the section that pull request wrote.
  await writeFile(join(root, 'changes/late-break.md'), fragment('repo, @parcha/agentrun-kernel', 'breaking', 'Late break.\n\n- Detail.'));
  await writeFile(join(root, 'changes/late-fix.md'), fragment('repo, @parcha/agentrun-kernel', 'fix', 'Late fix.'));
  await fold(root, '0.1.0-beta.13', '2026-10-20', { previous: null });
  const rootLogAfter = await readPlain(join(root, 'CHANGELOG.md'));
  const kernelAfter = await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md'));
  assert.equal(rootLogAfter, `# Changelog\n\n## Unreleased\n\n${curatedAfter('0.1.0-beta.13')}\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n`);
  assert.equal(kernelAfter, `# Changelog\n\n## Unreleased\n\n${curatedAfter('0.1.0-beta.13')}`);
  assert.deepEqual([breakingHeadings(rootLogAfter), breakingHeadings(kernelAfter)], [1, 1]);
}));

test("a late breaking fragment goes under a Breaking heading in its release's section, the same at the tag and on main", () => repo(async (root, git) => {
  await taggedWithLateFragments(root, git, async () => {
    await writeFile(join(root, 'changes/c-late-break.md'), fragment('repo, @parcha/agentrun-kernel', 'breaking', 'Late break.'));
  });
  const rootSection = '## 0.1.0-beta.13 (2026-10-20)\n\n**Breaking:**\n\n- Late break.\n\n**Changes:**\n\n- Existing root bullet.\n- Early.\n- Late.\n';
  const kernelSection = '## 0.1.0-beta.13 (2026-10-20)\n\n**Breaking:**\n\n- Late break.\n\n**Changes:**\n\n- Late.\n- Late vision.\n';
  // At the tag, as the release workflow folds it: the root's section exists, the kernel's is made.
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.equal(sectionOf(await readPlain(join(root, 'CHANGELOG.md')), '0.1.0-beta.13'), rootSection);
  assert.equal(sectionOf(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')), '0.1.0-beta.13'), kernelSection);
  // On main, the next release's fold puts the same fragments into the same sections.
  await git('checkout', '-q', 'HEAD', '--', '.');
  const next = await fold(root, '0.1.0-beta.14', '2026-10-25');
  assert.deepEqual(next.shipped, ['a-late.md', 'b-late-vision.md', 'c-late-break.md']);
  assert.equal(sectionOf(await readPlain(join(root, 'CHANGELOG.md')), '0.1.0-beta.13'), rootSection);
  assert.equal(sectionOf(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')), '0.1.0-beta.13'), kernelSection);
}));

// A release's tag carries the fragments of pull requests that merged after its release pull request's fold. The release workflow folds
// them at the tag into the archives; the next release's fold puts them into that release's section on main.
const sectionOf = (text, version) => text.slice(text.indexOf(`## ${version}`)).split(/\n(?=## )/)[0];
const emptyVision = '# Changelog\n\n## Unreleased\n';
/** Release 0.1.0-beta.13 folded on main, then two pull requests that merged before its tag: the tag carries their fragments (and
 *  whatever `more` writes beside them). */
async function taggedWithLateFragments(root, git, more = async () => {}) {
  await writeFile(join(root, 'packages/run-adapters/CHANGELOG.md'), emptyVision);
  await writeFile(join(root, 'changes/early.md'), fragment('repo', 'feature', 'Early.'));
  await commitAll(git, 'main before the release');
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  await commitAll(git, 'the release pull request');
  await writeFile(join(root, 'changes/a-late.md'), fragment('repo, @parcha/agentrun-kernel', 'fix', 'Late.'));
  await writeFile(join(root, 'changes/b-late-vision.md'), fragment('@parcha/agentrun-kernel', 'fix', 'Late vision.'));
  await more();
  await commitAll(git, 'two pull requests the queue merged before the tag');
  await git('tag', 'v0.1.0-beta.13');
}

test("the release workflow's fold at the tag puts what the tag carries into the tag's version, and the next release's fold writes that same section on main", () => repo(async (root, git) => {
  await taggedWithLateFragments(root, git);
  // At the tag, as release.yml runs it: the version's date is the root section's, and every fragment there is this release's.
  assert.equal(sectionDate(await readPlain(join(root, 'CHANGELOG.md')), '0.1.0-beta.13'), '2026-10-20');
  const atTag = await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.deepEqual([atTag.folded, atTag.shipped], [2, []]);
  const published = {};
  for (const file of ['CHANGELOG.md', 'packages/run-adapters/CHANGELOG.md']) published[file] = sectionOf(await readFile(join(root, file), 'utf8'), '0.1.0-beta.13');
  // Each bullet a fold writes carries its fragment's marker: the release pull request's (Early), and the tag's into that section (Late).
  assert.equal(published['CHANGELOG.md'], '## 0.1.0-beta.13 (2026-10-20)\n\n- Existing root bullet.\n- Early. <!-- changes/early.md -->\n- Late. <!-- changes/a-late.md -->\n');
  assert.equal(published['packages/run-adapters/CHANGELOG.md'], '## 0.1.0-beta.13 (2026-10-20)\n\n- Late. <!-- changes/a-late.md -->\n- Late vision. <!-- changes/b-late-vision.md -->\n');
  // The workflow does not commit: main still holds the two fragments. The next pull requests and the next release's fold.
  await git('checkout', '-q', 'HEAD', '--', '.');
  await writeFile(join(root, 'changes/next.md'), fragment('repo, @parcha/agentrun-kernel', 'feature', 'Next.'));
  await commitAll(git, 'a pull request after the tag');
  const { stdout: base } = await git('rev-parse', 'HEAD');
  const next = await fold(root, '0.1.0-beta.14', '2026-10-25');
  assert.deepEqual([next.folded, next.shipped, next.previous], [3, ['a-late.md', 'b-late-vision.md'], '0.1.0-beta.13']);
  assert.deepEqual(await loadFragments(root), []);
  for (const file of Object.keys(published)) assert.equal(sectionOf(await readFile(join(root, file), 'utf8'), '0.1.0-beta.13'), published[file], `${file} says for 0.1.0-beta.13 what its archives said`);
  assert.equal(await readPlain(join(root, 'CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.14 (2026-10-25)\n\n- Next.\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Existing root bullet.\n- Early.\n- Late.\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n');
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.14 (2026-10-25)\n\n- Next.\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Late.\n- Late vision.\n', 'the earlier section is made below the new one');
  assert.deepEqual((await unreleasedEdits(root, base.trim())).edited, [], 'the release pull request passes the check: no Unreleased section is edited');
}));

test("a late fragment's own section is made under the release's, never from what Unreleased holds, and the next fold dates both", () => repo(async (root, git) => {
  await taggedWithLateFragments(root, git);
  // An entry under Unreleased is the next release's, not the earlier one's: the earlier section is made beside it, never from it.
  await writeFile(join(root, 'packages/run-adapters/CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n- Held until now.\n');
  await commitAll(git, 'an entry under the kernel\'s Unreleased');
  await fold(root, '0.1.0-beta.14', '2026-10-25');
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.14 (2026-10-25)\n\n- Held until now.\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Late.\n- Late vision.\n');
}));

test("a package held at the tag and published now ships its late fragments in this release, its first; the root's copy of the same fragment stays in the tagged release", () => repo(async (root, git) => {
  const manifest = join(root, 'packages/run-adapters/package.json');
  await writeFile(manifest, JSON.stringify({ name: '@parcha/agentrun-kernel', private: true }));
  await taggedWithLateFragments(root, git);
  assert.deepEqual([...(await previousRelease(root, '0.1.0-beta.14')).held], ['run-adapters']);
  await writeFile(manifest, JSON.stringify({ name: '@parcha/agentrun-kernel' }));
  await commitAll(git, 'the kernel\'s hold is lifted');
  const result = await fold(root, '0.1.0-beta.14', '2026-10-25');
  assert.deepEqual([result.shipped, result.previous], [['a-late.md'], '0.1.0-beta.13'], 'only the root changelog shipped a-late in 0.1.0-beta.13');
  assert.match(await readPlain(join(root, 'CHANGELOG.md')), /## 0\.1\.0-beta\.13 \(2026-10-20\)\n\n- Existing root bullet\.\n- Early\.\n- Late\.\n/);
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.14 (2026-10-25)\n\n- Late.\n- Late vision.\n', 'no 0.1.0-beta.13 section: that release did not publish the kernel');
}));

test("a held package's late fragment joins its Unreleased in the fold's order with the rest, and passes the check", () => repo(async (root, git) => {
  await heldPackage(root, heldLog);
  await taggedWithLateFragments(root, git);
  await writeFile(join(root, 'changes/a-held-late.md'), fragment('@parcha/pi-transport', 'fix', 'Held late.'));
  await commitAll(git, 'a held fragment that merged before the tag');
  await git('tag', '-d', 'v0.1.0-beta.13');
  await git('tag', 'v0.1.0-beta.13');
  await writeFile(join(root, 'changes/z-held-next.md'), fragment('@parcha/pi-transport', 'breaking', 'Held next.'));
  await commitAll(git, 'a held fragment after the tag');
  const { stdout: base } = await git('rev-parse', 'HEAD');
  await fold(root, '0.1.0-beta.14', '2026-10-25');
  assert.equal(await readPlain(join(root, heldPath)), heldBroken('- Held next.', '- Held entry.\n- Held late.'), 'the breaking one under its heading, the fix with the rest');
  assert.deepEqual(await unreleasedEdits(root, base.trim()), { fold: true, edited: [] });
}));

test('a fragment edited after its tag is still the earlier release\'s, by its file name, in the text the tag carried', () => repo(async (root, git) => {
  await taggedWithLateFragments(root, git);
  // A later pull request rewords one and drops a package from the other (as a package's retirement does): the tag published both as they were.
  await writeFile(join(root, 'changes/b-late-vision.md'), fragment('@parcha/agentrun-kernel', 'fix', 'Reworded after the tag.'));
  await writeFile(join(root, 'changes/a-late.md'), fragment('repo', 'fix', 'Late, its kernel dropped.'));
  await writeFile(join(root, 'changes/next.md'), fragment('repo', 'feature', 'Next.'));
  await commitAll(git, 'two fragments changed after the tag, and a new one');
  const previous = await previousRelease(root, '0.1.0-beta.14');
  assert.deepEqual([previous.tag, previous.version, [...previous.carried.keys()]], ['v0.1.0-beta.13', '0.1.0-beta.13', ['a-late.md', 'b-late-vision.md']]);
  assert.equal(await previousRelease(root, '0.1.0-beta.13'), null, 'the tag being folded is never its own previous release');
  const result = await fold(root, '0.1.0-beta.14', '2026-10-25');
  assert.deepEqual([result.folded, result.shipped, result.previous], [3, ['a-late.md', 'b-late-vision.md'], '0.1.0-beta.13']);
  assert.deepEqual(await loadFragments(root), []);
  assert.equal(await readPlain(join(root, 'CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.14 (2026-10-25)\n\n- Next.\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Existing root bullet.\n- Early.\n- Late.\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n');
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Late.\n- Late vision.\n', 'nothing of either is 0.1.0-beta.14\'s');
}));

test('a fragment deleted after its tag, its package retired with it, still goes into the earlier release\'s section, once', () => repo(async (root, git) => {
  await mkdir(join(root, 'packages/retired'));
  await writeFile(join(root, 'packages/retired/package.json'), JSON.stringify({ name: '@parcha/agentrun-retired' }));
  await taggedWithLateFragments(root, git, async () => {
    await writeFile(join(root, 'changes/c-retired.md'), fragment('@parcha/agentrun-retired', 'docs', 'Retired docs.'));
  });
  // A later pull request retires the package and deletes its fragment, and another deletes a late kernel fragment.
  await rm(join(root, 'packages/retired'), { recursive: true });
  await rm(join(root, 'changes/c-retired.md'));
  await rm(join(root, 'changes/b-late-vision.md'));
  await writeFile(join(root, 'changes/next.md'), fragment('repo', 'feature', 'Next.'));
  await commitAll(git, 'the package retired, two fragments deleted, and a new one');
  const { stdout: base } = await git('rev-parse', 'HEAD');
  const result = await fold(root, '0.1.0-beta.14', '2026-10-25');
  assert.deepEqual([result.folded, result.shipped, result.previous], [2, ['a-late.md', 'b-late-vision.md', 'c-retired.md'], '0.1.0-beta.13']);
  const rootAfter = '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.14 (2026-10-25)\n\n- Next.\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Existing root bullet.\n- Early.\n- Late.\n- Retired docs.\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n';
  const kernelAfter = '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Late.\n- Late vision.\n';
  assert.equal(await readPlain(join(root, 'CHANGELOG.md')), rootAfter, 'a retired package\'s bullet goes to the root');
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')), kernelAfter);
  assert.deepEqual((await unreleasedEdits(root, base.trim())).edited, [], 'the release pull request passes the check');
  // The release workflow's fold at this release's tag sees every fragment of the earlier tag deleted: it adds none of them again.
  await commitAll(git, 'the release pull request');
  await git('tag', 'v0.1.0-beta.14');
  const atTag = await fold(root, '0.1.0-beta.14', '2026-10-25');
  assert.deepEqual([atTag.folded, atTag.shipped], [0, []]);
  assert.equal(await readPlain(join(root, 'CHANGELOG.md')), rootAfter);
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')), kernelAfter);
}));

test('a package published at the tag and held now: its deleted fragment is restored nowhere, and its edited one joins Unreleased as it is now, so the check passes and a second fold adds nothing', () => repo(async (root, git) => {
  const transportLog = '# Changelog\n\n## Unreleased\n';
  await mkdir(join(root, 'packages/pi-transport'));
  await writeFile(join(root, 'packages/pi-transport/package.json'), JSON.stringify({ name: '@parcha/pi-transport' }));
  await writeFile(join(root, 'packages/pi-transport/CHANGELOG.md'), transportLog);
  await taggedWithLateFragments(root, git, async () => {
    await writeFile(join(root, 'changes/c-transport-gone.md'), fragment('@parcha/pi-transport', 'fix', 'Transport gone.'));
    await writeFile(join(root, 'changes/d-transport-edit.md'), fragment('@parcha/pi-transport', 'fix', 'Transport edit.'));
  });
  await writeFile(join(root, 'packages/pi-transport/package.json'), JSON.stringify({ name: '@parcha/pi-transport', private: true }));
  await rm(join(root, 'changes/c-transport-gone.md'));
  await writeFile(join(root, 'changes/d-transport-edit.md'), fragment('@parcha/pi-transport', 'fix', 'Transport edited.'));
  await commitAll(git, 'the transport held, one of its fragments deleted and one edited');
  const { stdout: base } = await git('rev-parse', 'HEAD');
  await fold(root, '0.1.0-beta.14', '2026-10-25');
  const transportAfter = `${transportLog}\n- Transport edited.\n`;
  assert.equal(await readPlain(join(root, 'packages/pi-transport/CHANGELOG.md')), transportAfter);
  assert.deepEqual(await unreleasedEdits(root, base.trim()), { fold: true, edited: [] }, 'the release pull request passes the check');
  await commitAll(git, 'the release pull request');
  await git('tag', 'v0.1.0-beta.14');
  await fold(root, '0.1.0-beta.14', '2026-10-25');
  assert.equal(await readPlain(join(root, 'packages/pi-transport/CHANGELOG.md')), transportAfter, 'the fold at the tag adds nothing');
}));

test("a section holds a fragment the tag carried by the fragment's marker, whatever its words: a release pull request's curated lines, the fragments deleted, get nothing added, now or at the tag", () => repo(async (root, git) => {
  await taggedWithLateFragments(root, git);
  // Curated by hand in the release's sections, in words of their own, each keeping its fragment's marker: one line for one fragment,
  // one line for two, and a marker on the second line of an entry.
  const rootLog = (await readFile(join(root, 'CHANGELOG.md'), 'utf8')).replace(/^- Early\.( <!-- changes\/early\.md -->)?\n/m, '- Early.$1\n- The late fix, told by hand. <!-- changes/a-late.md -->\n');
  const kernelLog = '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Two late kernel changes, curated as one.\n  <!-- changes/a-late.md --> <!-- changes/b-late-vision.md -->\n';
  await writeFile(join(root, 'CHANGELOG.md'), rootLog);
  await writeFile(join(root, 'packages/run-adapters/CHANGELOG.md'), kernelLog);
  await rm(join(root, 'changes/a-late.md'));
  await rm(join(root, 'changes/b-late-vision.md'));
  await commitAll(git, 'the release section curated by hand, its fragments deleted');
  const rootBefore = await readFile(join(root, 'CHANGELOG.md'), 'utf8');
  assert.match(rootBefore, /- The late fix, told by hand\. <!-- changes\/a-late\.md -->\n/);
  const result = await fold(root, '0.1.0-beta.14', '2026-10-25');
  assert.deepEqual([result.shipped, result.previous], [[], null], 'nothing goes into 0.1.0-beta.13: its sections carry both markers');
  assert.equal(sectionOf(await readFile(join(root, 'CHANGELOG.md'), 'utf8'), '0.1.0-beta.13'), sectionOf(rootBefore, '0.1.0-beta.13'));
  assert.equal(await readFile(join(root, 'packages/run-adapters/CHANGELOG.md'), 'utf8'), kernelLog);
}));

test("a section holds a fragment the tag carried only by its marker: its bullet word for word, as a whole entry or a nested line, holds nothing, and the fold adds it with the marker", () => repo(async (root, git) => {
  await taggedWithLateFragments(root, git);
  const kernelLog = '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Other.\n  - Late vision.\n- Late vision.\n- Late vision.\n  And more of another entry.\n';
  await writeFile(join(root, 'packages/run-adapters/CHANGELOG.md'), kernelLog);
  await rm(join(root, 'changes/b-late-vision.md'));
  await commitAll(git, 'the kernel section holds the bullet\'s words and no marker, and the fragment is deleted');
  const result = await fold(root, '0.1.0-beta.14', '2026-10-25');
  assert.deepEqual(result.shipped, ['a-late.md', 'b-late-vision.md']);
  assert.equal(await readFile(join(root, 'packages/run-adapters/CHANGELOG.md'), 'utf8'), `${kernelLog}- Late. <!-- changes/a-late.md -->\n- Late vision. <!-- changes/b-late-vision.md -->\n`);
  // Folded once, the marker holds it: the fold at this release's tag adds it again nowhere.
  await commitAll(git, 'the release pull request');
  await git('tag', 'v0.1.0-beta.14');
  const folded = await readFile(join(root, 'packages/run-adapters/CHANGELOG.md'), 'utf8');
  assert.deepEqual((await fold(root, '0.1.0-beta.14', '2026-10-25')).shipped, []);
  assert.equal(await readFile(join(root, 'packages/run-adapters/CHANGELOG.md'), 'utf8'), folded);
}));

test('every fold path writes the marker of the fragment on its bullet\'s first line: a dated section, a held package\'s Unreleased, a section the version has, and an earlier release\'s section', () => repo(async (root, git) => {
  await heldPackage(root, '# Changelog\n\n## Unreleased\n');
  await writeFile(join(root, 'changes/runner-fix.md'), fragment('@parcha/agentrun-kernel', 'fix', 'Kernel fix.\n\n- Detail.'));
  await writeFile(join(root, 'changes/dsl-feature.md'), fragment('@parcha/agentrun-dsl', 'feature', 'Core feature.'));
  await writeFile(join(root, 'changes/breaking.md'), fragment('repo', 'breaking', 'Breaking change.'));
  await writeFile(join(root, 'changes/held.md'), fragment('@parcha/pi-transport', 'fix', 'Held fix.'));
  await commitAll(git, 'four fragments');
  const { stdout: base } = await git('rev-parse', 'HEAD');
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.equal(await readFile(join(root, 'CHANGELOG.md'), 'utf8'),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n**Breaking:**\n\n- Breaking change. <!-- changes/breaking.md -->\n\n**Changes:**\n\n- Existing root bullet.\n- Core feature. <!-- changes/dsl-feature.md -->\n\n## 0.1.0-beta.12, 2026-10-09\n\n- Older.\n');
  assert.equal(await readFile(join(root, 'packages/run-adapters/CHANGELOG.md'), 'utf8'),
    '# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.13 (2026-10-20)\n\n- Existing kernel bullet.\n- Kernel fix. <!-- changes/runner-fix.md -->\n\n  - Detail.\n');
  assert.equal(await readFile(join(root, heldPath), 'utf8'), '# Changelog\n\n## Unreleased\n\n- Held fix. <!-- changes/held.md -->\n');
  assert.deepEqual(await unreleasedEdits(root, base.trim()), { fold: true, edited: [] }, 'the check recomputes the held Unreleased with its marker');
  await commitAll(git, 'the release pull request');
  // A fragment that merged before the tag goes into the version's section at the tag; the next release's fold puts it into the same
  // section on main (an earlier section made new is in the release workflow's test above).
  await writeFile(join(root, 'changes/late.md'), fragment('repo, @parcha/agentrun-kernel', 'fix', 'Late.'));
  await commitAll(git, 'a late fragment');
  await git('tag', 'v0.1.0-beta.13');
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  const atTag = {};
  for (const file of ['CHANGELOG.md', 'packages/run-adapters/CHANGELOG.md']) atTag[file] = sectionOf(await readFile(join(root, file), 'utf8'), '0.1.0-beta.13');
  assert.match(atTag['CHANGELOG.md'], /- Core feature\. <!-- changes\/dsl-feature\.md -->\n- Late\. <!-- changes\/late\.md -->\n$/);
  assert.match(atTag['packages/run-adapters/CHANGELOG.md'], /\n\n {2}- Detail\.\n- Late\. <!-- changes\/late\.md -->\n$/);
  await git('checkout', '-q', 'HEAD', '--', '.');
  await fold(root, '0.1.0-beta.14', '2026-10-25');
  for (const file of Object.keys(atTag)) assert.equal(sectionOf(await readFile(join(root, file), 'utf8'), '0.1.0-beta.13'), atTag[file], file);
}));

test('a late fragment whose release has no dated section in the root changelog is refused, and nothing is written', () => repo(async (root, git) => {
  await taggedWithLateFragments(root, git);
  await writeFile(join(root, 'CHANGELOG.md'), rootLog);
  await commitAll(git, 'the root changelog lost the section');
  await assert.rejects(fold(root, '0.1.0-beta.14', '2026-10-25'), /CHANGELOG\.md has no dated section for 0\.1\.0-beta\.13, whose tag v0\.1\.0-beta\.13 carried a-late\.md, b-late-vision\.md/);
  assert.equal((await loadFragments(root)).length, 2);
}));

test('a fold given the previous release (as the preflight refolds a tag outside the repository) places its fragments as the repository\'s fold does', () => repo(async (root, git) => {
  await taggedWithLateFragments(root, git);
  await writeFile(join(root, 'changes/next.md'), fragment('repo', 'feature', 'Next.'));
  await commitAll(git, 'a pull request after the tag');
  const previous = await previousRelease(root, '0.1.0-beta.14');
  await repo(async elsewhere => {
    for (const path of ['CHANGELOG.md', 'packages/run-adapters/CHANGELOG.md', 'changes/a-late.md', 'changes/b-late-vision.md', 'changes/next.md']) await writeFile(join(elsewhere, path), await readFile(join(root, path), 'utf8'));
    assert.deepEqual((await fold(elsewhere, '0.1.0-beta.14', '2026-10-25', { previous })).shipped, ['a-late.md', 'b-late-vision.md']);
    await fold(root, '0.1.0-beta.14', '2026-10-25');
    for (const path of ['CHANGELOG.md', 'packages/run-adapters/CHANGELOG.md']) assert.equal(await readFile(join(elsewhere, path), 'utf8'), await readFile(join(root, path), 'utf8'), path);
  });
}));

test('the command line folds at the date the root changelog already gives the version, else today', () => repo(async (root, git) => {
  await taggedWithLateFragments(root, git);
  await mkdir(join(root, 'scripts'));
  await copyScript(root);
  const run = spawnSync(process.execPath, [join(root, 'scripts/changes.mjs'), '--fold', '0.1.0-beta.13'], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')), /## 0\.1\.0-beta\.13 \(2026-10-20\)\n/);
  assert.equal(sectionDate('# Changelog\n\n## 0.1.0-beta.12, 2026-10-09\n', '0.1.0-beta.12'), '2026-10-09');
  assert.equal(sectionDate(rootLog, '0.1.0-beta.99'), undefined);
}));

test('a fragment naming two packages folds into each changelog once', () => repo(async root => {
  await writeFile(join(root, 'changes/both.md'), fragment('@parcha/agentrun-kernel, @parcha/agentrun-dsl, repo', 'feature', 'Both.'));
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.equal((await readPlain(join(root, 'CHANGELOG.md'))).match(/- Both\./g).length, 1);
  assert.equal((await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md'))).match(/- Both\./g).length, 1);
}));

test('editing an Unreleased section fails; adding a fragment does not', () => repo(async root => {
  await writeFile(join(root, 'changes/new.md'), fragment('repo', 'fix', 'New.'));
  assert.deepEqual(await unreleasedEdits(root, 'HEAD'), { fold: false, edited: [] });
  await writeFile(join(root, 'CHANGELOG.md'), rootLog.replace('- Existing root bullet.', '- Existing root bullet.\n- Another.'));
  assert.deepEqual((await unreleasedEdits(root, 'HEAD')).edited, ['CHANGELOG.md']);
  await writeFile(join(root, 'packages/run-adapters/CHANGELOG.md'), kernelLog + '- Edited.\n');
  assert.deepEqual((await unreleasedEdits(root, 'HEAD')).edited, ['CHANGELOG.md', 'packages/run-adapters/CHANGELOG.md']);
}));

test('an edit outside an Unreleased section is not an Unreleased edit', () => repo(async root => {
  await writeFile(join(root, 'CHANGELOG.md'), rootLog.replace('- Older.', '- Older, dated.'));
  assert.deepEqual((await unreleasedEdits(root, 'HEAD')).edited, []);
}));

test('the fold passes, also beside a fragment another change adds; filling an Unreleased section does not', () => repo(async (root, git) => {
  await writeFile(join(root, 'changes/pending.md'), fragment('repo', 'fix', 'Pending.'));
  await git('add', '-A'); await git('commit', '-q', '-m', 'a fragment');
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.deepEqual(await unreleasedEdits(root, 'HEAD'), { fold: true, edited: [] });
  await writeFile(join(root, 'changes/extra.md'), fragment('repo', 'fix', 'Extra.'));
  assert.deepEqual(await unreleasedEdits(root, 'HEAD'), { fold: true, edited: [] });
  await writeFile(join(root, 'CHANGELOG.md'), (await readPlain(join(root, 'CHANGELOG.md'))).replace('## Unreleased\n', '## Unreleased\n\n- Sneaked in.\n'));
  assert.deepEqual((await unreleasedEdits(root, 'HEAD')).edited, ['CHANGELOG.md']);
}));

test('a fragment saved with CRLF line endings parses', () => {
  assert.deepEqual(parseFragment(fragment('repo', 'fix', 'Text.\nMore.').replace(/\n/g, '\r\n'), 'f', known), { packages: ['repo'], kind: 'fix', body: 'Text.\nMore.' });
});

test('a misnamed file in changes/ is refused, not skipped', () => repo(async root => {
  for (const name of ['fix.MD', 'fix.txt', '.gitkeep']) {
    await writeFile(join(root, 'changes', name), fragment('repo', 'fix', 'X.'));
    await assert.rejects(loadFragments(root), /nothing else belongs in changes/, name);
    await rm(join(root, 'changes', name));
  }
}));

test('a release of package fragments only still gets the root section the preflight needs', () => repo(async root => {
  await writeFile(join(root, 'changes/runner.md'), fragment('@parcha/agentrun-kernel', 'fix', 'Kernel only.'));
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  await fold(root, '0.1.0-beta.14', '2026-10-21');
  await writeFile(join(root, 'changes/runner2.md'), fragment('@parcha/agentrun-kernel', 'fix', 'Kernel again.'));
  await fold(root, '0.1.0-beta.15', '2026-10-22');
  const log = await readPlain(join(root, 'CHANGELOG.md'));
  assert.ok(hasVersionSection(log, '0.1.0-beta.15'));
  assert.match(log, /## Unreleased\n\n## 0\.1\.0-beta\.15 \(2026-10-22\)\n\n- Package changes only; see the package changelogs\.\n\n## 0\.1\.0-beta\.13 \(2026-10-20\)/);
}));

test('a fold that fails part way leaves every file as it was, so a retry adds nothing twice', { skip: process.getuid?.() === 0 }, () => repo(async root => {
  await writeFile(join(root, 'changes/root.md'), fragment('repo', 'fix', 'Root.'));
  await writeFile(join(root, 'changes/runner.md'), fragment('@parcha/agentrun-kernel', 'fix', 'Kernel.'));
  await chmod(join(root, 'packages/run-adapters/CHANGELOG.md'), 0o444);
  await assert.rejects(fold(root, '0.1.0-beta.13', '2026-10-20'), /EACCES/);
  assert.equal(await readPlain(join(root, 'CHANGELOG.md')), rootLog);
  assert.equal(await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md')), kernelLog);
  assert.deepEqual((await loadFragments(root)).map(entry => entry.file), ['root.md', 'runner.md']);
  await chmod(join(root, 'packages/run-adapters/CHANGELOG.md'), 0o644);
  await fold(root, '0.1.0-beta.13', '2026-10-20');
  assert.equal((await readPlain(join(root, 'CHANGELOG.md'))).match(/- Root\./g).length, 1);
  assert.equal((await readPlain(join(root, 'packages/run-adapters/CHANGELOG.md'))).match(/- Kernel\./g).length, 1);
}));

test('the command line fails an Unreleased edit and passes a fragment', () => repo(async (root, git) => {
  const { stdout: base } = await git('rev-parse', 'HEAD');
  const run = args => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
  // The script validates the repository it lives in; copy it beside the fixture so it reads this one.
  await mkdir(join(root, 'scripts'));
  await copyScript(root);
  const local = args => spawnSync(process.execPath, [join(root, 'scripts/changes.mjs'), ...args], { cwd: root, encoding: 'utf8' });
  await writeFile(join(root, 'changes/ok.md'), fragment('repo', 'fix', 'Ok.'));
  const pass = local(['--check', '--base', base.trim()]);
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /1 fragment\(s\) valid; no Unreleased section edited/);
  await writeFile(join(root, 'CHANGELOG.md'), rootLog.replace('- Existing root bullet.', '- Sneaked in.'));
  const fail = local(['--check', '--base', base.trim()]);
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /Unreleased section is edited in CHANGELOG\.md/);
  assert.equal(run(['--bogus']).status, 1);
}));

test('a bullet indents the continuation lines under the first', () => {
  assert.equal(bulletOf('First.\n\nSecond paragraph.\n- Nested.'), '- First.\n\n  Second paragraph.\n  - Nested.');
});

// The release race: a fold made on one main, merged after another pull request added a fragment.
const bump = async (root, version) => {
  for (const directory of ['dsl', 'run-adapters']) {
    const path = join(root, 'packages', directory, 'package.json');
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), version }));
  }
};
const commitAll = async (git, message) => { await git('add', '-A'); await git('commit', '-q', '-m', message); };
const withVersion = async (root, git) => { await bump(root, '0.1.0-beta.13'); await commitAll(git, 'versions'); };

test('releaseCommit: a version bump is the release, with only the README in changes/ or beside a fragment the fold did not see', () => repo(async (root, git) => {
  await withVersion(root, git);
  const { stdout: base } = await git('rev-parse', 'HEAD');
  await bump(root, '0.1.0-beta.14');
  assert.deepEqual(await releaseCommit(root, base.trim()), { release: true, bumped: ['dsl', 'run-adapters']});
  await writeFile(join(root, 'changes/late.md'), fragment('repo', 'fix', 'Late.'));
  assert.deepEqual(await releaseCommit(root, base.trim()), { release: true, bumped: ['dsl', 'run-adapters']}, 'a late fragment is the release workflow\'s to fold at the tag');
}));
test('releaseCommit: a pull request with fragments and no version change is not a release, also when it adds a package', () => repo(async (root, git) => {
  await withVersion(root, git);
  const { stdout: base } = await git('rev-parse', 'HEAD');
  await writeFile(join(root, 'changes/normal.md'), fragment('repo', 'fix', 'Normal.'));
  await mkdir(join(root, 'packages/new'));
  await writeFile(join(root, 'packages/new/package.json'), JSON.stringify({ name: '@parcha/new', version: '0.0.1' }));
  assert.deepEqual(await releaseCommit(root, base.trim()), { release: false, bumped: [] });
}));
// A package on its own version line: @parcha/agentrun, published at its manifest's version.
const ownPackage = async (root, git, version) => {
  await mkdir(join(root, 'packages/agentrun/lib'), { recursive: true });
  await mkdir(join(root, 'packages/agentrun/test'), { recursive: true });
  await writeFile(join(root, 'packages/agentrun/package.json'), JSON.stringify({ name: '@parcha/agentrun', version, files: ['bin', 'lib', 'README.md'] }));
  await writeFile(join(root, 'packages/agentrun/lib/start.mjs'), 'export const start = 1;\n');
  await writeFile(join(root, 'packages/agentrun/test/start.test.mjs'), 'export {};\n');
  await commitAll(git, 'the own-version package');
  return (await git('rev-parse', 'HEAD')).stdout.trim();
};
const setVersion = async (root, version) => {
  const path = join(root, 'packages/agentrun/package.json');
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), version }));
};

test('a package on its own version line: bumping it beside a fragment is an ordinary pull request, not a release', () => repo(async (root, git) => {
  assert.deepEqual(ownVersionPackages, ['agentrun']);
  await withVersion(root, git);
  const base = await ownPackage(root, git, '0.3.0');
  await writeFile(join(root, 'changes/start.md'), fragment('repo', 'fix', 'Start.'));
  await writeFile(join(root, 'packages/agentrun/lib/start.mjs'), 'export const start = 2;\n');
  await setVersion(root, '0.3.1');
  assert.deepEqual(await releaseCommit(root, base), { release: false, bumped: [] });
  assert.deepEqual(await staleOwnVersions(root, base), []);
}));
test('a package on its own version line that changes a file it publishes and keeps its version is stale; its tests, a bump or a new package are not', () => repo(async (root, git) => {
  await withVersion(root, git);
  assert.deepEqual(await staleOwnVersions(root, (await git('rev-parse', 'HEAD')).stdout.trim()), [], 'a package the base does not have is new');
  const base = await ownPackage(root, git, '0.3.0');
  await writeFile(join(root, 'packages/agentrun/test/start.test.mjs'), 'export const more = 1;\n');
  assert.deepEqual(await staleOwnVersions(root, base), [], 'its tests are not published');
  await writeFile(join(root, 'packages/agentrun/README.md'), 'Start it.\n');
  await commitAll(git, 'a readme');
  assert.deepEqual(await staleOwnVersions(root, base), ['agentrun'], 'the README is published');
  await setVersion(root, '0.3.1');
  assert.deepEqual(await staleOwnVersions(root, base), []);
  await setVersion(root, '0.3.0');
  await writeFile(join(root, 'packages/agentrun/lib/start.mjs'), 'export const start = 2;\n');
  assert.deepEqual(await staleOwnVersions(root, base), ['agentrun']);
}));
test('the command line passes a release commit that carries a fragment (the merge queue put a pull request ahead of it), the release alone and an ordinary change', () => repo(async (root, git) => {
  await withVersion(root, git);
  const { stdout: base } = await git('rev-parse', 'HEAD');
  await mkdir(join(root, 'scripts'));
  await copyScript(root);
  const local = () => spawnSync(process.execPath, [join(root, 'scripts/changes.mjs'), '--check', '--base', base.trim()], { cwd: root, encoding: 'utf8' });
  await writeFile(join(root, 'changes/normal.md'), fragment('repo', 'fix', 'Normal.'));
  assert.equal(local().status, 0, local().stderr);
  await bump(root, '0.1.0-beta.14');
  const beside = local();
  assert.equal(beside.status, 0, beside.stderr);
  await rm(join(root, 'changes/normal.md'));
  const pass = local();
  assert.equal(pass.status, 0, pass.stderr);
}));
test('a pull request that changes the files the command publishes keeps its version: the release sets it, and a pull request that moves it is refused', () => repo(async (root, git) => {
  await withVersion(root, git);
  const base = await ownPackage(root, git, '0.3.0');
  await mkdir(join(root, 'scripts'));
  await copyScript(root);
  const local = () => spawnSync(process.execPath, [join(root, 'scripts/changes.mjs'), '--check', '--base', base], { cwd: root, encoding: 'utf8' });
  await writeFile(join(root, 'changes/start.md'), fragment('@parcha/agentrun', 'fix', 'Start.'));
  await writeFile(join(root, 'packages/agentrun/lib/start.mjs'), 'export const start = 2;\n');
  const pass = local();
  assert.equal(pass.status, 0, pass.stderr);
  await setVersion(root, '0.3.1');
  const fail = local();
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /packages\/agentrun moved its version from 0\.3\.0 to 0\.3\.1; the release sets it \(docs\/releasing\.md\), so a pull request leaves it at 0\.3\.0/);
}));
test('a release commit that changes the files the command publishes and keeps its version is refused; with its next version it passes', () => repo(async (root, git) => {
  await withVersion(root, git);
  const base = await ownPackage(root, git, '0.3.0');
  await mkdir(join(root, 'scripts'));
  await copyScript(root);
  const local = () => spawnSync(process.execPath, [join(root, 'scripts/changes.mjs'), '--check', '--base', base], { cwd: root, encoding: 'utf8' });
  // The release: every workspace package bumped, and the command's pin on the server moved with them.
  await bump(root, '0.1.0-beta.14');
  await writeFile(join(root, 'packages/agentrun/lib/start.mjs'), 'export const start = 2;\n');
  const fail = local();
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /packages\/agentrun changed the files it publishes and kept its version; the release sets its next version in its package\.json/);
  await setVersion(root, '0.3.1');
  const pass = local();
  assert.equal(pass.status, 0, pass.stderr);
}));

// A package that came in behind the workspace version (added after a release bumped the rest) catches up in an ordinary pull
// request: it moves to the version the root package.json already holds at the merge base. A release moves the root too.
const setRoot = (root, version) => writeFile(join(root, 'package.json'), JSON.stringify({ name: 'workspace', private: true, version }));
const behind = async (root, git) => {
  await setRoot(root, '0.1.0-beta.13');
  await withVersion(root, git);
  const path = join(root, 'packages/run-adapters/package.json');
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), version: '0.1.0-beta.12' }));
  await commitAll(git, 'run-adapters came in behind the workspace');
  return (await git('rev-parse', 'HEAD')).stdout.trim();
};
test('releaseCommit: a package that moves to the workspace version the base already holds is catching up, not a release', () => repo(async (root, git) => {
  const base = await behind(root, git);
  await writeFile(join(root, 'changes/catch-up.md'), fragment('@parcha/agentrun-kernel', 'fix', 'Catch up.'));
  const path = join(root, 'packages/run-adapters/package.json');
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), version: '0.1.0-beta.13' }));
  assert.deepEqual(await releaseCommit(root, base), { release: false, bumped: [] });
  // A move to any other version is still a bump.
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), version: '0.1.0-beta.14' }));
  assert.deepEqual(await releaseCommit(root, base), { release: true, bumped: ['run-adapters']});
}));
test('the command line passes a package catching up to the workspace version beside a fragment, and a release of every package with one', () => repo(async (root, git) => {
  const base = await behind(root, git);
  await mkdir(join(root, 'scripts'));
  await copyScript(root);
  const local = () => spawnSync(process.execPath, [join(root, 'scripts/changes.mjs'), '--check', '--base', base], { cwd: root, encoding: 'utf8' });
  await writeFile(join(root, 'changes/catch-up.md'), fragment('@parcha/agentrun-kernel', 'fix', 'Catch up.'));
  const path = join(root, 'packages/run-adapters/package.json');
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), version: '0.1.0-beta.13' }));
  const pass = local();
  assert.equal(pass.status, 0, pass.stderr);
  // The release: the root and every package at the next version, with the fragment unfolded (the release workflow folds it at the tag).
  await setRoot(root, '0.1.0-beta.14');
  await bump(root, '0.1.0-beta.14');
  assert.deepEqual(await releaseCommit(root, base), { release: true, bumped: ['dsl', 'run-adapters']});
  const release = local();
  assert.equal(release.status, 0, release.stderr);
}));

// The Python client, parcha-agentrun: python/pyproject.toml's version is a line of its own, as @parcha/agentrun's is.
const pythonClient = async (root, git, version) => {
  await mkdir(join(root, 'python/agentrun'), { recursive: true });
  await mkdir(join(root, 'python/tests'), { recursive: true });
  await writeFile(join(root, 'python/pyproject.toml'), `[project]\nname = "parcha-agentrun"\nversion = "${version}"\n`);
  await writeFile(join(root, 'python/agentrun/_client.py'), 'START = 1\n');
  await writeFile(join(root, 'python/tests/test_rules.py'), 'MORE = 1\n');
  await commitAll(git, 'the Python client');
  return (await git('rev-parse', 'HEAD')).stdout.trim();
};
const setPythonVersion = async (root, version) => {
  const path = join(root, 'python/pyproject.toml');
  await writeFile(path, (await readFile(path, 'utf8')).replace(/^version = ".*"$/m, `version = "${version}"`));
};

test('the Python client that changes a file it publishes and keeps its version is stale; its tests, a bump or a new client are not', () => repo(async (root, git) => {
  await withVersion(root, git);
  assert.equal(await stalePython(root, (await git('rev-parse', 'HEAD')).stdout.trim()), false, 'a client the base does not have is new');
  const base = await pythonClient(root, git, '0.3.0');
  await writeFile(join(root, 'python/agentrun/_client.py'), 'START = 2\n');
  assert.equal(await stalePython(root, base), false, 'with no release tag, nothing has been published to go stale');
  await writeFile(join(root, 'python/agentrun/_client.py'), 'START = 1\n');
  await git('tag', 'v0.1.0-beta.13');
  await writeFile(join(root, 'python/tests/test_rules.py'), 'MORE = 2\n');
  assert.equal(await stalePython(root, base), false, 'its tests are not published');
  await writeFile(join(root, 'python/README.md'), 'Start it.\n');
  assert.equal(await stalePython(root, base), true, 'the README is published');
  await setPythonVersion(root, '0.3.1');
  assert.equal(await stalePython(root, base), false);
  await setPythonVersion(root, '0.3.0');
  await rm(join(root, 'python/README.md'));
  await writeFile(join(root, 'python/agentrun/_client.py'), 'START = 2\n');
  assert.equal(await stalePython(root, base), true, 'so is the package');
}));

test('a pull request that moves the Python client\'s version is refused; one that starts its line from a pre-release is not', () => repo(async (root, git) => {
  await withVersion(root, git);
  const started = await pythonClient(root, git, '0.3.0a0');
  await setPythonVersion(root, '0.3.0');
  assert.equal(await movedPython(root, started), null, 'a base on a pre-release had no line yet');
  await commitAll(git, 'the line starts');
  const base = (await git('rev-parse', 'HEAD')).stdout.trim();
  await git('tag', 'v0.1.0-beta.13');
  assert.equal(await movedPython(root, base), null);
  await setPythonVersion(root, '0.3.1');
  assert.deepEqual(await movedPython(root, base), { was: '0.3.0', now: '0.3.1' });
  await mkdir(join(root, 'scripts'));
  await copyScript(root);
  const local = () => spawnSync(process.execPath, [join(root, 'scripts/changes.mjs'), '--check', '--base', base], { cwd: root, encoding: 'utf8' });
  const fail = local();
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /python moved its version from 0\.3\.0 to 0\.3\.1; the release sets it \(docs\/releasing\.md\), so a pull request leaves it at 0\.3\.0/);
  await setPythonVersion(root, '0.3.0');
  // A release commit that changes what the client publishes and keeps its version is refused.
  await writeFile(join(root, 'python/agentrun/_client.py'), 'START = 2\n');
  await bump(root, '0.1.0-beta.14');
  const stale = local();
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /python changed the files it publishes and kept its version 0\.3\.0/);
  await setPythonVersion(root, '0.3.1');
  assert.equal(local().status, 0, local().stderr);
}));

test('the connector is held to the same two rules on its own line: its package, backend, tests and provenance are published, other files are not, its development version is never stale, and it starts the line', () => repo(async (root, git) => {
  await withVersion(root, git);
  const setConnector = async (version) => writeFile(join(root, 'connector/pyproject.toml'), `[project]\nname = "parcha-agentrun-connector"\nversion = "${version}"\n`);
  await mkdir(join(root, 'connector/src/agentrun_connector'), { recursive: true });
  await mkdir(join(root, 'connector/tests'), { recursive: true });
  await setConnector('0.1.11.dev0');
  await writeFile(join(root, 'connector/src/agentrun_connector/cli.py'), 'START = 1\n');
  await writeFile(join(root, 'connector/tests/test_cli.py'), 'MORE = 1\n');
  await commitAll(git, 'the connector');
  const started = (await git('rev-parse', 'HEAD')).stdout.trim();
  await git('tag', 'v0.1.0-beta.13');
  await writeFile(join(root, 'connector/src/agentrun_connector/cli.py'), 'START = 2\n');
  assert.equal(await stalePython(root, started, 'connector'), false, 'its package changed since the release, but nothing at its development version is published');
  assert.equal(await stalePython(root, started), false, 'the client is another project');
  // A release that leaves it at its development version passes --check: the release publishes the client alone.
  await mkdir(join(root, 'scripts'));
  await copyScript(root);
  await bump(root, '0.1.0-beta.14');
  const held = spawnSync(process.execPath, [join(root, 'scripts/changes.mjs'), '--check', '--base', started], { cwd: root, encoding: 'utf8' });
  assert.equal(held.status, 0, held.stderr);
  // Nor at a pre-release a release left it at: the tag has 0.1.11rc1, a shipped file changed since, and the version did not move.
  await setConnector('0.1.11rc1');
  await commitAll(git, 'release: the connector at a release candidate');
  await git('tag', 'v0.1.0-beta.14');
  await writeFile(join(root, 'connector/src/agentrun_connector/cli.py'), 'START = 3\n');
  assert.equal(await stalePython(root, started, 'connector'), false, 'nothing at its pre-release is published, whatever changed since');
  await setConnector('0.1.11');
  assert.equal(await stalePython(root, started, 'connector'), false, 'the release bumped it');
  assert.equal(await movedPython(root, started, 'connector'), null, 'a base on its development version had no line yet');
  await commitAll(git, 'release: the connector\'s first version');
  const base = (await git('rev-parse', 'HEAD')).stdout.trim();
  await git('tag', 'v0.1.0-beta.15');
  await writeFile(join(root, 'connector/notes.txt'), 'local\n');
  assert.equal(await stalePython(root, base, 'connector'), false, 'a file its sdist leaves out is not published');
  await rm(join(root, 'connector/notes.txt'));
  for (const path of ['connector/PROVENANCE.md', 'connector/build_support/backend.py', 'connector/tests/test_cli.py']) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), 'changed\n');
    assert.equal(await stalePython(root, base, 'connector'), true, `${path} is published`);
    await rm(join(root, path));
  }
  await setConnector('0.1.12');
  assert.deepEqual(await movedPython(root, base, 'connector'), { was: '0.1.11', now: '0.1.12' }, 'a pull request leaves a published line alone');
}));

test('a pull request whose recorded base predates a release merged since is checked from that release, not read as the release', () => repo(async (root, git) => {
  await withVersion(root, git);
  await pythonClient(root, git, '0.3.0');
  await git('tag', 'v0.1.0-beta.13');
  // The pull request opens here; CI keeps this as its base however far the branch moves.
  const opened = (await git('rev-parse', 'HEAD')).stdout.trim();
  // The release merges: it bumps the workspace and the client and is tagged.
  await bump(root, '0.1.0-beta.14');
  await setPythonVersion(root, '0.3.1');
  await commitAll(git, 'release: 0.1.0-beta.14');
  await git('tag', 'v0.1.0-beta.14');
  // CI checks the pull request merged onto that tip: it regenerated the client and added a fragment, no version moved.
  await writeFile(join(root, 'python/agentrun/_client.py'), 'START = 2\n');
  await writeFile(join(root, 'changes/purge.md'), fragment('repo', 'fix', 'Purge.'));
  await mkdir(join(root, 'scripts'));
  await copyScript(root);
  await commitAll(git, 'the pull request merged onto the tip');
  const local = () => spawnSync(process.execPath, [join(root, 'scripts/changes.mjs'), '--check', '--base', opened], { cwd: root, encoding: 'utf8' });
  const passed = local();
  assert.equal(passed.status, 0, `the release's bumps are not the pull request's: ${passed.stderr}`);
  // Checked from the release, a version the pull request itself moves is still refused, named from the release's.
  await setPythonVersion(root, '0.3.2');
  const moved = local();
  assert.equal(moved.status, 1);
  assert.match(moved.stderr, /python moved its version from 0\.3\.1 to 0\.3\.2/);
}));

test('a client change merged in an earlier pull request is still stale at the release that keeps its version: against the last release tag, not the release pull request\'s base', () => repo(async (root, git) => {
  await withVersion(root, git);
  await pythonClient(root, git, '0.3.0');
  await git('tag', 'v0.1.0-beta.13');
  // Pull request 1 changes the client and, as a pull request does, leaves its version; it merges.
  await writeFile(join(root, 'python/agentrun/_client.py'), 'START = 2\n');
  await commitAll(git, 'pull request 1: the client changes');
  const merged = (await git('rev-parse', 'HEAD')).stdout.trim();
  // Pull request 2 is the release: its base is pull request 1's merge, and it bumps the workspace, not the client.
  await bump(root, '0.1.0-beta.14');
  assert.equal(await stalePython(root, merged), true, 'what the client publishes differs from the last release\'s, though not from this base');
  await setPythonVersion(root, '0.3.1');
  assert.equal(await stalePython(root, merged), false, 'bumped, it publishes');
  await setPythonVersion(root, '0.3.0');
  await writeFile(join(root, 'python/agentrun/_client.py'), 'START = 1\n');
  await commitAll(git, 'pull request 3: the change undone');
  assert.equal(await stalePython(root, merged), false, 'the same files as the last release: nothing new to publish');
}));

// A fragment a release folded, back in changes/: a merge of main whose merge base predates the squash that deleted it nets main's
// add-then-delete to nothing, and the branch's add wins. The next fold would write its bullet a second time.
const keychain = 'claude-keychain-drop-backoff.md';
const keychainText = 'On macOS, a hung delete of the Keychain item a sign-in left no longer holds up each signed-in status check.';
const keychainMarker = `<!-- changes/${keychain} -->`;
const releasedKernelLog = entry => `# Changelog\n\n## Unreleased\n\n## 0.1.0-beta.61 (2026-11-20)\n\n${entry}\n\n## 0.1.0-beta.60 (2026-11-18)\n\n- Older.\n`;
/** `node scripts/changes.mjs --check [--base <base>]` run on the fixture, the script copied beside it so it reads this repository. */
const checkAt = async (root, base) => {
  await mkdir(join(root, 'scripts'), { recursive: true });
  await copyScript(root);
  return spawnSync(process.execPath, [join(root, 'scripts/changes.mjs'), '--check', ...(base ? ['--base', base] : [])], { cwd: root, encoding: 'utf8' });
};

test('--check excludes migration notes in fragments shipped on or off main', () => repo(async (root, git) => {
  const dir = join(root, 'packages/serve/src/store/postgres/migrations');
  await mkdir(dir, { recursive: true });
  await writeFile(join(root, 'packages/serve/package.json'), JSON.stringify({ name: '@parcha/agentrun-serve' }));
  const note = join(root, 'changes/store.md');
  const serve = body => fragment('@parcha/agentrun-serve', 'feature', body);
  await writeFile(note, serve('Previously shipped.'));
  await commitAll(git, 'changes on main at the cut');
  const base = (await git('rev-parse', 'HEAD')).stdout.trim();
  await git('checkout', '-q', '-b', 'cut');
  await git('rm', '-q', 'changes/store.md');
  await commitAll(git, 'release off main consumes the fragment');
  await git('tag', 'v0.1.0-beta.13');
  await git('checkout', '-q', '-');
  await writeFile(join(dir, '0046_extra.sql'), 'SELECT 1;');
  const step = serve('Migration `0046_extra.sql` (expand).');
  await writeFile(note, step);
  await commitAll(git, 'reuse the shipped filename');
  const result = await checkAt(root, base);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /0046_extra\.sql/);
  await writeFile(join(root, 'changes/new-step.md'), step);
  await git('add', 'changes/new-step.md');
  const fresh = await checkAt(root, base);
  assert.equal(fresh.status, 0, fresh.stderr);
  // A tag on main can also carry a late fragment whose original text already shipped.
  await git('tag', 'v0.1.0-beta.14', base);
  const onMain = await checkAt(root, base);
  assert.equal(onMain.status, 0, onMain.stderr);
}));

test('--check asks a pull request for a step only for the migrations it adds, not one a release cut since its base shipped', () => repo(async (root, git) => {
  const dir = join(root, 'packages/serve/src/store/postgres/migrations');
  await mkdir(dir, { recursive: true });
  await writeFile(join(root, 'packages/serve/package.json'), JSON.stringify({ name: '@parcha/agentrun-serve' }));
  const serve = body => fragment('@parcha/agentrun-serve', 'feature', body);
  await writeFile(join(dir, '0045_prior.sql'), 'SELECT 1;');
  await commitAll(git, 'prior schema');
  const opened = (await git('rev-parse', 'HEAD')).stdout.trim();
  await git('checkout', '-q', '-b', 'pr');
  await writeFile(join(root, 'packages/dsl/notes.txt'), 'A change with no migration.\n');
  await commitAll(git, 'the pull request, on the base it opened on');
  // Main adds a migration with its step after the pull request opened, and a release cut off main ships both.
  await git('checkout', '-q', 'main');
  await writeFile(join(dir, '0047_attempts.sql'), 'SELECT 1;');
  await writeFile(join(root, 'changes/attempts.md'), serve('Migration `0047_attempts.sql` (expand).'));
  await commitAll(git, 'a migration on main');
  await git('checkout', '-q', '-b', 'cut');
  await git('rm', '-q', 'changes/attempts.md');
  await commitAll(git, 'release off main consumes the fragment');
  await git('tag', 'v0.1.0-beta.13');
  await git('checkout', '-q', 'main');
  const tip = (await git('rev-parse', 'HEAD')).stdout.trim();
  // CI checks the pull request merged onto main's tip, against the base its event recorded (or, in the queue, the tip).
  const merged = async () => {
    await git('checkout', '-q', '-B', 'merge-ref', 'main');
    await git('merge', '-q', '--no-ff', '-m', 'merge', 'pr');
  };
  const onPr = async (change, message) => {
    await git('checkout', '-q', 'pr');
    await change();
    await commitAll(git, message);
    await merged();
  };
  const both = async () => [await checkAt(root, opened), await checkAt(root, tip)];

  await merged();
  for (const result of await both()) assert.equal(result.status, 0, result.stderr);

  const step = 'Migration `0048_own.sql` (expand).';
  await onPr(() => writeFile(join(dir, '0048_own.sql'), 'SELECT 1;'), 'its own migration, no step');
  for (const result of await both()) {
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /0048_own\.sql/);
    assert.doesNotMatch(result.stderr, /0047_attempts\.sql/);
  }

  await onPr(() => writeFile(join(root, 'changes/own.md'), serve(step)), 'its step');
  for (const result of await both()) assert.equal(result.status, 0, result.stderr);
}));

test('--check requires a step in the serve changelog for each new Postgres migration', () => repo(async (root, git) => {
  const dir = join(root, 'packages/serve/src/store/postgres/migrations');
  await mkdir(dir, { recursive: true });
  const manifest = join(root, 'packages/serve/package.json');
  const setVersion = version => writeFile(manifest, JSON.stringify({ name: '@parcha/agentrun-serve', version }));
  await setVersion('0.1.0-beta.12');
  const log = join(root, 'packages/serve/CHANGELOG.md');
  await writeFile(log, '# Changelog\n\n## Unreleased\n');
  const expand = 'Migration `0046_extra.sql` (expand).';
  const contract = 'Migration `0047_cleanup.sql` (contract).';
  const note = join(root, 'changes/two-steps.md');
  const serve = body => fragment('@parcha/agentrun-serve', 'feature', body);
  await writeFile(join(dir, '0045_prior.sql'), 'SELECT 1;');
  await writeFile(note, serve(expand));
  await commitAll(git, 'prior schema and unchanged note');
  const base = (await git('rev-parse', 'HEAD')).stdout.trim();
  for (const name of ['0046_extra.check.sql', '0046_extra.sql', '0047_cleanup.sql']) {
    await writeFile(join(dir, name), 'SELECT 1;');
  }
  await commitAll(git, 'two migrations and one companion check');
  const missing = await checkAt(root, base);
  assert.equal(missing.status, 1, missing.stdout);
  assert.match(missing.stderr, /0046_extra\.sql/);
  assert.match(missing.stderr, /0047_cleanup\.sql/);
  assert.doesNotMatch(missing.stderr, /0045_prior|\.check\.sql/);
  for (const body of [
    fragment('repo', 'docs', expand + '\n' + contract),
    serve(expand),
    serve(expand + '\n' + contract.replace('contract', 'cleanup')),
    serve(expand + '\n' + contract + '\n' + contract.replace('contract', 'expand')),
  ]) {
    await writeFile(note, body);
    const result = await checkAt(root, base);
    assert.equal(result.status, 1, body);
    assert.match(result.stderr, /0047_cleanup\.sql/);
  }
  await writeFile(note, serve('Update the store.\n' + expand + '\n' + contract));
  const ready = await checkAt(root, base);
  assert.equal(ready.status, 0, ready.stderr);
  await fold(root, '0.1.0-beta.13', '2026-10-10', { previous: null });
  const text = await readFile(log, 'utf8');
  for (const step of [expand, contract]) assert.ok(text.includes(step), text);
  assert.equal((await checkAt(root, base)).status, 1, 'no release version bump');
  await setVersion('0.1.0-beta.13');
  await commitAll(git, 'fold the migration notes and release serve');
  // Checked at its own tag, the release still owes its migrations' steps: it is the release shipping them.
  await git('tag', 'v0.1.0-beta.13');
  const folded = await checkAt(root, base);
  assert.equal(folded.status, 0, folded.stderr);
  for (const invalid of [
    text.replace('0.1.0-beta.13', '0.1.0-beta.12'),
    text.replace('Update the store.', expand),
    text.replace('  ' + expand, '- ' + expand),
  ]) {
    await writeFile(log, invalid);
    const result = await checkAt(root, base);
    assert.equal(result.status, 1, invalid);
    assert.match(result.stderr, /0046_extra\.sql/);
  }
  await writeFile(log, text.replace('Update the store.', expand).replace('  ' + expand + '\n', ''));
  const firstLine = await checkAt(root, base);
  assert.equal(firstLine.status, 0, firstLine.stderr);
  await writeFile(join(root, 'changes/late.md'), serve(contract));
  await git('add', 'changes/late.md');
  assert.equal((await checkAt(root, base)).status, 1, 'a late fragment duplicates a folded step');
}));

test('--check requires backup advice in the release notes for new runner-breaking Postgres migrations', () => repo(async (root, git) => {
  const migrations = join(root, 'packages/serve/src/store/postgres/migrations');
  await mkdir(migrations, { recursive: true });
  await writeFile(join(root, 'packages/serve/package.json'), JSON.stringify({ name: '@parcha/agentrun-serve' }));
  const serveLog = join(root, 'packages/serve/CHANGELOG.md');
  await writeFile(serveLog, '# Changelog\n\n## Unreleased\n');
  await writeFile(join(migrations, '0040_old.sql'), '-- runners: breaking\nSELECT 1;\n');
  const note = join(root, 'changes/pg-backup.md');
  const advice = 'Back up your Postgres store before upgrading: this release applies 0042_breaking.sql.';
  await writeFile(note, fragment('@parcha/agentrun-serve', 'breaking', advice));
  await commitAll(git, 'install the prior schema and an unrelated draft fragment');
  const base = (await git('rev-parse', 'HEAD')).stdout.trim();

  await writeFile(join(migrations, '0041_additive.sql'), 'SELECT 1;\n-- runners: breaking\n');
  await commitAll(git, 'add an additive migration');
  assert.equal((await checkAt(root, base)).status, 0);

  await writeFile(join(migrations, '0042_breaking.sql'), '-- Change the runner floor.\n\n-- runners: breaking\nSELECT 1;\n');
  await commitAll(git, 'add a runner-breaking migration');
  const missing = await checkAt(root, base);
  assert.equal(missing.status, 1, missing.stdout);
  assert.ok(missing.stderr.includes(advice), missing.stderr);
  assert.doesNotMatch(missing.stderr, /004[01]_/);

  await writeFile(note, fragment('@parcha/agentrun-serve', 'fix', `Runner upgrade.\n\n${advice}`));
  await commitAll(git, 'write the advice outside the breaking notes');
  assert.equal((await checkAt(root, base)).status, 1);
  await writeFile(note, fragment('@parcha/agentrun-serve', 'breaking', `Runner upgrade.\n\n${advice}`));
  await commitAll(git, 'put the advice in a later paragraph');
  const belowFold = await checkAt(root, base);
  assert.equal(belowFold.status, 1, belowFold.stdout);
  assert.ok(belowFold.stderr.includes(advice), belowFold.stderr);

  await writeFile(note, fragment('@parcha/agentrun-serve', 'breaking', `Runner upgrade.\n${advice}`));
  await commitAll(git, 'put the advice in the release note paragraph');
  const ready = await checkAt(root, base);
  assert.equal(ready.status, 0, ready.stderr);
  const version = '0.1.0-beta.13';
  await fold(root, version, '2026-10-10', { previous: null });
  const breaking = packageBreaking({
    packages: [{ directory: 'serve', name: '@parcha/agentrun-serve', text: await readFile(serveLog, 'utf8') }],
    root: await readFile(join(root, 'CHANGELOG.md'), 'utf8'),
    version,
    tag: `v${version}`,
    repository: 'example/agentrun',
  });
  assert.ok(breaking.includes(advice), breaking);
  await writeFile(join(root, 'packages/serve/package.json'), JSON.stringify({ name: '@parcha/agentrun-serve', version }));
  const folded = await checkAt(root, base);
  assert.equal(folded.status, 0, folded.stderr);
  const text = await readFile(serveLog, 'utf8');
  for (const invalid of [text.replace('Breaking', 'Changes'), text.replace('  ' + advice, '\n  ' + advice)]) {
    await writeFile(serveLog, invalid);
    const result = await checkAt(root, base);
    assert.equal(result.status, 1, invalid);
    assert.ok(result.stderr.includes(advice), result.stderr);
  }
}));
/** The kernel changelog `log` committed (the release that folded it), then the fragment re-added: what `--check` says, with and without a base. */
const reAdded = async (root, git, log, body = keychainText) => {
  await writeFile(join(root, 'packages/run-adapters/CHANGELOG.md'), log);
  await commitAll(git, 'the release folded the fragment and deleted it');
  const base = (await git('rev-parse', 'HEAD')).stdout.trim();
  await writeFile(join(root, 'changes', keychain), fragment('@parcha/agentrun-kernel', 'fix', body));
  return [await checkAt(root, base), await checkAt(root)];
};
const refusal = version => new RegExp(`changes/claude-keychain-drop-backoff\\.md: packages/run-adapters/CHANGELOG\\.md has it in its ${version.replace(/\./g, '\\.')} section \\(its (marker|bullet)\\); this fragment was released in ${version.replace(/\./g, '\\.')}; delete it \\(git rm changes/claude-keychain-drop-backoff\\.md\\)`);

test("--check refuses a fragment whose marker a released section carries, in the fold's words or curated ones, and names the changelog, the version and what to do", async () => {
  for (const entry of [`- ${keychainText} ${keychainMarker}`, `- The hung Keychain delete, told by hand. ${keychainMarker}`]) {
    await repo(async (root, git) => {
      for (const run of await reAdded(root, git, releasedKernelLog(entry))) {
        assert.equal(run.status, 1, run.stdout);
        assert.match(run.stderr, refusal('0.1.0-beta.61'));
        assert.match(run.stderr, /\(its marker\)/);
      }
    });
  }
});

test('--check refuses a fragment whose exact bullet a released section holds with its marker dropped by hand', () => repo(async (root, git) => {
  for (const run of await reAdded(root, git, releasedKernelLog(`- ${keychainText}`), `${keychainText}\n\nA paragraph the bullet carries under it.`)) {
    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stderr, refusal('0.1.0-beta.61'));
    assert.match(run.stderr, /\(its bullet\)/);
  }
}));

test('--check passes a fragment whose marker or bullet sits only under Unreleased, or nowhere', async () => {
  const underUnreleased = `# Changelog\n\n## Unreleased\n\n- ${keychainText} ${keychainMarker}\n\n## 0.1.0-beta.60 (2026-11-18)\n\n- Older.\n`;
  for (const log of [underUnreleased, releasedKernelLog('- Something else.')]) {
    await repo(async (root, git) => {
      for (const run of await reAdded(root, git, log)) {
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, /1 fragment\(s\) valid/);
      }
    });
  }
});

test("--check passes a late fragment the previous release's tag carried while that release's section carries its marker by hand; a fragment its release pull request folded, re-added, is refused", () => repo(async (root, git) => {
  await taggedWithLateFragments(root, git);
  const tag = (await git('rev-parse', 'HEAD')).stdout.trim();
  // A pull request curates the tagged release's root section by hand, keeping the late fragment's marker, before the next fold.
  const curated = (await readFile(join(root, 'CHANGELOG.md'), 'utf8')).replace(/^(- Early\. <!-- changes\/early\.md -->\n)/m, '$1- The late fix, told by hand. <!-- changes/a-late.md -->\n');
  await writeFile(join(root, 'CHANGELOG.md'), curated);
  await commitAll(git, 'the release section curated by hand, the late fragments still in changes/');
  const late = await checkAt(root, tag);
  assert.equal(late.status, 0, late.stderr);
  assert.match(late.stdout, /2 fragment\(s\) valid/);
  // early.md was folded by the release pull request, so the tag never carried it: back in changes/, it would be written twice.
  await writeFile(join(root, 'changes/early.md'), fragment('repo', 'feature', 'Early.'));
  const early = await checkAt(root, tag);
  assert.equal(early.status, 1, early.stdout);
  assert.match(early.stderr, /changes\/early\.md: CHANGELOG\.md has it in its 0\.1\.0-beta\.13 section \(its marker\); this fragment was released in 0\.1\.0-beta\.13; delete it \(git rm changes\/early\.md\)/);
  assert.doesNotMatch(early.stderr, /a-late\.md/);
  // The window is the fold's own: the next fold finds the marker and writes the late fragment's bullet nowhere a second time.
  await rm(join(root, 'changes/early.md'));
  await fold(root, '0.1.0-beta.14', '2026-10-25');
  assert.equal((await readFile(join(root, 'CHANGELOG.md'), 'utf8')).match(/<!-- changes\/a-late\.md -->/g).length, 1);
}));

test("--check passes a late fragment the tag carried only where that release's section carries its marker, on any line of the entry: its exact bullet copied in without the marker is refused, as the next fold would write it again", async () => {
  const rows = [
    { entry: '- Late.\n  <!-- changes/a-late.md -->\n', status: 0, lates: 1 },
    { entry: '- Late.\n', status: 1, lates: 2 },
  ];
  for (const { entry, status, lates } of rows) {
    await repo(async (root, git) => {
      await taggedWithLateFragments(root, git);
      const tag = (await git('rev-parse', 'HEAD')).stdout.trim();
      const curated = (await readFile(join(root, 'CHANGELOG.md'), 'utf8')).replace(/^(- Early\. <!-- changes\/early\.md -->\n)/m, `$1${entry}`);
      await writeFile(join(root, 'CHANGELOG.md'), curated);
      await commitAll(git, 'the release section curated by hand, the late fragments still in changes/');
      const run = await checkAt(root, tag);
      assert.equal(run.status, status, `${JSON.stringify(entry)}\n${run.stdout}${run.stderr}`);
      if (status) {
        assert.match(run.stderr, /^changes\/a-late\.md: CHANGELOG\.md has it in its 0\.1\.0-beta\.13 section \(its bullet\); this fragment was released in 0\.1\.0-beta\.13; delete it \(git rm changes\/a-late\.md\)$/m);
        assert.doesNotMatch(run.stderr, /b-late-vision\.md/);
      } else assert.match(run.stdout, /2 fragment\(s\) valid/);
      // What the check stands for: the next fold skips the late fragment only where the section carries its marker.
      await fold(root, '0.1.0-beta.14', '2026-10-25');
      const section = sectionOf(await readFile(join(root, 'CHANGELOG.md'), 'utf8'), '0.1.0-beta.13');
      assert.equal(section.split('\n').filter(line => line.replace(/ <!-- changes\/[a-z0-9-]+\.md -->/g, '') === '- Late.').length, lates, section);
    });
  }
});

/** What `--check` (no base) says on a fixture holding the one fragment `file` with `text`. */
const checkFragment = async (file, text) => {
  let run;
  await repo(async root => {
    await writeFile(join(root, 'changes', file), text);
    run = await checkAt(root);
  });
  return run;
};
const refusedAsBreaking = (run, file) => {
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, new RegExp(`^changes/${file.replace('.', '\\.')}: .*set kind: breaking`, 'm'));
};

test('--check refuses a kind: fix fragment whose nested bullet opens with "- Breaking:", and names the file', async () => {
  const file = 'fix-with-breaking.md';
  refusedAsBreaking(await checkFragment(file, fragment('repo', 'fix', 'Skills are refused on a shared server.\n  - Breaking: an agent with skills stops running there.')), file);
});

test('--check refuses a kind: feature fragment with a top-level "Breaking:" line', async () => {
  const file = 'feature-with-breaking.md';
  refusedAsBreaking(await checkFragment(file, fragment('repo', 'feature', 'A new setting.\n\nBreaking: the old default is gone.')), file);
});

test('--check passes a kind: breaking fragment with a "- Breaking:" line', async () => {
  const run = await checkFragment('breaking-with-breaking.md', fragment('repo', 'breaking', 'A server drops four harnesses.\n- Breaking: set the list to keep them.'));
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /1 fragment\(s\) valid/);
});

test('--check passes a fragment that only mentions breaking mid-sentence', async () => {
  const run = await checkFragment('mentions-breaking.md', fragment('repo', 'fix', 'A non-breaking fix: nothing here is Breaking: for anyone.\n- Callers see no breaking change.'));
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /1 fragment\(s\) valid/);
});
