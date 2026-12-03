// The archives the merge queue built for a release cut, so the verify job need not build them again. In the merge queue's run of a
// main commit, release-archives.yml's release-archives job (on a GitHub-hosted runner) cuts that commit as release-cut.yml will
// (scripts/release-cut.mjs --local), builds, checks and packs the cut's archives (.github/actions/release-archives, stage pack:
// the lockfile's packages, installed with no script, and nothing resolved fresh from the registry), and keeps `.release/` as the
// artifact `release-archives-<tree>`, named for the cut's tree. Its release-sign job, the only one that holds id-token: write and
// one that runs nothing of the repository's or the registry's, downloads that artifact by id and signs each archive, packed.json
// and the tree with an attestation of that workflow. Its release-smoke job takes the same artifact, installs and smokes those archives in clean consumers (stage smoke) and keeps the
// receipts alone as `release-receipt-<tree>`. The workflow is its own, not a job of ci.yml: no job of ci.yml's run, whose tests run
// code from the registry, holds a token that writes its artifacts. A tag cut off main is that main commit plus the release's own
// files, so when its tree is the tree the queue's run cut, those are its archives, verified.
//   node scripts/release-prebuilt.mjs [--wait-minutes <n>]   (GITHUB_REPOSITORY, GH_TOKEN, GITHUB_OUTPUT; the checkout is the tag)
// It writes prebuilt=true with prebuilt-run, prebuilt-ref (the queue run's ref), prebuilt-artifact-id and prebuilt-receipt-id (the
// artifacts it checked, which the verify job downloads by id), or prebuilt=false and why, waiting up to n minutes (12 by default)
// for the queue's jobs. It never fails a release: a lookup that cannot be read, or finds nothing, leaves the verify job to build,
// check and verify the tag. The verify job runs it before it builds anything.
//   node scripts/release-prebuilt.mjs --trust <receipt directory>   (GITHUB_REPOSITORY, GH_TOKEN, PREBUILT_RUN, PREBUILT_REF,
//   GITHUB_OUTPUT; the checkout is the tag, folded, with the queue's archives in .release/ and its receipts in the directory)
// trusted=true when the smoke kept all four receipts, each as the release reads it, and passed, both receipts name every package
// the release publishes at the tag's version, each archive is the one they list (sha256), release-sign signed packed.json, the
// tree and each archive (gh attestation verify against the queue run's own attestation: exactly release-archives.yml at the queue
// run's ref, of the tag's parent), each packs this checkout's folded changelog, and the tree the queue cut is the tag's:
// the receipts join the archives in .release/, and the release publishes those bytes and builds nothing. Anything else is
// trusted=false, and the job builds, checks and verifies the tag, as it did before the queue built any.
//   node scripts/release-prebuilt.mjs --check-archive <directory>   (the checkout holds .release/ with the release plan)
// In the publish step, before anything is uploaded: exit 1, naming both, when the archive the plan names for the package is not
// the one the receipt verified, by sha256 (the plan's, the receipt's and the file's).
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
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

/** The merge queue's workflow that makes them; its job that builds them, the job that signs them, and the job that smokes them,
 *  which runs code from the registry, so it comes after. */
export const WORKFLOW = '.github/workflows/release-archives.yml';
export const JOB = 'release-archives';
export const SIGN_JOB = 'release-sign';
export const SMOKE_JOB = 'release-smoke';

/** The receipts the smoke job keeps, and the release takes from it: nothing else of its artifact is read. */
export const RECEIPT_FILES = ['verification.json', 'npm-audit.json', 'audit-advisories.md', 'source-consumer.json'];

const QUEUE_BRANCH = 'gh-readonly-queue/main/';

/**
 * The artifacts the merge queue made for the tag: `{ found: true, run, ref, artifact: { name, id }, receipt: { name, id } }` or
 * `{ found: false, reason }`. `parents` are the tag commit's parents; `api(path)` reads the repository's REST API (`actions/...`).
 * Only a release-archives.yml merge_group run on main's queue of exactly the tag's one parent counts: that run ran that commit's
 * code, the code the tag carries. The newest such run is read. The queue merges on the jobs main requires, and neither
 * release-archives, release-sign nor release-smoke is one, so they may still be running: they are waited for until `deadline` (ms
 * since the epoch), read every `every` ms, and the artifacts taken only when all three passed. Each artifact is taken only as its job kept it,
 * by id: one of that name made after the job ended (a later job uploading over it), or two of one name, is refused.
 */
