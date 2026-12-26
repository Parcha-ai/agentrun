// The person stopped the run after its process was lost, and then wrote again: the host settles the open turn as stopped
// (settleOpenTurn). A call the lost turn left is answered once in OpenCode's transcript, and the message's turn runs none
// of them. On the pinned `opencode serve`, against a scripted provider: no network, no key.
//
// Without the pinned binary this skips; with AGENTRUN_OPENCODE_REQUIRE_BINARY=1 (CI) it fails.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";
import { findOpenCode } from "../dist/harness-opencode/binary.js";
import { verifyOpenCodeBinary } from "../dist/harness-opencode/verify.js";

const pinned = verifyOpenCodeBinary(findOpenCode());
const skip = pinned instanceof Error && process.env.AGENTRUN_OPENCODE_REQUIRE_BINARY !== "1" ? pinned.message : false;

/** A provider's answer: `calls` of the lookup tool, or `text`. */
function answer({ calls = [], text }, i) {
  const item = text === undefined ? undefined : { type: "message", id: `msg_${i}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  const events = [
    { type: "response.created", response: { id: `resp_${i}`, object: "response", created_at: 1, model: "gpt-test", status: "in_progress", output: [] } },
    ...calls.flatMap((q, at) => {
      const call = { type: "function_call", id: `fc_${i}_${at}`, call_id: `call_${q}`, name: "hands_lookup", arguments: JSON.stringify({ q }), status: "completed" };
      return [{ type: "response.output_item.added", output_index: at, item: { ...call, arguments: "" } }, { type: "response.function_call_arguments.delta", item_id: call.id, output_index: at, delta: call.arguments }, { type: "response.output_item.done", output_index: at, item: call }];
    }),
    ...(item ? [{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } }, { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text }, { type: "response.output_item.done", output_index: 0, item }] : []),
    { type: "response.completed", response: { id: `resp_${i}`, object: "response", created_at: 1, model: "gpt-test", status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } },
  ];
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

/** One session over its log: `open` gives it to a new process, as a restart does. The first answer calls the tool once for
 *  each of `calls`; every later one is text. */
function world(t, { calls = ["x"], gate = async () => "allow", call = async () => "found" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentrun-opencode-stopped-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = { bodies: [], asked: 0, gated: 0, ran: [], booked: [], lost: false };
  const adapter = openCodeAdapter({
    model: "gpt-test", provider: { origin: "https://provider.invalid", credential: () => "provider-secret" }, price: () => 0.125, sessionsDir: join(dir, "sessions"),
    fetch: async (_url, init) => {
      const i = w.bodies.push(JSON.parse(init.body)) - 1;
      return new Response(answer(i === 0 ? { calls } : { text: `answer ${i}` }, i), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  const lookup = {
    name: "lookup", description: "Look a thing up.", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] }, replay: "safe",
    // Once the first process is lost a call that runs answers at once: a row then fails on what ran, and never waits.
    call: async ({ q }, io) => (w.ran.push(q), { text: w.lost ? "ran again" : await call(q, io) }),
  };
  const store = memorySessionStore();
  w.open = async ({ signal = new AbortController().signal, as = gate, writer = (one) => one } = {}) => {
    const session = await adapter.open({ key: "s1", label: "root", system: ["HOST RULES"], tools: [lookup], context: "fresh" }, {
      writer: writer(await store.open("s1")), signal, onEvent: () => {},
      models: { beforeRequest: async () => void w.asked++, afterRequest: async (usage) => void w.booked.push(usage.usd) },
      gate: async (one) => (w.gated++, as(one)),
    });
    t.after(() => session.close().catch(() => undefined));
    return session;
  };
  /** The first process: it sends a message and is lost once `there` resolves. */
  w.lose = async (there, writer) => {
    const crash = new AbortController();
    const session = await w.open({ signal: crash.signal, writer });
    await session.send("go");
    await there;
    w.lost = true;
    crash.abort();
    await session.turnEnd().catch(() => undefined);
    await session.close();
  };
  /** The message's turn: it completes in one request, and answers what that request gave the model for each call. */
  w.message = async (session) => {
    await session.send("and now?");
    assert.equal((await session.turnEnd()).status, "completed");
    await session.close();
    const { input } = w.bodies.at(-1);
    return input.filter((item) => item.type === "function_call").map(({ call_id }) => [call_id, input.filter((item) => item.type === "function_call_output" && item.call_id === call_id).map(({ output }) => output)]);
  };
  return w;
}
const signalled = () => { let go; const there = new Promise((resolve) => (go = resolve)); return [there, go]; };
const untilCut = (io) => new Promise((_, no) => io.signal.addEventListener("abort", () => no(io.signal.reason), { once: true }));
const HELD = /agentrun: not run: the turn was stopped/;
const BEGUN = /agentrun: stopped: this call had begun/;

describe("a turn a person stopped, on the pinned OpenCode", { concurrency: 4 }, () => {
  for (const [what, says] of [["held", HELD], ["begun", BEGUN]]) for (const lost of [undefined, 0, 1, 2, 3]) {
    test(`a turn a person stopped: its ${what} call is not run by the next message${lost === undefined ? "" : `, a process lost again after ${lost} of the settle's writes`}`, { skip, timeout: 120_000 }, async (t) => {
      const [there, reached] = signalled();
      const w = world(t, { gate: async () => (what === "held" ? (reached(), { park: true }) : "allow"), call: async (_q, io) => (reached(), untilCut(io)) });
      await w.lose(there);
      const ran = [...w.ran];
      assert.deepEqual(ran, what === "held" ? [] : ["x"]);
      if (lost !== undefined) {
        let writes;
        const cut = await w.open({ as: async () => "allow", writer: (one) => ({ ...one, append: async (records) => { if (writes !== undefined && writes++ >= lost) throw new Error("the process was lost"); return one.append(records); } }) });
        writes = 0;
        await assert.rejects(cut.settleOpenTurn({ stopped: true }));
        await cut.close().catch(() => undefined);
      }
      const [asked, gated, booked] = [w.asked, w.gated, w.booked.length];
      const next = await w.open({ as: async () => "allow" });
      assert.equal(next.state, "open_turn", "still the turn that was stopped");
      await next.settleOpenTurn({ stopped: true });
      const read = await w.message(next);
      assert.deepEqual([w.ran, w.gated - gated, w.asked - asked], [ran, 0, 1], "no call run or asked about, and one request, the message's");
      assert.deepEqual([w.booked.slice(0, booked), w.booked.slice(booked)], [[0.125], [0.125]], "one booking before the stop and one for the message");
      assert.deepEqual(read.map(([id, outputs]) => [id, outputs.length]), [["call_x", 1]], "the model reads the call with one answer");
      assert.match(JSON.stringify(read[0][1]), says);
    });
  }

  // The host's tools run one at a time, so a call after the one that had begun was never asked about.
  test("a turn a person stopped with a call done, one begun and one waiting behind it: each reads as what it was, and none runs again", { skip, timeout: 120_000 }, async (t) => {
    const [there, reached] = signalled();
    const w = world(t, {
      calls: ["done", "begun", "waiting"],
      call: async (q, io) => (q === "done" ? "found it" : (reached(), untilCut(io))),
    });
    await w.lose(there);
    const [ran, gated] = [[...w.ran], w.gated];
    const next = await w.open({ as: async () => "allow" });
    await next.settleOpenTurn({ stopped: true });
    const read = new Map(await w.message(next));
    assert.deepEqual([w.ran, w.gated, w.booked], [ran, gated, [0.125, 0.125]]);
    assert.deepEqual(ran, ["done", "begun"]);
    for (const [call, says] of [["call_done", /found it/], ["call_begun", BEGUN], ["call_waiting", HELD]]) {
      assert.equal(read.get(call)?.length, 1, `${call} has one answer`);
      assert.match(JSON.stringify(read.get(call)), says);
    }
  });

  // Its result was recorded, and the process lost before OpenCode's own record of the call's end was.
  test("a turn a person stopped with a call that had ended, OpenCode's transcript not saying so yet: the message's turn reads its result once, and it never runs again", { skip, timeout: 120_000 }, async (t) => {
    const [there, reached] = signalled();
    const w = world(t, { call: async () => "found it" });
    let gone = false;
    await w.lose(there, (one) => ({ ...one, append: async (records) => {
      gone ||= records.some((record) => /opencode\.sync.*found it/.test(JSON.stringify(record)));
      if (gone) throw (reached(), new Error("the process was lost"));
      return one.append(records);
    } }));
    const [asked, gated, booked] = [w.asked, w.gated, w.booked.length];
    const next = await w.open({ as: async () => "allow" });
    assert.equal(next.state, "open_turn");
    await next.settleOpenTurn({ stopped: true });
    const read = await w.message(next);
    assert.deepEqual([w.ran, w.gated - gated, w.asked - asked, w.booked.slice(booked)], [["x"], 0, 1, [0.125]]);
    assert.deepEqual(read.map(([id, outputs]) => [id, outputs.length]), [["call_x", 1]]);
    assert.match(JSON.stringify(read[0][1]), /found it/);
  });

  test("a turn that ended any other way: its held call runs once with the next message, as before", { skip, timeout: 120_000 }, async (t) => {
    const [there, reached] = signalled();
    const w = world(t, { gate: async () => (reached(), { park: true }) });
    await w.lose(there);
    const next = await w.open({ as: async () => "allow" });
    await next.settleOpenTurn();
    await w.message(next);
    assert.deepEqual([w.ran, w.booked], [["x"], [0.125, 0.125]]);
  });
});
