#!/usr/bin/env node
// Changelog fragments: one file per pull request in changes/, folded into the CHANGELOGs by the release. Nothing but the release
// edits an Unreleased section, so two pull requests never touch the same lines.
//   node scripts/changes.mjs --check [--base <commit>]   validate fragments; fail one a release already folded, and an edit of any Unreleased section
//   node scripts/changes.mjs --fold <version> [--date YYYY-MM-DD]   move each fragment into the CHANGELOG its package names
// The release pull request folds what main holds then; the release workflow folds what its tag still carries (fragments of pull
// requests that merged after that fold) into the archives it publishes, uncommitted, and the next release's fold puts those into
// that release's section on main. A release never waits for, or refolds after, a pull request that merges beside it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isMain } from './is-main.mjs';

const exec = promisify(execFile);
const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const kinds = ['breaking', 'feature', 'fix', 'ci', 'docs'];
// The packages on a version line of their own, published at their manifest's version and not the workspace's: @parcha/agentrun (the
// `npx @parcha/agentrun` command) starts at 0.3.0, above the hosted-API SDK's 0.2.x that the same npm name published from another
// repository. The release sets its version, and every release moves it: its manifest pins the server at the release's version.
// `--check` refuses a pull request that moves it, and a release commit that changes a file it ships and keeps it (a release that
// finds the version published with other bytes stops). Bumping it alone is not a release commit.
export const ownVersionPackages = ['agentrun'];
const fragmentName = /^[a-z0-9][a-z0-9-]*\.md$/;

