// One turn of the OpenCode an API-only server runs, its model a gateway on loopback (opencode-bake.test.mjs, and the process
// of a run's own user that it starts).
import { createServer } from "node:http";
import { join } from "node:path";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { opencodeOf } from "../../dist/adapters.js";

/** What the gateway below takes as its bearer: it checks none. */
const UNCHECKED = "not-a-key";
export const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: UNCHECKED, AGENT_MODEL_PRICE: "1,2,0.5" };
export const NEEDS = { model: { provider: "agent-model", modelId: "gpt-test" }, models: { getModel: () => undefined } };

/** A gateway on loopback that answers each Responses request with "Baked." */
async function gateway() {
  const seen = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body));
    const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Baked.", annotations: [] }] };
    const response = { id: "resp_1", object: "response", created_at: 1, model: "gpt-test", output: [] };
    const events = [
      { type: "response.created", response: { ...response, status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "Baked." },
      { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: "Baked." },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { ...response, status: "completed", usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

/** One turn of the OpenCode an API-only server with `env` runs, its model the gateway above, in `cwd`: its answer. */
export async function bakedTurn(env, needs, cwd) {
  const gw = await gateway();
  try {
    let text = "";
    const adapter = await opencodeOf({ ...GATEWAY, AGENT_MODEL_BASE_URL: gw.origin, AGENTRUN_API_ONLY: "1", AGENTRUN_SERVE_HARNESSES: "opencode", ...env }, { ...NEEDS, ...needs });
    const io = { writer: await memorySessionStore().open("s"), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, dir: join(cwd, "session"), cwd, onEvent: (event) => void (event.type === "text" && (text += event.delta)) };
    const session = await adapter.open({ key: "s", label: "task", system: ["Answer briefly."], tools: [], context: "fresh" }, io);
    await session.send("Say it.");
    const end = await session.turnEnd();
    await session.close();
    return { end, text, requests: gw.seen.length };
  } finally {
    gw.close();
  }
}
