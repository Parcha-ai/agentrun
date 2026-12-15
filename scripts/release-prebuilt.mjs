// The archives the merge queue built for a release cut, so the verify job need not build them again. In the merge queue's run of a
// main commit, release-archives.yml's release-archives job (on a GitHub-hosted runner) cuts that commit as release-cut.yml will
// (scripts/release-cut.mjs --local), builds, checks and packs the cut's archives (.github/actions/release-archives, stage pack:
// the lockfile's packages, installed with no script, and nothing resolved fresh from the registry), and keeps `.release/` as the
// artifact `release-archives-<tree>`, named for the cut's tree. Its release-sign job, of the kind that alone holds id-token: write
// and runs nothing of the repository's or the registry's, downloads that artifact by id and signs each archive, packed.json and the
// tree with an attestation of that workflow. Its release-smoke job takes the same artifact, installs and smokes those archives in
// clean consumers (stage smoke) and keeps the receipts alone as `release-receipt-<tree>`. The workflow's two other cuts of the
// commit (CUTS) have jobs of their own, which run beside these and keep their artifacts under their own prefix. The workflow is
// its own, not a job of ci.yml: no job of ci.yml's run, whose tests run code from the registry, holds a token that writes its
// artifacts. A tag cut off main is that main commit plus the release's own
// files, so when its tree is the tree the queue's run cut, those are its archives, verified.
//   node scripts/release-prebuilt.mjs [--wait-minutes <n>]   (GITHUB_REPOSITORY, GH_TOKEN, GITHUB_OUTPUT; the checkout is the tag)
// It writes prebuilt=true with prebuilt-run, prebuilt-ref (the queue run's ref), prebuilt-artifact-id and prebuilt-receipt-id (the
// artifacts it checked, which the verify job downloads by id), or prebuilt=false and why, waiting up to n minutes (12 by default)
// for the queue's jobs. It never fails a release: a lookup that cannot be read, or finds nothing, leaves the verify job to build,
// check and verify the tag. The verify job runs it before it builds anything.
//   node scripts/release-prebuilt.mjs --trust <receipt directory>   (GITHUB_REPOSITORY, GH_TOKEN, PREBUILT_RUN, PREBUILT_REF,
//   GITHUB_OUTPUT; the checkout is the tag, folded, with the queue's archives in .release/ and its receipts in the directory)
// trusted=true when the smoke kept all four receipts, each as the release reads it, and passed, both receipts name every package
// the release publishes at the tag's version, each archive is the one they list (sha256), its sign job signed packed.json, the
// tree and each archive (gh attestation verify against the queue run's own attestation: exactly release-archives.yml at the queue
// run's ref, of the tag's parent), each packs this checkout's folded changelog, and the tree the queue cut is the tag's:
// the receipts join the archives in .release/, and the release publishes those bytes and builds nothing. Anything else is
// trusted=false, and the job builds, checks and verifies the tag, as it did before the queue built any.
//   node scripts/release-prebuilt.mjs --check-archive <directory>   (the checkout holds .release/ with the release plan)
// In the publish step, before anything is uploaded: exit 1, naming both, when the archive the plan names for the package is not
// the one the receipt verified, by sha256 (the plan's, the receipt's and the file's).
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

/** The merge queue's workflow that makes them; its job that builds the first cut's, the job that signs them, and the job that
 *  smokes them, which runs code from the registry, so it comes after. */
export const WORKFLOW = '.github/workflows/release-archives.yml';
export const JOB = 'release-archives';
export const SIGN_JOB = 'release-sign';
export const SMOKE_JOB = 'release-smoke';

/**
 * The workflow's cuts of its commit, each packed, signed and smoked by jobs of its own, side by side: the first cut (every commit
 * since the last release released with it), the cut after each commit before it was released alone (`alone`), and the cut after
 * those were released together (`after`). Each cut's jobs keep its artifacts under its own `prefix`, so the artifact found names the
 * jobs that made it. With one job packing all three in turn and one smoking them, the first cut, the tag's in most releases, was
 * packed 4 minutes in and smoked only after the third was packed: its receipts came 11 and 13.6 minutes into the queue run
 * (beta.551, beta.552), and the release waited for them.
 */
