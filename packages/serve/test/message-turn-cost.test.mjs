// A message may say what the turn it opens may cost (max_turn_cost_usd), beside the run's cap: a step goes out only if it
// fits both, at the figure the run waits, and the figure counts from the message that carries it. The model is a loopback
// gateway whose answers by default report 100,000 input tokens, $0.10 a request at $1 a million.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { onPostgres, serverStoreOnTarget } from "./store-target.mjs";
import { queued, storeOn } from "./store-helpers.mjs";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";
import { WITHDRAWN_BY_STOP } from "../dist/store/store.js";
import { WebSocket } from "ws";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { runFolder } from "../dist/workspace/index.js";
import { agent, FAST_BEATS, follow, responsesEndpoint, serve, withEnv } from "./support.mjs";
import { runEntries } from "./goes-on-support.mjs";
import { Triggers } from "../dist/triggers.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { hostedOn, keep, TAKEN } from "./run-wake-host-support.mjs";
import { armed, fakeClock, hookServer, LOOK_MS, until } from "./trigger-support.mjs";
import { momentOverStore } from "../dist/store-view.js";
import { windDownOf } from "../dist/end-evidence.js";
import { message, raiseCap, WAITS_ON_A_PERSON } from "../dist/runs-over-store.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { teamCall } from "../dist/runner/team-rows.js";
import { teamWakeId } from "../dist/team-workers.js";
import { startRowId } from "../dist/team.js";
import { CAP_WRAPUP } from "../dist/timeline/index.js";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const KEY = `not-a-secret-${"turn-cost-key"}-1`;
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";
/** One request's cost on this gateway; a figure that sends one such request and no second (the cap judges a request by
 *  its bytes before it goes, well under what this gateway then reports); and one no request fits. */
const ONE = 0.1, TURN = 0.102, NONE = 0.000001;

/** The gateway: `state.call` names a tool to answer the next request with, once; `state.hang` holds every request;
 *  `state.wait` is what a request waits for before it is answered. */
async function gatewayFor(t, { harness = "pi", price = "1,2" } = {}) {
  const state = { call: undefined, hang: false, wait: undefined, usage: { input: 100_000, output: 2 } };
  const gw = await startFauxGateway({
    text: "Answered.", usage: state.usage, hang: () => state.hang, wait: () => state.wait,
    call: () => { const call = state.call; state.call = undefined; return call; },
  });
  t.after(() => gw.close());
  const model = harness === "claude-agent" ? "claude-sonnet-5-5" : onPostgres && harness === "codex" ? "gpt-5.4-mini" : "gpt-6.1-terra";
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: model, AGENT_MODEL_PRICE: price, AGENT_MODEL_API_KEY: "not-a-secret" }, NAMES);
  return { gw, state, posts: () => gw.requests.filter((request) => request.method === "POST").length };
}

async function behindGateway(t, { harness = "pi", definition = {}, cap = 5, price, ...options } = {}) {
  await serverStoreOnTarget();
  withEnv(t, { AGENTRUN_SERVE_HARNESSES: "pi,claude-agent,codex,opencode" }, ["AGENTRUN_SERVE_HARNESSES"]);
  const gateway = await gatewayFor(t, { harness, price });
  const server = await serve(t, { faux: undefined, ...options });
  const made = await server.api("POST", "/agents", agent("spender", { harness, max_cost_usd: cap, ...definition }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return { ...server, ...gateway, ...acts(server.api, () => server.store) };
}

/** What these tests do to a run, over `api`. */
function acts(api, store, { key = KEY } = {}) {
  const read = async (runId) => (await api("GET", `/runs/${runId}`)).body;
  const settle = async (runId, done) => {
    await follow(api, runId, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 150_000, ...(done ? { done } : {}) });
    return read(runId);
  };
  return {
    read, settle,
    send: (runId, body = {}, headers) => api("POST", `/runs/${runId}/messages`, { content: "Go on.", ...(key ? { model_key: key } : {}), ...body }, headers),
    raise: (runId, body) => api("PATCH", `/runs/${runId}`, body),
    rows: async (runId) => (await store().commands(runId, 0)).filter((row) => row.kind === "steer" || row.kind === "raise").map((row) => row.body),
    /** A run of one agent, its first turn over. */
    start: async (extra = {}) => {
      const started = await api("POST", "/agents/spender/runs", { input: { content: "Remember the word heron." }, model_key: KEY, ...extra });
      assert.equal(started.status, 202, JSON.stringify(started.body));
      const done = await settle(started.body.run_id);
      assert.equal(done.status, "completed", JSON.stringify(done));
      return started.body.run_id;
    },
  };
}

const UNKNOWN_TOOL = { name: "nothing_here", input: {} };
const waitsAtTurn = (run, figure) => {
  assert.deepEqual([run.status, run.pending?.kind, run.pending?.limit, run.pending?.cap_usd], ["input_required", "budget", "turn", figure], JSON.stringify(run));
  assert.ok(run.pending.least_cap_usd > run.pending.needs_usd - 0.01, JSON.stringify(run.pending));
};

test("the request past the turn's figure is not sent: the run waits, never failed, and the next message goes on", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t);
  const runId = await at.start();
  at.state.call = UNKNOWN_TOOL;
  const sent = await at.send(runId, { max_turn_cost_usd: TURN });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const waiting = await at.settle(runId);
  waitsAtTurn(waiting, TURN);
  assert.ok(waiting.pending.spent_usd >= ONE && waiting.pending.spent_usd < TURN, `the turn's own spend: ${JSON.stringify(waiting.pending)}`);
  assert.equal(waiting.cost.cap_usd, 5, "the run's cap as it was");
  assert.equal(at.posts(), 2, "the turn's second request was not sent");
  const next = await at.send(runId);
  assert.deepEqual([next.status, next.body.mode], [202, "follow_up"], JSON.stringify(next.body));
  const done = await at.settle(runId, () => at.posts() === 3);
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.deepEqual((await at.rows(runId)).map((body) => body.max_turn_cost_usd), [TURN, null], "the second message opened the run without a figure");
});

test("each turn counts only its own cost, and a retry with the same key is one turn", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t);
  const runId = await at.start();
  const headers = { "idempotency-key": "turn-1" };
  const first = await at.send(runId, { max_turn_cost_usd: TURN }, headers);
  assert.equal((await at.settle(runId, () => at.posts() === 2)).status, "completed");
  const replay = await at.send(runId, { max_turn_cost_usd: TURN }, headers);
  assert.deepEqual([replay.status, replay.body], [202, first.body]);
  assert.equal((await at.send(runId, { max_turn_cost_usd: TURN })).status, 202);
  const done = await at.settle(runId, () => at.posts() === 3);
  assert.equal(done.status, "completed", `$0.20 spent since the first figure, $0.10 on this turn: ${JSON.stringify(done)}`);
  assert.equal((await at.rows(runId)).length, 2);
});

test("a figure above what the run's cap leaves is taken and changes nothing: the run waits at its cap, which only a raise lifts", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t, { cap: 5 });
  const runId = await at.start({ max_cost_usd: TURN });
  const sent = await at.send(runId, { max_turn_cost_usd: 100 });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const waiting = await at.settle(runId);
  assert.deepEqual([waiting.pending?.kind, waiting.pending?.limit, waiting.pending?.cap_usd, waiting.cost.cap_usd], ["budget", "run", TURN, TURN], JSON.stringify(waiting));
  const refused = await at.send(runId, { max_turn_cost_usd: 100 });
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "budget_reached"], JSON.stringify(refused.body));
  assert.equal(at.posts(), 1);
});

test("without the field a run is as before: no figure on the message's row and no limit on its card", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t);
  const runId = await at.start({ max_cost_usd: TURN });
  assert.equal((await at.send(runId)).status, 202);
  const waiting = await at.settle(runId);
  assert.equal(waiting.pending?.kind, "budget", JSON.stringify(waiting));
  assert.equal("limit" in waiting.pending, false);
  assert.equal("max_turn_cost_usd" in (await at.rows(runId))[0], false);
  const raised = await at.raise(runId, { max_cost_usd: 1 });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  assert.equal("max_turn_cost_usd" in (await at.rows(runId)).at(-1), false);
});

test("a message to a run at work takes no figure: 422 and nothing written; a figure is a number above 0", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t);
  const runId = await at.start();
  at.state.hang = true;
  for (const figure of [0, -1, "1", null]) {
    const refused = await at.send(runId, { max_turn_cost_usd: figure });
    assert.equal(refused.status, 422, `${JSON.stringify(figure)}: ${JSON.stringify(refused.body)}`);
  }
  assert.equal((await at.rows(runId)).length, 0);
  assert.equal((await at.send(runId)).status, 202);
  await until(() => at.posts() === 2, 60_000, "the turn's request is out");
  const refused = await at.send(runId, { max_turn_cost_usd: TURN });
  assert.deepEqual([refused.status, refused.body.error?.fields?.[0]?.field], [422, "max_turn_cost_usd"], JSON.stringify(refused.body));
  assert.equal((await at.rows(runId)).length, 1);
  const raise = await at.raise(runId, { max_cost_usd: 6, max_turn_cost_usd: TURN });
  assert.equal(raise.status, 422, `a raise of a run that does not wait opens no turn: ${JSON.stringify(raise.body)}`);
  assert.equal((await at.rows(runId)).length, 1);
});

test("a message cannot lower the cap of a turn at work", async (t) => {
  const at = await behindGateway(t);
  const id = await at.start();
  const release = Promise.withResolvers();
  at.state.wait = release.promise;
  try {
    assert.equal((await at.send(id)).status, 202);
    await until(() => at.posts() === 2, 20_000, "turn working");
    assert.equal((await at.send(id, { max_cost_usd: 4 })).status, 409);
    assert.equal((await at.rows(id)).length, 1);
  } finally {
    release.resolve();
  }
  assert.equal((await at.settle(id)).cost.cap_usd, 5);
});

test("a run with no cap takes no figure", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t, { cap: 0 });
  const runId = await at.start();
  const refused = await at.send(runId, { max_turn_cost_usd: TURN });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.equal((await at.rows(runId)).length, 0);
});

test("two messages sent at once with a figure: one opens the turn, the other never joins it", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t);
  const runId = await at.start();
  at.state.hang = true;
  const both = await Promise.all([at.send(runId, { max_turn_cost_usd: TURN }), at.send(runId, { max_turn_cost_usd: TURN })]);
  assert.deepEqual(both.map((one) => one.status).sort(), [202, 422], JSON.stringify(both.map((one) => one.body)));
  assert.equal((await at.rows(runId)).length, 1);
});

for (const paused of [true, false]) {
  test(`a message without a figure racing a new turn at ${paused ? "a turn pause" : "a completed run"} leaves the winning figure alone`, { timeout: 300_000 }, async (t) => {
    const entered = Promise.withResolvers(), write = Promise.withResolvers(), answer = Promise.withResolvers();
    const first = "Count the blue cups.", second = "Include the red cups.";
    const at = await behindGateway(t, { price: "10,2", beforeSubmit: (_id, content) => {
      if (content === second) { entered.resolve(); return write.promise; }
    } });
    const runId = await at.start();
    if (paused) {
      at.state.usage.input = 99_900;
      at.state.call = UNKNOWN_TOOL;
    }
    assert.equal((await at.send(runId, { max_turn_cost_usd: 1 })).status, 202);
    const rest = await at.settle(runId);
    if (paused) waitsAtTurn(rest, 1);
    else assert.equal(rest.status, "completed");
    await until(async () => (await at.store.runs.get(runId)).runner === null, 60_000, "at rest");
    at.state.usage.input = 10_000;

    // Write as another server would, outside this one's per-run queue, after both saw the same rest.
    const late = at.send(runId, { content: second });
    const before = at.posts();
    at.state.wait = answer.promise;
    at.state.call = UNKNOWN_TOOL;
    try {
      await Promise.race([entered.promise, late.then((r) => assert.fail(JSON.stringify(r.body)))]);
      const mark = await at.store.runs.listMark(runId);
      const moment = await momentOverStore(at.store, runId);
      await message(at.store, moment, first, { turnCost: 0.5, beside: at.beside, ...(!moment.terminal ? { turnMark: mark } : {}) });
      await until(() => at.posts() > before, 60_000, "the winning message started its turn");
      write.resolve();
      assert.equal((await late).status, 202);
    } finally {
      write.resolve();
      at.state.wait = undefined;
      answer.resolve();
    }
    const finished = await at.settle(runId);
    assert.equal(finished.status, "completed", JSON.stringify(finished));
    const bodies = at.gw.requests.filter((request) => request.method === "POST").slice(before);
    for (const words of [first, second]) assert.ok(bodies.some((r) => r.raw.includes(words)), words);
    const rows = await at.rows(runId);
    assert.deepEqual(rows.slice(-2).map((row) => [row.text, row.max_turn_cost_usd]), [[first, 0.5], [second, undefined]]);
    assert.equal((await runEntries(at.store, runId)).findLast((entry) => entry.kind === KINDS.turnFigure).data.usd, 0.5);
  });
}

