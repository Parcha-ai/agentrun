// A run paused at its cap and raised goes on with one line of the server's ("... continue the task."), except after a
// person's stop or an end of the run, until a later pause: there the person's message is the only instruction. The gateway
// is a loopback stand-in; the rows count the model requests made after the message and what the run was charged.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { agent, call, client, cookieOf, follow, serve, startInProcessRunner, withEnv } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";

const { mintSecret } = await import("../dist/standard-webhooks.js");

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const LINE = /The cap was raised to \$[0-9.]+; (?:continue the task|go on from the last message)\./g;
const ON_FROM_THE_MESSAGE = /The cap was raised to \$5; go on from the last message\./;
const KEY = `not-a-secret-${"raise-line-key"}`;
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";

/** A run of `harness` paused at its cap after one booked request (a call to a tool no one has), with the runner in the
 *  test's hands. `hold` keeps the next model request unanswered until it is released. */
/** The run's journal records, oldest first, on SQLite or Postgres. */
async function journalRows(data, runId) {
  const db = await raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(data, "store.sqlite"), { readOnly: true });
  try {
    return (await db.all("SELECT record FROM pi_entries WHERE run_id = ? ORDER BY id", runId)).map((row) => JSON.parse(String(row.record)));
  } finally {
    await db.close();
  }
}

/** With `checked`, the server has the message check on (message-check.ts): `hook` is its host, which allows all. */
async function paused(t, harness, during, cap = 0.2, checked = false, late = false) {
  const hook = checked ? await hookServer(t, (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ verdict: "allow" }))) : undefined;
  const checking = hook ? { launchHook: { url: hook.url, secret: mintSecret() }, messageCheck: true, accounts: true, openSetup: true } : {};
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
  const server = await serve(t, { faux: undefined, runner: false, ...checking });
  let runner;
  const up = async (watchRunnerStore) => void (runner = await startInProcessRunner(server.data, { faux: undefined, watchRunnerStore, runnerTiming: { name: server.beside.runner, incarnation: server.beside.incarnation } }));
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
  /** With `late`, the runner reads the message only once the pause is in the journal: handed to a turn that is stopping. */
  let unread = late;
  await up(late ? (opened) => {
    const [commands, journalOf] = [opened.commands.bind(opened), opened.journal.bind(opened)];
    const [seen, commandsOf] = [(command) => !unread || command.kind !== "steer", opened.commandsOf.bind(opened)];
    opened.commands = async (...args) => (await commands(...args)).filter(seen);
    opened.commandsOf = async (runs) => new Map([...(await commandsOf(runs))].map(([run, rows]) => [run, rows.filter(seen)]));
    opened.journal = (claim) => { const journal = journalOf(claim), commit = journal.commit.bind(journal);
      journal.commit = async (batches, ...rest) => { const done = await commit(batches, ...rest); unread &&= !JSON.stringify(batches).includes(`"kind":"${KINDS.budget}"`); return done; };
      return journal;
    };
  } : undefined);
  const made = await server.api("POST", "/agents", agent("spender", { harness, max_cost_usd: cap }));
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
    // The run takes it while it works, not as its turn stops.
    let taken = late;
    for (let i = 0; !taken && i < 1_200; i++) (await new Promise((resolve) => setTimeout(resolve, 25)), (taken = (await journalRows(server.data, runId)).map((entry) => JSON.stringify(entry)).some((entry) => entry.includes("queue-operation") && entry.includes(during)) || (await server.store.commands(runId, 0)).some((command) => command.kind === "steer" && command.takenAt !== null)));
    assert.ok(taken, "the run took the message while it worked");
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
    server,
    hook,
    /** The data of the journal's budget entries, oldest first. */
    pauses: async () => (await journalRows(server.data, runId)).filter((entry) => entry.kind === KINDS.budget).map((entry) => entry.data),
    /** How many entries the run's journal holds. */
    entries: async () => (await journalRows(server.data, runId)).length,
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

