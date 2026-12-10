import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";

process.env.AGENTRUN_OPENCODE_STANDIN = "1";
const fake = fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url));

test("a completed prompt is recovered when the stream reconnects before the prompt reply", { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-turn-order-"));
  const abort = new AbortController();
  const held = Promise.withResolvers();
  const reconnected = Promise.withResolvers();
  const gate = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/prompt-reply") return res.writeHead(404).end();
    held.resolve(res);
  });
  let session;
  t.after(async () => {
    abort.abort();
    gate.closeAllConnections();
    await Promise.all([session?.close(), new Promise((resolve) => gate.close(resolve))]);
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => gate.listen(0, "127.0.0.1", resolve));

  const events = [];
  const admitted = [];
  const booked = [];
  let sent = 0;
  const adapter = openCodeAdapter({
    model: "gpt-test",
    provider: { origin: "https://provider.invalid", credential: () => "test-key" },
    sessionsDir: dir,
    standIn: { command: process.execPath, args: [fake], env: {
      FAKE_OPENCODE_DROP_EVENTS_IN_TURN: "1",
      FAKE_OPENCODE_PROMPT_REPLY_GATE: `http://127.0.0.1:${gate.address().port}/prompt-reply`,
    } },
    fetch: async () => {
      sent++;
      return new Response([
        { type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta: "Done." },
        { type: "response.completed", response: { id: "r1", object: "response", status: "completed", usage: { input_tokens: 12, output_tokens: 3 } } },
      ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    },
    log: (message) => {
      if (message === "opencode: an event that is not JSON was skipped") reconnected.resolve();
    },
  });
  session = await adapter.open({ key: "turn-order", label: "turn", system: [], tools: [], context: "fresh" }, {
    writer: await memorySessionStore().open("turn-order"),
    models: {
      beforeRequest: async (request) => { admitted.push(request); return { turn: admitted.length }; },
      afterRequest: async (_usage, ticket) => void booked.push(ticket),
    },
    signal: abort.signal,
    onEvent: (event) => events.push(event),
  });
  await session.send("Answer once.");
  const [reply] = await Promise.all([held.promise, reconnected.promise]);
  assert.equal(sent, 1, "the answer completed before the prompt reply was released");
  assert.equal(admitted.length, 1);
  assert.deepEqual(booked, [{ turn: 1 }]);
  assert.deepEqual(events, [], "the original event stream missed the answer");
  reply.writeHead(204).end();

  const ended = await Promise.race([
    session.turnEnd(),
    new Promise((resolve) => AbortSignal.timeout(2_000).addEventListener("abort", () => resolve("no turn end"), { once: true })),
  ]);
  assert.deepEqual(ended, { status: "completed" });
  assert.deepEqual(events, [{ type: "text", delta: "Done." }, { type: "turn_end", status: "completed" }]);
  assert.equal(sent, 1);
});
