// A message may say what the turn it opens may cost (max_turn_cost_usd), beside the run's cap: a step goes out only if it
// fits both, at the figure the run waits, and the figure counts from the message that carries it. The model is a loopback
// gateway whose every answer reports 100,000 input tokens, $0.10 a request at $1 a million.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { onPostgres, serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, responsesEndpoint, serve, withEnv } from "./support.mjs";
import { hostedOn, keep, TAKEN } from "./run-wake-host-support.mjs";
import { armed, fakeClock, LOOK_MS, until } from "./trigger-support.mjs";
import { windDownOf } from "../dist/end-evidence.js";
import { raiseCap, WAITS_ON_A_PERSON } from "../dist/runs-over-store.js";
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
async function gatewayFor(t, { harness = "pi" } = {}) {
  const state = { call: undefined, hang: false, wait: undefined };
  const gw = await startFauxGateway({
    text: "Answered.", usage: { input: 100_000, output: 2 }, hang: () => state.hang, wait: () => state.wait,
    call: () => { const call = state.call; state.call = undefined; return call; },
  });
  t.after(() => gw.close());
  const model = harness === "claude-agent" ? "claude-sonnet-5-5" : onPostgres && harness === "codex" ? "gpt-5.4-mini" : "gpt-6.1-terra";
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: model, AGENT_MODEL_PRICE: "1,2", AGENT_MODEL_API_KEY: "not-a-secret" }, NAMES);
  return { gw, state, posts: () => gw.requests.filter((request) => request.method === "POST").length };
}

async function behindGateway(t, { harness = "pi", definition = {}, cap = 5 } = {}) {
  await serverStoreOnTarget();
  withEnv(t, { AGENTRUN_SERVE_HARNESSES: "pi,claude-agent,codex,opencode" }, ["AGENTRUN_SERVE_HARNESSES"]);
  const gateway = await gatewayFor(t, { harness });
  const server = await serve(t, { faux: undefined });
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

test("a raise where both limits meet clears the turn's figure and resumes under the raised cap", { timeout: 300_000 }, async (t) => {
  const at = await behindGateway(t);
  const runId = await at.start({ max_cost_usd: TURN });
  const figure = TURN - (await at.read(runId)).cost.usd;
  assert.equal((await at.send(runId, { max_turn_cost_usd: figure })).status, 202);
  waitsAtTurn(await at.settle(runId), figure);
  assert.equal(at.posts(), 1);
  const raised = await at.raise(runId, { max_cost_usd: 5 });
  assert.deepEqual([raised.status, raised.body.resumed], [200, true]);
  const after = await at.settle(runId, () => at.posts() === 2);
  assert.deepEqual([after.status, after.cost.cap_usd], ["completed", 5]);
  assert.equal((await at.rows(runId)).at(-1).max_turn_cost_usd, null);
});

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

for (const [name, body, limit] of [["with a figure holds the turn to it", { max_cost_usd: 6, max_turn_cost_usd: NONE }, "turn"], ["without one holds it to the cap alone", { max_cost_usd: 6 }, undefined]]) {
  test(`at the turn's figure, a raise ${name}`, { timeout: 300_000 }, async (t) => {
    const at = await behindGateway(t);
    const runId = await at.start();
    assert.equal((await at.send(runId, { max_turn_cost_usd: NONE })).status, 202);
    waitsAtTurn(await at.settle(runId), NONE);
    assert.equal(at.posts(), 1);
    const raised = await at.raise(runId, body);
    assert.deepEqual([raised.status, raised.body.resumed], [200, true], JSON.stringify(raised.body));
    const after = await at.settle(runId, () => at.posts() === 2 || limit !== undefined);
    if (limit) {
      await until(async () => (await at.read(runId)).status === "input_required" && (await at.read(runId)).cost.cap_usd === 6, 60_000, "waits again");
      waitsAtTurn(await at.read(runId), NONE);
      assert.equal(at.posts(), 1);
    } else {
      assert.equal(after.status, "completed", JSON.stringify(after));
      assert.equal(after.cost.cap_usd, 6);
    }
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
function holdTurnPause() {
  const handed = Promise.withResolvers(), letGo = Promise.withResolvers();
  let parking = false, releasing = false;
  return {
    releasing: () => releasing,
    watchRunnerLoop(loop) {
      const command = loop.command.bind(loop);
      loop.command = (row) => {
        const outcome = command(row);
        if (parking && row.kind === "steer") handed.resolve();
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
          if (pause) parking = true;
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
  assert.equal(without.status, 409, JSON.stringify(without.body));
  waitsAtTurn(await at.read(at.runId), TURN);
  assert.equal(at.posts(), 2);
  const withOne = await at.bring(wake, { max_turn_cost_usd: TURN });
  assert.equal(withOne.status, 202, JSON.stringify(withOne.body));
  const done = await at.settle(at.runId, () => at.posts() === 3);
  assert.equal(done.status, "completed", JSON.stringify(done));
});

test("a wake that came due while the turn was at work is handed to the host once the run waits at the turn's figure", { timeout: 300_000 }, async (t) => {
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
  // The next look at what waits.
  await at.on(at.clock.now() + LOOK_MS, 1);
  const brought = await at.bring(at.hands()[0], { max_turn_cost_usd: TURN });
  assert.equal(brought.status, 202, JSON.stringify(brought.body));
  assert.equal((await at.settle(at.runId, () => at.posts() === 3)).status, "completed");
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
  const refused = await at.bring(wake, { max_turn_cost_usd: 1 });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(at.posts(), 1);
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
