// The model is scripted: at the session proxy, or a whole run's on a loopback gateway. A sixth request gets a whole
// answer so a missed stop fails promptly.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { STEP_BROKE_ONCE, STEP_CALLS_UNREAD, STEP_FAILED, STEP_FAILED_CODE } from "@parcha/agentrun-harness-acp";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { findOpenCode } from "../dist/harness-opencode/binary.js";
import { facts } from "../dist/harness-opencode/facts.js";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";
import { verifyOpenCodeBinary } from "../dist/harness-opencode/verify.js";
import { stranger } from "./fixtures/stranger.mjs";
import { agent, follow, journalOf, serve } from "./support.mjs";

const pinned = verifyOpenCodeBinary(findOpenCode());
const skip = pinned instanceof Error && process.env.AGENTRUN_OPENCODE_REQUIRE_BINARY !== "1" ? pinned.message : false;
process.env.AGENTRUN_OPENCODE_STANDIN = "1";
const standIn = { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url))] };
const cap = "spend_cap_reached (out of budget): the next request exceeds the cap";
const kinds = ["tool_calls", "unknown", "empty", "partial"];

function answer(scripted, n) {
  // "full window": the answer's request took nearly all of the context window, so OpenCode asks a summary after it.
  const kind = scripted.replace(", full window", "");
  const response = { id: `resp_${n}`, object: "response", created_at: 1, model: "gpt-5.5" };
  const events = [{ type: "response.created", response: { ...response, status: "in_progress", output: [] } }];
  if (kind === "broken" || kind === "call" || kind === "Hands_lookup") {
    const item = { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: kind === "Hands_lookup" ? kind : "hands_lookup", arguments: kind === "broken" ? '{"q":"' : '{"q":"one"}', status: "completed" };
    events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments },
      { type: "response.output_item.done", output_index: 0, item });
  } else if (kind === "refused" || kind === "refused whole") {
    const refusal = "I cannot help with that.";
    const item = { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "refusal", refusal }] };
    events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } });
    if (kind === "refused") events.push({ type: "response.refusal.delta", item_id: item.id, output_index: 0, content_index: 0, delta: refusal });
    events.push({ type: "response.output_item.done", output_index: 0, item: kind === "refused" ? { ...item, content: [] } : item });
  } else if (["partial", "done", "blank", "blank whole"].includes(kind)) {
    const text = kind === "partial" ? "Half an" : kind === "done" ? "Done." : " \n\n";
    const item = { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } });
    if (kind !== "blank whole") events.push({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text });
    if (kind !== "partial") events.push({ type: "response.output_item.done", output_index: 0, item });
  }
  // "nothing" is a completed answer with no output at all. "completed, <reason>" names an end reason on a completed one.
  if (kind !== "empty" && kind !== "partial") {
    const reason = kind === "tool_calls" || kind === "unknown" ? kind : kind.split("completed, ")[1];
    const status = kind === reason ? "incomplete" : "completed";
    events.push({ type: `response.${status}`, response: { ...response, status, ...(reason && { incomplete_details: { reason } }), usage: { input_tokens: kind === scripted ? 100 : 260_000, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } } } });
  }
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

async function open(t, program, script, { stop, limit, noTools } = {}) {
  const sessionsDir = mkdtempSync(join(tmpdir(), "opencode-steps-"));
  const seen = { sent: 0, booked: [], said: [], ran: 0 };
  const adapter = openCodeAdapter({
    model: "gpt-5.5", sessionsDir, standIn: program,
    provider: { origin: "https://provider.invalid", credential: () => "unused" },
    price: (_model, usage) => (usage.input + usage.output) / 1e6,
    fetch: async () => {
      const next = script[seen.sent] ?? "done";
      return answer(next, ++seen.sent);
    },
  });
  const lookup = { name: "lookup", description: "Look up a word.", inputSchema: { type: "object", properties: { q: { type: "string" } } }, replay: "safe", call: async () => (seen.ran++, { text: "Found." }) };
  const session = await adapter.open({ key: "s", label: "task", system: ["Answer briefly."], tools: noTools ? [] : [lookup], context: "fresh" }, {
    writer: await memorySessionStore().open("s"),
    signal: AbortSignal.timeout(45_000),
    models: {
      beforeRequest: async () => {
        if (seen.sent === limit) throw Object.assign(new Error(cap), { code: "spend_cap_reached" });
        return { turn: seen.sent + 1 };
      },
      afterRequest: async (usage, ticket) => {
        seen.booked.push([ticket.turn, usage.usd]);
        if (seen.booked.length === stop) void session.interrupt();
      },
    },
    onEvent: (e) => { if (e.type === "text") seen.said.push(e.delta); },
  });
  t.after(async () => { await session.close(); rmSync(sessionsDir, { recursive: true, force: true }); });
  return { seen, recover: async () => { await session.recover(); return session.turnEnd(); }, ask: async (text = "Start.") => { await session.send(text); return session.turnEnd(); } };
}

