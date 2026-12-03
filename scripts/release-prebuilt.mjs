// The archives the merge queue built for a release cut, so the verify job need not build them again. In the merge queue's run of a
// main commit, ci.yml's release-archives job (on a GitHub-hosted runner) cuts that commit as release-cut.yml will
// (scripts/release-cut.mjs --local), builds, checks and packs the cut's archives (.github/actions/release-archives, stage pack),
// and keeps `.release/` as the artifact `release-archives-<tree>`, named for the cut's tree, before anything from the registry runs.
// Its release-smoke job then takes that artifact, installs and smokes those archives in clean consumers (stage smoke) and keeps
// the receipts alone as `release-receipt-<tree>`. A tag cut off main is that main commit plus the release's own files, so when its
// tree is the tree the queue's run cut, those are its archives, verified.
//   node scripts/release-prebuilt.mjs [--wait-minutes <n>]   (GITHUB_REPOSITORY, GH_TOKEN, GITHUB_OUTPUT; the checkout is the tag)
// It writes prebuilt=true with prebuilt-run, prebuilt-artifact and prebuilt-receipt, or prebuilt=false and why, waiting up to n
// minutes (12 by default) for the queue's jobs. It never fails a release: a lookup that cannot be read, or finds nothing, leaves
// the verify job to build, check and verify the tag. The verify job runs it before it builds anything.
//   node scripts/release-prebuilt.mjs --trust <receipt directory>   (GITHUB_OUTPUT; the checkout is the tag, folded, with the
//   queue's archives in .release/ and its receipts in the directory)
// trusted=true when the smoke's receipt passed, both receipts name every package the release publishes, each archive is the one
// they list (sha256), packs this checkout's folded changelog, and the tree the queue cut is the tag's: the receipts join the
// archives in .release/, and the release publishes those bytes and builds nothing. Anything else is trusted=false, and the job
// builds, checks and verifies the tag, as it did before the queue built any.
//   node scripts/release-prebuilt.mjs --check-archive <directory>   (the checkout holds .release/ with the release plan)
// In the publish step, before anything is uploaded: exit 1, naming both, when the archive the plan names for the package is not
// the one the receipt verified, by sha256 (the plan's, the receipt's and the file's).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, readFileSync } from 'node:fs';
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

/** The artifact name for the receipts of the smoke of those archives. */
export const receiptName = tree => `release-receipt-${tree}`;

/** ci.yml's job that builds them, and the job that smokes them, which runs code from the registry, so it comes after. */
export const JOB = 'release-archives';
export const SMOKE_JOB = 'release-smoke';

/** The receipts the smoke job keeps, and the release takes from it: nothing else of its artifact is read. */
export const RECEIPT_FILES = ['verification.json', 'npm-audit.json', 'audit-advisories.md', 'source-consumer.json'];

const QUEUE_BRANCH = 'gh-readonly-queue/main/';
const CI = '.github/workflows/ci.yml';

/**
 * The artifacts the merge queue made for the tag: `{ found: true, run, artifact, receipt }` or `{ found: false, reason }`. `parents`
 * are the tag commit's parents; `api(path)` reads the repository's REST API (`actions/...`). Only a ci.yml merge_group run on main's
 * queue of exactly the tag's one parent counts: that run ran that commit's code, the code the tag carries. The newest such run is
 * read. The queue merges on the jobs main requires, and neither release-archives nor release-smoke is one, so they may still be
 * running: they are waited for until `deadline` (ms since the epoch), read every `every` ms, and the artifacts taken only when both
 * passed. The archives are taken only as release-archives kept them: an artifact of that name made after that job ended (a later
 * job of the run uploading over it, the smoke included) is refused.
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
  let built;
  for (;;) {
    const jobs = await api(`actions/runs/${run}/jobs?per_page=100`);
    const listedJobs = Array.isArray(jobs?.jobs) ? jobs.jobs : [];
    const [archives, smoke] = [JOB, SMOKE_JOB].map(job => listedJobs.find(each => each?.name === job));
    let waiting;
    for (const [job, name] of [[archives, JOB], [smoke, SMOKE_JOB]]) {
      if (!job) return { found: false, reason: `the merge queue run ${run} of ${parent} has no ${name} job` };
      if (job.status !== 'completed') { waiting ??= `${name} in the merge queue run ${run} of ${parent} was still ${job.status} at the deadline`; continue; }
      if (job.conclusion !== 'success') return { found: false, reason: `${name} in the merge queue run ${run} of ${parent} concluded ${job.conclusion}` };
    }
    if (!waiting) { built = archives.completed_at; break; }
    if (now() + every > deadline) return { found: false, reason: waiting };
    await wait(every);
  }
  const named = async artifactName => {
    const kept = await api(`actions/runs/${run}/artifacts?name=${artifactName}&per_page=10`);
    return (Array.isArray(kept?.artifacts) ? kept.artifacts : []).find(each => each?.name === artifactName && each.expired === false);
  };
  const artifact = await named(name);
  // A run whose cut had another tree (a release tagged between the queue's cut and this one, or a cut on another day) kept another name.
  if (!artifact) return { found: false, reason: `the merge queue run ${run} of ${parent} kept no ${name}: its cut was another tree` };
  const [made, ended] = [Date.parse(artifact.created_at), Date.parse(built)];
  if (!(made <= ended)) return { found: false, reason: `${name} in the merge queue run ${run} of ${parent} was made at ${artifact.created_at}, not by ${JOB} (it ended at ${built})` };
  const receipt = receiptName(tree);
  if (!await named(receipt)) return { found: false, reason: `the merge queue run ${run} of ${parent} kept no ${receipt}` };
  return { found: true, run, artifact: name, receipt };
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** The JSON in `file`, or undefined when it can't be read. */
function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; }
}

