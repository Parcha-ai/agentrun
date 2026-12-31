// A run stopped while it waits at its cap, then sent a message, is at work again: no read shows the old pause's card,
// before a runner claims it or after, and nothing is sent past the cap. A run that waits at its cap still shows the card.
import assert from "node:assert/strict";
import { test } from "node:test";
import { activePauseOf } from "../dist/run-view.js";
import { foldCapRaiseState } from "../dist/runner/cap-raise-state.js";
import { sendCommand } from "../dist/runner/commands.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { atTestEnd, dropSchema, freshSchema, onPostgres, PG_URL } from "./store-target.mjs";
import { agent, follow, serve, startInProcessRunner, withEnv } from "./support.mjs";

const KEY = "not-a-secret-run-key";
const RAISED = /^The cap was raised to \$/;

/** The server's store in a schema of this test's own on Postgres; on SQLite, its data directory. */
async function serverStore() {
  if (!onPostgres) return;
  const schema = await freshSchema();
  process.env.AGENTRUN_STORE_URL = PG_URL;
  process.env.AGENTRUN_STORE_SCHEMA = schema;
  atTestEnd(() => dropSchema(schema));
}

const until = async (done, what) => {
  for (let tries = 0; tries < 3_000; tries++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`never ${what}`);
};

/** One run of a $5 cap whose every answered request costs $4.98, so the request after it has no room. No runner is up
 *  but the one `up` starts: `holdPause` makes it wait before it records a pause; `asItParks` runs as it lets go a claim parked at the cap;
 *  `raiseLate` holds a raise it takes until a pause is recorded, at most a second: "handed" (left out of the claim's first read),
 *  "read" or "written" (held before or after it reads the run's state); `parksAtRaise` parks the run as it has recorded one, its
 *  follow-up unsent, and ends the runner. */
