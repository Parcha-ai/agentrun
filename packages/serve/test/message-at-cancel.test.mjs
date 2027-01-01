// A message the run took, whose requests were all refused or cut with nothing of an answer, and then a Cancel: the run
// takes no more, so the message is named (refused_messages) once, and no request goes out after it. One an answered
// request held is never named. The same rows for every program, through the API against a stand-in gateway on loopback
// that refuses the run's key as LiteLLM does.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { boundary } from "./fixtures/codex-send-table.mjs";
import { RunStorage } from "../dist/store/journal/storage.js";
import { runEntries } from "../dist/store-reads/journal.js";
import { entriesOf } from "./learn-support.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { agent, serve, startInProcessRunner, withEnv } from "./support.mjs";
import { until } from "./trigger-support.mjs";

const MODEL_ENV = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const [KEY_ONE, KEY_TWO] = ["one", "two"].map((n) => `not-a-secret-${`cancel-key-${n}`}-5c1e`);
const SPENT = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" };
const NAMED = "The run was cancelled before this message was answered: send it in a new run.";
// The runner polls for claims and for a run's new messages every 100 ms, not its own 1 s and 500 ms: no row is about
// those intervals.
const TIMING = { leaseMs: 6_000, stopMarginMs: 2_000, renewEveryMs: 1_000, cleanupMs: 1_000, releaseMarginMs: 500, pollMs: 100, commandPollMs: 100 };
// A row that loses its runner takes a shorter lease: no row is about its length. One that calls `lapse` does not wait it
// out; one that loses it at a session write (loseAtMessage) does.
const LOST_TIMING = { ...TIMING, leaseMs: 3_000, stopMarginMs: 1_000, renewEveryMs: 500 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PROGRAMS = ["pi", "claude-agent", "codex", "opencode"];
// What a row's server has installed (linkHarnesses): its own program alone. A server checks each install at its start (its
// sha256, then `--version`), and each row's is a new one. pi and OpenCode need none.
const INSTALLED = { "claude-agent": { codex: false }, codex: { cli: "/nowhere" } };
const all = (name, body, programs = PROGRAMS) => { for (const harness of programs) test(`${harness}: ${name}`, { timeout: 300_000 }, (t) => body(t, harness)); };

/** A run on KEY_ONE. Its first `rounds` requests each get a tool call once `letGo(n)` is called; every later one is refused
 *  for the key while that is KEY_ONE, and on KEY_TWO gets `second`: an answer, or "hold" (nothing, until the test ends).
 *  With `lost`, the runner is lost as it writes the first end; with `unlisted`, no end keeps its list, as an engine
 *  before it wrote them; with `output`, each answer reports that many tokens, at $50 a million. With `opened`, no key is
 *  refused: request 1 is answered, and the next turn's request gets nothing ("silent"), the first words of an answer
 *  ("words"), or a tool call whose own request then gets nothing ("call"). `first`: request 1 waits for `letGo(1)`, and
 *  is then "refused" for the key, as every later one is, or "answered", as every later one is at once; request `reads`
 *  is then given the read tool's call instead. */
async function running(t, harness, { lost = false, second = "answer", rounds = 1, unlisted = false, output, opened, first, harnessTable, stopBeforeInput, reads, text = "Answered.", cap = 5, drainMs, childRuns } = {}) {
  await serverStoreOnTarget();
  withEnv(t, { AGENTRUN_SERVE_HARNESSES: PROGRAMS.join() });
  const gates = Array.from({ length: rounds }, () => Promise.withResolvers());
  const asked = [];
  const keyOf = ({ headers }) => headers["x-api-key"] ?? headers.authorization?.replace(/^Bearer /, "");
  const gw = await startFauxGateway({
    text,
    ...(output ? { usage: { output } } : {}),
    wait: (request) => gates[asked.push(request) - 1]?.promise,
    hang: (request) => (opened ? asked.length === (opened === "call" ? 2 : 1) && opened !== "words" : second === "hold" && keyOf(request) === KEY_TWO),
    begin: () => opened === "words" && asked.length === 2,
    refuse: (request) => (!opened && first !== "answered" && asked.indexOf(request) >= (first ? 0 : rounds) && keyOf(request) === KEY_ONE ? SPENT : undefined),
    call: (request) => {
      if (first && asked.indexOf(request) + 1 !== reads) return undefined;
      if (first) { /* request `reads`, a read. */ } else if (opened ? opened !== "call" || asked.indexOf(request) !== 1 : asked.indexOf(request) >= rounds) return undefined;
      const name = (request.body.tools ?? []).flatMap((tool) => [tool, ...(tool.tools ?? [])]).map((tool) => tool.name).find((one) => /read$/i.test(one ?? ""));
      assert.ok(name, "the request offers the read tool");
      return { name, input: { path: "notes.md" } };
    },
  });
  t.after(() => gw.close());
  // Codex runs the bigger models in code mode, where the read tool is not one of the request's own tools.
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: harness === "claude-agent" ? "claude-sonnet-5-5" : harness === "codex" ? "gpt-5.4-mini" : "gpt-6.1-terra", AGENT_MODEL_PRICE: output ? "1,50" : "1,2", ...(opened ? { AGENT_MODEL_API_KEY: KEY_ONE } : {}) }, MODEL_ENV);
  const at = await serve(t, { faux: undefined, harnesses: INSTALLED[harness] ?? false, harnessTable, childRuns, runnerTiming: { ...(lost || first ? LOST_TIMING : TIMING), ...(drainMs === undefined ? {} : { drainMs }) } });
  // The row each run's commands were last read from past. The runner moves past a message only once the run's loop has
  // answered for it: a program that takes one into its working turn holds it by then, another has left it to the next.
  const past = new Map();
  const commands = Object.getPrototypeOf(at.store);
  const commandsOf = commands.commandsOf;
  t.mock.method(commands, "commandsOf", function (wanted) {
    for (const { runId, after } of wanted) past.set(runId, Math.max(past.get(runId) ?? 0, after));
    return commandsOf.call(this, wanted);
  });
  // The claim of the runner beside the server, once that one is lost, runs out on the store's clock at once: its claim
  // alone, never the next runner's. A row calls it when the run holds all that the next runner is to find.
  const lapse = async () => {
    const db = await raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(at.data, "store.sqlite"));
    try {
      await db.run("UPDATE runs SET claimed_until = 0 WHERE id = ? AND runner = ?", id, at.beside.runner);
    } finally {
      await db.close();
    }
  };
  let armed = lost;
  let died = false;
  if (lost) {
    const commit = RunStorage.prototype.commit;
    t.mock.method(RunStorage.prototype, "commit", async function (batches, ...rest) {
      if (!armed || !JSON.stringify(batches).includes('"agentrun.end"')) return commit.call(this, batches, ...rest);
      armed = false;
      await at.crashRunner();
      died = true;
      throw new Error("the runner died");
    });
  }
  if (unlisted) {
    const commit = RunStorage.prototype.commit;
    t.mock.method(RunStorage.prototype, "commit", function (batches, ...rest) {
      for (const write of batches.flat()) if (write.value?.kind === "agentrun.end") delete write.value.data.unanswered;
      return commit.call(this, batches, ...rest);
    });
  }
  // Keep the first claim behind the stop so the run never starts its input.
  const start = Promise.withResolvers();
  if (stopBeforeInput) {
    const claim = commands.claim;
    t.mock.method(commands, "claim", async function (...args) {
      await start.promise;
      return claim.apply(this, args);
    }, { times: 1 });
  }
  const made = await at.api("POST", "/agents", agent("worker", { harness, max_cost_usd: cap, tools: ["read"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await at.api("POST", "/agents/worker/runs", { input: { content: "Remember the word heron." }, ...(opened ? {} : { model_key: KEY_ONE, on_model_key_spent: "wait" }) });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.run_id;
  if (stopBeforeInput) {
    const stopped = await at.api("POST", `/runs/${id}/stop`, {});
    start.resolve();
    assert.equal(stopped.status, 200);
    await until(async () => {
      const run = await at.store.runs.get(id);
      return run.state === "stopped" && run.runner === null;
    }, 60_000, "the stop before the first input");
  }
  const read = async () => (await at.api("GET", `/runs/${id}`)).body;
  const posts = () => gw.requests.filter((request) => request.method === "POST");
  const say = async (content, key) => {
    const sent = await at.api("POST", `/runs/${id}/messages`, { content, ...(key ? { model_key: key } : {}) });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    return sent.body.message_id;
  };
  /** Until the run's loop has answered for `message`. */
  const taken = async (message) => {
    const row = (await at.store.commands(id, 0)).find((one) => one.kind === "steer" && one.body.message_id === message);
    assert.ok(row, `message ${message} has its command row`);
    await until(() => past.get(id) >= row.id, 60_000, `the run's loop to take message ${message}`);
  };
  /** Until the run holds `words` as a message the model has. An answer before that does not count for it, and a program
   *  may say so only once the request that holds it is out (claude-agent). pi writes its own before the request. */
  const recorded = (words) => harness === "pi" || until(async () => (await entriesOf(at, id, ["agentrun.message"])).some((one) => one.role === "steer" && one.text.includes(words)), 60_000, `the run's record that the model has "${words}"`);
  /** Until the program's session, as the next runner resumes it, is saved: Claude Code's holds `words` in its queue;
   *  Codex's rollout is its second save, made on an interval. Lost before that, the next runner starts a session anew. */
  const saved = (words) => !["claude-agent", "codex"].includes(harness) || until(async () => {
    const steps = await entriesOf(at, id, ["kernel.start", "kernel.end"]);
    const done = new Set(steps.filter((one) => one.kind === "kernel.end").map((one) => one.stepId));
    return steps.some((one) => one.kind === "kernel.start" && one.name === "journal" && done.has(one.stepId) && (harness === "codex" ? !one.stepId.startsWith("journal:0#") : String(JSON.stringify(one.input)).includes(words)));
  }, 60_000, `the program's saved session with "${words}"`);
  /** The requests whose hold on the run's cap is still open: held for, and not booked yet. */
  const held = async () => {
    const booked = new Set((await entriesOf(at, id, ["runner.turn"])).map((one) => one.turn));
    const requests = await entriesOf(at, id, ["runner.request"]);
    assert.ok(requests.every((one) => one.heldUsd > 0), `each request holds its bound: ${JSON.stringify(requests)}`);
    return requests.map((one) => one.turn).filter((turn) => !booked.has(turn));
  };
  /** What the run has booked: its cost per request, under the cap in all. */
  const bookings = async () => {
    const booked = (await entriesOf(at, id, ["runner.turn"])).map((one) => [one.turn, one.bookedUsd]);
    assert.ok(booked.every(([, usd]) => usd >= 0) && booked.reduce((sum, [, usd]) => sum + usd, 0) <= 5, `under the cap: ${JSON.stringify(booked)}`);
    return booked;
  };
  /** Each request sent is booked once, and nothing is held for one. `before`: a resting run's bookings, which its cancel
   *  leaves as they were. */
  const settled = async (count, before) => {
    const now = await bookings();
    if (before) assert.deepEqual(now, before, "the cancel booked nothing");
    const requests = await entriesOf(at, id, ["runner.request"]);
    const booked = await entriesOf(at, id, ["runner.turn"]);
    assert.equal(requests.length, count);
    assert.deepEqual(booked.map((one) => one.turn).toSorted((a, b) => a - b), requests.map((one) => one.turn).toSorted((a, b) => a - b), "each request is booked once");
    assert.deepEqual(await held(), [], "nothing is held after the cancel");
  };
  return {
    ...at, id, read, say, taken, recorded, saved, posts, held, settled, bookings,
    lapse,
    died: () => until(() => died, 60_000, "the loss"),
    letGo: (n = 1) => gates[n - 1].resolve(),
    request: (n) => until(() => posts().length >= n, 60_000, `request ${n}`),
    waiting: () => until(async () => { const run = await read(); return run.pending?.kind === "model_key_spent" && (await at.store.runs.get(id)).runner === null; }, 90_000, "the wait for a key"),
    cancel: () => at.api("POST", `/runs/${id}/cancel`, {}),
    /** The run cancelled: exactly `named` refused with NAMED, no request since `count`, every one booked once, none held. */
    cancelled: async (count, named, before) => {
      await until(async () => (await read()).status === "cancelled" && (await at.store.runs.get(id)).runner === null, 60_000, "the cancel");
      await sleep(1_500);
      assert.equal(posts().length, count, "a request went out after the cancel");
      assert.deepEqual(((await read()).refused_messages ?? []).map((one) => [one.message_id, one.reason]), named.map((one) => [one, NAMED]));
      await settled(count, before);
    },
  };
}

/** What the model answers a request with: the last word it was asked to say. */
const named = ({ body }) => `Answer to ${(JSON.stringify(body.messages ?? body.input).match(/the word \w+/g) ?? ["none"]).at(-1).replace("the word ", "")}.`;
const BY = { origin: { kind: "trigger", source: "run", owner: true, trigger_id: "trg_1" }, answers: false };
const [NEWS, WAKE] = [{ ...BY, mid_turn: true }, BY];

/** Claude Code at work on "crane", a run's second message, whose answer the test lets out (`second`), and what `behind`
 *  sends it meanwhile. */
async function answering(t, options) {
  const at = await running(t, "claude-agent", { first: "answered", output: 1_000, rounds: 5, text: named, drainMs: 500, ...options });
  const all = async () => runEntries(at.store, at.id, BACKGROUND_CONTEXT, {});
  const texts = async () => (await at.api("GET", `/runs/${at.id}/timeline`)).body.rows.filter((row) => /the word|Answer to/.test(row.text ?? "")).map((row) => row.text);
  const rested = (status) => until(async () => (await at.read()).status === status && (await at.store.runs.get(at.id)).runner === null, 60_000, `the run at rest, ${status}`);
  await at.request(1);
  at.letGo(1);
  await rested("completed");
  await at.say("Say the word crane.", KEY_ONE);
  await at.request(2);
  return {
    ...at,
    rested,
    /** What the run's page has, past the first answer. */
    page: async () => (await texts()).slice(2),
    /** A message that asks for `word`; `more`: its row's own fields, where no person sent it. One a turn takes is with the
     *  program when this returns; a wake waits for the turn's end. */
    async behind(word, more) {
      const handed = async () => (await all()).filter((one) => one.kind === "kernel.submission" && one.data.text.includes(`the word ${word}`)).length > 0;
      if (more) await at.store.command(at.id, { kind: "steer", body: { text: `Say the word ${word}.`, message_id: `message:${word}`, ...more } });
      else await at.say(`Say the word ${word}.`, KEY_ONE);
      if (more !== WAKE) await until(handed, 60_000, `"${word}" handed over`);
    },
    /** The answer to "crane" is out and saved, and the model has the `count` messages behind it, which the run's record says. */
    async second(count = 1) {
      at.letGo(2);
      await at.request(3);
      const saved = (entries) => entries.filter((one) => one.kind === "kernel.start" && one.data.name === "journal" && entries.some((end) => end.kind === "kernel.end" && end.data.stepId === one.data.stepId)).flatMap((one) => JSON.stringify(one.data.input).match(/"type":"turn"/g) ?? []).length;
      const told = (one) => (one.kind === "agentrun.message" && one.data.role === "steer") || (one.kind === "agentrun.input" && one.data.origin?.kind === "trigger");
      await until(async () => { const entries = await all(); return saved(entries) >= 2 && entries.filter(told).length >= count; }, 60_000, "the second answer's end saved, and what is behind it on the record");
    },
    /** The runner goes, and another one has the run until it rests, `status`. */
    async goes(how, status = "completed") {
      if (how === "is lost") {
        await at.crashRunner();
        await at.lapse();
      } else {
        await at.closeRunner();
        const next = await startInProcessRunner(at.data, { runnerTiming: LOST_TIMING });
        t.after(() => next().catch(() => {}));
      }
      for (const n of [1, 2, 3, 4, 5]) at.letGo(n);
      await rested(status);
    },
    /** The word each request asked for last. */
    asked: () => at.posts().map((post) => named(post).slice("Answer to ".length, -1)),
  };
}

const CRANE = ["Say the word crane.", "Answer to crane."];
for (const how of ["closes", "is lost"]) {
  for (const [what, more] of [["a message", undefined], ["a worker's news", NEWS], ["a wake", WAKE]]) test(`claude-agent: its runner ${how} with ${what} not answered: the next runner asks for that answer once, and for no other`, { timeout: 120_000 }, async (t) => {
    const at = await answering(t);
    await at.behind("stork", more);
    await at.second();
    await at.goes(how);
    assert.deepEqual(at.asked(), ["heron", "crane", "stork", "stork"], "the cut request alone is made again");
    assert.deepEqual(await at.page(), [...CRANE, "Say the word stork.", "Answer to stork."]);
    await at.settled(4);
  });

  test(`claude-agent: its runner ${how} with two messages not answered: the model has each once more, and answers them`, { timeout: 120_000 }, async (t) => {
    const at = await answering(t);
    await at.behind("stork");
    await at.behind("finch");
    await at.second(2);
    await at.goes(how);
    assert.deepEqual(at.asked(), ["heron", "crane", "finch", "finch"]);
    const last = JSON.stringify(at.posts().at(-1).body.messages);
    for (const word of ["stork", "finch"]) assert.equal(last.split(`Say the word ${word}.`).length - 1, 1, `the model has "${word}" once`);
    assert.deepEqual(await at.page(), [...CRANE, "Say the word stork.", "Say the word finch.", "Answer to finch."]);
    await at.settled(4);
  });

  test(`claude-agent: its runner ${how} with each message answered: the next runner asks for nothing`, { timeout: 120_000 }, async (t) => {
    const at = await answering(t);
    await at.behind("stork");
    const commit = RunStorage.prototype.commit;
    const gone = Promise.withResolvers();
    let ends = false;
    t.mock.method(RunStorage.prototype, "commit", async function (batches, ...rest) {
      if (ends || !JSON.stringify(batches).includes('"agentrun.end"')) return commit.call(this, batches, ...rest);
      ends = true;
      return gone.promise;
    });
    for (const n of [2, 3]) at.letGo(n);
    await until(() => ends, 60_000, "the run's end on its way");
    await at.goes(how);
    gone.reject(new Error("the runner is gone"));
    assert.deepEqual(at.asked(), ["heron", "crane", "stork"]);
    assert.deepEqual(await at.page(), [...CRANE, "Say the word stork.", "Answer to stork."]);
    await at.settled(3);
  });

  test(`claude-agent: its runner ${how} with a message not answered and nothing left under the cap: the run rests at its cap, and the message is answered once it is raised`, { timeout: 120_000 }, async (t) => {
    const at = await answering(t, { cap: 0.19 });
    await at.behind("stork");
    await at.second();
    await at.goes(how, "input_required");
    assert.equal((await at.read()).pending?.kind, "budget");
    assert.deepEqual(at.asked(), ["heron", "crane", "stork"], "nothing is asked over the cap");
    await at.settled(3);
    const raised = await at.api("PATCH", `/runs/${at.id}`, { max_cost_usd: 5 });
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
    await at.rested("completed");
    assert.deepEqual(at.asked(), ["heron", "crane", "stork", "stork"]);
    assert.deepEqual(await at.page(), [...CRANE, "Say the word stork.", "Answer to stork."]);
    await at.settled(4);
  });
}

/** A first answer that calls a tool, a message sent meanwhile, and the key refused at every request after it. */
async function waitingAfterACall(t, harness, options) {
  const at = await running(t, harness, options);
  await at.request(1);
  const crane = await at.say("Also say the word crane.");
  // The program holds it before its first answer comes.
  await at.taken(crane);
  at.letGo();
  if (options?.lost) {
    await at.died();
    await at.lapse();
  }
  await at.waiting();
  assert.deepEqual((await at.read()).refused_messages ?? [], [], "nothing is named while the run waits");
  return { ...at, crane };
}
const times = (request, word) => JSON.stringify(request.body).split(word).length - 1;

for (const lost of [false, true]) {
  all(`refused for the key after a tool call${lost ? ", its runner lost at the end" : ""}, then cancelled twice at once: named once`, async (t, harness) => {
    const at = await waitingAfterACall(t, harness, { lost });
    const count = at.posts().length;
    const before = await at.bookings();
    const answers = await Promise.all([at.cancel(), at.cancel()]);
    assert.ok(answers.some((one) => one.status === 202), JSON.stringify(answers));
    await at.cancelled(count, [at.crane], before);
    // pi's turn picked up from a lost runner does not wait for a key yet: it has no such cancel.
  }, lost ? PROGRAMS.filter((harness) => harness !== "pi") : PROGRAMS);
}

all("a new key, then cancelled before its request is answered: each message not answered is named", async (t, harness) => {
  const at = await waitingAfterACall(t, harness, { second: "hold" });
  const count = at.posts().length;
  const stork = await at.say("Go on, stork.", KEY_TWO);
  await at.request(count + 1);
  assert.equal((await at.held()).length, 1, "the request under way is held");
  assert.equal((await at.cancel()).status, 202);
  await at.cancelled(at.posts().length, [at.crane, stork]);
});

all("a new key and an answer, then cancelled: nothing is named", async (t, harness) => {
  const at = await waitingAfterACall(t, harness);
  await at.say("Go on, stork.", KEY_TWO);
  await until(async () => (await at.read()).status === "completed", 60_000, "the answer");
  await at.cancel();
  await sleep(1_000);
  assert.deepEqual((await at.read()).refused_messages ?? [], []);
  assert.equal(times(at.posts().at(-1), "word crane"), 1, "asked once");
});

all("a stop of the waiting run names nothing, and the next message goes on with it", async (t, harness) => {
  const at = await waitingAfterACall(t, harness);
  await at.api("POST", `/runs/${at.id}/stop`, {});
  await sleep(1_000);
  assert.deepEqual((await at.read()).refused_messages ?? [], []);
  await at.say("Go on, stork.", KEY_TWO);
  await until(async () => (await at.read()).status === "completed", 60_000, "the answer");
  assert.equal(times(at.posts().at(-1), "word crane"), 1, "asked once");
  assert.deepEqual((await at.read()).refused_messages ?? [], []);
});

all("two messages, the first in an answered request: only the second is named", async (t, harness) => {
  const at = await running(t, harness, { rounds: 2 });
  await at.request(1);
  const crane = await at.say("Also say the word crane.");
  await at.taken(crane);
  at.letGo(1);
  await at.request(2);
  assert.equal(times(at.posts()[1], "word crane"), 1, "the first is in the second request");
  const stork = await at.say("Also say the word stork.");
  await at.taken(stork);
  await at.recorded("word crane");
  at.letGo(2);
  await at.waiting();
  const count = at.posts().length;
  const before = await at.bookings();
  assert.equal((await at.cancel()).status, 202);
  await at.cancelled(count, [stork], before);
  // OpenCode takes no message into a working turn: its first waits as the second does.
}, PROGRAMS.filter((harness) => harness !== "opencode"));

all("a wait whose end keeps no list, as an older engine wrote it, then cancelled: nothing is guessed", async (t, harness) => {
  const at = await waitingAfterACall(t, harness, { unlisted: true });
  const count = at.posts().length;
  const before = await at.bookings();
  assert.equal((await at.cancel()).status, 202);
  await at.cancelled(count, [], before);
}, ["pi", "claude-agent"]);

all("resting at its cap with a message, then cancelled: named once, however far it came", async (t, harness) => {
  const at = await running(t, harness, { output: 99_960 });
  await at.request(1);
  const crane = await at.say("Also say the word crane.");
  await at.taken(crane);
  at.letGo();
  await until(async () => (await at.read()).pending?.kind === "budget" && (await at.store.runs.get(at.id)).runner === null, 60_000, "the rest at the cap");
  const count = at.posts().length;
  const before = await at.bookings();
  assert.equal((await at.cancel()).status, 202);
  await until(async () => (await at.store.commands(at.id, 0)).every((one) => one.takenAt !== null) && (await at.store.runs.get(at.id)).runner === null && (await at.read()).status === "cancelled", 60_000, "the cancel");
  await sleep(1_000);
  assert.equal(at.posts().length, count, "a request went out after the cancel");
  const named = (await at.read()).refused_messages ?? [];
  assert.deepEqual(named.map((one) => [one.message_id, one.reason]), [[crane, NAMED]]);
  await at.settled(count, before);
});

// The next runner finds the message and the stop or cancel together: a stop ends the old turn and the message is the next
// one, a cancel names it. Its runner is lost with request 1 still out, or as it writes the end that request 1 brought.
for (const verb of ["stop", "cancel"]) for (const first of ["answered", "refused"]) {
  const when = first === "refused" ? "as it writes its turn's end" : "while its request is out";
  all(`a runner lost ${when}, a message waiting, then a ${verb}: ${verb === "stop" ? "the message is asked, never named" : "the message is named once, never asked"}`, async (t, harness) => {
    const at = await running(t, harness, { first, lost: first === "refused" });
    await at.request(1);
    const crane = await at.say("Also say the word crane.");
    await at.taken(crane);
    if (first === "refused") {
      at.letGo();
      await at.died();
    } else {
      await at.saved("word crane");
      await at.crashRunner();
    }
    const count = at.posts().length;
    assert.equal((await at.api("POST", `/runs/${at.id}/${verb}`, {})).status, verb === "stop" ? 200 : 202);
    await at.lapse();
    if (verb === "cancel") return at.cancelled(count, [crane]);
    await at.request(count + 1);
    await until(async () => (await at.store.runs.get(at.id)).runner === null && ["completed", "input_required"].includes((await at.read()).status), 90_000, "the message's turn");
    await sleep(1_500);
    const after = at.posts().slice(count);
    assert.deepEqual((await at.read()).refused_messages ?? [], []);
    assert.deepEqual(after.map((request) => times(request, "word crane")), [1], "one request after the stop, with the message once");
    await at.settled(count + 1);
  });
}

for (const alone of [false, true]) {
  all(`a message ${alone ? "for that turn alone, " : ""}sent into a turn that is then cancelled: named once, in the cancel's words`, async (t, harness) => {
    const at = await running(t, harness);
    await at.request(1);
    let crane = "m-crane";
    if (alone) await at.store.command(at.id, { kind: "steer", body: { text: "Also say the word crane.", message_id: crane, reopens: false } });
    else crane = await at.say("Also say the word crane.");
    await at.taken(crane);
    assert.equal((await at.cancel()).status, 202);
    await at.cancelled(1, [crane]);
  });
}

for (const [opened, when] of [["silent", "before the first word of its answer: named once"], ["words", "after its answer's first words: not named"], ["call", "after a tool call of its answer: not named"]]) {
  all(`a message that opened a turn, cancelled ${when}`, async (t, harness) => {
    const at = await running(t, harness, { opened });
    at.letGo();
    await until(async () => (await at.read()).status === "completed" && (await at.store.runs.get(at.id)).runner === null, 60_000, "the first answer");
    assert.equal(at.posts().length, 1, `one request in the first turn: ${JSON.stringify(at.posts().map(({ path, headers, body }) => [path, headers.authorization, JSON.stringify(body?.input ?? body?.messages ?? body)?.slice(-200)]))}`);
    const crane = await at.say("Also say the word crane.");
    const count = opened === "call" ? 3 : 2;
    await at.request(count);
    // The words that came are read before the cancel: no record or view shows that before it. In the other two cases the
    // request's arrival is all there is to wait for: no word comes, or the tool call was run before that request left.
    if (opened === "words") await sleep(1_500);
    assert.equal((await at.cancel()).status, 202);
    await at.cancelled(count, opened === "silent" ? [crane] : []);
  });
}

// Codex saves a batch of rollout lines when the journal step ends. Stop immediately before the write or just
// after its commit. Count UserMessage receipts, so the two messages with the same words have distinct positions.
// The lost runner's last request can reach the gateway after the loss, so what comes after it is told apart by the claim
// each request names (request-metadata.ts): late is one of the lost claim, its turn and its attempt at it. An attempt
// begins at 1 again with each turn, so the attempt alone would not tell a new turn's request from a late one.
const claimOf = (post) => JSON.parse(post.headers["x-litellm-spend-logs-metadata"]);
function loseAtMessage(t, when, position) {
  const commit = RunStorage.prototype.commit;
  const batchesOf = new Map();
  let saved = 0;
  let at;
  let before;
  let claim;
  t.mock.method(RunStorage.prototype, "commit", async function (batches, ...rest) {
    if (before !== undefined) return commit.call(this, batches, ...rest);
    const entries = batches.flat().map((write) => write.value);
    for (const entry of entries) {
      if (entry?.kind !== "kernel.start" || entry.data.name !== "journal") continue;
      const messages = Object.entries(entry.data.input.streams)
        .filter(([stream]) => stream.startsWith("rollout:"))
        .flatMap(([, stream]) => stream.entries)
        .filter(({ data }) => data && JSON.parse(data).payload?.item?.type === "UserMessage");
      batchesOf.set(entry.data.stepId, messages.length);
    }
    const ends = entries.filter((entry) => entry?.kind === "kernel.end");
    const added = ends.reduce((sum, entry) => sum + (batchesOf.get(entry.data.stepId) ?? 0), 0);
    const submitted = entries.some((entry) => entry?.kind === "kernel.submission" && entry.data.kind === "prompt");
    const lose = at && (when === "submitted" ? submitted : saved + added >= position);
    if (!lose || when !== "before") {
      const result = await commit.call(this, batches, ...rest);
      saved += added;
      if (!lose) return result;
    }
    before = at.posts().length;
    claim = (await at.store.runAttempts.forRun(at.id)).at(-1);
    await at.crashRunner();
    throw new Error("the runner died");
  });
  return {
    arm: (server) => { at = server; },
    saved: (n) => until(() => saved >= n, 60_000, `Codex saved message ${n}`),
    /** Once the runner is lost: how many requests had come by then, and what came after, the lost claim's apart. */
    lost: async () => {
      await until(() => claim !== undefined, 60_000, "the runner lost at the session write");
      const late = (post) => claimOf(post).agentrun_turn === claim.turn && claimOf(post).agentrun_attempt === claim.attempt;
      const since = () => at.posts().slice(before);
      return { before, late: () => since().filter(late), others: () => since().filter((post) => !late(post)) };
    },
  };
}

for (const [from, what] of [
  ["person", "a person's message appears once"],
  ["team", "a lead's message to a worker appears once"],
  ["equal", "two equal messages each appear once"],
  ["wake", "a wake's message appears once"],
]) {
  const trigger = from === "team" || from === "wake";
  const count = from === "equal" ? 2 : 1;
  const cuts = ["before", "after"];
  if (from === "wake" || from === "person") cuts.push("submitted");
  for (const when of cuts) {
    const point = when === "submitted" ? "before the timeline write" : `${when} Codex saves the message`;
    test(`codex: ${what} when another runner takes over ${point}`, { timeout: 120_000 }, async (t) => {
      const loss = loseAtMessage(t, when, count + 1);
      const at = await running(t, "codex", { first: "answered", rounds: count + 1 });
      const completed = () => until(async () => (await at.read()).status === "completed" && (await at.store.runs.get(at.id)).runner === null, 60_000, "the answer");
      await at.request(1);
      await loss.saved(1);
      // Both a wake queued behind the turn and a follow-up that reopens the run start their own turn.
      const reopen = when === "submitted" && from === "person";
      if (reopen) {
        at.letGo();
        await completed();
      }
      loss.arm(at);
      const words = "Also say the word crane.";
      for (let n = 1; n <= count; n++) {
        // The command a schedule writes for a team message (mid_turn) or the run's own wake.
        const message = trigger ? "firing:1" : await at.say(words, reopen ? KEY_ONE : undefined);
        if (trigger) {
          const origin = { kind: "trigger", source: "schedule", owner: false, trigger_id: "trg_1" };
          await at.store.command(at.id, { kind: "steer", body: { text: words, message_id: message, origin, answers: false, ...(from === "team" ? { mid_turn: true } : {}) } });
        }
        if (!reopen) {
          await at.taken(message);
          at.letGo(n);
        }
        if (n < count) {
          await at.request(n + 1);
          await loss.saved(n + 1);
        }
      }
      const { before, late, others } = await loss.lost();
      at.letGo(count + 1);
      await at.request(before + 1);
      await completed();
      const rows = (await at.api("GET", `/runs/${at.id}/timeline`)).body.rows;
      assert.deepEqual(rows.filter((row) => row.text === words).map((row) => row.origin ?? row.kind), Array(count).fill(trigger ? "trigger" : "user_message"));
      assert.ok(late().length <= 1, `at most one request of the lost claim comes late: ${late().length}`);
      assert.deepEqual(others().map((post) => times(post, words)), [count]);
      assert.ok(at.posts().every((post) => times(post, words) <= count), "no request holds a message twice");
    });
  }
}

/** A run whose second message (a follow-up, or with `wake` the run's own wake) Codex answered, its runner lost before the
 *  message or its answer was on the run's record. `requests`: how many there were by then. */
async function answeredThenLost(t, { wake = false, requests = 2, before, ...options } = {}) {
  const harnessTable = new URL("./fixtures/codex-send-table.mjs", import.meta.url).pathname;
  const at = await running(t, "codex", { first: "answered", harnessTable, ...options });
  const completed = () => until(async () => (await at.read()).status === "completed" && (await at.store.runs.get(at.id)).runner === null, 60_000, "the answer");
  await at.request(1);
  if (!wake) {
    at.letGo();
    await completed();
  }
  const saved = Promise.withResolvers();
  const words = "Also say the word crane.";
  let message;
  t.mock.method(boundary, "sent", async (session) => {
    const end = await session.turnEnd();
    await before?.(at, message);
    await at.crashRunner();
    saved.resolve(end);
    throw new Error("the runner died");
  }, { times: 1 });
  if (wake) {
    const origin = { kind: "trigger", source: "schedule", owner: false, trigger_id: "trg_1" };
    await at.store.command(at.id, { kind: "steer", body: { text: words, message_id: "firing:1", origin, answers: false } });
    await at.taken("firing:1");
    at.letGo();
  } else message = await at.say(words, KEY_ONE);
  assert.equal((await saved.promise).status, "completed");
  assert.equal(at.posts().length, requests);
  assert.equal(times(at.posts()[1], words), 1);
  await at.lapse();
  /** The rows from the message on, by kind and words. */
  const rows = async () => {
    const all = (await at.api("GET", `/runs/${at.id}/timeline`)).body.rows;
    assert.equal(all.filter((row) => row.text === words).length, 1, "the message once");
    return all.slice(all.findIndex((row) => row.text === words));
  };
  const answers = async () => (await rows()).filter((row) => row.kind === "final_answer").map((row) => row.text);
  return { at, words, completed, rows, answers };
}

for (const wake of [false, true]) {
  test(`codex: a ${wake ? "wake" : "follow-up"} Codex answered before its runner was lost keeps that answer, and nothing is asked again`, { timeout: 120_000 }, async (t) => {
    const { at, words, completed, rows, answers } = await answeredThenLost(t, { wake, output: 1_000 });
    await completed();
    assert.deepEqual((await rows()).filter((row) => row.text === words).map((row) => row.origin ?? row.kind), [wake ? "trigger" : "user_message"]);
    assert.deepEqual(await answers(), ["Answered."]);
    assert.equal(at.posts().length, 2, "nothing asked again");
    // Two answers of 1,000 tokens at $50 a million, and next to nothing for what went in.
    assert.equal((await at.store.runs.get(at.id)).costUsd.toFixed(3), "0.100", "each answer paid for once");
  });
}

test("codex: a follow-up whose turn ran a tool keeps its answer when its runner is lost, and the tool ran once", { timeout: 120_000 }, async (t) => {
  const { at, completed, answers } = await answeredThenLost(t, { requests: 3, reads: 2 });
  await completed();
  assert.equal(at.posts().length, 3, "nothing asked again");
  assert.deepEqual(await answers(), ["Answered."]);
  const rows = (await at.api("GET", `/runs/${at.id}/timeline`)).body.rows;
  assert.equal(rows.filter((row) => row.kind === "tool_use").length, 1, "the tool ran once");
});

test("codex: a follow-up whose saved session has no receipt for it is asked again", { timeout: 120_000 }, async (t) => {
  const commit = RunStorage.prototype.commit;
  let without = 0;
  t.mock.method(RunStorage.prototype, "commit", function (batches, ...rest) {
    for (const { value } of batches.flat()) {
      if (value?.kind !== "kernel.start" || value.data.name !== "journal") continue;
      for (const [stream, { entries }] of Object.entries(value.data.input.streams)) {
        if (!stream.startsWith("rollout:")) continue;
        for (const entry of entries) {
          const line = typeof entry.data === "string" ? JSON.parse(entry.data) : undefined;
          if (line?.payload?.item?.type !== "UserMessage" || !JSON.stringify(line).includes("crane")) continue;
          delete line.payload.item.client_id;
          entry.data = JSON.stringify(line);
          without += 1;
        }
      }
    }
    return commit.call(this, batches, ...rest);
  });
  const { at, completed, answers } = await answeredThenLost(t);
  await completed();
  assert.ok(without > 0, "a receipt was left out");
  assert.equal(at.posts().length, 3, "asked again");
  assert.equal((await answers()).at(-1), "Answered.");
});

for (const when of ["before", "after"]) test(`codex: a second runner lost ${when} it saved the answer leaves one answer, and nothing is asked again`, { timeout: 120_000 }, async (t) => {
  const commit = RunStorage.prototype.commit;
  let armed;
  t.mock.method(RunStorage.prototype, "commit", async function (batches, ...rest) {
    const mine = armed && batches.flat().some(({ value }) => value?.kind === "agentrun.message" && value.data.text === "Answered.");
    if (!mine) return commit.call(this, batches, ...rest);
    const { crashRunner } = armed;
    armed = undefined;
    if (when === "after") await commit.call(this, batches, ...rest);
    await crashRunner();
    throw new Error("the second runner died");
  });
  const { at, completed, answers } = await answeredThenLost(t, { before: (at) => { armed = at; } });
  await until(() => armed === undefined, 60_000, "the second runner lost");
  await completed();
  assert.equal(at.posts().length, 2, "nothing asked again");
  assert.deepEqual(await answers(), ["Answered."]);
});

/** A list of strings that make `key`. */
const spelled = (n, key = KEY_ONE) => key.match(new RegExp(`.{1,${n}}`, "g"));
const COVERED = "Answered. [redacted] done.";
/** Answers on a run's own model key: what is said (gateway-answers.mjs textsOf), and what the run's record has of it. */
const SAYS_KEY = {
  "its run's model key, told one way": [[["Answered. ", ...spelled(4), " done."]], COVERED],
  "its run's model key, told a second way": [`Answered. ${KEY_ONE} done.`, COVERED],
  "its run's model key, told a third way": [[`Answered. ${KEY_ONE.slice(0, 12)}`, `${KEY_ONE.slice(12)} done.`], COVERED],
  "its run's model key, told a fourth way": [[`Answered. ${KEY_ONE.slice(0, 9)}`, KEY_ONE.slice(9, 20), `${KEY_ONE.slice(20)} done.`], COVERED],
  "no key": [["Answered. ", "All done."], "Answered. All done."],
  "no whole key": [[["Answered. ", KEY_ONE.slice(0, 7)]], `Answered. ${KEY_ONE.slice(0, 7)}`],
};
/** Nothing of `keys` is in the run's record, and its answers there, on its timeline and in its result are `wanted`. */
async function cutOfKeys(at, keys, wanted) {
  const words = (said) => said?.replace(/\[redacted\](\s*\[redacted\])+/g, "[redacted]");
  const entries = JSON.stringify(await runEntries(at.store, at.id, BACKGROUND_CONTEXT, {}));
  for (const key of keys) for (const part of spelled(12, key)) assert.ok(!entries.includes(part), "nothing of the key in the record");
  const { rows } = (await at.api("GET", `/runs/${at.id}/timeline`)).body;
  assert.deepEqual(rows.filter((row) => row.text?.startsWith("Answered.")).map((row) => words(row.text)), wanted);
  assert.equal(words((await at.read()).result?.final_answer), wanted.at(-1));
}
const restsCompleted = (at, requests = 1) => until(async () => at.posts().length >= requests && (await at.read()).status === "completed" && (await at.store.runs.get(at.id)).runner === null, 60_000, "the answer");

for (const harness of ["claude-agent", "codex", "pi"]) {
  // Pi writes each text of an answer on a line of its own.
  for (const [what, [text, wanted]] of Object.entries(SAYS_KEY)) if (harness !== "pi" || [text].flat().length === 1) test(`${harness}: an answer with ${what}, in the record, on the timeline and in the result`, { timeout: 120_000 }, async (t) => {
    const at = await running(t, harness, { first: "answered", text });
    await at.request(1);
    at.letGo();
    await restsCompleted(at);
    await cutOfKeys(at, wanted === COVERED ? [KEY_ONE] : [], [wanted]);
  });

  test(`${harness}: a run's model key and the one a message hands it are both cut from its record`, { timeout: 120_000 }, async (t) => {
    const at = await running(t, harness, { first: "answered", text: [["Answered. ", ...spelled(4), " and ", ...spelled(4, KEY_TWO), " done."]] });
    await at.request(1);
    await at.taken(await at.say("Also say the word crane.", KEY_TWO));
    at.letGo();
    await until(async () => (await at.read()).status === "completed" && (await at.store.runs.get(at.id)).runner === null, 60_000, "the answer");
    const count = (await at.api("GET", `/runs/${at.id}/timeline`)).body.rows.filter((row) => row.text?.startsWith("Answered.")).length;
    assert.ok(count > 0, "answered");
    await cutOfKeys(at, [KEY_ONE, KEY_TWO], Array(count).fill("Answered. [redacted] and [redacted] done."));
  });

  for (const childRuns of [undefined, {}]) test(`${harness}: the next runner goes on after an answer with its run's model key${childRuns ? ", each run in a process of its own" : ""}`, { timeout: 120_000 }, async (t) => {
    const at = await running(t, harness, { first: "answered", text: [["Answered. ", ...spelled(4), " done."]], childRuns });
    await at.request(1);
    at.letGo();
    await restsCompleted(at);
    await at.crashRunner();
    // This build has no release number: the next runner reads as an earlier one, and no message is taken, until its row goes.
    await until(async () => {
      for (const row of await at.store.runners.list()) await at.store.runners.remove(row.runner, row.incarnation);
      return (await at.api("POST", `/runs/${at.id}/messages`, { content: "Also say the word crane.", model_key: KEY_ONE })).status === 202;
    }, 60_000, "the message taken");
    await restsCompleted(at, 2);
    const asked = JSON.stringify(at.posts()[1].body);
    for (const words of ["Remember the word heron.", "Answered. [redacted] done.", "Also say the word crane."]) assert.ok(asked.includes(words), `the next request has "${words}"`);
    await cutOfKeys(at, [KEY_ONE], [COVERED, COVERED]);
  });
}

/** The programs whose saved session has a finished turn's answer, by what marks that turn's end in it. */
const TURN_OVER = { codex: "task_complete", "claude-agent": '"type":"turn"' };
/** Whether a write ends the save of the program's session that has its turn's end. */
const savesTurnOver = (harness) => {
  let step;
  return ({ value }) => {
    if (value?.kind === "kernel.start" && value.data.name === "journal" && JSON.stringify(value.data.input.streams).includes(TURN_OVER[harness])) step = value.data.stepId;
    return value?.kind === "kernel.end" && value.data.stepId === step;
  };
};

/** Where the runner is lost: with the turn's end saved, before or after the answer is on the run's record, and `twice`, the second one too. */
const LOST_AT = { log: "first", before: "second", after: "third", twice: "first and third" };

for (const harness of Object.keys(TURN_OVER)) for (const [turn, points, text, of = ""] of [
  ["first", ["log", "before", "after", "twice"]],
  ["next", ["log", "before", "after", "twice"]],
  ["joined", ["log", "before", "after"]],
  // Claude Code answers a message that came while it answered in a turn of its own, right behind that one.
  ...(harness === "claude-agent" ? [["second message's", ["log", "before", "after", "twice"]]] : []),
  ["wake", ["log"]],
  ["first", ["log", "before", "after"], [["Answered. ", ...spelled(4)]], ", a held value in its answer,"],
  ["first", ["after"], [["Answered. ", KEY_ONE.slice(0, 10)]], ", the beginning of a held value in its answer,"],
  ...(harness === "claude-agent" ? [["first", ["after"], ["Answered. ", "All done."], ", its answer in two texts,"]] : []),
]) for (const last of points) test(`${harness}: a finished ${turn} turn${of} that a second runner takes over at the ${LOST_AT[last]} point has its answer once`, { timeout: 120_000 }, async (t) => {
  const commit = RunStorage.prototype.commit;
  const at = await running(t, harness, { first: "answered", output: 1_000, text: text ?? named, ...(turn === "joined" ? { reads: 1, rounds: 2 } : turn === "second message's" ? { rounds: 2 } : {}) });
  const completed = () => until(async () => (await at.read()).status === "completed" && (await at.store.runs.get(at.id)).runner === null, 60_000, "the answer");
  const requests = turn === "first" ? 1 : 2;
  await at.request(1);
  if (turn === "next") {
    at.letGo();
    await completed();
  }
  if (turn === "wake") {
    const origin = { kind: "trigger", source: "schedule", owner: false, trigger_id: "trg_1" };
    await at.store.command(at.id, { kind: "steer", body: { text: "Also say the word crane.", message_id: "firing:1", origin, answers: false } });
    await at.taken("firing:1");
  }
  if (turn === "second message's") {
    await at.say("Also say the word crane.", KEY_ONE);
    await until(async () => (await entriesOf(at, at.id, ["kernel.submission"])).some((one) => one.kind === "steer"), 60_000, "the second message handed over");
    at.letGo(1);
    await at.request(2);
    // The first answer's end is saved: the next one is this turn's.
    await until(async () => {
      const entries = await runEntries(at.store, at.id, BACKGROUND_CONTEXT, {});
      return entries.some((one) => one.kind === "kernel.start" && one.data.name === "journal" && JSON.stringify(one.data.input).includes('"type":"turn"') && entries.some((end) => end.kind === "kernel.end" && end.data.stepId === one.data.stepId));
    }, 60_000, "the first answer's end saved");
  }
  if (turn === "joined") {
    await at.taken(await at.say("Also say the word crane."));
    at.letGo(1);
    await at.request(2);
  }
  const said = ({ value }) => value?.kind === "agentrun.message" && value.data.role === "model";
  const losses = { log: [savesTurnOver(harness)], before: [said], after: [said], twice: [savesTurnOver(harness), said] }[last];
  t.mock.method(RunStorage.prototype, "commit", async function (batches, ...rest) {
    // In the turn of the last request alone.
    if (!losses.length || at.posts().length < requests || !batches.flat().filter(losses[0]).length) return commit.call(this, batches, ...rest);
    losses.shift();
    if (last !== "before") await commit.call(this, batches, ...rest);
    await at.crashRunner();
    throw new Error("the runner died");
  });
  if (turn === "next") await at.say("Also say the word crane.", KEY_ONE);
  else at.letGo(turn === "wake" ? 1 : requests);
  for (let left = losses.length - 1; left >= 0; left--) {
    await until(() => losses.length <= left, 60_000, "the runner lost");
    await at.lapse();
  }
  await completed();
  const { rows } = (await at.api("GET", `/runs/${at.id}/timeline`)).body;
  const answers = rows.filter((row) => /^Answer(ed| to)/.test(row.text ?? ""));
  // Each answer names its message.
  const wanted = text ? [[text].flat(2).join("").replace(KEY_ONE, "[redacted]").replace(KEY_ONE.slice(0, 10), "[redacted]")] : { first: ["Answer to heron."], joined: ["Answer to crane."] }[turn] ?? ["Answer to heron.", "Answer to crane."];
  assert.deepEqual(answers.map((row) => [row.kind, row.text]), wanted.map((answer) => ["final_answer", answer]));
  if (turn === "wake") assert.equal(rows.filter((row) => row.text === "Also say the word crane.").length, 1, "the wake told once");
  assert.equal((await at.read()).result?.final_answer, wanted.at(-1), "the run's own read has it");
  assert.equal(at.posts().length, requests, "nothing asked again");
  assert.equal((await at.store.runs.get(at.id)).costUsd.toFixed(3), (requests * 0.05).toFixed(3), "each answer paid for once");
  await at.settled(requests);
});

for (const harness of Object.keys(TURN_OVER)) for (const turn of ["first", "next"]) test(`${harness}: a person's stop as a ${turn} turn finishes, its runner lost: the turn is stopped with no answer, paid for once, and the next message is asked once`, { timeout: 120_000 }, async (t) => {
  const commit = RunStorage.prototype.commit;
  const at = await running(t, harness, { first: "answered", output: 1_000 });
  const rests = (state) => until(async () => { const run = await at.store.runs.get(at.id); return run.state === state && run.runner === null; }, 60_000, `the run at rest as ${state}`);
  const requests = turn === "first" ? 1 : 2;
  await at.request(1);
  if (turn === "next") {
    at.letGo();
    await until(async () => (await at.read()).status === "completed" && (await at.store.runs.get(at.id)).runner === null, 60_000, "the answer");
  }
  let lost = false;
  const isLast = savesTurnOver(harness);
  t.mock.method(RunStorage.prototype, "commit", async function (batches, ...rest) {
    if (lost || at.posts().length < requests || !batches.flat().filter(isLast).length) return commit.call(this, batches, ...rest);
    lost = true;
    await commit.call(this, batches, ...rest);
    await at.crashRunner();
    throw new Error("the runner died");
  });
  if (turn === "next") await at.say("Also say the word crane.", KEY_ONE);
  else at.letGo(requests);
  await until(() => lost, 60_000, "the runner lost");
  assert.equal((await at.api("POST", `/runs/${at.id}/stop`, {})).status, 200);
  await at.lapse();
  await rests("stopped");
  const answers = async () => (await at.api("GET", `/runs/${at.id}/timeline`)).body.rows.filter((row) => row.text?.startsWith("Answered.")).length;
  assert.equal(await answers(), requests - 1, "the stopped turn has no answer");
  assert.equal(at.posts().length, requests, "nothing asked again");
  assert.equal((await at.store.runs.get(at.id)).costUsd.toFixed(3), (requests * 0.05).toFixed(3), "each request paid for once");
  at.letGo();
  // This build has no release number, so a runner the server did not start itself reads as an earlier one until its row goes.
  for (const row of await at.store.runners.list()) await at.store.runners.remove(row.runner, row.incarnation);
  await at.say("Say the word stork.", KEY_ONE);
  await until(async () => await answers() === requests && (await at.store.runs.get(at.id)).runner === null, 60_000, "the next message's answer");
  assert.equal(at.posts().length, requests + 1, "one request, the next message's");
  await at.settled(requests + 1);
});

test("codex: a message that waited behind an answered follow-up is the next turn when another runner takes over", { timeout: 120_000 }, async (t) => {
  const next = "Say the word stork.";
  const { at, words, completed, answers } = await answeredThenLost(t, { before: (at) => at.say(next) });
  await at.request(3);
  await completed();
  assert.equal(at.posts().length, 3, "one request more, the waiting message's");
  assert.deepEqual([times(at.posts()[2], words), times(at.posts()[2], next)], [1, 1]);
  assert.equal((await answers()).length, 2);
});

test("codex: a stop of an answered follow-up before another runner takes over is a stop, and nothing is asked", { timeout: 120_000 }, async (t) => {
  const { at, rows } = await answeredThenLost(t, { before: async (at, message) => {
    const { runner, epoch } = await at.store.runs.get(at.id);
    assert.equal(await at.store.stopWaiting({ runId: at.id, runner, epoch }, message), true);
  } });
  await until(async () => { const run = await at.store.runs.get(at.id); return run.state === "stopped" && run.runner === null; }, 60_000, "the run at rest as stopped");
  assert.equal(at.posts().length, 2, "nothing asked after the stop");
  await rows();
});

test("codex: the first input and the follow-up each appear once when another runner takes over after an early stop", { timeout: 120_000 }, async (t) => {
  const loss = loseAtMessage(t, "submitted");
  const at = await running(t, "codex", { first: "answered", stopBeforeInput: true });
  assert.equal(at.posts().length, 0);
  loss.arm(at);
  const words = "Also say the word crane.";
  await at.say(words, KEY_ONE);
  assert.equal((await loss.lost()).before, 0);
  await at.request(1);
  at.letGo();
  await until(async () => (await at.read()).status === "completed" && (await at.store.runs.get(at.id)).runner === null, 60_000, "the answer");
  const rows = (await at.api("GET", `/runs/${at.id}/timeline`)).body.rows;
  assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text), ["Remember the word heron.", words]);
});

for (const [when, late] of [["before the runner was lost", false], ["once the next runner had the run", true]]) test(`codex: a follow-up whose stop came to its row alone, ${when}, is asked nothing, and the message that waited behind it carries it`, { timeout: 120_000 }, async (t) => {
  const harnessTable = new URL("./fixtures/codex-send-table.mjs", import.meta.url).pathname;
  const loss = loseAtMessage(t);
  const at = await running(t, "codex", { first: "answered", rounds: 3, harnessTable });
  const completed = (what) => until(async () => (await at.read()).status === "completed" && (await at.store.runs.get(at.id)).runner === null, 60_000, what);
  at.letGo();
  await completed("the first answer");
  // The sender is held once Codex has the follow-up: its row is not taken, and Codex is never told of the stop.
  const sent = Promise.withResolvers();
  const lost = Promise.withResolvers();
  t.mock.method(boundary, "sent", () => {
    sent.resolve();
    return lost.promise;
  }, { times: 1 });
  const words = "Also say the word crane.";
  const next = "Say the word stork.";
  const message = await at.say(words, KEY_ONE);
  await sent.promise;
  await at.request(2);
  await loss.saved(2);
  await at.say(next);
  const { epoch } = await at.store.runs.get(at.id);
  let kept;
  const stop = async () => {
    const run = await at.store.runs.get(at.id);
    kept = await at.store.stopWaiting({ runId: at.id, runner: run.runner, epoch: run.epoch }, message);
  };
  if (late) {
    // The next runner has the run and is about to read the row for the first time.
    const stores = Object.getPrototypeOf(at.store);
    const commandsOf = stores.commandsOf;
    t.mock.method(stores, "commandsOf", async function (wanted) {
      if (kept === undefined && wanted.some(({ runId }) => runId === at.id) && (await at.store.runs.get(at.id)).epoch > epoch) await stop();
      return commandsOf.call(this, wanted);
    });
  } else await stop();
  await at.crashRunner();
  lost.reject(new Error("the runner died"));
  at.letGo(2);
  await at.lapse();
  await at.request(3);
  at.letGo(3);
  await completed("the answer to the message that waited");
  assert.equal(kept, true, "the stop is on the message's row");
  assert.equal(at.posts().length, 3, "one request after the stop, the waiting message's");
  assert.deepEqual([times(at.posts()[2], words), times(at.posts()[2], next)], [1, 1]);
  // The model is told of a stop, not of a lost process whose work it is to carry on with.
  assert.equal(times(at.posts()[2], "[Recovery]"), 0);
  const command = (await at.store.commands(at.id, 0)).find((one) => one.body.message_id === message);
  assert.ok(command?.takenAt != null, "the stopped message is accounted for");
  const rows = (await at.api("GET", `/runs/${at.id}/timeline`)).body.rows;
  assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text).slice(1), [words, next]);
});

