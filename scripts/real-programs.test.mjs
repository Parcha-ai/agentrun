import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import test from 'node:test';
import { parse } from 'yaml';
import { files, issuePlan, outside, read, summarize } from './real-programs.mjs';

const workflow = parse(readFileSync(new URL('../.github/workflows/real-programs-daily.yml', import.meta.url), 'utf8'));
const run = 'https://github.com/Parcha-ai/agentrun/actions/runs/1';
const FILE = 'packages/run-adapters-acp/test/grok-binary.test.mjs';
const good = { file: FILE, passed: 3, skipped: 1, failed: [], missing: [] };

test('every file whose rows read a program is in the daily run, and a file that reads none is not', () => {
  const all = files();
  for (const name of ['run-adapters-acp/test/grok-binary', 'run-adapters-acp/test/muse-binary', 'run-adapters-acp/test/agy-binary', 'run-adapters-acp/test/goose-binary', 'serve/test/harness-grok', 'serve/test/tool-keys']) assert.ok(all.includes(`packages/${name}.test.mjs`), name);
  assert.ok(!all.includes('packages/run-adapters-codex/test/attach.test.mjs'));
});

test('a file counts its own rows, and is red for one that failed, one whose program was not there, and an end with no row', () => {
  const tap = ['TAP version 13', 'ok 1 - a', '    ok 1 - inside', 'ok 2 - b # SKIP AGENTRUN_TEST_SILENT=1 runs it', 'not ok 3 - c', 'ok 4 - d # SKIP Muse is not installed here'].join('\n');
  assert.deepEqual(read(FILE, tap, 1), { file: FILE, passed: 1, skipped: 2, failed: ['c'], missing: ['d'] });
  assert.deepEqual(read(FILE, 'ok 1 - a', 0), { file: FILE, passed: 1, skipped: 0, failed: [], missing: [] });
  assert.deepEqual(read(FILE, '', null).failed, ['the file ended with no status: it was cut']);
});

test('the table names files and counts, never a row; a file with no result is red too, and all green has no title', () => {
  const green = summarize([good], [FILE], run);
  assert.deepEqual([green.broken, green.title], [[], undefined]);
  assert.ok(green.table.includes(`| ${FILE} | 3 | 1 | 0 | 0 |`) && green.table.includes(run));
  const other = 'packages/serve/test/harness-muse.test.mjs';
  const red = summarize([{ ...good, failed: ['a turn'], missing: ['a stop'] }], [FILE, other], run);
  assert.deepEqual(red.broken, ['grok-binary', 'harness-muse']);
  assert.equal(red.title, 'real programs: grok-binary, harness-muse broke');
  assert.ok(red.table.includes(`| ${FILE} | 3 | 1 | 1 | 1 |`) && red.table.includes(`| ${other} | 0 | 0 | 1 | 0 |`), red.table);
  assert.doesNotMatch(red.table, /a turn|a stop/, 'a row says what holds: its name stays in the log');
});

test('an address that answers is said to answer, so the rows are refused there', async (t) => {
  const server = createServer().listen(0, 'localhost');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const { address, port } = server.address();
  assert.equal(await outside(address, port), 'an answer');
});

test('a red run opens one issue or updates it, and a green one closes it', () => {
  const red = summarize([], [FILE], run);
  const plan = (open, { broken, title, table } = red) => issuePlan({ broken, title, open, body: table, run }).map((words) => words.slice(0, 3));
  assert.deepEqual(plan([]), [['issue', 'create', '--title']]);
  assert.deepEqual(plan([{ number: 7, title: red.title }]), [['issue', 'edit', '7'], ['issue', 'comment', '7']]);
  assert.deepEqual(plan([{ number: 7, title: red.title }, { number: 8, title: 'ways in: npx broke' }], summarize([good], [FILE], run)), [['issue', 'close', '7']]);
});

test('the rows run with no secret and a read-only token; the report alone writes issues, for main alone, and waits for every share', () => {
  assert.ok(workflow.on.schedule?.[0]?.cron);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.jobs.rows.permissions, undefined);
  assert.ok(!/secrets\./.test(JSON.stringify(workflow)));
  const { report, rows } = workflow.jobs;
  assert.equal(rows.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@')).with.overwrite, true, 'a share run again replaces its result');
  assert.deepEqual([report.needs, report.if, report.permissions], [['rows'], 'always()', { contents: 'read', issues: 'write' }]);
  const steps = report.steps.filter((step) => / report /.test(step.run ?? ''));
  assert.ok(steps.every((step) => step.run.includes(`report "$RUNNER_TEMP/results" ${rows.strategy.matrix.share.length}`)));
  assert.equal(steps.find((step) => step.run.endsWith('--issue')).if, "github.ref == 'refs/heads/main'");
});
