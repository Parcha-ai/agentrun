// A release with no release pull request. release-cut.yml takes a commit on main that the merge queue proved and makes the release
// commit in its run: the version bump and the changelog fold, in a commit whose parent is that main commit and which is not on main.
// It tags the commit in its own checkout first and runs the gate's checks there; only when they pass does it create the commit and
// the tag on GitHub (the Git Data API) and dispatch Publish verified beta at the tag. main never gets the release commit: the next
// cut reads the versions and the released changelog sections from the newest release tag under its commit, not from main.
//   node scripts/release-cut.mjs --sha <sha> [--date YYYY-MM-DD]
//       The refusals, then the commit and a local tag. Prints tag=, commit= and parent= for $GITHUB_OUTPUT, and writes the diff
//       and the folded changelog to $GITHUB_STEP_SUMMARY; with no fragment to release, prints skip=true and cuts nothing. Reads
//       GitHub through GITHUB_REPOSITORY and GH_TOKEN.
//   node scripts/release-cut.mjs --sha <sha> --local [--alone | --after] [--running <sha> [--running-date <day>]] [--previous <tag>]
//       The merge queue's cuts: no refusals and nothing read from GitHub. The cut release-cut.yml makes of <sha> when it releases every
//       commit since the last release with it (cutHere), or, with --alone, when it has released each of them alone first (cutAlone),
//       or, with --after, when it has released them together first (cutAfter); skip=true when there is nothing to release, or when
//       --alone or --after would cut what another of the three does. Prints previous= too, the release
//       the cut is on. --running <sha> first tags here the release of that commit, the one release-cut.yml is cutting now, when it is a
//       commit before <sha> since the last release (cutRunning), dated --running-date (the day that run started), so the cut is on it as it will be on GitHub. --previous <tag> cuts on
//       that release again: the tags after it are deleted in this checkout first.
//   node scripts/release-cut.mjs --running-cut
//       Prints running=<sha>, the head of release-cut.yml's one run in progress on main, or running= with none (runningCut), and
//       running-date=, the day that run started.
//       GITHUB_REPOSITORY, GH_TOKEN.
//   node scripts/release-cut.mjs --wait-for-release
//       Waits until every unfinished run of release.yml has started its uploads (publish, pypi and box in progress or done) or holds
//       them at the npm-release approval, up to 40 minutes, then goes on with a warning; nothing is created. GITHUB_REPOSITORY, GH_TOKEN.
//   node scripts/release-cut.mjs --wait-for-uploads
//       release.yml's verify job: waits until every older unfinished release run has finished pypi and box and uploaded its release
//       packages, up to 40 minutes, then goes on. GITHUB_REPOSITORY, GH_TOKEN, GITHUB_RUN_ID.
//   node scripts/release-cut.mjs --earlier-launcher-tag --package <directory>
//       release.yml's verify step, for a launcher a re-run found on npm already: prints the tag an earlier attempt of this run logged
//       it went out under, or nothing (earlierLauncherTag). GITHUB_REPOSITORY, GH_TOKEN, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT.
//   node scripts/release-cut.mjs --wait-for-older-launchers --tag <latest|next|superseded>
//       release.yml's launcher step, before the upload: waits until every older unfinished release run has ended its launcher step,
//       up to 40 minutes, then prints the tag to upload under: the one given, or superseded for latest when a newer release's launcher
//       went out already (newerLaunchers), with the line saying why. GITHUB_REPOSITORY, GH_TOKEN, GITHUB_RUN_ID.
//   node scripts/release-cut.mjs --publish --tag <tag>
//       Creates the local tag's commit and the tag on GitHub, and dispatches release.yml at it. GITHUB_REPOSITORY, GH_TOKEN.
import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fold, isVersionHeading, loadFragments, ownVersionPackages, PYTHON_PROJECTS, pythonVersionOf, releaseAtTag } from './changes.mjs';
import { onMain, readCiVerdict } from './release-ci-gate.mjs';
import { changelogGains, isVersionFile, moved } from './release-gated-cut.mjs';
import { compareVersions } from './release-version.mjs';
import { isMain } from './is-main.mjs';