/** Another server accepted these words at the read, but has yet to write their steer. */
async function holdMessage(at, runId, options) {
  const entered = Promise.withResolvers(), write = Promise.withResolvers();
  const content = "Count the green cups.";
  const late = message(at.store, await momentOverStore(at.store, runId), content, {
    ...options, beside: at.beside, beforeSubmit: () => { entered.resolve(); return write.promise; },
  });
  await Promise.race([entered.promise, late]);
  return async () => {
    write.resolve();
    await late;
    return content;
  };
}

for (const how of ["at a turn pause", "at work", "any mode without a receipt", "steer", "keyed steer", "raise at work"]) {
  test(`a write racing a new turn pause clears the spent figure only for an opener: ${how}`, { timeout: 300_000 }, async (t) => {
    const entered = Promise.withResolvers(), write = Promise.withResolvers();
    const at = await behindGateway(t, { beforeSubmit: (_, text) => {
      if (text === "Late steer") { entered.resolve(); return write.promise; }
    } });
    const runId = await at.start();
    let send, late, moment;
    if (how === "at a turn pause") {
      assert.equal((await at.send(runId, { max_turn_cost_usd: NONE })).status, 202);
      waitsAtTurn(await at.settle(runId), NONE);
      await until(async () => (await at.store.runs.get(runId)).runner === null, 60_000, "the parking claim released");
      send = await holdMessage(at, runId);
    }
    const answer = Promise.withResolvers();
    at.state.wait = answer.promise;
    at.state.call = UNKNOWN_TOOL;
    try {
      assert.equal((await at.send(runId, { max_turn_cost_usd: TURN })).status, 202);
      await until(() => at.posts() === 2, 60_000, "the new turn at work");
      if (how.endsWith("steer") || how.startsWith("any")) for (const row of await at.store.runners.live(60_000)) await at.store.runners.put({ ...row, version: "1.0.0" });
      if (how.endsWith("steer")) {
        late = at.send(runId, { content: "Late steer", expect_mode: "steer" }, how === "steer" ? {} : { "Idempotency-Key": "late" });
        await Promise.race([entered.promise, late.then((r) => assert.fail(JSON.stringify(r.body)))]);
      } else if (how === "raise at work") moment = await momentOverStore(at.store, runId);
      else send ??= await holdMessage(at, runId, how === "at work" ? {} : { steerOnly: true, anyMode: true });
    } finally {
      answer.resolve();
    }
    waitsAtTurn(await at.settle(runId), TURN);
    await until(async () => (await at.store.runs.get(runId)).runner === null, 60_000, "the parking claim released");
    if (late || moment) {
      const before = await at.rows(runId), waiting = await at.read(runId);
      write.resolve();
      if (late) {
        const { status, body } = await late;
        assert.deepEqual([status, body.error?.details], [412, { reason: "mode_not_expected", mode: "follow_up" }]);
        assert.deepEqual(await at.rows(runId), before);
      } else {
        assert.equal((await raiseCap(at.store, moment, 6)).resumed, false);
        await stillPaused(at, runId, waiting, 6);
      }
      assert.deepEqual((await at.read(runId)).pending, waiting.pending);
      send = await holdMessage(at, runId);
    }
    const words = await send();
    assert.equal((await at.rows(runId)).at(-1).max_turn_cost_usd, null);
    assert.equal((await at.settle(runId, () => at.posts() === 3)).status, "completed");
    assert.equal(at.gw.requests.filter((r) => r.method === "POST").map((r) => r.raw).join("").split(words).length - 1, 1);
    assert.equal(at.posts(), 3);
  });
}

test("a late message joins an untaken opener at a turn pause without clearing its figure", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t);
  const runId = await at.start();
  assert.equal((await at.send(runId, { max_turn_cost_usd: NONE })).status, 202);
  waitsAtTurn(await at.settle(runId), NONE);
  await at.closeRunner();
  const send = await holdMessage(at, runId);
  assert.equal((await at.send(runId, { max_turn_cost_usd: TURN })).status, 202);
  const words = await send();
  const [opener, late] = (await at.store.commands(runId, 0)).slice(-2);
  assert.deepEqual([opener.takenAt, opener.body.max_turn_cost_usd], [null, TURN]);
  assert.equal(late.body.text, words);
  assert.equal("max_turn_cost_usd" in late.body, false);
});

