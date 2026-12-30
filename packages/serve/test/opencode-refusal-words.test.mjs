// A Responses refusal is a completed answer. Exercise both the session transcript and the runner's
// record, which is built from live events and supplies the timeline and the run's final answer.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { foldSession } from "@parcha/agentrun-kernel/kernel";
import { transcriptOf } from "@parcha/agentrun-kernel/process";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { fakeResponses } from "../../run-adapters-acp/test/fake-responses.mjs";
import { findOpenCode } from "../dist/harness-opencode/binary.js";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";
import { verifyOpenCodeBinary } from "../dist/harness-opencode/verify.js";
import { agent, follow, serve, withEnv } from "./support.mjs";

const pinned = verifyOpenCodeBinary(findOpenCode());
const skip = pinned instanceof Error && process.env.AGENTRUN_OPENCODE_REQUIRE_BINARY !== "1" ? pinned.message : false;
const standIn = { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url))] };
const words = "I can’t do that.\nI can explain why.";
const usage = { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 }, total_tokens: 110 };

function answer(model, { text, deltas = [], refusal }) {
  const response = { id: "resp_1", object: "response", created_at: 1, model };
  const item = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [] };
  const events = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
  ];
  const at = { item_id: item.id, output_index: 0 };
  if (text) {
    item.content.push({ type: "output_text", text, annotations: [] });
    events.push({ type: "response.output_text.delta", ...at, content_index: 0, delta: text });
  }
  for (const delta of deltas) events.push({ type: "response.refusal.delta", ...at, content_index: item.content.length, delta });
  if (refusal) item.content.push({ type: "refusal", refusal });
  events.push({ type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...response, status: "completed", output: [item], usage } });
  return { events };
}

async function provider(t, first) {
  const origin = await fakeResponses({ step: ({ model }, n) => n === 1 ? answer(model, first) : { text: "Next answer." }, usage });
  t.after(() => origin.close());
  return origin;
}

