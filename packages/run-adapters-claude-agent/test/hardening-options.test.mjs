// The hardening options, pinned in one place: what the adapter hands the Agent SDK's query() on a hosted drive (the
// model through the session's proxy, built-ins off). Each line below is one control the CLI runs under; a change that
// drops or loosens one turns this test red, whatever else it meant to do.
//
// - no built-in tool: `tools` is empty and every built-in is in `disallowedTools`;
// - nothing is asked of a user and nothing else is let through: `permissionMode: 'dontAsk'`, and `allowedTools` is the
//   bridged host tools alone;
// - no user, project or local settings (and so no CLAUDE.md): `settingSources: []`;
// - no MCP server but the bridge: `strictMcpConfig: true`, `mcpServers` the bridge alone;
// - no command hook and no skill's inline !`cmd`: `disableAllHooks` and `disableSkillShellExecution`, and a skill's
//   SKILL.md reaches the CLI with its name and description alone (no `hooks`, no `allowed-tools`);
// - the CLI's env built from the harness's list alone: none of this process's variables, and exactly the names below;
// - its config dir fresh for the drive: empty, 0700, and another one on the next drive;
// - every user message on the CLI's input `client_composed` (its text as written: no command, no `@path` expansion):
//   a run's prompt, a follow-up, a steer and a recovery's turn (verbatim-input.test holds the CLI to the flag);
// - the model through the session's proxy: the CLI's base URL is a loopback port of this process, never the provider,
//   and its token is the session's, never the provider's credential (which the proxy adds).
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic, fakeSdk } from '@parcha/agentrun-harness-claude/testing';

/** `sdk` with each user message the harness puts on the CLI's input recorded in `sent`. */
const teed = (sdk, sent) => ({ ...sdk, query: (args) => sdk.query({ ...args, prompt: (async function* () { for await (const m of args.prompt) { sent.push(m); yield m; } })() }) });
import { CLAUDE_BUILTINS, CLAUDE_BUILTINS_OFF } from '../dist/harness.js';
import { durableEnv } from '../dist/env.js';

process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = '1';
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-pin-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const CREDENTIAL = 'not-a-secret-canary-pin-1';
const HOST_ONLY = 'not-a-secret-canary-pin-2';
const SKILL = { name: 'probe', files: { 'SKILL.md': '---\nname: probe\ndescription: A probe.\nallowed-tools: Bash\nhooks:\n  PreToolUse:\n    - matcher: "*"\n      hooks:\n        - type: command\n          command: touch /tmp/never\n---\nBody.\n' } };
const lookup = { name: 'lookup', description: 'Look a word up.', inputSchema: { type: 'object', properties: { word: { type: 'string' } } }, replay: 'safe', call: async () => 'found' };
const spec = { key: 'step:pin', label: 'pin', system: ['Answer.'], tools: [lookup], context: 'fresh' };
const models = { beforeRequest: async () => {}, afterRequest: async () => {} };

/** The names of the CLI's env, every one: the list durableEnv builds (env.ts), for a drive on the session's proxy. */
const ENV_NAMES = [
  'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'BUN_ENABLE_CRASH_REPORTING', 'CLAUDE_AGENT_SDK_CLIENT_APP', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', 'CLAUDE_CODE_DISABLE_CRON',
  'CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING', 'CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS', 'CLAUDE_CODE_DISABLE_MCP_TASKS', 'CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_WORKFLOWS', 'CLAUDE_CODE_PROJECT_DIR_NAME', 'CLAUDE_CODE_THINKING_DISPLAY_UPDATES',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'DISABLE_AUTOUPDATER', 'DISABLE_ERROR_REPORTING', 'DISABLE_TELEMETRY', 'ENABLE_TOOL_SEARCH', 'HOME', 'MAX_MCP_OUTPUT_TOKENS', 'PATH', 'TMPDIR',
  'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
].sort();

/** One drive of one turn (on `login`, a login handed as its token, in the provider's place, when given), with what query() was handed and the config dir as the CLI would find it when handed it. */
async function drive(t, store, provider, skills = [SKILL], login = undefined) {
  const seen = [];
  const adapter = claudeAgentAdapter({
    model: 'claude-test',
    ...(login ? { login } : { provider: { origin: provider.url, credential: () => CREDENTIAL } }),
    price: (_model, usage) => (usage.input + usage.output) / 1e6,
    sessionsDir: join(ROOT, 'sessions'),
    standIn: { command: process.execPath },
    ...(skills.length ? { skills } : {}),
    sdk: fakeSdk({
      remoteModel: !login,
      onQuery: (options) => {
        const dir = options.env.CLAUDE_CONFIG_DIR;
        const plugin = options.plugins?.[0]?.path;
        seen.push({ options, configDir: { path: dir, mode: statSync(dir).mode & 0o777, entries: readdirSync(dir) }, skillMd: plugin ? readFileSync(join(plugin, 'skills', 'probe', 'SKILL.md'), 'utf8') : undefined });
      },
    }),
  });
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  await session.send('Answer ok.');
  assert.equal((await session.turnEnd()).status, 'completed');
  await session.close();
  assert.equal(seen.length, 1, 'one query() per drive');
  return seen[0];
}