async function setup(t, gatewayOptions = {}) {
  await serverStore();
  const gateway = await startFauxGateway({ text: "Answered.", usage: { input: 166_000, output: 2 }, ...gatewayOptions });
  t.after(() => gateway.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "30,100" },
    ["AGENT_MODEL_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);
  const server = await serve(t, { faux: undefined, runner: false });
  const { api, store } = server;

  let current;
  const up = async ({ holdPause = false, asItParks, raiseLate, parksAtRaise = false, timing } = {}) => {
    let release, pausing = false, paused = false, late = false, ran;
    const held = new Promise((resolve) => (release = resolve));
    const watchRunnerStore = (opened) => {
      if (asItParks) {
        const letGo = opened.release.bind(opened);
        opened.release = async (claim, options) => {
          if (options?.messagesWait) await (ran ??= asItParks());
          return letGo(claim, options);
        };
      }
      if (raiseLate === "handed") {
        const commands = opened.commands.bind(opened);
        opened.commands = async (...args) => {
          const rows = await commands(...args);
          if (late || !rows.some((row) => row.kind === "raise")) return rows;
          late = true;
          return rows.filter((row) => row.kind !== "raise");
        };
      }
      const pauseIn = async () => { for (let tries = 0; tries < 50 && !paused; tries++) await new Promise((resolve) => setTimeout(resolve, 20)); };
      const journal = opened.journal.bind(opened);
      opened.journal = (...claim) => new Proxy(journal(...claim), {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== "function") return value;
          if (prop !== "commit") return (...args) => {
            if (late || !["read", "written"].includes(raiseLate) || !/ (land)?raise /i.test(new Error().stack)) return value.apply(target, args);
            late = true;
            if (raiseLate === "read") return pauseIn().then(() => value.apply(target, args));
            return value.apply(target, args).then(async (read) => (await pauseIn(), read));
          };
          return async (...args) => {
            const text = JSON.stringify(args[0]);
            const pause = text.includes('"agentrun.budget"');
            if (pause && holdPause) (pausing = true, await held);
            const committed = await value.apply(target, args);
            paused ||= pause;
            if (parksAtRaise && text.includes('"agentrun.raise"')) {
              await opened.release(claim[0], { state: "parked", messagesWait: true });
              late = true;
              runner.kill();
              await held;
            }
            return committed;
          };
        },
      });
    };
    const close = await startInProcessRunner(server.data, { faux: undefined, watchRunnerStore, ...(timing ? { runnerTiming: timing } : {}) });
    let closed;
    const runner = { release, pausing: () => pausing, late: () => late, kill: close.kill, down: () => (closed ??= (release(), close())) };
    t.after(runner.down);
    current = runner;
    return runner;
  };

  assert.equal((await api("POST", "/agents", agent("spender", { harness: "pi", max_cost_usd: 5 }))).status, 201);
  const started = await api("POST", "/agents/spender/runs", { input: { content: "Remember heron." }, model_key: KEY });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;

  const posts = () => gateway.requests.filter((request) => request.method === "POST");
  /** What the person and the server said in the last request's conversation, in order. */
  const asked = () => (posts().at(-1).body.input ?? posts().at(-1).body.messages)
    .filter((item) => item.role === "user")
    .map((item) => (typeof item.content === "string" ? item.content : item.content.map((part) => part.text).join("")));
  const read = async () => (await api("GET", `/runs/${runId}`)).body;
  const state = async () => (await store.runs.get(runId)).state;
  const budgetRows = async () => (await api("GET", `/runs/${runId}/timeline?wait_ms=0`)).body.rows
    .flatMap((row) => (row.paused ? ["paused"] : row.kind === "waiting" ? ["waiting"] : []));
  const pauses = async () => (await budgetRows()).filter((row) => row === "paused").length;
  /** Status, state and pending kind as each read gives them, of a run that is not moving. */
  const reads = async () => {
    const run = await read();
    const listed = (await api("GET", "/runs")).body.runs.find((row) => row.run_id === runId);
    const page = (await api("GET", `/runs/${runId}/timeline?wait_ms=0`)).body;
    return { run: [run.status, run.state, run.pending?.kind ?? null], list: [listed.status, listed.state, listed.pending?.kind ?? null], timeline: [page.status, page.state] };
  };
  const AT_WORK = { run: ["working", "working", null], list: ["working", "working", null], timeline: ["working", "working"] };
  const AT_CAP = { run: ["input_required", "waiting", "budget"], list: ["input_required", "waiting", "budget"], timeline: ["input_required", "waiting"] };
  const listedWorking = async () => (await api("GET", "/runs?status=working&view=light")).body.working.some((row) => row.run_id === runId);

  const send = (content) => api("POST", `/runs/${runId}/messages`, { content, model_key: KEY });
  const raise = async (usd) => {
    const answer = await api("PATCH", `/runs/${runId}`, { max_cost_usd: usd });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const parked = () => until(async () => (await state()) === "parked" && (await read()).pending?.kind === "budget", "paused at the cap");
  const completed = async () => {
    await follow(api, runId, ["completed", "failed"]);
    const run = await read();
    assert.deepEqual([run.status, run.pending], ["completed", null], JSON.stringify(run));
  };
  const stop = async () => {
    assert.ok((await api("POST", `/runs/${runId}/stop`, {})).status < 300);
    await until(async () => (await state()) === "stopped", "stopped");
  };
  /** A message accepted just before a pause lands on the run after it: written past the route, which refuses one then. */
  let queued;
  const queue = async (text) => (queued = await sendCommand(store, runId, { kind: "steer", body: { text, message_id: "queued" } }));
  /** The run waiting at its cap on the message `first ask`, one request sent. */
  const paused = async (options) => {
    const runner = await up(options);
    await follow(api, runId, ["completed", "failed"]);
    assert.equal((await send("first ask")).status, 202);
    await parked();
    if (options?.asItParks) await until(() => queued !== undefined, "queued");
    assert.equal(posts().length, 1);
    return runner;
  };
  const running = () => current;
  return { api, store, runId, queue, queued: () => queued, up, running, paused, parked, completed, stop, send, raise, read, state, reads, budgetRows, pauses, listedWorking, posts, asked, AT_WORK, AT_CAP };
}

const count = (list, text) => list.filter((one) => one === text).length;

test("stopped at its cap and sent a message, a run reads at work until that turn pauses anew, also after its runner dies", { timeout: 200_000 }, async (t) => {
  const at = await setup(t);
  await at.paused();
  assert.deepEqual(await at.budgetRows(), ["paused", "waiting"]);
  await at.stop();
  await at.running().down();
  assert.equal((await at.send("after stop")).status, 202);

  assert.deepEqual(await at.reads(), at.AT_WORK);
  assert.equal(await at.listedWorking(), true, "a client that lists the working runs sees it");
  assert.deepEqual(await at.budgetRows(), ["paused"], "the pause stays as history and nothing waits");

  const lease = { leaseMs: 3_000, renewEveryMs: 500, stopMarginMs: 500 };
  const held = await at.up({ holdPause: true, timing: lease });
  await until(() => held.pausing(), "a new pause recorded");
  assert.deepEqual(await at.reads(), at.AT_WORK);
  assert.equal(await at.listedWorking(), true);
  assert.deepEqual(await at.budgetRows(), ["paused"]);

  held.kill();
  await at.up({ timing: lease });
  await at.parked();
  assert.deepEqual(await at.reads(), at.AT_CAP);
  assert.deepEqual(await at.budgetRows(), ["paused", "paused", "waiting"]);
  assert.equal(at.posts().length, 1, "nothing sent past the cap");

  // Again, twice: nothing is spent and one card stands each time.
  const spent = (await at.read()).cost.usd;
  for (const content of ["second round", "third round"]) {
    const pauses = await at.pauses();
    await at.stop();
    assert.equal((await at.send(content)).status, 202);
    await until(async () => (await at.pauses()) > pauses && (await at.read()).pending?.kind === "budget", "paused anew");
    assert.deepEqual([at.posts().length, (await at.read()).cost.usd, (await at.budgetRows()).filter((row) => row === "waiting")], [1, spent, ["waiting"]]);
  }

  assert.equal((await at.raise(30)).resumed, true);
  await at.completed();
  assert.equal(at.posts().length, 2, "one turn once raised");
  for (const content of ["first ask", "after stop", "second round", "third round"]) assert.equal(count(at.asked(), content), 1, content);
});

