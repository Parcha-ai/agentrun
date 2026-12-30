// The model proxy's one line when the provider answers 400 and the client asks again: the status, the model, that it was
// tried again and whether a request before it had carried the host's note, and no text of the provider's, of the request
// or of the person.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { anthropicPolicy } from '../dist/host/policy.js';

const TOOL = { name: 'mcp__hands__lookup', description: 'Look up a thing.', input_schema: { type: 'object', properties: {} } };
const body = (text, extra = {}) => ({ model: 'claude-main', max_tokens: 1_000, tools: [TOOL], messages: [{ role: 'user', content: text }], ...extra });
const LINE = 'model proxy (anthropic): a request the provider answered 400 was tried again';

/** A proxy whose provider answers `statuses` in turn (200 after them), and the lines it says. */
async function proxied(t, statuses, hooks = {}, policy = {}) {
  const said = [];
  const fetchUp = async () => {
    const status = statuses.shift() ?? 200;
    return new Response(status === 200 ? '{}' : JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'PROVIDER-TEXT' } }), { status, headers: { 'content-type': 'application/json' } });
  };
  const proxy = await startModelProxy({ policy: { ...anthropicPolicy({ model: 'claude-main', tools: ['lookup'] }), ...policy }, model: 'claude-main', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: { beforeRequest: async () => {}, afterRequest: async () => {}, ...hooks }, log: (message, detail) => said.push([message, detail]), fetch: fetchUp }, 'session-key');
  t.after(() => proxy.close());
  const post = async (sent) => {
    const res = await fetch(`${proxy.url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer session-key', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(sent) });
    await res.text();
    return res.status;
  };
  return { proxy, post, said, lines: () => said.filter(([message]) => message === LINE) };
}

test('the line comes once, after a request that carried the note, and holds no text of the request, the note or the provider', async (t) => {
  let note = 'NOTE-TEXT';
  const { post, said, lines } = await proxied(t, [200, 400], { note: () => { const next = note; note = undefined; return next; } });
  assert.equal(await post(body('PERSON-TEXT one')), 200);
  assert.equal(await post(body('PERSON-TEXT two')), 400);
  assert.equal(lines().length, 0, 'nothing until it is tried again');
  assert.equal(await post(body('PERSON-TEXT two')), 200);
  assert.equal(await post(body('PERSON-TEXT three')), 200);
  assert.deepEqual(lines().map(([, detail]) => detail), [{ status: 400, model: 'claude-main', triedAgain: true, noteBefore: true }]);
  assert.ok(!/PERSON-TEXT|NOTE-TEXT|PROVIDER-TEXT/.test(JSON.stringify(said)), JSON.stringify(said));
});

test('with no note before the refused request it says so, one that carried the note itself included', async (t) => {
  const { post, lines } = await proxied(t, [400], { note: () => 'NOTE-TEXT' });
  await post(body('one'));
  await post(body('one'));
  assert.deepEqual(lines().map(([, detail]) => detail.noteBefore), [false]);
});

test("a model that isn't the session's is said as another, never by the name the request gave it", async (t) => {
  // As a policy reads it that lets any name through.
  const { post, said, lines } = await proxied(t, [400], {}, { modelOf: () => 'MADE-UP-MODEL' });
  await post(body('one'));
  await post(body('one'));
  assert.deepEqual(lines().map(([, detail]) => detail), [{ status: 400, model: 'another', triedAgain: true, noteBefore: false }]);
  assert.ok(!JSON.stringify(said).includes('MADE-UP-MODEL'), JSON.stringify(said));
});

test('no line for a 400 nothing follows in the turn, for a side call after one, or for another status', async (t) => {
  const { proxy, post, lines } = await proxied(t, [400, 200, 500]);
  await post(body('refused'));
  // A side call offers none of the session's tools: it is no second try.
  await post(body('title', { tools: [] }));
  assert.equal(lines().length, 0);
  proxy.openTurn();
  await post(body('the next turn'));
  await post(body('after a 500'));
  assert.equal(lines().length, 0);
});