// A terminal holds the runner between turns until its idle timeout parks the run.
async function terminalRun(t, park, { beforeSubmit, priced, launchHook } = {}) {
  await serverStoreOnTarget();
  let data;
  const server = await serve(t, {
    beforeSubmit, launchHook, fauxDocker: true,
    ...(priced ? { faux: new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname } : {}),
    computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)),
    envWith: { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ attachIdleMs: park ? 1_500 : 60_000, attachGraceMs: 1_000 }) },
    runnerTiming: { ...FAST_BEATS, commandPollMs: 50 },
  });
  data = server.data;
  const at = { ...server, ...acts(server.api, () => server.store, { key: null }) };
  const made = await at.api("POST", "/agents", agent("spender", { max_cost_usd: 5, computer: { kind: "sandbox", provider: "docker" } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await at.api("POST", "/agents/spender/runs", { input: { content: "" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await until(async () => (await at.store.agentAttaches.of(runId)).some((row) => row.cli === "pi"), 60_000, "the pi front");
  const ws = new WebSocket(`${at.url.replace(/^http/, "ws")}/v2/runs/${runId}/attach/pi`, { headers: { authorization: `Bearer ${at.token}` } });
  t.after(() => ws.terminate());
  await new Promise((resolve, reject) => {
    ws.once("error", reject);
    ws.on("message", (data) => { if (Array.isArray(JSON.parse(String(data)).history)) resolve(); });
  });
  const slow = Promise.withResolvers();
  ws.on("message", (data) => {
    const { message } = JSON.parse(String(data));
    if (message?.type === "message_end" && JSON.stringify(message.message).includes("Slowly, please.")) slow.resolve();
  });
  at.slow = slow.promise;
  const answers = async (words) => (await runEntries(at.store, runId)).filter((entry) => JSON.stringify(entry).includes(`On ${words}: done.`)).length;
  const turn = async (content) => {
    const sent = await at.send(runId, { content, max_turn_cost_usd: TURN });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await until(() => answers(content), 60_000, "the turn answered");
  };
  ws.send(JSON.stringify({ event: { type: "prompt", message: "Ready" }, ack: "start" }));
  await until(async () => (await answers("Ready")) && (await momentOverStore(at.store, runId)).heldIdle, 60_000, "the terminal holds the run");
  const paused = () => until(async () => {
    const run = await at.read(runId);
    return run.idle_paused && run.claim === null;
  }, 60_000, "paused idle");
  return { at, runId, answers, turn, paused, stopTurn: () => ws.send(JSON.stringify({ event: { type: "abort" }, ack: "stop" })) };
}

test("a plain message at an idle pause without any figure writes no field or figure entry", { timeout: 300_000, skip: noSetpriv }, async (t) => {
  const { at, runId, answers, paused } = await terminalRun(t, true);
  await paused();
  const content = "Count the plates.";
  assert.equal((await at.send(runId, { content })).status, 202);
  await until(() => answers(content), 60_000, "the message answered");
  await paused();
  const row = (await at.rows(runId)).at(-1);
  assert.equal(row.text, content);
  const figures = (await runEntries(at.store, runId)).filter((entry) => entry.kind === KINDS.turnFigure);
  assert.deepEqual(["max_turn_cost_usd" in row, figures.length], [false, 0]);
});

test("at an idle pause a plain message withdrawn by a stop leaves the figure for the next plain message to clear", async (t) => {
  const { store } = await storeOn(t);
  const runId = "run-1";
  await queued(store, runId);
  const claim = () => store.claim(runId, "runner-a", { leaseMs: 30_000 });
  const parkAfter = async (command) => {
    const by = await claim();
    await store.take(by, command.id);
    await store.runs.update(by, { state: "parked", summary: IDLE_PAUSED_WORDS });
    await store.release(by);
  };
  const plain = (text) => store.command(runId, { kind: "steer", body: { text, message_id: text } }, { plainMessage: true });
  await parkAfter(await store.command(runId, { kind: "steer", body: { text: "First", max_turn_cost_usd: TURN } }));
  const withdrawn = await plain("Withdrawn");
  assert.equal(withdrawn.body.max_turn_cost_usd, null);
  await store.command(runId, { kind: "stop" });
  await store.runs.update(await claim(), { state: "stopped", outcome: "stopped" });
  assert.equal((await store.commands(runId, 0)).find((row) => row.id === withdrawn.id).refused, WITHDRAWN_BY_STOP);
  // Return to idle without a new figure or clear between the two plain messages.
  await parkAfter(await store.runs.reopen(runId, { kind: "steer", body: { text: "Wake", answers: false } }));
  assert.equal((await plain("Next")).body.max_turn_cost_usd, null);
});

for (const park of [true, false]) {
  test(`a message written ${park ? "after a second idle pause" : "between turns held by a terminal"} clears the spent figure`, { timeout: 300_000, skip: noSetpriv }, async (t) => {
    const { at, runId, answers, turn, paused } = await terminalRun(t, park);
    await turn("First turn");
    if (park) await paused();
    else await until(async () => (await momentOverStore(at.store, runId)).heldIdle, 60_000, "the terminal holds the run");
    const send = await holdMessage(at, runId);
    if (park) {
      await turn("Another turn");
      await paused();
    }
    const words = await send();
    assert.equal((await at.rows(runId)).at(-1).max_turn_cost_usd, null);
    await until(() => answers(words), 60_000, "the late words answered");
    if (park) await paused();
    else await until(async () => (await momentOverStore(at.store, runId)).heldIdle, 60_000, "back between turns");
    assert.equal(await answers(words), 1);
    const figures = (await runEntries(at.store, runId)).filter((entry) => entry.kind === KINDS.turnFigure);
    assert.deepEqual(figures.slice(-2).map((entry) => entry.data.usd), [TURN, undefined]);
  });
}

for (const approval of [false, true]) {
  test(`a plain answer at a parked ${approval ? "approval" : "question"} clears the previous figure`, { timeout: 300_000 }, async (t) => {
    const at = await behindGateway(t, approval
      ? { accounts: true, openSetup: true, definition: { tools: ["read"], tool_settings: { read: { permission: "ask" } } } }
      : { definition: { tools: ["ask_person"] } });
    const runId = await at.start();
    at.state.call = approval ? { name: "read", input: { path: "notes.txt" } } : { name: "ask_person", input: { question: "Which bird?" } };
    assert.equal((await at.send(runId, { max_turn_cost_usd: 1 })).status, 202);
    assert.equal((await at.settle(runId)).pending?.kind, approval ? "approval" : "question");
    await until(async () => (await at.store.runs.get(runId)).runner === null, 60_000, "the parking claim released");
    const sent = await at.send(runId, { content: "A heron." });
    assert.deepEqual([sent.status, sent.body.mode], [202, "answer"]);
    const row = (await at.store.commands(runId, 0)).at(-1);
    assert.deepEqual([row.kind, row.body.max_turn_cost_usd], [approval ? "deny" : "steer", null]);
    assert.equal((await at.settle(runId, () => at.posts() === 3)).status, "completed");
  });
}

for (const opening of ["the next message", "a delivery", "the run's own turn", "a turn under an earlier figure"]) {
  test(`a figure kept for a message withdrawn by a stop does not bind ${opening}`, { timeout: 300_000 }, async (t) => {
    const release = Promise.withResolvers();
    let stopped = false;
    const at = await behindGateway(t, {
      price: "10,2",
      watchRunnerStore(store) {
        const journal = store.journal.bind(store);
        store.journal = (...args) => {
          const opened = journal(...args);
          const commit = opened.commit.bind(opened);
          opened.commit = async (batches, ...rest) => {
            const result = await commit(batches, ...rest);
            if (batches.flat().some((w) => w.type === "entry" && w.value.kind === KINDS.turnFigure && w.value.data.usd === 0.5)) await release.promise;
            return result;
          };
          return opened;
        };
      },
      watchRunnerLoop(loop) {
        // Delay placement while allowing the stop through to the loop.
        const command = loop.command.bind(loop), stop = loop.stop.bind(loop);
        loop.command = async (row) => row.kind === "steer" && row.body.max_turn_cost_usd === 0.5
          ? { later: "not placed yet" } : command(row);
        loop.stop = (reason) => {
          const result = stop(reason);
          stopped = true;
          return result;
        };
      },
    });
    const runId = await at.start();
    const earlier = opening === "a turn under an earlier figure";
    if (earlier) {
      at.state.usage.input = 10_000;
      assert.equal((await at.send(runId, { max_turn_cost_usd: TURN })).status, 202);
      assert.equal((await at.settle(runId)).status, "completed");
    }
    try {
      assert.equal((await at.send(runId, { max_turn_cost_usd: 0.5 })).status, 202);
      await until(async () => (await runEntries(at.store, runId)).some((e) => e.kind === KINDS.turnFigure && e.data.usd === 0.5),
        20_000, "the figure was committed before the message");
      const stop = await at.api("POST", `/runs/${runId}/stop`, {});
      assert.ok([200, 202].includes(stop.status), JSON.stringify(stop.body));
      await until(() => stopped, 20_000, "the runner received the stop");
    } finally {
      release.resolve();
    }
    await until(async () => (await at.store.runs.get(runId)).state === "stopped", 20_000, "stopped before placement");
    const refused = (await at.store.commands(runId, 0)).findLast((row) => row.kind === "steer");
    assert.ok(refused.refused);
    if (earlier) {
      await message(at.store, await momentOverStore(at.store, runId), "Wake.", { answers: false, own: true });
      const wake = await at.settle(runId);
      waitsAtTurn(wake, TURN);
      assert.ok(wake.pending.spent_usd >= ONE);
      assert.equal(at.posts(), 2, "the earlier turn spent the room for this request");
      return;
    }
    assert.equal(at.posts(), 1);
    // Exercise the runner's restore path too: the run's own message carries no clear.
    at.state.usage.input = 49_900;
    at.state.call = UNKNOWN_TOOL;
    if (opening === "the next message") assert.equal((await at.send(runId)).status, 202);
    else await message(at.store, await momentOverStore(at.store, runId), "Count the bowls.", {
      answers: false, ...(opening === "the run's own turn" ? { own: true } : {}),
    });
    const done = await at.settle(runId);
    assert.equal(done.status, "completed", JSON.stringify(done.pending ?? done.error));
    assert.equal(at.posts(), 3, "the second request fits the run cap alone");
    assert.equal((await runEntries(at.store, runId)).findLast((e) => e.kind === KINDS.turnFigure).data.usd, undefined);
  });
}

for (const crash of [false, true]) {
  test(`a refused plain message leaves the turn pause and its spend intact${crash ? " across a lost runner" : ""}`, async (t) => {
    let lose = crash;
    const at = await behindGateway(t, {
      runnerTiming: { leaseMs: 3_000, renewEveryMs: 500, stopMarginMs: 500 },
      watchRunnerLoop(loop) {
        const command = loop.command.bind(loop);
        loop.command = async (row) => {
          if (row.body.text !== "Missing file") return command(row);
          // Delivery waits for the session, so the claim has already kept this clear.
          await until(async () => (await runEntries(at.store, id)).some((e) => e.kind === KINDS.turnFigure && e.data.command === row.id && e.data.opens), 10_000, "clear kept");
          if (lose) {
            lose = false;
            await at.crashRunner();
            return { later: "lost" };
          }
          return { refused: "the message names no such file" };
        };
      },
    });
    const id = await at.start();
    at.state.call = UNKNOWN_TOOL;
    assert.equal((await at.send(id, { max_turn_cost_usd: TURN })).status, 202);
    const waiting = await at.settle(id);
    waitsAtTurn(waiting, TURN);
    await until(async () => (await at.store.runs.get(id)).runner === null, 20_000, "released");
    assert.equal((await at.send(id, { content: "Missing file" })).status, 202);
    await until(async () => (await at.store.commands(id, 0)).at(-1).refused && (await at.store.runs.get(id)).runner === null, 20_000, "refused");
    const after = await at.read(id);
    assert.deepEqual(after.pending, waiting.pending);
    assert.equal(at.posts(), 2);
    assert.equal((await at.send(id)).status, 202);
    assert.equal((await at.settle(id, () => at.posts() === 3)).status, "completed");
  });
}

for (const later of ["raise", "steer"]) {
  test(`a later ${later} keeps its figure when the first message is refused`, async (t) => {
    const at = await behindGateway(t, { watchRunnerLoop(loop) {
      const command = loop.command.bind(loop);
      let handedRaiseId;
      loop.command = async (row) => {
        // Dispatch can buffer the raise before the store records its take.
        if (row.id === handedRaiseId) return { taken: true };
        if (row.body.max_turn_cost_usd !== 0.5) return command(row);
        await until(async () => (await runEntries(at.store, id)).some((e) => e.kind === KINDS.turnFigure && e.data.command === row.id), 10_000, "first figure kept");
        const body = later === "raise" ? { capUsd: 6 } : { text: "Second", message_id: "second" };
        const next = await at.store.command(id, { kind: later, body: { ...body, max_turn_cost_usd: TURN } });
        // Put the raise through before delivery records the refusal. A second message waits for that refusal.
        if (later === "raise") {
          handedRaiseId = next.id;
          await command(next);
        }
        return { refused: WITHDRAWN_BY_STOP };
      };
    } });
    const id = await at.start();
    assert.equal((await at.send(id, { max_turn_cost_usd: 1 })).status, 202);
    assert.equal((await at.settle(id)).status, "completed");
    at.state.call = UNKNOWN_TOOL;
    assert.equal((await at.send(id, { max_turn_cost_usd: 0.5 })).status, 202);
    await until(async () => (await at.store.commands(id, 0)).at(-2)?.refused && (await at.store.runs.get(id)).runner === null, 20_000, "first refused");
    if (later === "raise") {
      assert.equal((await at.read(id)).cost.cap_usd, 6);
      await message(at.store, await momentOverStore(at.store, id), "Wake.", { answers: false, own: true });
    }
    const waiting = await at.settle(id);
    waitsAtTurn(waiting, TURN);
    assert.equal(at.posts(), 3);
    const figures = (await runEntries(at.store, id)).filter((e) => e.kind === KINDS.turnFigure);
    assert.deepEqual(figures.map((e) => e.data.usd), [1, 0.5, TURN]);
    assert.ok(Math.abs(figures.at(-1).data.fromUsd - 0.2) < 0.00001);
  });
}

test("pi settles a refused first request and a later turn pause before asking the next message once", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t);
  const started = await at.api("POST", "/agents/spender/runs", { input: { content: "Remember the word heron." }, model_key: KEY, max_cost_usd: NONE });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.run_id;
  const first = await at.settle(id);
  assert.deepEqual([first.pending?.kind, first.pending?.cap_usd, at.posts()], ["budget", NONE, 0]);

  at.state.call = UNKNOWN_TOOL;
  const raised = await at.raise(id, { max_cost_usd: 5, max_turn_cost_usd: TURN });
  assert.deepEqual([raised.status, raised.body.resumed], [200, true]);
  waitsAtTurn(await at.settle(id, () => at.posts() > 0), TURN);
  assert.equal(at.posts(), 1);
  const sent = await at.send(id, { content: "Answer with the bird now." });
  assert.deepEqual([sent.status, sent.body.mode], [202, "follow_up"]);
  const done = await at.settle(id, () => at.posts() > 1);
  assert.deepEqual([done.status, done.result?.final_answer, at.posts()], ["completed", "Answered.", 2]);
  assert.equal(at.gw.requests.filter((r) => r.method === "POST" && r.raw.includes("Answer with the bird now.")).length, 1);
});

for (const raiseFirst of [true, false]) {
  test(`queued at a turn pause: ${raiseFirst ? "a raise then a message" : "a message then a raise"}`, { timeout: 300_000 }, async (t) => {
    const at = await behindGateway(t);
    const id = await at.start();
    assert.equal((await at.send(id, { max_turn_cost_usd: NONE })).status, 202);
    waitsAtTurn(await at.settle(id), NONE);
    await at.closeRunner();

    const words = "Name the bird in the marsh.";
    const say = () => at.send(id, { content: words, ...(raiseFirst ? {} : { max_turn_cost_usd: TURN }) });
    const raise = () => at.raise(id, { max_cost_usd: 6 });
    for (const act of raiseFirst ? [raise, say] : [say, raise]) {
      const { status, body } = await act();
      if (act === say) assert.deepEqual([status, body.mode], [202, "follow_up"]);
      else assert.deepEqual([status, body.resumed, body.message_id], [200, false, undefined]);
      const view = await at.read(id);
      if (raiseFirst && act === raise) waitsAtTurn(view, NONE);
      else assert.deepEqual([view.status, view.pending], ["working", null]);
    }
    const pair = (await at.store.commands(id, 0)).slice(-2);
    assert.deepEqual(pair.map((row) => row.takenAt), [null, null]);
    assert.equal(pair.find((r) => r.kind === "steer").body.max_turn_cost_usd, raiseFirst ? null : TURN);
    assert.ok(!("max_turn_cost_usd" in pair.find((r) => r.kind === "raise").body));

    await at.stop();
    if (!raiseFirst) at.state.call = UNKNOWN_TOOL;
    const server = await serve(t, { data: at.data, faux: undefined });
    const back = acts(server.api, () => server.store);
    const after = await back.settle(id, () => at.posts() > 1);
    assert.equal(after.cost.cap_usd, 6);
    const requests = at.gw.requests.filter((r) => r.method === "POST").slice(1);
    assert.equal(requests.map((r) => r.raw).join("").split(words).length - 1, 1);
    if (raiseFirst) {
      assert.equal(after.status, "completed");
      assert.equal(requests.length, 1, "only the message opened a turn");
    } else {
      waitsAtTurn(after, TURN);
      assert.equal(requests.length, 1, "the cap-only raise kept the opener's figure");
    }
    const taken = (await server.store.commands(id, 0)).slice(-2);
    assert.ok(taken.every((row) => row.takenAt !== null && row.refused === null));
  });
}

test("a raise at the run's cap keeps the turn's figure and what the turn has spent", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t);
  const cap = ONE + TURN;
  const runId = await at.start({ max_cost_usd: cap });
  // One request before the message, then one of the two the turn can afford.
  at.state.call = UNKNOWN_TOOL;
  assert.equal((await at.send(runId, { max_turn_cost_usd: ONE + TURN })).status, 202);
  const waiting = await at.settle(runId);
  assert.deepEqual([waiting.pending?.kind, waiting.pending?.limit, waiting.pending?.cap_usd], ["budget", "run", cap]);
  assert.equal(at.posts(), 2);

  at.state.call = UNKNOWN_TOOL;
  const raised = await at.raise(runId, { max_cost_usd: 5 });
  assert.deepEqual([raised.status, raised.body.resumed], [200, true]);
  const after = await at.settle(runId, () => at.posts() >= 3);
  waitsAtTurn(after, ONE + TURN);
  assert.equal(after.cost.cap_usd, 5);
  assert.ok(after.pending.spent_usd >= 2 * ONE && after.pending.spent_usd < ONE + TURN);
  assert.equal(at.posts(), 3, "the third request of the turn was never sent");
  assert.equal("max_turn_cost_usd" in (await at.rows(runId)).at(-1), false);
});

async function stillPaused(at, id, waiting, cap) {
  const retry = await at.raise(id, { max_cost_usd: cap });
  assert.deepEqual([retry.status, retry.body.resumed, retry.body.message_id], [200, false, undefined]);
  const view = await at.read(id);
  assert.deepEqual([view.cost.cap_usd, view.pending], [cap, waiting.pending]);
  assert.equal((await at.rows(id)).filter((r) => r.capUsd === cap).length, 1);
  assert.equal(await at.store.claim(id, "another", { leaseMs: 30_000 }), null);
}

test("a raise at the run's cap can replace the turn's figure", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t);
  const runId = await at.start({ max_cost_usd: TURN });
  assert.equal((await at.send(runId, { max_turn_cost_usd: 1 })).status, 202);
  const waiting = await at.settle(runId);
  assert.deepEqual([waiting.pending?.kind, waiting.pending?.limit, waiting.pending?.cap_usd], ["budget", "run", TURN]);
  const raised = await at.raise(runId, { max_cost_usd: 5, max_turn_cost_usd: NONE });
  assert.deepEqual([raised.status, raised.body.resumed], [200, true]);
  const after = await at.settle(runId, async () => (await at.read(runId)).cost.cap_usd === 5);
  waitsAtTurn(after, NONE);
  assert.equal(at.posts(), 1, "the replacement figure stops the next request");
});

for (const how of ["with a figure", "without one", "where both limits meet"]) {
  test(`at the turn's figure, a raise ${how} resumes only with a new figure`, { timeout: 300_000 }, async (t) => {
    const at = await behindGateway(t);
    const tie = how === "where both limits meet", replace = how === "with a figure";
    const id = await at.start(tie ? { max_cost_usd: TURN } : {});
    const figure = tie ? TURN - (await at.read(id)).cost.usd : NONE;
    assert.equal((await at.send(id, { max_turn_cost_usd: figure })).status, 202);
    const waiting = await at.settle(id);
    waitsAtTurn(waiting, figure);
    assert.equal(at.posts(), 1);
    await until(async () => (await at.store.runs.get(id)).runner === null, 60_000, "parked");
    const raised = await at.raise(id, { max_cost_usd: 6, ...(replace ? { max_turn_cost_usd: NONE } : {}) });
    assert.deepEqual([raised.status, raised.body.resumed], [200, replace]);
    if (replace) {
      await until(async () => (await at.read(id)).status === "input_required" && (await at.read(id)).cost.cap_usd === 6, 60_000, "waits again");
      waitsAtTurn(await at.read(id), NONE);
    } else {
      assert.equal(raised.body.message_id, undefined);
      await stillPaused(at, id, waiting, 6);
      assert.equal((await at.raise(id, { max_cost_usd: 7, max_turn_cost_usd: TURN })).body.resumed, true);
      const after = await at.settle(id, () => at.posts() === 2);
      assert.deepEqual([after.status, after.cost.cap_usd], ["completed", 7]);
    }
    assert.equal(at.posts(), replace ? 1 : 2);
  });
}