const exec = promisify(execFile);
const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The identity the cut commits as: the workflow's own bot. */
export const BOT = { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' };

/** A git runner in `root`: `git(args, { input, env })` resolves to stdout (a Buffer with `raw`). */
export function gitIn(root) {
  return async (args, { input, env, raw = false } = {}) => {
    const child = exec('git', args, { cwd: root, env: { ...process.env, ...env }, maxBuffer: 256 * 1024 * 1024, encoding: raw ? 'buffer' : 'utf8' });
    if (input !== undefined) child.child.stdin.end(input);
    return (await child).stdout;
  };
}

/** The next beta after `version`: 0.1.0-beta.81 after 0.1.0-beta.80. Anything else is a person's call. */
export function nextBeta(version) {
  const match = /^(\d+\.\d+\.\d+-beta\.)(\d+)$/.exec(String(version));
  if (!match) throw new Error(`${JSON.stringify(version)} is not a beta version; cut a release at another version by hand (docs/releasing.md)`);
  return `${match[1]}${Number(match[2]) + 1}`;
}

/** The next patch of a plain x.y.z: the version lines of their own (the launcher, the Python projects) move by one patch. */
export function nextPatch(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version));
  if (!match) throw new Error(`${JSON.stringify(version)} is not an x.y.z version`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

/**
 * Whether a cut of `sha` may run, `{ pass: true }` or `{ pass: false, reason }`: `sha` is on main (`onMain`), and ci.yml's run of it
 * passed every required check (`ci`, release-ci-gate's verdict: the merge queue's run, which tested the commit main moved to).
 */
export function cutVerdict({ sha, onMain: contained, ci }) {
  if (!/^[0-9a-f]{40}$/.test(String(sha))) return { pass: false, reason: `not a commit sha: ${JSON.stringify(sha)}` };
  if (contained !== true) return { pass: false, reason: `${sha} is not on main: a release is cut from a commit main has` };
  if (ci?.pass !== true) return { pass: false, reason: `${sha} has no passing CI run to vouch for it: ${ci?.reason ?? 'the CI verdict could not be read'}` };
  return { pass: true };
}

const JSON_VERSION_LINE = /^(\s*"(?:version|@parcha\/[^"]+)": ")([^"]+)(",?)$/;
const PYTHON_VERSION_FILES = {
  python: { 'python/pyproject.toml': /^(version = ")([^"]+)(")$/, 'python/agentrun/__init__.py': /^(__version__ = ")([^"]+)(")$/ },
  connector: { 'connector/pyproject.toml': /^(version = ")([^"]+)(")$/, 'connector/src/agentrun_connector/__init__.py': /^(__version__ = ")([^"]+)(")$/ },
};

/**
 * One version file's text with the release's moves applied, line by line: in a package manifest (package.json, package-lock.json)
 * the `"version"` lines and the `"@parcha/..."` pins at the workspace version; in the root pnpm-lock.yaml the `specifier:` lines at
 * it; under deploy/ and in render.yaml every whole occurrence (image tags, the chart's version and appVersion). A manifest on a
 * version line of its own (`own`, `[from, to]`) moves its `"version"` line. A Python project's version lines move by `python`.
 * Nothing else is touched, so a version a field names for another reason (the launcher's hostedServeFloor) stays.
 */
export function bumpText(path, text, { workspace, own, python }) {
  const [from, to] = workspace;
  const lines = text.split('\n');
  const pythonLines = Object.values(PYTHON_VERSION_FILES).map(files => files[path]).find(Boolean);
  const edit = (line) => {
    if (pythonLines) {
      if (!python) return line;
      const match = pythonLines.exec(line);
      return match && match[2] === python[0] ? `${match[1]}${python[1]}${match[3]}` : line;
    }
    if (/(^|\/)package(-lock)?\.json$/.test(path)) {
      const match = JSON_VERSION_LINE.exec(line);
      if (!match) return line;
      if (own && /^\s*"version"/.test(line) && match[2] === own[0]) return `${match[1]}${own[1]}${match[3]}`;
      return match[2] === from ? `${match[1]}${to}${match[3]}` : line;
    }
    if (path === 'pnpm-lock.yaml') return /^\s*specifier: /.test(line) ? moved(line, [workspace]) : line;
    return moved(line, [workspace]);
  };
  return lines.map(edit).join('\n');
}

/**
 * The move of a Python project's version lines at `sha`, `[from, to]`, or null. `from` is the version `sha` says. Against the newest
 * release under it (`previous`, a tag): when what the project publishes changed since, one patch after the tag's version; else the
 * tag's version, so a version that main never got from a cut off main is still the one out. A version on main newer than the tag's
 * (a person moved it) stays, as does a development or pre-release version (0.1.11.dev0) and a project the tag did not have.
 */
async function pythonMove(git, previous, sha, dir) {
  const show = async (commit, path) => { try { return await git(['show', `${commit}:${path}`]); } catch { return null; } };
  const [was, now] = [await show(previous, `${dir}/pyproject.toml`), await show(sha, `${dir}/pyproject.toml`)];
  if (was === null || now === null) return null;
  const [released, current] = [pythonVersionOf(was), pythonVersionOf(now)];
  if (!/^\d+\.\d+\.\d+$/.test(current ?? '') || !/^\d+\.\d+\.\d+$/.test(released ?? '') || compareVersions(current, released) > 0) return null;
  // A version file that differs only in its version line is the tag's own move, not a change to what the project publishes.
  const versionLines = Object.entries(PYTHON_VERSION_FILES[dir]);
  const sameButVersion = async path => {
    const pattern = versionLines.find(([file]) => file === path)?.[1];
    if (!pattern) return false;
    const strip = text => text?.split('\n').filter(line => !pattern.test(line)).join('\n');
    return strip(await show(previous, path)) === strip(await show(sha, path));
  };
  let changed = false;
  for (const path of (await git(['diff', '--name-only', previous, sha, '--', dir])).split('\n').filter(Boolean)) {
    if (PYTHON_PROJECTS[dir](path.slice(dir.length + 1)) && !await sameButVersion(path)) { changed = true; break; }
  }
  const to = changed ? nextPatch(released) : released;
  return to === current ? null : [current, to];
}

/**
 * The changelog `text` at the cut's commit with every released section of `tagged` (the same changelog at the newest release tag)
 * that it lacks, put in below its Unreleased section in the tag's order. A tag cut off main has sections main never got; the next
 * cut's changelog keeps them, and only gains lines over main's. The Unreleased section is the tag's when that only gains lines over
 * `text`'s: a held package's fold goes there, on the tag alone, and its fragments are shipped, so no later fold brings them back; the
 * package's first published release lists them. One that `text`'s already holds is left as `text` has it; when neither holds the
 * other, it throws rather than drop either's notes. Text with no Unreleased heading, or no tag text, is returned as it is.
 */
export function withReleasedSections(text, tagged, path = 'CHANGELOG.md') {
  if (tagged == null) return text;
  const lines = text.split('\n');
  const unreleased = lines.findIndex(line => /^## \[?Unreleased\]?\s*$/i.test(line));
  if (unreleased < 0) return text;
  const theirs = tagged.split('\n');
  const missing = [];
  for (let at = 0; at < theirs.length; at += 1) {
    const line = theirs[at];
    if (!line.startsWith('## ') || /^## \[?Unreleased\]?\s*$/i.test(line)) continue;
    const version = line.slice(3).replace(/^\[/, '').split(/[\],\s]/)[0];
    if (lines.some(mine => isVersionHeading(mine, version))) continue;
    let end = theirs.findIndex((next, index) => index > at && next.startsWith('## '));
    if (end < 0) end = theirs.length;
    const block = theirs.slice(at, end);
    while (block.length && block.at(-1) === '') block.pop();
    missing.push(...block, '');
  }
  const sectionAt = (all, heading) => { const end = all.findIndex((line, index) => index > heading && line.startsWith('## ')); return [heading + 1, end < 0 ? all.length : end]; };
  const theirsUnreleased = theirs.findIndex(line => /^## \[?Unreleased\]?\s*$/i.test(line));
  if (theirsUnreleased >= 0) {
    const [from, to] = sectionAt(lines, unreleased);
    const [tagFrom, tagTo] = sectionAt(theirs, theirsUnreleased);
    const mine = lines.slice(from, to).join('\n');
    const tag = theirs.slice(tagFrom, tagTo).join('\n');
    if (mine !== tag && !changelogGains(tag, mine)) {
      if (!changelogGains(mine, tag)) throw new Error(`${path}: the release tag's Unreleased section is not this commit's with lines added: its notes and this commit's differ, so neither is dropped; fold that changelog by hand`);
      lines.splice(from, to - from, ...theirs.slice(tagFrom, tagTo));
    }
  }
  if (missing.length) {
    let next = lines.findIndex((line, index) => index > unreleased && line.startsWith('## '));
    if (next < 0) { next = lines.length; if (lines.at(-1) !== '') missing.unshift(''); }
    lines.splice(next, 0, ...missing);
  }
  return lines.join('\n');
}

/**
 * The newest release tag (`v*`, in version order, a release after its betas) that `sha` carries: its commit is `sha` or under it, or
 * it is a tag main does not hold whose commit's first parent is (release-cut.yml tags a commit off main whose parent is the main commit
 * it cut). A tag main holds counts only by its own commit: a release pull request squash-merged on `sha` has `sha` as its parent, but
 * `sha` does not carry it. Main is `refs/heads/main` and `refs/remotes/origin/main`, whichever exist; with neither, it throws. Null when
 * no tag is carried.
 */
export async function releaseTagUnder(root, sha) {
  const git = gitIn(root);
  const ancestor = async (commit, of) => { try { await git(['merge-base', '--is-ancestor', commit, of]); return true; } catch { return false; } };
  const mains = [];
  for (const ref of ['refs/heads/main', 'refs/remotes/origin/main']) {
    try { mains.push((await git(['rev-parse', '--verify', '--quiet', ref])).trim()); } catch { /* absent */ }
  }
  if (!mains.length) throw new Error('this checkout has no main (refs/heads/main or refs/remotes/origin/main): fetch it, so a tag cut off main is told from a release on main');
  const onMain = async commit => { for (const head of mains) if (await ancestor(commit, head)) return true; return false; };
  const tags = (await git(['-c', 'versionsort.suffix=-', 'tag', '--list', 'v*', '--sort=-v:refname'])).split('\n').filter(Boolean);
  for (const tag of tags) {
    const commit = (await git(['rev-parse', `${tag}^{commit}`])).trim();
    if (await ancestor(commit, sha)) return { tag, offMain: false };
    if (await onMain(commit)) continue;
    let parent;
    try { parent = (await git(['rev-parse', '--verify', '--quiet', `${commit}^1`])).trim(); } catch { continue; }
    if (await ancestor(parent, sha)) return { tag, offMain: true, parent };
  }
  return null;
}

/**
 * Cuts `sha` again on the release a first cut of it was on, `previous`, though releases were tagged since: deletes, in this checkout
 * only, each release tag (`v*`) after `previous` in releaseTagUnder's order, and returns them, newest first. Versions only go up, so
 * those are the tags made after that cut. It throws when `previous` is not a tag here, or when the newest release under `sha` is then
 * another tag, since then the cut would not be the first one again. release-archives.yml's release-smoke cuts what release-archives
 * packed this way: with a release tagged between the two jobs, its cut on the newest tag had another tree, and it smoked neither cut.
 */
export async function forgetReleasesAfter({ root = defaultRoot, sha, previous }) {
  const git = gitIn(root);
  const tags = (await git(['-c', 'versionsort.suffix=-', 'tag', '--list', 'v*', '--sort=-v:refname'])).split('\n').filter(Boolean);
  const at = tags.indexOf(previous);
  if (at < 0) throw new Error(`${JSON.stringify(previous)} is not a release tag here: fetch the tags first`);
  const after = tags.slice(0, at);
  if (after.length) await git(['tag', '-d', ...after]);
  const under = await releaseTagUnder(root, sha);
  if (under?.tag !== previous) throw new Error(`the newest release under ${sha} is ${under?.tag ?? 'none'}, not ${previous}, with the tags after ${previous} deleted: its cut on ${previous} cannot be made again here`);
  return after;
}

/**
 * The release commit's changed files at `sha`, `{ version, previous, files, folded }`: `files` maps each path to its new text, or null for
 * a fragment deleted. Every version is read from the newest release tag under `sha` (`releaseTagUnder`), so a cut does not need main to
 * have had the previous release: the workspace version moves from the one `sha` says to the beta after the tag's (or `version`), each
 * package on a version line of its own to one patch after the tag's (its manifest pins the server, which moves every release), each
 * Python project per `pythonMove`. The changelogs are `sha`'s with the sections the tag released and `sha` lacks (`withReleasedSections`),
 * then `changes.mjs`'s fold at `date` of the fragments not released yet: for a tag cut off main, a fragment its parent had shipped in it.
 * Every fragment at `sha` is deleted. Nothing is read from a working tree: the same commit, tags and date always give the same tree.
 */
export async function cutFiles({ root = defaultRoot, sha, version, date }) {
  const git = gitIn(root);
  const show = path => git(['show', `${sha}:${path}`]);
  const showAt = async (commit, path) => { try { return await git(['show', `${commit}:${path}`]); } catch { return null; } };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error(`the fold's date is YYYY-MM-DD, not ${JSON.stringify(date)}`);
  const under = await releaseTagUnder(root, sha);
  const base = under?.tag ?? sha;
  const workspaceFrom = JSON.parse(await show('package.json')).version;
  const to = version ?? nextBeta(JSON.parse(await showAt(base, 'package.json')).version);
  const previous = under ? await releaseAtTag(root, under.tag) : null;
  const files = new Map();
  const paths = (await git(['ls-tree', '-r', '--name-only', '-z', sha])).split('\0').filter(Boolean);

  const ownMoves = new Map();
  for (const directory of ownVersionPackages) {
    const path = `packages/${directory}/package.json`;
    if (!paths.includes(path)) continue;
    const was = JSON.parse(await show(path)).version;
    const released = JSON.parse(await showAt(base, path) ?? await show(path)).version;
    ownMoves.set(path, [was, nextPatch(compareVersions(was, released) > 0 ? was : released)]);
  }
  const pythonMoves = new Map();
  for (const dir of Object.keys(PYTHON_PROJECTS)) {
    const move = under ? await pythonMove(git, under.tag, sha, dir) : null;
    if (!move) continue;
    for (const path of Object.keys(PYTHON_VERSION_FILES[dir])) pythonMoves.set(path, move);
  }
  for (const path of paths.filter(isVersionFile)) {
    const text = await show(path);
    const after = bumpText(path, text, { workspace: [workspaceFrom, to], own: ownMoves.get(path), python: pythonMoves.get(path) });
    if (after !== text) files.set(path, after);
  }

  // A tag cut off main shipped every fragment its parent had: those stay out of this fold, and are deleted with the rest.
  const shipped = new Set();
  if (under?.offMain) for (const path of (await git(['ls-tree', '--name-only', under.parent, 'changes/'])).split('\n')) shipped.add(path);
  // The fold, on what it reads as `sha` has it, in a scratch folder (release-preflight's refold reads the same files).
  const scratch = await mkdtemp(join(tmpdir(), 'agentrun-release-cut-'));
  let folded = [];
  try {
    const fragments = paths.filter(path => /^changes\/[^/]+$/.test(path));
    const read = paths.filter(path => path === 'CHANGELOG.md' || /^packages\/[^/]+\/(?:package\.json|CHANGELOG\.md)$/.test(path));
    const original = new Map();
    for (const path of [...read, ...fragments.filter(path => !shipped.has(path))]) {
      let text = files.get(path) ?? await show(path);
      if (path.endsWith('CHANGELOG.md')) { original.set(path, text); text = withReleasedSections(text, under ? await showAt(under.tag, path) : null, path); }
      await mkdir(dirname(join(scratch, path)), { recursive: true });
      await writeFile(join(scratch, path), text);
    }
    folded = (await loadFragments(scratch)).map(fragment => `changes/${fragment.file}`);
    if (folded.length) await fold(scratch, to, date, { previous });
    for (const path of read.filter(path => path.endsWith('CHANGELOG.md'))) {
      const after = await readFile(join(scratch, path), 'utf8');
      if (after !== original.get(path)) files.set(path, after);
    }
    for (const path of fragments) if (path.endsWith('.md') && path !== 'changes/README.md') files.set(path, null);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return { version: to, previous: under?.tag ?? null, files, folded };
}

/** The commit message of a cut. It ends in a newline, as git stores it, so the commit the API creates has the same bytes. */
export const cutMessage = (version, sha) => `release: ${version}\n\nThe version bump and the changelog fold, cut by release-cut.yml on top of ${sha}, the main commit the merge queue proved.\n`;

/**
 * Writes the cut as a commit whose only parent is `sha` (through a scratch index, so no working tree or index of `root` is touched)
 * and returns `{ commit, tree }`. The identity and `when` (ISO 8601, UTC) are the author's and the committer's.
 */
export async function writeCut({ root = defaultRoot, sha, files, message, who = BOT, when }) {
  const git = gitIn(root);
  const scratch = await mkdtemp(join(tmpdir(), 'agentrun-release-index-'));
  const env = { GIT_INDEX_FILE: join(scratch, 'index') };
  try {
    await git(['read-tree', sha], { env });
    for (const [path, text] of files) {
      if (text === null) { await git(['update-index', '--force-remove', '--', path], { env }); continue; }
      const blob = (await git(['hash-object', '-w', '--stdin'], { input: text })).trim();
      const mode = (await git(['ls-tree', sha, '--', path])).split(' ')[0] || '100644';
      await git(['update-index', '--add', '--cacheinfo', `${mode},${blob},${path}`], { env });
    }
    const tree = (await git(['write-tree'], { env })).trim();
    const identity = { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_AUTHOR_DATE: when, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email, GIT_COMMITTER_DATE: when };
    const commit = (await git(['commit-tree', tree, '-p', sha, '-F', '-'], { input: message, env: identity })).trim();
    return { commit, tree };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * The cut in this checkout, with nothing read from GitHub: resolve `sha`, the files, the commit and a local tag `v<version>`. Returns
 * `{ tag, commit, tree, parent, version, previous, files, folded }`, or `{ skip: true, reason }` when no fragment at `sha` is unreleased:
 * nothing is written or tagged then. `check(full)` runs once there is something to cut, before anything is written, and throws to
 * refuse it. The merge queue's release-archives.yml run cuts its own commit this way (`--local`), to build the archives of the cut release-cut.yml will make.
 */
export async function cutHere({ root = defaultRoot, sha, date, when, check = async () => {} }) {
  const git = gitIn(root);
  let full;
  try { full = (await git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])).trim(); } catch { throw new Error(`${JSON.stringify(sha)} is not a commit here: fetch main first`); }
  const cut = await cutFiles({ root, sha: full, date });
  if (!cut.folded.length) return { skip: true, reason: `${full} has no changes/ fragment that ${cut.previous ?? 'a release'} did not ship: nothing to release` };
  await check(full);
  const tag = `v${cut.version}`;
  try { await git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]); throw new Error(`${tag} exists already`); } catch (error) { if (error.message === `${tag} exists already`) throw error; }
  const { commit, tree } = await writeCut({ root, sha: full, files: cut.files, message: cutMessage(cut.version, full), when });
  await git(['tag', tag, commit]);
  return { tag, commit, tree, parent: full, ...cut };
}

/**
 * The main commits since the last release that `sha` carries, oldest first and `sha` last, along first parents: those the newest
 * release tag under it (releaseTagUnder) does not hold, so after its commit (a tag on main) or the commit it was cut from (a tag off
 * main, whose parent that is). Just `sha` when it carries no release tag, or is the commit the tag was cut from.
 */
export async function commitsSinceRelease({ root = defaultRoot, sha }) {
  const git = gitIn(root);
  let full;
  try { full = (await git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])).trim(); } catch { throw new Error(`${JSON.stringify(sha)} is not a commit here: fetch main first`); }
  const under = await releaseTagUnder(root, full);
  if (!under) return [full];
  const commits = (await git(['rev-list', '--first-parent', '--reverse', `refs/tags/${under.tag}..${full}`])).split('\n').filter(Boolean);
  return commits.length ? commits : [full];
}

/**
 * The commit release-cut.yml is cutting now: the head of its one run in progress on main, as `{ sha, run, date }`, or `{ reason }` when
 * none is (or the read fails, or, as cut runs go one at a time, more than one is). That run tags on GitHub only after every release
 * before it has started its uploads (2 to 18 minutes on 2026-12-04), and a newer push replaces only a cut run that has not started, so
 * the one in progress releases its commit with the commits before it: the merge queue, which reads the tags, would otherwise cut on
 * the release before (beta.228, 230, 234, 235 and 237 built their archives for that). `date` is the UTC day the run started: its cut,
 * before the wait, dates the release's changelog that day, even when the tag goes up after midnight.
 */
export async function runningCut({ repository, token, fetchImpl = fetch }) {
  const headers = { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}/actions/workflows/release-cut.yml/runs?branch=main&event=push&status=in_progress&per_page=10`, { headers, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) return { reason: `release-cut.yml's runs could not be read: ${response.status}` };
    const listed = (await response.json())?.workflow_runs;
    const running = (Array.isArray(listed) ? listed : []).filter(run => run?.status === 'in_progress' && run.event === 'push' && run.head_branch === 'main'
      && run.path === '.github/workflows/release-cut.yml' && /^[0-9a-f]{40}$/.test(String(run.head_sha)));
    if (running.length !== 1) return { reason: `${running.length ? running.length : 'no'} release-cut.yml run${running.length === 1 ? ' is' : 's are'} in progress on main` };
    const started = String(running[0].run_started_at ?? '').slice(0, 10);
    return { sha: running[0].head_sha, run: running[0].id, ...(/^\d{4}-\d{2}-\d{2}$/.test(started) ? { date: started } : {}) };
  } catch (error) {
    return { reason: `release-cut.yml's runs could not be read: ${error.name}` };
  }
}