test("codex: a follow-up whose stop came to its row alone, with nothing behind it, is asked nothing when another runner takes over, and a later message carries it", { timeout: 180_000 }, async (t) => {
  const harnessTable = new URL("./fixtures/codex-send-table.mjs", import.meta.url).pathname;
  const loss = loseAtMessage(t);
  const at = await running(t, "codex", { first: "answered", rounds: 3, harnessTable });
  const rested = (state, what) => until(async () => { const run = await at.store.runs.get(at.id); return run.state === state && run.runner === null; }, 60_000, what);
  at.letGo();
  await rested("ended", "the first answer");
  const sent = Promise.withResolvers();
  const lost = Promise.withResolvers();
  t.mock.method(boundary, "sent", () => {
    sent.resolve();
    return lost.promise;
  }, { times: 1 });
  const words = "Also say the word crane.";
  const message = await at.say(words, KEY_ONE);
  await sent.promise;
  await at.request(2);
  await loss.saved(2);
  const { runner, epoch } = await at.store.runs.get(at.id);
  assert.equal(await at.store.stopWaiting({ runId: at.id, runner, epoch }, message), true);
  await at.crashRunner();
  lost.reject(new Error("the runner died"));
  at.letGo(2);
  await at.lapse();
  await rested("stopped", "the run at rest as stopped");
  assert.equal(at.posts().length, 2, "nothing asked after the stop");
  const next = "Say the word stork.";
  // This build has no release number, so a runner the server did not start itself reads as an earlier one until its row goes.
  await until(async () => {
    for (const row of await at.store.runners.list()) await at.store.runners.remove(row.runner, row.incarnation);
    return (await at.api("POST", `/runs/${at.id}/messages`, { content: next, model_key: KEY_ONE })).status === 202;
  }, 60_000, "the later message to be taken");
  await at.request(3);
  at.letGo(3);
  await rested("ended", "the later message's answer");
  assert.equal(at.posts().length, 3);
  assert.deepEqual([times(at.posts()[2], words), times(at.posts()[2], next), times(at.posts()[2], "[Recovery]")], [1, 1, 0]);
  const rows = (await at.api("GET", `/runs/${at.id}/timeline`)).body.rows;
  assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text).slice(1), [words, next]);
});

