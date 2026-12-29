// A scripted OpenAI Responses origin on plain-http loopback, as Muse Code's proxy forwards to one: it records every
// request (method, path, headers, body), but not one outside /v1/ without a credential, and answers each
// `POST /v1/responses` with a stream of the script's next step, shaped as the Responses API streams one. No real model,
// no spend. The default script reads the request:
//   - a function_call_output last in its input        -> text "TOOL_RESULT_SEEN: <its first 80 characters>"
//   - "CALL_ECHO" in its last user message             -> a call of the offered tool whose name ends in "echo",
//                                                         named `<namespace>.<tool>` as Muse's model names it
//   - "SAY <words>" in it                              -> text "<words>"
//   - a request that does not ask to stream (Muse's summary of a full conversation) gets the same answer as one JSON body
//   - anything else                                    -> text "PLAIN_REPLY"
import { createServer } from 'node:http';

const lastUser = (input) => {
  const message = (input ?? []).filter((item) => item.type === 'message' && item.role === 'user').at(-1);
  return typeof message?.content === 'string' ? message.content : (message?.content ?? []).map((part) => part.text ?? '').join(' ');
};

/** What the default script answers `body` with: `{ text }` or `{ call, args }`. */
export function defaultStep(body) {
  const input = body.input ?? [];
  const last = input.at(-1);
  if (last?.type === 'function_call_output') return { text: `TOOL_RESULT_SEEN: ${JSON.stringify(last.output).slice(0, 80)}` };
  const prompt = lastUser(input);
  if (/CALL_ECHO/.test(prompt)) {
    const names = (body.tools ?? []).flatMap((ns) => (ns.tools ?? []).map((tool) => `${ns.name}.${tool.name}`));
    const call = names.find((name) => /echo$/.test(name));
    return call ? { call, args: { text: 'hello from the fake model' } } : { text: `NO_ECHO_TOOL among [${names.join(',')}]` };
  }
  const say = /SAY (\S+)/.exec(prompt);
  return { text: say ? say[1] : 'PLAIN_REPLY' };
}

/** The events of one answer: `plan` is `{ text }` or `{ call, args }`; `status` `completed`, or `incomplete` (cut at
 *  its output limit); `usage` the Responses usage it reports. */
export function answerEvents(id, plan, { usage, status = 'completed', model = 'muse-spark-1.3' } = {}) {
  const base = { object: 'response', created_at: 1, model };
  const item = plan.call
    ? { id: `fc_${id}`, type: 'function_call', call_id: `call_${id}`, name: plan.call, arguments: JSON.stringify(plan.args ?? {}), status: 'completed' }
    : { id: `msg_${id}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: plan.text, annotations: [] }] };
  const delta = plan.call
    ? { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: item.arguments }
    : { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: plan.text };
  const end = { id: `resp_${id}`, ...base, status, ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}), output: [item], usage };
  return [
    { type: 'response.created', response: { id: `resp_${id}`, ...base, status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.added', output_index: 0, item: plan.call ? { ...item, arguments: '', status: 'in_progress' } : { ...item, status: 'in_progress', content: [] } },
    delta,
    { type: 'response.output_item.done', output_index: 0, item },
    { type: `response.${status}`, response: end },
  ];
}

/** `events` as the API streams them: each an `event:` line naming its type and one `data:` line. */
export const sse = (events) => events.map((event, n) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: n })}\n\n`).join('');

/** Starts the origin. `step(body, n)`: the nth request's plan (default `defaultStep`); `usage`: what each answer reports,
 *  or `usage(body, n)`; `status`: how each ends. Close destroys every open socket. */
export async function fakeResponses({ step = defaultStep, usage: usageOf = { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 20 } }, status = 'completed' } = {}) {
  const requests = [];
  const sockets = new Set();
  let n = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* kept raw */ }
      // A request outside the API's paths that carries no credential is not the proxy's, so it is not counted. One that
      // carries one is: a test sees what the proxy should not have forwarded.
      if (!req.url?.startsWith('/v1/') && req.headers.authorization === undefined) { res.writeHead(404); res.end(); return; }
      requests.push({ method: req.method, path: req.url, headers: { ...req.headers }, body, raw });
      if (req.method !== 'POST' || req.url !== '/v1/responses') { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return; }
      const id = String(++n).padStart(3, '0');
      const plan = await step(body, n);
      const usage = typeof usageOf === 'function' ? usageOf(body, n) : usageOf;
      // A step may be refused by the provider (`refused`: its status and error).
      if (plan.refused) { res.writeHead(plan.refused.status, { 'content-type': 'application/json' }); return void res.end(JSON.stringify({ error: plan.refused.error })); }
      if (body.stream !== true) {
        const text = JSON.stringify((plan.events ?? answerEvents(id, plan, { usage, status: plan.status ?? status, model: body.model })).at(-1).response);
        res.writeHead(200, { 'content-type': 'application/json' });
        // An answer that breaks off half way (`broken`): its connection ends there.
        if (plan.broken) return void res.write(text.slice(0, text.length / 2), () => res.destroy());
        return void res.end(text);
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      // A step may hold its stream open after its events (`open`), until its client leaves.
      if (plan.open) return void res.write(sse(plan.events));
      // Or say its first words and then nothing (`silent`), its connection open until its client leaves: half of a call's
      // arguments, where it is a call.
      if (plan.silent) {
        const first = answerEvents(id, plan, { usage, model: body.model }).slice(0, 3);
        if (plan.call) first[2].delta = first[2].delta.slice(0, -4);
        return void res.write(sse(first));
      }
      // Or go on for `slow` ms, a word at a time, and break off then.
      if (plan.slow) {
        const first = answerEvents(id, plan, { usage, model: body.model }).slice(0, 3);
        res.write(sse(first));
        const each = setInterval(() => res.write(sse(first.slice(2))), 250);
        return void setTimeout(() => (clearInterval(each), res.destroy()), plan.slow);
      }
      // Or break off after its first words (`broken`): its connection ends there, no terminal event sent.
      if (plan.broken) return void res.write(sse(answerEvents(id, plan, { usage, model: body.model }).slice(0, 3)), () => res.destroy());
      res.end(plan.raw ?? sse(plan.events ?? answerEvents(id, plan, { usage, status, model: body.model })));
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    /** The Responses requests, as sent. */
    responses: () => requests.filter((r) => r.path === '/v1/responses'),
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
