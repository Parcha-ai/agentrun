// The archives the merge queue built for a release cut, so the verify job need not build them again. ci.yml's release-archives
// job, in the merge queue's run of a main commit, cuts that commit as release-cut.yml will (scripts/release-cut.mjs --local), builds
// and verifies the cut's archives as the verify job does (.github/actions/release-archives), and keeps `.release/` as the artifact
// `release-archives-<tree>`, named for the cut's tree. A tag cut off main is that main commit plus the release's own files, so when
// its tree is the tree the queue's run cut, those are its archives, verified.
//   node scripts/release-prebuilt.mjs [--wait-minutes <n>]   (GITHUB_REPOSITORY, GH_TOKEN, GITHUB_OUTPUT; the checkout is the tag)
// It writes prebuilt=true with prebuilt-run and prebuilt-artifact, or prebuilt=false and why, waiting up to n minutes (12 by
// default) for the queue's job. It never fails a release: a lookup that cannot be read, or finds nothing, leaves the verify job
// to build, check and verify the tag. The verify job runs it before it builds anything (.github/actions/release-archives).
//   node scripts/release-prebuilt.mjs --trust   (GITHUB_OUTPUT; the checkout is the tag, the queue's .release/ in it)
// trusted=true when the queue's receipt passed, names every package the release publishes, each archive is the one it verified
// (sha256), and the tree the queue cut is the tag's: the release publishes those bytes and builds nothing. Anything else is
// trusted=false, and the job builds, checks and verifies the tag, as it did before the queue built any.
//   node scripts/release-prebuilt.mjs --check-archive <directory>   (the checkout holds .release/ with the release plan)
// In the publish step, before anything is uploaded: exit 1, naming both, when the archive the plan names for the package is not
// the one the receipt verified, by sha256 (the plan's, the receipt's and the file's).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getJson } from './release-ci-gate.mjs';
import { isMain } from './is-main.mjs';

/** The minutes `--wait-minutes <n>` names (a number from 0 to 60), or 12 without it. */
export function waitMinutes(argv) {
  const at = argv.indexOf('--wait-minutes');
  if (at < 0) return 12;
  const minutes = Number(argv[at + 1]);
  if (argv[at + 1] === undefined || argv[at + 1] === '' || !Number.isFinite(minutes) || minutes < 0 || minutes > 60) throw new Error(`--wait-minutes takes a number of minutes from 0 to 60, not ${argv[at + 1] ?? 'nothing'}`);
  return minutes;
}

/** The artifact name for the archives of a cut whose tree is `tree`. */
export const artifactName = tree => `release-archives-${tree}`;

/** ci.yml's job that builds them. */
export const JOB = 'release-archives';

const QUEUE_BRANCH = 'gh-readonly-queue/main/';
const CI = '.github/workflows/ci.yml';

/**
 * The artifact the merge queue made for the tag: `{ found: true, run, artifact }` or `{ found: false, reason }`. `parents` are the tag
 * commit's parents; `api(path)` reads the repository's REST API (`actions/...`). Only a ci.yml merge_group run on main's queue of
 * exactly the tag's one parent counts: that run ran that commit's code, the code the tag carries. The newest such run is read. The
 * queue merges on the jobs main requires, and release-archives is not one, so it may still be running: it is waited for until
 * `deadline` (ms since the epoch), read every `every` ms, and its artifact taken only when it passed.
 */
export async function findPrebuilt({ tree, parents, api, wait = sleep, now = Date.now, deadline = now() + 12 * 60_000, every = 15_000 }) {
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

/** The receipt in `root/.release` (verification.json), or why it can't be taken: `{ receipt }` or `{ reason }`. */
function passedReceipt(root) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(join(root, '.release', 'verification.json'), 'utf8')); } catch { return { reason: 'the queue\'s archives have no readable verification.json' }; }
  if (receipt?.status !== 'passed' || !Array.isArray(receipt.packages) || !receipt.packages.length) return { reason: 'the queue\'s verification did not pass' };
  return { receipt };
}

/**
 * Whether the verify job may take the merge queue's archives (`root/.release`, downloaded) without building the tag at all:
 * `{ trusted: true }` or `{ trusted: false, reason }`. They are taken only when the queue's receipt passed, names every package in
 * `packages` (the names the release publishes), each archive it lists is on disk with the sha256 it verified, and the tree the
 * queue cut (`.release/tree`) is `tree`, the tag's. The queue built and verified those bytes from that tree; the release then
 * publishes them, and the publish step checks each archive's sha256 against this receipt again before anything goes up
 * (checkArchive). Anything else is `trusted: false`: the job builds, checks and verifies the tag, as before.
 */