async function stoppedFollowUp(t, next) {
  const harnessTable = new URL("./fixtures/codex-send-table.mjs", import.meta.url).pathname;
  const loss = loseAtMessage(t);
  const at = await running(t, "codex", { first: "answered", rounds: 2, harnessTable });
  at.letGo();
  await until(async () => (await at.read()).status === "completed" && (await at.store.runs.get(at.id)).runner === null, 60_000, "the first answer");

  // Hold the sender before it writes the follow-up. Stop the turn as a terminal does, then lose the runner
  // once the session has recorded the stop and before the conversation has it.
  const sent = Promise.withResolvers();
  const lost = Promise.withResolvers();
  t.mock.method(boundary, "sent", (session) => {
    sent.resolve(session);
    return lost.promise;
  }, { times: 1 });
  const words = "Also say the word crane.";
  const message = await at.say(words, KEY_ONE);
  const session = await sent.promise;
  await at.request(2);
  await loss.saved(2);
  assert.equal(times(at.posts()[1], words), 1);
  await session.interrupt();
  assert.equal((await session.turnEnd()).status, "interrupted");
  await session.stopCalls();
  // The first sender is still held, so the next message waits for the replacement runner.
  const waiting = next ? await at.say(next, KEY_ONE) : undefined;
  if (waiting) {
    const queued = (await at.store.commands(at.id, 0)).find((one) => one.body.message_id === waiting);
    assert.equal(queued?.takenAt, null);
    assert.equal(at.posts().length, 2, "the next request waits for takeover");
  }
  const { epoch } = await at.store.runs.get(at.id);
  await at.crashRunner();
  lost.reject(new Error("the runner died"));
  at.letGo(2);
  await at.lapse();

  const run = await until(async () => {
    const row = await at.store.runs.get(at.id);
    return row.epoch > epoch && row.runner === null && row;
  }, 60_000, "the next runner to finish");
  const commands = await at.store.commands(at.id, 0);
  const command = commands.find((one) => one.body.message_id === message);
  assert.ok(command?.takenAt != null, "the stopped message is accounted for");
  if (waiting) assert.ok(commands.find((one) => one.body.message_id === waiting)?.takenAt != null, "the next message was taken");
  return { at, words, run };
}