/** The run completes with the two waiting messages, once each and in their order, and no line of the server's. */
async function bothInOrder(at) {
  const done = await at.settle(at.asked + 1);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.deepEqual([done.status, at.lines()], ["completed", 0], JSON.stringify(done));
  const raw = at.posts().at(-1).raw;
  const found = ["First of the two.", "Second of the two."].map((words) => [raw.split(words).length - 1, raw.indexOf(words)]);
  assert.ok(found[0][0] === 1 && found[1][0] === 1 && found[0][1] < found[1][1], `${JSON.stringify(found)} ${at.posts().length - at.asked}`);
}

/** A raise to $0.21 is too small: the run parks under it, the message untaken, and a good raise runs it once. */
async function waitsUnderTooSmall(at) {
  await at.until(async () => (await at.read()).pending?.cap_usd === 0.21 && (await at.state()) === "parked", "at the cap under the new figure");
  const [sent] = (await at.server.store.commands(at.runId, 0)).filter((command) => command.kind === "steer");
  assert.deepEqual([sent.takenAt, at.posts().length], [null, at.asked]);
  assert.equal((await at.raise()).status, 200);
  await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Call it off\./ });
}

/** A raise to `usd` sent while the claim's put-back pause is being written: after its look at the cap, before the park. */
async function raiseInThePark(at, usd) {
  await at.stop(), await at.down(), await at.send("Call it off.");
  let reached, release; const [writing, released] = [new Promise((resolve) => (reached = resolve)), new Promise((resolve) => (release = resolve))];
  await at.up((opened) => {
    const journalOf = opened.journal.bind(opened);
    opened.journal = (claim) => { const journal = journalOf(claim), commit = journal.commit.bind(journal);
      journal.commit = async (batches, ...rest) => (JSON.stringify(batches).includes(`"kind":"${KINDS.budget}"`) && (reached(), await released), commit(batches, ...rest));
      return journal;
    };
  });
  await writing, assert.equal((await at.raise(usd)).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 3_000)), release();
}