export function trustArchives({ root, tree, packages }) {
  const { receipt, reason } = passedReceipt(root);
  if (!receipt) return { trusted: false, reason };
  let cut;
  try { cut = readFileSync(join(root, '.release', 'tree'), 'utf8').trim(); } catch { return { trusted: false, reason: 'the queue\'s archives say no tree' }; }
  if (cut !== tree) return { trusted: false, reason: `the queue cut the tree ${cut}, not this tag's ${tree}` };
  const listed = new Set(receipt.packages.map(entry => entry?.name));
  for (const name of packages) if (!listed.has(name)) return { trusted: false, reason: `the queue verified no archive of ${name}` };
  for (const { name, filename, sha256: verified } of receipt.packages) {
    const archive = join(root, '.release', 'packages', String(filename));
    if (!existsSync(archive) || sha256(readFileSync(archive)) !== verified) return { trusted: false, reason: `the queue's archive of ${name} is not the one it verified` };
  }
  return { trusted: true };
}

/**
 * Throws unless the archive the publish step would upload for the package in `directory` is the one the release verified: its
 * sha256 is the release plan's (release-preflight.mjs) and the receipt's (`.release/verification.json`: the merge queue's when the
 * verify job took its archives, else the verify job's own). Returns the archive's file name. The publish step runs it in each
 * package's check, so a mismatch stops the release before anything is uploaded.
 */
export function checkArchive({ root, directory }) {
  const plan = JSON.parse(readFileSync(join(root, '.release', 'release-plan.json'), 'utf8'));
  const entry = (plan.packages ?? []).find(each => each?.directory === directory);
  if (!entry) throw new Error(`The release plan names no package ${directory}`);
  const receipt = JSON.parse(readFileSync(join(root, '.release', 'verification.json'), 'utf8'));
  const verified = (receipt.packages ?? []).find(each => each?.name === entry.name);
  const actual = sha256(readFileSync(join(root, '.release', 'packages', String(entry.filename))));
  if (receipt.status !== 'passed' || !verified || verified.filename !== entry.filename || verified.sha256 !== entry.sha256 || actual !== entry.sha256) {
    throw new Error(`The archive of ${entry.name}, ${entry.filename}, is not the one the release verified: sha256 ${actual}, verified ${verified?.sha256 ?? 'nothing'}, planned ${entry.sha256}`);
  }
  return entry.filename;
}

if (isMain(import.meta) && process.argv[2] === '--check-archive') {
  try { console.log(`${checkArchive({ root: process.cwd(), directory: process.argv[3] })} is the archive the release verified.`); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
} else if (isMain(import.meta) && process.argv.includes('--trust')) {
  let said;
  try {
    const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    const { releasePackages, releasePackageNames } = await import('./release-preflight.mjs');
    said = trustArchives({ root: process.cwd(), tree, packages: releasePackages.map(directory => releasePackageNames[directory]) });
  } catch (error) { said = { trusted: false, reason: `the queue's archives could not be checked (${error instanceof Error ? error.message : 'unknown error'})` }; }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `trusted=${said.trusted}\n`);
  console.log(said.trusted ? 'The merge queue verified every archive of this tree, and each is the one it verified: the release publishes those, with no build here.' : `${said.reason}: this job builds the tag.`);
} else if (isMain(import.meta)) {
  const { GITHUB_REPOSITORY: repository, GH_TOKEN: token, GITHUB_OUTPUT: output } = process.env;
  const git = args => execFileSync('git', args, { encoding: 'utf8' }).trim();
  let said;
  try {
    const tree = git(['rev-parse', 'HEAD^{tree}']);
    const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').slice(1);
    said = await findPrebuilt({ tree, parents, api: path => getJson(`https://api.github.com/repos/${repository}/${path}`, { token }), deadline: Date.now() + waitMinutes(process.argv) * 60_000 });
  } catch (error) {
    said = { found: false, reason: `the queue's archives could not be looked up (${error instanceof Error ? error.message : 'unknown error'})` };
  }
  const lines = said.found ? [`prebuilt=true`, `prebuilt-run=${said.run}`, `prebuilt-artifact=${said.artifact}`] : ['prebuilt=false'];
  if (output) appendFileSync(output, `${lines.join('\n')}\n`);
  console.log(said.found ? `The merge queue's run ${said.run} built and verified this tree's archives (${said.artifact}): the verify job takes those.` : `${said.reason}: the verify job builds the archives.`);
}