/**
 * The release `running` (runningCut's commit) is being cut as, tagged in this checkout only, when it is a main commit before `sha`
 * since the last release `sha` carries (commitsSinceRelease): cutHere of it. Its tag is then the previous release of every cut of
 * `sha`, as it will be on GitHub. Returns that cut, `{ skip, reason }` when it releases nothing (release-cut.yml tags nothing then
 * either), or `{ ignored }` when `running` is not such a commit: its release is tagged here already, or it is not under `sha`.
 */
export async function cutRunning({ root = defaultRoot, sha, running, date, when }) {
  const git = gitIn(root);
  let full;
  try { full = (await git(['rev-parse', '--verify', '--quiet', `${running}^{commit}`])).trim(); } catch { return { ignored: `${running} is not a commit here` }; }
  const commits = await commitsSinceRelease({ root, sha });
  if (!commits.slice(0, -1).includes(full)) return { ignored: `${full} is not a commit before ${commits.at(-1)} since the last release` };
  return cutHere({ root, sha: full, date, when });
}

/**
 * The merge queue's second cut of `sha`, tagged in this checkout only: each commit before it since the last release
 * (commitsSinceRelease) that has a fragment to release is cut first, alone and in order, then `sha` on their tags. release-cut.yml cuts
 * each push, and a pushed commit whose cut run had not started when the next push came is folded into that push's release, as are the
 * commits of one push; so whether the commits before `sha` are released with it (cutHere's cut) or alone depends on when they were
 * pushed, and the queue builds the archives of both. Returns `sha`'s cut with `before`, the tags cut first, or `{ skip: true, reason }`
 * when none was: then the cut is cutHere's.
 */