export const CUTS = [
  { cut: 'cut', pack: JOB, sign: SIGN_JOB, smoke: SMOKE_JOB, prefix: '' },
  { cut: 'alone', pack: `${JOB}-alone`, sign: `${SIGN_JOB}-alone`, smoke: `${SMOKE_JOB}-alone`, prefix: 'alone-' },
  { cut: 'after', pack: `${JOB}-after`, sign: `${SIGN_JOB}-after`, smoke: `${SMOKE_JOB}-after`, prefix: 'after-' },
];

/** The artifact name for the archives of a cut whose tree is `tree`, kept by `cut`'s jobs (the first cut's by default). */
export const artifactName = (tree, cut = CUTS[0]) => `release-archives-${cut.prefix}${tree}`;

/** The artifact name for the receipts of the smoke of those archives. */
export const receiptName = (tree, cut = CUTS[0]) => `release-receipt-${cut.prefix}${tree}`;

/**
 * How long, from its start, a smoke that is smoking this tree's packed and signed archives is waited for past the deadline: it
 * smokes one cut, in about three minutes, and building the archives instead takes about six; the rest is room for a slow registry.
 */
export const SMOKE_MINUTES = 9;

/** The receipts the smoke job keeps, and the release takes from it: nothing else of its artifact is read. */
export const RECEIPT_FILES = ['verification.json', 'npm-audit.json', 'audit-advisories.md', 'source-consumer.json'];

const QUEUE_BRANCH = 'gh-readonly-queue/main/';

/**
 * The artifacts the merge queue made for the tag: `{ found: true, run, ref, artifact: { name, id }, receipt: { name, id } }` or
 * `{ found: false, reason }`. `parents` are the tag commit's parents; `api(path)` reads the repository's REST API (`actions/...`).
 * Only a release-archives.yml merge_group run on main's queue of exactly the tag's one parent counts: that run ran that commit's
 * code, the code the tag carries. The newest such run is read. The queue merges on the jobs main requires, and none of the run's
 * pack, sign and smoke jobs (CUTS) is one, so they may still be running: they are waited for until `deadline` (ms since the epoch),
 * read every `every` ms. The cut is the one whose pack job kept this tree's archives under its name; until one did, every pack job
 * still running is waited for, and once each has ended (one that failed included) without them, the run kept none of this tree.
 * Then the artifacts are taken only when that cut's sign job passed and its smoke kept this tree's receipts: when it passed, or as
 * soon as the running smoke kept them, made since it started. A job not listed yet is waited for too while the run goes on (GitHub
 * lists a sign or smoke job only once the pack job it needs has ended); a run that ended without one has none. A running smoke of
 * this tree's packed and signed archives is waited for past the deadline, up to `smokeFor` ms from its start. Each artifact is taken
 * only as its job kept it, by id: one of that name made after the job ended (a later job uploading over it), or two of one name,
 * is refused.
 */