test("an answer to a question carries its own figure, counted from the answer, not from the turn's start", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t, { definition: { tools: ["ask_person"] } });
  at.state.call = { name: "ask_person", input: { question: "Which bird?" } };
  const started = await at.api("POST", "/agents/spender/runs", { input: { content: "Name a bird." }, model_key: KEY });
  const runId = started.body.run_id;
  assert.equal((await at.settle(runId)).pending?.kind, "question");
  const answered = await at.send(runId, { content: "A heron.", max_turn_cost_usd: TURN });
  assert.deepEqual([answered.status, answered.body.mode], [202, "answer"], JSON.stringify(answered.body));
  const done = await at.settle(runId, () => at.posts() === 2);
  assert.equal(done.status, "completed", `$0.10 spent before the answer counts on no figure: ${JSON.stringify(done)}`);
});

// The next runner takes over with the message's figure on record.
async function loseAtFigure(t, harness, { usagePause = false } = {}) {
  let lost = false, stale = usagePause;
  const at = await behindGateway(t, {
    harness, price: "0,20", // Free input and $20 per million output tokens.
    runnerTiming: { leaseMs: 3_000, renewEveryMs: 500, stopMarginMs: 500 },
    watchRunnerStore(store) {
      if (stale) {
        // Only the first claim sees an unavailable usage read. The server still takes an ordinary capped message.
        const launch = store.runs.launch.bind(store.runs);
        store.runs.launch = async (id) => {
          const row = await launch(id);
          if (!stale) return row;
          return { ...row, body: { ...row.body, features: { turn_budget_v1: true }, turn_rates: { "*": 1 },
            host_scope: { source: "sample", kind: "session", id: "one", version: "1" } } };
        };
        store.runs.turnBudget = async () => { throw Object.assign(new Error("no fresh cut"), { name: "UsageCutUnavailable" }); };
      }
      const journal = store.journal.bind(store);
      store.journal = (...args) => {
        const opened = journal(...args);
        const commit = opened.commit.bind(opened);
        opened.commit = async (batches, ...rest) => {
          const result = await commit(batches, ...rest);
          if (!lost && batches.flat().some((w) => w.type === "entry" && w.value.kind === KINDS.turnFigure && w.value.data.usd === ONE)) {
            lost = true;
            await at.crashRunner();
            throw new Error("the runner was lost");
          }
          return result;
        };
        return opened;
      };
    },
  });
  at.state.usage.input = 10;
  const begin = async () => {
    const start = await at.api("POST", "/agents/spender/runs", { input: { content: "Remember the word heron." } });
    assert.equal(start.status, 202, JSON.stringify(start.body));
    return start.body.run_id;
  };
  const followUp = async (id, before) => {
    assert.equal(at.posts(), before);
    stale = false;
    const content = "Count the silver forks.";
    await message(at.store, await momentOverStore(at.store, id), content, { turnCost: ONE, beside: at.beside });
    const done = await at.settle(id);
    assert.ok(lost, "the runner was lost");
    if (harness === "pi") {
      const entries = await runEntries(at.store, id);
      const figure = entries.findIndex((e) => e.kind === KINDS.turnFigure && e.data.usd === ONE);
      assert.ok(figure >= 0);
      const after = entries.slice(figure + 1);
      assert.equal(after.find((e) => e.kind === KINDS.end || e.kind === "pi.user")?.kind, "pi.user", "no end before the message");
    }
    const requests = at.gw.requests.filter((r) => r.method === "POST");
    assert.equal(requests.length, before + 1, "only the message's request follows");
    assert.equal(requests.at(-1).raw.split(content).length - 1, 1);
    assert.deepEqual([done.status, done.result?.final_answer], ["completed", "Answered."]);
    const { max_output_tokens, max_tokens } = requests.at(-1).body;
    const asked = max_output_tokens ?? max_tokens;
    assert.ok(asked > 0 && asked <= 5_000, `the figure buys 5,000 output tokens, asked for ${asked}`);
  };
  return { ...at, begin, followUp };
}

async function stoppedAtWork(t, harness = "pi") {
  const at = await behindGateway(t, { harness, price: "0,20" });
  at.state.usage.input = 10;
  at.state.hang = true;
  const start = await at.api("POST", "/agents/spender/runs", { input: { content: "Count the plates." } });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  const id = start.body.run_id;
  await until(() => at.posts() === 1, 60_000, "a request is out");
  const stop = await at.api("POST", `/runs/${id}/stop`, {});
  assert.equal(stop.body.stopped, true, JSON.stringify(stop.body));
  await until(async () => {
    const row = await at.store.runs.get(id);
    return row.state === "stopped" && row.runner === null;
  }, 60_000, "the stop is on record and the claim released");
  at.state.hang = false;
  const run = await at.read(id);
  assert.equal(run.pending?.kind, "stopped");
  assert.ok(run.cost.usd > 0, JSON.stringify(run.cost));
  return { at, id, spent: run.cost.usd };
}

test("two figures at a stopped run open only one turn", { timeout: 300_000 }, async (t) => {
  const { at, id } = await stoppedAtWork(t);
  at.state.hang = true;
  const replies = await Promise.all([ONE, TURN].map((max_turn_cost_usd) => at.send(id, { max_turn_cost_usd })));
  assert.deepEqual(replies.map((r) => r.status).sort(), [202, 422]);
  assert.deepEqual((await at.rows(id)).map((row) => row.max_turn_cost_usd), [replies[0].status === 202 ? ONE : TURN]);
});

test("a stopped run waits without sending when no request fits the new figure", { timeout: 300_000 }, async (t) => {
  const { at, id } = await stoppedAtWork(t);
  const sent = await at.send(id, { max_turn_cost_usd: NONE });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  waitsAtTurn(await at.settle(id), NONE);
  assert.equal(at.posts(), 1);
});

for (const [name, harness] of [["Codex", "codex"], ["Claude Code", "claude-agent"], ["Pi", "pi"]]) {
  test(`${name} opens a stopped run once with a fresh turn figure`, { timeout: 300_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    const { at, id, spent } = await stoppedAtWork(t, harness);
    const content = "Count the silver forks.";
    const send = () => at.send(id, { content, max_turn_cost_usd: ONE }, { "idempotency-key": "after-stop" });
    const sent = await send();
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.equal((await at.settle(id)).status, "completed");
    const again = await send();
    assert.deepEqual([again.status, again.body], [202, sent.body]);
    assert.equal((await at.rows(id)).length, 1);
    const figures = (await runEntries(at.store, id)).filter((e) => e.kind === KINDS.turnFigure);
    assert.deepEqual(figures.map(({ data }) => [data.usd, data.fromUsd]), [[ONE, spent]]);
    const requests = at.gw.requests.filter((r) => r.method === "POST");
    assert.equal(requests.length, 2);
    assert.equal(requests[1].raw.split(content).length - 1, 1);
    const tokens = requests[1].body.max_output_tokens ?? requests[1].body.max_tokens;
    assert.ok(tokens > 0 && tokens <= 5_000, "the new figure buys 5,000 output tokens");
  });

  test(`${name} asks nothing more of a stopped turn and answers the next message once under another runner`, { timeout: 300_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    const at = await loseAtFigure(t, harness);
    at.state.hang = true;
    const id = await at.begin();
    await until(() => at.posts() > 0, 60_000, "the first request is out");
    const stop = await at.api("POST", `/runs/${id}/stop`, {});
    assert.ok([200, 202].includes(stop.status), JSON.stringify(stop.body));
    await until(async () => {
      const row = await at.store.runs.get(id);
      return row.state === "stopped" && row.runner === null;
    }, 60_000, "the stop is on record");
    assert.equal((await runEntries(at.store, id)).filter((e) => e.kind === KINDS.end).length, 1);
    at.state.hang = false;
    await at.followUp(id, 1);
  });
}

test("Pi answers the message once after a usage pause, under another runner", { timeout: 300_000 }, async (t) => {
  const at = await loseAtFigure(t, "pi", { usagePause: true });
  const id = await at.begin();
  const parked = await until(async () => {
    const row = await at.store.runs.get(id);
    return row.state === "parked" && row.runner === null && row;
  }, 60_000, "the run pauses for fresh usage");
  assert.match(parked.summary, /usage.*stale/i);
  await at.followUp(id, 0);
});

test("Pi answers only the new message after a turn waits at its figure, under another runner", { timeout: 300_000 }, async (t) => {
  const at = await loseAtFigure(t, "pi");
  const id = await at.start();
  assert.equal((await at.send(id, { max_turn_cost_usd: NONE })).status, 202);
  waitsAtTurn(await at.settle(id), NONE);
  await at.followUp(id, 1);
});

test("a server started again in the middle of the turn holds it to the same figure, with the same spend counted", { timeout: 300_000 }, async (t) => {
  await serverStoreOnTarget();
  const gateway = await gatewayFor(t);
  const first = await serve(t, { faux: undefined });
  assert.equal((await first.api("POST", "/agents", agent("spender", { max_cost_usd: 5 }))).status, 201);
  let at = acts(first.api, () => first.store);
  const runId = await at.start();
  // The turn's second request is held: the server goes down with it out.
  let held = false;
  gateway.state.call = UNKNOWN_TOOL;
  Object.defineProperty(gateway.state, "hang", { configurable: true, get: () => (held = gateway.posts() === 3) });
  assert.equal((await at.send(runId, { max_turn_cost_usd: ONE + TURN })).status, 202);
  await until(() => held, 60_000, "the second request is out");
  await first.stop();
  Object.defineProperty(gateway.state, "hang", { configurable: true, value: false, writable: true });
  // The request sent again asks for a tool, so one more would follow it: past the figure, with what was spent before the
  // restart counted. (The cut request counts at what was held for it, far under what this gateway reports.)
  gateway.state.call = UNKNOWN_TOOL;
  const again = await serve(t, { faux: undefined, data: first.data });
  at = acts(again.api, () => again.store);
  const waiting = await at.settle(runId);
  waitsAtTurn(waiting, ONE + TURN);
  assert.equal(gateway.posts(), 4, "the request cut by the restart is asked again; none past the figure follows it");
  assert.ok(waiting.pending.spent_usd >= 2 * ONE, `both answered requests of the turn are counted: ${JSON.stringify(waiting.pending)}`);
});

for (const harness of ["pi", "claude-agent", "codex", "opencode"]) {
  test(`${harness}: a turn whose figure has no room sends nothing and waits, and the next message goes on`, { timeout: 400_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    const at = await behindGateway(t, { harness });
    const runId = await at.start();
    const before = at.posts();
    assert.equal((await at.send(runId, { max_turn_cost_usd: NONE })).status, 202);
    waitsAtTurn(await at.settle(runId), NONE);
    assert.equal(at.posts(), before, "nothing was sent");
    assert.equal((await at.send(runId)).status, 202);
    const done = await at.settle(runId, () => at.posts() > before);
    assert.equal(done.status, "completed", JSON.stringify(done));
  });
}

for (const harness of ["pi", "claude-agent"]) {
  test(`${harness}: a person's message during the turn waits at its figure and reaches the model once before the next message`, { timeout: 400_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    const at = await behindGateway(t, { harness });
    const runId = await at.start();
    const earlier = "Count the copper spoons", later = "Count the silver forks";
    const words = new RegExp(`${earlier}|${later}`, "g");
    // One list per request, including both messages if the harness sends them together.
    const asked = () => at.gw.requests.filter((r) => r.method === "POST")
      .map(({ body }) => JSON.stringify(body.input ?? body.messages).match(words) ?? []);
    const before = at.posts();
    const answer = Promise.withResolvers();
    at.state.wait = answer.promise;
    at.state.call = UNKNOWN_TOOL;
    try {
      assert.equal((await at.send(runId, { max_turn_cost_usd: TURN })).status, 202);
      await until(() => at.posts() === before + 1, 60_000, "the turn's first request is out");
      assert.equal((await at.read(runId)).status, "working");
      assert.equal((await at.send(runId, { content: earlier })).status, 202);
    } finally {
      at.state.wait = undefined;
      answer.resolve();
    }

    // The pause can be visible before release marks the messages still in the queue as unable to wake it.
    await until(async () => (await at.store.runs.get(runId)).runner === null, 60_000, "the parking claim released the run");
    waitsAtTurn(await at.read(runId), TURN);
    const queued = (await at.store.commands(runId, 0)).find((row) => row.body.text === earlier);
    assert.ok(queued);
    if (queued.takenAt === null) assert.equal(queued.body.wakes, false);
    await sleep(1_500);
    waitsAtTurn(await at.read(runId), TURN);
    assert.equal(at.posts(), before + 1, "the tool's follow-up did not fit");
    assert.deepEqual(asked().flat(), [], "the model has not read the waiting message");

    assert.equal((await at.send(runId, { content: later })).status, 202);
    const done = await at.settle(runId, () => at.posts() > before + 1);
    assert.equal(done.status, "completed");
    const rows = await at.rows(runId);
    assert.deepEqual(rows.map((body) => body.text).filter((text) => text === earlier || text === later), [earlier, later]);
    const requests = asked();
    assert.deepEqual(requests.flat(), [earlier, later], JSON.stringify(requests));
  });
}