for (const [name, program] of [["stand-in", standIn], ["pinned", undefined]]) {
  const options = { skip: program ? false : skip, timeout: 90_000 };
  for (const [kind, first, expected] of [
    ["streamed refusal", { deltas: [words.slice(0, 5), words.slice(5)] }, words],
    ["finished item only", { refusal: words }, words],
    ["text then refusal in both forms", { text: "Sorry.", deltas: [words], refusal: words }, "Sorry.\n\n" + words],
    ["text ending in a newline then refusal", { text: "Sorry.\n", refusal: words }, "Sorry.\n\n" + words],
    ["text ending in a blank line then refusal", { text: "Sorry.\n\n", refusal: words }, "Sorry.\n\n" + words],
    ["text ending in extra newlines then refusal", { text: "Sorry.\n\n\n", refusal: words }, "Sorry.\n\n" + words],
    ["text then a refusal that starts with a blank line", { text: "Sorry.", deltas: ["\n\n", words], refusal: "\n\n" + words }, "Sorry.\n\n" + words],
    ["a refusal alone that starts with a blank line", { refusal: "\n\n" + words }, words],
    ["blank text then refusal", { text: " \n ", refusal: words }, words],
    ["text then blank refusal", { text: "Sorry.", refusal: " \n " }, "Sorry."],
    ["ordinary text with trailing whitespace", { text: "Still here. \n\n\n" }, "Still here. \n\n\n"],
    ["blank refusal", { deltas: [" ", "\n"], refusal: " \n" }, null],
    ["already shown by the program", { text: words, refusal: words }, words],
  ]) test(`${name}: ${kind} ${expected === null ? "says and records nothing" : "is said and recorded once"}`, options, async (t) => {
    withEnv(t, { AGENTRUN_OPENCODE_STANDIN: "1" });
    const origin = await provider(t, first);
    const sessionsDir = mkdtempSync(join(tmpdir(), "opencode-words-"));
    const adapter = openCodeAdapter({
      model: "gpt-5.5", sessionsDir, standIn: program,
      provider: { origin: origin.url, credential: () => "unused" }, price: () => 0.001,
    });
    const store = memorySessionStore();
    const live = [];
    const atTurnEnd = [];
    const booked = [];
    const open = async () => adapter.open({ key: "s", label: "task", context: "fresh", system: [], tools: [] }, {
      writer: await store.open("s"), signal: AbortSignal.timeout(60_000),
      models: { beforeRequest: async () => ({}), afterRequest: async (cost) => { booked.push(cost.usd); } },
      onEvent: (event) => {
        if (event.type === "text") live.push(event.delta);
        if (event.type === "turn_end") atTurnEnd.push(live.join(""));
      },
    });
    const answers = async () => transcriptOf(foldSession("s", await store.read("s")))
      .map((r) => r.data).filter((m) => m.type === "message" && m.role === "assistant").map((m) => m.text);
    let session = await open();
    t.after(async () => { await session.close(); rmSync(sessionsDir, { recursive: true, force: true }); });
    await session.send("Start.");
    if (expected === null) {
      // An answer that ended cleanly with nothing said: whether the model is asked to go on is the server's to decide.
      assert.deepEqual(await session.turnEnd(), { status: "completed" });
      assert.deepEqual([live, await answers()], [[], []]);
      return;
    }
    assert.deepEqual(await session.turnEnd(), { status: "completed" });
    assert.deepEqual([origin.responses().length, booked], [1, [0.001]]);
    assert.deepEqual([live.join(""), await answers()], [expected, [expected]]);
    assert.deepEqual(atTurnEnd, [expected]);
    await session.close();
    session = await open();
    assert.deepEqual(await answers(), [expected]);
    await session.send("Next.");
    assert.deepEqual(await session.turnEnd(), { status: "completed" });
    assert.deepEqual(await answers(), [expected, "Next answer."]);
    assert.equal(live.join(""), expected + "Next answer.");
    assert.deepEqual([origin.responses().length, booked], [2, [0.001, 0.001]]);
  });

  const halves = ["example-left-", "example-right"];
  const secret = halves.join("");
  for (const [kind, first, expected] of [
    ["keep the blank line before a refusal", { text: "Sorry.", refusal: words }, "Sorry.\n\n" + words],
    ["redact a whole secret", { refusal: `I can’t share ${secret}.` }, "I can’t share [redacted]."],
    ["redact a split secret", { deltas: [`I can’t share ${halves[0]}`, `${halves[1]}.`] }, "I can’t share [redacted]."],
  ]) test(`${name}: the live timeline, reconnect and GET run ${kind}`, options, async (t) => {
    const origin = await provider(t, first);
    withEnv(t, {
      AGENTRUN_OPENCODE_STANDIN: "1",
      ...(program && { AGENTRUN_SERVE_OPENCODE_STANDIN: JSON.stringify(program) }),
      AGENT_MODEL_BASE_URL: origin.url, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: secret, AGENT_MODEL_PRICE: "1,2,0.5",
    }, ["AGENTRUN_SERVE_OPENCODE_STANDIN"]);
    const { api } = await serve(t, { faux: undefined });
    assert.equal((await api("POST", "/agents", agent("coder", { harness: "opencode" }))).status, 201);
    const started = await api("POST", "/agents/coder/runs", { input: { content: "Start." } });
    assert.equal(started.status, 202);
    const id = started.body.run_id;
    const { rows, pages, last } = await follow(api, id, ["completed", "failed"], { deadlineMs: 60_000 });
    const run = (await api("GET", `/runs/${id}`)).body;
    assert.equal(last.status, "completed", run.error?.message);
    assert.equal(origin.responses().length, 1);
    assert.equal(run.result.final_answer, expected);
    assert.equal(rows.findLast((r) => r.kind === "usage")?.usage.requests, 1);
    const replay = (await api("GET", `/runs/${id}/timeline`)).body;
    for (const view of [rows, replay.rows]) {
      assert.deepEqual(view.filter((r) => r.kind === "final_answer" || r.kind === "text_block").map((r) => r.text), [expected]);
    }
    for (const half of halves) assert.ok(!JSON.stringify([pages, replay, run]).includes(half));
  });
}
