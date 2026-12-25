// The tests a pull request's CI runs: the ones nearest its changes (selectNear in scripts/test-affected.mjs), in the pool
// scripts/ci-shards.json marks `"affected": true` and in the Postgres job. ci-shard reads this when CI_AFFECTED_BASE names a
// commit: on a pull request ci.yml sets HEAD^1, the merge commit's first parent, so the changes are what the pull request
// adds to the base it was merged with. The merge queue sets none and runs every test on the commit that becomes main, so a
// test this leaves out fails there, before main moves.
// - Every test runs only when the diff cannot be read. A shared root (scripts/, .github/, the lockfile) picks what names or
//   imports it, like any path.
// - The Postgres job runs the picked files that open the store, or every one when the change is to the Postgres store, its
//   migrations or how that job runs (PG_ALL). A change that picks none starts no Postgres.
// - A suite CI runs whole (pi-browser's) runs for a pick of its own, not for its smoke file: whole, it is no fast check.
// Every shard job of a run computes the same selection from the same checkout, and plans it the same way.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readConfig } from './ci-plan.mjs';
import { GUARDS, SMOKE, TREE_WIDE, readPackages, readTestSets, selectNear } from './test-affected.mjs';

/** A change to one of these runs every Postgres test on the pull request. */
export const PG_ALL = [/^packages\/serve\/src\/store\/postgres\//, /^packages\/serve\/test\/pg\//, /^packages\/serve\/scripts\/test-(?:pg|run)/, /^packages\/serve\/test\/store-target\.mjs$/];

/** What a test that draws a PDF's pages, makes a PDF or reads a video names: the tools ci.yml installs for the any pool
 *  (poppler, Ghostscript, ffmpeg), the workflow tool that runs one, or a file only one of them reads. */
const DOCUMENT_TOOLS = /pdftoppm|pdfinfo|pdftotext|poppler|ghostscript|\bgs\b|ffmpeg|ffprobe|pdf_?pages|\.(?:pdf|dwf)\b/i;

/** Whether the test `file` (from the root) names one of those tools, itself or in a helper it imports, at any depth. A test
 *  that needs one and names none fails on the pull request without it, or in the queue, whose every shard has them. */
export function namesDocumentTools(root, file, seen = new Set()) {
  if (seen.has(file) || !existsSync(join(root, file))) return false;
  seen.add(file);
  const text = readFileSync(join(root, file), 'utf8');
  if (DOCUMENT_TOOLS.test(text)) return true;
  return [...text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+\.mjs)["']/g)].some(([, path]) => namesDocumentTools(root, join(dirname(file), path), seen));
}

/** The paths that differ between the commit `base` names and HEAD, sorted; throws when either cannot be read. */
export function changedPaths(root, base) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try { git('rev-parse', '--verify', '--quiet', `${base}^{commit}`); } catch { throw new Error(`${base} names no commit in this checkout`); }
  return [...new Set(git('diff', '--name-only', '--no-renames', '-z', base, 'HEAD').split('\0').filter(Boolean))].sort();
}

/**
 * What `changed` runs: `{ files, near, suites, paths, slow, warnings }`: `files` the picked test files from the root, `near`
 * those of them a changed path picked (the rest run for every change), `suites` the suites with one (a whole suite runs when it has one), `paths` each changed path with what it picked, `slow` the test files
 * left to the merge queue for their length.
 */
export function affectedTests(root, changed, { sets = readTestSets(root), packages = readPackages(root), smoke = SMOKE, treeWide = TREE_WIDE, guards = GUARDS, seconds = readConfig(root).timings.files } = {}) {
  const result = selectNear(root, changed, { sets, packages, smoke, treeWide, guards, seconds });
  const files = new Set(), near = new Set(), suites = new Set();
  for (const suite of result.suites) {
    const set = sets.find((candidate) => candidate.name === suite.name);
    for (const file of suite.files) {
      const path = set.dir === '.' ? file : `${set.dir}/${file}`, mine = suite.why[file].some((reason) => reason.changed !== null);
      if (set.whole && !mine) continue;
      files.add(path);
      if (mine) near.add(path);
      suites.add(set.name);
    }
  }
  return { files, near, suites, paths: result.paths, slow: result.slow, warnings: result.warnings };
}

/** The selection for the changes since `base`: affectedTests' result with `base` and `changed`, or `{ full }` when git cannot say. */
export function affectedSince(root, base, options) {
  let changed;
  try { changed = changedPaths(root, base); } catch (error) {
    const why = (error.stderr?.toString().trim() || error.message).split('\n')[0];
    return { base, full: `the paths changed since ${base} cannot be read: ${why}` };
  }
  return { base, changed, ...affectedTests(root, changed, options) };
}

/** Of `pgFiles` (every test file that opens the store, from the root), those `affected` runs on Postgres. */
export function affectedPg(affected, pgFiles) {
  if (affected.full || affected.changed.some((path) => PG_ALL.some((pattern) => pattern.test(path)))) return pgFiles;
  return pgFiles.filter((file) => affected.files.has(file));
}
