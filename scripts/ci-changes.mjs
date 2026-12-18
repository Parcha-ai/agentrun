// Which of ci.yml's side jobs a pull request reaches. ci.yml's `changes` job runs this once, and each job below starts only
// when its output is 'true' (a job-level `if:`), so a job a change cannot reach boots no machine.
//   node scripts/ci-changes.mjs --event <github.event_name> --base <rev>   the changes since <rev>, as the changes job reads them
//   node scripts/ci-changes.mjs --event pull_request <path>...              the same for the paths given, read from no git
// With GITHUB_OUTPUT set, it writes one `<job>=true|false` per job of JOBS, the job's name with `_` for `-`.
// Every job runs (each output 'true') when:
// - the event is not a pull request: the merge queue runs every job, whatever the change;
// - the diff cannot be read, or is empty;
// - a changed path is a shared root (ALL_ON: the root manifests, the lockfile, scripts/ and .github/, this file and ci.yml
//   among them): every job may read one, and no list here says which;
// - a changed path is one this file does not know: a path no job names and not one INERT names. Unknown means run more.
// Otherwise a job runs when a changed path is one of its own. A job's own paths are folders and files, and a workspace
// package with every workspace package it depends on (its dependencies of every kind, read from the package.json files
// here), so a change to a package reaches the jobs that build or install it.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { consoleBuildInputs } from './build-console.mjs';
import { isMain } from './is-main.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Paths that run every job. A string ending in `/` is a folder, any other string one file. */
export const ALL_ON = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json', '.nvmrc', '.npmrc', 'scripts/', '.github/'];

