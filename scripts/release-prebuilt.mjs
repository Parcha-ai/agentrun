// The archives the merge queue built for a release cut, so the verify job need not build them again. ci.yml's release-archives
// job, in the merge queue's run of a main commit, cuts that commit as release-cut.yml will (scripts/release-cut.mjs --local), builds
// and verifies the cut's archives as the verify job does (.github/actions/release-archives), and keeps `.release/` as the artifact
// `release-archives-<tree>`, named for the cut's tree. A tag cut off main is that main commit plus the release's own files, so when
// its tree is the tree the queue's run cut, those are its archives, verified.
//   node scripts/release-prebuilt.mjs   (GITHUB_REPOSITORY, GH_TOKEN, GITHUB_OUTPUT, RELEASE_TAG; the checkout is the tag)
// It writes prebuilt=true with prebuilt-run and prebuilt-artifact, or prebuilt=false and why. It never fails a release: a
// lookup that cannot be read, or finds nothing, leaves the verify job to build the archives itself.
//   node scripts/release-prebuilt.mjs --match   (GITHUB_OUTPUT; the checkout is the tag, built and folded, the queue's .release/ in it)
// The verify job still builds the tag, on its own runner; it takes the queue's archives only when this build packs every one of
// them byte for byte (matched=true). Then the queue's verification is of these bytes. Anything else is matched=false: the job
// verifies its own build, as it did before the queue built any.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getJson } from './release-ci-gate.mjs';
import { isMain } from './is-main.mjs';
import { npmSpawnSync } from './npm-command.mjs';

/** [major, minor, patch, beta] of a release tag (a release sorts after its betas), or undefined. */
const versionOf = tag => {
  const match = /^v(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/.exec(String(tag ?? ''));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? Infinity : Number(match[4])] : undefined;
};
const compareVersions = (a, b) => a.reduce((order, part, index) => order || Math.sign(part - b[index]), 0);

/**
 * The release before `tag`: the newest version tag below it, as `{ tag, at }`, `at` its commit's committer time (when it was cut;
 * release tags are lightweight, pushed after their commit), or undefined when there is none or it can't be told.
 */
