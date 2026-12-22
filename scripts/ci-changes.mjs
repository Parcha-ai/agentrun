// Which of ci.yml's side jobs a pull request starts. ci.yml's `changes` job runs this once, and each job below starts only when
// its output is 'true' (a job-level `if:`), so a job left out boots no machine.
//   node scripts/ci-changes.mjs --event <github.event_name> --base <rev>   the changes since <rev>, as the changes job reads them
//   node scripts/ci-changes.mjs --event pull_request <path>...              the same for the paths given, read from no git
// With GITHUB_OUTPUT set, it writes one `<job>=true|false` per job of JOBS, the job's name with `_` for `-`.
// A pull request starts a job only for a change to what that job alone tests: the image's own files, the Go helpers, the
// browser flows. Any serve source file can reach most of these jobs, and starting them for one took 99% of pull requests
// through an image build; so a break by that route is the merge queue's to find. There every job runs, on the commit that
// becomes main, and verify needs each of them. Every job also runs when the diff cannot be read, or is empty.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isMain } from './is-main.mjs';

const MANIFEST = /^packages\/[^/]+\/package\.json$/;

/** ci.yml's gated jobs, and `packages` and `source`, the test job's package consumers: each to the paths that start it on a
 *  pull request. A string ending in `/` is a folder, any other string one file. */
export const JOBS = {
  console: ['apps/console/', 'packages/workflow-ui/'],
  'computer-docker': ['packages/computer/daemon/', 'packages/computer/box/', 'packages/computer/test/docker/'],
  'deploy-compose': ['deploy/', 'compose.yaml', 'render.yaml', '.dockerignore', 'packages/serve/docker/'],
  runas: ['packages/serve/runas/'],
  'pane-jail': ['packages/serve/runas/'],
  'image-custody': ['packages/serve/docker/', '.dockerignore'],
  'real-chrome': ['packages/pi-browser/'],
  phoned: ['packages/computer/test/phoned/', 'packages/computer/scripts/build-phoned.mjs', 'packages/computer/daemon-android/'],
  'console-e2e': ['apps/console/e2e/'],
  'python-client': ['python/', 'connector/', 'examples/computers/'],
  stranger: ['scripts/stranger/', 'scripts/stranger.mjs', MANIFEST],
  'macos-local-run': ['packages/serve/src/workspace/', 'packages/serve/test/beneath-flags.test.mjs', 'packages/serve/test/workspace-local.test.mjs'],
  binary: ['packages/import/', '.bun-version'],
  'receipts-spec': ['spec/receipts/'],
  // The lean pool's shards (the DSL's, Jev's, the examples' and the workflow tests) and the lean job that reads them.
  lean: ['packages/dsl/', 'packages/jev/', 'spec/lean/', 'examples/', /^packages\/serve\/test\/(?:durable-|node-|record-|pi-runner|typed-submit-contract)[^/]*\.test\.mjs$/],
  packages: [MANIFEST, 'scripts/verify-packages.mjs', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'],
  source: ['scripts/export-source.mjs', 'scripts/verify-source.mjs'],
};

/** The GITHUB_OUTPUT name of a job's output: its id with `_` for `-`. */
export const outputName = (job) => job.replaceAll('-', '_');

const matches = (path, pattern) => (pattern instanceof RegExp ? pattern.test(path) : pattern.endsWith('/') ? path.startsWith(pattern) : path === pattern);

/**
 * Which jobs `changed` starts: `{ jobs, why }`, `jobs` each job id to true or false and `why` each job id to the reason it
 * runs (the first path that starts it), or `{ jobs, all }` when every job runs, `all` saying why.
 */
export function jobsFor({ event, changed }) {
  const every = (all) => ({ jobs: Object.fromEntries(Object.keys(JOBS).map((job) => [job, true])), all });
  if (event !== 'pull_request') return every(`a ${event || 'missing'} event runs every job`);
  if (changed.error) return every(`the changed paths cannot be read: ${changed.error}`);
  if (!changed.length) return every('no path changed');
  const jobs = {}, why = {};
  for (const [job, patterns] of Object.entries(JOBS)) {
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
  else for (const [job, on] of Object.entries(jobs)) console.log(on ? `${job}: runs, ${why[job]} reaches it` : `${job}: left to the merge queue`);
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
