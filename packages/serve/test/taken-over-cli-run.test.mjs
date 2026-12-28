// The end of a run taken over after its CLI turn's end was stored and before its own was: it ends as that turn ended.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { observed, queue, recorder, release, STEADY_LEASE, stores, until, within } from "./runner-support.mjs";
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { runViewOverStore } = await import("../dist/store-view.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { CONTINUE_WORDS } = await import("../dist/runner/loop-contract.js");
const STEADY = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };

function standIn(turns, sent) {
  return {
    id: "stand-in-cli", capabilities: () => ({}), check: () => [],
    async open(_spec, io) {
      const log = await io.writer.read();
      let state = !log.some((record) => record.kind === "stand-in.sent") ? "new" : log.findLast((record) => record.kind.startsWith("stand-in.")).kind === "stand-in.sent" && turns[Math.min(sent.length, turns.length) - 1]?.halted ? "open_turn" : "idle";
      let turn;
      return {
        get state() { return state; },
        async send(text) {
          const { say, end, halted } = turns[Math.min(sent.length, turns.length - 1)];
          sent.push(text);
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          state = halted ? "open_turn" : "idle";
          turn = (async () => {
            if (say) io.onEvent({ type: "text", delta: say });
            io.onEvent({ type: "turn_end", ...end });
            return end;
          })();
        },
        async recover() { await this.send("AGAIN"); }, async settleOpenTurn() { await io.writer.append([{ kind: "stand-in.settled", data: null }]); state = "idle"; }, turnEnd: () => turn, async interrupt() {}, async close() {},
      };
    },
  };
}

/** Runs the turns; with `lost`, the first runner dies once turn `lost`'s end is stored and a second one takes over. */
async function play(t, turns, { lost = 0, by, between, endOfRun } = {}) {
  const opened = await stores({ runners: 2 });
  await queue(opened.server, "run-1");
  const sent = [];
  const createLoop = createAdapterLoop(() => ({
    adapter: standIn(turns, sent),
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    input: "Say hello.", runCap: { capUsd: () => undefined, modelOf: () => undefined }, record: "loop", hooks: quiet, gate: () => "allow", ...(endOfRun ? { agentId: "agent-1", endOfRun } : {}),
  }));
  const journalOf = async (row) => journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  const [died, takeover] = [recorder(), recorder()];
  const base = opened.runners[0];
  const journalHook = (claim) => new Proxy(base.journal(claim), {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
      return async (...args) => {
        const result = await value.apply(target, args);
        if (lost && !by && (await journalOf(await opened.server.runs.get("run-1"))).entries.filter((entry) => entry.kind === KINDS.turnEnd).length >= lost) died.dead = true;
        if (by?.(sent)) died.dead = true;
        return result;
      };
    },
  });
  const dying = new Proxy(base, { get: (target, property) => (property === "journal" ? journalHook : typeof target[property] === "function" ? target[property].bind(target) : target[property]) });
  const settled = async () => { let same = 0, seen = -1; await until(async () => { const now = await opened.server.runs.get("run-1"); same = ["ended", "failed", "stopped"].includes(now.state) && now.runner === null && seen === sent.length ? same + 1 : 0; seen = sent.length; return same > 8; }, "the run came to rest", 10_000); };
  const first = startRunner({ store: observed(dying, died), createLoop, name: "runner-a", ...STEADY });
  let last = first;
  t.after(async () => { await last.close(); await release(opened); });
  if (lost) {
    await until(async () => died.dead === true, "the turn ended on the record", 10_000);
    first.kill();
    assert.equal((await opened.server.runs.get("run-1")).state, "running");
    await between?.(opened);
    opened.clock.skewMs += STEADY.leaseMs * 2;
    const released = Promise.withResolvers();
    last = startRunner({ store: observed(opened.runners[1], takeover), createLoop, name: "runner-b", onEvent: (event) => event.type === "released" && event.runId === "run-1" && released.resolve(), ...STEADY });
    await within(released.promise, "runner-b released its claim", 10_000);
    await settled();
  } else await settled();
  const row = await opened.server.runs.get("run-1");
  const { entries } = await journalOf(row);
  const { view } = await runViewOverStore(opened.server, "run-1", { origin: "", serverSecrets: () => [], sealKey: undefined });
  const end = entries.findLast((entry) => entry.kind === KINDS.end)?.data;
  return { state: row.state, outcome: end?.outcome, summary: row.summary, cause: end?.cause, status: view.status, answer: view.result?.final_answer ?? null, error: view.error?.message, cost: view.cost, usage: view.usage,
    sent: sent.map((one) => (one === CONTINUE_WORDS ? "GO ON" : one)), turnEnds: entries.filter((entry) => entry.kind === KINDS.turnEnd).map((entry) => entry.data.status), ends: entries.filter((entry) => entry.kind === KINDS.end).length,
    errorRows: entries.filter((entry) => entry.kind === "pi.assistant").length };
}

