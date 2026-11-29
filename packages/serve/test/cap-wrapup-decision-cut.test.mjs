// A decision its runner lost mid-call (the claim lost while the decision's request is out) is booked at the next claim's
// open, cut at its hold, before the cap's wrap-up reads the run: the decision session opens only for a decision of the
// claim that asks one, and a claim that hands the run back to the model asks none. Left unanswered, the wrap-up would read
// it as a request still in flight and count it at the lesser of its hold and one step and answer, while the cap holds it
// whole. pi through the adapter loop on the runner, the claim lost by killing its runner; no clock but the lease's.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeOpenSessions, hostTools, MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { reserveFor, WRAP_UP_TEXT, wrappingUp } = await import("../dist/wrap-up.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
const EVENT_WAIT_MS = 30_000;
after(closeOpenSessions);

// Each model request asks for OUTPUT tokens, held and billed at $0.01; a decision's hold is its input at $1 a million.
const OUTPUT = 4_096;
const HOLD = 0.01;
const MODEL_PRICED = Object.freeze({ id: MODEL, api: "anthropic-messages", price: { input: 0, output: (HOLD / OUTPUT) * 1e6 }, outputCeiling: OUTPUT });
const DECIDER = { id: "decider", api: "openrouter", price: { input: 1, output: 0 }, outputCeiling: null };
// What the run keeps back (R): a typical step ($0.01) and the least answer of a $0.01 request.
const R = reserveFor({ leastUsd: (HOLD * 1_024) / OUTPUT, step0Usd: HOLD, worstUsd: HOLD }, () => HOLD);
// Held so that, beside the two requests the run has made by the read, the decision whole leaves less than R; counted as a
// request in flight (min(hold, R) and one R for the conversation waiting) the read would run.
const OUT = 1 - 0.02 - R + 0.001;

/** Every tool result the provider got, in order, by the request that first carried it. */
function texts(requests) {
  const seen = new Map();
  for (const body of requests) {
    for (const part of (body.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : []))) {
      if (part.type !== "tool_result" || seen.has(part.tool_use_id)) continue;
      const blocks = typeof part.content === "string" ? [{ type: "text", text: part.content }] : part.content ?? [];
      seen.set(part.tool_use_id, blocks.filter((block) => block.type === "text").map((block) => block.text).join(""));
    }
  }
  return [...seen.values()];
}
const toldToWrapUp = (body) => texts([body]).at(-1) === WRAP_UP_TEXT;

test("a decision a lost claim left unanswered is booked at the next claim's open, cut at its hold, before the wrap-up reads it: the read beside it is refused, as the cap holds it whole", { timeout: 120_000 }, async (t) => {
  assert.equal(wrappingUp(1, 0.02 + OUT, R), true, "counted whole, the decision wraps the run up");
  assert.equal(wrappingUp(1, 0.02 + Math.min(OUT, R) + R, R), false, "counted as a request in flight, it would not");
  const { server, runners: [one, two], clock } = await stores({ runners: 2 });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const work = [];
  const ran = { read: 0 };
  let ledger;
  // A decision that is not replay-safe: admitted (its request booked and flushed), then out until the claim is lost, so
  // the next claim ends its call interrupted and never asks it again.
  const tools = {
    decide: {
      name: "decide", replaySafe: false,
      run: async () => {
        await ledger.decisions.admit({ kind: "decision", id: "d1", model: DECIDER, inputTokens: Math.round(OUT * 1e6) });
        work.push("admitted");
        return new Promise(() => {});
      },
    },
    read: { name: "read", replaySafe: true, run: async () => (ran.read++, "read") },
  };
  const requests = [];
  const scripted = scriptedOrigin([{ call: "decide" }, { call: "read" }, { say: "answered after the read" }], requests);
  const told = scriptedOrigin(Array.from({ length: 6 }, () => ({ say: "answered from what it had" })), requests);
  const fetch = (url, init) => (toldToWrapUp(JSON.parse(String(init.body))) ? told : scripted)(url, init);
  const spec = (_claim, run) => ((ledger = run.ledger), {
    adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" }, fetch, price: () => HOLD }),
    session: { key: "root", label: "root", system: ["Follow the script."], tools: hostTools(tools), context: "fresh" },
    input: "Follow the script.",
    runCap: { capUsd: () => 1, modelOf: () => MODEL_PRICED },
    hooks: quiet,
    gate: () => "allow",
  });
  const runners = [startRunner({ store: one, createLoop: createAdapterLoop(spec, { restartLimit: MAX_RESTARTS }), name: "runner-a", ...TIMING })];
  t.after(() => Promise.all(runners.map((runner) => runner.close())));
  await until(() => work.includes("admitted"), "the decision is admitted, its hold booked", EVENT_WAIT_MS);
  runners[0].kill();
  clock.skewMs = TIMING.leaseMs * 2;
  runners.push(startRunner({ store: two, createLoop: createAdapterLoop(spec, { restartLimit: MAX_RESTARTS }), name: "runner-b", ...TIMING }));
  const row = await until(async () => {
    const now = await server.runs.get("run-1");
    return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null && now;
  }, "the run's end", EVENT_WAIT_MS);
  assert.deepEqual(work, ["admitted"], "the decision was asked once, on the lost claim");
  assert.equal(ran.read, 0, `the read beside the lost decision was refused: ${JSON.stringify(texts(requests))}`);
  assert.equal(texts(requests).at(-1), WRAP_UP_TEXT, `the read's result is the wrap-up's words: ${JSON.stringify(texts(requests))}`);
  assert.deepEqual([row.state, row.summary], ["ended", null], `it answered from what it had: ${JSON.stringify(row)}`);

  // The decision session's one request is booked cut, at its hold.
  const entries = (await journalRecords(server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT)).entries;
  const key = entries.find((entry) => entry.kind === "agentrun.session.key" && /decision/.test(String(entry.data?.key)));
  assert.ok(key, "the decision opened the run's decision session");
  const conv = Number(key.data.conversation);
  const turns = entries.filter((entry) => Number(entry.conversationId) === conv && entry.kind === "runner.turn").map((entry) => entry.data);
  assert.equal(turns.length, 1, `booked once: ${JSON.stringify(turns)}`);
  assert.equal(turns[0].cut, true, `cut: ${JSON.stringify(turns)}`);
  assert.ok(Math.abs(turns[0].bookedUsd - OUT) < 1e-6, `at its hold: ${JSON.stringify(turns)}`);
});
