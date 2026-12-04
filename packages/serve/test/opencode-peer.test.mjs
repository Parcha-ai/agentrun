// OpenCode's model proxy admits its key only from the OpenCode process the adapter starts (the host's switch,
// PEER_CHECK_ENV, enforces it here). The key
// is in OpenCode's config file, which another process of the same user can read. Here that process reads it while a
// turn is held, and its request is refused before it reaches the provider. OpenCode's own requests (the stand-in's)
// pass. No binary, no model: the stand-in, and a fake fetch as the provider.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";

process.env.AGENTRUN_OPENCODE_STANDIN = "1";
process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = "enforce";
const STAND_IN = fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), "agentrun-opencode-peer-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const skip = (() => {
  try {
    readFileSync("/proc/self/net/tcp", "utf8");
    return false;
  } catch {
    return "reads Linux /proc";
  }
})();

/** The file under `dir` named `name`. */
function find(dir, name) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (entry === name) return path;
    if (statSync(path).isDirectory()) {
      const found = find(path, name);
      if (found) return found;
    }
  }
  return undefined;
}

/** What another process of this user gets from the proxy with the config's key: its status. */
const OUTSIDER = `
const { provider } = JSON.parse(require("node:fs").readFileSync(process.argv.at(-1), "utf8"));
const { baseURL, apiKey } = provider.openai.options;
fetch(baseURL + "/responses", { method: "POST", headers: { authorization: "Bearer " + apiKey, "content-type": "application/json", accept: "text/event-stream" }, body: JSON.stringify({ model: "gpt-test", input: "hi", stream: true }) })
  .then((res) => { process.stdout.write(String(res.status)); process.exit(0); }, (error) => { process.stderr.write(String(error)); process.exit(1); });
`;

test("another process of the user, with the key from OpenCode's config, is refused by its proxy; OpenCode's own requests pass", { skip, timeout: 60_000 }, async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const hold = { name: "hold", description: "Waits.", inputSchema: { type: "object", properties: {} }, replay: "safe", call: async () => { started.resolve(); await release.promise; return { text: "released" }; } };
  const script = [{ call: true }, { text: "Done." }];
  const seen = [];
  const fetch = async (_url, init) => {
    const i = seen.length;
    seen.push(JSON.parse(init.body));
    const step = script[i] ?? { text: "spare" };
    const events = step.call
      ? [{ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_hold", call_id: "call_hold", name: "hands_hold", arguments: "", status: "in_progress" } }, { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_hold", call_id: "call_hold", name: "hands_hold", arguments: "{}", status: "completed" } }]
      : [{ type: "response.output_item.added", output_index: 0, item: { type: "message", id: `m${i}`, role: "assistant", status: "in_progress", content: [] } }, { type: "response.content_part.added", item_id: `m${i}`, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }, { type: "response.output_text.delta", item_id: `m${i}`, output_index: 0, content_index: 0, delta: step.text }, { type: "response.output_text.done", item_id: `m${i}`, output_index: 0, content_index: 0, text: step.text }, { type: "response.output_item.done", output_index: 0, item: { type: "message", id: `m${i}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: step.text, annotations: [] }] } }];
    events.push({ type: "response.completed", response: { id: `r${i}`, object: "response", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } } });
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const sessionsDir = mkdtempSync(join(ROOT, "s-"));
  const a = openCodeAdapter({ model: "gpt-test", provider: { origin: "https://provider.invalid", credential: () => "fake" }, sessionsDir, fetch, log: () => {}, standIn: { command: process.execPath, args: [STAND_IN] } });
  const store = memorySessionStore();
  const io = { writer: await store.open("peer"), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, cwd: mkdtempSync(join(ROOT, "w-")), onEvent: () => {} };
  const session = await a.open({ key: "peer", label: "task", system: ["You answer."], tools: [hold], context: "fresh" }, io);
  // Closed however the test ends, so a failed assertion fails the test instead of leaving OpenCode's turn held open.
  t.after(async () => { release.resolve(); await session.close(); });
  await session.send("Hold.");
  // OpenCode's own first request passes, and its answer holds the turn in the tool. A turn that ends first never got there.
  const ended = session.turnEnd();
  const held = await Promise.race([started.promise.then(() => true), ended.then(() => false, () => false)]);
  if (!held) {
    assert.fail(`OpenCode's own request did not pass: the turn ended ${JSON.stringify(await ended.catch((error) => String(error)))}`);
  }
  try {
    const config = find(sessionsDir, "agentrun-opencode.json");
    assert.ok(config, "the drive's config file, which holds the proxy's key");
    const { stdout } = await promisify(execFile)(process.execPath, ["-e", OUTSIDER, config]);
    assert.equal(stdout, "403", "the right key, from a process the adapter did not start");
    assert.equal(seen.length, 1, "only OpenCode's own request reached the provider");
  } finally {
    release.resolve();
  }
  assert.deepEqual(await ended, { status: "completed" }, "OpenCode's own requests pass");
  assert.equal(seen.length, 2);
});