export async function findPrebuilt({ tree, parents, api, wait = sleep, now = Date.now, deadline = now() + 12 * 60_000, every = 15_000, smokeFor = SMOKE_MINUTES * 60_000 }) {
  if (parents.length !== 1) return { found: false, reason: `the tag has ${parents.length} parents: only a cut off main (one parent) has queue-built archives` };
  const [parent] = parents;
  const listed = await api(`actions/workflows/release-archives.yml/runs?event=merge_group&head_sha=${parent}&per_page=20`);
  const runs = (Array.isArray(listed?.workflow_runs) ? listed.workflow_runs : [])
    .filter(run => run?.head_sha === parent && run.event === 'merge_group' && run.path === WORKFLOW
      && typeof run.head_branch === 'string' && run.head_branch.startsWith(QUEUE_BRANCH))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  if (!runs.length) return { found: false, reason: `no merge queue run of ${parent}` };
  const { id: run, head_branch: branch } = runs[0];
  // The artifact `name` as `job` kept it: made no later than `to` (the job's end) and, when `from` is given, no earlier than `from`
  // (its start). `{ artifact }`, `{ reason }`, or `{}` when there is none and `missing` is not given.
  const keptBy = async (name, job, missing, { from, to }) => {
    const read = await api(`actions/runs/${run}/artifacts?name=${name}&per_page=10`);
    const named = (Array.isArray(read?.artifacts) ? read.artifacts : []).filter(each => each?.name === name && each.expired === false);
    if (!named.length) return missing === undefined ? {} : { reason: missing };
    if (named.length > 1) return { reason: `the merge queue run ${run} of ${parent} kept ${named.length} artifacts named ${name}` };
    const [artifact] = named;
    if (to !== undefined && !(Date.parse(artifact.created_at) <= Date.parse(to))) return { reason: `${name} in the merge queue run ${run} of ${parent} was made at ${artifact.created_at}, not by ${job} (it ended at ${to})` };
    if (from !== undefined && !(Date.parse(artifact.created_at) >= Date.parse(from))) return { reason: `${name} in the merge queue run ${run} of ${parent} was made at ${artifact.created_at}, not by ${job} (it started at ${from})` };
    return { artifact: { name, id: artifact.id } };
  };
  const jobsNow = async () => {
    const listedJobs = [];
    for (let page = 1; ; page += 1) {
      const read = await api(`actions/runs/${run}/jobs?per_page=100&page=${page}`);
      const some = Array.isArray(read?.jobs) ? read.jobs : [];
      listedJobs.push(...some);
      if (!some.length || listedJobs.length >= Number(read?.total_count ?? 0)) break;
    }
    return name => listedJobs.find(each => each?.name === name);
  };
  const runEnded = async () => ((await api(`actions/runs/${run}`)) ?? {}).status;
  let cut;
  let packed;
  let receipt;
  let smoked;
  // The cuts whose pack job ended without this tree's archives (what a job kept once it ended is all it keeps), and the first of
  // them that did not pass.
  const settled = new Set();
  let failed;
  for (;;) {
    const job = await jobsNow();
    let waiting;
    if (!cut) {
      // Each cut's pack job keeps its archives under its own name: the one that kept this tree's is the cut, and nothing else of
      // the run is waited for. Until then, each pack job still running may be the one.
      let unlisted;
      for (const each of CUTS) {
        if (settled.has(each)) continue;
        const pack = job(each.pack);
        if (!pack) { unlisted ??= each.pack; continue; }
        if (pack.status !== 'completed') { waiting ??= `${each.pack} in the merge queue run ${run} of ${parent} was still ${pack.status} at the deadline`; continue; }
        settled.add(each);
        if (pack.conclusion !== 'success') { failed ??= `${each.pack} in the merge queue run ${run} of ${parent} concluded ${pack.conclusion}`; continue; }
        const kept = await keptBy(artifactName(tree, each), each.pack, undefined, { to: pack.completed_at });
        if (kept.reason) return { found: false, reason: kept.reason };
        // Another cut's pack job still running is not this cut's to wait for.
        if (kept.artifact) { cut = each; packed = kept; waiting = undefined; break; }
      }
      if (!cut) {
        if (unlisted) {
          const status = await runEnded();
          if (status === 'completed') return { found: false, reason: `the merge queue run ${run} of ${parent} has no ${unlisted} job` };
          waiting ??= `${unlisted} in the merge queue run ${run} of ${parent} was not listed yet at the deadline (the run was ${status})`;
        }
        // Every pack job ended: what they kept is all the run keeps. A run whose cuts had other trees (a release tagged between the
        // queue's cut and this one, or a cut on another day) kept other names, and the verify job builds now, not after the smoke.
        if (!waiting) return { found: false, reason: failed ?? `the merge queue run ${run} of ${parent} kept no ${artifactName(tree)}: its cuts were other trees` };
        if (now() + every > deadline) return { found: false, reason: waiting };
        await wait(every);
        continue;
      }
    }
    const [sign, smoke] = [cut.sign, cut.smoke].map(job);
    let unlisted;
    for (const [each, name] of [[sign, cut.sign], [smoke, cut.smoke]]) {
      if (!each) { unlisted ??= name; continue; }
      if (each.status !== 'completed') { waiting ??= `${name} in the merge queue run ${run} of ${parent} was still ${each.status} at the deadline`; continue; }
      if (each.conclusion !== 'success') return { found: false, reason: `${name} in the merge queue run ${run} of ${parent} concluded ${each.conclusion}` };
    }
    if (unlisted) {
      // A job that needs another is listed only once that one ends (the sign and smoke jobs need their pack job): while the run
      // goes on, it is still to come. Only a run that ended without it has none.
      const status = await runEnded();
      if (status === 'completed') return { found: false, reason: `the merge queue run ${run} of ${parent} has no ${unlisted} job` };
      waiting ??= `${unlisted} in the merge queue run ${run} of ${parent} was not listed yet at the deadline (the run was ${status})`;
    }
    if (!waiting) { smoked = smoke.completed_at; break; }
    // With the archives packed and signed, this tree's receipts are taken as soon as the running smoke has kept them (made since it
    // started): the upload is its last step.
    if (!unlisted && sign.status === 'completed' && smoke.status === 'in_progress' && smoke.started_at) {
      const early = await keptBy(receiptName(tree, cut), cut.smoke, undefined, { from: smoke.started_at });
      if (early.reason) return { found: false, reason: early.reason };
      if (early.artifact) { receipt = early; break; }
      waiting = `${cut.smoke} in the merge queue run ${run} of ${parent} had kept no ${receiptName(tree, cut)} yet at the deadline`;
    }
    // A smoke already smoking this tree's packed and signed archives is waited for past the deadline, up to SMOKE_MINUTES from its
    // start: it keeps this tree's receipts sooner than the verify job would build them.
    const smoking = !unlisted && sign.status === 'completed' && smoke.status === 'in_progress' && Date.parse(smoke.started_at);
    const until = smoking ? Math.max(deadline, smoking + smokeFor) : deadline;
    if (now() + every > until) return { found: false, reason: waiting };
    await wait(every);
  }
  receipt ??= await keptBy(receiptName(tree, cut), cut.smoke, `the merge queue run ${run} of ${parent} kept no ${receiptName(tree, cut)}`, { to: smoked });
  if (!receipt.artifact) return { found: false, reason: receipt.reason };
  return { found: true, run, ref: `refs/heads/${branch}`, artifact: packed.artifact, receipt: receipt.artifact };
}