for (const [name, program] of [["stand-in", standIn], ["pinned", undefined]]) {
  const options = { skip: program ? false : skip, timeout: 60_000 };
  for (const kind of kinds) test(`${name}: ${kind} five times ends the turn before a sixth request`, options, async (t) => {
    const { ask, seen } = await open(t, program, Array(5).fill(kind));
    const end = await ask();
    t.diagnostic(JSON.stringify({ sent: seen.sent, booked: seen.booked }));
    assert.equal(seen.sent, 5);
    assert.deepEqual(seen.booked, Array.from({ length: 5 }, (_, i) => [i + 1, ["empty", "partial"].includes(kind) ? null : 110 / 1e6]));
    assert.deepEqual(end, { status: "failed", error: `${STEP_FAILED_CODE}: ${STEP_FAILED}` });
  });

  test(`${name}: changing the failure each time still stops a turn with no tools`, options, async (t) => {
    const { ask, seen } = await open(t, program, [...kinds, "tool_calls"], { noTools: true });
    const end = await ask();
    assert.equal(end.status, "failed");
    assert.equal(facts.modelNotAnswering(end.error), true);
    assert.deepEqual([seen.sent, seen.booked.length], [5, 5]);
  });

  test(`${name}: recovering an open turn carries its count to the next process`, options, async (t) => {
    const { ask, recover, seen } = await open(t, program, [...kinds, "empty"], { stop: 2 });
    assert.deepEqual(await ask(), { status: "interrupted" });
    assert.deepEqual(await recover(), { status: "failed", error: `${STEP_FAILED_CODE}: ${STEP_FAILED}` });
    assert.deepEqual([seen.sent, seen.booked.length], [5, 5]);
  });

  test(`${name}: four failures followed by words answer once`, options, async (t) => {
    const { ask, seen } = await open(t, program, kinds);
    assert.deepEqual(await ask(), { status: "completed" });
    assert.equal(seen.sent, 5);
    assert.equal(seen.said.join("").split("Done.").length - 1, 1);
  });

  for (const refused of ["refused", "refused whole"]) test(`${name}: an answer that only declines (${refused}) is an answer`, options, async (t) => {
    const { ask, seen } = await open(t, program, [refused, ...kinds, refused, ...kinds, refused]);
    assert.deepEqual(await ask(), { status: "completed" });
    t.diagnostic(JSON.stringify({ said: seen.said }));
    assert.deepEqual([seen.sent, seen.booked], [1, [[1, 110 / 1e6]]]);
    assert.deepEqual(await ask("Next."), { status: "completed" }, "after four failures");
    assert.deepEqual([seen.sent, seen.booked.length], [6, 6]);
    assert.deepEqual(await ask("Next."), { status: "completed" }, "its count starts again");
    assert.deepEqual([seen.sent, seen.booked.length], [11, 11]);
  });

  for (const blank of ["blank", "blank whole", "nothing"]) test(`${name}: a whole answer with no words and no call (${blank}) ends the turn with nothing said`, options, async (t) => {
    const { ask, seen } = await open(t, program, [blank]);
    assert.deepEqual(await ask(), { status: "completed" });
    assert.equal(seen.said.join("").trim(), "");
    assert.deepEqual([seen.sent, seen.booked], [1, [[1, 110 / 1e6]]]);
    assert.deepEqual(await ask("Next."), { status: "completed" });
  });

  test(`${name}: a whole blank answer after four failures ends the turn with nothing said`, options, async (t) => {
    const { ask, seen } = await open(t, program, [...kinds, "blank"]);
    assert.deepEqual(await ask(), { status: "completed" });
    assert.deepEqual([seen.sent, seen.booked.length], [5, 5]);
  });

  for (const call of ["call", "Hands_lookup"]) test(`${name}: a whole ${call} starts the count again`, options, async (t) => {
    const { ask, seen } = await open(t, program, [...kinds, call, ...kinds]);
    assert.deepEqual(await ask(), { status: "completed" });
    assert.deepEqual([seen.sent, seen.ran], [10, 1]);
  });

  test(`${name}: two broken streams and three unread calls share one count`, options, async (t) => {
    const { ask, seen } = await open(t, program, ["empty", "partial", "broken", "broken", "broken"]);
    assert.deepEqual(await ask(), { status: "failed", error: `${STEP_FAILED_CODE}: ${STEP_CALLS_UNREAD}` });
    assert.deepEqual([seen.sent, seen.ran, seen.booked.length], [5, 0, 5]);
  });

  test(`${name}: a new message after failure gets its own tries`, options, async (t) => {
    const { ask, seen } = await open(t, program, [...Array(5).fill("unknown"), ...kinds]);
    assert.equal((await ask()).status, "failed");
    assert.deepEqual(await ask("Next."), { status: "completed" });
    assert.equal(seen.sent, 10);
    assert.ok(seen.said.join("").endsWith("Done."));
  });

  test(`${name}: a stop after booking prevents another request`, options, async (t) => {
    const { ask, seen } = await open(t, program, kinds, { stop: 2 });
    assert.deepEqual(await ask(), { status: "interrupted" });
    assert.deepEqual([seen.sent, seen.booked.length], [2, 2]);
  });

  test(`${name}: the cap's refusal keeps its words`, options, async (t) => {
    const { ask, seen } = await open(t, program, ["empty", "partial", "unknown"], { limit: 2 });
    const end = await ask();
    assert.equal(end.status, "failed");
    assert.ok(end.error.includes(cap), end.error);
    assert.deepEqual([seen.sent, seen.booked.length], [2, 2]);
  });
}

