// A run holds a value, and a call of Codex's, or its result, has it in a form that is covered whole. The next runner
// resumes the conversation on the pinned Codex: the person's message is answered, and the call is not made again. The
// model is a scripted fetch: no key, no network. The value is made at run time.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexAdapter, verifyCodexBinary } from "@parcha/agentrun-harness-codex";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { CLASSIC_MODEL } from "../../run-adapters-codex/test/offer.mjs";

const { carriedRecordCut, heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
const binary = verifyCodexBinary(findCodex());
const skip = binary instanceof Error && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" ? binary.message : false;

const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, item) => [
  { type: "response.created", response: { id: `resp_${n}` } },
  { type: "response.output_item.done", item },
  { type: "response.completed", response: { id: `resp_${n}`, usage } },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

const twice = (text) => Buffer.from(Buffer.from(`x:${text}`).toString("base64")).toString("base64");
const only = (as) => (data) => {
  const line = typeof data === "string" && data.includes('"function_call_output"') ? JSON.parse(data) : undefined;
  return line ? JSON.stringify(as(line)) : data;
};
for (const [where, args, result, withheld = (cut) => cut] of [
  ["a call's result", () => "x", twice],
  ["a call", twice, () => "found"],
  ["a call whose value stands over several of its strings, and its result", (key) => key.match(/.{1,3}/g), twice],
  // The two ways a line is withheld as a whole (redact.ts rolloutLineCut).
  ["every string of a call's result", () => "x", () => "found", () => only((line) => JSON.parse(JSON.stringify(line, (_name, one) => (typeof one === "string" ? "[redacted]" : one))))],
  ["all of a call's result but its number", () => "x", () => "found", () => only(({ ordinal }) => ({ ordinal, type: "[redacted]" }))],
]) test(`the next runner goes on with a conversation that has ${where} covered`, { skip, timeout: 90_000 }, async (t) => {
  assert.ok(!(binary instanceof Error), binary.message);
  const dir = mkdtempSync(join(tmpdir(), "agentrun-codex-covered-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = ["not-a-secret", "held", randomBytes(6).toString("hex")].join("-");
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run-1", [key]);
  let withheldLines = 0;
  const ways = withheld(carriedRecordCut(redact, "run-1"));
  const cut = (data) => {
    const left = ways(data);
    if (left !== data) withheldLines += 1;
    return left;
  };
  const asked = [];
  const adapter = codexAdapter({
    model: CLASSIC_MODEL,
    provider: { origin: "https://provider.invalid", credential: () => "provider" },
    price: () => 0,
    sessionsDir: join(dir, "sessions"),
    fetch: async (_url, { body }) => {
      asked.push(JSON.parse(body));
      const n = asked.length;
      const item = n === 1
        ? { type: "function_call", name: "lookup", arguments: JSON.stringify({ q: args(key) }), call_id: "call_1" }
        : { type: "message", role: "assistant", id: `msg_${n}`, content: [{ type: "output_text", text: "done" }] };
      return new Response(sse(n, item), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  let ran = 0;
  const lookup = { name: "lookup", description: "Look a thing up.", inputSchema: { type: "object", properties: { q: {} } }, replay: "never", call: async () => ({ text: ((ran += 1), result(key)) }) };
  const store = memorySessionStore();
  const runner = async () => {
    const writer = await store.open("s1");
    writer.cut = cut;
    return adapter.open({ key: "s1", label: "root", system: [], tools: [lookup], context: "fresh" }, { writer, models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  };
  for (const content of ["go", "and now?"]) {
    const session = await runner();
    await session.send(content);
    const end = await session.turnEnd();
    await session.close();
    assert.equal(end.status, "completed", JSON.stringify(end));
  }
  assert.equal(ran, 1);
  assert.ok(withheldLines > 0);
  assert.equal(asked.length, 3);
  assert.ok(JSON.stringify(asked.at(-1).input).includes("and now?"));
  const kept = JSON.stringify((await store.read("s1")).filter((record) => record.kind === "kernel.start" && record.data.name === "journal"));
  assert.match(kept, /rollout:/);
  for (const form of [key, twice(key)]) assert.ok(!kept.includes(form));
});
