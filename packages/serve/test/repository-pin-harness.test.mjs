import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callsOf, HARNESSES, harnessSetup } from './fixtures/mcp-harness-setup.mjs';
import { agent, follow, whenFree } from './support.mjs';

const operation = 'GITHUB_GET_REPOSITORY_CONTENT', name = `mcp:fake/${operation}`;
const schema = { type: 'object', required: ['owner', 'repo', 'path'], properties: Object.fromEntries(['owner', 'repo', 'path', 'ref'].map(key => [key, { type: 'string' }])) };
for (const harness of HARNESSES) test(`${harness}: repository pins reach the connector only for the selected commit and a safe relative path`, { timeout: 180_000 }, async t => {
  const received = [];
  const s = await harnessSetup(t, harness, undefined, { tools: { [operation]: { description: 'Read repository content.', input: schema, run: args => { received.push(structuredClone(args)); return { content: [{ type: 'text', text: JSON.stringify(args) }] }; } } } });
  const scope = { owner: 'acme', repo: 'widgets', ref: 'a'.repeat(40) };
  const made = await whenFree(() => s.api('POST', '/agents', agent(`repo-${harness}`, { harness, tools: [name], approvals: 'never', tool_settings: { [name]: { permission: 'allow', pin: { ...scope, path: { relative_path: true } } } } })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = async args => {
    const start = await whenFree(() => s.api('POST', `/agents/repo-${harness}/runs`, { input: { content: s.prompt(operation, args) } }));
    assert.equal(start.status, 202, JSON.stringify(start.body));
    const result = await follow(s.api, start.body.run_id, ['completed', 'failed', 'input_required'], { deadlineMs: 120_000 });
    assert.equal(result.last.status, 'completed', JSON.stringify(result.last));
  };
  for (const change of [{ owner: 'other' }, { repo: 'private' }, { ref: 'main' }, { path: '../private' }, { path: 'x%2f..%2fprivate' }, { url: 'https://other.invalid' }]) {
    await run({ ...scope, path: '', ...change });
    assert.equal(callsOf(s.fake, operation).length, 0, JSON.stringify(change));
  }
  for (const path of ['', 'src/main.ts']) await run({ ...scope, path });
  const calls = callsOf(s.fake, operation);
  assert.equal(calls.length, 2);
  assert.deepEqual(received, [{ ...scope, path: '' }, { ...scope, path: 'src/main.ts' }]);
});
