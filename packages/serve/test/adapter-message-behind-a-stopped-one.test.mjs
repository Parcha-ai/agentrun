// A message that comes while the turn of a stopped one is still ending: it waits for that end, and is a turn of its own,
// for the next turn is the one that carries the stopped words. The session is a scripted stand-in, whose stop the test ends,
// over the real loop, runner and store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { observed, queue, recorder, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const STOPPED = "11111111-1111-4111-8111-111111111111";
const NEXT = "22222222-2222-4222-8222-222222222222";

test("a message that comes while a stopped message's turn is still ending joins no turn: it is the next one", { timeout: 60_000 }, async (t) => {
  const opened = await stores({ runners: 1 });
  const seen = [];
  const turns = [];
  let here = true;
  let stopping;
  const adapter = {
    id: "stand-in-cli",
    check: () => [],
    async open(_spec, io) {
      let state = "new";
      return {
        get state() { return state; },
        async send(text) {
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          state = "running";
          let end;
          turns.push(new Promise((resolve) => (end = resolve)));
          turns.at(-1).end = (status) => {
            state = "idle";
            io.onEvent({ type: "turn_end", status });
            end({ status });
          };
          seen.push(`turn ${text}`);
        },
        async steer(text) { seen.push(`joined ${text}`); },
        async recover() {},
        async settleOpenTurn() {},
        turnEnd: () => turns.at(-1),
        interrupt: () => new Promise((resolve) => {
          seen.push("stop");
          stopping = () => (turns.at(-1).end("interrupted"), resolve());
        }),
        async close() {},
      };
    },
  };
  const kept = new Set([STOPPED]);
  await queue(opened.server, "run-1");
  const createLoop = createAdapterLoop(() => ({
    adapter, hooks: { beforeIntent: async () => {}, beforeResult: async () => {} }, record: "loop", input: "Go.", agentId: "agent-1",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    attached: { held: () => here, used() {}, idle: () => false, stopped: (id) => kept.has(id), begun: (id) => kept.delete(id) },
  }));
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-0", ...TIMING });
  t.after(async () => {
    here = false;
    await runner.close().catch(() => {});
    await release(opened);
  });
  const say = (text, id) => sendCommand(opened.server, "run-1", { kind: "steer", body: { text, message_id: id } });
  const handed = (id) => until(async () => (await opened.server.commands("run-1", 0)).some(({ body }) => body?.message_id === id), "the message's row", 10_000);

  await until(() => seen.length === 1, "the first turn", 20_000);
  await say("drop 2", STOPPED);
  await handed(STOPPED);
  turns[0].end("completed");
  await until(() => stopping, "the stopped message's turn is told to stop", 20_000);
  await say("say 3", NEXT);
  await handed(NEXT);
  // Many times the runner's own look for its messages (commandPollMs).
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(seen, ["turn Go.", "turn drop 2", "stop"], "it waits for the stopped turn's end");
  stopping();
  await until(() => seen.length === 4, "the next turn", 20_000);
  assert.deepEqual(seen, ["turn Go.", "turn drop 2", "stop", "turn say 3"]);
  turns.at(-1).end("completed");
});

