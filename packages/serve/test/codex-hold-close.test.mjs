// A run holding between turns for its Codex clients (spec.attached) whose session closes under the hold with a message
// queued: the run ends as a closed session ends, and the queued message is never sent on the closed session
// (adapter-loop.ts holdForClients, afterHold). Driven from the real adapter loop, the harness's close in the test's hand.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Harness } from "@earendil-works/pi-durable";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };

test("the session closing under a hold with a message queued ends the run, and the message is never sent on it", { timeout: 30_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  // The harness's close, the test's: every reader of `harness.closed` waits on this one.
  const closed = Promise.withResolvers();
  const open = Harness.open;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open(...args);
    t.mock.method(harness.closed, "then", (yes, no) => closed.promise.then(yes, no));
    return harness;
  });
  const sends = [];
  const holding = Promise.withResolvers();
  const adapter = {
    id: "held-cli", check: () => [],
    async open(_spec, io) {
      return {
        state: "new",
        async send(text) {
          sends.push(text);
          io.onEvent({ type: "text", delta: "Answer." });
          io.onEvent({ type: "turn_end", status: "completed" });
        },
        async turnEnd() { return { status: "completed" }; },
        async interrupt() {}, async close() {},
      };
    },
  };
  const loop = createAdapterLoop(() => ({
    adapter, record: "loop", hooks, input: "Job", agentId: "agent-1",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    runCap: { capUsd: () => undefined, modelOf() {} },
    // A client attached: the run holds between turns, and says when it first looks.
    attached: { held: () => (holding.resolve(), true), used: () => {} },
    endPatch: async () => ({ costUsd: 0, metrics: {} }),
  }), { now: () => T0 })({
    journal: () => journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  t.mock.method(console, "warn", () => {});
  const ended = loop.start(claim);
  await holding.promise;
  // A message comes for the run's next turn, and its session closes before the hold looks again.
  await loop.command({ id: "cmd-1", kind: "steer", body: { text: "queued", answers: false } });
  closed.resolve();
  await ended;
  assert.deepEqual(sends, ["Job"], "nothing sent on the closed session");
  const row = await store.runs.get("run-1");
  assert.notEqual(row.status, "completed", `a closed session is no answer: ${row.state}/${row.status}`);
});