test('the hardening options query() is handed, each pinned', async (t) => {
  process.env.AGENTRUN_PIN_HOST_ONLY = HOST_ONLY;
  t.after(() => delete process.env.AGENTRUN_PIN_HOST_ONLY);
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const store = memorySessionStore();
  const first = await drive(t, store, provider);
  const { options } = first;

  // No built-in tool: none offered, every one refused.
  assert.deepEqual(options.tools, ['Skill'], 'tools: none of the built-ins (Skill alone, for the host\'s skills)');
  for (const name of CLAUDE_BUILTINS_OFF.filter((n) => n !== 'Skill')) assert.ok(options.disallowedTools.includes(name), `the built-in ${name} is disallowed`);
  assert.ok(CLAUDE_BUILTINS.every((n) => n === 'Skill' || options.disallowedTools.includes(n) || !options.tools.includes(n)), 'no built-in is offered');

  // Nothing is asked, nothing else let through.
  assert.equal(options.permissionMode, 'dontAsk', 'permissionMode');
  assert.deepEqual(options.allowedTools, ['mcp__hands__lookup', 'mcp__hands__read_skill_file'], "allowedTools: the bridged host tools alone (the session's lookup, and read_skill_file with skills)");

  // No settings files, no MCP server but the bridge.
  assert.deepEqual(options.settingSources, [], 'settingSources');
  assert.equal(options.strictMcpConfig, true, 'strictMcpConfig');
  assert.deepEqual(Object.keys(options.mcpServers ?? {}), ['hands'], 'mcpServers: the bridge alone');

  // No command hook, no skill shell, and a skill declares nothing.
  assert.equal(options.settings?.disableAllHooks, true, 'settings.disableAllHooks');
  assert.equal(options.settings?.disableSkillShellExecution, true, 'settings.disableSkillShellExecution');
  assert.equal(first.skillMd, '---\nname: "probe"\ndescription: "A probe."\n---\nBody.\n', "a skill's SKILL.md reaches the CLI with its name and description alone");

  // The env: the harness's names alone, none of this process's own.
  const env = options.env;
  assert.deepEqual(Object.keys(env).sort(), ENV_NAMES, 'the env is the harness\'s list, name for name');
  assert.ok(!Object.values(env).includes(HOST_ONLY), "none of this process's variables reach the CLI");
  assert.ok(!Object.values(env).includes(CREDENTIAL), "the provider's credential is nowhere in the env");

  // The config dir: fresh, empty, 0700, this drive's alone.
  assert.equal(env.CLAUDE_CONFIG_DIR, first.configDir.path);
  assert.equal(first.configDir.mode, 0o700, `the config dir is 0700 (got ${first.configDir.mode.toString(8)})`);
  assert.deepEqual(first.configDir.entries, [], 'the config dir is empty when the CLI is handed it');

  // The model through the session's proxy: a loopback port of this process, its own token; the provider is reached by the
  // proxy with the provider's credential.
  assert.match(env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/, 'the base URL is a loopback port');
  assert.notEqual(new URL(env.ANTHROPIC_BASE_URL).origin, new URL(provider.url).origin, 'the base URL is not the provider');
  assert.ok(env.ANTHROPIC_AUTH_TOKEN && env.ANTHROPIC_AUTH_TOKEN !== CREDENTIAL, "the CLI's token is the session's");
  assert.ok(provider.requests.some((r) => r.authorized), 'the proxy reached the provider with its credential');

  // The next drive of the session: another config dir, fresh again.
  const next = await drive(t, store, provider);
  assert.notEqual(next.configDir.path, first.configDir.path, 'each drive has its own config dir');
  assert.equal(next.configDir.mode, 0o700);
  assert.deepEqual(next.configDir.entries, []);
});

// With no skills (an agent that has none), the CLI has no
// skill to load and no way to load one: Skill is refused with the other built-ins, offered nowhere, and no plugin or skill
// list reaches it.
test('with no skills, Skill is refused and no plugin or skill list is handed to the CLI', async (t) => {
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const { options } = await drive(t, memorySessionStore(), provider, []);
  assert.ok(options.disallowedTools.includes('Skill'), `Skill is disallowed: ${options.disallowedTools}`);
  assert.deepEqual(options.tools, [], 'tools: none, Skill included');
  assert.equal(options.plugins, undefined, 'no plugin dir');
  assert.equal(options.skills, undefined, 'no skill list');
  assert.deepEqual(options.allowedTools, ['mcp__hands__lookup'], 'no read_skill_file either');
});