export async function findPrebuilt({ tree, parents, api, wait = sleep, now = Date.now, deadline = now() + 12 * 60_000, every = 15_000 }) {
  if (parents.length !== 1) return { found: false, reason: `the tag has ${parents.length} parents: only a cut off main (one parent) has queue-built archives` };
  const [parent] = parents;
  const listed = await api(`actions/workflows/release-archives.yml/runs?event=merge_group&head_sha=${parent}&per_page=20`);
  const runs = (Array.isArray(listed?.workflow_runs) ? listed.workflow_runs : [])
    .filter(run => run?.head_sha === parent && run.event === 'merge_group' && run.path === WORKFLOW
      && typeof run.head_branch === 'string' && run.head_branch.startsWith(QUEUE_BRANCH))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  if (!runs.length) return { found: false, reason: `no merge queue run of ${parent}` };
  const { id: run, head_branch: branch } = runs[0];
  let ended;
  for (;;) {
    const listedJobs = [];
    for (let page = 1; ; page += 1) {
      const read = await api(`actions/runs/${run}/jobs?per_page=100&page=${page}`);
      const some = Array.isArray(read?.jobs) ? read.jobs : [];
      listedJobs.push(...some);
      if (!some.length || listedJobs.length >= Number(read?.total_count ?? 0)) break;
    }
    const [archives, sign, smoke] = [JOB, SIGN_JOB, SMOKE_JOB].map(job => listedJobs.find(each => each?.name === job));
    let waiting;
    for (const [job, name] of [[archives, JOB], [sign, SIGN_JOB], [smoke, SMOKE_JOB]]) {
      if (!job) return { found: false, reason: `the merge queue run ${run} of ${parent} has no ${name} job` };
      if (job.status !== 'completed') { waiting ??= `${name} in the merge queue run ${run} of ${parent} was still ${job.status} at the deadline`; continue; }
      if (job.conclusion !== 'success') return { found: false, reason: `${name} in the merge queue run ${run} of ${parent} concluded ${job.conclusion}` };
    }
    if (!waiting) { ended = { [JOB]: archives.completed_at, [SMOKE_JOB]: smoke.completed_at }; break; }
    if (now() + every > deadline) return { found: false, reason: waiting };
    await wait(every);
  }
  // The artifact `name` as `job` kept it: `{ artifact }`, or `{ reason }`.
  const keptBy = async (name, job, missing) => {
    const read = await api(`actions/runs/${run}/artifacts?name=${name}&per_page=10`);
    const named = (Array.isArray(read?.artifacts) ? read.artifacts : []).filter(each => each?.name === name && each.expired === false);
    if (!named.length) return { reason: missing };
    if (named.length > 1) return { reason: `the merge queue run ${run} of ${parent} kept ${named.length} artifacts named ${name}` };
    const [artifact] = named;
    if (!(Date.parse(artifact.created_at) <= Date.parse(ended[job]))) return { reason: `${name} in the merge queue run ${run} of ${parent} was made at ${artifact.created_at}, not by ${job} (it ended at ${ended[job]})` };
    return { artifact: { name, id: artifact.id } };
  };
  // A run whose cut had another tree (a release tagged between the queue's cut and this one, or a cut on another day) kept another name.
  const archives = await keptBy(artifactName(tree), JOB, `the merge queue run ${run} of ${parent} kept no ${artifactName(tree)}: its cut was another tree`);
  if (!archives.artifact) return { found: false, reason: archives.reason };
  const receipt = await keptBy(receiptName(tree), SMOKE_JOB, `the merge queue run ${run} of ${parent} kept no ${receiptName(tree)}`);
  if (!receipt.artifact) return { found: false, reason: receipt.reason };
  return { found: true, run, ref: `refs/heads/${branch}`, artifact: archives.artifact, receipt: receipt.artifact };
}

/**
 * The Sigstore bundle of the attestation the merge queue run `run` (findPrebuilt's) made of the file whose sha256 is `digest`, or
 * undefined when it made none. `api(path)` reads the repository's REST API once (`attestations/...`); a read that fails is tried
 * once more, `wait()` after, and a second failure throws. A file that did not change between queue runs (most archives) is the same
 * bytes in each, so its digest has an attestation per run: gh attestation verify fetching them all would check a policy against
 * runs that are not this one. The run is read from the provenance, which gh does not check: it only picks which bundle gh checks,
 * and gh checks it at the identity findPrebuilt and the tag give (attestationArgs), so another run's bundle is refused.
 */