test("a raise before the reopened run is claimed is taken: one turn, the message once, and a retry starts nothing", { timeout: 200_000 }, async (t) => {
  const at = await setup(t);
  await at.paused();
  await at.stop();
  await at.running().down();
  assert.equal((await at.send("after stop")).status, 202);
  // No pause stands, so the answer names no follow-up of the server's: the person's message is the turn.
  for (const answer of [await at.raise(30), await at.raise(30)]) assert.deepEqual([answer.resumed, answer.message_id], [false, undefined]);
  assert.deepEqual(await at.reads(), at.AT_WORK);

  await at.up();
  await at.completed();
  assert.equal(at.posts().length, 2);
  assert.equal(count(at.asked(), "after stop"), 1);
  assert.equal(at.asked().filter((text) => RAISED.test(text)).length, 0);
  const raises = (await at.store.commands(at.runId, 0)).filter((row) => row.kind === "raise");
  assert.ok(raises.length > 0 && raises.every((row) => row.takenAt !== null && !row.refused), JSON.stringify(raises));
});

for (const raiseLate of ["handed", "read", "written"]) {
  test(`one raise sent before the reopened run is claimed is taken before its request is judged, ${raiseLate} late`, { timeout: 200_000 }, async (t) => {
    const at = await setup(t);
    await at.paused();
    await at.stop();
    await at.running().down();
    assert.equal((await at.send("after stop")).status, 202);
    assert.equal((await at.raise(30)).resumed, false);

    const runner = await at.up({ raiseLate });
    await at.completed();
    assert.equal(runner.late(), true, "the raise was held");
    assert.equal(at.posts().length, 2);
    assert.deepEqual(at.asked(), ["Remember heron.", "first ask", "after stop"], "the person's words alone");
    assert.deepEqual(await at.budgetRows(), ["paused"], "no pause at the old cap");
    assert.deepEqual((await at.store.commands(at.runId, 0)).filter((row) => row.kind === "raise").map((row) => [row.takenAt !== null, row.refused]), [[true, null]]);
  });
}

for (const raiseLate of ["read", "written"]) {
  test(`a raise of a run at work is taken before its next request is judged, ${raiseLate} late`, { timeout: 200_000 }, async (t) => {
    // Its first answer spends the cap and calls a tool, so the turn asks again; the answer waits for the raise.
    let raised;
    const at = await setup(t, {
      call: (request) => (JSON.stringify(request.body).includes("no_such_tool") ? undefined : { name: "no_such_tool", input: {} }),
      wait: () => (raised ??= (async () => {
        assert.equal((await at.raise(30)).resumed, false);
        await until(() => runner.late(), "a raise under way");
      })()),
    });
    const runner = await at.up({ raiseLate });
    await at.completed();
    assert.equal(at.posts().length, 2);
    assert.deepEqual(at.asked(), ["Remember heron."]);
    assert.deepEqual(await at.budgetRows(), []);
  });
}

test("a raise whose follow-up was never sent, then a higher one: the paused message is answered, once", { timeout: 200_000 }, async (t) => {
  const at = await setup(t);
  const first = await at.paused({ parksAtRaise: true });
  assert.equal((await at.raise(30)).resumed, true);
  await until(() => first.late(), "the raise recorded");
  assert.equal(await at.state(), "parked");
  await at.raise(31);

  await at.up();
  await at.completed();
  assert.equal(at.posts().length, 2);
  assert.equal(count(at.asked(), "first ask"), 1);
  assert.equal(at.asked().filter((text) => RAISED.test(text)).length, 1);
});