export async function previousRelease({ tag, api }) {
  const here = versionOf(tag);
  if (!here) return undefined;
  const refs = await api('git/matching-refs/tags/v');
  const below = (Array.isArray(refs) ? refs : [])
    .map(ref => ({ tag: String(ref?.ref ?? '').replace(/^refs\/tags\//, ''), sha: ref?.object?.sha, type: ref?.object?.type }))
    .filter(each => each.type === 'commit' && typeof each.sha === 'string' && versionOf(each.tag) && compareVersions(versionOf(each.tag), here) < 0)
    .sort((a, b) => compareVersions(versionOf(b.tag), versionOf(a.tag)));
  if (!below.length) return undefined;
  const at = (await api(`commits/${below[0].sha}`))?.commit?.committer?.date;
  return typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? { tag: below[0].tag, at } : undefined;
}

/** The artifact name for the archives of a cut whose tree is `tree`. */
export const artifactName = tree => `release-archives-${tree}`;

/** ci.yml's job that builds them. */
export const JOB = 'release-archives';

/** The release-archives step that cuts the commit. It reads the tags the job's checkout fetched, so a release cut after it started is one the queue's cut could not know. */
export const CUT_STEP = 'Cut this commit as release-cut.yml will, tagged in this checkout only';

const QUEUE_BRANCH = 'gh-readonly-queue/main/';
const CI = '.github/workflows/ci.yml';

/**
 * The artifact the merge queue made for the tag: `{ found: true, run, artifact }` or `{ found: false, reason }`. `parents` are the tag
 * commit's parents; `api(path)` reads the repository's REST API (`actions/...`). Only a ci.yml merge_group run on main's queue of
 * exactly the tag's one parent counts: that run ran that commit's code, the code the tag carries. The newest such run is read. The
 * queue merges on the jobs main requires, and release-archives is not one, so it may still be running: it is waited for until
 * `deadline` (ms since the epoch), read every `every` ms, and its artifact taken only when it passed. `previous` is the release
 * before this tag ({ tag, at }, its cut commit's time; previousRelease): when it was cut after the queue's cut step started, the
 * queue cut without it, so with another version and another tree, and its archives are not waited for.
 */
export async function findPrebuilt({ tree, parents, api, previous, wait = sleep, now = Date.now, deadline = now() + 12 * 60_000, every = 15_000 }) {
  if (parents.length !== 1) return { found: false, reason: `the tag has ${parents.length} parents: only a cut off main (one parent) has queue-built archives` };
  const [parent] = parents;
  const name = artifactName(tree);
  const listed = await api(`actions/workflows/ci.yml/runs?event=merge_group&head_sha=${parent}&per_page=20`);
  const runs = (Array.isArray(listed?.workflow_runs) ? listed.workflow_runs : [])
    .filter(run => run?.head_sha === parent && run.event === 'merge_group' && run.path === CI
      && typeof run.head_branch === 'string' && run.head_branch.startsWith(QUEUE_BRANCH))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  if (!runs.length) return { found: false, reason: `no merge queue run of ${parent}` };
  const run = runs[0].id;
  for (;;) {
    const jobs = await api(`actions/runs/${run}/jobs?per_page=100`);
    const job = (Array.isArray(jobs?.jobs) ? jobs.jobs : []).find(each => each?.name === JOB);
    if (!job) return { found: false, reason: `the merge queue run ${run} of ${parent} has no ${JOB} job` };
    const cut = (Array.isArray(job.steps) ? job.steps : []).find(step => step?.name === CUT_STEP);
    if (previous && typeof cut?.started_at === 'string' && Date.parse(previous.at) > Date.parse(cut.started_at)) {
      return { found: false, reason: `the merge queue run ${run} of ${parent} cut at ${cut.started_at}, before ${previous.tag} was cut at ${previous.at}: its cut is another tree` };
    }
    if (job.status === 'completed') {
      if (job.conclusion !== 'success') return { found: false, reason: `${JOB} in the merge queue run ${run} of ${parent} concluded ${job.conclusion}` };
      break;
    }
    if (now() + every > deadline) return { found: false, reason: `${JOB} in the merge queue run ${run} of ${parent} was still ${job.status} at the deadline` };
    await wait(every);
  }
  const kept = await api(`actions/runs/${run}/artifacts?name=${name}&per_page=10`);
  const artifact = (Array.isArray(kept?.artifacts) ? kept.artifacts : []).find(each => each?.name === name && each.expired === false);
  // A run whose cut had another tree (a release tagged between the queue's cut and this one, or a cut on another day) kept another name.
  if (!artifact) return { found: false, reason: `the merge queue run ${run} of ${parent} kept no ${name}: its cut was another tree` };
  return { found: true, run, artifact: name };
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** The archive `npm pack` makes of the package at `directory`, as the verification packs it (scripts/verify-packages.mjs). */
function npmPack(directory) {
  const temporary = mkdtempSync(join(tmpdir(), 'agentrun-prebuilt-'));
  try {
    const packing = npmSpawnSync(['pack', '--ignore-scripts', '--json', '--pack-destination', temporary], { cwd: directory, encoding: 'utf8' });
    if (packing.error) throw packing.error;
    if (packing.status !== 0) throw new Error(`npm pack in ${directory} exited with ${packing.status}: ${packing.stderr.trim()}`);
    const [packed] = JSON.parse(packing.stdout);
    return readFileSync(join(temporary, packed.filename));
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

/**
 * Whether the build in `root` packs exactly the archives the merge queue verified (`root/.release`): `{ matched: true }` or
 * `{ matched: false, reason }`. Every package the receipt lists is packed here with `pack(directory)` and its sha256 compared with
 * the receipt's, and the queue's archive file with it. A receipt that did not pass, or names a package this checkout lacks, is no match.
 */
export async function matchArchives({ root, pack = npmPack }) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(join(root, '.release', 'verification.json'), 'utf8')); } catch { return { matched: false, reason: 'the queue\'s archives have no readable verification.json' }; }
  if (receipt?.status !== 'passed' || !Array.isArray(receipt.packages) || !receipt.packages.length) return { matched: false, reason: 'the queue\'s verification did not pass' };
  const directories = new Map();
  for (const directory of readdirSync(join(root, 'packages'))) {
    const manifest = join(root, 'packages', directory, 'package.json');
    if (existsSync(manifest)) directories.set(JSON.parse(readFileSync(manifest, 'utf8')).name, directory);
  }
  for (const { name, filename, sha256: verified } of receipt.packages) {
    const directory = directories.get(name);
    if (!directory) return { matched: false, reason: `${name} is not a package of this checkout` };
    const archive = join(root, '.release', 'packages', String(filename));
    if (!existsSync(archive) || sha256(readFileSync(archive)) !== verified) return { matched: false, reason: `the queue's archive of ${name} is not the one it verified` };
    if (sha256(await pack(join(root, 'packages', directory))) !== verified) return { matched: false, reason: `${name} packed here differs from the queue's verified archive` };
  }
  return { matched: true };
}

if (isMain(import.meta) && process.argv.includes('--match')) {
  let said;
  try { said = await matchArchives({ root: process.cwd() }); } catch (error) { said = { matched: false, reason: `the archives could not be compared (${error instanceof Error ? error.message : 'unknown error'})` }; }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `matched=${said.matched}\n`);
  console.log(said.matched ? 'This build packs every archive the merge queue verified, byte for byte: those are published.' : `${said.reason}: this job verifies its own build.`);
} else if (isMain(import.meta)) {
  const { GITHUB_REPOSITORY: repository, GH_TOKEN: token, GITHUB_OUTPUT: output } = process.env;
  const git = args => execFileSync('git', args, { encoding: 'utf8' }).trim();
  let said;
  try {
    const tree = git(['rev-parse', 'HEAD^{tree}']);
    const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').slice(1);
    const api = path => getJson(`https://api.github.com/repos/${repository}/${path}`, { token });
    // Only a shortcut: a previous release that can't be read leaves the wait as it was.
    const previous = await previousRelease({ tag: process.env.RELEASE_TAG, api }).catch(() => undefined);
    said = await findPrebuilt({ tree, parents, api, previous });
  } catch (error) {
    said = { found: false, reason: `the queue's archives could not be looked up (${error instanceof Error ? error.message : 'unknown error'})` };
  }
  const lines = said.found ? [`prebuilt=true`, `prebuilt-run=${said.run}`, `prebuilt-artifact=${said.artifact}`] : ['prebuilt=false'];
  if (output) appendFileSync(output, `${lines.join('\n')}\n`);
  console.log(said.found ? `The merge queue's run ${said.run} built and verified this tree's archives (${said.artifact}): the verify job takes those.` : `${said.reason}: the verify job builds the archives.`);
}