export async function cutAlone({ root = defaultRoot, sha, date, when }) {
  const commits = await commitsSinceRelease({ root, sha });
  const before = [];
  for (const commit of commits.slice(0, -1)) {
    const cut = await cutHere({ root, sha: commit, date, when });
    if (!cut.skip) before.push(cut.tag);
  }
  if (!before.length) return { skip: true, reason: `no commit before ${commits.at(-1)} since the last release has a fragment to release: its cut is the one with every commit` };
  return { ...await cutHere({ root, sha: commits.at(-1), date, when }), before };
}

/**
 * The merge queue's third cut of `sha`, tagged in this checkout only: the commits before it since the last release released together
 * first (cutHere of the one before it), then `sha` on that tag. That is the release when they were on main, or pushed together, before
 * `sha`'s own push: beta.177, where the queue built #4737's commit on main with #4741 and the commit before it unreleased, and
 * release-cut.yml released those two as beta.176 and #4737 as beta.177. Returns `sha`'s cut with `before`, the tag cut first, or
 * `{ skip: true, reason }` when it is another cut's tree: with no commit before it that has a fragment to release, cutHere's; with
 * one, cutAlone's, unless a commit after that one moves a version line of its own (a Python project's client changed with no
 * fragment): released together, it moves once, in the first release; alone, it moves again in `sha`'s. So with one, the trees are
 * compared, cutAlone's tags deleted here before this cut's are made. It is skipped too when the commits before it, released together,
 * release nothing (a later one took the fragment out again): `sha` would cut on the last release, cutHere's tree.
 */
export async function cutAfter({ root = defaultRoot, sha, date, when }) {
  const commits = await commitsSinceRelease({ root, sha });
  const earlier = commits.slice(0, -1);
  const seen = new Set();
  let carrying = 0;
  for (const commit of earlier) {
    const { folded } = await cutFiles({ root, sha: commit, date });
    const fresh = folded.filter(path => !seen.has(path));
    if (fresh.length) carrying += 1;
    for (const path of fresh) seen.add(path);
  }
  const same = { skip: true, reason: `${carrying ? 'one commit' : 'no commit'} before ${commits.at(-1)} since the last release has a fragment to release: released together first, they are ${carrying ? "cutAlone's" : "cutHere's"} cut` };
  if (!carrying) return same;
  const forget = async tags => { tags = tags.filter(Boolean); if (tags.length) await gitIn(root)(['tag', '-d', ...tags]); };
  const alone = carrying === 1 ? await cutAlone({ root, sha, date, when }) : undefined;
  // cutAlone tags the commits before `sha` even when `sha` has nothing to release (a skip with `before`): those go too.
  if (alone) await forget([...(alone.before ?? []), alone.tag]);
  const first = await cutHere({ root, sha: earlier.at(-1), date, when });
  // Released together, they may release nothing (a commit after the one with a fragment took it out again): `sha` then cuts on the
  // last release, which is cutHere's cut, and kept under the same tree's name it would replace those archives.
  if (first.skip) return { skip: true, reason: `the commits before ${commits.at(-1)} since the last release have nothing to release together: its cut is cutHere's` };
  const cut = await cutHere({ root, sha: commits.at(-1), date, when });
  if (cut.skip || (alone && !alone.skip && alone.tree === cut.tree)) {
    await forget([first.tag, ...(cut.skip ? [] : [cut.tag])]);
    return cut.skip ? cut : same;
  }
  return { ...cut, before: [first.tag] };
}

/**
 * The cut, start to finish but for GitHub: `cutHere`, refusing what `cutVerdict` refuses (reading main and the CI runs through
 * `readMain` and `readCi`, release-ci-gate's by default). The cut is local and reads nothing from GitHub until there is something to
 * cut: a commit with nothing to release is skipped before main or CI are asked.
 */
export async function prepareCut({ root = defaultRoot, sha, date, when, repository, token, fetchImpl = fetch, wait, readMain = onMain, readCi = readCiVerdict }) {
  return cutHere({
    root, sha, date, when,
    check: async full => {
      const contained = await readMain({ repository, sha: full, token, fetchImpl, wait });
      const ci = contained ? await readCi({ repository, sha: full, token, fetchImpl, wait }) : undefined;
      const said = cutVerdict({ sha: full, onMain: contained, ci });
      if (!said.pass) throw new Error(said.reason);
    },
  });
}

/**
 * The step outputs of a cut (GITHUB_OUTPUT lines): release-cut.yml's tag, the tree release-archives.yml's release-archives job names its
 * artifact for, and the release the cut is on (empty for none), which release-smoke cuts on again (forgetReleasesAfter).
 */
export const cutOutputs = cut => `tag=${cut.tag}\ncommit=${cut.commit}\nparent=${cut.parent}\ntree=${cut.tree}\nprevious=${cut.previous ?? ''}`;

/** What the npm-release approver reads in the run's summary: the cut's parent, the diff, and each changelog's new section. */
export async function summary({ root = defaultRoot, tag, parent, version }) {
  const git = gitIn(root);
  const diff = await git(['diff', '--no-color', '--stat', parent, tag]);
  const patch = await git(['diff', '--no-color', parent, tag, '--', '.', ':(exclude)changes/*', ':(exclude)CHANGELOG.md', ':(exclude)**/CHANGELOG.md']);
  const deleted = (await git(['diff', '--name-only', '--diff-filter=D', parent, tag, '--', 'changes/'])).split('\n').filter(Boolean);
  const sections = [];
  for (const path of (await git(['diff', '--name-only', parent, tag, '--', 'CHANGELOG.md', '**/CHANGELOG.md'])).split('\n').filter(Boolean)) {
    const lines = (await git(['show', `${tag}:${path}`])).split('\n');
    const at = lines.findIndex(line => line.startsWith(`## ${version}`));
    if (at < 0) continue;
    const end = lines.findIndex((line, index) => index > at && line.startsWith('## '));
    sections.push(`### ${path}\n\n${lines.slice(at, end < 0 ? undefined : end).join('\n').trim()}\n`);
  }
  const fence = text => `\`\`\`\`\n${text.trimEnd()}\n\`\`\`\`\n`;
  return [
    `## ${tag}, cut from ${parent}`, '',
    `The release commit's parent is ${parent}, the main commit the merge queue proved. It changes only the version lines, the changelogs and the folded fragments; the gate checked that before the tag was created.`, '',
    fence(diff), '### The version lines', '', `\`\`\`\`diff\n${patch.trimEnd()}\n\`\`\`\``, '',
    `### Fragments folded (${deleted.length})`, '', ...deleted.map(path => `- \`${path}\``), '',
    '## The folded changelogs', '', ...sections,
  ].join('\n');
}

