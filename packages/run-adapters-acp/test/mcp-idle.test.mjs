// An idle connection to the session's MCP server is kept (host/mcp.ts): an agent whose model takes a while sends its next
// call on it, and Node's default would close it after 6 s, at times just as the call arrives.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { test } from 'node:test';
import { startMcpServer } from '../dist/host/mcp.js';

test('a second request on a connection idle past 6 s is answered on it, and close() still ends it', { timeout: 30_000 }, async (t) => {
  const server = await startMcpServer({ tools: [], key: 'k', call: async () => ({ text: '', isError: false }) });
  t.after(() => server.close());
  const url = new URL(server.url);
  const socket = connect(Number(url.port), url.hostname);
  const ended = once(socket, 'close');
  const ping = async (id) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });
    socket.write(`POST ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer k\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    const [answer] = await Promise.race([once(socket, 'data'), ended.then(() => assert.fail('the server closed the connection'))]);
    assert.match(String(answer), new RegExp(`^HTTP/1.1 200 [^]*"id":${id},"result":`));
  };
  await ping(1);
  await new Promise((resolve) => setTimeout(resolve, 7_000));
  await ping(2);
  await server.close();
  await ended;
});