for (const [whose, news] of [["a person's message", {}], ["a worker's news", { answers: false, mid_turn: true, origin: { kind: "trigger", trigger_id: "trg_1", source: "run", owner: true } }]]) test(`${whose} that comes while a person's stop ends the turn joins nothing in it: it is one turn, the next`, { timeout: 60_000 }, async (t) => {
  const opened = await stores({ runners: 1 });
  const seen = [];
  let here = true;
  let state = "new";
  let end, escape;
  const adapter = {
    id: "stand-in-cli",
    check: () => [],
    async open(_spec, io) {
      let turn;
      return {
        get state() { return state; },
        async send(text) {
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          state = "running";
          turn = new Promise((resolve) => (end = (status) => (io.onEvent({ type: "turn_end", status }), resolve({ status }))));
          seen.push(`turn ${text}`);
        },
        async steer(text) { seen.push(`joined ${text}`); },
        holds: () => false,
        async recover() { seen.push("taken up again"); },
        async stopUnread() {},
        async settleOpenTurn({ givenBack }) { state = "idle"; seen.push(`settled, ${givenBack.length} given back`); },
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
  await queue(opened.server, "run-1");
  const createLoop = createAdapterLoop((_claim, run) => {
    escape = run.escape;
    return {
      adapter, hooks: { beforeIntent: async () => {}, beforeResult: async () => {} }, record: "loop", input: "Go.", agentId: "agent-1",
      session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
      attached: { held: () => here, used() {}, idle: () => false, stopped: () => false, begun: () => false },
    };
  });
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-0", ...TIMING });
  t.after(async () => {
    here = false;
    await runner.close().catch(() => {});
    await release(opened);
  });
  await until(() => seen.length === 1, "the first turn", 20_000);
  // The stop cut the turn, and its end is not with the runner yet.
  await escape();
  state = "open_turn";
  await sendCommand(opened.server, "run-1", { kind: "steer", body: { text: "say 3", message_id: NEXT, ...news } });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(seen, ["turn Go."], "it is not handed over");
  end("interrupted");
  await until(() => seen.length === 3, "the next turn", 20_000);
  assert.deepEqual(seen, ["turn Go.", "settled, 0 given back", "turn say 3"]);
  state = "idle";
  end("completed");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(seen.length, 3, "once");
});

test("a message handed over while the turn's request waits to be let go is not in it: stopped then, that message is the next turn", { timeout: 60_000 }, async (t) => {
  const opened = await stores({ runners: 1 });
  const seen = [];
  const [admitting, letGo] = [Promise.withResolvers(), Promise.withResolvers()];
  const model = { id: "stand-in-model", api: "anthropic-messages", price: { input: 1, output: 1 }, outputCeiling: 4_096 };
  let here = true;
  let state = "new";
  let end, escape, asked;
  const adapter = {
    id: "stand-in-cli",
    check: () => [],
    async open(_spec, io) {
      let turn;
      return {
        get state() { return state; },
        async send(text) {
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          state = "running";
          turn = new Promise((resolve) => (end = (status) => (io.onEvent({ type: "turn_end", status }), resolve({ status }))));
          seen.push(`turn ${text}`);
          if (seen.length > 1) return;
          asked = io.models.beforeRequest({ key: "root", label: "root", model: model.id, turn: 1, maxTurns: null, spentUsd: 0, inFlight: [], inputTokensMax: 1_000, outputTokensAsked: 1_000, outputTokensLeast: 1_000 });
          asked.then(() => seen.push("asked"));
        },
        async steer(text, id) {
          seen.push(`joined ${text}`);
          io.onEvent({ type: "message_taken", ids: [id], next: true });
        },
        holds: () => false,
        async recover() { seen.push("taken up again"); },
        async stopUnread() {},
        async settleOpenTurn({ givenBack }) { state = "idle"; seen.push(`settled, ${givenBack.length} given back`); },
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
  await queue(opened.server, "run-1");
  const createLoop = createAdapterLoop((_claim, run) => {
    escape = run.escape;
    return {
      adapter, hooks: { beforeIntent: async () => {}, beforeResult: async () => {} }, record: "loop", input: "Go.", agentId: "agent-1",
      session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
      runCap: { capUsd: () => 5, modelOf: () => model, async turnBudget() {
        admitting.resolve();
        await letGo.promise;
        return { spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, guardUsd: 1000 };
      } },
      attached: { held: () => here, used() {}, idle: () => false, stopped: () => false, begun: () => false },
    };
  });
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-0", ...TIMING });
  t.after(async () => {
    here = false;
    letGo.resolve();
    await runner.close().catch(() => {});
    await release(opened);
  });
  await admitting.promise;
  await sendCommand(opened.server, "run-1", { kind: "steer", body: { text: "say 3", message_id: NEXT } });
  await until(() => seen.includes("joined say 3"), "the message is handed over", 20_000);
  letGo.resolve();
  await until(() => seen.includes("asked"), "the request leaves", 20_000);
  await escape();
  state = "open_turn";
  end("interrupted");
  await until(() => seen.length === 5, "the next turn", 20_000);
  assert.deepEqual(seen, ["turn Go.", "joined say 3", "asked", "settled, 1 given back", "turn say 3"]);
  state = "idle";
  end("completed");
});
