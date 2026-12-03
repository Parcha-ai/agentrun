// A host that runs each run in a process of its own checks the CLI once (claudeAgentCliVouch: its sha256 against the pin,
// then `claude --version`), while the CLI stays the same file, and hands the run's process its pass, which that process
// keeps (keepClaudeAgentCliVouch) in place of a read and a `--version` of its own. A CLI replaced since is checked again;
// a CLI that fails its check is vouched for by no one, and each process then refuses it as it always has; where no sha256
// is pinned, `--version` is the only check, and each process runs it itself.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as claude from '@parcha/agentrun-harness-claude';

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-vouch-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const VERSION = '2.1.286';

/** A CLI at `name` that counts each run in `<name>.runs` and says `say` (or exits 3 when `fails`). */
function cli(name, { say = `${VERSION} (Claude Code)`, fails = false } = {}) {
  const path = join(ROOT, name);
  const runs = `${path}.runs`;
  writeFileSync(runs, '');
  const text = `#!/bin/sh\necho run >> '${runs}'\n${fails ? 'exit 3' : `echo "${say}"`}\n`;
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return { path, text, runs: () => readFileSync(runs, 'utf8').split('\n').filter(Boolean).length, pins: { sha256: createHash('sha256').update(text).digest('hex'), version: VERSION } };
}

/** The same bytes put in place of the CLI at `path` (a new file renamed over it: another inode). */
function replace(path, text) {
  writeFileSync(`${path}.next`, text);
  chmodSync(`${path}.next`, 0o755);
  renameSync(`${path}.next`, path);
}

const CHILD = `
const [path, vouchText, pinsText] = process.argv.slice(1);
const claude = await import('@parcha/agentrun-harness-claude');
const pins = JSON.parse(pinsText);
const vouch = JSON.parse(vouchText);
const kept = vouch === null ? false : claude.keepClaudeAgentCliVouch(path, vouch, pins);
const result = await claude.verifyClaudeAgentCliAsync(path, pins);
const again = claude.verifyClaudeAgentCli(path, pins);
console.log(JSON.stringify({ kept, result: result instanceof Error ? { error: result.name, pin: result.pin, message: result.message } : result, again: again instanceof Error ? { error: again.name } : again }));
`;

/** What a run's own process (a fresh one) makes of the CLI at `path` handed `vouch` (none: no pass). */
function runProcess(path, vouch, pins) {
  // The pass as JSON: it holds NUL separators, which an argument can't.
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD, path, JSON.stringify(vouch ?? null), JSON.stringify(pins)], { cwd: new URL('..', import.meta.url), env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split('\n').at(-1));
}

test("the host checks the CLI once while it is the same file, and again once it is replaced (another inode)", async () => {
  const one = cli('once');
  const first = await claude.claudeAgentCliVouch(one.path, one.pins);
  assert.equal(typeof first, 'string');
  assert.equal(one.runs(), 1, 'its --version ran once');
  assert.equal(await claude.claudeAgentCliVouch(one.path, one.pins), first, 'the same pass, unchanged file');
  assert.equal(one.runs(), 1, 'and --version ran no more');
  replace(one.path, one.text);
  const second = await claude.claudeAgentCliVouch(one.path, one.pins);
  assert.equal(typeof second, 'string');
  assert.notEqual(second, first, 'a new inode is another pass');
  assert.equal(one.runs(), 2, 'the replaced CLI ran --version again');
});

test("a run's process keeps the host's pass of the CLI: no --version and no read of its own; a pass of a CLI replaced since is not kept, and the process checks it itself", async () => {
  const one = cli('kept');
  const vouch = await claude.claudeAgentCliVouch(one.path, one.pins);
  assert.equal(one.runs(), 1);
  const seen = runProcess(one.path, vouch, one.pins);
  assert.deepEqual(seen, { kept: true, result: { path: one.path }, again: { path: one.path } });
  assert.equal(one.runs(), 1, "the run's process ran no --version");
  replace(one.path, one.text);
  const stale = runProcess(one.path, vouch, one.pins);
  assert.equal(stale.kept, false, 'a pass of the file it replaced is not kept');
  assert.deepEqual(stale.result, { path: one.path }, 'checked here, it passes');
  assert.equal(one.runs(), 2, 'with a --version of its own');
});

test("a CLI that fails --version at the host's check is vouched for by no one, and a run's process refuses it in the words it always has", async () => {
  const bad = cli('fails', { fails: true });
  const vouch = await claude.claudeAgentCliVouch(bad.path, bad.pins);
  assert.equal(vouch, undefined);
  assert.equal(bad.runs(), 1, 'the host ran its --version');
  const seen = runProcess(bad.path, vouch, bad.pins);
  assert.equal(seen.result.error, 'ClaudeAgentPinMismatch');
  assert.equal(seen.result.pin, 'cli_version');
  assert.match(seen.result.message, new RegExp(`^agentrun-harness-claude: the Claude Agent CLI at ${bad.path} is not the pinned build: its cli version is unreadable \\([\\s\\S]*\\), not ${VERSION.replaceAll('.', '\\.')}$`));
  assert.equal(seen.again.error, 'ClaudeAgentPinMismatch', "the adapter's own check refuses it too");
  // A pass that names the failing CLI as it is now is not kept either: the host never handed one, and a forged one is
  // not a check that passed here.
  const wrong = cli('wrong-version', { say: '0.0.1 (Claude Code)' });
  assert.equal(await claude.claudeAgentCliVouch(wrong.path, wrong.pins), undefined, 'another version is no pass');
});

test("a process finds its platform once: the diagnostic report that tells glibc from musl is taken at most once, however often a claim asks", () => {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
let reports = 0;
const take = process.report.getReport.bind(process.report);
process.report.getReport = (...args) => (reports++, take(...args));
const claude = await import('@parcha/agentrun-harness-claude');
const seen = [claude.claudeAgentPlatform(), claude.claudeAgentPlatform(), claude.claudeAgentPlatform()];
console.log(JSON.stringify({ seen, reports }));
`], { cwd: new URL('..', import.meta.url), env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const { seen, reports } = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.equal(new Set(seen).size, 1, 'the same platform each time');
  assert.equal(seen[0], process.platform === 'linux' ? (process.report.getReport().header.glibcVersionRuntime ? `linux-${process.arch}` : `linux-${process.arch}-musl`) : `${process.platform}-${process.arch}`);
  assert.ok(reports <= 1, `the report was taken ${reports} times`);
});

test("with no sha256 pinned for the platform, the host vouches for nothing and each process runs --version itself", async () => {
  const one = cli('unpinned');
  const pins = { version: VERSION };
  assert.equal(await claude.claudeAgentCliVouch(one.path, pins), undefined);
  assert.equal(one.runs(), 0, 'the host ran nothing to vouch with');
  const seen = runProcess(one.path, 'any-pass', pins);
  assert.equal(seen.kept, false);
  assert.deepEqual(seen.result, { path: one.path });
  assert.equal(one.runs(), 1, "the run's process ran --version");
});