test("a server that takes the field says so", { timeout: 300_000 }, async (t) => {
  await serverStoreOnTarget();
  const server = await serve(t);
  const { body } = await server.api("GET", "/capabilities");
  assert.equal(body.features.messages.turn_cost, true);
});

// A host delivers the run's wakes: the delivery may carry the figure.
const hosted = hostedOn(serverStoreOnTarget);
async function asleep(t, { cap = 5, ...options } = {}) {
  const gateway = await gatewayFor(t, { harness: options.definition?.harness });
  const at = await hosted(t, { cap, faux: undefined, ...options });
  const runId = at.run;
  let n = 0;
  /** A new wake, due now and handed to the host. */
  const hand = async () => {
    const id = `w${++n}`;
    await at.wake(id, { due: at.clock.now() + 60_000 });
    await at.on(at.clock.now() + 60_000, at.hands().length + 1);
    return at.hands().at(-1);
  };
  /** The host's delivery of what it was handed, with `more` beside it. */
  const bring = (sent, more = {}) => at.api("POST", `/runs/${sent.run_id}/messages`, { content: sent.input.content, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id }, ...more });
  const deliver = async (more) => bring(await hand(), more);
  return { ...at, ...gateway, ...acts(at.api, at.store, { key: null }), runId, hand, bring, deliver };
}

// Hold the claim after the pause is visible, while it can still read commands. Holding release alone misses
// this window because the runner has already stopped delivery by then.
function holdTurnPause(beforeCommit = false) {
  const started = Promise.withResolvers();
  const handed = Promise.withResolvers(), letGo = Promise.withResolvers();
  let parking = false, releasing = false;
  return {
    started: started.promise,
    releasing: () => releasing,
    watchRunnerLoop(loop) {
      const command = loop.command.bind(loop);
      loop.command = (row) => {
        const outcome = command(row);
        if (parking && row.kind === (beforeCommit ? "raise" : "steer")) handed.resolve();
        return outcome;
      };
    },
    watchRunnerStore(store) {
      const journal = store.journal.bind(store);
      store.journal = (...args) => {
        const opened = journal(...args);
        const commit = opened.commit.bind(opened);
        opened.commit = async (batches, ...rest) => {
          const pause = batches.flat().some((write) => write.type === "entry" && write.value.kind === KINDS.budget);
          if (pause) {
            parking = true;
            started.resolve();
            if (beforeCommit) await handed.promise;
          }
          const result = await commit(batches, ...rest);
          if (pause) await handed.promise;
          return result;
        };
        return opened;
      };
      const release = store.release.bind(store);
      store.release = async (claim, options) => {
        if (options?.messagesWait) {
          releasing = true;
          await letGo.promise;
        }
        return release(claim, options);
      };
    },
    resume() { handed.resolve(); letGo.resolve(); },
  };
}

test("a cap-only raise while parking wakes one claim which takes it and parks at the same turn figure", { timeout: 300_000, skip: noSetpriv }, async (t) => {
  const hold = holdTurnPause(true);
  const at = await asleep(t, { watchRunnerStore: hold.watchRunnerStore, watchRunnerLoop: hold.watchRunnerLoop, definition: { harness: "claude-agent" } });
  const id = at.runId;
  const run = () => at.store().runs.get(id);
  const raise = async () => (await at.store().commands(id, 0)).findLast((row) => row.kind === "raise");
  const before = at.posts();
  let epoch;
  try {
    assert.equal((await at.send(id, { max_turn_cost_usd: NONE })).status, 202);
    await hold.started;
    epoch = (await run()).epoch;
    const sent = await at.raise(id, { max_cost_usd: 6 });
    assert.deepEqual([sent.status, sent.body.resumed], [200, false]);
    await until(hold.releasing, 60_000, "the parking claim reached release");
    assert.equal((await raise()).takenAt, null);
  } finally {
    hold.resume();
  }
  await until(async () => (await raise()).takenAt !== null && (await run()).runner === null, 60_000, "raised and parked");
  const view = await at.read(id);
  waitsAtTurn(view, NONE);
  assert.deepEqual([view.cost.cap_usd, view.pending.spent_usd, at.posts()], [6, 0, before]);
  assert.equal((await run()).epoch, epoch + 3, "release, one claim and its release");
  assert.equal((await runEntries(at.store(), id)).filter((entry) => entry.kind === KINDS.budget).length, 1);
  assert.equal(await at.store().claim(id, "another", { leaseMs: 30_000 }), null);
});

for (const [name, delivery, figure] of [["a message without a figure", false, undefined], ["a message with a figure", false, TURN], ["a delivery that answers nothing", true, TURN]]) {
  test(`before the parking claim releases a turn pause, ${name} opens the next turn`, { timeout: 300_000, skip: noSetpriv }, async (t) => {
    const hold = holdTurnPause();
    const at = await asleep(t, { watchRunnerStore: hold.watchRunnerStore, watchRunnerLoop: hold.watchRunnerLoop, definition: { harness: "claude-agent" } });
    const wake = delivery ? await at.hand() : undefined;
    const words = wake ? wake.input.content : "Count the blue plates.";
    const before = at.posts();
    try {
      assert.equal((await at.send(at.runId, { max_turn_cost_usd: NONE })).status, 202);
      waitsAtTurn(await at.settle(at.runId), NONE);
      const sent = wake ? await at.bring(wake, { max_turn_cost_usd: figure }) : await at.send(at.runId, { content: words, max_turn_cost_usd: figure });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
      await until(hold.releasing, 60_000, "the parking claim reached release");
      const row = (await at.store().commands(at.runId, 0)).at(-1);
      assert.equal(row.body.max_turn_cost_usd, figure ?? null);
      if (delivery) assert.equal(row.body.answers, false);
      assert.equal(at.posts(), before);
      assert.equal(row.takenAt, null, "the parking claim left the message for its successor");
      assert.equal((await at.read(at.runId)).status, "working", "the accepted message is already shown as going on");
    } finally {
      hold.resume();
    }
    const done = await at.settle(at.runId, () => at.posts() > before);
    assert.equal(done.status, "completed");
    const posts = at.gw.requests.filter((r) => r.method === "POST").slice(before);
    assert.equal(posts.length, 1);
    const messages = posts[0].body.messages.flatMap((message) => message.content);
    assert.ok(messages.some((part) => (part.text ?? part).includes?.(words)));
  });
}

test("a wake delivered with a figure is held to it; at a wait at the figure one without it still waits, one with it goes on", { timeout: 300_000 }, async (t) => {
  const at = await asleep(t);
  at.state.call = UNKNOWN_TOOL;
  const first = await at.deliver({ max_turn_cost_usd: TURN });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const waiting = await at.settle(at.runId, async () => (await at.read(at.runId)).pending?.kind === "budget");
  waitsAtTurn(waiting, TURN);
  assert.equal(at.posts(), 2);
  // A wake that comes due while the run waits there is handed to the host too.
  const wake = await at.hand();
  const without = await at.bring(wake);
  assert.deepEqual([without.status, without.body.error?.code], [409, "not_continuable"], JSON.stringify(without.body));
  waitsAtTurn(await at.read(at.runId), TURN);
  assert.equal(at.posts(), 2);
  const withOne = await at.bring(wake, { max_turn_cost_usd: TURN });
  assert.equal(withOne.status, 202, JSON.stringify(withOne.body));
  const done = await at.settle(at.runId, () => at.posts() === 3);
  assert.equal(done.status, "completed", JSON.stringify(done));
});

async function wakeBehindTurn(t) {
  const at = await asleep(t);
  let answer;
  at.state.wait = new Promise((resolve) => (answer = resolve));
  at.state.call = UNKNOWN_TOOL;
  assert.equal((await at.send(at.runId, { max_turn_cost_usd: TURN })).status, 202);
  await until(() => at.posts() === 2, 60_000, "the turn's request is out");
  await at.wake("during", { due: at.clock.now() + 60_000 });
  await at.on(at.clock.now() + 60_000);
  assert.equal(at.hands().length, 0, "a run at work is handed no wake");
  answer();
  waitsAtTurn(await at.settle(at.runId, async () => (await at.read(at.runId)).pending?.kind === "budget"), TURN);
  return at;
}

async function lookAtPauses(t, at, fails) {
  const clock = fakeClock(new Date(at.clock.now() + LOOK_MS).toISOString());
  const errors = [];
  const engine = new Triggers({
    store: at.store(), clock, wakes: true, launchHook: { url: at.hook.url, secret: mintSecret() },
    settings: () => undefined, targetIssues: async () => [], runOf: async () => null,
    say: (event) => { if (event.condition === "triggers_unreadable") errors.push([event.error, event.level]); },
    async turnPauseOf(id) {
      if (fails(id)) throw new Error("turn pause unreadable");
      const run = await momentOverStore(at.store(), id);
      return run.turnPaused ? run.pause : undefined;
    },
  });
  t.after(() => engine.close());
  await engine.start();
  return { clock, errors };
}

test("a wake due during a turn reaches the host on the next look after a failed turn pause read", { timeout: 300_000 }, async (t) => {
  const at = await wakeBehindTurn(t);
  let reads = 0;
  const { clock, errors } = await lookAtPauses(t, at, () => ++reads === 1);
  assert.deepEqual(errors, [["turn pause unreadable", "error"]]);
  assert.equal(at.hands().length, 0);
  clock.to(new Date(clock.timer.at).toISOString());
  await until(() => at.hands().length === 1, 10_000, "the next look hands the wake to the host");
  assert.equal(at.hands()[0].trigger_id, "during");
});

test("an unreadable turn pause lets the next wake reach the host in the same look and its own wake once the read succeeds", { timeout: 300_000 }, async (t) => {
  const at = await asleep(t);
  const second = await at.api("POST", "/agents/chat/runs", { input: { content: "Say hello." }, max_cost_usd: 5 });
  const other = second.body.run_id;
  assert.equal((await at.settle(other)).status, "completed");
  const due = at.clock.now() + 60_000;
  const turns = new Map();
  for (const id of [at.runId, other]) {
    const reply = Promise.withResolvers();
    turns.set(id, reply);
    at.state.wait = reply.promise;
    const posts = at.posts();
    assert.equal((await at.send(id, { max_turn_cost_usd: TURN })).status, 202);
    await until(() => at.posts() > posts, 60_000, "the turn's request is out");
  }
  await at.wake("during", { due });
  await at.store().triggers.create({
    id: "other", agentId: "chat", name: "other wake", enabled: true,
    source: { kind: "schedule", at: new Date(due).toISOString() }, nextAt: due, catchupWindowS: 3_600,
    target: { kind: "message_run", run_id: other, input: { content: "Wake." }, wake: { by: "run", reason: "Check again." } },
  });
  await at.on(due);
  assert.equal(at.hands().length, 0);
  for (const [id, reply] of turns) {
    at.state.call = UNKNOWN_TOOL;
    reply.resolve();
    waitsAtTurn(await at.settle(id, async () => (await at.read(id)).pending?.kind === "budget"), TURN);
  }

  // Let the store choose the order. The first run stays unreadable throughout this look.
  let first, unreadable = true;
  const { clock, errors } = await lookAtPauses(t, at, (id) => {
    first ??= id;
    return unreadable && id === first;
  });
  assert.deepEqual(errors, [["turn pause unreadable", "error"]]);
  await until(() => at.hands().length === 1, 10_000, "the other wake reaches the host in the same look");
  const next = first === at.runId ? other : at.runId;
  assert.equal(at.hands()[0].run_id, next);
  unreadable = false;
  clock.to(new Date(clock.timer.at).toISOString());
  await until(() => at.hands().length === 2, 10_000, "the next look hands the first wake to the host");
  await until(async () => (await at.fired(at.hands()[1].trigger_id))[0]?.startBy != null, 10_000, "the host took the wake");
  clock.to(new Date(clock.now() + LOOK_MS).toISOString());
  await armed(clock, clock.now() + LOOK_MS);
  assert.deepEqual(at.hands().map((hand) => hand.run_id), [next, first]);
});

test("a wake that came due while the turn was at work is handed to the host once the run waits at the turn's figure", { timeout: 300_000 }, async (t) => {
  const at = await wakeBehindTurn(t);
  // The next look at what waits.
  await at.on(at.clock.now() + LOOK_MS, 1);
  const brought = await at.bring(at.hands()[0], { max_turn_cost_usd: TURN });
  assert.equal(brought.status, 202, JSON.stringify(brought.body));
  assert.equal((await at.settle(at.runId, () => at.posts() === 3)).status, "completed");
});

