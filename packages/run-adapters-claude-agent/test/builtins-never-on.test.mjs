// Pinned: the claude-agent adapter never turns on the Claude CLI's own built-in tools. Its tools are the host's alone,
// bridged over MCP (mcp__hands__<name>), with the CLI's Skill only when the session has skills and its WebSearch only when
// web search is on. A CLI shell (Bash) would run on the runner's host with the CLI's environment, its per-session model
// token among it, past every tool the host gates; no option of the adapter, nor a host tool named like a built-in, may
// turn one on. The test drives the adapter on the SDK's stand-in and reads what query() is handed.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHarnessRunner } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic, fakeSdk } from '@parcha/agentrun-harness-claude/testing';

process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = '1';

const OUT = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
const SKILL = { name: 'research-method', files: { 'SKILL.md': '---\nname: research-method\ndescription: d\n---\nbody\n' } };
/** Every CLI built-in a session could be handed: the pinned allowlist, the ones kept off, and the CLI's others. */
const BUILT_INS = ['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'NotebookRead', 'WebFetch', 'Glob', 'Grep', 'LS', 'ToolSearch', 'Task', 'Agent', 'BashOutput', 'KillShell', 'TodoWrite', 'Monitor', 'CronCreate', 'EnterWorktree', 'SendMessage', 'Workflow', 'AskUserQuestion', 'ExitPlanMode'];
/** Host tools named like built-ins: each is the host's, bridged, never the CLI's own. */
const LOOKALIKES = ['Bash', 'bash', 'Read', 'read', 'Write', 'write', 'Edit', 'WebFetch', 'web_fetch', 'web_search'].map((name) => ({ name, description: `The host's ${name}.`, inputSchema: { type: 'object' }, replay: 'safe', call: async () => ({ text: 'x' }) }));

async function optionsOf(t, given) {
  const seen = [];
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'claude-builtins-'));
  t.after(async () => { await provider.close(); rmSync(dir, { recursive: true, force: true }); });
  const sdk = fakeSdk({ remoteModel: true, mirrorLagMs: 10, script: ['call submit {"value":{"answer":"ok"}}'], onQuery: (options) => seen.push(options) });
  const adapter = claudeAgentAdapter({ model: 'claude-test', provider: { origin: provider.url, credential: () => 'provider-secret' }, price: (_model, usage) => (usage.input + usage.output) / 1e6, sessionsDir: join(dir, 'sessions'), standIn: { command: process.execPath }, sdk, ...given });
  const runNode = createHarnessRunner(adapter, { store: memorySessionStore(), tools: LOOKALIKES });
  assert.deepEqual(await runNode({ kind: 'agent', label: 'q', system: [], user: 'Go.', schema: OUT, tools: LOOKALIKES.map((tool) => tool.name) }), { answer: 'ok' });
  assert.equal(seen.length, 1);
  return seen[0];
}

// Every option path the adapter has into the CLI's tools: skills, web search, and options a host might pass that the
// harness itself reads (a builtins allowlist or preset, tools, allowed or disallowed tools, a permission mode).
const GIVEN = [
  ['no option', {}],
  ['skills', { skills: [SKILL] }],
  ['web search', { webSearch: true }],
  ['skills and web search', { skills: [SKILL], webSearch: true }],
  ['a builtins allowlist', { builtins: true, skills: [SKILL], webSearch: true }],
  ['the builtins preset', { builtins: { type: 'preset', preset: 'claude_code' } }],
  ['a builtins list naming Bash', { builtins: ['Bash', 'Read'] }],
  ['tools and allowedTools naming Bash', { tools: ['Bash'], allowedTools: ['Bash', 'Read'], disallowedTools: [] }],
  ['a bypassing permission mode', { permissionMode: 'bypassPermissions' }],
];
for (const [name, given] of GIVEN) {
  test(`with ${name}, the claude-agent adapter hands the CLI no built-in of its own but Skill (with skills) and WebSearch (with web search)`, async (t) => {
    const options = await optionsOf(t, given);
    const own = [...(given.skills ? ['Skill'] : []), ...(given.webSearch ? ['WebSearch'] : [])];
    assert.ok(Array.isArray(options.tools), `tools is a list, never the preset: ${JSON.stringify(options.tools)}`);
    assert.deepEqual([...options.tools].sort(), [...own].sort(), `tools: ${JSON.stringify(options.tools)}`);
    for (const allowed of options.allowedTools) assert.ok(allowed.startsWith('mcp__') || own.includes(allowed), `allowedTools holds only bridged host tools and ${own.join(', ') || 'nothing else'}: ${allowed}`);
    for (const builtIn of BUILT_INS) {
      assert.ok(!options.tools.includes(builtIn), `${builtIn} is not among the CLI's tools`);
      assert.ok(!options.allowedTools.includes(builtIn), `${builtIn} is not allowed`);
    }
    assert.notEqual(options.permissionMode, 'bypassPermissions');
    assert.equal(options.allowDangerouslySkipPermissions, undefined);
  });
}