/**
 * The Sigstore bundles of the attestations whose provenance names the merge queue run `run` (findPrebuilt's), of the file whose
 * sha256 is `digest`, as listed and at most three ([] when none does). One is the run's; another could only be one some workflow of
 * the repository with attestations: write made to name it, which gh then refuses, so each is tried (attestedBy). `api(path)` reads the repository's REST API once (`attestations/...`); a read that fails is tried
 * once more, `wait()` after, and a second failure throws. A file that did not change between queue runs (most archives) is the same
 * bytes in each, so its digest has an attestation per run: gh attestation verify fetching them all would check a policy against
 * runs that are not this one. The run is read from the provenance, which gh does not check: it only picks which bundles gh checks,
 * and gh checks each at the identity findPrebuilt and the tag give (attestationArgs), so another run's bundle is refused. One page
 * of 100: a run whose attestation is past it is not found, and the job builds.
 */
export async function queueBundles({ repository, run, digest, api, wait = () => sleep(5_000) }) {
  if (!/^\d+$/.test(String(run ?? '')) || !/^[\w.-]+\/[\w.-]+$/.test(String(repository ?? ''))) return [];
  const path = `attestations/sha256:${digest}?per_page=100`;
  let listed;
  try { listed = await api(path); } catch { await wait(); listed = await api(path); }
  const own = `https://github.com/${repository}/actions/runs/${run}/attempts/`;
  const bundles = [];
  for (const { bundle } of Array.isArray(listed?.attestations) ? listed.attestations : []) {
    let statement;
    try { statement = JSON.parse(Buffer.from(String(bundle?.dsseEnvelope?.payload ?? ''), 'base64').toString('utf8')); } catch { continue; }
    const invocation = statement?.predicate?.runDetails?.metadata?.invocationId;
    if (typeof invocation === 'string' && invocation.startsWith(own) && /^\d+$/.test(invocation.slice(own.length))) bundles.push(bundle);
    if (bundles.length === 3) break;
  }
  return bundles;
}