test("the same wake goes to the host once at each turn pause", { timeout: 300_000 }, async (t) => {
  const at = await asleep(t);
  const pause = async () => {
    const epoch = (await at.store().runs.get(at.runId)).epoch;
    assert.equal((await at.send(at.runId, { max_turn_cost_usd: NONE })).status, 202);
    await until(async () => {
      const run = await at.store().runs.get(at.runId);
      return run.epoch > epoch && run.state === "parked" && run.runner === null;
    }, 60_000, "parked at a fresh pause");
    waitsAtTurn(await at.read(at.runId), NONE);
  };
  await pause();
  const wake = await at.hand();
  await until(async () => (await at.fired(wake.trigger_id))[0]?.startBy != null, 10_000, "handed to host");
  await at.on((await at.fired(wake.trigger_id))[0].startBy + 1);
  await at.on(at.clock.now() + LOOK_MS);
  assert.equal(at.hands().length, 1, "expiry does not repeat the offer at this pause");
  await pause();
  await at.on(at.clock.now() + LOOK_MS, 2);
  assert.deepEqual(at.hands().map((hand) => hand.firing_id), [wake.firing_id, wake.firing_id]);
});

test("a host that could not take the wake at a wait at the figure is asked again", { timeout: 300_000 }, async (t) => {
  const at = await asleep(t);
  assert.equal((await at.send(at.runId, { max_turn_cost_usd: NONE })).status, 202);
  waitsAtTurn(await at.settle(at.runId), NONE);
  at.host.say = keep(60);
  await at.wake("kept", { due: at.clock.now() + 60_000 });
  await at.on(at.clock.now() + 60_000, 1);
  at.host.say = TAKEN;
  await at.on(at.clock.now() + 60_000, 2);
  const brought = await at.bring(at.hands()[1], { max_turn_cost_usd: TURN });
  assert.equal(brought.status, 202, JSON.stringify(brought.body));
});

test("a wait at the run's cap is opened by no delivery, a figure or not", { timeout: 300_000 }, async (t) => {
  const at = await asleep(t, { cap: TURN });
  // Handed while the run was asleep: a run that waits is handed none.
  const wake = await at.hand();
  assert.equal((await at.send(at.runId)).status, 202);
  assert.equal((await at.settle(at.runId, async () => (await at.read(at.runId)).pending?.kind === "budget")).pending?.kind, "budget");
  for (const more of [{ max_turn_cost_usd: 1 }, {}]) {
    const refused = await at.bring(wake, more);
    assert.deepEqual([refused.status, refused.body.error?.code], [409, "not_continuable"], JSON.stringify(refused.body));
  }
  assert.equal(at.posts(), 1);
});

const bird = { name: "ask_person", input: { question: "Which bird?" } };
const pauseQuestion = (at) => at.api("POST", `/runs/${at.runId}/stop?pause=question`);

async function pausedQuestion(at) {
  at.state.call = bird;
  assert.equal((await at.send(at.runId)).status, 202);
  const asked = await at.settle(at.runId);
  assert.equal(asked.pending?.kind, "question");
  const pause = await pauseQuestion(at);
  assert.deepEqual([pause.status, pause.body.stopped], [200, true]);
  await until(async () => (await at.store().runs.get(at.runId)).state === "stopped", 60_000, "the host's pause");
  const { pending } = await at.read(at.runId);
  assert.deepEqual(pending, { ...asked.pending, kind: "stopped", pause: "question" });
  return pending;
}

test("a wake with a figure cannot answer a question the host paused", { timeout: 300_000 }, async (t) => {
  const at = await asleep(t, { definition: { tools: ["ask_person"] } });
  const wake = await at.hand();
  const question = await pausedQuestion(at);
  const before = await at.store().commands(at.runId, 0);
  const refused = await at.bring(wake, { max_turn_cost_usd: TURN });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.deepEqual((await at.read(at.runId)).pending, question);
  assert.deepEqual(await at.store().commands(at.runId, 0), before);
  assert.equal(at.posts(), 2);
  assert.deepEqual((await at.fired(wake.trigger_id)).map((f) => f.state.kind), ["awaiting_host_delivery"]);
  const answer = await at.send(at.runId, { content: "An egret." });
  assert.deepEqual([answer.status, answer.body.mode], [202, "answer"]);
  assert.equal((await at.settle(at.runId)).status, "completed");
  assert.equal((await at.bring(wake, { max_turn_cost_usd: TURN })).status, 202, "the same firing is still deliverable");
  assert.equal((await at.settle(at.runId, () => at.posts() === 4)).status, "completed");
});

test("the answer to a question the host paused opens its own turn with its own figure", { timeout: 300_000 }, async (t) => {
  const at = await asleep(t, { definition: { tools: ["ask_person"] } });
  const question = await pausedQuestion(at);
  at.state.call = UNKNOWN_TOOL;
  const answer = await at.send(at.runId, { content: "A heron.", question_asked_at: question.asked_at, max_turn_cost_usd: TURN });
  assert.deepEqual([answer.status, answer.body.mode], [202, "answer"], JSON.stringify(answer.body));
  const waiting = await at.settle(at.runId);
  waitsAtTurn(waiting, TURN);
  assert.ok(waiting.pending.spent_usd >= ONE && waiting.pending.spent_usd < TURN);
  assert.equal(at.posts(), 3, "only the first request after the answer fit");
  assert.match(at.gw.requests.at(-1).raw, /A heron\./);
});

test("the host cannot pause a turn limit as a question", { timeout: 300_000 }, async (t) => {
  const at = await asleep(t);
  assert.equal((await at.send(at.runId, { max_turn_cost_usd: NONE })).status, 202);
  const waiting = await at.settle(at.runId);
  waitsAtTurn(waiting, NONE);
  const pause = await pauseQuestion(at);
  assert.deepEqual([pause.status, pause.body.stopped], [200, false]);
  assert.deepEqual((await at.read(at.runId)).pending, waiting.pending);
  assert.ok(!(await at.store().commands(at.runId, 0)).some((row) => row.kind === "stop"));
  assert.equal(at.posts(), 1);
});

test("a turn limit then a host pause: only the answer releases the question and its wake", { timeout: 300_000 }, async (t) => {
  // A stopped run takes no raise. Hold its stop so the raise reaches the store while the pause is visible.
  const release = Promise.withResolvers();
  const at = await asleep(t, { definition: { tools: ["ask_person"] }, watchRunnerLoop(loop) {
    const command = loop.command.bind(loop);
    loop.command = async (row) => {
      if (row.kind === "stop") await release.promise;
      return command(row);
    };
  } });
  const id = at.runId;
  const first = (await at.read(id)).cost.usd;
  assert.equal((await at.send(id, { max_turn_cost_usd: NONE })).status, 202);
  waitsAtTurn(await at.settle(id), NONE);
  at.state.call = bird;
  const raise = await at.raise(id, { max_cost_usd: 6, max_turn_cost_usd: 1 });
  assert.deepEqual([raise.status, raise.body.resumed], [200, true]);
  const asking = await at.settle(id, () => at.posts() === 2);
  assert.equal(asking.pending?.kind, "question");
  try {
    assert.equal((await pauseQuestion(at)).body.stopped, true);
    const paused = (await at.read(id)).pending;
    assert.deepEqual(paused, { ...asking.pending, kind: "stopped", pause: "question" });
    const later = await at.raise(id, { max_cost_usd: 7 });
    assert.deepEqual([later.status, later.body.resumed], [200, false]);
    assert.deepEqual((await at.read(id)).pending, paused, "a raise cannot answer the question");
  } finally {
    release.resolve();
  }
  await until(async () => (await at.store().runs.get(id)).state === "stopped", 60_000, "the host's pause");
  await at.wake("between", { due: at.clock.now() + 60_000 });
  await at.on(at.clock.now() + 60_000);
  assert.deepEqual((await at.fired("between")).map((f) => f.status), ["due"]);
  assert.deepEqual([at.hands().length, at.posts()], [0, 2]);
  assert.equal((await at.read(id)).pending?.pause, "question");
  const answer = await at.send(id, { content: "An egret.", question_asked_at: asking.pending.asked_at, max_turn_cost_usd: TURN });
  assert.deepEqual([answer.status, answer.body.mode], [202, "answer"], JSON.stringify(answer.body));
  const done = await at.settle(id);
  assert.deepEqual([done.status, at.posts()], ["completed", 3]);
  const entries = await runEntries(at.store(), id);
  const figures = entries.filter((e) => e.kind === KINDS.turnFigure).map(({ data }) => [data.usd, Number(data.fromUsd.toFixed(6))]);
  assert.deepEqual(figures, [[NONE, first], [1, first], [TURN, asking.cost.usd]]);
  const bills = entries.filter((e) => e.kind === "runner.turn");
  assert.equal(bills.length, 3);
  assert.equal(Number(bills.reduce((sum, e) => sum + e.data.bookedUsd, 0).toFixed(6)), done.cost.usd);
  await at.on(at.clock.now() + LOOK_MS, 1);
  await at.on(at.clock.now() + LOOK_MS);
  assert.deepEqual(at.hands().map((h) => h.trigger_id), ["between"]);
});

test("a delivery with a figure cannot answer a pending approval", { timeout: 300_000 }, async (t) => {
  const at = await asleep(t, { accounts: true, openSetup: true, definition: { tools: ["read"], tool_settings: { read: { permission: "ask" } } } });
  const wake = await at.hand();
  at.state.call = { name: "read", input: { path: "notes.txt" } };
  assert.equal((await at.send(at.runId)).status, 202);
  const waiting = await at.settle(at.runId);
  assert.equal(waiting.pending?.kind, "approval", JSON.stringify(waiting));
  const before = await at.store().commands(at.runId, 0);
  const refused = await at.bring(wake, { max_turn_cost_usd: TURN });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  const after = await at.read(at.runId);
  assert.equal(after.status, "input_required");
  assert.deepEqual(after.pending, waiting.pending);
  assert.deepEqual(await at.store().commands(at.runId, 0), before);
});

test("a turn the run opens by itself counts to the last figure, with everything spent since", { timeout: 300_000 }, async (t) => {
  const at = await asleep(t);
  assert.equal((await at.send(at.runId, { max_turn_cost_usd: ONE + TURN })).status, 202);
  assert.equal((await at.settle(at.runId, () => at.posts() === 2)).status, "completed");
  assert.equal((await at.deliver()).status, 202);
  assert.equal((await at.settle(at.runId, () => at.posts() === 3)).status, "completed", "$0.20 of $0.202 spent");
  assert.equal((await at.deliver()).status, 202);
  const waiting = await at.settle(at.runId, async () => (await at.read(at.runId)).pending?.kind === "budget");
  waitsAtTurn(waiting, ONE + TURN);
  assert.equal(at.posts(), 3);
});

test("end-of-turn learning counts against the same figure when the run wakes itself", { timeout: 300_000 }, async (t) => {
  const at = await asleep(t, { learning: "on", definition: { learning: { draft_after: 1 } } });
  const before = await at.read(at.runId);
  const start = at.posts();
  const figure = ONE + TURN;
  assert.equal((await at.send(at.runId, { max_turn_cost_usd: figure })).status, 202);
  const done = await at.settle(at.runId, () => at.posts() > start);
  assert.equal(done.status, "completed", "learning did not pause the turn");
  const job = done.cost.usd - before.cost.usd;
  const learning = done.cost.compile_usd - before.cost.compile_usd;
  assert.ok(job >= ONE && job < TURN, "the job alone leaves room for another request");
  assert.ok(learning > 0 && job + learning > figure, "the paid compile takes that room");

  const posts = at.posts();
  assert.equal((await at.deliver()).status, 202);
  const wake = await at.settle(at.runId, async () => at.posts() > posts || (await at.read(at.runId)).pending?.kind === "budget");
  waitsAtTurn(wake, figure);
  assert.ok(Math.abs(wake.pending.spent_usd - (job + learning)) < 1e-6, "only the job and learning since the message count");
  assert.equal(at.posts(), posts, "the wake sent no request");
});

for (const turn of [5, 3]) {
  test(`the ${turn === 5 ? "run cap" : "turn figure"} that cut the answer still owns it after a raise in flight`, async (t) => {
    await serverStoreOnTarget();
    const release = Promise.withResolvers();
    const endpoint = await responsesEndpoint(t, "Part of the report", 10_000, {
      incomplete: true, replies: [{ incomplete: false }], wait: (n) => n === 2 && release.promise,
    });
    withEnv(t, { AGENT_MODEL_BASE_URL: endpoint.url, AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL: "particle-1", AGENT_MODEL_PRICE: "0,100" }, NAMES);
    const server = await serve(t, { faux: undefined });
    assert.equal((await server.api("POST", "/agents", agent("spender", { max_cost_usd: 5 }))).status, 201);
    const at = acts(server.api, () => server.store, { key: null });
    const id = await at.start({ model_key: undefined });
    assert.equal((await at.read(id)).cost.usd, 1);
    try {
      assert.equal((await at.send(id, { max_turn_cost_usd: turn })).status, 202);
      await until(() => endpoint.bodies.length === 2, 20_000, "answer held");
      const asked = endpoint.bodies[1].max_output_tokens;
      assert.ok(asked <= Math.min(4, turn) * 10_000 && asked > (Math.min(4, turn) - 1) * 10_000, String(asked));
      assert.equal((await at.raise(id, { max_cost_usd: 10 })).status, 200);
      await until(async () => (await server.store.commands(id, 0)).some((row) => row.kind === "raise" && row.takenAt !== null), 20_000, "raise taken");
    } finally {
      release.resolve();
    }
    const run = await at.settle(id);
    assert.equal(run.cost.cap_usd, 10);
    if (turn === 5) assert.deepEqual([run.status, run.error?.details?.reason], ["failed", "cap_cut"]);
    else {
      waitsAtTurn(run, turn);
      assert.match(run.pending.said, /this turn may cost stopped the model/);
    }
  });
}

