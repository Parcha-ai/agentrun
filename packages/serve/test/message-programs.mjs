// A run of any program against a stand-in model on loopback, for the rows on a person's message that meets a park. Claude
// Code and Codex are the pinned programs; OpenCode is its stand-in.
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { stranger } from "./fixtures/stranger.mjs";

const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");

export const RUN = "run-1";
export const WORDS = "Waiting-words-42";
export const SECOND = "Second-words-43";
export const until = async (done, what, ms = 60_000) => {
  for (const end = Date.now() + ms; ; await new Promise((resolve) => setTimeout(resolve, 25))) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${typeof what === "function" ? what() : what}`);
  }
};
const frames = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
/** The calls a step makes: "read", "ask", or a list of calls in one answer ("ask-1", "write-1", "read-1", "sub-1"), each tool by the
 *  name the program offers it under, and its input. */
const callsOf = (body, step) => (Array.isArray(step) ? step : step === "read" || step === "ask" ? [step] : []).map((one, k) => {
  const [name, input] = one.startsWith("ask") ? [/ask_person$/i, one.startsWith("ask-choice") ? { questions: [{ question: `Which ${one}?`, options: [{ label: "North" }, { label: "South" }] }] } : { question: `Which ${one === "ask" ? "one" : one}?` }]
    : one.startsWith("sub") ? [/^subagent$/i, { prompt: `Look into ${one}.` }]
    : one.startsWith("write") ? [/write$/i, { path: `${one}.md`, content: one }] : [/read$/i, { path: one === "read" ? "notes.md" : `${one}.md` }];
  return { name: (body.tools ?? []).flatMap((tool) => [tool, ...(tool.tools ?? [])]).map((tool) => tool.name).find((given) => name.test(given ?? "")), input: JSON.stringify(input), id: `${k}` };
});

const anthropic = (body, n, step) => {
  const start = { type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } };
  if (step === "hold") return [start, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half" } }];
  const calls = callsOf(body, step);
  const blocks = calls.length ? calls.map((call) => [{ type: "tool_use", id: `toolu_${n}_${call.id}`, name: call.name, input: {} }, { type: "input_json_delta", partial_json: call.input }]) : [[{ type: "text", text: "" }, { type: "text_delta", text: "Answered." }]];
  return [start, ...blocks.flatMap(([block, delta], index) => [{ type: "content_block_start", index, content_block: block }, { type: "content_block_delta", index, delta }, { type: "content_block_stop", index }]),
    { type: "message_delta", delta: { stop_reason: calls.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }, { type: "message_stop" }];
};
const responses = (body, n, step) => {
  const response = { id: `resp_${n}`, object: "response", created_at: 1, model: body.model, status: "in_progress", output: [] };
  if (step?.script) {
    const item = { type: "custom_tool_call", id: `ctc_${n}`, call_id: `call_${n}`, name: "exec", input: step.script, status: "completed" };
    return [{ type: "response.created", response }, { type: "response.output_item.added", output_index: 0, item: { ...item, input: "" } }, { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { ...response, status: "completed", output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } } }];
  }
  const calls = callsOf(body, step);
  const items = calls.length ? calls.map((call) => ({ type: "function_call", id: `fc_${n}_${call.id}`, call_id: `call_${n}_${call.id}`, name: call.name, arguments: call.input, status: "completed" })) : [{ type: "message", id: `m_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "Answered.", annotations: [] }] }];
  const added = (item, output_index) => ({ type: "response.output_item.added", output_index, item: item.type === "message" ? { ...item, content: [] } : { ...item, arguments: "" } });
  if (step === "hold") return [{ type: "response.created", response }, added(items[0], 0), { type: "response.content_part.added", item_id: items[0].id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }, { type: "response.output_text.delta", item_id: items[0].id, output_index: 0, content_index: 0, delta: "Half" }];
  return [{ type: "response.created", response }, ...items.flatMap((item, output_index) => [added(item, output_index), ...(item.type === "message" ? [{ type: "response.output_text.delta", item_id: item.id, output_index, content_index: 0, delta: "Answered." }] : []), { type: "response.output_item.done", output_index, item }]),
    { type: "response.completed", response: { ...response, status: "completed", output: items, usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } } }];
};

/** The model: `steps[n]` is what request n gets ("silent", "hold", "read", "ask", "fail", "busy", "break", a list of calls, `{ script }` for a program that calls its tools from one, else an answer), the first one once `go` is called.
 *  After `answerAll` every request is answered, so a step the Stop came before never holds the next turn. */
export async function model(t, steps) {
  const seen = [];
  let go;
  let all = false;
  const gone = new Promise((resolve) => (go = resolve));
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => /messages|responses/.test(path) })) return;
    let text = "";
    for await (const chunk of req) text += chunk;
    if (/count_tokens/.test(req.url)) return void res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
    const body = JSON.parse(text || "{}");
    const n = seen.push(text) - 1;
    if (n === 0 && steps[0] !== "silent") await gone;
    const step = all ? undefined : steps[n];
    // No byte of an answer: once one began, Codex cuts it for a message and asks again with it.
    if (step === "silent") return;
    if (step === "fail") return void res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"type":"invalid_request_error","message":"refused by the test"}}');
    if (step === "busy") return void res.writeHead(503, { "content-type": "application/json" }).end('{"error":{"type":"overloaded_error","message":"busy, says the test"}}');
    res.writeHead(200, { "content-type": "text/event-stream" });
    const events = frames((/responses/.test(req.url) ? responses : anthropic)(body, n, step));
    if (step === "hold") return void res.write(events);
    if (step === "break") return void res.end(frames([...anthropic(body, n, "hold"), { type: "error", error: { type: "invalid_request_error", message: "refused by the test" } }]));
    res.end(events);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (go(), server.closeAllConnections(), server.close(resolve))));
  return { seen, go, answerAll: () => (all = true), url: `http://127.0.0.1:${server.address().port}` };
}

const gateway = (url) => ({ AGENT_MODEL_BASE_URL: url, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL_PRICE: "1,2,0.5" });
export const PROGRAMS = {
  pi: { model: { provider: "anthropic", modelId: "claude-sonnet-5.5" }, env: () => ({}), spec: adapterRunSpecFromLaunch },
  "claude-agent": { model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, env: (url) => ({ ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, ANTHROPIC_BASE_URL: url }), spec: cliRunSpecFromLaunch },
  codex: { model: { provider: "openai", modelId: "gpt-test" }, env: gateway, spec: cliRunSpecFromLaunch },
  opencode: { model: { provider: "openai", modelId: "gpt-test" }, env: (url) => ({ ...gateway(url), AGENTRUN_SERVE_OPENCODE_STANDIN: JSON.stringify({ command: process.execPath, args: [fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url))] }) }), spec: cliRunSpecFromLaunch },
};
/** Codex on a model it gives a script tool: the calls come from the script. */
export const CODEX_SCRIPT = { model: { provider: "openai", modelId: "gpt-6.1-terra" }, env: (url) => ({ ...gateway(url), AGENT_MODEL: "gpt-6.1-terra", AGENTRUN_SCRIPT_JAIL: "off" }), spec: cliRunSpecFromLaunch };
process.env.AGENTRUN_OPENCODE_STANDIN = "1";