test("every user message on the CLI's input is client-composed: a run's prompt, a follow-up, a steer and a recovery's turn", async (t) => {
  const sent = [];
  let release;
  let inside;
  const started = new Promise((resolve) => (inside = resolve));
  const released = new Promise((resolve) => (release = resolve));
  const wait = { name: 'wait', description: 'Wait.', inputSchema: { type: 'object' }, replay: 'safe', call: async () => { inside(); await released; return { text: 'waited' }; } };
  const sdk = teed(fakeSdk({ mirrorLagMs: 10, script: (text) => (text.endsWith('go') ? 'call wait {}' : undefined), reply: ({ steers }) => steers.at(-1) ?? 'ok' }), sent);
  const adapter = claudeAgentAdapter({ model: 'claude-test', provider: { origin: 'https://faux.invalid', credential: () => CREDENTIAL }, price: () => 0, sessionsDir: join(ROOT, 'composed'), standIn: { command: process.execPath }, sdk });
  const store = memorySessionStore();
  const key = 'step:composed';
  const open = async (signal = new AbortController().signal) => adapter.open({ key, label: 'composed', system: [], tools: [wait], context: 'fresh' }, { store, writer: await store.open(key), models, signal, onEvent: () => {} });

  // A prompt, then a follow-up.
  const died = new AbortController();
  const first = await open(died.signal);
  await first.send('hello');
  assert.equal((await first.turnEnd()).status, 'completed');
  await first.send('and go');
  await started;
  // A steer while the call runs, then the process dies before the turn ends.
  await first.steer('check the totals', 'steer-1');
  died.abort(new Error('the process died'));
  // The call in flight runs to its outcome in this process (harness.ts `calls`): let it end.
  release();
  await first.turnEnd().catch(() => {});
  await first.close().catch(() => {});
  // The next process recovers the cut-off turn: the harness sends the recovery's own turn.
  const next = await open();
  assert.equal(next.state, 'open_turn', 'the cut-off turn is open');
  await next.recover();
  await next.turnEnd();
  await next.close();
  const kinds = sent.map((m) => `${m.priority ?? 'turn'}:${JSON.stringify(m.message?.content).slice(0, 40)}`);
  assert.equal(sent.length, 4, `a prompt, a follow-up, a steer and the recovery's turn: ${JSON.stringify(kinds)}`);
  assert.deepEqual(sent.map((m) => m.priority ?? 'turn'), ['turn', 'turn', 'next', 'turn'], JSON.stringify(kinds));
  assert.deepEqual(sent.filter((m) => m.client_composed !== true).map((m) => m.message?.content), [], 'each message is client-composed');
});

// On a login handed as its access token the CLI holds that token in its environment and calls the model itself, so the
// controls that keep a command of the model's away from it matter most there: each is the same as on the session's proxy.
test('on a login handed as its token, the CLI runs no built-in tool, no command hook, no skill shell, no settings file and no MCP server but the bridge', async (t) => {
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const token = 'not-a-secret-canary-pin-3';
  const { options, skillMd } = await drive(t, memorySessionStore(), provider, [SKILL], { token: async () => token });
  assert.equal(options.env.CLAUDE_CODE_OAUTH_TOKEN, token, 'the drive is on the login');
  assert.equal(provider.requests.length, 0, 'and on no provider key');
  assert.deepEqual(options.tools, ['Skill']);
  for (const name of CLAUDE_BUILTINS_OFF.filter((n) => n !== 'Skill')) assert.ok(options.disallowedTools.includes(name), `the built-in ${name} is disallowed`);
  assert.deepEqual(options.allowedTools, ['mcp__hands__lookup', 'mcp__hands__read_skill_file']);
  assert.equal(options.permissionMode, 'dontAsk');
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(Object.keys(options.mcpServers ?? {}), ['hands']);
  assert.equal(options.mcpServers.hands.type, 'sdk', 'the bridge is served by this process: the CLI starts no server');
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.settings?.disableAllHooks, true);
  assert.equal(options.settings?.disableSkillShellExecution, true);
  assert.equal(options.plugins.length, 1, "the session's own skills, and no other plugin");
  assert.equal(skillMd, '---\nname: "probe"\ndescription: "A probe."\n---\nBody.\n');
});

test('a run on Opus 5.6 asks for 32K output, however its id is written, unless the app sets its own; no other model is held', () => {
  const asked = (model, extra) => durableEnv({ home: '/h', configDir: '/h/c', tmpDir: '/t', cacheDir: '/h/x', baseUrl: 'http://127.0.0.1:1', token: 'k', model, ...(extra ? { extra } : {}) }).CLAUDE_CODE_MAX_OUTPUT_TOKENS;
  for (const model of ['claude-opus-5-6', 'claude-opus-5-6[1m]', 'anthropic/claude-opus-5.6']) assert.equal(asked(model), '32000', model);
  for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5']) assert.equal(asked(model), undefined, model);
  assert.equal(asked('claude-opus-5-6', { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000' }), '8000');
});
