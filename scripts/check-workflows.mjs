// Refuses a GitHub workflow with a key twice in one map (two `env:` under a job, say), or one that does not parse. YAML
// loaders differ on a duplicate key (GitHub's keeps one of them, without a word), so the other is lost silently.
// Refuses too a workflow that can hold an OIDC token (`id-token: write`) and runs an action by a tag or a branch: whoever
// moves that ref runs code with the identity the token proves (a registry's trusted publisher, a cloud role). Each action
// such a workflow runs, and each one the local actions and reusable workflows it calls run, is pinned to a full commit SHA
// (`owner/repo@<40 hex> # vX.Y.Z`), or a Docker image to its digest, a local Docker action's image and the base images of
// the Dockerfile it builds included.
//   node scripts/check-workflows.mjs [directory]    (default: .github/workflows, in the repository two folders up from it)
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LineCounter, isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { isMain } from './is-main.mjs';

/** What is wrong with a workflow's text, as `<file>:<line>:<column>: <why>`; empty when nothing is. */
export function workflowProblems(text, file) {
  return parseDocument(text).errors.map((error) => {
    const at = error.linePos?.[0];
    const where = at ? `${file}:${at.line}:${at.col}` : file;
    if (error.code === 'DUPLICATE_KEY') {
      const key = /^\s*([^:\s]+)\s*:/.exec(text.split('\n')[(at?.line ?? 1) - 1]?.slice((at?.col ?? 1) - 1) ?? '')?.[1] ?? 'a key';
      return `${where}: the key ${key} appears twice in one map`;
    }
    return `${where}: ${error.message.split('\n')[0]}`;
  });
}

/** Whether a `permissions:` value grants `id-token: write`: `write-all`, or a map naming it. */
const grantsIdToken = (permissions) => permissions === 'write-all' || (typeof permissions === 'object' && permissions?.['id-token'] === 'write');

/** Whether a workflow can hold an OIDC token: it or one of its jobs grants `id-token: write`, or a job declares no
 *  permissions under a workflow that declares none, so the repository's default applies and the file cannot say. */
export function holdsIdToken(workflow) {
  const jobs = Object.values(workflow?.jobs ?? {});
  if (grantsIdToken(workflow?.permissions)) return true;
  return jobs.some((job) => grantsIdToken(job?.permissions) || (workflow?.permissions === undefined && job?.permissions === undefined));
}

const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /@sha256:[0-9a-f]{64}$/;

/** Why a `uses:` reference is not pinned, or null when it is: a local path is the checked-out commit itself; a Docker
 *  image is pinned by its digest; any other action by a full commit SHA. */
export function unpinned(uses) {
  if (typeof uses !== 'string') return 'is not a string';
  if (uses.startsWith('./')) return null;
  if (uses.startsWith('docker://')) return DIGEST.test(uses) ? null : 'is a Docker image by tag: pin it to its digest (@sha256:...)';
  const at = uses.lastIndexOf('@');
  if (at < 0) return 'names no ref: pin it to a full commit SHA';
  return SHA.test(uses.slice(at + 1)) ? null : 'is an action by tag or branch: pin it to a full commit SHA, the version in a comment';
}

/** Each `uses:` in a parsed workflow or action, with its line and column: a job's (a reusable workflow), each step's
 *  (`jobs.<id>.steps`, or `runs.steps` in an action.yml), and a Docker action's `runs.image`. An alias (`*name`) is read as
 *  the value it names, at the alias's own place. */
function usesOf(doc, lineCounter) {
  const found = [];
  const resolved = (node) => (isAlias(node) ? node.resolve(doc) : node);
  const valueOf = (map, key) => { const node = resolved(map.get(key, true)); return isScalar(node) ? node.value : node; };
  const at = (node) => lineCounter.linePos(node?.range?.[0] ?? 0);
  const take = (map, key, image = false) => { if (map.has(key)) found.push({ uses: valueOf(map, key), image, ...at(map.get(key, true)) }); };
  const steps = (seq) => { seq = resolved(seq); if (isSeq(seq)) for (const step of seq.items.map(resolved)) if (isMap(step)) take(step, 'uses'); };
  const jobs = resolved(doc.get('jobs', true));
  if (isMap(jobs)) for (const { value } of jobs.items) {
    const job = resolved(value);
    if (!isMap(job)) continue;
    take(job, 'uses');
    steps(job.get('steps', true));
  }
  const runs = resolved(doc.get('runs', true));
  if (isMap(runs)) {
    steps(runs.get('steps', true));
    if (valueOf(runs, 'using') === 'docker') take(runs, 'image', true);
  }
  return found;
}