/** The arguments of `gh` that check `file` against `bundle` (an attestation queueBundles chose, on disk): one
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

/** A check of a file's attestation (attestationArgs) by `run(command, args, options)`, which rejects when gh exits non-zero: true
 *  when gh verifies it against one of `bundles` (each tried in turn, once), else why not against the last one, for the log (`gh: `
 *  and gh's last line of error, or the signal that ended it), and false without asking when the repository, commit, ref or bundles
 *  are unknown. Nothing gh reads is fetched (the bundle is on disk) but Sigstore's trust root. The checks share one `budget` (ms, by
 *  `now`, from the first gh): each gh gets at most 2 minutes and what is left of it, is killed with SIGKILL at that limit (a SIGTERM
 *  can be trapped, and a gh that then exits 0 late would overrun it), and none runs once it is spent. */
export const attestedBy = ({ repository, parent, ref, bundles, run = promisify(execFile), now = Date.now, budget = 180_000 }) => {
  let deadline;
  return async file => {
    if (!repository || !parent || !ref || !Array.isArray(bundles) || !bundles.length) return false;
    deadline ??= now() + budget;
    let said;
    for (const bundle of bundles) {
      const left = deadline - now();
      if (left <= 0) return `the signature checks used their ${budget / 1000} s`;
      const timeout = Math.min(120_000, left);
      try { await run('gh', attestationArgs({ file, repository, parent, ref, bundle }), { timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }); return true; }
      catch (error) {
        if (error?.signal) said = error.killed ? `gh: killed (${error.signal}) at its ${Math.round(timeout / 1000)} s limit` : `gh: ended by ${error.signal}`;
        else said = `gh: ${String(error?.stderr ?? error?.message ?? '').trim().split('\n').at(-1).slice(0, 300) || `exit ${error?.code}`}`;
      }
    }
    return said;
  };
};

/** `check` (attestedBy's), counting its calls and adding up the time they take (`now`, in ms) in `stats`, for the job summary. */
export function timedChecks(check, now = () => performance.now()) {
  const stats = { checked: 0, ms: 0 };
  const attested = async file => {
    stats.checked += 1;
    const start = now();
    try { return await check(file); } finally { stats.ms += now() - start; }
  };
  return { attested, stats };
}

