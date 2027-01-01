import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startAgent } from '../dist/host/agent.js';
import { startMcpServer } from '../dist/host/mcp.js';
import { scratch } from './helpers.mjs';

const whole = 'café 😀 \\ud800';
const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo' } };
for (const [label, text, expected] of [
  ['replace lone halves', `\ud800 / \udfff / ${'cut😀'.slice(0, 4)}`, '� / � / cut�'],
  ['preserve whole characters and literal escapes', whole, whole],
]) {
  for (const method of ['tools/list', 'tools/call']) {
    test(`MCP ${method} replies ${label}`, async (t) => {
      const tools = [{ name: 'echo', description: text, inputSchema: { type: 'object' } }];
      const server = await startMcpServer({ tools, key: 'k', call: async () => ({ text, isError: false }) });
      t.after(() => server.close());
      const response = await fetch(server.url, {
        method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
        body: JSON.stringify({ ...request, method }),
      });
      if (method === 'tools/list') {
        assert.equal((await response.json()).result.tools[0].description, expected);
      } else {
        const data = (await response.text()).split('\n').find((line) => line.startsWith('data: '));
        assert.equal(JSON.parse(data.slice(6)).result.content[0].text, expected);
      }
    });
  }

  test(`stdio MCP tool replies ${label}`, { timeout: 10000 }, async (t) => {
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const bridge = spawn(process.execPath, [fileURLToPath(new URL('../dist/host/mcp-stdio.js', import.meta.url))], {
      env: { AGENTRUN_MCP_URL: `http://127.0.0.1:${server.address().port}`, AGENTRUN_MCP_KEY: 'k' },
    });
    t.after(() => { bridge.kill(); });
    const line = once(createInterface({ input: bridge.stdout }), 'line');
    bridge.stdin.write(JSON.stringify(request) + '\n');
    assert.equal(JSON.parse((await line)[0]).result.content[0].text, expected);
  });

  test(`ACP prompts ${label}`, { timeout: 10000 }, async (t) => {
    const script = `
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, params } = JSON.parse(line);
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', _meta: { seen: params.prompt[0].text } } }));
      });`;
    const agent = startAgent({
      command: process.execPath, args: ['-e', script], cwd: scratch(), env: {},
      signal: new AbortController().signal, onUpdate() {}, onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    t.after(async () => { agent.kill(); await agent.exited; });
    const result = await agent.connection.agent.request('session/prompt', { sessionId: 's', prompt: [{ type: 'text', text }] });
    assert.equal(result._meta.seen, expected);
  });
}
