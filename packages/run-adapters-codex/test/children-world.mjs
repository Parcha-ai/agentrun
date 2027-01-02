// The session the sub-agent tests share: the actual pinned Codex, its model a scripted fetch behind the local proxy.
// No provider credentials, external network or paid request.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { foldSession } from '@parcha/agentrun-kernel/kernel';
import { journalRecords } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';

export const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
export const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
export const CODE = 'gpt-6.1-sol';
export const CLASSIC = 'gpt-5.5';
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
export const ROOT = '/root';

/** A session's world: `script(who, asked, body)` gives each answer's items, `who` the sub-agent's path and `asked` how many
 *  requests of its the model had before this one. */
export function world(t, model, script, { gate = async () => 'allow', call = async () => 'found', replay = 'never', tools = [], subagents = { maxThreads: 4 }, attach, more, ownCalls, admit = async () => {}, finder, effort } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-children-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = { dir, asked: [], booked: [], ran: [], gated: [], events: [], bodies: [], open: 0 };
  let n = 0;
  const adapter = codexAdapter({
    model,
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    price: () => 0,
    sessionsDir: join(dir, 'sessions'),
    ...(subagents ? { subagents } : {}),
    ...(attach ? { attach } : {}),
    ...more,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const who = body.input.findLast((item) => item.type === 'agent_message' && item.recipient !== ROOT)?.recipient ?? ROOT;
      const k = w.bodies.filter((one) => one.who === who).length;
      const id = `r${++n}`;
      w.bodies.push({ who, body });
      w.open += 1;
      let items;
      try {
        items = await Promise.race([script(who, k, body), new Promise((_, no) => init.signal?.addEventListener('abort', () => no(init.signal.reason), { once: true }))]);
      } finally {
        w.open -= 1;
      }
      const events = [
        { type: 'response.created', response: { id } },
        ...items.map((item, i) => (item.type === 'message' ? { ...item, id: `m_${id}_${i}` } : { ...item, id: `c_${id}_${i}`, call_id: item.call_id ?? `call_${id}_${i}` })).flatMap((item, i) => [
          ...(item.type === 'message' ? [{ type: 'response.output_item.added', output_index: i, item: { ...item, content: [] } }, { type: 'response.output_text.delta', item_id: item.id, output_index: i, content_index: 0, delta: item.content[0].text }] : []),
          { type: 'response.output_item.done', output_index: i, item },
        ]),
        // `broken`: the stream ends after its items, with no end event.
        ...(items.broken ? [] : [items.cut ? { type: 'response.incomplete', response: { id, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage } } : { type: 'response.completed', response: { id, usage } }]),
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay, call: async (args, io) => { w.ran.push(args.q); return { text: await call(args, io) }; } };
  const store = memorySessionStore();
  w.store = store;
  w.open_ = async (signal = new AbortController().signal, as = gate) => {
    const session = await adapter.open({ key: 's1', label: 'root', system: ['HOST RULES'], tools: [lookup, ...tools], context: 'fresh', ...(effort ? { effort } : {}) }, {
      writer: (w.writer ?? ((one) => one))(await w.store.open('s1')), signal,
      models: { beforeRequest: async (request) => { w.asked.push(request.conversation); await admit(request); return { turn: 0, of: request.conversation }; }, afterRequest: async (_usage, ticket) => void w.booked.push(ticket.of) },
      onEvent: (event) => w.events.push(event),
      ...(ownCalls ? { ownCalls } : {}),
      ...(finder ? { crosses: finder } : {}),
      gate: async (one) => { w.gated.push(one); return as(one); },
    });
    t.after(() => session.close());
    return session;
  };
  w.children = () => new Map(w.events.filter((e) => e.type === 'child').map((e) => [e.title, e]));
  return w;
}
export const words = (text) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
export const agent = (name, args) => ({ type: 'function_call', namespace: 'collaboration', name, arguments: JSON.stringify(args) });
export const spawn = (name, fork = 'none') => agent('spawn_agent', { task_name: name, message: `do ${name}`, fork_turns: fork });
export const lookupBy = (model, q) => (model === CODE ? { type: 'custom_tool_call', name: 'exec', input: `text(await tools.lookup({ q: ${JSON.stringify(q)} }))` } : { type: 'function_call', name: 'lookup', arguments: JSON.stringify({ q }) });
export const until = async (what, ms = 20_000) => {
  for (const end = Date.now() + ms; !(await what()); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) assert.fail(`not within ${ms} ms: ${what}`);
};
/** The rollout items the session's log holds, as a restart reads them: a record still being written is not among them. */
export const kept = async (w) => journalRecords(foldSession('s1', await w.store.read('s1'))).flatMap(({ stream, data }) => (stream.startsWith('rollout:') ? [JSON.parse(data).payload] : []));
export const outputs = (body) => body.input.filter((item) => /_output$/.test(item.type)).map((item) => JSON.stringify(item.output));
