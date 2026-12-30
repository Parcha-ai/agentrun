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
// The runner of the test steps that are no shard.
const TEST_RUN = /^packages\/serve\/scripts\/test-run/;
// How the jobs that run the server's image build, load and start it.
const IMAGE_SCRIPTS = ['scripts/ci-docker-classic-store.sh', 'scripts/ci-server-image.sh', 'scripts/ci-at-once.sh'];

/** ci.yml's gated jobs, and `packages` and `source`, the test job's package consumers: each to the paths that start it on a
 *  pull request: what only that job tests, and the scripts and test files its steps run. A string ending in `/` is a folder,
 *  any other string one file. */
export const JOBS = {
  console: ['apps/console/', 'packages/workflow-ui/'],
  'computer-docker': ['packages/computer/daemon/', 'packages/computer/box/', 'packages/computer/test/docker/', /^packages\/computer\/test\/[a-z-]+-cases\.mjs$/, 'scripts/ci-docker-hub-mirror.sh', TEST_RUN],
  'deploy-compose': ['deploy/', 'compose.yaml', 'render.yaml', '.dockerignore', 'packages/serve/docker/', ...IMAGE_SCRIPTS],
  runas: ['packages/serve/runas/', 'packages/run-adapters-codex/test/trusted-layout-check.mjs',
    'packages/run-adapters-claude-agent/src/host/egress.ts', 'packages/run-adapters-claude-agent/test/login-egress.test.mjs',
    TEST_RUN,
    /^packages\/serve\/test\/(?:script-jail|codemode-python|meta-tools|codemode-computer|codemode-computer-served|script-host-headroom|mcp-code|remote-script|pack-stage|baked-userns|login-egress|host-model-login)\.test\.mjs$/],
  'pane-jail': ['packages/serve/runas/', 'packages/serve/test/codex-pane-jail.test.mjs', 'packages/serve/test/codex-pane-leak.test.mjs', TEST_RUN],
  'image-custody': ['packages/serve/docker/', '.dockerignore', ...IMAGE_SCRIPTS],
  'real-chrome': ['packages/pi-browser/', TEST_RUN],
  phoned: ['packages/computer/test/phoned/', 'packages/computer/scripts/build-phoned.mjs', 'packages/computer/daemon-android/', TEST_RUN],
  'console-e2e': ['apps/console/e2e/'],
  'python-client': ['python/', 'connector/', 'examples/computers/', 'scripts/generate-clients.mjs', 'scripts/python-release-lock.mjs'],
  stranger: ['scripts/stranger/', 'scripts/stranger.mjs', MANIFEST],
  'macos-local-run': ['packages/serve/src/workspace/', 'packages/serve/src/runner/agent-repo.ts', 'packages/serve/test/beneath-flags.test.mjs', 'packages/serve/test/checkout-confirmed.test.mjs', 'packages/serve/test/workspace-local.test.mjs', TEST_RUN],
  binary: ['packages/import/', '.bun-version', 'scripts/build-binary.mjs', 'scripts/build-binary.test.mjs', TEST_RUN],
  'receipts-spec': ['spec/receipts/'],
  // The lean pool's shards (the DSL's, Jev's, the examples' and the workflow tests) and the lean job that reads them,
  // with the action that gets its toolchain.
  lean: ['packages/dsl/', 'packages/jev/', 'spec/lean/', '.github/actions/lean-toolchain/', 'examples/', /^packages\/serve\/test\/(?:durable-|node-|record-|pi-runner|typed-submit-contract)[^/]*\.test\.mjs$/],
  packages: [MANIFEST, 'scripts/verify-packages.mjs', 'scripts/package-allowlist.mjs', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'],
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