test("pinned: a blank answer that fills the window ends the turn with nothing said, and no summary is paid for", { skip, timeout: 60_000 }, async (t) => {
  const { ask, seen } = await open(t, undefined, ["blank, full window"]);
  assert.deepEqual(await ask(), { status: "completed" });
  assert.equal(seen.sent, 1);
});

/** The server's one message to a model whose turn ended with no answer. */
const CONTINUE = "Your last turn ended without an answer. If the task is not finished, finish it with your tools first. Then reply with your final answer.";

test("a run whose model answers blank twice is asked once to go on, and fails with no answer", { skip, timeout: 240_000 }, async (t) => {
  let sent = 0;
  const gateway = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    for await (const _ of req);
    const n = ++sent;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(await answer(n <= 2 ? "blank" : "done", n).text());
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gateway.close(resolve)));
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  delete process.env.AGENTRUN_OPENCODE_STANDIN;
  Object.assign(process.env, { AGENT_MODEL_BASE_URL: `http://127.0.0.1:${gateway.address().port}`, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL_PRICE: "1,2,0.5" });
  const { api, data } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("quiet", { harness: "opencode" }))).status, 201);
  const run = await api("POST", "/agents/quiet/runs", { input: { content: "Answer." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { rows } = await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  const view = (await api("GET", `/runs/${run.body.run_id}`)).body;
  assert.deepEqual([view.status, view.error?.code, view.error?.details], ["failed", "run_failed", { reason: "no_answer" }], JSON.stringify(view.error ?? view.result));
  assert.equal(rows.filter((row) => row.text === CONTINUE).length, 1, "asked once to go on");
  assert.equal(sent, 2);
  const said = journalOf(data, run.body.run_id).filter((e) => e.kind === "agentrun.message" && e.data?.role === "model").map((e) => String(e.data.text).trim());
  assert.deepEqual(said.filter(Boolean), [], "no blank answer is on the record as words");
});

// The pinned OpenCode asks again after these, so their five-in-a-row rows are above. The stand-in ends its turn on any
// completed answer, which makes one of them the turn's last.
for (const kind of ["completed, unknown", "completed, tool_calls"]) test(`stand-in: a last answer that did not end cleanly (${kind}, no words, no call) fails the turn`, { timeout: 60_000 }, async (t) => {
  const { ask, seen } = await open(t, standIn, [kind]);
  assert.deepEqual(await ask(), { status: "failed", error: `${STEP_FAILED_CODE}: ${STEP_BROKE_ONCE}` });
  assert.deepEqual([seen.sent, seen.booked], [1, [[1, 110 / 1e6]]]);
  assert.deepEqual(await ask("Next."), { status: "completed" });
});
