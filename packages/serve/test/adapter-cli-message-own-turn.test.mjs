// A message to a run that is over runs as its own turn, alone. The CLI is a scripted stand-in, over the real loop, runner
// and store.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as cap from "@parcha/agentrun-kernel/kernel/cap";
import { observed, queue, recorder, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
const MODEL = { id: "stand-in-model", api: "openai-responses", price: { input: 1, output: 1 }, outputCeiling: 4_096 };
const LAUNCH_CAP = 0.003;
const FIRST_RAISE = 0.005;
const FOLLOW_UP = cap.followUpOf(FIRST_RAISE).text;

/** One request of `models`, at $0.002, booked. */
async function request(models) {
  const ticket = await models.beforeRequest({ key: "root", label: "root", model: MODEL.id, turn: 1, maxTurns: null, spentUsd: 0, inFlight: [], inputTokensMax: 1_000, outputTokensAsked: 1_000, outputTokensLeast: 1_000 });
  await models.afterRequest({ input: 1_000, output: 1_000, cacheRead: 0, usd: 0.002 }, ticket);
}

/** A capped run whose CLI makes `requests[n]` model requests in its nth turn (none once the list is over). */
async function run(t, { requests }) {
  const opened = await stores({ runners: 1 });
  const sent = [];
  const adapter = {
    id: "stand-in-cli",
    check: () => [],
    async open(_spec, io) {
      const started = (await io.writer.read()).length > 0;
      let turn;
      const says = (end, text) => {
        if (text) io.onEvent({ type: "text", delta: text });
        io.onEvent({ type: "turn_end", ...end });
        return end;
      };
      return {
        state: started ? "idle" : "new",
        async send(text) {
          sent.push(text);
          const asks = requests[sent.length - 1] ?? 0;
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          turn = (async () => {
            try {
              for (let made = 0; made < asks; made++) await request(io.models);
            } catch (error) {
              return says({ status: "failed", error: String(error?.message) });
            }
            return says({ status: "completed" }, `Answer ${sent.length}.`);
          })();
        },
        async recover() {},
        async settleOpenTurn() {},
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
  await queue(opened.server, "run-1");
  const createLoop = createAdapterLoop(() => ({
    adapter, hooks, record: "loop", input: "Go.", agentId: "agent-1",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    cap: { capUsd: LAUNCH_CAP, park: cap.parkOf, checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
    runCap: { capUsd: () => LAUNCH_CAP, modelOf: () => MODEL },
  }));
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-0", ...TIMING });
  t.after(async () => {
    await runner.close().catch(() => {});
    await release(opened);
  });
  const reaches = (state, turns) => until(async () => {
    const row = await opened.server.runs.get("run-1");
    return row.state === state && row.runner === null && sent.length >= turns && row;
  }, `the run ${state} after ${turns} turns`, 20_000);
  return {
    sent,
    reaches,
    raise: (capUsd) => sendCommand(opened.server, "run-1", { kind: "raise", body: { capUsd } }),
    stop: () => sendCommand(opened.server, "run-1", { kind: "stop" }),
    message: (text) => opened.server.runs.reopen("run-1", { kind: "steer", body: { text } }),
  };
}

test("a message to a stopped run runs its own turn alone", { timeout: 60_000 }, async (t) => {
  const at = await run(t, { requests: [2, 2] });
  await at.reaches("parked", 1);
  await at.raise(FIRST_RAISE);
  await at.reaches("parked", 2);
  assert.deepEqual(at.sent, ["Go.", FOLLOW_UP]);
  await at.stop();
  await at.reaches("stopped", 2);
  await at.message("What did you find?");
  await at.reaches("ended", 3);
  assert.deepEqual(at.sent, ["Go.", FOLLOW_UP, "What did you find?"]);
});

test("a message to an ended run runs its own turn alone", { timeout: 60_000 }, async (t) => {
  const at = await run(t, { requests: [2, 1] });
  await at.reaches("parked", 1);
  await at.raise(FIRST_RAISE);
  await at.reaches("ended", 2);
  assert.deepEqual(at.sent, ["Go.", FOLLOW_UP]);
  await at.message("What did you find?");
  await at.reaches("ended", 3);
  assert.deepEqual(at.sent, ["Go.", FOLLOW_UP, "What did you find?"]);
});
