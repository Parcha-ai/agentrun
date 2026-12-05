// A host whose model proxy is closed while a provider's answer hangs: it starts a proxy whose provider sends the start of
// an event stream and never ends it, whatever stops the request; asks through the proxy until that start reaches the
// client; closes the proxy; and prints "closed". Nothing here exits the process: it ends once nothing holds it open.
import { request } from 'node:http';
import { startModelProxy } from '@parcha/agentrun-kernel/host';

const KEY = 'session-key-for-tests';
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  usageOf: () => undefined,
};
const START = 'data: {"delta":"hi"}\n\n';
const neverEnds = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(START)); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const proxy = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: { beforeRequest: async () => {}, afterRequest: async () => {} }, fetch: async () => neverEnds() }, KEY);

const { port } = new URL(proxy.url);
const got = await new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
    res.setEncoding('utf8');
    res.once('data', (text) => resolve({ status: res.statusCode, text }));
    res.on('error', () => {});
  });
  req.on('error', reject);
  req.end(JSON.stringify({ model: 'x', input: 'hangs' }));
});
// The answer's start, as the provider sent it: the request is in the proxy's hands, waiting on its provider.
if (got.status !== 200 || got.text !== START) throw new Error(`the proxy answered ${got.status}: ${got.text}`);
await proxy.close();
console.log('closed');