/**
 * Whether the verify job may take the merge queue's archives without building the tag at all: `{ trusted: true }` or
 * `{ trusted: false, reason }`. `root/.release` holds what release-archives kept (the archives, `packed.json` listing each by sha256,
 * the tree it cut); `receipts` the directory release-smoke's receipts were downloaded to. They are taken only when the smoke's
 * verification passed, `packed.json` and the verification list the same archives by name, file and sha256, every package in
 * `packages` (`{ name, directory }`, what the release publishes) among them, each archive on disk has that sha256 and packs this
 * checkout's (folded) changelog, and the tree the queue cut is `tree`, the tag's. The release then publishes those bytes, and the
 * publish step checks each archive's sha256 against the receipt again before anything goes up (checkArchive). Anything else is
 * `trusted: false`: the job builds, checks and verifies the tag, as before.
 */
export function trustArchives({ root, tree, packages, receipts }) {
  const release = join(root, '.release');
  const receipt = readJson(join(receipts, 'verification.json'));
  if (receipt === undefined) return { trusted: false, reason: 'the queue\'s smoke left no readable verification.json' };
  if (receipt?.status !== 'passed' || !Array.isArray(receipt.packages) || !receipt.packages.length) return { trusted: false, reason: 'the queue\'s smoke of its archives did not pass' };
  const kept = readJson(join(release, 'packed.json'));
  if (kept?.status !== 'packed' || !Array.isArray(kept.packages) || !kept.packages.length) return { trusted: false, reason: 'the queue\'s archives have no packed.json of a pack that finished' };
  let cut;
  try { cut = readFileSync(join(release, 'tree'), 'utf8').trim(); } catch { return { trusted: false, reason: 'the queue\'s archives say no tree' }; }
  if (cut !== tree) return { trusted: false, reason: `the queue cut the tree ${cut}, not this tag's ${tree}` };
  const entry = ({ name, filename, sha256 }) => JSON.stringify([name, filename, sha256]);
  if (JSON.stringify(kept.packages.map(entry).sort()) !== JSON.stringify(receipt.packages.map(entry).sort())) return { trusted: false, reason: 'the queue smoked other archives than the ones it packed' };
  const listed = new Map(kept.packages.map(each => [each.name, each]));
  for (const { name } of packages) if (!listed.has(name)) return { trusted: false, reason: `the queue verified no archive of ${name}` };
  for (const { name, filename, sha256: verified } of kept.packages) {
    const archive = join(release, 'packages', String(filename));
    if (!existsSync(archive) || sha256(readFileSync(archive)) !== verified) return { trusted: false, reason: `the queue's archive of ${name} is not the one it verified` };
  }
  // The fold runs on this runner: a fragment that reached the tag after the queue's cut is in this checkout's changelog and not in
  // the archive, and then this job builds the tag.
  for (const { name, directory } of packages) {
    const archive = join(release, 'packages', String(listed.get(name).filename));
    const tar = (...args) => execFileSync('tar', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (!tar('-tzf', archive).split('\n').includes('package/CHANGELOG.md')) continue;
    let folded = null;
    try { folded = readFileSync(join(root, 'packages', directory, 'CHANGELOG.md'), 'utf8'); } catch {}
    if (folded?.trim() !== tar('-xOzf', archive, 'package/CHANGELOG.md').trim()) return { trusted: false, reason: `the queue's archive of ${name} packs another CHANGELOG.md than this checkout's folded one` };
  }
  return { trusted: true };
}

/** Puts the smoke's receipts (RECEIPT_FILES, those it kept) from `receipts` into `root/.release`, beside the archives they verified. */
export function adoptReceipts({ root, receipts }) {
  for (const file of RECEIPT_FILES) if (existsSync(join(receipts, file))) copyFileSync(join(receipts, file), join(root, '.release', file));
}

/**
 * Throws unless the archive the publish step would upload for the package in `directory` is the one the release verified: its
 * sha256 is the release plan's (release-preflight.mjs) and the receipt's (`.release/verification.json`: the merge queue's when the
 * verify job took its archives, else the verify job's own). Returns the archive's file name. The publish step runs it in each
 * package's check, so a mismatch stops the release before anything is uploaded. It catches a change in transit only (the
 * release-verified artifact between the verify job and the publish job): the plan, the receipt and the archive travel together, so
 * whoever could write all three where they were made is not caught here. That is guarded where they are made: the queue keeps its
 * archives before anything from the registry runs (findPrebuilt, trustArchives).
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
} else if (isMain(import.meta) && process.argv[2] === '--trust') {
  let said;
  try {
    if (!process.argv[3]) throw new Error('--trust takes the directory of the smoke\'s receipts');
    const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    const { releasePackages, releasePackageNames } = await import('./release-preflight.mjs');
    const [root, receipts] = [process.cwd(), process.argv[3]];
    said = trustArchives({ root, tree, receipts, packages: releasePackages.map(directory => ({ name: releasePackageNames[directory], directory })) });
    if (said.trusted) adoptReceipts({ root, receipts });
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
  const lines = said.found ? [`prebuilt=true`, `prebuilt-run=${said.run}`, `prebuilt-artifact=${said.artifact}`, `prebuilt-receipt=${said.receipt}`] : ['prebuilt=false'];
  if (output) appendFileSync(output, `${lines.join('\n')}\n`);
  console.log(said.found ? `The merge queue's run ${said.run} built and smoked this tree's archives (${said.artifact}, ${said.receipt}): the verify job takes those.` : `${said.reason}: the verify job builds the archives.`);
}
