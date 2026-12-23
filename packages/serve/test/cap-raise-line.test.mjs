// A run paused at its cap and raised goes on with one line of the server's ("... continue the task."), except after a
// person's stop or an end of the run, until a later pause: there the person's message is the only instruction. The gateway
// is a loopback stand-in; the rows count the model requests made after the message and what the run was charged.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, serve, startInProcessRunner, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const LINE = /The cap was raised to \$[0-9.]+; continue the task\./g;
const KEY = `not-a-secret-${"raise-line-key"}`;
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";

/** A run of `harness` paused at its cap after one booked request (a call to a tool no one has), with the runner in the
 *  test's hands. `hold` keeps the next model request unanswered until it is released. */
async function paused(t, harness, during) {
  await serverStoreOnTarget();
  withEnv(t, { AGENTRUN_SERVE_HARNESSES: "pi,claude-agent,codex" }, ["AGENTRUN_SERVE_HARNESSES"]);
  let gate;
  /** The model requests, counted from 1, answered with a call to a tool no one has. */
  const calls = new Set([1]);
  const gw = await startFauxGateway({
    text: "Answered.",
    usage: { input: 19_900, output: 10 },
    call: () => (calls.has(posts().length) ? { name: "nothing_here", input: {} } : undefined),
    wait: () => {
      const held = gate;
      if (!held) return;
      gate = undefined;
      held.reached();
      return held.released;
    },
  });
  const posts = () => gw.requests.filter((request) => request.method === "POST");
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: harness === "claude-agent" ? "claude-sonnet-5-5" : "gpt-6.1-terra", AGENT_MODEL_PRICE: "10,20" }, NAMES);
  const server = await serve(t, { faux: undefined, runner: false });
  let runner;
  const up = async () => void (runner = await startInProcessRunner(server.data, { faux: undefined }));
  const down = async () => { await runner?.(); runner = undefined; };
  const lost = [];
  const frozen = [];
  /** A runner that dies as its journal commits an entry of `kind` (without one: when the test kills it). Waits for that
   *  death when `kind` is given. */
  const upToDie = async (kind) => {
    let died = false;
    const dying = await startInProcessRunner(server.data, {
      faux: undefined,
      runnerTiming: { leaseMs: 3_000, renewEveryMs: 500, stopMarginMs: 500, pollMs: 50, commandPollMs: 50 },
      watchRunnerStore: (opened) => {
        if (!kind) return;
        const journalOf = opened.journal.bind(opened);
        opened.journal = (claim) => {
          const journal = journalOf(claim);
          const commit = journal.commit.bind(journal);
          journal.commit = async (batches, ...rest) => {
            const result = await commit(batches, ...rest);
            if (!JSON.stringify(batches).includes(`"kind":"${kind}"`)) return result;
            died = true;
            dying.kill();
            return new Promise((_, reject) => frozen.push(reject));
          };
          return journal;
        };
      },
    });
    lost.push(dying);
    if (kind) await until(async () => died, "the runner lost at that entry");
    return dying;
  };
  t.after(async () => {
    for (const fail of frozen.splice(0)) fail(new Error("the runner died (a test's fault)"));
    for (const one of lost) await one();
  });
  t.after(down);
  await up();
  const made = await server.api("POST", "/agents", agent("spender", { harness, max_cost_usd: 0.2 }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const message = (runId, content, more = {}) => server.api("POST", `/runs/${runId}/messages`, { content, model_key: KEY, ...more });
  let working;
  if (during) {
    working = {};
    working.released = new Promise((resolve) => (working.release = resolve));
    working.arrived = new Promise((resolve) => (working.reached = resolve));
    gate = working;
  }
  const started = await server.api("POST", "/agents/spender/runs", { input: { content: "Remember the word heron." }, model_key: KEY });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  if (working) {
    await working.arrived;
    const sent = await message(runId, during);
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    working.release();
  }
  const read = async () => (await server.api("GET", `/runs/${runId}`)).body;
  const state = async () => (await server.store.runs.get(runId)).state;
  const until = async (done, what) => {
    for (let i = 0; i < 4000; i++) {
      if (await done()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`never ${what}: ${JSON.stringify(await read())}`);
  };
  /** The run at rest after `n` model requests in all, or more. */
  const settle = async (n = 0) => {
    await until(async () => posts().length >= n && !["working", "queued"].includes((await read()).status), `at rest after ${n} requests`);
    return read();
  };
  await follow(server.api, runId, ["input_required", "completed", "failed"], { deadlineMs: 150_000 });
  const first = await read();
  assert.equal(first.status, "input_required", JSON.stringify(first));
  return {
    calls, harness, runId, posts, read, state, until, settle, up, down, upToDie,
    spent: first.cost.usd,
    asked: posts().length,
    hold() {
      const held = {};
      held.released = new Promise((resolve) => (held.release = resolve));
      held.arrived = new Promise((resolve) => (held.reached = resolve));
      gate = held;
      return held;
    },
    raise: (usd = 5) => server.api("PATCH", `/runs/${runId}`, { max_cost_usd: usd }),
    message: (content, more) => message(runId, content, more),
    async send(content, more = {}) {
      const sent = await message(runId, content, more);
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
    },
    async stop() {
      const stopped = await server.api("POST", `/runs/${runId}/stop`);
      assert.ok(stopped.status < 300, JSON.stringify(stopped.body));
      await until(async () => (await state()) === "stopped", "stopped");
    },
    /** How many times the server's line is in the history the last request carried. */
    lines: () => posts().at(-1)?.raw.match(LINE)?.length ?? 0,
    /** The last request carries `words` and the server's line. The line comes after them, except that Claude Code may
     *  show a message sent mid-turn inside the turn the line starts, so its order is not pinned. */
    lineFollows(words) {
      const raw = posts().at(-1).raw;
      const [said, line] = [raw.indexOf(words), raw.search(LINE)];
      assert.ok(said >= 0 && line >= 0 && (harness === "claude-agent" || said < line), raw);
    },
  };
}

/** What a message's own turn must cost: one request per message, the line nowhere new, the run completed. */
async function onlyTheMessage(at, { requests, spent, lines = 0, words }) {
  const run = await at.settle(requests + 1);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.deepEqual([run.status, at.posts().length - requests, at.lines()], ["completed", 1, lines], JSON.stringify(run));
  assert.match(at.posts().at(-1).raw, words);
  // One request at the stand-in's usage (19,900 in, 10 out at $10 and $20 a million).
  assert.ok(Math.abs(run.cost.usd - spent - 0.1992) < 1e-4, `${spent} -> ${run.cost.usd}`);
}

const rows = {
  "raise, Stop mid-turn, message: the message's turn completes and a third message is taken": async (at) => {
    const held = at.hold();
    assert.equal((await at.raise()).status, 200);
    await held.arrived;
    await at.stop();
    held.release();
    // A raise the runner has taken holds: the Stop after it leaves the raised cap, and nothing more is asked.
    const before = { requests: at.posts().length, spent: (await at.read()).cost.usd };
    assert.deepEqual([(await at.read()).cost.cap_usd, before.requests], [5, at.asked + 1]);
    await at.send("Call it off.");
    await onlyTheMessage(at, { ...before, lines: 1, words: /Call it off\./ });
    const third = { requests: at.posts().length, spent: (await at.read()).cost.usd };
    await at.send("And again.");
    await onlyTheMessage(at, { ...third, lines: 1, words: /And again\./ });
  },
  "a: pause, Stop, a message the cap holds, raise: the message alone runs": async (at) => {
    await at.stop();
    // A raise of a stopped run is refused until a message opens it again.
    assert.equal((await at.raise()).status, 409);
    await at.send("Call it off.");
    await at.until(async () => (await at.read()).pending?.kind === "budget" && (await at.state()) !== "queued", "waiting for a raise again");
    assert.equal(at.posts().length, at.asked, "the old cap holds the message's turn");
    const raised = await at.raise();
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Call it off\./ });
  },
  "b: the same as a, the runner lost after the raise's entry": async (at) => {
    await at.stop();
    await at.send("Call it off.");
    await at.until(async () => (await at.read()).pending?.kind === "budget" && (await at.state()) !== "queued", "waiting for a raise again");
    await at.down();
    assert.equal((await at.raise()).status, 200);
    await at.upToDie(KINDS.raise);
    await at.up();
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Call it off\./ });
  },
  "c: cannot happen, a message to a run paused at its cap is 409 budget_reached until the raise is taken": async (at) => {
    await at.down();
    const refusal = async () => {
      const sent = await at.message("Call it off.");
      return [sent.status, sent.body.error?.code];
    };
    assert.deepEqual(await refusal(), [409, "budget_reached"]);
    assert.equal((await at.raise()).status, 200);
    assert.deepEqual(await refusal(), [409, "budget_reached"]);
  },
  "e: a message the run took while it worked, then the pause, then a raise: the line follows it": async (at) => {
    assert.equal((await at.raise()).status, 200);
    const run = await at.settle(at.asked + 1);
    assert.deepEqual([run.status, at.posts().length - at.asked, at.lines()], ["completed", 1, 1], JSON.stringify(run));
    at.lineFollows("Call it off.");
  },
  "e2: the same as e, the runner closed at the pause and another taking the raise: the message is still answered": async (at) => {
    await at.down();
    assert.equal((await at.raise()).status, 200);
    await at.up();
    const run = await at.settle(at.asked + 1);
    assert.deepEqual([run.status, at.posts().length - at.asked, at.lines()], ["completed", 1, 1], JSON.stringify(run));
    at.lineFollows("Call it off.");
  },
  "a message's own turn pauses again, then a raise: the line follows it": async (at) => {
    await at.stop();
    await at.send("Call it off.");
    await at.until(async () => (await at.read()).pending?.kind === "budget" && (await at.state()) !== "queued", "waiting for a raise again");
    at.calls.add(at.asked + 1);
    assert.equal((await at.raise(0.4)).status, 200);
    await at.until(async () => at.posts().length === at.asked + 1 && (await at.read()).pending?.kind === "budget", "paused in the message's turn");
    assert.equal(at.lines(), 0);
    assert.equal((await at.raise()).status, 200);
    const run = await at.settle(at.asked + 2);
    assert.deepEqual([run.status, at.posts().length - at.asked, at.lines()], ["completed", 2, 1], JSON.stringify(run));
    at.lineFollows("Call it off.");
  },
  "g: two raises and one message: one wake, no line": async (at) => {
    await at.stop();
    await at.send("Call it off.");
    await at.until(async () => (await at.read()).pending?.kind === "budget" && (await at.state()) !== "queued", "waiting for a raise again");
    await at.down();
    assert.equal((await at.raise(5)).status, 200);
    assert.equal((await at.raise(6)).status, 200);
    await at.up();
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Call it off\./ });
  },
  "d: pause, raise, no message: the run goes on by itself, the line once": async (at) => {
    assert.equal((await at.raise()).status, 200);
    const run = await at.settle(at.asked + 1);
    assert.deepEqual([run.status, at.posts().length - at.asked, at.lines()], ["completed", 1, 1], JSON.stringify(run));
  },
  "d2: a runner lost after the raise's entry, before the line: the next sends it once": async (at) => {
    await at.down();
    assert.equal((await at.raise()).status, 200);
    await at.upToDie(KINDS.raise);
    await at.up();
    const run = await at.settle(at.asked + 1);
    assert.deepEqual([run.status, at.posts().length - at.asked, at.lines()], ["completed", 1, 1], JSON.stringify(run));
  },
  "d3: a runner lost while the line's turn is at the model: the next finishes it": async (at) => {
    await at.down();
    assert.equal((await at.raise()).status, 200);
    const held = at.hold();
    const lost = await at.upToDie();
    await held.arrived;
    lost.kill();
    held.release();
    await at.up();
    const run = await at.settle(at.asked + 2);
    assert.equal(run.status, "completed", JSON.stringify(run));
    // A CLI's follow-up may be sent twice after a lost runner (never lost); pi's submission is placed once.
    assert.ok(at.lines() >= 1 && at.lines() <= (at.harness === "pi" ? 1 : 2), `${at.lines()} lines`);
  },
  "f: pause, Stop, raise, no message: nothing starts": async (at) => {
    await at.stop();
    const raised = await at.raise();
    assert.equal(raised.status, 409, JSON.stringify(raised.body));
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.deepEqual([await at.state(), at.posts().length], ["stopped", at.asked]);
  },
};

for (const harness of ["pi", "claude-agent", "codex"]) {
  for (const [name, row] of Object.entries(rows)) {
    test(`${harness} ${name}`, { timeout: 400_000, skip: harness !== "pi" && noSetpriv }, async (t) => row(await paused(t, harness, /^e2?:/.test(name) ? "Call it off." : undefined)));
  }
}