export async function queueBundle({ repository, run, digest, api, wait = () => sleep(5_000) }) {
  if (!/^\d+$/.test(String(run ?? '')) || !/^[\w.-]+\/[\w.-]+$/.test(String(repository ?? ''))) return undefined;
  const path = `attestations/sha256:${digest}?per_page=100`;
  let listed;
  try { listed = await api(path); } catch { await wait(); listed = await api(path); }
  const own = `https://github.com/${repository}/actions/runs/${run}/attempts/`;
  for (const { bundle } of Array.isArray(listed?.attestations) ? listed.attestations : []) {
    let statement;
    try { statement = JSON.parse(Buffer.from(String(bundle?.dsseEnvelope?.payload ?? ''), 'base64').toString('utf8')); } catch { continue; }
    const invocation = statement?.predicate?.runDetails?.metadata?.invocationId;
    if (typeof invocation === 'string' && invocation.startsWith(own) && /^\d+$/.test(invocation.slice(own.length))) return bundle;
  }
  return undefined;
}

/** The arguments of `gh` that check `file` against `bundle` (the queue run's attestation, queueBundle's, on disk): one
 *  release-archives.yml signed in `repository`, in the merge queue run of `parent` on `ref`, on a GitHub-hosted runner. The
 *  certificate's identity is matched whole (--cert-identity: the workflow at that ref), not by --signer-workflow, which matches a
 *  prefix of it. */
export const attestationArgs = ({ file, repository, parent, ref, bundle }) => [
  'attestation', 'verify', file,
  '--bundle', bundle,
  '--repo', repository,
  '--cert-identity', `https://github.com/${repository}/${WORKFLOW}@${ref}`,
  '--signer-digest', parent,
  '--source-digest', parent,
  '--source-ref', ref,
  '--deny-self-hosted-runners',
];

/** A check of a file's attestation (attestationArgs) by `run(command, args)`, which rejects when gh exits non-zero: true when gh
 *  verifies it, else gh's last line of error (`gh: ...`, for the log), and false without asking when the repository, commit, ref or
 *  bundle is unknown. gh runs once: nothing it reads is fetched (the bundle is on disk) but Sigstore's trust root. */
export const attestedBy = ({ repository, parent, ref, bundle, run = promisify(execFile) }) => async file => {
  if (!repository || !parent || !ref || !bundle) return false;
  try { await run('gh', attestationArgs({ file, repository, parent, ref, bundle }), { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }); return true; }
  catch (error) { return `gh: ${String(error?.stderr ?? error?.message ?? '').trim().split('\n').at(-1).slice(0, 300) || `exit ${error?.code}`}`; }
};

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
 * `packages` (`{ name, directory, version }`, what the release publishes) among them at its version, each archive on disk has that
 * sha256, `attested(file)` (attestedBy) holds for packed.json, the tree and each archive, each archive packs this checkout's (folded)
 * changelog, and the tree the queue cut is `tree`, the tag's. The release then publishes those bytes, and the publish step checks
 * each archive's sha256 against the receipt again before anything goes up (checkArchive). Anything else is `trusted: false`: the
 * job builds, checks and verifies the tag, as before.
 */