/** The timeline's rows of the person's words are `words`, once each: the server's line is never one of them. */
async function personRows(at, words) {
  const { body } = await at.server.api("GET", `/runs/${at.runId}/timeline`);
  const said = (body.data ?? body.rows).filter((row) => row.kind === "user_message").map((row) => row.summary);
  assert.deepEqual(said.map((summary) => words.find((each) => summary.includes(each)) ?? summary), words);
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
    assert.deepEqual((await at.pauses()).map((each) => each.again), [undefined], "the standing pause alone: nothing is put back");
    assert.equal((await at.raise()).status, 200);
    assert.deepEqual(await refusal(), [409, "budget_reached"]);
  },
  "d4: a turn at work with no message after it: the line says to continue the task": async (at) => {
    assert.equal((await at.raise()).status, 200);
    await at.settle(at.asked + 1);
    assert.match(at.posts().at(-1).raw, /The cap was raised to \$5; continue the task\./);
  },
  "row 3: paused before the first request, raise: the task goes once, the line after it points at it": async (at) => {
    assert.equal(at.asked, 0);
    assert.equal((await at.raise()).status, 200);
    const run = await at.settle(1);
    assert.deepEqual([run.status, at.lines()], ["completed", 1], JSON.stringify(run));
    at.lineFollows("Remember the word heron.");
    assert.match(at.posts()[0].raw, ON_FROM_THE_MESSAGE);
    await personRows(at, ["Remember the word heron."]);
  },
  "e: a message the run took while it worked, then the pause, then a raise: the line follows it": async (at) => {
    assert.equal((await at.raise()).status, 200);
    const run = await at.settle(at.asked + 1);
    assert.deepEqual([run.status, at.posts().length - at.asked, at.lines()], ["completed", 1, 1], JSON.stringify(run));
    at.lineFollows("Call it off.");
    assert.match(at.posts().at(-1).raw, ON_FROM_THE_MESSAGE);
    await personRows(at, ["Remember the word heron.", "Call it off."]);
  },
  "e2: the same as e, the runner closed at the pause and another taking the raise: the message is still answered": async (at) => {
    await at.down();
    const lines = at.harness !== "claude-agent" || (await journalRows(at.server.data, at.runId)).some((entry) => /(?=.*queued_command)(?=.*Call it off\.)/.test(JSON.stringify(entry))) ? 1 : 0; // a CLI closed with it still queued: it opens the turn, no line
    assert.equal((await at.raise()).status, 200);
    await at.up();
    const run = await at.settle(at.asked + 1);
    assert.deepEqual([run.status, at.posts().length - at.asked, at.posts().at(-1).raw.split("Call it off.").length - 1, at.lines()], ["completed", 1, 1, lines], JSON.stringify(run));
    if (lines) at.lineFollows("Call it off.");
    await personRows(at, ["Remember the word heron.", "Call it off."]);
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
  "NO LOOP: a message to a run stopped at its cap takes one claim back to the cap, then nothing for a minute": async (at) => {
    await at.stop();
    const row = async () => at.server.store.runs.get(at.runId);
    const before = (await row()).epoch;
    await at.send("Call it off.");
    await at.until(async () => (await at.read()).pending?.kind === "budget" && (await at.state()) === "parked", "back at the cap");
    const parked = await at.entries();
    await new Promise((resolve) => setTimeout(resolve, 60_000));
    // One claim moves the run's epoch twice, as it is taken and as it is given back; the minute moves it no further.
    const now = await row();
    assert.deepEqual([now.state, now.epoch - before, at.posts().length], ["parked", 2, at.asked]);
    assert.equal(await at.entries(), parked, "nothing more on the journal");
    const { body } = await at.server.api("GET", `/runs/${at.runId}/timeline`);
    const shown = (body.data ?? body.rows).map((each) => each.summary);
    assert.deepEqual(shown.filter((summary) => /at the run's cap|to raise the cap/.test(summary)), ["Paused at the run's cap", "Waiting for you to raise the cap"], "no new pause row");
    const sent = (await at.server.store.commands(at.runId, 0)).filter((command) => command.kind === "steer");
    assert.deepEqual(sent.map((command) => [command.takenAt, command.refused]), [[null, null]]);
    assert.equal((await at.raise()).status, 200);
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Call it off\./ });
  },
  "HELD TWICE: two messages wait on one repeated pause, and the raise runs both, once each, in their order": async (at) => {
    await at.stop();
    await at.down();
    await at.send("First of the two.");
    await at.send("Second of the two.");
    await at.up();
    await at.until(async () => (await at.pauses()).length === 2 && (await at.state()) === "parked", "back at the cap");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const [first, again] = await at.pauses();
    assert.deepEqual([(await at.pauses()).length, again, at.posts().length], [2, { ...first, again: true }, at.asked]);
    const run = await at.read();
    assert.deepEqual([run.status, run.pending.kind, run.pending.cap_usd], ["input_required", "budget", 0.2]);
    // One card, the first pause's in its usual words; the server leaves the put-back one out of every reader's rows.
    const { body } = await at.server.api("GET", `/runs/${at.runId}/timeline`);
    assert.deepEqual((body.data ?? body.rows).map((each) => each.summary).filter((summary) => /at the run's cap|to raise the cap/.test(summary)), ["Paused at the run's cap", "Waiting for you to raise the cap"]);
    assert.equal((await at.raise()).status, 200);
    await bothInOrder(at);
  },
  "BEFORE THE CLAIM: two messages and a raise sent before any runner claims run both, once each, in order, no line": async (at) => {
    await at.stop(), await at.down();
    for (const words of ["First of the two.", "Second of the two."]) await at.send(words);
    assert.equal((await at.raise()).status, 200);
    await at.up();
    await bothInOrder(at);
  },
  "BEFORE THE CLAIM, TOO SMALL: the run parks under the new figure, the message untaken, and a good raise runs it once": async (at) => {
    await at.stop(), await at.down(), await at.send("Call it off.");
    assert.equal((await at.raise(0.21)).status, 200);
    await at.up();
    await waitsUnderTooSmall(at);
  },
  "LOST AT THE REPEAT: a runner lost at the repeated pause leaves one, and the raise runs the message alone": async (at) => {
    await at.stop();
    await at.down();
    await at.send("Call it off.");
    await at.upToDie(KINDS.budget);
    await at.up();
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    assert.deepEqual([(await at.pauses()).length, at.posts().length, await at.state()], [2, at.asked, "parked"]);
    assert.equal((await at.raise()).status, 200);
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Call it off\./ });
  },
  "LOST AT A SMALL RAISE: a runner lost at its entry, on a stopped run's message, leaves the message waiting": async (at) => {
    await at.stop(), await at.down(), await at.send("Call it off.");
    assert.equal((await at.raise(0.21)).status, 200);
    await at.upToDie(KINDS.raise);
    await at.up();
    await waitsUnderTooSmall(at);
  },
  "LOST AT A SMALL RAISE, PARKED: the same where the run already waited at its cap": async (at) => {
    await at.stop(), await at.send("Call it off.");
    await at.until(async () => (await at.pauses()).length === 2 && (await at.state()) === "parked", "back at the cap");
    await at.down();
    assert.equal((await at.raise(0.21)).status, 200);
    await at.upToDie(KINDS.raise);
    await at.up();
    await waitsUnderTooSmall(at);
  },
  "SMALL CAP: a message naming a cap still too small waits, and the next good raise runs it once": async (at) => {
    await at.stop();
    await at.send("Call it off.", { max_cost_usd: 0.21 });
    await at.until(async () => (await at.pauses()).length === 2 && (await at.state()) === "parked", "back at the cap");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const run = await at.read();
    assert.deepEqual([run.pending.kind, run.pending.cap_usd, (await at.pauses())[1].pending.cap_usd, at.posts().length], ["budget", 0.21, 0.21, at.asked]);
    assert.equal((await at.raise()).status, 409, "a message set the cap: a raise names what it read");
    const raised = await at.server.api("PATCH", `/runs/${at.runId}`, { max_cost_usd: 5, after_message_id: run.after_message_id });
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Call it off\./ });
  },
  "SMALL RAISE: a raise still too small leaves the message waiting, and the next good raise runs it once": async (at) => {
    await at.stop();
    await at.send("Call it off.");
    await at.until(async () => (await at.pauses()).length === 2 && (await at.state()) === "parked", "back at the cap");
    assert.equal((await at.raise(0.21)).status, 200);
    await at.until(async () => (await at.read()).pending?.cap_usd === 0.21 && (await at.state()) === "parked", "at the cap again");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.equal(at.posts().length, at.asked);
    assert.equal((await at.raise()).status, 200);
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Call it off\./ });
  },
  "IN THE PARK: a raise that arrives as the pause is put back is taken by the next claim, and the message runs once": async (at) => {
    await raiseInThePark(at, 5);
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Call it off\./ });
  },
  "IN THE PARK, TOO SMALL: that raise leaves the message waiting, and the next good raise runs it once": async (at) => {
    await raiseInThePark(at, 0.21);
    await waitsUnderTooSmall(at);
  },
  "GOOD CAP: a message naming a cap that is room enough runs at once, with no line": async (at) => {
    await at.stop();
    await at.send("Call it off.", { max_cost_usd: 5 });
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Call it off\./ });
    assert.equal((await at.pauses()).length, 1);
  },
  "b2: one message placed before the pause and one waiting: the waiting one opens the turn, both once, no line": async (at) => {
    await at.stop();
    await at.send("Waiting words.");
    await at.until(async () => (await at.pauses()).length === 2 && (await at.state()) === "parked", "back at the cap");
    assert.equal((await at.raise()).status, 200);
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Waiting words\./ });
    const raw = at.posts().at(-1).raw;
    assert.deepEqual([raw.split("Call it off.").length - 1, raw.split("Waiting words.").length - 1], [1, 1]);
    assert.ok(raw.indexOf("Call it off.") < raw.indexOf("Waiting words."), raw);
  },
  "c: a waiting message a Stop withdrew is as if it never came": async (at) => {
    // One Stop ends a run whose message was left untaken as its turn stopped: named, so nothing can open it again. pi's
    // runner is handed no such late message here, so its first Stop is of a paused run with none.
    const first = at.harness === "pi" ? [] : ["withdrawn_by_stop"];
    await at.until(async () => (await at.state()) === "parked", "parked");
    await at.stop();
    assert.deepEqual([(await at.read()).refused_messages.map((each) => each.code), (await at.read()).cost.usd, at.posts().length, (await at.raise()).status], [first, at.spent, at.asked, 409]);
    await at.send("Withdrawn words.");
    await at.until(async () => (await at.pauses()).length === 2 && (await at.state()) === "parked", "back at the cap");
    await at.stop();
    await at.until(async () => (await at.read()).refused_messages?.length === first.length + 1, "named as not run");
    assert.deepEqual((await at.read()).refused_messages.map((each) => each.code), [...first, "withdrawn_by_stop"]);
    assert.equal((await at.raise()).status, 409);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.equal(at.posts().length, at.asked);
    await at.send("Later words.");
    await at.until(async () => (await at.state()) === "parked", "back at the cap");
    assert.equal((await at.raise()).status, 200);
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Later words\./ });
    assert.ok(!at.posts().some((post) => post.raw.includes("Withdrawn words.") || post.raw.includes("Call it off.")));
  },
  "d5: a cancel while the message waits: named as not run once, never started": async (at) => {
    await at.stop();
    await at.send("Never run.");
    await at.until(async () => (await at.pauses()).length === 2 && (await at.state()) === "parked", "back at the cap");
    const cancelled = await at.server.api("POST", `/runs/${at.runId}/cancel`, {});
    assert.ok([200, 202].includes(cancelled.status), JSON.stringify(cancelled.body));
    await at.until(async () => (await at.read()).status === "cancelled", "cancelled");
    assert.equal((await at.raise()).status, 409);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const run = await at.read();
    assert.deepEqual([run.status, run.pending, run.refused_messages.length, at.posts().length], ["cancelled", null, 1, at.asked], JSON.stringify(run));
  },
  "CHECKED: a person's message that waits was put to the message check once, before any model saw it": async (at) => {
    await at.stop();
    const origin = `http://127.0.0.1:${at.server.port}`;
    const setup = await call(at.server.port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } });
    const key = await client(at.server.baseUrl, null)("POST", "/settings/api-keys", { name: "member" }, { origin, cookie: cookieOf(setup) });
    assert.equal(key.status, 201, JSON.stringify(key.body));
    const sent = await client(at.server.baseUrl, key.body.api_key)("POST", `/runs/${at.runId}/messages`, { content: "Call it off.", model_key: KEY });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const checks = () => at.hook.got.filter(({ sent: asked }) => asked.kind === "message_check").map(({ sent: asked }) => asked.text);
    assert.deepEqual([checks(), at.posts().length], [["Call it off."], at.asked]);
    await at.until(async () => (await at.pauses()).length === 2 && (await at.state()) === "parked", "back at the cap");
    assert.equal((await at.raise()).status, 200);
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Call it off\./ });
    assert.deepEqual(checks(), ["Call it off."]);
  },
  "LOOKUP: the untaken message is found by its key and what it named": async (at) => {
    await at.stop();
    const path = `/runs/${at.runId}/messages`;
    const body = { content: "Call it off.", model_key: KEY, after_message_id: (await at.read()).after_message_id ?? null };
    const sent = await at.server.api("POST", path, body, { "idempotency-key": "held" });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await at.until(async () => (await at.read()).pending?.kind === "budget" && (await at.state()) === "parked", "back at the cap");
    const [command] = (await at.server.store.commands(at.runId, 0)).filter((each) => each.kind === "steer");
    assert.equal(command.takenAt, null);
    const found = await at.server.api("POST", path, { ...body, model_key: undefined, resolve_only: true }, { "idempotency-key": "held" });
    assert.deepEqual([found.status, found.body], [202, sent.body]);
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
  "e3: a message handed over as the turn stops at its cap waits, and the raise's turn is it": async (at) => {
    await at.until(async () => (await at.state()) === "parked", "parked");
    assert.equal((await at.raise()).status, 200);
    await onlyTheMessage(at, { requests: at.asked, spent: at.spent, words: /Call it off\./ });
    assert.equal(at.posts().at(-1).raw.split("Call it off.").length - 1, 1);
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
    test(`${harness} ${name}`, { timeout: 400_000, skip: harness !== "pi" && noSetpriv }, async (t) => row(await paused(t, harness, /^(e[23]?|b2):/.test(name) || (harness !== "pi" && name.startsWith("c: a waiting")) ? "Call it off." : undefined, name.startsWith("row 3:") ? 0.001 : undefined, name.startsWith("CHECKED"), name.startsWith("e3:") || (harness !== "pi" && name.startsWith("c: a waiting")))));
  }
}
