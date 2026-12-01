// A scripted model on loopback that speaks both wires the harnesses use: Anthropic Messages (`POST /v1/messages`,
// streamed or not, and its token count) and OpenAI Responses (`POST /v1/responses`, streamed). One script answers both:
// it is handed a wire-neutral view of each request (the tools offered, the newest user text, the tool results since it)
// and returns a tool call, a text, or a hold. Every request body is kept raw, so a test can look for a value in exactly
// what left the harness. Fake values only.
import { createServer } from "node:http";

const usageA = { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 12, service_tier: "standard" };
const usageR = { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 12, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 112 };

const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n") : "");

/** The index of the newest user message the test sent (each carries its turn, `TURN-<n>`), or `fallback` when none
 *  does. A harness adds user messages of its own (a loaded skill's body, a reminder), and those are not a new turn. */
function newestTurn(userTexts, fallback) {
  for (let i = userTexts.length - 1; i >= 0; i--) if (userTexts[i] !== undefined && /TURN-\d/.test(userTexts[i])) return i;
  return fallback;
}

/** The wire-neutral view of an Anthropic Messages request. */
function viewAnthropic(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role !== "user") return;
    const blocks = Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }];
    if (blocks.some((b) => b?.type === "text" && !String(b.text ?? "").startsWith("<system-reminder>"))) lastUser = i;
  });
  lastUser = newestTurn(messages.map((m) => (m.role === "user" ? textOf(m.content) : undefined)), lastUser);
  const results = messages.slice(lastUser + 1).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b?.type === "tool_result");
  const tools = (Array.isArray(body.tools) ? body.tools : []).map((t) => ({ name: String(t?.name), schema: t?.input_schema ?? {} }));
  return { wire: "anthropic", model: body.model, tools, user: lastUser >= 0 ? textOf(messages[lastUser].content) : "", results: results.length };
}

/** The wire-neutral view of an OpenAI Responses request. */
function viewResponses(body) {
  const input = typeof body.input === "string" ? [{ role: "user", content: body.input }] : Array.isArray(body.input) ? body.input : [];
  let lastUser = -1;
  input.forEach((item, i) => {
    if (item?.role === "user" && (item.type === undefined || item.type === "message") && !/^<environment_context>|^# AGENTS\.md/.test(textOf(item.content).trim())) lastUser = i;
  });
  lastUser = newestTurn(input.map((item) => (item?.role === "user" && (item.type === undefined || item.type === "message") ? textOf(item.content) : undefined)), lastUser);
  const results = input.slice(lastUser + 1).filter((item) => /_output$/.test(item?.type ?? ""));
  const tools = (Array.isArray(body.tools) ? body.tools : []).map((t) => ({ name: String(t?.name ?? t?.type), schema: t?.parameters ?? {} }));
  return { wire: "responses", model: body.model, tools, user: lastUser >= 0 ? textOf(input[lastUser].content) : "", results: results.length };
}

function sendAnthropic(res, body, reply, id) {
  const blocks = [];
  if (reply.text) blocks.push({ type: "text", text: reply.text });
  if (reply.call) blocks.push({ type: "tool_use", id: `toolu_host_iso_${id}`, name: reply.call.name, input: reply.call.args });
  const stop = reply.call ? "tool_use" : "end_turn";
  if (body.stream !== true) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ id: `msg_${id}`, type: "message", role: "assistant", model: body.model, content: blocks, stop_reason: stop, stop_sequence: null, usage: usageA }));
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  ev("message_start", { type: "message_start", message: { id: `msg_${id}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usageA, output_tokens: 1 } } });
  blocks.forEach((b, index) => {
    if (b.type === "text") {
      ev("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } });
    } else {
      ev("content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      ev("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    ev("content_block_stop", { type: "content_block_stop", index });
  });
  ev("message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 12 } });
  ev("message_stop", { type: "message_stop" });
  res.end();
}

function sendResponses(res, body, reply, id) {
  const events = [{ type: "response.created", response: { id: `resp_${id}`, object: "response", created_at: 1, model: body.model, status: "in_progress", output: [] } }];
  let item;
  if (reply.call) {
    item = { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: reply.call.name, arguments: JSON.stringify(reply.call.args), status: "completed" };
    events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } });
    events.push({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments });
    events.push({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments });
  } else {
    item = { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: reply.text ?? "", annotations: [] }] };
    events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } });
    events.push({ type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
    events.push({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: reply.text ?? "" });
    events.push({ type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: reply.text ?? "" });
  }
  events.push({ type: "response.output_item.done", output_index: 0, item });
  events.push({ type: "response.completed", response: { id: `resp_${id}`, object: "response", created_at: 1, model: body.model, status: "completed", output: [item], usage: usageR } });
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}

/**
 * Starts the model. `script(view)` returns `{ call: { name, args } }`, `{ text }`, or `{ hold: Promise, then: reply }`
 * (the answer waits for the promise). `raw` holds every request: method, path and body text as sent.
 */
export async function fakeModel(script) {
  const raw = [];
  const views = [];
  const sockets = new Set();
  let n = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const text = Buffer.concat(chunks).toString("utf8");
      raw.push({ method: req.method, path: req.url, body: text, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => !/authorization|api-key/i.test(k))) });
      let body = {};
      try { body = text ? JSON.parse(text) : {}; } catch {}
      const path = new URL(req.url ?? "/", "http://x").pathname.replace(/^\/v1(?=\/)/, "").replace(/^(?!\/)/, "/");
      try {
        if (req.method === "POST" && path.endsWith("/messages/count_tokens")) {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ input_tokens: Math.ceil(text.length / 4) }));
        }
        const wire = req.method === "POST" && path.endsWith("/messages") ? "anthropic" : req.method === "POST" && path.endsWith("/responses") ? "responses" : undefined;
        if (!wire) {
          res.writeHead(404, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { type: "not_found_error", message: `${req.method} ${req.url} is not a route here` } }));
        }
        const view = wire === "anthropic" ? viewAnthropic(body) : viewResponses(body);
        views.push(view);
        const id = ++n;
        let reply = await script(view);
        if (reply?.hold) {
          await reply.hold;
          reply = reply.then;
        }
        (wire === "anthropic" ? sendAnthropic : sendResponses)(res, body, reply ?? { text: "ok" }, id);
      } catch (error) {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "api_error", message: String(error?.message ?? error) } }));
      }
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, raw, views, close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }) };
}
