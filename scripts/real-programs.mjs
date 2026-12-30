#!/usr/bin/env node
// The rows that need an agent's real program (Grok Build, Muse Code, Antigravity, Goose), run each day with the pinned
// ones (.github/workflows/real-programs-daily.yml): a pull request's checks have no program, so there they skip.
//   node scripts/real-programs.mjs run <data> <out.json> <i>/<n>   with the programs installed in <data> (agentrun-serve
//       install-harness), the i-th of n shares of the files, one file at a time; refused where an outside address answers
//   RUN_URL=... node scripts/real-programs.mjs report <dir> <n> [--issue]   one table of the n shares in <dir>, in the
//       job's summary (else on stdout); --issue, with GH_TOKEN: red opens or updates the one issue, green closes it
// A row that skips because its program is not there is red here: nothing else would say that it stopped running.
import { execFileSync, spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';
import { LIST_ISSUES, watchIssuePlan } from './watch-issues.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Each variable the rows read, and what it names in the data's installs. */
export const PROGRAMS = {
  AGENTRUN_TEST_GROK: 'harnesses/grok',
  AGENTRUN_TEST_GROK_BINARY: 'harnesses/grok/grok',
  AGENTRUN_TEST_MUSE: 'harnesses/muse/muse',
  AGENTRUN_TEST_AGY: 'harnesses/agy/antigravity',
  AGENTRUN_TEST_GOOSE: 'harnesses/goose/goose',
};
const NAMES = new RegExp(`\\b(?:${Object.keys(PROGRAMS).join('|')}|goose-installed\\.mjs)\\b`);
/** How a row says that its program is not there. */
const NOT_THERE = /names no|is not installed here|is not set|no install of/;
const PREFIX = 'real programs: ';
const SUFFIX = ' broke';

/** What a connection to an outside address ends with: ENETUNREACH where there is loopback alone. */
export const outside = (host = '1.1.1.1', port = 443) => new Promise((resolve) => {
  const socket = connect({ host, port, timeout: 5_000 });
  const end = (what) => (socket.destroy(), resolve(what));
  socket.once('connect', () => end('an answer')).once('timeout', () => end('a timeout')).once('error', (error) => end(error.code));
});

/** The test files that run a real program, as repository paths. */
export function files(root = ROOT) {
  const packages = readdirSync(join(root, 'packages')).map((name) => `packages/${name}/test`).filter((dir) => existsSync(join(root, dir)));
  return packages.flatMap((dir) => readdirSync(join(root, dir)).filter((name) => name.endsWith('.test.mjs')).map((name) => `${dir}/${name}`))
    .filter((file) => NAMES.test(readFileSync(join(root, file), 'utf8'))).sort();
}

/** One file's result from node's TAP: its rows' counts, the ones that failed, and the ones whose program was not there. */
export function read(file, tap, status) {
  const rows = [...tap.matchAll(/^(not )?ok \d+ - (.*?)(?: # SKIP ?(.*))?$/gm)].map(([, not, name, skip]) => ({ name, failed: !!not, skip }));
  const failed = rows.filter((row) => row.failed).map((row) => row.name);
  const missing = rows.filter((row) => !row.failed && NOT_THERE.test(row.skip ?? '')).map((row) => row.name);
  const skipped = rows.filter((row) => row.skip !== undefined).length;
  // A file that broke outside its rows, or was cut, has a status and no row to name.
  if (status !== 0 && !failed.length) failed.push(`the file ended with ${status ?? 'no status: it was cut'}`);
  return { file, passed: rows.length - skipped - rows.filter((row) => row.failed).length, skipped, failed, missing };
}

/** The table of `results`: files and counts, a failed row's name being in its share's log alone; and what is red. `wanted`: every file that was to run. */
export function summarize(results, wanted, runUrl) {
  const by = new Map(results.map((one) => [one.file, one]));
  const all = wanted.map((file) => by.get(file) ?? { file, passed: 0, skipped: 0, failed: ['the file did not run'], missing: [] });
  const red = all.filter((one) => one.failed.length || one.missing.length || !(one.passed + one.skipped));
  const broken = red.map(({ file }) => file.replace(/^.*\/|\.test\.mjs$/g, ''));
  const lines = [`## Rows with the real programs: ${red.length ? 'red' : 'green'}`, '', `Run: ${runUrl}`, '', '| file | passed | skipped | failed | program not there |', '| --- | --- | --- | --- | --- |',
    ...all.map((one) => `| ${one.file} | ${one.passed} | ${one.skipped} | ${one.failed.length} | ${one.missing.length} |`)];
  return { broken, title: broken.length ? `${PREFIX}${broken.length > 3 ? `${broken.length} files` : broken.join(', ')}${SUFFIX}` : undefined, table: `${lines.join('\n')}\n` };
}

/** The gh commands for the one open issue. */
export const issuePlan = ({ broken, title, open, body, run }) => watchIssuePlan({
  open, prefix: PREFIX, suffix: SUFFIX,
  failure: broken.length ? { title, body, comment: `Still red: ${broken.join(', ')}. ${run}` } : undefined,
  greenComment: `Every row with a real program passed: ${run}`,
});

if (isMain(import.meta)) {
  const [what, ...args] = process.argv.slice(2);
  if (what === 'run') {
    const [data, out, share] = args;
    const [i, n] = share.split('/').map(Number);
    const reached = await outside();
    if (reached !== 'ENETUNREACH') throw new Error(`the rows run with loopback alone, and a connection to an outside address ended with ${reached}`);
    console.log('no network: an outside address is unreachable');
    const env = { ...process.env, AGENTRUN_TELEMETRY: '0', ...Object.fromEntries(Object.entries(PROGRAMS).map(([name, path]) => [name, join(data, path)]).filter(([, path]) => existsSync(path))) };
    const results = files().filter((_, at) => at % n === i - 1).map((file) => {
      const [, pack] = file.split('/');
      const ran = spawnSync(process.execPath, ['--test', '--test-force-exit', '--test-concurrency=1', '--test-reporter=tap', file.split('/').slice(2).join('/')], { cwd: join(ROOT, 'packages', pack), env, encoding: 'utf8', timeout: 20 * 60_000, maxBuffer: 256 << 20 });
      const one = read(file, ran.stdout ?? '', ran.status);
      console.log(`${file}: ${one.passed} passed, ${one.skipped} skipped, ${one.failed.length} failed, ${one.missing.length} without their program`);
      for (const name of one.missing) console.log(`its program was not there: ${name}`);
      if (one.failed.length) console.log(`${ran.stdout}\n${ran.stderr}`);
      return one;
    });
    writeFileSync(out, JSON.stringify(results));
    process.exitCode = results.some((one) => one.failed.length || one.missing.length || !(one.passed + one.skipped)) ? 1 : 0;
  } else if (what === 'report') {
    const [dir, n, flag] = args;
    const run = process.env.RUN_URL;
    const results = Array.from({ length: Number(n) }, (_, at) => join(dir, `real-programs-${at + 1}.json`)).filter(existsSync).flatMap((path) => JSON.parse(readFileSync(path, 'utf8')));
    const { broken, title, table } = summarize(results, files(), run);
    if (flag === '--issue') {
      const gh = (words) => execFileSync('gh', words, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
      for (const words of issuePlan({ broken, title, open: JSON.parse(gh(LIST_ISSUES)), body: table, run })) console.log(gh(words).trim() || `gh ${words.slice(0, 3).join(' ')}`);
    } else if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, table);
    else process.stdout.write(table);
  } else throw new Error('usage: real-programs.mjs run <data> <out.json> <i>/<n> | report <dir> <n> [--issue]');
}
