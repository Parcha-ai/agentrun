// The Claude Agent SDK and its CLI are the host's (an optional peer dependency): the adapter checks them against its pins
// when it is made, and refuses a mismatch with a typed error a host maps to the run's failure line.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { CLAUDE_AGENT_CLI_VERSION, CLAUDE_AGENT_PACKAGE, CLAUDE_AGENT_SDK_INSTALL, CLAUDE_AGENT_SDK_VERSION, ClaudeAgentNotInstalled, ClaudeAgentPinMismatch, claudeAgentAdapter, claudeAgentExecutable, verifyClaudeAgent, verifyClaudeAgentCli, verifyClaudeAgentCliAsync } from '@parcha/agentrun-harness-claude';
import { fakeSdk } from '@parcha/agentrun-harness-claude/testing';
import { sandboxSpawn } from '../dist/spawn.js';
import { importerOf, lockedVersions, parseKey, readLock } from '../../../scripts/pnpm-lock.mjs';

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-pins-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
/** An executable that says `version` when asked. */
function cli(name, version) {
  const path = join(ROOT, name);
  writeFileSync(path, `#!/bin/sh\necho "${version}"\n`);
  chmodSync(path, 0o755);
  return { path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
}
const mismatch = (pin, expected, found) => (e) => e instanceof ClaudeAgentPinMismatch && e.code === 'CLAUDE_AGENT_PIN_MISMATCH' && e.pin === pin && e.expected === expected && e.found === found;

test('the pins are the production deployment\'s: SDK 0.3.355, whose CLI is 2.1.355', () => {
  assert.deepEqual([CLAUDE_AGENT_SDK_VERSION, CLAUDE_AGENT_CLI_VERSION], ['0.3.355', '2.1.355']);
});

// The install line names the constant, a consumer's npm resolves the peer pin, and this repository's tests (CI's real-CLI
// suites among them) run the dev pin: a drift in any one means the CLI tested is not the CLI installed.
test('the SDK pin is one version everywhere: the constant, the peer and dev pins, and the lock', () => {
  const sdk = '@anthropic-ai/claude-agent-sdk';
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = readLock(fileURLToPath(new URL('../../../', import.meta.url)));
  const workspace = importerOf(lock, 'packages/run-adapters-claude-agent');
  const installed = lockedVersions(lock, sdk);
  assert.ok(installed.length > 0, `the lock resolves ${sdk}`);
  const found = {
    peer: manifest.peerDependencies[sdk],
    dev: manifest.devDependencies[sdk],
    lockDev: workspace.devDependencies[sdk].specifier,
    lockDevResolved: parseKey(`${sdk}@${workspace.devDependencies[sdk].version}`).version,
    ...Object.fromEntries(installed.map((version) => [`${sdk}@${version}`, version])),
  };
  assert.deepEqual(found, Object.fromEntries(Object.keys(found).map((key) => [key, CLAUDE_AGENT_SDK_VERSION])));
});

test("a CLI whose sha256 is not the pinned build's is refused, typed, with the pin, what was expected and what was found", () => {
  const other = cli('other', '2.1.355 (stand-in)');
  const result = verifyClaudeAgentCli(other.path, { sha256: 'f'.repeat(64), version: '2.1.355' });
  assert.ok(mismatch('cli_sha256', 'f'.repeat(64), other.sha256)(result), String(result));
  assert.equal(result.path, other.path);
});

/** A `mib` MiB CLI that says `out` when asked its version: its script, then zeros the shell never reaches (a
 *  sparse file), with its sha256, hashed here a chunk at a time. */
function large(name, out, mib) {
  const path = join(ROOT, name);
  writeFileSync(path, `#!/bin/sh\necho "${out}"\nexit 0\n`);
  truncateSync(path, mib * 2 ** 20);
  chmodSync(path, 0o755);
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const chunk = Buffer.alloc(2 ** 20);
  for (let n; (n = readSync(fd, chunk)) > 0; ) hash.update(chunk.subarray(0, n));
  closeSync(fd);
  return { path, sha256: hash.digest('hex') };
}

test("a CLI is hashed a chunk at a time, never read whole: checking a 128 MiB one leaves the process's peak memory where it was", () => {
  const big = large('large', '2.1.355 (stand-in)', 128);
  const before = process.resourceUsage().maxRSS;
  assert.deepEqual(verifyClaudeAgentCli(big.path, { sha256: big.sha256, version: '2.1.355' }), { path: big.path });
  const grown = (process.resourceUsage().maxRSS - before) / 1024;
  assert.ok(grown < 32, `checking a 128 MiB CLI raised the peak by ${Math.round(grown)} MiB`);
});

test('a CLI is checked once per identity in a process: the same file answers again at once; touched, it is checked again', () => {
  const asked = join(ROOT, 'asked');
  const path = join(ROOT, 'counted');
  writeFileSync(path, `#!/bin/sh\necho x >> "${asked}"\necho "2.1.355 (stand-in)"\n`);
  chmodSync(path, 0o755);
  const pins = { sha256: createHash('sha256').update(readFileSync(path)).digest('hex'), version: '2.1.355' };
  const checks = () => (existsSync(asked) ? readFileSync(asked, 'utf8').split('\n').filter(Boolean).length : 0);
  assert.deepEqual(verifyClaudeAgentCli(path, pins), { path });
  assert.deepEqual(verifyClaudeAgentCli(path, pins), { path });
  assert.equal(checks(), 1, 'the same CLI, asked its version once');
  const later = new Date(Date.now() + 5_000);
  utimesSync(path, later, later);
  assert.deepEqual(verifyClaudeAgentCli(path, pins), { path });
  assert.equal(checks(), 2, 'touched: checked again');
  assert.ok(mismatch('cli_version', '2.1.999', '2.1.355')(verifyClaudeAgentCli(path, { ...pins, version: '2.1.999' })), 'other pins: checked against them');
  assert.ok(mismatch('cli_version', '2.1.999', '2.1.355')(verifyClaudeAgentCli(path, { ...pins, version: '2.1.999' })), 'a refusal is never kept');
  assert.equal(checks(), 4);
});

test("the host's check hands its event loop back while the CLI answers --version, and the adapter's own check then answers from it", async () => {
  // The CLI answers only once this process has run a callback it queued after starting the check: a check that held the
  // event loop (a synchronous --version) never lets that callback run, and the CLI gives up after 5 s with an unpinned
  // version. A server ran that check in its event loop, so every request and open store transaction waited on it.
  const go = join(ROOT, 'go');
  const asked = join(ROOT, 'asked-free');
  const path = join(ROOT, 'waits');
  writeFileSync(path, `#!/bin/sh\necho x >> "${asked}"\ni=0\nwhile [ ! -e "${go}" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done\nif [ -e "${go}" ]; then echo "2.1.355 (stand-in)"; else echo "2.1.0 (held)"; fi\n`);
  chmodSync(path, 0o755);
  const pins = { sha256: createHash('sha256').update(readFileSync(path)).digest('hex'), version: '2.1.355' };
  const checked = verifyClaudeAgentCliAsync(path, pins);
  // Released only once the binary has started (its first line writes `asked`): a check that ran --version synchronously
  // would hold this interval back until the binary gave up, so only an awaited --version passes.
  const release = setInterval(() => { if (existsSync(asked)) { clearInterval(release); writeFileSync(go, ''); } }, 10);
  assert.deepEqual(await checked, { path });
  assert.deepEqual(verifyClaudeAgentCli(path, pins), { path }, "the adapter's check: answered from the host's");
  assert.equal(readFileSync(asked, 'utf8').split('\n').filter(Boolean).length, 1, 'the CLI was asked its version once');
  assert.ok(mismatch('cli_version', '2.1.999', '2.1.355')(await verifyClaudeAgentCliAsync(path, { ...pins, version: '2.1.999' })), 'a refusal, the same as the synchronous check gives');
});

test("a CLI that is not the pinned version is refused, typed; the pinned one passes", () => {
  const wrong = cli('wrong', '2.1.999 (stand-in)');
  assert.ok(mismatch('cli_version', '2.1.355', '2.1.999')(verifyClaudeAgentCli(wrong.path, { sha256: wrong.sha256, version: '2.1.355' })));
  const right = cli('right', '2.1.355 (stand-in)');
  assert.deepEqual(verifyClaudeAgentCli(right.path, { sha256: right.sha256, version: '2.1.355' }), { path: right.path });
});

test('an injected SDK that is not the pinned release is refused, typed, before anything else is checked', () => {
  assert.throws(() => verifyClaudeAgent({ sdk: fakeSdk(), sdkVersion: '0.3.296', cliPath: join(ROOT, 'none') }), mismatch('sdk_version', '0.3.355', '0.3.296'));
});

test('no SDK, no MCP library or no CLI is "Claude Agent SDK not installed", typed, in one line that ends with the exact install line', () => {
  const LINE = 'npm install --save-exact @anthropic-ai/claude-agent-sdk@0.3.355';
  assert.equal(CLAUDE_AGENT_SDK_INSTALL, LINE);
  assert.equal(CLAUDE_AGENT_PACKAGE, '@parcha/agentrun-harness-claude');
  const withLine = (e) => e instanceof ClaudeAgentNotInstalled && e.code === 'CLAUDE_AGENT_NOT_INSTALLED' && e.install === LINE
    && e.message.startsWith('Claude Agent SDK not installed: ') && e.message.endsWith(`; install it with: ${LINE}`) && !/\n/.test(e.message);
  // No SDK beside the adapter.
  assert.throws(() => verifyClaudeAgent({}, () => undefined), (e) => withLine(e) && e.message.includes(`@anthropic-ai/claude-agent-sdk 0.3.355 is not installed beside ${CLAUDE_AGENT_PACKAGE}`));
  // The SDK, but not the MCP library it brings as a peer (installing the SDK with npm installs it).
  assert.throws(() => verifyClaudeAgent({ sdk: fakeSdk(), sdkVersion: '0.3.355' }, (name) => (name === '@modelcontextprotocol/sdk' ? undefined : '0.3.355')), (e) => withLine(e) && /@modelcontextprotocol\/sdk/.test(e.message));
  // The SDK, but no CLI of its platform packages.
  const none = verifyClaudeAgentCli(undefined);
  assert.ok(withLine(none) && /CLI/.test(none.message), none.message);
  // A cliPath the host gave that holds nothing: the host's path to fix, so no install line.
  assert.throws(() => verifyClaudeAgent({ sdk: fakeSdk(), sdkVersion: '0.3.355', cliPath: join(ROOT, 'missing') }), (e) => e instanceof ClaudeAgentNotInstalled && e.message === `Claude Agent SDK not installed: no CLI at ${join(ROOT, 'missing')}` && e.install === undefined);
});

test('making the adapter checks the pins, so a mismatch is thrown to the host before any run', () => {
  const wrong = cli('made', '2.1.999 (stand-in)');
  assert.throws(() => claudeAgentAdapter({ model: 'm', provider: { origin: 'https://x.invalid', credential: () => 'k' }, sdk: fakeSdk(), sdkVersion: '0.3.355', cliPath: wrong.path }), (e) => e instanceof ClaudeAgentPinMismatch);
  // A stand-in CLI is for a test runner that asked for one.
  assert.equal(process.env.AGENTRUN_CLAUDE_AGENT_STANDIN, undefined);
  assert.throws(() => claudeAgentAdapter({ model: 'm', provider: { origin: 'https://x.invalid', credential: () => 'k' }, sdk: fakeSdk(), standIn: { command: process.execPath } }), /tests only/);
});

test('an SDK whose own spawn marker says another release starts no CLI: the spawn is refused, typed', async () => {
  const errors = [];
  let started = 0;
  const machine = { root: ROOT, start: () => { started += 1; throw new Error('started'); } };
  const spawn = sandboxSpawn({ machine, executable: '/pinned/claude', env: { HOME: '/h' }, signal: new AbortController().signal, onError: (e) => errors.push(e) });
  const proc = spawn({ command: '/pinned/claude', args: [], env: { HOME: '/h', CLAUDE_AGENT_SDK_VERSION: '0.3.296' }, signal: new AbortController().signal });
  const failed = await new Promise((resolve) => proc.once('error', resolve));
  assert.equal(started, 0);
  assert.ok(mismatch('sdk_version', '0.3.355', '0.3.296')(failed));
  assert.ok(mismatch('sdk_version', '0.3.355', '0.3.296')(errors[0]));
});

test('the installed SDK and its pinned CLI pass', { skip: !claudeAgentExecutable() && 'no pinned CLI installed here' }, () => {
  const { cliPath } = verifyClaudeAgent({});
  assert.equal(cliPath, claudeAgentExecutable());
});

test('an injected SDK with no MCP library beside the adapter is refused when the adapter is made, typed, before any turn', () => {
  const noMcp = (name) => (name === '@modelcontextprotocol/sdk' ? undefined : '0.3.355');
  assert.throws(() => verifyClaudeAgent({ sdk: fakeSdk(), sdkVersion: '0.3.355', cliPath: join(ROOT, 'none') }, noMcp), (e) => e instanceof ClaudeAgentNotInstalled && /@modelcontextprotocol\/sdk/.test(e.detail));
});

test("the pinned CLI is found beside the adapter's install, whatever the process's working directory", { skip: !claudeAgentExecutable() && 'the pinned CLI is not installed here' }, () => {
  const elsewhere = mkdtempSync(join(tmpdir(), 'agentrun-cwd-'));
  try {
    const url = new URL('../dist/binary.js', import.meta.url).href;
    const found = execFileSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(url)}); process.stdout.write(m.findClaudeExecutable() ?? '')`], { cwd: elsewhere, encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.equal(found, claudeAgentExecutable(), 'the same binary from a directory with no node_modules');
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

// A login handed as its token alone (login.ts ClaudeLoginToken) stands on the SDK asking its host for the token: query()
// takes a getOAuthToken callback and answers the CLI's oauth_token_refresh ask with what it gives. The CLI here is a
// script that asks once and writes down the answer. What the CLI does with a token is in test/login-renewal.test.mjs.
for (const [name, given] of [["the host's token", 'not-a-secret-host-token'], ['none', null]]) {
  test(`the pinned SDK answers the CLI's oauth_token_refresh ask through getOAuthToken, with ${name}`, { skip: !claudeAgentExecutable() && 'the pinned SDK is not installed here', timeout: 30_000 }, async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const root = mkdtempSync(join(ROOT, 'asks-'));
    const [script, answered] = [join(root, 'cli.mjs'), join(root, 'answered.json')];
    writeFileSync(script, `import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
send({ type: 'control_request', request_id: 'ask-1', request: { subtype: 'oauth_token_refresh' } });
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.type === 'control_request') send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
  if (m.type === 'control_response' && m.response.request_id === 'ask-1') { writeFileSync(${JSON.stringify(answered)}, JSON.stringify(m.response)); process.exit(0); }
}
`);
    let asks = 0;
    const q = query({ prompt: 'hi', options: { pathToClaudeCodeExecutable: script, cwd: root, settingSources: [], env: { PATH: process.env.PATH, HOME: root }, getOAuthToken: async ({ signal }) => { asks += 1; assert.ok(signal instanceof AbortSignal); return given; } } });
    try { for await (const _ of q); } catch { /* the script ends with no result */ }
    assert.equal(asks, 1);
    assert.deepEqual(JSON.parse(readFileSync(answered, 'utf8')), { subtype: 'success', request_id: 'ask-1', response: { accessToken: given } });
  });
}