/** The job summary's line on the signature checks: how many files, their total time, and what the verify job does next. */
export function signatureSummary({ checked, ms }, said) {
  const ran = checked ? `${checked} file${checked === 1 ? '' : 's'}, one at a time, in ${(ms / 1000).toFixed(1)} s` : 'none ran';
  return `Queue signature checks: ${ran}; ${said.trusted ? 'the release takes the queue\'s archives.' : `${said.reason}: this job builds the tag.`}\n`;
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
  // And the preflight's own read of the audit, as the release runs it (AGENTRUN_AUDIT=report), on a copy: counts it refuses would
  // fail the release with nothing built.
  const scratch = mkdtempSync(join(tmpdir(), 'queue-audit-'));
  try {
    mkdirSync(join(scratch, '.release'));
    copyFileSync(join(receipts, 'npm-audit.json'), join(scratch, '.release', 'npm-audit.json'));
    const { checkReleaseAudit } = await import('./release-preflight.mjs');
    await checkReleaseAudit(scratch, receipt.audit?.vulnerabilities, Date.now(), receipt.audit?.installed, { report: true });
  } catch (error) {
    return { trusted: false, reason: `the release would refuse the queue's audit (${String(error instanceof Error ? error.message : error).split('\n')[0].slice(0, 300)})` };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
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
  // Each of the queue's cuts is another version when an earlier commit is released alone first: each archive is this tag's version.
  for (const { name, version } of packages) if (listed.get(name).version !== version) return { trusted: false, reason: `the queue packed ${name} ${listed.get(name).version}, not this tag's ${version}` };
  for (const { name, filename, sha256: verified } of kept.packages) {
    const archive = join(release, 'packages', String(filename));
    if (!existsSync(archive) || sha256(readFileSync(archive)) !== verified) return { trusted: false, reason: `the queue's archive of ${name} is not the one it verified` };
  }
  // Signed by a sign job, the only jobs of the queue's run that may sign, each of which signs its pack job's artifact by id: any job
  // of the run may upload over that artifact, and the smoke runs code from the registry. packed.json lists the archives by sha256, and the tree says
  // which cut they are.
  const signed = ['packed.json', 'tree', ...kept.packages.map(({ filename }) => join('packages', String(filename)))].map(file => join('.release', file));
  // One gh at a time, in that order, and the first refusal ends it: with sixteen at once, three releases in a row each lost a
  // different file (an archive, the tree), while packed.json, checked alone first, never failed. Against the bundle on disk each
  // check takes seconds.
  for (const file of signed) {
    let said;
    try { said = await attested(join(root, file)); } catch { said = false; }
    if (said !== true) return { trusted: false, reason: `the queue's sign job signed no ${file}${typeof said === 'string' ? ` (${said})` : ''}` };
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
 * whoever could write all three where they were made is not caught here. That is guarded where they are made: the queue's archives
 * are taken only as their pack job kept them and its sign job signed them (findPrebuilt, trustArchives).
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
  let stats = { checked: 0, ms: 0 };
  try {
    if (!process.argv[3]) throw new Error('--trust takes the directory of the smoke\'s receipts');
    const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    const parents = execFileSync('git', ['rev-list', '--parents', '-n', '1', 'HEAD'], { encoding: 'utf8' }).trim().split(' ').slice(1);
    const { releasePackages, releasePackageNames } = await import('./release-preflight.mjs');
    const [root, receipts] = [process.cwd(), process.argv[3]];
    const version = directory => JSON.parse(readFileSync(join(root, 'packages', directory, 'package.json'), 'utf8')).version;
    const { GITHUB_REPOSITORY: repository, GH_TOKEN: token, PREBUILT_RUN: run, PREBUILT_REF: ref } = process.env;
    // The queue run's attestations, read once (one try, then queueBundles' one retry): a 404 is a run that signed nothing.
    const listOnce = async path => {
      const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
      if (response.status === 404) return { attestations: [] };
      if (!response.ok) throw new Error(`GitHub answered ${response.status} for the attestations of packed.json`);
      return response.json();
    };
    let attested;
    try {
      const bundles = await queueBundles({ repository, run, digest: sha256(readFileSync(join(root, '.release', 'packed.json'))), api: listOnce });
      if (bundles.length) {
        const directory = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'queue-bundle-'));
        const files = bundles.map((bundle, at) => { const file = join(directory, `bundle-${at}.json`); writeFileSync(file, JSON.stringify(bundle)); return file; });
        attested = attestedBy({ repository, parent: parents.length === 1 ? parents[0] : '', ref, bundles: files });
      } else attested = async () => `the queue run ${run} made no attestation of it`;
    } catch (error) { const why = `its attestations could not be read: ${error instanceof Error ? error.message : 'unknown error'}`; attested = async () => why; }
    ({ attested, stats } = timedChecks(attested));
    said = await trustArchives({ root, tree, receipts, attested, packages: releasePackages.map(directory => ({ name: releasePackageNames[directory], directory, version: version(directory) })) });
    if (said.trusted) adoptReceipts({ root, receipts });
  } catch (error) { said = { trusted: false, reason: `the queue's archives could not be checked (${error instanceof Error ? error.message : 'unknown error'})` }; }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `trusted=${said.trusted}\n`);
  // The total time of the signature checks, for the release's record against a build of the tag.
  try { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, signatureSummary(stats, said)); } catch {}
  process.stdout.write(signatureSummary(stats, said));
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