/** The workspace package names (`@parcha/...`) by directory, read from the manifests under `root`. */
export async function workspacePackages(root) {
  const packages = new Map();
  for (const directory of await readdir(join(root, 'packages'))) {
    try { packages.set(directory, JSON.parse(await readFile(join(root, 'packages', directory, 'package.json'), 'utf8')).name); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return packages;
}

/** `{ packages, kind, body }` from a fragment's text; throws a message naming `name` when the shape is wrong. */
export function parseFragment(raw, name, known) {
  const text = raw.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  assert.ok(match, `${name}: starts with a front matter block (--- ... ---)`);
  const fields = Object.fromEntries(match[1].split('\n').filter(line => line.trim()).map(line => {
    const at = line.indexOf(':');
    assert.ok(at > 0, `${name}: front matter line "${line}" is not "key: value"`);
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
  }));
  assert.deepEqual(Object.keys(fields).filter(key => !['packages', 'kind'].includes(key)), [], `${name}: front matter has only packages and kind`);
  const packages = (fields.packages ?? '').split(',').map(entry => entry.trim()).filter(Boolean);
  assert.ok(packages.length > 0, `${name}: packages names at least one package, or repo`);
  for (const entry of packages) assert.ok(entry === 'repo' || known.has(entry), `${name}: "${entry}" is not repo or a workspace package (${[...known].join(', ')})`);
  assert.ok(kinds.includes(fields.kind), `${name}: kind is one of ${kinds.join(', ')}`);
  const body = match[2].trim();
  assert.ok(body.length > 0, `${name}: the change text is empty`);
  assert.ok(!/^[-*]\s/.test(body), `${name}: write the text without the leading bullet; the fold adds it`);
  return { packages: [...new Set(packages)], kind: fields.kind, body };
}

/**
 * The fragments whose text states a breaking change but whose kind is not `breaking`: a line that opens, after its indentation, with
 * exactly "Breaking:" or "- Breaking:". Only a breaking fragment goes under a changelog's **Breaking:** list, which the release notes
 * carry. This is the one exact prefix on purpose: a phrasing it misses is for review to catch, not for another pattern here.
 */
export const breakingStatedNotKind = fragments => fragments.filter(({ kind, body }) => kind !== 'breaking'
  && body.split('\n').some(line => { const text = line.trimStart(); return text.startsWith('Breaking:') || text.startsWith('- Breaking:'); }));

/** Every fragment under changes/, sorted by name. The directory's README is not one. */
export async function loadFragments(root = defaultRoot) {
  const known = new Set((await workspacePackages(root)).values());
  let names;
  try { names = await readdir(join(root, 'changes')); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const fragments = [];
  for (const file of names.filter(entry => entry !== 'README.md').sort()) {
    assert.match(file, fragmentName, `changes/${file}: a fragment is <slug>.md, the slug lowercase letters, digits and dashes; nothing else belongs in changes/`);
    const text = await readFile(join(root, 'changes', file), 'utf8');
    fragments.push({ file, text, ...parseFragment(text, `changes/${file}`, known) });
  }
  return fragments;
}

/** The lines of the Unreleased section of a changelog's text, heading included; '' when it has none. */
export function unreleasedSection(text) {
  const lines = text.split('\n');
  const start = lines.findIndex(line => /^## \[?Unreleased\]?\s*$/i.test(line));
  if (start < 0) return '';
  let end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  if (end < 0) end = lines.length;
  return lines.slice(start, end).join('\n');
}

/** Every changelog path a fold may write, root first, whether or not the file exists. */
export const changelogPaths = async root => ['CHANGELOG.md', ...[...(await workspacePackages(root)).keys()].sort().map(directory => `packages/${directory}/CHANGELOG.md`)];
const git = async (root, args) => (await exec('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 })).stdout;
const gitShow = async (root, commit, path) => { try { return await git(root, ['show', `${commit}:${path}`]); } catch { return null; } };
const readOptional = async path => { try { return await readFile(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

/** The changelog the bullet of a fragment naming the package `name` goes to: that package's own, else the root. */
async function changelogFor(root, directories, name) {
  const directory = [...directories].find(([, packageName]) => packageName === name)?.[0];
  return directory && await readOptional(join(root, 'packages', directory, 'CHANGELOG.md')) !== null ? `packages/${directory}/CHANGELOG.md` : 'CHANGELOG.md';
}

/** Whether the changelog at `file` (under `root`) belongs to a held package: its manifest says `"private": true`, the reading release-preflight uses. */
async function heldChangelog(root, file) {
  if (file === 'CHANGELOG.md') return false;
  const manifest = await readOptional(join(root, dirname(file), 'package.json'));
  return manifest !== null && JSON.parse(manifest).private === true;
}

/** The fragments that were in changes/ at `mergeBase` and are gone from the working tree: the ones a fold deleted. */
async function removedFragments(root, mergeBase, known) {
  const listed = (await git(root, ['ls-tree', '--name-only', mergeBase, 'changes/'])).split('\n').map(line => line.replace(/^changes\//, '')).filter(name => name.endsWith('.md') && name !== 'README.md');
  const removed = [];
  for (const file of listed.sort()) {
    if (await readOptional(join(root, 'changes', file)) !== null) continue;
    const text = await gitShow(root, mergeBase, `changes/${file}`);
    removed.push({ file, ...parseFragment(text, `changes/${file}`, known) });
  }
  return removed;
}

/**
 * Whether the held package's changelog at `path` changed only by the fold: its Unreleased section is exactly what `was` becomes when
 * the bullets of the fragments this change deleted, which name that package, are placed in the fold's order (`placeBullets`). Any
 * other change to it is an edit.
 */
async function foldedIntoHeld(root, path, was, is, removed, directories) {
  if (!await heldChangelog(root, path) || !(was ?? '').split('\n').some(unreleasedHeading)) return false;
  const folded = [];
  for (const fragment of [...removed].sort(foldOrder)) {
    const files = await Promise.all(fragment.packages.map(name => changelogFor(root, directories, name)));
    if (files.includes(path)) folded.push(fragment);
  }
  if (folded.length === 0) return false;
  return heldSection(was, folded) === unreleasedSection(is ?? '');
}

/** The Unreleased section a held changelog has when the fold adds `fragments` (in the fold's order) to `was`'s. */
function heldSection(was, fragments) {
  const lines = was.split('\n');
  placeBullets(lines, lines.findIndex(unreleasedHeading), fragments);
  while (lines.at(-1) === '') lines.pop();
  return unreleasedSection(`${lines.join('\n')}\n`);
}

/**
 * The changelogs whose Unreleased section differs from `base`'s. An edit that leaves the section empty is the release's fold
 * (it moved the bullets into the version's section), whatever else the change or its merge group adds. So is a held package's changelog whose
 * Unreleased section is exactly its old text with the fragments the change deleted placed as the fold places them; any other edit is refused.
 */
export async function unreleasedEdits(root, base) {
  const mergeBase = (await git(root, ['merge-base', base, 'HEAD'])).trim();
  const directories = await workspacePackages(root);
  let removed = null;
  const edited = [];
  let emptied = 0;
  for (const path of await changelogPaths(root)) {
    const was = await gitShow(root, mergeBase, path);
    const is = await readOptional(join(root, path));
    if (unreleasedSection(was ?? '') === unreleasedSection(is ?? '')) continue;
    if (unreleasedSection(is ?? '').split('\n').slice(1).every(line => !line.trim())) emptied++;
    else if (await foldedIntoHeld(root, path, was, is, removed ??= await removedFragments(root, mergeBase, new Set(directories.values())), directories)) emptied++;
    else edited.push(path);
  }
  return { fold: edited.length === 0 && emptied > 0, edited };
}

/** The bullet a fragment becomes: its first line behind "- ", the rest indented under it. */
export const bulletOf = body => body.split('\n').map((line, index) => (index === 0 ? `- ${line}` : line.trim() ? `  ${line}` : '')).join('\n');

/**
 * A fragment's marker, `<!-- changes/<file> -->`: the fold writes it at the end of the first line of each bullet it makes of the
 * fragment, so a section says which fragments it holds by their file names, whatever its words. A release pull request that rewrites a
 * folded bullet keeps its marker anywhere in its entry (one entry may carry several); the fold then holds that fragment as written.
 * GitHub and the website's renderer hide an HTML comment; the release notes take it out (`withoutMarkers`).
 */
export const markerOf = file => `<!-- changes/${file} -->`;
const marker = /[ \t]*<!-- changes\/([a-z0-9][a-z0-9-]*\.md) -->/g;
/** The file names of the fragments whose markers `text` carries, in order. */
export const markersIn = text => [...text.matchAll(marker)].map(match => match[1]);
/** `text` with every marker taken out, and a line that held nothing else dropped: a changelog section as a reader is shown it. */
export const withoutMarkers = text => text.split('\n').flatMap(line => {
  const plain = line.replace(marker, '');
  return plain.trim() || !line.trim() ? [plain] : [];
}).join('\n');
/** The bullet the fold writes for `fragment`: `bulletOf` its body, with the fragment's marker on its first line. An entry the fold makes
 *  that is no fragment's (the root's "Package changes only" line) has no file and no marker. */
const foldedBullet = fragment => {
  const [first, ...rest] = bulletOf(fragment.body).split('\n');
  return [fragment.file ? `${first} ${markerOf(fragment.file)}` : first, ...rest].join('\n');
};

/** Whether `line` is the heading of `version`'s section: "## 0.1.0-beta.13, 2026-10-20", "## 0.1.0-beta.13" or "## [0.1.0-beta.13] ...". */
export const isVersionHeading = (line, version) => line.startsWith('## ') && line.slice(3).replace(/^\[/, '').split(/[\],\s]/)[0] === version;

const kindOrder = fragment => kinds.indexOf(fragment.kind);
/** The order the fold writes fragments in: by kind, then by file name. */
const foldOrder = (a, b) => kindOrder(a) - kindOrder(b) || a.file.localeCompare(b.file);

const unreleasedHeading = line => /^## \[?Unreleased\]?\s*$/i.test(line);
const sectionEnd = (lines, heading) => {
  let end = lines.findIndex((line, index) => index > heading && /^## /.test(line));
  if (end < 0) end = lines.length;
  while (end > heading + 1 && lines[end - 1].trim() === '') end--;
  return end;
};

/** A block's heading inside a section, as a release pull request writes them: "**Breaking:**", "**Changes:**" (release-notes.mjs reads them alike). */
export const blockLabel = /^\*\*([^*]+?):?\*\*:?\s*$/;
export const isBreakingLabel = line => /^breaking$/i.test(blockLabel.exec(line)?.[1]?.trim() ?? '');

/**
 * Puts the bullets of `fragments` (in the fold's order) into the section headed at `lines[heading]`, in place: the one place every fold
 * path writes bullets, each with its fragment's marker (`foldedBullet`). A breaking change goes under the section's **Breaking:** heading, after what that block holds. A section without
 * one gets it at its top, ahead of every other entry, and what the section holds then goes under **Changes:** unless it opens with a
 * heading of its own. Every other bullet goes at the section's end, under a new **Changes:** heading when the section's last block is
 * Breaking. A fold with no breaking change writes what it always did.
 */
function placeBullets(lines, heading, fragments) {
  const bulletsOf = breaking => fragments.filter(fragment => (fragment.kind === 'breaking') === breaking).map(foldedBullet);
  const breaking = bulletsOf(true);
  const rest = bulletsOf(false);
  const labels = () => {
    const at = [];
    for (let index = heading + 1; index < sectionEnd(lines, heading); index++) if (blockLabel.test(lines[index])) at.push(index);
    return at;
  };
  if (rest.length) {
    const end = sectionEnd(lines, heading);
    const last = labels().at(-1);
    const opening = end === heading + 1 ? [''] : last !== undefined && isBreakingLabel(lines[last]) ? ['', '**Changes:**', ''] : [];
    lines.splice(end, 0, ...opening, ...rest);
  }
  if (!breaking.length) return;
  const block = labels().find(at => isBreakingLabel(lines[at]));
  if (block !== undefined) {
    let end = labels().find(at => at > block) ?? sectionEnd(lines, heading);
    while (end > block + 1 && lines[end - 1].trim() === '') end--;
    lines.splice(end, 0, ...(end === block + 1 ? [''] : []), ...breaking);
    return;
  }
  const end = sectionEnd(lines, heading);
  let first = heading + 1;
  while (first < end && !lines[first].trim()) first++;
  const after = first === end ? [] : blockLabel.test(lines[first]) ? [''] : ['', '**Changes:**', ''];
  lines.splice(heading + 1, first - heading - 1, '', '**Breaking:**', '', ...breaking, ...after);
}

/** What one fold does to a published changelog with no section for `version` yet, in place: the Unreleased section is renamed
 *  `## <version> (<date>)`, an empty Unreleased opens above it, and `fragments` join the entries it held (`placeBullets`). */
function datedSection(lines, version, date, fragments) {
  const unreleased = lines.findIndex(unreleasedHeading);
  lines.splice(unreleased + 1, 0, '', `## ${version} (${date})`);
  placeBullets(lines, unreleased + 2, fragments);
}

/** The date in the heading of `version`'s section ("## 0.1.0-beta.13 (2026-10-20)" or "## 0.1.0-beta.13, 2026-10-20"), or undefined. */
export function sectionDate(text, version) {
  const line = text.split('\n').find(entry => isVersionHeading(entry, version));
  return line === undefined ? undefined : /(\d{4}-\d{2}-\d{2})\)?\s*$/.exec(line)?.[1];
}

/**
 * The release before `version`: the newest `v*` tag reachable from HEAD other than `v<version>`, its version, what changes/ held at it
 * (file name to text), and the package directories held at it (their manifest there says `"private": true`). The release workflow
 * folds every fragment its tag carries into the archives it publishes, so a fragment of a name the tag carried shipped in that release,
 * in the text the tag carried, for every package it names that the release published. Null when there is no such tag (or no repository).
 * With no `version` (`--check`, which folds nothing), the newest `v*` tag reachable from HEAD.
 */
export async function previousRelease(root, version) {
  let tag;
  const exclude = version === undefined ? [] : ['--exclude', `v${version}`];
  try { tag = (await git(root, ['describe', '--tags', '--abbrev=0', '--match', 'v*', ...exclude, 'HEAD'])).trim(); } catch { return null; }
  if (!tag) return null;
  return releaseAtTag(root, tag);
}

/**
 * The newest release tag (`v*`, in version order, a release after its betas) that `sha` carries: its commit is `sha` or under it, or
 * it is a tag main does not hold whose commit's first parent is (release-cut.yml tags a commit off main whose parent is the main commit
 * it cut). A tag main holds counts only by its own commit: a release pull request squash-merged on `sha` has `sha` as its parent, but
 * `sha` does not carry it. Main is `refs/heads/main` and `refs/remotes/origin/main`, whichever exist; with neither, it throws. Null when
 * no tag is carried.
 */
export async function releaseTagUnder(root, sha) {
  const run = args => git(root, args);
  const ancestor = async (commit, of) => { try { await run(['merge-base', '--is-ancestor', commit, of]); return true; } catch { return false; } };
  const mains = [];
  for (const ref of ['refs/heads/main', 'refs/remotes/origin/main']) {
    try { mains.push((await run(['rev-parse', '--verify', '--quiet', ref])).trim()); } catch { /* absent */ }
  }
  if (!mains.length) throw new Error('this checkout has no main (refs/heads/main or refs/remotes/origin/main): fetch it, so a tag cut off main is told from a release on main');
  const onMain = async commit => { for (const head of mains) if (await ancestor(commit, head)) return true; return false; };
  const tags = (await run(['-c', 'versionsort.suffix=-', 'tag', '--list', 'v*', '--sort=-v:refname'])).split('\n').filter(Boolean);
  for (const tag of tags) {
    const commit = (await run(['rev-parse', `${tag}^{commit}`])).trim();
    if (await ancestor(commit, sha)) return { tag, offMain: false };
    if (await onMain(commit)) continue;
    let parent;
    try { parent = (await run(['rev-parse', '--verify', '--quiet', `${commit}^1`])).trim(); } catch { continue; }
    if (await ancestor(parent, sha)) return { tag, offMain: true, parent };
  }
  return null;
}

// An off-main cut consumes its parent's fragments by filename, even if main edits them later.
export async function shippedOffMain(root, under) {
  if (!under?.offMain) return new Set();
  return new Set((await git(root, ['ls-tree', '--name-only', under.parent, 'changes/'])).split('\n').filter(Boolean));
}

/** The release `tag` in `previousRelease`'s shape: its version, what changes/ held at it, and the package directories held at it. */
export async function releaseAtTag(root, tag) {
  const carried = new Map();
  for (const path of (await git(root, ['ls-tree', '--name-only', tag, 'changes/'])).split('\n')) {
    const file = path.replace(/^changes\//, '');
    if (fragmentName.test(file)) carried.set(file, await gitShow(root, tag, path));
  }
  const held = new Set();
  for (const path of (await git(root, ['ls-tree', '--name-only', tag, 'packages/'])).split('\n').filter(Boolean)) {
    const manifest = await gitShow(root, tag, `${path}/package.json`);
    if (manifest !== null && JSON.parse(manifest).private === true) held.add(path.replace(/^packages\//, ''));
  }
  return { tag, version: tag.slice(1), carried, held };
}

/** Whether the previous release (`previousRelease`) published the changelog `file`: the root's always, a package's unless it was
 *  held at the tag. A package held at the tag and published now ships that tag's fragments in this release, its first. */
const publishedAt = (previous, file) => file === 'CHANGELOG.md' || !previous.held.has(file.split('/')[1]);

/** Accepts any package name: the text a tag carried passed the check then, and may name a package retired since (its bullet goes to
 *  the root, as any name with no changelog of its own does). */
const anyPackage = { has: () => true, *[Symbol.iterator]() {} };

/** Whether `version`'s section of `lines` holds the fragment named `file`: it carries the fragment's marker (`markerOf`). Its words
 *  decide nothing, so a release pull request may rewrite a folded bullet as long as the marker stays. */
function sectionHolds(lines, version, file) {
  const at = lines.findIndex(line => isVersionHeading(line, version));
  return at >= 0 && markersIn(lines.slice(at + 1, sectionEnd(lines, at)).join('\n')).includes(file);
}

/**
 * The fragments in changes/ a release already folded, `[{ file, changelog, version, by }]`: a released section (any but Unreleased) of
 * a changelog a fold writes carries the fragment's marker (`by: 'marker'`), or holds the first line of the bullet the fold would write
 * for it with the marker dropped by hand (`by: 'bullet'`). The next fold would write that bullet a second time. One entry per fragment,
 * changelog and section, the marker's when both match.
 *
 * One window is the fold's own and passes: a fragment the newest release's tag carried (its pull request merged after that release
 * pull request's fold, before the tag) while that release's section carries its marker, on any line, curated by hand before the next
 * fold. That fold reads the same tag as its previous release, finds the marker with this same `sectionHolds`, writes nothing more for
 * it and deletes it. Where the section holds only the bullet's words, that fold writes the bullet again, so the match stands.
 */
export async function releasedFragments(root, fragments) {
  if (fragments.length === 0) return [];
  const previous = await previousRelease(root);
  const bullets = new Map(fragments.map(fragment => [fragment.file, bulletOf(fragment.body).split('\n')[0].trimEnd()]));
  const found = new Map();
  for (const changelog of await changelogPaths(root)) {
    const text = await readOptional(join(root, changelog));
    if (text === null) continue;
    const lines = text.split('\n');
    const inWindow = (version, file) => previous?.version === version && previous.carried.has(file) && sectionHolds(lines, version, file);
    let version = null;
    for (const line of lines) {
      if (line.startsWith('## ')) { version = unreleasedHeading(line) ? null : line.slice(3).replace(/^\[/, '').split(/[\],\s]/)[0]; continue; }
      if (!version) continue;
      const markers = markersIn(line);
      const plain = line.replace(marker, '').trimEnd();
      for (const { file } of fragments) {
        if (inWindow(version, file)) continue;
        const by = markers.includes(file) ? 'marker' : plain === bullets.get(file) ? 'bullet' : null;
        const key = `${file}\n${changelog}\n${version}`;
        if (by && found.get(key)?.by !== 'marker') found.set(key, { file, changelog, version, by });
      }
    }
  }
  return [...found.values()];
}

/**
 * Puts the bullets of `fragments` into the published changelog `lines`, in place, under `version`'s section (`placeBullets`): the
 * section it has, else a new section `## <version> (<date>)` right below the Unreleased section and below `newer`'s section when that
 * follows it. Never takes what Unreleased holds: that belongs to the release being folded.
 */
function addToSection(lines, version, date, fragments, newer) {
  const existing = lines.findIndex(line => isVersionHeading(line, version));
  if (existing >= 0) { placeBullets(lines, existing, fragments); return; }
  const unreleased = lines.findIndex(unreleasedHeading);
  assert.ok(unreleased >= 0, `the changelog has no Unreleased heading to put ${version}'s section under`);
  const next = from => { const at = lines.findIndex((line, index) => index > from && /^## /.test(line)); return at < 0 ? lines.length : at; };
  let at = next(unreleased);
  if (at < lines.length && isVersionHeading(lines[at], newer)) at = next(at);
  const blank = lines[at - 1] === '' ? [] : [''];
  lines.splice(at, 0, ...blank, `## ${version} (${date})`, '');
  placeBullets(lines, at + blank.length, fragments);
}

/**
 * Folds the release into the changelogs. Every changelog is visited: one whose Unreleased section holds bullets or that gets
 * fragments has that section renamed `## <version> (<date>)`, with the fragments' bullets after its own, and a new empty
 * Unreleased section opened above it. A breaking fragment's bullet goes under the section's **Breaking:** heading, which the fold
 * opens at the section's top when the section has none (`placeBullets`). Every bullet the fold writes carries its fragment's marker
 * (`markerOf`). The root changelog is dated also when it holds nothing and the release has fragments. A
 * fragment goes to its package's own changelog, else the root. A changelog with neither held bullets nor fragments is untouched;
 * one that already has the version's section gets the fragments' bullets appended to it. A held package (its manifest says
 * `"private": true`) ships nothing in this release, so its changelog is never dated: its fragments' bullets are appended to its
 * Unreleased section, which keeps its name and its entries.
 *
 * A fragment that the previous release's tag carried (`previousRelease`) shipped in that release: the release workflow folded it into
 * the archives at the tag, after the release pull request's fold. Its bullet, in the text the tag carried, goes into that release's
 * section, under that release's date from the root changelog, and never into this one, so main's changelogs end up saying what each
 * release published: also when a pull request edited the fragment after the tag, or deleted it. A section that carries the
 * fragment's marker holds it already and gets nothing (`sectionHolds`): the marker decides, never the bullet's words. That holds
 * per changelog: a package held at that tag and published now did not ship there, so its changelog gets the bullet in this release. A held
 * package's changelog has no sections: those bullets join its Unreleased in the fold's order with the rest. `options.previous` gives
 * that release (`previousRelease`'s shape, or null) for a `root` that is not the repository, as release-preflight's refold of a tag is.
 */
export async function fold(root, version, date, options = {}) {
  assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/, 'The version is like 0.1.0-beta.13');
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/, 'The date is YYYY-MM-DD');
  const directories = await workspacePackages(root);
  const fragments = await loadFragments(root);
  const previous = 'previous' in options ? options.previous : await previousRelease(root, version);
  // Every changelog that exists is visited, so a package changelog that holds bullets and gets no fragment is dated too.
  const targets = new Map([['CHANGELOG.md', { now: [], before: [] }]]);
  for (const file of await changelogPaths(root)) if (file !== 'CHANGELOG.md' && await readOptional(join(root, file)) !== null) targets.set(file, { now: [], before: [] });
  // A fragment shipped in the previous release where that release published its changelog's package, and is this release's elsewhere.
  const shipped = new Set();
  const current = new Set();
  const filesOf = async fragment => {
    const files = new Set();
    for (const name of fragment.packages) files.add(await changelogFor(root, directories, name));
    return files;
  };
  // A fragment the tag carried is that release's by its file name, and its bullet is the text the tag carried, which is what the
  // release published: a pull request that edited it since (a retired package dropped from its packages, say) changes neither.
  const tagged = (file, text) => ({ file, text, ...parseFragment(text, `changes/${file} at ${previous.tag}`, anyPackage) });
  // Whether that release's section of the changelog `target` holds the fragment `file` already: it carries its marker.
  const holds = async (target, file) => sectionHolds((await readFile(join(root, target), 'utf8')).split('\n'), previous.version, file);
  for (const fragment of [...fragments].sort(foldOrder)) {
    const was = previous?.carried.get(fragment.file);
    if (was == null) {
      for (const file of await filesOf(fragment)) targets.get(file).now.push(fragment);
      current.add(fragment);
      continue;
    }
    // The tag's text decides only the changelogs that release published and that are published now: their sections say what each
    // release published. A changelog held now has no sections (its bullets join Unreleased, which the check reads against the
    // fragments this change deleted, in their own text), and one held at the tag ships the fragment in this release: for both, the
    // fragment as it is now decides, as for any other. A section that carries the fragment's marker holds it already.
    const then = tagged(fragment.file, was);
    for (const file of await filesOf(then)) {
      if (publishedAt(previous, file) && !await heldChangelog(root, file) && !await holds(file, then.file)) { targets.get(file).before.push(then); shipped.add(then); }
    }
    for (const file of await filesOf(fragment)) {
      const heldNow = await heldChangelog(root, file);
      if (heldNow) { targets.get(file)[publishedAt(previous, file) ? 'before' : 'now'].push(fragment); (publishedAt(previous, file) ? shipped : current).add(fragment); }
      else if (!publishedAt(previous, file)) { targets.get(file).now.push(fragment); current.add(fragment); }
    }
  }
  // One the tag carried and a pull request deleted since (its only package retired, say) shipped all the same: its bullet goes into
  // that release's section too, unless that section already holds it by its marker, as it does once this release's fold has taken it
  // (the release workflow's fold at this release's tag sees every fragment of the previous tag deleted), or once a pull request
  // curated that section by hand and kept the marker. Never into a changelog held now: it has no release sections, and its Unreleased
  // takes only fragments this change deletes.
  for (const [file, text] of previous?.carried ?? []) {
    if (text === null || fragments.some(fragment => fragment.file === file)) continue;
    const then = tagged(file, text);
    for (const target of await filesOf(then)) {
      if (!publishedAt(previous, target) || await heldChangelog(root, target)) continue;
      if (await holds(target, file)) continue;
      targets.get(target).before.push(then); shipped.add(then);
    }
  }
  let previousDate;
  if (shipped.size) {
    previousDate = sectionDate(await readFile(join(root, 'CHANGELOG.md'), 'utf8'), previous.version);
    assert.ok(previousDate, `CHANGELOG.md has no dated section for ${previous.version}, whose tag ${previous.tag} carried ${[...new Set([...shipped].map(fragment => fragment.file))].sort().join(', ')}`);
  }
  // Every new text is built before anything is written, and a failed write puts the changelogs and fragments back, so a retry
  // never appends a bullet twice.
  const writes = [];
  for (const [file, { now, before }] of targets) {
    let entries = now;
    const original = await readFile(join(root, file), 'utf8');
    const lines = original.split('\n');
    const unreleased = lines.findIndex(unreleasedHeading);
    if (await heldChangelog(root, file)) {
      // A package this release does not publish gets no version section: its fragments join what its Unreleased section holds.
      if (now.length + before.length === 0) continue;
      assert.ok(unreleased >= 0, `${file} has no Unreleased heading to add to`);
      placeBullets(lines, unreleased, [...before, ...now].sort(foldOrder));
    } else {
      let touched = false;
      if (before.length) { addToSection(lines, previous.version, previousDate, [...before].sort(foldOrder), version); touched = true; }
      const existing = lines.findIndex(line => isVersionHeading(line, version));
      const at = lines.findIndex(unreleasedHeading);
      if (existing >= 0) {
        if (entries.length) { placeBullets(lines, existing, entries); touched = true; }
      } else if (at >= 0 || entries.length) {
        assert.ok(at >= 0, `${file} has no Unreleased heading to fold`);
        const held = lines.slice(at + 1, sectionEnd(lines, at)).some(line => line.trim());
        // The root always gets the version's section (the release preflight requires it), also when every change is a package's.
        if (file === 'CHANGELOG.md' && !held && entries.length === 0 && current.size > 0) entries = [{ kind: 'docs', body: 'Package changes only; see the package changelogs.' }];
        if (held || entries.length) { datedSection(lines, version, date, entries); touched = true; }
      }
      if (!touched) continue;
    }
    while (lines.at(-1) === '') lines.pop();
    writes.push({ file, original, text: `${lines.join('\n')}\n` });
  }
  const written = [];
  const removed = [];
  try {
    for (const write of writes) { await writeFile(join(root, write.file), write.text); written.push(write); }
    for (const fragment of fragments) { await rm(join(root, 'changes', fragment.file)); removed.push(fragment); }
  } catch (error) {
    for (const write of written) await writeFile(join(root, write.file), write.original);
    for (const fragment of removed) await writeFile(join(root, 'changes', fragment.file), fragment.text);
    throw error;
  }
  const changed = writes.map(write => write.file);
  return { folded: fragments.length, files: changed, shipped: [...new Set([...shipped].map(fragment => fragment.file))].sort(), previous: shipped.size ? previous.version : null };
}

/** The workspace packages whose manifest version differs from the merge base's. A package the base does not have is new, not bumped,
 *  and one on its own version line (`ownVersionPackages`) is not a release's bump. Nor is one that moves to the workspace version the
 *  base already holds (the root package.json's, which release-preflight checks every package against): it came in behind and catches
 *  up. A release moves the workspace version too, so its packages move past the base's and are bumped. */
async function bumpedPackages(root, mergeBase) {
  const workspace = await gitShow(root, mergeBase, 'package.json');
  const workspaceVersion = workspace === null ? undefined : JSON.parse(workspace).version;
  const bumped = [];
  for (const directory of (await workspacePackages(root)).keys()) {
    if (ownVersionPackages.includes(directory)) continue;
    const was = await gitShow(root, mergeBase, `packages/${directory}/package.json`);
    if (was === null) continue;
    const is = JSON.parse(await readFile(join(root, 'packages', directory, 'package.json'), 'utf8')).version;
    if (JSON.parse(was).version !== is && (workspaceVersion === undefined || is !== workspaceVersion)) bumped.push(directory);
  }
  return bumped;
}

/** Whether the tree is a release commit: a workspace package's version differs from the merge base's. A fragment beside one is not
 *  refused: it belongs to a pull request that merged after the release pull request's fold, and the release workflow folds it at the
 *  tag (see the top of this file). */
export async function releaseCommit(root, base) {
  const mergeBase = (await git(root, ['merge-base', base, 'HEAD'])).trim();
  const bumped = await bumpedPackages(root, mergeBase);
  return { release: bumped.length > 0, bumped };
}

/** The packages on their own version line whose shipped files (the manifest, its `files`, a README, LICENSE or NOTICE) differ from
 *  the merge base's while the version does not: the release would find that version published with other bytes and stop. */
export async function staleOwnVersions(root, base) {
  const mergeBase = (await git(root, ['merge-base', base, 'HEAD'])).trim();
  const stale = [];
  for (const directory of ownVersionPackages) {
    const was = await gitShow(root, mergeBase, `packages/${directory}/package.json`);
    const now = await readOptional(join(root, 'packages', directory, 'package.json'));
    if (was === null || now === null) continue;
    const manifest = JSON.parse(now);
    if (JSON.parse(was).version !== manifest.version) continue;
    const shipped = path => path === 'package.json' || /^(README|LICENSE|LICENCE|NOTICE)(\.|$)/i.test(path)
      || (manifest.files ?? []).some(entry => path === entry || path.startsWith(`${entry.replace(/\/$/, '')}/`));
    const changed = (await git(root, ['diff', '--name-only', mergeBase, '--', `packages/${directory}`])).split('\n').filter(Boolean)
      .map(path => path.slice(`packages/${directory}/`.length));
    if (changed.some(shipped)) stale.push(directory);
  }
  return stale;
}

/** The packages on their own version line whose version differs from the merge base's, `[{ directory, was, now }]`. Only the release
 *  sets it; a package the base does not have is new. */
export async function movedOwnVersions(root, base) {
  const mergeBase = (await git(root, ['merge-base', base, 'HEAD'])).trim();
  const moved = [];
  for (const directory of ownVersionPackages) {
    const was = await gitShow(root, mergeBase, `packages/${directory}/package.json`);
    const now = await readOptional(join(root, 'packages', directory, 'package.json'));
    if (was === null || now === null) continue;
    const [before, after] = [JSON.parse(was).version, JSON.parse(now).version];
    if (before !== after) moved.push({ directory, was: before, now: after });
  }
  return moved;
}

/** Whether a changelog's text has the section for `version`. */
export const hasVersionSection = (text, version) => text.split('\n').some(line => isVersionHeading(line, version));

// The Python projects the release publishes to PyPI are on version lines of their own too: the client, parcha-agentrun
// (python/), above the 0.2.x the old hosted SDK left on PyPI, and the connector, parcha-agentrun-connector (connector/), each at
// its pyproject.toml's version (scripts/python-release.mjs checks them). The same two rules hold for each as for the packages above.
/** The version a pyproject.toml's [project] table names, or undefined. */
export const pythonVersionOf = text => /^\[project\][\s\S]*?^version\s*=\s*"([^"]*)"/m.exec(text)?.[1];
/** Each Python project by its directory, and what it publishes, by its path under that directory: its project files and its
 *  package (the connector's sdist carries its in-tree build backend and its tests too). */
export const PYTHON_PROJECTS = {
  python: path => ['pyproject.toml', 'README.md', 'LICENSE', 'NOTICE'].includes(path) || path.startsWith('agentrun/'),
  connector: path => ['pyproject.toml', 'README.md', 'LICENSE', 'NOTICE', 'PROVENANCE.md'].includes(path) || path.startsWith('src/') || path.startsWith('build_support/') || path.startsWith('tests/'),
};

/** The newest release tag (v*) reachable from HEAD, or null when there is none. */
async function lastReleaseTag(root) {
  try {
    return (await git(root, ['describe', '--tags', '--abbrev=0', '--match', 'v*', 'HEAD'])).trim() || null;
  } catch {
    return null;
  }
}

/** The commit `--check` compares against. CI gives a pull request the base its event recorded, which stays where the pull
 *  request opened, and checks the pull request merged onto the branch's tip; a release merged in between would read, from that
 *  base, as the pull request's own version bump. When the newest release tag reachable from HEAD comes after the base's
 *  merge base, the tag is the base instead. The release pull request itself (its tag not made yet) and the release commit
 *  checked at its tag keep the base given. */
export async function checkBase(root, base) {
  const tag = await lastReleaseTag(root);
  if (tag === null) return base;
  const tagged = (await git(root, ['rev-parse', `${tag}^{commit}`])).trim();
  const mergeBase = (await git(root, ['merge-base', base, 'HEAD'])).trim();
  if (tagged === mergeBase || tagged === (await git(root, ['rev-parse', 'HEAD'])).trim()) return base;
  try {
    await git(root, ['merge-base', '--is-ancestor', mergeBase, tagged]);
    return tagged;
  } catch {
    return base;
  }
}

/** Whether a Python project's published files (`dir`, python/ by default) differ from the last release's (the newest v* tag
 *  reachable from HEAD) while its version does not: the release would find that version on PyPI already and publish nothing,
 *  or stop on it. Against the last release, not the pull request's base, so a change merged in an earlier pull request still
 *  needs the release to bump it. With no release tag, or a release that had no such project, nothing has been published to go
 *  stale; nor at a development or pre-release version (0.1.11.dev0: the release does not publish it, scripts/python-release.mjs),
 *  whatever changed. `base` is the caller's. */
export async function stalePython(root, base, dir = 'python') {
  void base;
  const tag = await lastReleaseTag(root);
  if (tag === null) return false;
  const project = `${dir}/pyproject.toml`;
  const was = await gitShow(root, tag, project);
  const now = await readOptional(join(root, project));
  if (was === null || now === null || pythonVersionOf(was) !== pythonVersionOf(now)) return false;
  if (!/^\d+\.\d+\.\d+$/.test(pythonVersionOf(now) ?? '')) return false;
  const under = list => list.split('\n').filter(Boolean).map(path => path.slice(`${dir}/`.length));
  const changed = under(await git(root, ['diff', '--name-only', tag, '--', dir]));
  const added = under(await git(root, ['ls-files', '--others', '--exclude-standard', '--', dir]));
  return [...changed, ...added].some(PYTHON_PROJECTS[dir]);
}

/** A Python project's version move against the merge base, `{ was, now }`, or null. Only the release sets it. A base on a
 *  pre-release or development version (0.3.0a0, 0.1.11.dev0: before the project was published) had no line yet, so the move
 *  that starts it is no move. */
export async function movedPython(root, base, dir = 'python') {
  const mergeBase = (await git(root, ['merge-base', base, 'HEAD'])).trim();
  const project = `${dir}/pyproject.toml`;
  const was = await gitShow(root, mergeBase, project);
  const now = await readOptional(join(root, project));
  if (was === null || now === null) return null;
  const [before, after] = [pythonVersionOf(was), pythonVersionOf(now)];
  if (before === after || !/^\d+\.\d+\.\d+$/.test(before ?? '')) return null;
  return { was: before, now: after };
}

// The fold deletes the fragments. Only marked entries in the new serve version can replace them.
async function foldedServeNotes(root, mergeBase) {
  const path = 'packages/serve/CHANGELOG.md';
  const { version } = JSON.parse(await readFile(join(root, 'packages/serve/package.json'), 'utf8'));
  if (!version || hasVersionSection(await gitShow(root, mergeBase, path) ?? '', version)) return [];
  const lines = (await readOptional(join(root, path)) ?? '').split(/\r?\n/);
  const heading = lines.findIndex(line => isVersionHeading(line, version));
  if (heading < 0) return [];
  const entries = [];
  let kind = 'change';
  let entry;
  for (const line of lines.slice(heading + 1, sectionEnd(lines, heading))) {
    if (blockLabel.test(line)) {
      kind = isBreakingLabel(line) ? 'breaking' : 'change';
      entry = undefined;
    } else if (/^[-*+]\s/.test(line)) {
      entry = { kind, body: line.replace(/^[-*+]\s+/, '') };
      entries.push(entry);
    } else if (entry) entry.body += '\n' + line;
  }
  return entries.filter(({ body }) => markersIn(body).length)
    .map(({ kind, body }) => ({ kind, body: withoutMarkers(body) }));
}

async function checkPostgresUpgradeAdvice(root, base, fragments, bumped) {
  const directory = 'packages/serve/src/store/postgres/migrations';
  const mergeBase = (await git(root, ['merge-base', base, 'HEAD'])).trim();
  const added = (await git(root, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=A', mergeBase, '--', directory])).split('\0');
  const owed = [];
  for (const path of added) {
    const file = path.slice(directory.length + 1);
    if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(file)) continue;
    // 0045 was the last file shipped before release notes named each step.
    const step = Number(file.slice(0, 4)) > 45;
    const sql = await readFile(join(root, path), 'utf8');
    const backup = Number(file.slice(0, 4)) <= 22 || hasRunnerBreakingHeader(sql);
    if (step || backup) owed.push({ path, file, step, backup });
  }
  if (!owed.length) return;
  // A release under HEAD shipped what it carried, by the same rule as its fragments below: a migration main added after this
  // pull request's base and a release cut since then is that release's, not this pull request's, and its step went out with it.
  // The release commit checked at its own tag is the one shipping its migrations, and still owes their steps.
  const under = await releaseTagUnder(root, 'HEAD');
  const previous = under && !under.offMain ? await releaseAtTag(root, under.tag) : null;
  const shippedAt = under?.offMain ? under.parent : previous && !previous.held.has('serve') ? under.tag : null;
  const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
  const shipped = new Set(shippedAt && (await git(root, ['rev-parse', `${shippedAt}^{commit}`])).trim() !== head
    ? (await git(root, ['ls-tree', '--name-only', '-z', shippedAt, `${directory}/`])).split('\0')
    : []);
  const own = owed.filter(({ path }) => !shipped.has(path));
  const steps = own.filter(({ step }) => step).map(({ file }) => file);
  const advice = own.filter(({ backup }) => backup).map(({ file }) => `Back up your Postgres store before upgrading: this release applies ${file}.`);
  if (!advice.length && !steps.length) return;
  const changed = new Set((await git(root, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=AM', mergeBase, '--', 'changes'])).split('\0'));
  for (const path of await shippedOffMain(root, under)) changed.delete(path);
  if (previous && !previous.held.has('serve')) for (const file of previous.carried.keys()) changed.delete(`changes/${file}`);
  const serve = fragments.filter(({ file, packages }) => changed.has(`changes/${file}`) && packages.includes('@parcha/agentrun-serve'));
  if (bumped.includes('serve')) serve.push(...await foldedServeNotes(root, mergeBase));
  const notes = serve.flatMap(({ body }) => body.split(/\r?\n/).map(line => line.trim()));
  const errors = [];
  for (const file of steps) {
    const expand = `Migration \`${file}\` (expand).`;
    const contract = `Migration \`${file}\` (contract).`;
    if (notes.filter(line => line === expand || line === contract).length !== 1) {
      errors.push(`Include exactly one of these lines in an unreleased @parcha/agentrun-serve fragment in changes/: ${expand} or ${contract}`);
    }
  }
  const lines = new Set(serve.filter(({ kind }) => kind === 'breaking').flatMap(({ body }) => openingParagraphLines(body)));
  const missing = advice.filter(line => !lines.has(line));
  for (const line of missing) errors.push(`Add this line to the first paragraph of a changed breaking fragment for @parcha/agentrun-serve in changes/: ${line}`);
  if (errors.length) throw new Error(errors.join('\n'));
}

// The release notes summarize the first paragraph of each breaking entry.
function openingParagraphLines(body) {
  const lines = body.split(/\r?\n/).map(line => line.trim());
  const boundary = lines.findIndex(line => !line || /^(?:[-*+]|\d+[.)])\s/.test(line));
  return boundary === -1 ? lines : lines.slice(0, boundary);
}

function hasRunnerBreakingHeader(sql) {
  for (const raw of sql.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (!line.startsWith('--')) return false;
    if (line === '-- runners: breaking') return true;
  }
  return false;
}

async function main() {
  const args = process.argv.slice(2);
  const option = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
  const root = defaultRoot;
  if (args[0] === '--check') {
    const fragments = await loadFragments(root);
    const misKinded = breakingStatedNotKind(fragments);
    if (misKinded.length) throw new Error(misKinded.map(({ file, kind }) => `changes/${file}: its text states a breaking change (a line opening with "Breaking:"), but its kind is ${kind}; set kind: breaking so the changelogs and the release notes list it as breaking`).join('\n'));
    const released = await releasedFragments(root, fragments);
    if (released.length) throw new Error(released.map(({ file, changelog, version, by }) => `changes/${file}: ${changelog} has it in its ${version} section (its ${by}); this fragment was released in ${version}; delete it (git rm changes/${file})`).join('\n'));
    const given = option('--base');
    if (!given || /^0+$/.test(given)) { console.log(`Changes: ${fragments.length} fragment(s) valid. No base commit given, so the Unreleased sections were not compared.`); return; }
    const base = await checkBase(root, given);
    const { release, bumped } = await releaseCommit(root, base);
    await checkPostgresUpgradeAdvice(root, base, fragments, bumped);
    const { fold: isFold, edited } = await unreleasedEdits(root, base);
    assert.deepEqual(edited, [], `An Unreleased section is edited in ${edited.join(', ')}. Add a fragment in changes/ instead (see CONTRIBUTING.md); only the release fold edits it.`);
    if (!release) {
      const moved = await movedOwnVersions(root, base);
      if (moved.length) throw new Error(moved.map(({ directory, was, now }) => `packages/${directory} moved its version from ${was} to ${now}; the release sets it (docs/releasing.md), so a pull request leaves it at ${was}`).join('\n'));
      for (const dir of Object.keys(PYTHON_PROJECTS)) {
        const python = await movedPython(root, base, dir);
        if (python) throw new Error(`${dir} moved its version from ${python.was} to ${python.now}; the release sets it (docs/releasing.md), so a pull request leaves it at ${python.was}`);
      }
    }
    const stale = release ? await staleOwnVersions(root, base) : [];
    if (stale.length) throw new Error(`${stale.map(directory => `packages/${directory}`).join(', ')} changed the files it publishes and kept its version; the release sets its next version in its package.json (it is published at its own version, and a release stops on a version already published with other bytes)`);
    for (const dir of release ? Object.keys(PYTHON_PROJECTS) : []) {
      if (await stalePython(root, base, dir)) throw new Error(`${dir} changed the files it publishes and kept its version ${pythonVersionOf(await readFile(join(root, dir, 'pyproject.toml'), 'utf8'))}; the release sets its next version in ${dir}/pyproject.toml (PyPI holds each version once, and the release skips one already there)`);
    }
    console.log(`Changes: ${fragments.length} fragment(s) valid; no Unreleased section edited${isFold ? ' (the fold)' : ''}.`);
  } else if (args[0] === '--fold') {
    const version = args[1];
    // A version the root changelog already has (the release workflow's fold at the tag) keeps the date its release pull request gave it.
    const date = option('--date') ?? sectionDate(await readFile(join(root, 'CHANGELOG.md'), 'utf8'), version) ?? new Date().toISOString().slice(0, 10);
    const result = await fold(root, version, date);
    console.log(`Folded ${result.folded} fragment(s) into ${result.files.join(', ') || 'no changelog'}.`);
    if (result.shipped.length) console.log(`${result.shipped.join(', ')} shipped in ${result.previous} (its tag carried them) and went into its section.`);
  } else throw new Error('Usage: node scripts/changes.mjs --check [--base <commit>] | --fold <version> [--date YYYY-MM-DD]');
}
if (isMain(import.meta)) main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