export async function trustArchives({ root, tree, packages, receipts, attested }) {
  if (typeof attested !== 'function') throw new TypeError('trustArchives needs attested(file), the check of the queue\'s signature');
  const release = join(root, '.release');
  const receipt = readJson(join(receipts, 'verification.json'));
  if (receipt === undefined) return { trusted: false, reason: 'the queue\'s smoke left no readable verification.json' };
  // The release reads each of them after this (the audit for its notes, the preflight): one missing, or one it can't read as it
  // will, would fail it with nothing built.
  for (const file of RECEIPT_FILES) if (!existsSync(join(receipts, file))) return { trusted: false, reason: `the queue's smoke kept no ${file}` };
  if (receipt?.status !== 'passed' || !Array.isArray(receipt.packages) || !receipt.packages.length) return { trusted: false, reason: 'the queue\'s smoke of its archives did not pass' };
  // The preflight compares npm-audit.json's counts with the verification's (checkReleaseAudit).
  const audit = readJson(join(receipts, 'npm-audit.json'));
  const counts = audit?.metadata?.vulnerabilities;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts) || !isDeepStrictEqual(counts, receipt.audit?.vulnerabilities)) return { trusted: false, reason: 'the queue\'s smoke kept an npm-audit.json that is not its verification\'s audit' };
  if (!readFileSync(join(receipts, 'audit-advisories.md'), 'utf8').trim()) return { trusted: false, reason: 'the queue\'s smoke kept an empty audit-advisories.md' };
  if (readJson(join(receipts, 'source-consumer.json'))?.status !== 'passed') return { trusted: false, reason: 'the queue\'s smoke kept a source-consumer.json of no source check that passed' };
  const kept = readJson(join(release, 'packed.json'));
  if (kept?.status !== 'packed' || !Array.isArray(kept.packages) || !kept.packages.length) return { trusted: false, reason: 'the queue\'s archives have no packed.json of a pack that finished' };
  let cut;
  try { cut = readFileSync(join(release, 'tree'), 'utf8').trim(); } catch { return { trusted: false, reason: 'the queue\'s archives say no tree' }; }
  if (cut !== tree) return { trusted: false, reason: `the queue cut the tree ${cut}, not this tag's ${tree}` };
  const entry = ({ name, filename, sha256 }) => JSON.stringify([name, filename, sha256]);
  if (JSON.stringify(kept.packages.map(entry).sort()) !== JSON.stringify(receipt.packages.map(entry).sort())) return { trusted: false, reason: 'the queue smoked other archives than the ones it packed' };
  const listed = new Map(kept.packages.map(each => [each.name, each]));
  for (const { name } of packages) if (!listed.has(name)) return { trusted: false, reason: `the queue verified no archive of ${name}` };
  // The pack job packs two cuts when an earlier commit is released alone first, and release-sign signs both: each archive is this tag's version.
  for (const { name, version } of packages) if (listed.get(name).version !== version) return { trusted: false, reason: `the queue packed ${name} ${listed.get(name).version}, not this tag's ${version}` };
  for (const { name, filename, sha256: verified } of kept.packages) {
    const archive = join(release, 'packages', String(filename));
    if (!existsSync(archive) || sha256(readFileSync(archive)) !== verified) return { trusted: false, reason: `the queue's archive of ${name} is not the one it verified` };
  }
  // Signed by release-sign, the queue's one job that may sign, which signs release-archives' artifact by id: any job of its run may
  // upload over that artifact, and the smoke runs code from the registry. packed.json lists the archives by sha256, and the tree says
  // which cut they are.
  const signed = ['packed.json', 'tree', ...kept.packages.map(({ filename }) => join('packages', String(filename)))].map(file => join('.release', file));
  // The first alone, so gh fetches Sigstore's trust root once before the rest share it.
  const check = file => Promise.resolve().then(() => attested(join(root, file))).catch(() => false);
  const checks = [await check(signed[0]), ...await Promise.all(signed.slice(1).map(check))];
  const at = checks.findIndex(check => check !== true);
  if (at >= 0) return { trusted: false, reason: `the queue's sign job signed no ${signed[at]}${typeof checks[at] === 'string' ? ` (${checks[at]})` : ''}` };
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
 * whoever could write all three where they were made is not caught here. That is guarded where they are made: the queue's archives
 * are taken only as release-archives kept them and release-sign signed them (findPrebuilt, trustArchives).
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
    const parents = execFileSync('git', ['rev-list', '--parents', '-n', '1', 'HEAD'], { encoding: 'utf8' }).trim().split(' ').slice(1);
    const { releasePackages, releasePackageNames } = await import('./release-preflight.mjs');
    const [root, receipts] = [process.cwd(), process.argv[3]];
    const version = directory => JSON.parse(readFileSync(join(root, 'packages', directory, 'package.json'), 'utf8')).version;
    const { GITHUB_REPOSITORY: repository, GH_TOKEN: token, PREBUILT_RUN: run, PREBUILT_REF: ref } = process.env;
    // The queue run's attestation, read once (one try, then queueBundle's one retry): a 404 is a run that signed nothing.
    const listOnce = async path => {
      const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
      if (response.status === 404) return { attestations: [] };
      if (!response.ok) throw new Error(`GitHub answered ${response.status} for the attestations of packed.json`);
      return response.json();
    };
    let attested;
    try {
      const bundle = await queueBundle({ repository, run, digest: sha256(readFileSync(join(root, '.release', 'packed.json'))), api: listOnce });
      if (bundle) {
        const file = join(mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'queue-bundle-')), 'bundle.json');
        writeFileSync(file, JSON.stringify(bundle));
        attested = attestedBy({ repository, parent: parents.length === 1 ? parents[0] : '', ref, bundle: file });
      } else attested = async () => `the queue run ${run} made no attestation of it`;
    } catch (error) { const why = `its attestations could not be read: ${error instanceof Error ? error.message : 'unknown error'}`; attested = async () => why; }
    said = await trustArchives({ root, tree, receipts, attested, packages: releasePackages.map(directory => ({ name: releasePackageNames[directory], directory, version: version(directory) })) });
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
  const lines = said.found ? [`prebuilt=true`, `prebuilt-run=${said.run}`, `prebuilt-ref=${said.ref}`, `prebuilt-artifact-id=${said.artifact.id}`, `prebuilt-receipt-id=${said.receipt.id}`] : ['prebuilt=false'];
  if (output) appendFileSync(output, `${lines.join('\n')}\n`);
  console.log(said.found ? `The merge queue's run ${said.run} built and smoked this tree's archives (${said.artifact.name} ${said.artifact.id}, ${said.receipt.name} ${said.receipt.id}): the verify job takes those.` : `${said.reason}: the verify job builds the archives.`);
}