/**
 * What GitHub said in a failed answer: its `message` and its `errors` (strings, or objects of resource, field, code and message), as
 * `: <message> (<errors>)`, at most 1000 characters; '' for an answer with neither, no body, or a body that is not JSON.
 */
export async function githubSaid(response) {
  const text = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
  let answer = {};
  try { answer = JSON.parse(text) ?? {}; } catch { answer = {}; }
  const errors = (Array.isArray(answer.errors) ? answer.errors : [])
    .map(each => (typeof each === 'string' ? each : [each?.resource, each?.field, each?.code, each?.message].filter(Boolean).join(' ')))
    .filter(Boolean);
  const words = [typeof answer.message === 'string' ? answer.message : '', errors.length ? `(${errors.join('; ')})` : ''].filter(Boolean).join(' ');
  return words ? `: ${words}`.slice(0, 1000) : '';
}

/**
 * POSTs JSON to the GitHub API: three attempts 10 s apart on an answer of 5xx or none; anything else that is not 2xx throws. The
 * error names the status and what GitHub said (githubSaid), so a refusal such as a 422 on a tree says why.
 */
export async function post(path, body, { token, fetchImpl, wait, retry = true }) {
  const headers = { accept: 'application/vnd.github+json', 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetchImpl(`https://api.github.com/${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) }).catch(error => ({ ok: false, status: error.name }));
    if (response.ok) return response.status === 204 ? null : response.json();
    const transient = typeof response.status !== 'number' || response.status >= 500;
    if (!retry || !transient || attempt === 3) {
      const error = new Error(`GitHub answered ${response.status} for POST ${path}${await githubSaid(response)}`);
      error.status = response.status;
      throw error;
    }
    await wait(10_000);
  }
}

const sleep = ms => new Promise(done => setTimeout(done, ms));

/**
 * Creates on GitHub the commit of `tree` on its one parent `parent`, both objects in the repository at `root` (the Git Data API: a
 * blob for each file that differs from the parent's tree, a tree on the parent's tree, the commit). GitHub's tree must be `tree` and
 * its commit's one parent `parent`, or it throws before anything points at the commit (`unless` ends that message). `author` and
 * `committer` ({ name, email, date }) are optional: without them GitHub writes the token's identity. Returns GitHub's commit.
 */
export async function createCommitOnGitHub({ root = defaultRoot, tree, parent, message, author, committer, repository, token, fetchImpl = fetch, wait = sleep, unless = 'nothing points at it' }) {
  const git = gitIn(root);
  const options = { token, fetchImpl, wait };
  const changed = [];
  const raw = (await git(['diff-tree', '-r', '--no-renames', '--raw', '-z', '--no-abbrev', parent, tree])).split('\0');
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, mode, , blob, status] = raw[i].replace(/^:/, '').split(' ');
    changed.push({ path: raw[i + 1], mode, blob, status });
  }
  // The blobs go up eight at a time (a release changes about forty files); the tree lists them in diff order whatever order they land in.
  const entries = new Array(changed.length);
  let next = 0;
  const upload = async () => {
    for (let at = next++; at < changed.length; at = next++) {
      const { path, mode, blob, status } = changed[at];
      if (status === 'D') { entries[at] = { path, mode: '100644', type: 'blob', sha: null }; continue; }
      const content = (await git(['cat-file', 'blob', blob], { raw: true })).toString('base64');
      const made = await post(`repos/${repository}/git/blobs`, { content, encoding: 'base64' }, options);
      if (made?.sha !== blob) throw new Error(`GitHub made blob ${made?.sha} for ${path}, not ${blob}`);
      entries[at] = { path, mode, type: 'blob', sha: blob };
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, changed.length) }, upload));
  const parentTree = (await git(['rev-parse', `${parent}^{tree}`])).trim();
  const madeTree = await post(`repos/${repository}/git/trees`, { base_tree: parentTree, tree: entries }, options);
  if (madeTree?.sha !== tree) throw new Error(`GitHub made tree ${madeTree?.sha}, not the checked tree ${tree}; ${unless}`);
  const made = await post(`repos/${repository}/git/commits`, { message, tree, parents: [parent], ...(author ? { author } : {}), ...(committer ? { committer } : {}) }, options);
  if (made?.tree?.sha !== tree || JSON.stringify((made?.parents ?? []).map(each => each.sha)) !== JSON.stringify([parent])) {
    throw new Error(`GitHub's commit ${made?.sha} is not the checked tree on ${parent}; ${unless}`);
  }
  return made.sha;
}

/** How long a cut waits for the release before it: a release takes about 20 minutes, its npm-release approval included. */
export const RELEASE_WAIT_MS = 40 * 60_000;

/** Every status of a workflow run that has not completed. */
export const UNFINISHED_RUN_STATUSES = ['requested', 'queued', 'pending', 'waiting', 'in_progress'];

/** The jobs of release.yml that upload, under the npm-release approval: npm (publish), PyPI (pypi), the box image and template (box). */
export const UPLOAD_JOBS = ['publish', 'pypi', 'box'];

/** The job statuses that say a job has started: it holds its concurrency group, or is done. */
const STARTED = ['in_progress', 'completed'];
/** A job held at its environment's approval (npm-release): it waits for a person, not for a concurrency group. */
const AT_APPROVAL = 'waiting';
/** The upload jobs with a concurrency group of their own (release.yml): one of them at the approval holds its group, and every other
 *  run's job of that name queues behind it until a person answers. */
const GROUPED_UPLOADS = ['pypi', 'box'];
/** The statuses of a job GitHub has not started: queued, for a runner or for its concurrency group. */
const NOT_STARTED = ['queued', 'pending'];
/** The environment the upload jobs ask approval for (release.yml). */
export const UPLOAD_ENVIRONMENT = 'npm-release';
// The publish job's two upload steps, by name (release.yml): the release packages first, then the launcher once npm lists its pins.
// Releases overlap: a newer one uploads once the older ones have uploaded their release packages, and its launcher only after every
// older launcher's step has ended, so no older launcher lands after a newer one.
export const PUBLISH_STEPS = { packages: 'Publish the release packages', launcher: 'Publish the launcher once npm lists its pins' };

/**
 * Polls release.yml's runs every 30 seconds until `holds(run, uploads, steps)` is false for every unfinished run that `among` keeps, and
 * returns the milliseconds it waited. `uploads` maps each of UPLOAD_JOBS to its status in the run's newest attempt ('not listed'
 * before the run reaches it), and `steps` each of PUBLISH_STEPS to its step's status in the publish job ('not listed' likewise). It reads the 20 newest runs, and the runs in each of `statuses` (GitHub's filter finds an old release
 * re-run however many runs are newer; it is not the run's status: beta.90's run, in progress between its jobs, was in no unfinished
 * status's list), then the jobs of each unfinished run. A read that fails, or a body that is not a list, holds the wait. `holds` also
 * gets `parked(name, status)`: true when the job is at the npm-release approval, or is a pypi or box job not started while another
 * unfinished run's job of that name is at the approval, so queued behind a person in its concurrency group. Once `budgetMs` passes it
 * calls `onBudget(why)` and returns what that returns.
 */
async function holdWhile({ repository, token, fetchImpl, wait, now, budgetMs, log, statuses, among, holds, onBudget }) {
  const start = now();
  const headers = { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const read = async (label, path, key) => {
    try {
      const response = await fetchImpl(`https://api.github.com/repos/${repository}/actions/${path}`, { headers, signal: AbortSignal.timeout(30_000) });
      if (!response.ok) return { failed: `${label}: ${response.status}` };
      const list = (await response.json())?.[key];
      return Array.isArray(list) ? { list } : { failed: `${label}: no list of ${key === 'jobs' ? 'jobs' : 'runs'}` };
    } catch (error) {
      return { failed: `${label}: ${error.name}` };
    }
  };
  // A job's npm-release deployment says whether it waits for a person when the job's status can't: beta.618's publish job read
  // "queued" for 90 minutes with no runner, while its deployment went from waiting to queued and back to waiting in one second
  // (22:18:43-44Z on 12-11) and was never approved again, so every wait took it for a job about to start and ran out its 40 minutes
  // (beta.619's verify, beta.620's cut). For each job not started, the newest status of the deployment naming it (its log_url ends
  // in the job's id) decides: `waiting` is at the approval. A read that fails, or no deployment naming the job, leaves the job's status.
  const deploymentWaits = async (run, ids) => {
    const waiting = new Set();
    if (!/^[0-9a-f]{40}$/.test(String(run?.head_sha))) return waiting;
    try {
      const response = await fetchImpl(`https://api.github.com/repos/${repository}/deployments?environment=${UPLOAD_ENVIRONMENT}&sha=${run.head_sha}&per_page=100`, { headers, signal: AbortSignal.timeout(30_000) });
      const deployments = response.ok ? await response.json() : [];
      for (const deployment of Array.isArray(deployments) ? deployments : []) {
        if (!Number.isInteger(deployment?.id)) continue;
        const answer = await fetchImpl(`https://api.github.com/repos/${repository}/deployments/${deployment.id}/statuses?per_page=1`, { headers, signal: AbortSignal.timeout(30_000) });
        const newest = answer.ok ? (await answer.json())?.[0] : undefined;
        const job = Number(/\/job\/(\d+)$/.exec(String(newest?.log_url ?? newest?.target_url ?? ''))?.[1]);
        if (newest?.state === AT_APPROVAL && ids.has(job)) waiting.add(job);
      }
    } catch { /* the jobs' own statuses stand */ }
    return waiting;
  };
  for (;;) {
    const reads = await Promise.all([undefined, ...statuses].map(status => read(status ?? 'newest', `workflows/release.yml/runs?${status ? `status=${status}&per_page=100` : 'per_page=20'}`, 'workflow_runs')));
    const failed = reads.filter(each => each.failed).map(each => each.failed);
    const unfinished = [...new Map(reads.flatMap(each => each.list ?? []).filter(run => run?.status !== 'completed' && among(run)).map(run => [run.id, run])).values()];
    const seen = [];
    for (const run of unfinished) {
      const jobs = await read(`jobs of run ${run.id}`, `runs/${run.id}/jobs?per_page=100`, 'jobs');
      if (jobs.failed) { failed.push(jobs.failed); continue; }
      const uploads = Object.fromEntries(UPLOAD_JOBS.map(name => [name, jobs.list.find(job => job?.name === name)?.status ?? 'not listed']));
      const unstarted = jobs.list.filter(job => UPLOAD_JOBS.includes(job?.name) && NOT_STARTED.includes(job.status) && Number.isInteger(job.id));
      if (unstarted.length) {
        const waiting = await deploymentWaits(run, new Set(unstarted.map(job => job.id)));
        for (const job of unstarted) if (waiting.has(job.id)) uploads[job.name] = AT_APPROVAL;
      }
      const publish = jobs.list.find(job => job?.name === 'publish');
      const steps = Object.fromEntries(Object.entries(PUBLISH_STEPS).map(([key, name]) => [key, (Array.isArray(publish?.steps) ? publish.steps : []).find(step => step?.name === name)?.status ?? 'not listed']));
      seen.push({ run, uploads, steps });
    }
    const atApproval = new Set(seen.flatMap(({ uploads }) => GROUPED_UPLOADS.filter(name => uploads[name] === AT_APPROVAL)));
    const parked = (name, status) => status === AT_APPROVAL || (GROUPED_UPLOADS.includes(name) && NOT_STARTED.includes(status) && atApproval.has(name));
    const held = [];
    for (const { run, uploads, steps } of seen) {
      if (holds(run, uploads, steps, parked)) held.push(`${run.head_branch} (run ${run.id}, ${UPLOAD_JOBS.map(name => `${name} ${uploads[name]}`).join(', ')}${uploads.publish === 'in_progress' ? `; publish's ${Object.keys(PUBLISH_STEPS).map(key => `${key} ${steps[key]}`).join(', ')}` : ''})`);
    }
    if (!failed.length && !held.length) return now() - start;
    const why = [...held, ...(failed.length ? [`the runs could not be read (${failed.join(', ')})`] : [])].join('; ');
    if (now() - start >= budgetMs) return onBudget(why, now() - start);
    log(`Waiting for the release before this one: ${why}.`);
    await wait(30_000);
  }
}

/**
 * The cut's wait: until every unfinished run of release.yml has started its uploads (publish, pypi and box each in progress or done),
 * or holds one at the npm-release approval. GitHub kept one job pending in a group and a newer one cancelled it: when the whole run was
 * the group, that cost beta.86 and beta.88, tags that name versions npm never got. The publish job holds no group now, and pypi's and
 * box's queue every pending job (release.yml, `queue: max`), so a newer release cancels none; this wait only keeps a new release from
 * queueing behind one GitHub has not started. A job at the approval waits for a person, as long as they take (beta.104's box waited
 * 50 minutes after a re-run): the cut goes on, and the new release's job queues behind it, as does a pypi or box job already queued
 * behind one at the approval (beta.556's, never approved, held every cut from beta.557 to its 40 minutes). Its gate and verify job run beside the
 * uploads before it, and its verify job waits for them to finish (waitForUploads). Cut runs go one at a time (release-cut's
 * concurrency), and a newer push replaces a cut run still waiting to start, whose fragments its cut carries. Once `budgetMs` passes it
 * goes on with a warning naming what it waited for. Returns the milliseconds it waited.
 */
export async function waitForRelease({ repository, token, fetchImpl = fetch, wait = sleep, now = Date.now, budgetMs = RELEASE_WAIT_MS, log = console.log }) {
  return holdWhile({
    repository, token, fetchImpl, wait, now, budgetMs, log, statuses: UNFINISHED_RUN_STATUSES, among: () => true,
    holds: (run, uploads, steps, parked) => UPLOAD_JOBS.some(name => !STARTED.includes(uploads[name]) && !parked(name, uploads[name])),
    onBudget: (why, waited) => {
      log(`::warning::A release has not started its uploads after ${Math.round(budgetMs / 60_000)} minutes: ${why}. Cutting anyway: pypi's and box's concurrency groups queue every pending job, so the new release's jobs queue behind it.`);
      return waited;
    },
  });
}

// An older run's publish job has uploaded its release packages once that step ended, or the job did.
const packagesUploaded = (uploads, steps) => uploads.publish === 'completed' || steps.packages === 'completed';

/**
 * The verify job's last step: until every unfinished release run older than `runId` (run ids grow) has finished pypi and box, and its
 * publish job has uploaded the release packages, so this run's pypi and box never wait in their concurrency groups behind another
 * run's, and its three upload jobs ask for the npm-release approval together. The older publish job may still be waiting for npm to
 * list its launcher's pins (most of npm's processing time): the publish job has no group, and this run's launcher waits for the older
 * launchers itself (waitForOlderLaunchers). It reads the runs as the cut does, so an older release re-run is found however many runs
 * are newer. An older upload job at the npm-release approval, or a pypi or box job queued behind one there, is not waited for: it waits
 * for a person, who may never answer (the approval goes to the newest release; beta.556's, never approved, cost every release from
 * beta.557 on this wait's 40 minutes), and this release's jobs then wait for their groups as they would after the budget. Once
 * `budgetMs` passes it goes on, with a warning: pypi and box still wait for their groups, and the approval may be asked for more than
 * once.
 */
export async function waitForUploads({ repository, token, runId, fetchImpl = fetch, wait = sleep, now = Date.now, budgetMs = RELEASE_WAIT_MS, log = console.log }) {
  if (!/^[1-9]\d*$/.test(String(runId ?? ''))) throw new Error(`the release run's id is ${JSON.stringify(runId)}, not a run id`);
  return holdWhile({
    repository, token, fetchImpl, wait, now, budgetMs, log, statuses: UNFINISHED_RUN_STATUSES, among: run => Number(run?.id) < Number(runId),
    holds: (run, uploads, steps, parked) => UPLOAD_JOBS.some(name => !parked(name, uploads[name]) && (name === 'publish' ? !packagesUploaded(uploads, steps) : uploads[name] !== 'completed')),
    onBudget: (why, waited) => { log(`::warning::the uploads before this release have not finished after ${Math.round(budgetMs / 60_000)} minutes: ${why}. Going on: each upload job waits for its concurrency group, and the npm-release approval may be asked for again.`); return waited; },
  });
}

/**
 * The publish job's launcher step, right before the launcher's upload: until every unfinished release run older than `runId` has ended
 * its own launcher step (or its publish job has ended), so an older launcher never lands after this one and moves npm's latest back.
 * npm can't say: it lists an upload minutes after accepting it, so the order comes from the runs' steps, which GitHub reports at
 * once. An older publish job still at the npm-release approval is not waited for: it has uploaded nothing, and if a person approves it
 * later, its launcher finds this one out already and goes out as superseded, not latest (newerLaunchers), as a re-run's does. Once
 * `budgetMs` passes it goes on with a warning; the read-back after the upload then says whether latest went back.
 */
export async function waitForOlderLaunchers({ repository, token, runId, fetchImpl = fetch, wait = sleep, now = Date.now, budgetMs = RELEASE_WAIT_MS, log = console.log }) {
  if (!/^[1-9]\d*$/.test(String(runId ?? ''))) throw new Error(`the release run's id is ${JSON.stringify(runId)}, not a run id`);
  return holdWhile({
    repository, token, fetchImpl, wait, now, budgetMs, log, statuses: UNFINISHED_RUN_STATUSES, among: run => Number(run?.id) < Number(runId),
    holds: (run, uploads, steps) => uploads.publish !== 'completed' && uploads.publish !== AT_APPROVAL && steps.launcher !== 'completed',
    onBudget: (why, waited) => { log(`::warning::an older release's launcher has not been uploaded after ${Math.round(budgetMs / 60_000)} minutes: ${why}. Uploading this launcher now; the read-back after it says where latest stands.`); return waited; },
  });
}

/** How many times newerLaunchers reads the runs before it gives up, and the wait between tries. */
export const NEWER_READ_TRIES = 3;
export const NEWER_READ_RETRY_MS = 10_000;

/**
 * After waitForOlderLaunchers, for a launcher about to go out as latest: the newer release runs (id above `runId`, among the 20 newest
 * runs of release.yml, finished or not) whose launcher has gone out already. waitForOlderLaunchers orders only the runs unfinished when
 * it reads them, so a re-run of an older release's publish job, started after a newer release uploaded its launcher, would otherwise take
 * latest back while npm does not list the newer launcher yet. A newer run's launcher counts as gone out once its publish job's launcher
 * step succeeded, or, for a run whose publish job has no such step (an older workflow), once that job succeeded. Either may also mean npm
 * refused it or it went out at next: this launcher then goes out under superseded, and latest stays where it is, never moving back.
 * Returns one line per such run, or none. A read that fails is tried NEWER_READ_TRIES times, then it throws: the launcher is not
 * published.
 */
export async function newerLaunchers({ repository, token, runId, fetchImpl = fetch, wait = sleep }) {
  if (!/^[1-9]\d*$/.test(String(runId ?? ''))) throw new Error(`the release run's id is ${JSON.stringify(runId)}, not a run id`);
  const headers = { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const read = async (path, key) => {
    let why;
    for (let attempt = 1; attempt <= NEWER_READ_TRIES; attempt++) {
      try {
        const response = await fetchImpl(`https://api.github.com/repos/${repository}/actions/${path}`, { headers, signal: AbortSignal.timeout(30_000) });
        const list = response.ok ? (await response.json())?.[key] : undefined;
        if (Array.isArray(list)) return list;
        why = response.ok ? `no list of ${key === 'jobs' ? 'jobs' : 'runs'}` : String(response.status);
      } catch (error) {
        why = error.name;
      }
      if (attempt < NEWER_READ_TRIES) await wait(NEWER_READ_RETRY_MS);
    }
    throw new Error(`the newer release runs could not be read (${path}: ${why}, after ${NEWER_READ_TRIES} tries), so this launcher was not published: it can't tell whether a newer launcher went out`);
  };
  const out = [];
  for (const run of (await read('workflows/release.yml/runs?per_page=20', 'workflow_runs')).filter(run => Number(run?.id) > Number(runId))) {
    const publish = (await read(`runs/${run.id}/jobs?per_page=100`, 'jobs')).find(job => job?.name === 'publish');
    const step = (Array.isArray(publish?.steps) ? publish.steps : []).find(each => each?.name === PUBLISH_STEPS.launcher);
    if (step ? step.conclusion === 'success' : publish?.conclusion === 'success') out.push(`${run.head_branch} (run ${run.id})`);
  }
  return out;
}

/**
 * The tag this run's launcher `directory` went out under on an earlier attempt of the run, from that attempt's publish job log
 * (`The launcher <directory> went out under <tag>.`), the latest attempt first; undefined when no earlier attempt logged it (attempt 1, an attempt of an
 * older workflow, a log GitHub no longer keeps). npm's dist-tags can't say it: a later release moves next, and an older launcher can
 * take latest. GitHub answers a log with a redirect to its own URL, which is read without the token. A read that fails is tried
 * NEWER_READ_TRIES times, then throws.
 */
export async function earlierLauncherTag({ repository, token, runId, attempt, directory, fetchImpl = fetch, wait = sleep }) {
  if (!/^[1-9]\d*$/.test(String(runId ?? ''))) throw new Error(`the release run's id is ${JSON.stringify(runId)}, not a run id`);
  if (!/^[1-9]\d*$/.test(String(attempt ?? ''))) throw new Error(`the run's attempt is ${JSON.stringify(attempt)}, not an attempt number`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(directory ?? ''))) throw new Error(`${JSON.stringify(directory)} is not a package directory`);
  const headers = { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const tried = async (what, read) => {
    let why;
    for (let attempt = 1; attempt <= NEWER_READ_TRIES; attempt++) {
      try {
        return await read();
      } catch (error) {
        why = error.message;
      }
      if (attempt < NEWER_READ_TRIES) await wait(NEWER_READ_RETRY_MS);
    }
    throw new Error(`${what} could not be read (${why}, after ${NEWER_READ_TRIES} tries)`);
  };
  const api = `https://api.github.com/repos/${repository}/actions`;
  const line = new RegExp(`The launcher ${directory} went out under (latest|next|superseded)\\.`, 'g');
  for (let earlier = Number(attempt) - 1; earlier >= 1; earlier--) {
    const jobs = await tried(`attempt ${earlier}'s jobs`, async () => {
      const response = await fetchImpl(`${api}/runs/${runId}/attempts/${earlier}/jobs?per_page=100`, { headers, signal: AbortSignal.timeout(30_000) });
      const list = response.ok ? (await response.json())?.jobs : undefined;
      if (!Array.isArray(list)) throw new Error(response.ok ? 'no list of jobs' : String(response.status));
      return list;
    });
    const publish = jobs.find(job => job?.name === 'publish');
    if (!publish?.id) continue;
    const log = await tried(`attempt ${earlier}'s publish log`, async () => {
      const located = await fetchImpl(`${api}/jobs/${publish.id}/logs`, { headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
      if (located.status === 404 || located.status === 410) return '';
      const where = located.headers.get('location');
      if (located.status !== 302 || !where) throw new Error(String(located.status));
      const response = await fetchImpl(where, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(String(response.status));
      return response.text();
    });
    const found = [...log.matchAll(line)].at(-1);
    if (found) return found[1];
  }
  return undefined;
}

/**
 * The launcher step's tag (release.yml): waits for the older launchers (waitForOlderLaunchers), then returns what the step uploads under,
 * as its two lines: the tag it was given, or, for latest, `superseded` and the line saying why when a newer release's launcher went out
 * already (newerLaunchers). `log` gets the wait's lines.
 */
export async function launcherTag({ tag, repository, token, runId, fetchImpl = fetch, wait = sleep, now = Date.now, budgetMs = RELEASE_WAIT_MS, log = console.error }) {
  if (!['latest', 'next', 'superseded'].includes(tag)) throw new Error('usage: node scripts/release-cut.mjs --wait-for-older-launchers --tag <latest|next|superseded>');
  const waited = await waitForOlderLaunchers({ repository, token, runId, fetchImpl, wait, now, budgetMs, log });
  log(waited ? `The launchers of the releases before this one are uploaded, after ${Math.round(waited / 1000)} s.` : 'No release before this one has a launcher to upload.');
  const newer = tag === 'latest' ? await newerLaunchers({ repository, token, runId, fetchImpl, wait }) : [];
  return newer.length ? `superseded\nA newer release uploaded its launcher before this one: ${newer.join(', ')}. This launcher goes out under the superseded tag, so latest never moves back to it.` : tag;
}

/**
 * Creates the local tag's commit on GitHub (createCommitOnGitHub), then the tag (refs API) at it, then dispatches release.yml at the
 * tag. The tree GitHub answers must be the local tree and the commit's parent the local parent, or nothing is tagged. A tag that
 * exists already at this commit (an earlier try of the POST made it) is taken as created. A failed dispatch throws, naming the tag
 * and the dispatch to make by hand.
 */
export async function publishCut({ root = defaultRoot, tag, repository, token, fetchImpl = fetch, wait = sleep, log = console.log }) {
  const git = gitIn(root);
  const commit = (await git(['rev-parse', `refs/tags/${tag}^{commit}`])).trim();
  const [tree, parentsLine, authorName, authorEmail, authorDate, committerName, committerEmail, committerDate] =
    (await git(['show', '-s', '--format=%T%n%P%n%an%n%ae%n%aI%n%cn%n%ce%n%cI', commit])).split('\n');
  const parents = parentsLine.split(' ').filter(Boolean);
  if (parents.length !== 1) throw new Error(`${tag} is not a cut: its commit has ${parents.length} parents`);
  const message = (await git(['cat-file', 'commit', commit])).split('\n\n').slice(1).join('\n\n');
  const options = { token, fetchImpl, wait };
  const made = { sha: await createCommitOnGitHub({
    root, tree, parent: parents[0], message, repository, token, fetchImpl, wait, unless: 'nothing is tagged',
    author: { name: authorName, email: authorEmail, date: authorDate },
    committer: { name: committerName, email: committerEmail, date: committerDate },
  }) };
  if (made.sha !== commit) log(`GitHub's commit is ${made.sha}, the local one ${commit}: the same tree and parent (GitHub signed it, or wrote its own dates).`);
  // Retried on a 5xx or no answer, like the objects above: a try that made the tag and then failed makes the next one a 422, read here.
  try {
    await post(`repos/${repository}/git/refs`, { ref: `refs/tags/${tag}`, sha: made.sha }, options);
  } catch (error) {
    if (error.status !== 422) throw error;
    const ref = await fetchImpl(`https://api.github.com/repos/${repository}/git/ref/tags/${tag}`, { headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    const at = ref.ok ? (await ref.json())?.object?.sha : undefined;
    if (at !== made.sha) throw new Error(`${tag} exists on GitHub at ${at ?? 'another object'}, not at ${made.sha}: a tag is never moved; cut the next version`);
    log(`${tag} exists already at ${made.sha} (an earlier try made it).`);
  }
  // Not retried: a dispatch that failed with a 5xx may still have started a release run. From here on the tag exists, and the next
  // cut of this commit finds nothing to release: the failure says to dispatch the release by hand.
  try {
    await post(`repos/${repository}/actions/workflows/release.yml/dispatches`, { ref: tag, inputs: { tag } }, { ...options, retry: false });
  } catch (error) {
    throw new Error(`${tag} is created at ${made.sha}, but dispatching Publish verified beta failed (${error.message}). If the Actions tab shows no release run of ${tag}, dispatch Publish verified beta with the ref and the tag input set to ${tag}. Do not cut again: the tag exists, so a cut refuses`);
  }
  return { commit: made.sha, tree, parent: parents[0] };
}

if (isMain(import.meta)) {
  const args = process.argv.slice(2);
  const flag = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
  const { GITHUB_REPOSITORY: repository, GH_TOKEN: token, GITHUB_STEP_SUMMARY: stepSummary } = process.env;
  try {
    if (args.includes('--wait-for-release')) {
      const waited = await waitForRelease({ repository, token });
      console.log(waited ? `The cut goes on after ${Math.round(waited / 1000)} s.` : 'Every release has started its uploads, or holds them at the npm-release approval.');
    } else if (args.includes('--wait-for-uploads')) {
      const waited = await waitForUploads({ repository, token, runId: process.env.GITHUB_RUN_ID });
      console.log(waited ? `The releases before this one have finished their uploads, after ${Math.round(waited / 1000)} s.` : 'No release before this one is uploading.');
    } else if (args.includes('--earlier-launcher-tag')) {
      // stdout is the tag, or nothing when no earlier attempt of this run logged it.
      const tag = await earlierLauncherTag({ repository, token, runId: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT, directory: flag('--package') });
      if (tag) console.log(tag);
    } else if (args.includes('--wait-for-older-launchers')) {
      // stdout is the tag to publish under, then, when it is not the one asked, the line saying why; the rest goes to stderr.
      console.log(await launcherTag({ tag: flag('--tag'), repository, token, runId: process.env.GITHUB_RUN_ID }));
    } else if (args.includes('--running-cut')) {
      // stdout is running=<the commit release-cut.yml is cutting now>, empty when none is; why not goes to stderr.
      const said = await runningCut({ repository, token });
      console.log(`running=${said.sha ?? ''}\nrunning-date=${said.date ?? ''}`);
      console.error(said.sha ? `release-cut.yml's run ${said.run} is cutting ${said.sha}: its release is the previous one of this commit's cuts.` : `${said.reason}: the cuts are on the tags.`);
    } else if (args.includes('--publish')) {
      const tag = flag('--tag');
      if (!tag) throw new Error('usage: node scripts/release-cut.mjs --publish --tag <tag>');
      const { commit, parent } = await publishCut({ tag, repository, token });
      console.log(`Created ${tag} at ${commit} (parent ${parent}) and dispatched Publish verified beta at it; its npm-release approval is next.`);
      if (stepSummary) await appendFile(stepSummary, `\nCreated ${tag} at ${commit} and dispatched Publish verified beta at it; its npm-release approval is next.\n`);
    } else {
      const sha = flag('--sha');
      if (!sha) throw new Error('usage: node scripts/release-cut.mjs --sha <sha> [--date YYYY-MM-DD] [--local [--alone | --after] [--running <sha> [--running-date <day>]] [--previous <tag>]]');
      const now = new Date();
      const when = `${now.toISOString().slice(0, 19)}Z`;
      const date = flag('--date') ?? when.slice(0, 10);
      // --local: no check of main or CI, for the merge queue's run of the commit, which is that check.
      // --alone: the cut after each commit before it since the last release has been released alone (cutAlone).
      // --after: the cut after those commits have been released together (cutAfter).
      // --running <sha>: the commit release-cut.yml is cutting now (--running-cut), whose release is tagged here first (cutRunning),
      // before --previous; empty: none. --running-date: the day that run started, which its release is dated (else --date).
      // --previous <tag>: on the release an earlier cut was on, the tags after it deleted here first (forgetReleasesAfter); empty: none.
      const running = flag('--running');
      if (running !== undefined && !args.includes('--local')) throw new Error('--running tags in this checkout: it goes with --local only');
      if (running) {
        const ran = await cutRunning({ sha, running, date: flag('--running-date') || date, when });
        console.error(ran.ignored ? `Not cut first: ${ran.ignored}.` : ran.skip ? `Not cut first: ${ran.reason}.` : `Cut first, as release-cut.yml is cutting it: ${ran.tag} on ${ran.parent}, tagged here only.`);
      }
      const previous = flag('--previous');
      if (previous !== undefined && !args.includes('--local')) throw new Error('--previous deletes tags in this checkout: it goes with --local only');
      if (previous) {
        const forgotten = await forgetReleasesAfter({ sha, previous });
        console.error(`Cut on ${previous}, as before${forgotten.length ? `: deleted here the tags made since, ${forgotten.join(', ')}` : ''}.`);
      }
      if (args.includes('--alone') && args.includes('--after')) throw new Error('--alone and --after are two different cuts: give one');
      const local = () => args.includes('--alone') ? cutAlone({ sha, date, when }) : args.includes('--after') ? cutAfter({ sha, date, when }) : cutHere({ sha, date, when });
      const cut = args.includes('--local') ? await local() : await prepareCut({ sha, date, when, repository, token });
      if (cut.skip) {
        console.log('skip=true');
        console.error(cut.reason);
        if (stepSummary) await appendFile(stepSummary, `${cut.reason}.\n`);
        process.exit(0);
      }
      console.log(cutOutputs(cut));
      console.error(`${cut.tag}: ${cut.commit} (tree ${cut.tree}) on ${cut.parent}, ${cut.files.size} files; the previous release is ${cut.previous ?? 'none'}${cut.before ? `, cut here first: ${cut.before.join(', ')}` : ''}. Tagged here only.`);
      if (stepSummary) await appendFile(stepSummary, await summary({ tag: cut.tag, parent: cut.parent, version: cut.version }));
    }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
