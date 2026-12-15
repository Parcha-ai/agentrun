// A resumed call waits for the answer on its way with the claim's first command delivery.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createApprovalReads as readsOf } from "../dist/runner/loop/approval-reads.js";
import { sendCommand } from "../dist/runner/commands.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

// Only the loop knows when it checked the inbox. Observe the real read to reach the wait
// without sleeping. The loop installs its wake in the same turn, before our promise resumes.
let observeNextClaim;
export function createApprovalReads(live) {
  const reads = readsOf(live);
  const observe = observeNextClaim;
  if (!observe) return reads;
  observeNextClaim = undefined;
  if (typeof reads.inboxAnswer !== "function") throw new Error("missing approval inbox reader");
  return {
    ...reads,
    inboxAnswer(id) {
      const row = reads.inboxAnswer(id);
      observe(id, row);
      return row;
    },
  };
}

let createAdapterLoop;
before(async () => {
  const driver = new URL("../dist/runner/adapter-loop.js", import.meta.url).href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === driver && specifier === "./loop/approval-reads.js") {
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    ({ createAdapterLoop } = await import(driver));
  } finally {
    hook.deregister();
  }
});

async function resume(t, kind) {
  const { CATALOG, WIRE, parkingCli } = await import("./fixtures/parking-cli.mjs");
  const { store } = await storeOn(t);
  await queued(store);
  const ran = [];
  const write = {
    name: WIRE, description: "Writes a note.", inputSchema: { type: "object" }, replay: "never",
    call: async (args) => { ran.push(args); return { text: "done" }; },
  };
  const mcp = {
    tools: [write], catalogOf: (name) => name === WIRE ? CATALOG : undefined,
    priceOf: () => undefined, argumentsOf: () => undefined, effectOf: () => "write",
    fresh: async () => {}, release: () => {},
  };
  const cli = parkingCli([]);
  const verdicts = [];
  const adapter = {
    ...cli,
    open: (spec, io) => cli.open(spec, {
      ...io, async gate(call) {
        const verdict = await io.gate(call);
        verdicts.push(verdict);
        return verdict;
      },
    }),
  };
  const make = createAdapterLoop(() => ({
    adapter, input: "Write the note.", record: "loop", gate: () => "ask", mcp,
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
  }), { now: () => T0, tracing: Promise.resolve(undefined) });
  const start = async (runner, delivered) => {
    const claim = await store.claim("run-1", runner, { leaseMs: 60_000 });
    const loop = make({
      journal: () => store.journal(claim), delivered, signal: new AbortController().signal,
      flush: () => store.flush(), redact: heldRedactor((text) => text),
    });
    if (observeNextClaim) throw new Error("approval inbox observer did not attach to the loop");
    return { loop, claim, done: loop.start(claim) };
  };

  const first = await start("first", Promise.resolve());
  const parked = await first.done;
  await store.flush();
  await store.release(first.claim, { state: "parked" });
  const command = await sendCommand(store, "run-1", { kind, body: kind === "approve" ? { approval: "call-1" } : {} });

  // A claim from parked awaits first delivery before recovering its session. Hand it back
  // before delivery so the next runner takes over a running turn with the answer still due.
  const resumed = await store.claim("run-1", "draining", { leaseMs: 60_000 });
  await store.release(resumed, { cut: "drain" });

  const delivered = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const lookups = [];
  let dispatching = false;
  observeNextClaim = (id, row) => {
    lookups.push([id, row?.id]);
    // A missing await would otherwise spin synchronously, starving even the test timeout.
    if (!dispatching && lookups.length > 1) throw new Error("inbox read again before dispatch");
    waiting.resolve();
  };
  const { loop, claim, done } = await start("next", delivered.promise);
  try {
    await Promise.race([waiting.promise, done]);
    assert.deepEqual(lookups[0], ["call-1", undefined], "the inbox observer must see the resumed call's first miss");
    assert.equal(lookups.length, 1, "the resumed call must suspend after its first inbox miss");
    assert.equal(claim.from, "running");
    assert.equal(parked.state, "parked");
    assert.deepEqual(verdicts, [{ park: true }]);
    dispatching = true;
    if (kind === "approve") {
      const result = await loop.command(command);
      assert.deepEqual(lookups[1], ["call-1", command.id], "approval wakes the waiting call to read its row");
      assert.deepEqual(result, { taken: true });
    } else {
      await loop.stop({ kind: "command", commandId: command.id });
      assert.deepEqual(verdicts[1], { park: true }, "stop returns a park verdict to the waiting call");
    }
    const end = await done;
    await store.flush();
    const row = await store.runs.get("run-1");
    const entries = await journalEntries(store.journal(claim), BACKGROUND_CONTEXT);
    const answers = entries.filter((entry) => entry.kind === "agentrun.answer").map(({ data }) => data);
    const taken = (await store.commands("run-1", 0)).find((c) => c.id === command.id);
    assert.ok(taken?.takenAt != null, "the command was taken");
    assert.equal(end.state, row.state);
    assert.equal(lookups.length, 2);
    assert.equal(verdicts.length, 2);
    return { ran, verdict: verdicts[1], state: row.state, answers };
  } finally {
    delivered.resolve();
  }
}

test("approval wakes an in-claim wait and runs the call once", { timeout: 15_000 }, async (t) => {
  const { ran, verdict, state, answers } = await resume(t, "approve");
  assert.equal(verdict, "allow");
  assert.deepEqual(ran, [{ path: "notes.md" }]);
  assert.equal(state, "ended");
  assert.deepEqual(answers, [{ callId: "call-1", approved: true, decision: "allow", answeredAt: new Date(T0).toISOString() }]);
});

test("stop wakes an in-claim wait, parks the call and withdraws its ask", { timeout: 15_000 }, async (t) => {
  const { ran, state, answers } = await resume(t, "stop");
  assert.deepEqual(ran, []);
  assert.equal(state, "stopped");
  assert.deepEqual(answers, [{ callId: "call-1", approved: false, decision: "withdrawn", answeredAt: new Date(T0).toISOString() }]);
});