test("codex: a stopped follow-up stays stopped when another runner takes over", { timeout: 120_000 }, async (t) => {
  const { at, words, run } = await stoppedFollowUp(t);
  assert.equal(at.posts().length, 2, "nothing asked after the stop");
  assert.equal(run.state, "stopped");
  const rows = (await at.api("GET", `/runs/${at.id}/timeline`)).body.rows;
  assert.equal(rows.filter((row) => row.kind === "user_message" && row.text === words).length, 1);
});

test("codex: a message waiting behind a stopped follow-up gets its own answer when another runner takes over", { timeout: 120_000 }, async (t) => {
  const next = "Now say the word stork.";
  const { at, words, run } = await stoppedFollowUp(t, next);
  assert.equal(run.state, "ended");
  assert.equal((await at.read()).status, "completed");
  const requests = at.posts().slice(2);
  assert.deepEqual(requests.map((post) => times(post, next)), [1], "one request, for the next message alone");
  // The stopped message may stand in the history. If carried into the new input, it is marked stopped.
  const latest = JSON.stringify(requests[0].body.input.findLast((item) => item.role === "user"));
  assert.ok(latest?.includes(next));
  assert.ok(times(requests[0], words) <= 1);
  if (latest.includes(words)) assert.match(latest, /stopped before any work on it began/);

  const rows = (await at.api("GET", `/runs/${at.id}/timeline`)).body.rows;
  const messages = rows.filter((row) => row.kind === "user_message");
  assert.deepEqual(messages.map((row) => row.text), ["Remember the word heron.", words, next]);
  const afterStop = rows.slice(rows.indexOf(messages[1]) + 1);
  assert.deepEqual(afterStop.filter((row) => row.kind === "user_message" || row.kind === "final_answer").map((row) => [row.kind, row.text]), [
    ["user_message", next], ["final_answer", "Answered."],
  ]);

  const record = await entriesOf(at, at.id, ["agentrun.message", "agentrun.turn.start", "agentrun.turn.end"]);
  const turns = record.filter((entry) => entry.kind !== "agentrun.message" || entry.text === words || entry.text === next);
  assert.deepEqual(turns.map((entry) => entry.text ?? entry.status ?? entry.kind), [
    "agentrun.turn.start", "completed",
    words, "agentrun.turn.start", "interrupted",
    next, "agentrun.turn.start", "completed",
  ]);
});
