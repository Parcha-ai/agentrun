// A message sent while the pinned Codex's request is out: Codex drops that request and asks the model again with both
// messages. An empty second answer leaves the turn owing one, so the model is asked once more, whenever the message came.
// The real CLI behind the adapter's own proxy; the provider is a scripted fetch. No credentials, no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexAdapter, verifyCodexBinary } from "@parcha/agentrun-harness-codex";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { capRun, quiet, rootEntries, sleep } from "./adapter-pi-cap-support.mjs";

const { sendCommand } = await import("../dist/runner/commands.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" ? problem : false;
const MODEL = { id: "gpt-5.5", api: "openai-responses", price: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 }, outputCeiling: 32_000 };
const NO_ANSWER = "The model ended its turn without an answer, and again when asked to go on.";
const bytes = (event) => new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);

/** One run whose first answer stands still at `at` for 3 seconds, in which the message comes, and then ends (the proxy
 *  reads a request Codex dropped to its end, for its usage); the provider answers the others with `answers`, in order
 *  ("" says nothing); `stop`: a person stops the run while the second answer stands still: each request's messages, what the record says, how the run ended. */
async function early(t, at, answers, { origin, stop = false, capUsd } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentrun-codex-early-"));
  const asked = [];
  let standing = 0;
  const fetch = async (_url, init) => {
    const n = asked.push(JSON.parse(init.body).input.filter((item) => item.role === "user").flatMap((item) => item.content.map((part) => part.text)).filter((text) => !text.startsWith("<")));
    const id = `r${n}`;
    const message = (text) => ({ type: "message", role: "assistant", id: `m_${id}`, status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
    return new Response(ReadableStream.from((async function* () {
      yield bytes({ type: "response.created", response: { id } });
      const text = answers[n - 2] ?? "";
      if (n === 1) {
        if (at === "in its first words") {
          yield bytes({ type: "response.output_item.added", output_index: 0, item: { ...message(""), content: [] } });
          yield bytes({ type: "response.output_text.delta", item_id: `m_${id}`, output_index: 0, content_index: 0, delta: "Let me" });
        }
        standing = 1;
        await sleep(3000);
      }
      if (n === 2 && stop) {
        standing = 2;
        await sleep(3000);
      }
      if (n > 1 && text) {
        yield bytes({ type: "response.output_item.added", output_index: 0, item: { ...message(""), content: [] } });
        yield bytes({ type: "response.output_text.delta", item_id: `m_${id}`, output_index: 0, content_index: 0, delta: text });
        yield bytes({ type: "response.output_item.done", output_index: 0, item: message(text) });
      }
      yield bytes({ type: "response.completed", response: { id, status: "completed", usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } });
    })()), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const adapter = codexAdapter({ model: MODEL.id, price: () => 0.001, provider: { origin: "https://provider.invalid", credential: () => "provider-secret" }, sessionsDir: dir, fetch });
  const specOf = () => () => ({ adapter, record: "loop", session: { key: "root", label: "root", system: ["Answer briefly."], tools: [], context: "fresh", contextWindow: 200_000 }, input: "First.", hooks: quiet, gate: () => "allow" });
  const during = async (server) => {
    while (standing < 1) await sleep(5);
    await sleep(100);
    await sendCommand(server, "run-1", { kind: "steer", body: { text: "Second.", ...(origin ? { origin } : {}) } });
    if (!stop) return;
    while (standing < 2) await sleep(5);
    await sendCommand(server, "run-1", { kind: "stop" });
  };
  const run = await capRun(t, { specOf, runCap: { capUsd: () => capUsd, modelOf: () => MODEL }, ms: 60_000, during });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asks = (await rootEntries(run.store, KINDS.input)).filter((one) => one.origin?.reason === "continue").length;
  const words = (await rootEntries(run.store, KINDS.message)).map((one) => `${one.role}: ${one.text}`);
  return { asked, asks, words, said: words.filter((one) => one.startsWith("model: ")).map((one) => one.slice(7)), state: run.row.state, summary: run.row.summary };
}

for (const [at, cut] of [["before its first word", []], ["in its first words", ["model: Let me"]]]) {
  test(`codex: a message ${at}, answered with nothing: the model is asked once more, and what it says then is the run's answer`, { skip, timeout: 90_000 }, async (t) => {
    const got = await early(t, at, ["", "Both."]);
    assert.deepEqual([got.asked.length, got.asked[1], got.state, got.words], [3, ["First.", "Second."], "ended", ["person: First.", ...cut, "steer: Second.", "model: Both."]], JSON.stringify(got));
  });
}
test("codex: a message answered with nothing, and nothing again: the run fails with no answer", { skip, timeout: 90_000 }, async (t) => {
  const got = await early(t, "before its first word", ["", ""]);
  assert.deepEqual([got.asked.length, got.state, got.summary], [3, "failed", NO_ANSWER], JSON.stringify(got));
});
test("codex: a message answered at once ends the run on that answer, asked nothing more", { skip, timeout: 90_000 }, async (t) => {
  const got = await early(t, "before its first word", ["Both."]);
  assert.deepEqual([got.asked.length, got.state, got.said], [2, "ended", ["Both."]], JSON.stringify(got));
});
test("codex: a message answered with nothing in a run a person stops then: nothing more is asked", { skip, timeout: 90_000 }, async (t) => {
  const got = await early(t, "before its first word", ["", "Both."], { stop: true });
  assert.deepEqual([got.asked.length, got.asks, got.state], [2, 0, "stopped"], JSON.stringify(got));
});
test("codex: a trigger's message answered with nothing asks for none: the run ends as it is", { skip, timeout: 90_000 }, async (t) => {
  const got = await early(t, "before its first word", ["", "Both."], { origin: { kind: "trigger", trigger_id: "t1", source: "schedule", owner: true } });
  assert.deepEqual([got.asked.length, got.asks, got.state], [2, 0, "ended"], JSON.stringify(got));
});
