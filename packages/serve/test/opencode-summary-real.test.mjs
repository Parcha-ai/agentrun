// A conversation that outgrows its window, on the pinned OpenCode against a scripted provider: OpenCode sums it up and the
// task goes on. No text of the summary reaches the answer, a summary that fails or is cut short costs the model nothing
// of the conversation, and a turn has one answer. No network, no key.
//
// Without the pinned binary this skips; with AGENTRUN_OPENCODE_REQUIRE_BINARY=1 (CI) it fails.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { findOpenCode } from "../dist/harness-opencode/binary.js";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";
import { verifyOpenCodeBinary } from "../dist/harness-opencode/verify.js";

const pinned = verifyOpenCodeBinary(findOpenCode());
const skip = pinned instanceof Error && process.env.AGENTRUN_OPENCODE_REQUIRE_BINARY !== "1" ? pinned.message : false;
const ROOT = mkdtempSync(join(tmpdir(), "agentrun-opencode-summary-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const QUESTION = "Read all the files.";
const FOLLOW_UP = "Short question: what did you find?";
const refusal = (error) => new Response(JSON.stringify({ error }), { status: 400, headers: { "content-type": "application/json" } });

function answer(i, size, step) {
  const cut = step.cut ? { type: "response.incomplete", response: { id: `resp_${i}`, object: "response", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: size, output_tokens: 20, input_tokens_details: { cached_tokens: 0 } } } } : undefined;
  const item = step.text === undefined
    ? { type: "function_call", id: `fc_${i}`, call_id: `call_${i}`, name: "hands_lookup", arguments: JSON.stringify({ q: String(i) }), status: "completed" }
    : { type: "message", id: `m_${i}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: step.text, annotations: [] }] };
  const events = [
    { type: "response.output_item.added", output_index: 0, item: step.text === undefined ? { ...item, arguments: "" } : { ...item, content: [] } },
    ...(step.text === undefined ? [] : [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: step.text }]),
    { type: "response.output_item.done", output_index: 0, item },
    cut ?? { type: "response.completed", response: { id: `resp_${i}`, object: "response", status: "completed", usage: { input_tokens: size, output_tokens: 20, input_tokens_details: { cached_tokens: 0 } } } },
  ];
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A session whose model reads `reads` files, then answers. `onSummary(n)` may answer the n-th summary request itself;
 *  a request past `limit` tokens is refused as too long. */
function world({ window = 128_000, reads, chars = 80_000, onSummary = () => undefined, limit = Infinity }) {
  // The provider's own limit in tokens, which a test may lower on the way.
  const sessionsDir = mkdtempSync(join(ROOT, "sessions-"));
  const w = { seen: [], said: [], results: [], booked: 0, answerNow: false, limit };
  let calls = 0;
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const input = JSON.stringify(body.input);
    const i = w.seen.length;
    const size = Math.ceil(input.length / 4) + 500;
    const summary = !body.tools?.length;
    w.seen.push({ size, summary, question: input.includes(QUESTION), followUp: input.includes(FOLLOW_UP), summed: input.includes("THE-SUMMARY"), files: new Set(input.match(/FILE-\d+/g) ?? []).size });
    if (summary) return onSummary(w.seen.filter((r) => r.summary).length, init, (step) => answer(i, size, step)) ?? answer(i, size, { text: "THE-SUMMARY" });
    if (size > w.limit) return refusal({ message: "Your input exceeds the context window of this model. Please adjust your input and try again.", type: "invalid_request_error", param: "input", code: "context_length_exceeded" });
    if (w.answerNow || calls >= reads) return answer(i, size, { text: w.answerNow ? "SECOND-ANSWER" : "FIRST-ANSWER" });
    calls++;
    return answer(i, size, {});
  };
  const adapterAt = (contextWindow) => openCodeAdapter({ model: "gpt-5.5", contextWindow, provider: { origin: "https://provider.invalid", credential: () => "provider-secret" }, price: () => 0, sessionsDir, fetch });
  const lookup = { name: "lookup", description: "Look a thing up.", inputSchema: { type: "object", properties: { q: { type: "string" } } }, replay: "safe", call: async ({ q }) => ({ text: `FILE-${q} ${"word ".repeat(chars / 5)}` }) };
  const store = memorySessionStore();
  w.open = async (context = "fresh", at = window) => {
    const io = {
      writer: await store.open("s"), models: { beforeRequest: async () => ({ turn: 1 }), afterRequest: async () => void w.booked++ }, signal: AbortSignal.timeout(55_000),
      onEvent: (e) => { if (e.type === "text") w.said.push(e.delta); else if (e.type === "tool_end") w.results.push(JSON.stringify(e).length); },
    };
    const session = await adapterAt(at).open({ key: "s", label: "task", system: ["You answer."], tools: [lookup], context }, io);
    return { ask: async (text) => { await session.send(text); return session.turnEnd(); }, send: (text) => session.send(text), end: () => session.turnEnd(), interrupt: () => session.interrupt(), close: async () => { await session.close(); await io.writer.close?.(); } };
  };
  return w;
}
const followUp = async (w, s) => {
  w.answerNow = true;
  w.said.length = 0;
  const end = await s.ask(FOLLOW_UP);
  assert.equal(end.status, "completed", JSON.stringify(end));
  assert.equal(w.said.join(""), "SECOND-ANSWER");
  assert.ok(w.seen.at(-1).followUp, "the model reads the new question");
};
const summaries = (w) => w.seen.filter((r) => r.summary);

describe("a conversation that outgrows its window", { concurrency: 3 }, () => {
  for (const [window, chars, reads] of [[128_000, 80_000, 9], [32_000, 40_000, 12]]) {
    test(`at ${window} tokens it is summed up and the task goes on: later results are whole again, and the summary is no part of the answer`, { skip, timeout: 60_000 }, async () => {
      const w = world({ window, chars, reads });
      const s = await w.open();
      try {
        assert.deepEqual(await s.ask(QUESTION), { status: "completed" });
        assert.equal(w.said.join(""), "FIRST-ANSWER");
        assert.equal(w.results.length, reads);
        const at = w.seen.findIndex((r) => r.summary);
        assert.ok(w.seen[at + 1].size < w.seen[at - 1].size / 2, "the conversation after it is shorter");
        assert.ok(w.seen[at + 1].summed, "and holds the summary");
        assert.ok(Math.max(...w.results.slice(at)) > Math.min(...w.results.slice(0, at)), "a result after it has room again");
        assert.ok(w.seen.every((r) => r.size < window), "no request is past the window");
        await followUp(w, s);
        assert.equal(w.booked, w.seen.length, "each request is booked once");
      } finally {
        await s.close();
      }
    });
  }

  test("a summary the provider refuses is asked for once and ends the turn in its words; the next message sums up the whole conversation again", { skip, timeout: 60_000 }, async () => {
    const w = world({ reads: 9, onSummary: (n) => (n === 1 ? refusal({ message: "no summary today", type: "invalid_request_error" }) : undefined) });
    const s = await w.open();
    try {
      const end = await s.ask(QUESTION);
      assert.equal(end.status, "failed");
      assert.match(end.error, /no summary today/);
      assert.equal(summaries(w).length, 1);
      await followUp(w, s);
      const [first, second] = summaries(w);
      assert.ok(second.question && second.files >= first.files, `the second summary covers what the first did: ${JSON.stringify([first, second])}`);
    } finally {
      await s.close();
    }
  });

  for (const [name, step, words] of [["cut at the model's output limit", { text: "HALF-A-SUMMARY", cut: true }, /cut at the model's output limit/], ["empty", { text: "" }, /back empty/]]) {
    test(`a summary that comes ${name} ends the turn, asked for once; the next message sums up the whole conversation again`, { skip, timeout: 60_000 }, async () => {
      const w = world({ reads: 9, onSummary: (n, _init, say) => (n === 1 ? say(step) : undefined) });
      const s = await w.open();
      try {
        const end = await s.ask(QUESTION);
        assert.equal(end.status, "failed", JSON.stringify(end));
        assert.match(end.error, words);
        assert.match(end.error, /, so the turn ends here\.$/, "the turn is what ends: a queued message still runs");
        assert.ok(w.seen.at(-1).summary, "nothing is asked over it");
        assert.equal(summaries(w).length, 1);
        assert.equal(w.said.join(""), "");
        await followUp(w, s);
        const [first, second, ...more] = summaries(w);
        assert.equal(more.length, 0);
        assert.ok(second.question && second.files >= first.files, JSON.stringify([first, second]));
      } finally {
        await s.close();
      }
    });
  }

  test("a message sent while the summary is written runs after the turn that ends on it", { skip, timeout: 60_000 }, async () => {
    let asked, release;
    const atSummary = new Promise((resolve) => { asked = resolve; });
    const queued = new Promise((resolve) => { release = resolve; });
    const w = world({ reads: 9, onSummary: (n, _init, say) => {
      if (n > 1) return undefined;
      asked();
      return queued.then(() => say({ text: "" }));
    } });
    const s = await w.open();
    try {
      await s.send(QUESTION);
      await atSummary;
      const first = s.end();
      // The session holds it until the turn in flight ends.
      const sent = s.send(FOLLOW_UP);
      w.answerNow = true;
      release();
      const end = await first;
      assert.equal(end.status, "failed", JSON.stringify(end));
      assert.match(end.error, /back empty, so the turn ends here\.$/);
      await sent;
      const next = await s.end();
      assert.equal(next.status, "completed", JSON.stringify(next));
      assert.equal(w.said.join(""), "SECOND-ANSWER");
      assert.ok(w.seen.at(-1).followUp, "the model reads the waiting message");
    } finally {
      await s.close();
    }
  });

  test("a person's stop while the summary is written, in a session that stays open: the next message reads the whole conversation again, with one answer", { skip, timeout: 60_000 }, async () => {
    let asked;
    const atSummary = new Promise((resolve) => { asked = resolve; });
    const w = world({ reads: 9, onSummary: (n, init) => {
      if (n > 1) return undefined;
      asked();
      return new Response(new ReadableStream({ start: (c) => { c.enqueue(new TextEncoder().encode(": open\n\n")); init.signal?.addEventListener("abort", () => c.error(init.signal.reason), { once: true }); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    } });
    const s = await w.open();
    try {
      await s.send(QUESTION);
      await atSummary;
      const ended = s.end();
      await s.interrupt();
      assert.equal((await ended).status, "interrupted");
      await followUp(w, s);
      const [first, second, ...more] = summaries(w);
      assert.equal(more.length, 0);
      assert.ok(second.question && second.files >= first.files, JSON.stringify([first, second]));
    } finally {
      await s.close();
    }
  });

  test("a session closed while its summary is written goes on from the whole conversation", { skip, timeout: 60_000 }, async () => {
    let asked;
    const atSummary = new Promise((resolve) => { asked = resolve; });
    const w = world({ reads: 9, onSummary: (n, init) => {
      if (n > 1) return undefined;
      asked();
      return new Response(new ReadableStream({ start: (c) => { c.enqueue(new TextEncoder().encode(": open\n\n")); init.signal?.addEventListener("abort", () => c.error(init.signal.reason), { once: true }); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    } });
    const before = await w.open();
    await before.send(QUESTION);
    await atSummary;
    await before.close();
    const s = await w.open("resume");
    try {
      await followUp(w, s);
      const [first, second] = summaries(w);
      assert.ok(second.question && second.files >= first.files, JSON.stringify([first, second]));
    } finally {
      await s.close();
    }
  });

  test("a conversation already past its summary point when it is opened again is summed up before the new question is answered", { skip, timeout: 60_000 }, async () => {
    // Filled at a wider window, where no summary was due, and opened again at a narrower one.
    const w = world({ window: 400_000, reads: 6 });
    const before = await w.open();
    assert.deepEqual(await before.ask(QUESTION), { status: "completed" });
    await before.close();
    assert.equal(summaries(w).length, 0);
    const s = await w.open("resume", 128_000);
    try {
      const at = w.seen.length;
      assert.ok(w.seen.at(-1).size > 111_616, `past the summary point: ${w.seen.at(-1).size}`);
      await followUp(w, s);
      assert.ok(w.seen[at].summary, "the first request is the summary");
      assert.equal(summaries(w).length, 1);
      assert.ok(w.seen.at(-1).size < 111_616, String(w.seen.at(-1).size));
    } finally {
      await s.close();
    }
  });

  test("a request the provider refuses as too long is summed up, and the turn that then answers has completed", { skip, timeout: 60_000 }, async () => {
    const w = world({ reads: 9, limit: 85_000 });
    const s = await w.open();
    try {
      assert.deepEqual(await s.ask(QUESTION), { status: "completed" });
      assert.equal(w.said.join(""), "FIRST-ANSWER");
      assert.equal(summaries(w).length, 1);
    } finally {
      await s.close();
    }
  });

  for (const [files, chars, limit] of [["one file", 12_000, 3_500], ["a few files", 6_000, 3_000]]) test(`a provider that goes on refusing for length, with room for ${files} after a summary, ends the turn in its words after two summaries`, { skip, timeout: 60_000 }, async (t) => {
    // Its own limit is far under the window the session runs at.
    const w = world({ reads: 30, chars, limit });
    const s = await w.open();
    try {
      const end = await s.ask(QUESTION);
      t.diagnostic(`${w.seen.length} requests, ${summaries(w).length} of them summaries: ${w.seen.map((r) => `${r.summary ? "S" : ""}${r.size}`).join(" ")}`);
      assert.equal(end.status, "failed", JSON.stringify(end));
      assert.match(end.error, /exceeds the context window of this model.*refused for length again after the conversation was summed up 2 times/s);
      assert.equal(summaries(w).length, 2);
      assert.ok(w.seen.length <= 14, String(w.seen.length));
    } finally {
      await s.close();
    }
  });

  test("a question that is itself refused as too long is summed up before and answered once", { skip, timeout: 60_000 }, async () => {
    // OpenCode writes the question again after the summary, as a message of its own.
    const w = world({ reads: 3, chars: 6_000 });
    const s = await w.open();
    try {
      assert.deepEqual(await s.ask(QUESTION), { status: "completed" });
      w.limit = 4_000;
      await followUp(w, s);
      assert.equal(summaries(w).length, 1);
    } finally {
      await s.close();
    }
  });

  test("an answer that itself fills the window ends the turn: no second answer over it, and the next message begins with the summary", { skip, timeout: 60_000 }, async () => {
    const w = world({ reads: 7 });
    const s = await w.open();
    try {
      assert.deepEqual(await s.ask(QUESTION), { status: "completed" });
      assert.equal(w.said.join(""), "FIRST-ANSWER");
      assert.equal(summaries(w).length, 0, "nothing is paid for after the answer");
      assert.equal(w.booked, w.seen.length);
      await followUp(w, s);
      assert.equal(summaries(w).length, 1);
    } finally {
      await s.close();
    }
  });
});