for (const host_cap of [undefined, { usd: "none", rate: 2 }]) test("the figure bounds the output a request may ask for, and an answer cut there waits" + (host_cap ? " in host dollars" : ""), { timeout: 300_000 }, async (t) => {
  await serverStoreOnTarget();
  // The first answer is whole, every later one stops at its length. Input costs nothing, output $1 a million tokens.
  const endpoint = await responsesEndpoint(t, "The report so far: revenue rose 12%, and", 10, { incomplete: true, replies: [{ incomplete: false }] });
  withEnv(t, { AGENT_MODEL_BASE_URL: endpoint.url, AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL: "particle-1", AGENT_MODEL_PRICE: "0,1" }, NAMES);
  const server = await serve(t, { faux: undefined });
  assert.equal((await server.api("POST", "/agents", agent("spender", { max_cost_usd: 5 }))).status, 201);
  const at = acts(server.api, () => server.store, { key: null });
  const started = await server.api("POST", "/agents/spender/runs", { input: { content: "Say hi." }, host_cap });
  const runId = started.body.run_id;
  assert.equal((await at.settle(runId)).status, "completed");
  const sent = endpoint.bodies.length;
  assert.equal((await at.send(runId, { content: "Write the report.", max_turn_cost_usd: 0.05 })).status, 202);
  const waiting = await at.settle(runId, async () => (await at.read(runId)).pending?.kind === "budget");
  waitsAtTurn(waiting, 0.05);
  const asked = endpoint.bodies[sent].max_output_tokens;
  assert.ok(asked <= 50_000 && asked > 40_000, `$0.05 buys 50,000 output tokens, and the request asked ${asked}`);
  assert.match(waiting.pending.said, /this turn may cost stopped the model/);
  assert.ok(waiting.pending.said.startsWith(host_cap ? "The $0.10 " : "The $0.05 "));
});

async function withTeam(t, triggerClock) {
  await serverStoreOnTarget();
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1" });
  const gateway = await gatewayFor(t);
  const server = await serve(t, { faux: undefined, triggerClock });
  assert.equal((await server.api("POST", "/agents", agent("helper"))).status, 201);
  assert.equal((await server.api("POST", "/agents", agent("spender", { max_cost_usd: 5, tools: ["team"], tool_settings: { team: { agents: ["helper"] } } }))).status, 201);
  // The server's own model key: a lead with a key handed to it starts no worker.
  const at = acts(server.api, () => server.store, { key: null });
  const lead = await at.start({ model_key: undefined });
  const call = async (args) => {
    const row = await server.store.runs.get(lead);
    return teamCall({ store: server.store, env: { ...process.env }, data: server.data, sealKey: undefined }, { runId: lead, agentId: row.agentId, money: { rate: 1 } }, args, undefined, Date.now());
  };
  const team = async (args) => {
    const answer = await call(args);
    assert.ok(!answer.isError, answer.output[0].text);
  };
  const startWorker = async () => {
    await team({ action: "start", agent_id: "helper", name: "h", content: "Count to one.", max_cost_usd: 1 });
    await server.api("POST", `/triggers/${startRowId(lead, "h")}/fire`, undefined, { "idempotency-key": "h" });
    return until(async () => (await server.store.runs.list({ labels: { started_by: lead, worker: "h" } }))[0]?.id, 60_000, "the worker's run");
  };
  return { ...at, ...gateway, lead, store: server.store, call, team, startWorker };
}

for (const news of [true, false]) {
  test(`${news ? "a worker's news" : "a team message"} without a figure waits at the turn's figure and is read when the run continues`, { timeout: 300_000 }, async (t) => {
    const clock = fakeClock(new Date().toISOString());
    const at = await withTeam(t, clock);
    // Let the trigger engine finish each look before advancing to the next retry.
    const waitFor = (check, what) => until(async () => {
      const next = Math.max(clock.now(), Date.now()) + LOOK_MS + 1000;
      await armed(clock, next);
      clock.to(new Date(next).toISOString());
      await sleep(300);
      return check();
    }, 60_000, what);
    // Hold the worker's answer until its lead is parked. In the other case the worker itself parks.
    let release;
    if (news) at.state.wait = new Promise((resolve) => (release = resolve));
    const worker = await at.startWorker();
    if (news) await until(() => at.posts() === 2, 60_000, "worker's request");
    else await at.settle(worker);
    const run = news ? at.lead : worker;
    assert.equal((await at.send(run, { max_turn_cost_usd: NONE })).status, 202);
    waitsAtTurn(await at.settle(run), NONE);
    const words = news ? `Run ${worker} ended: completed.` : "Check the blue folder.";
    if (news) {
      at.state.wait = undefined;
      release();
      await at.settle(worker);
    } else await at.team({ action: "message", name: "h", content: words });
    const trigger = news ? teamWakeId(at.lead) : (await at.store.triggers.all()).find((row) => row.target.run_id === worker && row.target.team).id;
    await waitFor(async () => (await at.store.triggers.firings(trigger)).some((f) =>
      f.status === "due" && (news ? f.waitsOn === `turn:${run}` : f.retryAt !== null && f.reason === WAITS_ON_A_PERSON)), "firing kept for later");
    waitsAtTurn(await at.read(run), NONE);
    const heard = () => at.gw.requests.some((request) => request.raw.includes(words));
    assert.equal(heard(), false);
    assert.equal((await at.send(run)).status, 202);
    assert.equal((await at.settle(run)).status, "completed");
    await waitFor(heard, "the model reads the waiting message");
    assert.equal((await at.settle(run)).status, "completed");
    assert.equal((await at.rows(run)).filter((body) => body.text?.includes(words)).length, 1);
  });
}

test("a worker run's cost is its own: it does not count on the turn that started it", { timeout: 300_000 }, async (t) => {
  const at = await withTeam(t);
  const { lead, call, team, startWorker } = at;
  let release;
  at.state.wait = new Promise((resolve) => (release = resolve));
  assert.equal((await at.send(lead, { max_turn_cost_usd: ONE + TURN })).status, 202);
  await until(() => at.posts() === 2, 60_000, "the lead's request is out");
  at.state.wait = undefined;
  const worker = await startWorker();
  assert.ok((await at.settle(worker)).cost.usd >= ONE, "the worker spent its own");
  // The run's own tool takes no figure, and a message it sends leaves the worker's as it is.
  const refused = await call({ action: "message", name: "h", content: "Again.", max_turn_cost_usd: 100 });
  assert.match(refused.output[0].text, /"max_turn_cost_usd" does not go with message/);
  await team({ action: "message", name: "h", content: "Again." });
  const told = await until(async () => (await at.rows(worker))[0], 60_000, "the team's message");
  assert.equal("max_turn_cost_usd" in told, false, JSON.stringify(told));
  // $0.10 of the lead's own is spent once this is answered: the next request fits only if the worker's $0.10 is not.
  at.state.call = UNKNOWN_TOOL;
  release();
  const done = await at.settle(lead);
  assert.equal(done.status, "completed", JSON.stringify(done));
});

test("a pane's raise takes no figure", async () => {
  const store = { commands: async () => [], runners: { live: async () => [] }, runs: { launch: async () => ({ body: { pane: "claude" } }) } };
  const moment = { id: "run-1", kind: "agentic", maxCostUsd: 1, paused: true };
  await assert.rejects(raiseCap(store, moment, 2, undefined, undefined, undefined, undefined, undefined, 0.5), (error) => error.extra?.fields?.[0]?.field === "max_turn_cost_usd" && /pane/.test(error.message));
});

test("a wrap-up told under one turn's figure is not the next turn's, at the same amount", () => {
  const figure = (id, command) => ({ id, kind: KINDS.turnFigure, data: { command, usd: 1, fromUsd: 0 } });
  const told = (id, turn) => ({ id, kind: CAP_WRAPUP, data: { capUsd: 1, turn } });
  assert.equal(windDownOf([figure(1, 7), told(2, 7)], 5).woundDown, true);
  assert.equal(windDownOf([figure(1, 7), told(2, 7)], 1).woundDown, true, "a tie winds down under the turn's figure");
  assert.equal(windDownOf([figure(1, 7), told(2, 7), figure(3, 9)], 5).woundDown, false);
});

/** A checked upload lost before placement. The store accepts the row and the runner refuses it after taking its figure. */
async function missingFile(store, id, figure) {
  const row = await store.command(id, { kind: "steer", body: { text: "Read it.", message_id: "missing", file_ids: ["lost"], max_turn_cost_usd: figure } });
  await until(async () => (await store.commands(id, row.id - 1))[0]?.refused, 15_000, "file refused");
  assert.equal((await runEntries(store, id)).findLast((e) => e.kind === KINDS.turnFigure)?.data.command, row.id);
}

for (const which of ["higher", "lower", "lower across a lost runner", "without an earlier figure"]) {
  test(`a message refused during a turn leaves its original limit: ${which}`, async (t) => {
    const crash = which.includes("lost");
    const release = Promise.withResolvers();
    let beforeWrite = false;
    const at = await behindGateway(t, {
      cap: 50, price: "100,0", runnerTiming: { leaseMs: 4_000, renewEveryMs: 500, stopMarginMs: 500 },
      watchRunnerLoop(loop) {
        if (which !== "lower") return;
        const command = loop.command.bind(loop);
        loop.command = async (row) => {
          const outcome = await command(row);
          if (row.body.message_id === "missing" && "refused" in outcome) {
            // The next request must fit before delivery can record the refusal.
            release.resolve();
            beforeWrite = await until(() => at.posts() === 4, 10_000);
          }
          return outcome;
        };
      },
    });
    const id = await at.start();
    // The first tool request books $3. Hold the second while the message is placed.
    at.state.usage.input = 30_000;
    at.state.call = UNKNOWN_TOOL;
    Object.defineProperty(at.state, "wait", { get: () => at.posts() === 3 ? release.promise : undefined });
    const higher = which === "higher";
    try {
      assert.equal((await at.send(id, which.startsWith("without") ? {} : { max_turn_cost_usd: 5 })).status, 202);
      await until(() => at.posts() === 3, 20_000, "second request held");
      at.state.usage.input = higher ? 20_000 : 1_000;
      at.state.call = UNKNOWN_TOOL;
      await missingFile(at.store, id, higher ? 20 : NONE);
      if (which === "lower") assert.ok(beforeWrite);
      if (crash) {
        await at.crashRunner();
        await until(() => at.posts() >= 4, 20_000, "the new runner retried the held request");
      }
    } finally {
      release.resolve();
    }
    const run = await at.settle(id);
    if (higher) {
      waitsAtTurn(run, 5);
      assert.equal(run.pending.spent_usd, 5);
      assert.equal(at.posts(), 3);
    } else {
      assert.deepEqual([run.status, run.pending], ["completed", null]);
      assert.equal(at.posts(), crash ? 5 : 4);
    }
  });
}

test("a turn told to wrap up under its restored figure is not asked again", async (t) => {
  await serverStoreOnTarget();
  const release = Promise.withResolvers();
  const endpoint = await responsesEndpoint(t, "A short answer", 10_000, {
    replies: [{}, { incomplete: true }], wait: (n) => n === 2 && release.promise,
  });
  withEnv(t, { AGENT_MODEL_BASE_URL: endpoint.url, AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL: "particle-1", AGENT_MODEL_PRICE: "10,0" }, NAMES);
  const server = await serve(t, { faux: undefined });
  assert.equal((await server.api("POST", "/agents", agent("spender", { max_cost_usd: 5 }))).status, 201);
  const at = acts(server.api, () => server.store, { key: null });
  const id = await at.start({ model_key: undefined });
  try {
    assert.equal((await at.send(id, { max_turn_cost_usd: 0.275 })).status, 202);
    await until(() => endpoint.bodies.length === 2, 20_000, "answer held");
    await missingFile(server.store, id, 2);
  } finally {
    release.resolve();
  }
  const run = await at.settle(id);
  const notes = (await runEntries(server.store, id)).filter((e) => e.kind === CAP_WRAPUP && e.data.turn);
  assert.deepEqual(notes.map((e) => e.data.capUsd), [0.275]);
  assert.equal(endpoint.bodies.length, 2);
  assert.equal(run.stopped_for, "budget");
});