/** Paths no side job reads: tested by the test shards and the lean job, which run on every pull request, or by nothing. */
export const INERT = ['docs/', 'changes/', /^[^/]+\.md$/, 'LICENSE', 'NOTICE', '.gitignore', 'greptile.json', '.agents/', 'spec/lean/', 'examples/', /^packages\/[^/]+\//, 'apps/console/'];

const STRANGER = ['@parcha/agentrun-dsl', '@parcha/agentrun-jev', '@parcha/pi-browser', '@parcha/agentrun-kernel', '@parcha/agentrun-harness-claude', '@parcha/agentrun-harness-codex', '@parcha/agentrun-harness-acp', '@parcha/agentrun-serve'];
const SERVE = '@parcha/agentrun-serve';
// Keep the browser flows on the whole packages. The console job itself needs the build's inputs, the fixtures
// and raw files its tests read, and the configs that can affect resolution. The changes job checks wording on
// every skip, including a guide, CLI or server change that otherwise reaches none of the console's imports.
const CONSOLE_SOURCE = ['apps/console/', 'packages/dsl/', 'packages/client/', 'packages/serve/', 'packages/web/', 'packages/pi-browser/', 'packages/workflow-ui/'];
const CONSOLE = [
  'apps/console/', 'packages/dsl/', 'packages/workflow-ui/',
  ...consoleBuildInputs.filter((path) => path.startsWith('packages/')).map((path) => extname(path) ? path : path + '/'),
  'packages/serve/templates/', 'packages/serve/test/fixtures/', 'packages/serve/src/page.ts', 'packages/serve/src/model.ts',
  // Only narrow known source, test and guide paths in the other four packages. A new kind of input runs in full.
  /^packages\/(?:client|serve|web|pi-browser)\/(?!src\/.*\.ts$|(?:skills|test)\/.*\.(?:ts|mts|mjs|md)$|[^/]+\.md$)/,
  /^packages\/.*\/(?:package\.json|tsconfig[^/]*\.json|pnpm-(?:lock|workspace)\.yaml|[^/]+\.config\.[^/]+|\.npmrc)$/,
];

/**
 * ci.yml's gated jobs: job id to what reaches it, `{ paths, packages }`. `packages` are workspace package names, each taken
 * with its workspace dependencies. runas, pane-jail, image-custody, binary and receipts-spec keep the paths their steps
 * checked before the check moved here.
 */
export const JOBS = {
  'serve-postgres': { packages: [SERVE] },
  console: { paths: CONSOLE },
  'computer-docker': { packages: ['@parcha/agentrun-computer'] },
  // The image is built from every package, the console and the build scripts (.dockerignore's allowlist).
  'deploy-compose': { paths: ['packages/', 'apps/console/', 'deploy/', 'compose.yaml', 'render.yaml', '.dockerignore'] },
  runas: { paths: ['packages/serve/', 'packages/run-adapters-codex/'] },
  'pane-jail': { paths: ['packages/serve/'] },
  'image-custody': { paths: ['packages/serve/', '.dockerignore'] },
  'real-chrome': { packages: ['@parcha/pi-browser'] },
  phoned: { packages: ['@parcha/agentrun-computer'] },
  'console-e2e': { paths: CONSOLE_SOURCE, packages: [SERVE] },
  'python-client': { paths: ['python/', 'connector/', 'examples/computers/'], packages: [SERVE] },
  stranger: { packages: STRANGER },
  'macos-local-run': { packages: [SERVE] },
  binary: { paths: ['packages/import/', '.bun-version'] },
  'receipts-spec': { paths: ['spec/receipts/'] },
};

/** The GITHUB_OUTPUT name of a job's output: its id with `_` for `-`. */
export const outputName = (job) => job.replaceAll('-', '_');

const matches = (path, pattern) => (pattern instanceof RegExp ? pattern.test(path) : pattern.endsWith('/') ? path.startsWith(pattern) : path === pattern);

/** Every workspace package under `at`/packages: name to `{ dir, deps }`, `deps` the workspace packages it names. */
export function readWorkspace(at = root) {
  const manifests = readdirSync(join(at, 'packages')).sort()
    .map((dir) => ({ dir: `packages/${dir}/`, path: join(at, 'packages', dir, 'package.json') }))
    .filter(({ path }) => existsSync(path))
    .map(({ dir, path }) => ({ dir, manifest: JSON.parse(readFileSync(path, 'utf8')) }));
  const names = new Set(manifests.map(({ manifest }) => manifest.name));
  const kinds = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
  return new Map(manifests.map(({ dir, manifest }) => [manifest.name, { dir, deps: [...new Set(kinds.flatMap((kind) => Object.keys(manifest[kind] ?? {})))].filter((name) => names.has(name)) }]));
}

/** The folders of `names` and of every workspace package they depend on, directly or not, sorted. */
export function packageDirs(workspace, names) {
  const seen = new Set();
  const visit = (name) => {
    const pkg = workspace.get(name);
    if (!pkg) throw new Error(`${name} is no workspace package (scripts/ci-changes.mjs names it)`);
    if (seen.has(name)) return;
    seen.add(name);
    pkg.deps.forEach(visit);
  };
  names.forEach(visit);
  return [...seen].map((name) => workspace.get(name).dir).sort();
}

/**
 * Which jobs `changed` reaches: `{ jobs, why }`, `jobs` each job id to true or false and `why` each job id to the reason it
 * runs (the first path that reached it), or `{ jobs, all }` when every job runs, `all` saying why.
 */
export function jobsFor({ event, changed, workspace = readWorkspace() }) {
  const every = (all) => ({ jobs: Object.fromEntries(Object.keys(JOBS).map((job) => [job, true])), all });
  if (event !== 'pull_request') return every(`a ${event || 'missing'} event runs every job`);
  if (changed.error) return every(`the changed paths cannot be read: ${changed.error}`);
  if (!changed.length) return every('no path changed');
  const shared = changed.find((path) => ALL_ON.some((pattern) => matches(path, pattern)));
  if (shared) return every(`${shared} is a shared root, which any job may read`);
  const own = Object.fromEntries(Object.entries(JOBS).map(([job, { paths = [], packages = [] }]) => [job, [...paths, ...packageDirs(workspace, packages)]]));
  const unknown = changed.find((path) => !INERT.some((pattern) => matches(path, pattern)) && !Object.values(own).some((patterns) => patterns.some((pattern) => matches(path, pattern))));
  if (unknown) return every(`${unknown} is a path no job names: unknown runs every job`);
  // Other jobs already account for all of packages/. Keep the console on for an unfamiliar package too.
  const workspaceDirs = [...workspace.values()].map(({ dir }) => dir);
  const unknownPackage = changed.find((path) => path.startsWith('packages/') && !workspaceDirs.some((dir) => path.startsWith(dir)));
  if (unknownPackage) own.console.push(unknownPackage);
  const jobs = {}, why = {};
  for (const [job, patterns] of Object.entries(own)) {
    const path = changed.find((candidate) => patterns.some((pattern) => matches(candidate, pattern)));
    jobs[job] = Boolean(path);
    if (path) why[job] = path;
  }
  return { jobs, why };
}

/** The paths that differ between `base` and HEAD in the checkout at `at`, or `{ error }` when git cannot say. */
export function changedSince(at, base) {
  try {
    return [...new Set(execFileSync('git', ['-C', at, 'diff', '--name-only', '--no-renames', '-z', base, 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split('\0').filter(Boolean))].sort();
  } catch (error) {
    return Object.assign([], { error: (error.stderr?.toString().trim() || error.message).split('\n')[0] });
  }
}

async function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { event: { type: 'string' }, base: { type: 'string' } } });
  if (!values.event || (values.base === undefined) === (positionals.length === 0)) throw new Error('usage: ci-changes.mjs --event <event> (--base <rev> | <path>...)');
  const changed = values.base === undefined ? [...new Set(positionals)].sort() : values.event === 'pull_request' ? changedSince(process.cwd(), values.base) : [];
  const { jobs, why, all } = jobsFor({ event: values.event, changed });
  if (all) console.log(`every job runs: ${all}`);
  else for (const [job, on] of Object.entries(jobs)) console.log(on ? `${job}: runs, ${why[job]} reaches it` : `${job}: skipped, no changed path reaches it`);
  // verify requires this job to pass. Publish no skip if either check fails, and leave full runs to Vitest.
  if (!jobs.console) {
    const { checkAddressVariable, checkClientAddress, checkSettingsWords } = await import('../apps/console/wording.ts');
    const { SETTINGS_PAGES, KEY_GROUPS } = await import('../apps/console/src/components/settingsPlaces.ts');
    checkClientAddress();
    checkAddressVariable();
    checkSettingsWords([...SETTINGS_PAGES, ...KEY_GROUPS]);
    console.log('console: address variable and Settings wording passed');
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(jobs).map(([job, on]) => `${outputName(job)}=${on}\n`).join(''));
  return 0;
}

if (isMain(import.meta)) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 2; }
}