/** The images a Dockerfile pulls that are not pinned to a digest, with their lines: each `FROM` base, and each image an
 *  instruction copies or mounts from (`COPY --from=<image>`, `RUN --mount=...,from=<image>`). A stage an earlier
 *  `FROM ... AS <stage>` named, a stage's index, and `scratch` pull nothing. */
function unpinnedBases(text) {
  const stages = new Set();
  const found = [];
  const pulls = (image) => image !== 'scratch' && !stages.has(image.toLowerCase()) && !/^\d+$/.test(image) && !DIGEST.test(image);
  text.split('\n').forEach((line, index) => {
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      const [, image, stage] = from;
      if (pulls(image)) found.push({ image, line: index + 1, how: 'FROM' });
      if (stage) stages.add(stage.toLowerCase());
      return;
    }
    for (const [, image] of line.matchAll(/--from=([^\s,]+)/gi)) if (pulls(image)) found.push({ image, line: index + 1, how: '--from' });
    for (const [, mount] of line.matchAll(/--mount=(\S+)/gi)) {
      const image = /(?:^|,)from=([^,]+)/i.exec(mount)?.[1];
      if (image && pulls(image)) found.push({ image, line: index + 1, how: '--mount from' });
    }
  });
  return found;
}

/** Each action not pinned to a full commit SHA in a workflow that can hold an OIDC token, as `<file>:<line>:<column>: <why>`,
 *  following its local actions (`./path`, their action.yml) and reusable workflows (`./path.yml`) from `root`, the
 *  repository the paths are relative to. Empty when it holds no token, or every action it reaches is pinned. */
export function unpinnedActionProblems(text, file, { root, name = file } = {}) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  if (doc.errors.length || !holdsIdToken(doc.toJS())) return [];
  const problems = [];
  const seen = new Set();
  const walk = (doc, lineCounter, where, source) => {
    for (const { uses, image, line, col } of usesOf(doc, lineCounter)) {
      if (image) {
        // A Docker action's image: a registry image by its digest, or a Dockerfile beside the action whose bases are.
        if (typeof uses === 'string' && !uses.startsWith('docker://')) {
          const file = resolve(dirname(source), uses);
          if (!existsSync(file)) { problems.push(`${where}:${line}:${col}: ${uses} is not in the repository, so its base images cannot be checked`); continue; }
          for (const base of unpinnedBases(readFileSync(file, 'utf8'))) problems.push(`${relative(process.cwd(), file) || file}:${base.line}:1: ${base.how} ${base.image} is an image by tag: pin it to its digest (@sha256:...); ${name} holds id-token: write`);
          continue;
        }
        const why = unpinned(uses);
        if (why) problems.push(`${where}:${line}:${col}: ${uses} ${why}; ${name} holds id-token: write`);
        continue;
      }
      const why = unpinned(uses);
      if (why) problems.push(`${where}:${line}:${col}: ${uses} ${why}; ${name} holds id-token: write`);
      if (!root || typeof uses !== 'string' || !uses.startsWith('./')) continue;
      const path = resolve(root, uses.replace(/@.*$/, ''));
      const target = existsSync(path) && statSync(path).isDirectory() ? ['action.yml', 'action.yaml'].map((base) => join(path, base)).find(existsSync) : path;
      if (!target || !existsSync(target)) { problems.push(`${where}:${line}:${col}: ${uses} is not in the repository, so its actions cannot be checked`); continue; }
      if (seen.has(target)) continue;
      seen.add(target);
      const counter = new LineCounter();
      const called = parseDocument(readFileSync(target, 'utf8'), { lineCounter: counter });
      walk(called, counter, relative(process.cwd(), target) || target, target);
    }
  };
  walk(doc, lineCounter, file, file);
  return problems;
}

if (isMain(import.meta)) {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const dir = resolve(process.argv[2] ?? join(root, '.github', 'workflows'));
  const repository = resolve(dir, '..', '..');
  const files = readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).sort();
  const problems = files.flatMap((name) => {
    const text = readFileSync(join(dir, name), 'utf8');
    const file = relative(process.cwd(), join(dir, name)) || name;
    return [...workflowProblems(text, file), ...unpinnedActionProblems(text, file, { root: repository, name })];
  });
  if (problems.length) {
    console.error(`workflows: ${problems.length} problem(s):\n${problems.join('\n')}`);
    process.exit(1);
  }
  console.log(`workflows checked: ${files.length} files, no duplicate key, every action pinned by commit where an OIDC token can be held`);
}
