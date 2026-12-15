// A model gateway on loopback speaking Anthropic's Messages API, for a run's model requests (AGENT_MODEL_BASE_URL): a
// model that makes one `write` call whose deepest value sits `levels` levels below its arguments (the arguments at 0,
// every value one level below its container), then one ordinary call, then its answer. The arguments are streamed as Anthropic streams them (input_json_delta pieces), their text built
// by hand: JSON.stringify itself cannot write a value thousands of levels deep. What each later request carried is kept
// (`seen`): the tool results it held and the first call's arguments as it replayed them, the deep field named, not copied.
import { createServer } from "node:http";

/** The deep call's arguments as JSON text, their deepest value `levels` levels below them: `extra` (at 1) and the
 *  objects nested in it, `levels - 1` of them, a number at the bottom. */
export function deepArgumentsText(levels) {
  const objects = levels - 1;
  return `{"path":"note.txt","content":"first call","extra":${'{"a":'.repeat(objects)}1${"}".repeat(objects)}}`;
}

const sse = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

function toolUse(id, text) {
  const pieces = [];
  for (let i = 0; i < text.length; i += 4096) pieces.push(text.slice(i, i + 4096));
  return [
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "write", input: {} } },
    ...pieces.map((piece) => ({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: piece } })),
    { type: "content_block_stop", index: 0 },
  ];
}

const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((part) => (part.type === "text" ? part.text : "")).join(""));

/** The answer to one request `body`, as server-sent events; what it carried pushed on `seen`. */
function answer(body, levels, seen) {
  const blocks = body.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
  const results = blocks.filter((block) => block.type === "tool_result");
  const first = blocks.find((block) => block.type === "tool_use");
  if (results.length > 0) seen.push({ results: results.map((result) => textOf(result.content)), first: first?.input?.extra === undefined ? first?.input : { extra: "nested" } });
  const start = { type: "message_start", message: { id: `msg_deep_${results.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } };
  const end = (reason) => [{ type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 5 } }, { type: "message_stop" }];
  if (results.length === 0) return sse([start, ...toolUse("toolu_deep_1", deepArgumentsText(levels)), ...end("tool_use")]);
  if (results.length === 1) return sse([start, ...toolUse("toolu_deep_2", '{"path":"second.txt","content":"next call"}'), ...end("tool_use")]);
  const said = `Done: ${textOf(results.at(-1).content)}`;
  return sse([start, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: said } }, { type: "content_block_stop", index: 0 }, ...end("end_turn")]);
}

/** The gateway, closed after `t`: its base URL, and what each request after the first carried. */
export async function deepToolGateway(t, levels) {
  const seen = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (new URL(req.url, "http://gateway.invalid").pathname !== "/v1/messages") return void res.writeHead(404).end("not here");
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(answer(JSON.parse(Buffer.concat(chunks).toString("utf8")), levels, seen));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.close(resolve), server.closeAllConnections())));
  return { base: `http://127.0.0.1:${server.address().port}`, seen };
}