test("a raise too small whose follow-up was never sent, with a message behind it: the run pauses with the message unread, and a raise that is enough answers it once", { timeout: 200_000 }, async (t) => {
  const at = await setup(t);
  const first = await at.paused({ parksAtRaise: true });
  assert.equal((await at.raise(5.01)).resumed, true);
  await until(() => first.late(), "the raise recorded");
  assert.equal((await at.send("behind the raise")).status, 202);
  const queued = async () => (await at.store.commands(at.runId, 0)).find((row) => row.kind === "steer" && row.body.text === "behind the raise");

  await at.up();
  await until(async () => (await at.pauses()) === 2 && (await at.store.runs.get(at.runId)).runner === null, "paused anew and let go");
  assert.equal(at.posts().length, 1, "nothing sent past the cap");
  assert.deepEqual([(await queued()).takenAt, (await queued()).refused], [null, null], "the message stands, unread");

  await at.raise(30);
  await at.completed();
  assert.equal(count(at.asked(), "behind the raise"), 1);
});

test("an earlier raise's words are not sent again when a later pause is stopped and the run sent a message", { timeout: 200_000 }, async (t) => {
  const at = await setup(t);
  await at.paused();
  await at.raise(10);
  await at.completed();
  assert.equal((await at.send("second ask")).status, 202);
  await at.parked();
  const pauses = await at.pauses();
  await at.stop();
  assert.equal((await at.send("third ask")).status, 202);
  await until(async () => (await at.pauses()) > pauses && (await at.read()).pending?.kind === "budget", "paused anew");
  assert.equal(at.posts().length, 2, "nothing sent past the cap");

  await at.raise(30);
  await at.completed();
  assert.equal(at.posts().length, 3);
  assert.equal(at.asked().filter((text) => RAISED.test(text)).length, 2, "one for each raise of a paused run");
  for (const content of ["second ask", "third ask"]) assert.equal(count(at.asked(), content), 1, content);
});

test("a message already waiting at a pause and one sent after the stop each reach the model once, in order", { timeout: 200_000 }, async (t) => {
  const at = await setup(t);
  await at.paused({ asItParks: () => at.queue("kept message") });
  await at.stop();
  assert.equal((await at.send("after stop")).status, 202);
  await at.parked();
  await at.raise(30);
  await at.completed();
  assert.equal(at.posts().length, 2);
  const said = at.asked().filter((text) => !RAISED.test(text));
  assert.deepEqual(said, ["Remember heron.", "first ask", "kept message", "after stop"]);
});

test("a run waiting at its cap keeps its card with a message queued, and when its runner is replaced", { timeout: 200_000 }, async (t) => {
  const at = await setup(t);
  await at.paused({ asItParks: () => at.queue("one more thing") });
  await at.running().down();
  /** The card but its time, which is the run's last row's. */
  const cardOf = async () => { const { at: _, ...card } = (await at.read()).pending; return card; };
  const card = await cardOf();
  await at.up();
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.deepEqual(await at.reads(), at.AT_CAP);
  assert.deepEqual(await cardOf(), card);
  assert.deepEqual(await at.budgetRows(), ["paused", "waiting"], "the same pause");
  assert.equal(await at.state(), "parked", "no runner took it up");
  assert.equal((await at.store.commands(at.runId, 0)).find((row) => row.id === at.queued().id).takenAt, null, "the message still waits");
  assert.equal((await at.send("another")).body.error?.code, "budget_reached");
});

test("a run cancelled at its cap shows no card and takes no message", { timeout: 200_000 }, async (t) => {
  const at = await setup(t);
  await at.paused();
  assert.ok((await at.api("POST", `/runs/${at.runId}/cancel`, {})).status < 300);
  await follow(at.api, at.runId, ["cancelled"]);
  const run = await at.read();
  assert.deepEqual([run.status, run.pending, (await at.budgetRows()).includes("waiting")], ["cancelled", null, false], JSON.stringify(run));
  assert.ok((await at.send("too late")).status >= 400);
  assert.equal(at.posts().length, 1);
});

test("the view and the runner end a pause at the run's end, however it ended, and at nothing a sub-agent writes", () => {
  const pause = { id: 2, conversationId: 1, kind: KINDS.budget, data: { pending: {} } };
  const both = (...after) => [activePauseOf([pause, ...after]), foldCapRaiseState([pause, ...after]).budget?.id];
  for (const state of ["stopped", "failed", "cancelled", "ended"]) {
    assert.deepEqual(both({ id: 3, conversationId: 1, kind: KINDS.end, data: { state } }), [undefined, undefined], state);
  }
  // A sub-agent's turn and tool call ending, on a conversation of its own.
  assert.deepEqual(both({ id: 3, conversationId: 4, kind: KINDS.turnEnd, data: { status: "completed" } }, { id: 5, conversationId: 4, kind: KINDS.callEnd, data: { status: "refused" } }), ["2", "2"]);
});