const failed = { status: "failed", error: "API Error: 500 the service gave no answer" };
const CASES = {
  "failed, half an answer": [{ say: "The first half", end: failed }],
  "failed, no text": [{ end: failed }],
  "failed with no words": [{ say: "The first half", end: { status: "failed" } }],
  "interrupted on its own": [{ say: "The first half", end: { status: "interrupted" } }],
  "failed, halted: its session reads it open": [{ say: "The first half", end: failed, halted: true }],
  "failed, halted, no text": [{ end: failed, halted: true }],
  "interrupted, its session reads it open": [{ say: "The first half", end: { status: "interrupted" }, halted: true }],
  "completed": [{ say: "Hello.", end: { status: "completed" } }],
  "completed, cut at the model's limit": [{ say: "Hello, and", end: { status: "completed", stopReason: "length", outputTokens: 10 } }],
  "the model login's limit": [{ say: "The first half", end: { status: "failed", error: "chatgpt_usage_limit_reached: your plan's limit is reached" } }],
};
for (const [name, turns] of Object.entries(CASES)) test(`taken over: ${name}`, async (t) => {
  const kept = await play(t, turns);
  const over = await play(t, turns, { lost: 1 });
  assert.deepEqual(over, kept);
});
test("taken over: a person's stop beats the turn's failure", async (t) => {
  const over = await play(t, CASES["failed, half an answer"], { lost: 1, between: (opened) => sendCommand(opened.server, "run-1", { kind: "stop" }) });
  assert.equal(over.state, "stopped");
});
test("taken over: no answer, then the go-on turn failed", async (t) => {
  const turns = [{ end: { status: "completed" } }, { end: failed }];
  const kept = await play(t, turns);
  const over = await play(t, turns, { lost: 2 });
  assert.deepEqual(over, kept);
});

for (const [name, end] of Object.entries({ failed, interrupted: { status: "interrupted" }, completed: { status: "completed" } })) test(`taken over: the job done, its end-of-run turn ${name}`, async (t) => {
  const turns = [{ say: "Hello.", end: { status: "completed" } }, { say: "a note", end }];
  const endOfRun = async (input) => { await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 5_000 }); return undefined; };
  const kept = await play(t, turns, { endOfRun });
  const over = await play(t, turns, { endOfRun, lost: 1, by: (sent) => sent.length >= 2 });
  assert.equal(kept.state, "ended");
  assert.deepEqual({ ...over, sent: 0, turnEnds: 0 }, { ...kept, sent: 0, turnEnds: 0 });
});
for (const halted of [false, true]) for (const [name, end] of Object.entries({ failed, interrupted: { status: "interrupted" }, completed: { status: "completed" } })) if (!(halted && name === "completed")) test(`taken over: a message waits behind a turn that ${name}${halted ? ", read open" : ""}`, async (t) => {
  const turns = [{ say: "The first half", end, halted }, { say: "Hello.", end: { status: "completed" } }];
  const over = await play(t, turns, { lost: 1, between: (opened) => sendCommand(opened.server, "run-1", { kind: "steer", body: { text: "and one more thing", message_id: "m1" } }) });
  assert.deepEqual({ state: over.state, sent: over.sent }, { state: "ended", sent: ["Say hello.", "and one more thing"] });
});