test("a message put off during paid learning counts only from its own turn", async (t) => {
  const release = Promise.withResolvers();
  let later = false;
  const at = await behindGateway(t, {
    learning: "on", definition: { learning: { draft_after: 1 } },
    watchRunnerLoop(loop) {
      const command = loop.command.bind(loop);
      loop.command = async (row) => {
        const outcome = await command(row);
        if (row.kind === "steer" && "later" in outcome) later = true;
        return outcome;
      };
    },
  });
  Object.defineProperty(at.state, "wait", { get() {
    if (at.gw.requests.at(-1).raw.includes("next-heron")) at.state.call = UNKNOWN_TOOL;
    return at.posts() === 2 ? release.promise : undefined;
  } });
  const started = await at.api("POST", "/agents/spender/runs", { input: { content: "Remember heron." }, model_key: KEY });
  const id = started.body.run_id;
  try {
    await until(() => at.posts() === 2, 20_000, "learning held");
    assert.equal((await at.read(id)).status, "completed");
    const sent = await at.send(id, { content: "next-heron", max_turn_cost_usd: TURN });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await until(() => later, 20_000, "message put off");
  } finally {
    release.resolve();
  }
  const run = await at.settle(id, async () => (await at.read(id)).pending?.kind === "budget");
  waitsAtTurn(run, TURN);
  assert.ok(run.cost.usd > 2 * ONE, "the run paid for its answer and learning");
  assert.ok(run.pending.spent_usd >= ONE && run.pending.spent_usd < TURN, JSON.stringify(run.pending));
  assert.equal(at.gw.requests.filter((r) => r.raw.includes("next-heron")).length, 1);
});

for (const limited of [true, false]) {
  test(`a completed run keeps its limits on a message ${limited ? "with" : "without"} a turn figure`, async (t) => {
    const at = await behindGateway(t);
    const limits = { time_usd: 1, other_usd: 4, allowances: [] };
    const id = await at.start({ limits, max_cost_usd: 5 });
    at.state.call = UNKNOWN_TOOL;
    assert.equal((await at.send(id, limited ? { max_turn_cost_usd: TURN } : {})).status, 202);
    const run = await at.settle(id);
    assert.deepEqual([run.cost.limits, run.cost.cap_usd], [limits, 5]);
    if (limited) {
      waitsAtTurn(run, TURN);
      for (const [part, cap] of [["other_usd", 6], ["other_usd", 6], ["time_usd", 7]]) {
        const { status, body } = await at.raise(id, { limits: { [part]: part === "other_usd" ? 5 : 2 } });
        assert.deepEqual([status, body.resumed, body.message_id], [200, false, undefined]);
        const view = await at.read(id);
        assert.deepEqual([view.cost.cap_usd, view.cost.limits.other_usd, view.pending], [cap, 5, run.pending]);
      }
    } else assert.equal(run.status, "completed");
    assert.equal(at.posts(), limited ? 2 : 3);
  });
}

const turnFigures = async (at, id) => (await runEntries(at.store, id)).filter((entry) => entry.kind === KINDS.turnFigure);

function refusedSteer({ status, body }) {
  assert.deepEqual([status, body.error?.code, body.error?.details],
    [412, "precondition_failed", { reason: "mode_not_expected", mode: "follow_up" }], JSON.stringify(body));
}

async function allowSteers(at) {
  for (const row of await at.store.runners.live(60_000)) await at.store.runners.put({ ...row, version: "1.0.0" });
}

for (const park of [false, true]) for (const figure of [TURN, undefined]) {
  test(`an explicit steer ${park ? "paused idle" : "held between turns"} ${figure ? "sets the turn limit" : "cannot clear the turn limit"}`, { timeout: 300_000, skip: noSetpriv }, async (t) => {
    const { at, runId, turn, paused, answers } = await terminalRun(t, park);
    await turn("First turn");
    if (park) await paused();
    else await until(async () => (await momentOverStore(at.store, runId)).heldIdle, 60_000, "between turns");
    await allowSteers(at);
    const words = { content: "Count the plates.", expect_mode: "steer" };
    const before = await turnFigures(at, runId);
    assert.equal(before.at(-1).data.usd, TURN);
    if (!figure) {
      const commands = await at.store.commands(runId, 0);
      const key = { "Idempotency-Key": "plates" };
      refusedSteer(await at.send(runId, words));
      refusedSteer(await at.send(runId, words, key));
      const changed = await at.send(runId, { ...words, max_turn_cost_usd: 1 }, key);
      assert.deepEqual([changed.status, changed.body.error?.code], [409, "idempotency_mismatch"]);
      assert.deepEqual(await at.store.commands(runId, 0), commands);
      assert.deepEqual(await turnFigures(at, runId), before);
    }
    const limit = figure ?? 1;
    const sent = await at.send(runId, { ...words, max_turn_cost_usd: limit });
    assert.deepEqual([sent.status, sent.body.mode], [202, "follow_up"], JSON.stringify(sent.body));
    assert.equal((await at.rows(runId)).at(-1).max_turn_cost_usd, limit);
    await until(() => answers(words.content), 60_000, "the steer answered");
    assert.equal(await answers(words.content), 1);
    assert.deepEqual((await turnFigures(at, runId)).map((entry) => entry.data.usd), [TURN, limit]);
  });
}

test("an explicit steer held between turns without a limit opens a turn", { timeout: 300_000, skip: noSetpriv }, async (t) => {
  const { at, runId, answers } = await terminalRun(t, false);
  await allowSteers(at);
  const content = "Count the plates.";
  assert.equal((await at.send(runId, { content, expect_mode: "steer" })).status, 202);
  await until(() => answers(content), 60_000, "the steer answered");
  assert.deepEqual(await turnFigures(at, runId), []);
});

for (const when of ["held between turns", "paused idle", "paused idle at the write"]) {
  const race = when === "paused idle at the write";
  const park = when !== "held between turns";
  for (const limited of race ? [true] : [true, false]) {
    test(`a trigger steer ${when} ${limited ? "leaves the firing for one retry with a limit" : "delivers once without a limit"}`, { timeout: 300_000, skip: noSetpriv }, async (t) => {
      const hook = await hookServer(t);
      const content = "Count the plates.";
      let pauseAtWrite = race;
      const { at, runId, turn, paused, stopTurn } = await terminalRun(t, park, {
        launchHook: { url: hook.url, secret: mintSecret() },
        beforeSubmit: async (_, text) => {
          if (pauseAtWrite && text === content) {
            pauseAtWrite = false;
            stopTurn();
            await paused();
          }
        },
      });
      const made = await at.api("POST", "/triggers", {
        name: "plates", enabled: false, source: { kind: "schedule", cron: "0 9 * * 1", timezone: "UTC" },
        target: { kind: "message_run", run_id: runId, input: { content } },
      });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const id = made.body.id;
      const fired = await at.api("POST", `/triggers/${id}/fire`, undefined, { "Idempotency-Key": "plates" });
      assert.equal(fired.status, 202, JSON.stringify(fired.body));
      const key = fired.body.key;
      const state = async () => (await at.store.triggers.firing(id, key)).state;
      const pending = await state();
      assert.equal(pending.kind, "awaiting_host_delivery", JSON.stringify(pending));
      const send = (limit) => at.send(runId, { content, trigger_firing: { trigger_id: id, firing_id: key }, expect_mode: "steer", max_turn_cost_usd: limit });
      if (race) await slowTurn(at, runId);
      else {
        if (limited) await turn("First turn");
        if (park) await paused();
        else await until(async () => (await momentOverStore(at.store, runId)).heldIdle, 60_000, "between turns");
        await allowSteers(at);
      }
      if (limited) {
        const before = await turnFigures(at, runId);
        assert.equal(before.at(-1).data.usd, TURN);
        const rows = await at.rows(runId);
        refusedSteer(await send());
        assert.equal(pauseAtWrite, false);
        const recorded = (await at.store.triggers.firing(id, key)).at;
        assert.deepEqual(await state(), { ...pending, startBy: recorded + 45 * 60_000 });
        assert.deepEqual(await at.rows(runId), rows);
        assert.deepEqual(await turnFigures(at, runId), before);
      }
      const limit = limited ? 1 : undefined;
      const sent = await send(limit);
      assert.deepEqual([sent.status, sent.body.message_id], [202, key], JSON.stringify(sent.body));
      assert.deepEqual(await state(), { kind: "delivered", runId });
      const again = await send(limit);
      assert.deepEqual([again.status, again.body.message_id, again.headers.get("idempotent-replayed")], [202, key, "true"]);
      await until(async () => (await at.read(runId)).result?.final_answer?.includes(content), 30_000, "the firing answered");
      assert.deepEqual((await turnFigures(at, runId)).map((entry) => entry.data.usd), limited ? [TURN, limit] : []);
      const delivered = (await at.rows(runId)).filter((row) => row.origin?.trigger_id === id);
      assert.equal(delivered.length, 1);
      assert.deepEqual([delivered[0].message_id, delivered[0].max_turn_cost_usd], [key, limit]);
      assert.equal(hook.got.length, 1);
    });
  }
}

async function slowTurn(at, runId, limit = TURN) {
  assert.equal((await at.send(runId, { content: "Slowly, please.", max_turn_cost_usd: limit })).status, 202);
  await at.slow;
  assert.ok((await momentOverStore(at.store, runId)).working);
  await allowSteers(at);
}

for (const park of [false, true]) {
  test(`a steer written after the turn ${park ? "pauses idle is refused" : "ends under a terminal keeps its limit"}`, { timeout: 300_000, skip: noSetpriv }, async (t) => {
    const content = "Count the plates.";
    const { at, runId, answers, paused, stopTurn } = await terminalRun(t, park, { beforeSubmit: async (_, text) => {
      if (text !== content) return;
      stopTurn();
      if (park) await paused();
      else await until(async () => (await momentOverStore(at.store, runId)).heldIdle, 60_000, "between turns");
    } });
    await slowTurn(at, runId);
    const before = await turnFigures(at, runId);
    const rows = await at.rows(runId);
    const sent = await at.send(runId, { content, expect_mode: "steer" }, { "Idempotency-Key": "late" });
    if (park) {
      refusedSteer(sent);
      assert.deepEqual(await at.rows(runId), rows);
    } else {
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
      await until(() => answers(content), 60_000, "the steer answered");
      assert.ok(!("max_turn_cost_usd" in (await at.rows(runId)).at(-1)));
    }
    assert.deepEqual(await turnFigures(at, runId), before);
  });
}

test("a steer into a working turn keeps its limit and spend after a terminal stop", { timeout: 300_000, skip: noSetpriv }, async (t) => {
  const { at, runId, stopTurn } = await terminalRun(t, false, { priced: true });
  // The stopped request books 1,024 output tokens at $100 per million. The next answer
  // echoes the remaining turn budget, rounded to cents by the runner.
  const limit = 0.25;
  await slowTurn(at, runId, limit);
  const before = await turnFigures(at, runId);
  const content = "Count the plates.";
  const sent = await at.send(runId, { content, expect_mode: "steer" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.ok(!("max_turn_cost_usd" in (await at.rows(runId)).at(-1)));
  stopTurn();
  await until(async () => (await at.read(runId)).result?.final_answer?.includes(content), 60_000, "the steer answered");
  const run = await at.read(runId);
  assert.ok(run.result.final_answer.includes("$0.15 left of this turn's budget"), run.result.final_answer);
  assert.ok(run.cost.usd - before.at(-1).data.fromUsd >= 0.1024 - 1e-8);
  assert.deepEqual(await turnFigures(at, runId), before);
});

test("only the same turn figure repeats a pending raise and returns its follow-up id", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t);
  const id = await at.start();
  assert.equal((await at.send(id, { max_turn_cost_usd: NONE })).status, 202);
  waitsAtTurn(await at.settle(id), NONE);
  await at.closeRunner();
  const raise = (max_cost_usd, max_turn_cost_usd) => at.raise(id, { max_cost_usd, max_turn_cost_usd });
  assert.equal((await raise(6)).body.resumed, false);
  const added = await raise(6, TURN);
  const paused = await momentOverStore(at.store, id);
  const first = await raise(7, TURN);
  assert.deepEqual([first.status, first.body.resumed], [200, true]);
  assert.ok(first.body.message_id);
  const again = await raise(7, TURN);
  const rows = (await at.rows(id)).filter((row) => row.capUsd).length;
  // Also retry with the raised cap already visible and the pause still awaiting its runner.
  const retry = await raiseCap(at.store, { ...paused, maxCostUsd: 7 }, 7, undefined, undefined, undefined, undefined, undefined, TURN);
  const changed = await raise(7, 1);
  const omitted = await raise(7);
  assert.deepEqual([added.status, changed.status, omitted.status, again.status, again.body.resumed, again.body.message_id, rows],
    [422, 422, 422, 200, true, first.body.message_id, 2]);
  assert.deepEqual(retry, { resumed: true, messageId: first.body.message_id });
  assert.equal((await at.rows(id)).filter((row) => row.capUsd).length, 2);
});
