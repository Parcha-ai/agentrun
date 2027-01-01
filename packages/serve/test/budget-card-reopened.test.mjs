// A run stopped while it waits at its cap, then sent a message, is at work again: no read shows the old pause's card,
// before a runner claims it or after, and nothing is sent past the cap. A run that waits at its cap still shows the card.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { activePauseOf } from "../dist/run-view.js";
import { foldCapRaiseState } from "../dist/runner/cap-raise-state.js";
import { sendCommand } from "../dist/runner/commands.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { callsOf, journalRecords, messagesOf } from "../dist/runner/journal-reader.js";
import { wakeCall } from "../dist/runner/wake-rows.js";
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

/** One run with $5 for model requests. Each answer costs about $4.98, so the next request has no room. No runner is up
 *  but the one `up` starts: `holdPause` makes it wait before it records a pause; `asItParks` runs as it lets go a claim parked at the cap;
 *  `raiseLate` holds a raise it takes until a pause is recorded, at most a second: "handed" (left out of the claim's first read),
 *  "read" or "written" (held before or after it reads the run's state); `parksAtRaise` parks the run as it has recorded one, its
 *  follow-up unsent, and ends the runner; `diesAt` ends it with its claim held, as its raise entry ("raise") or its
 *  follow-up's submission ("followUp") has landed; `failsPause` fails its first write of a pause, as the error of that name where it is one. */
async function setup(t, gatewayOptions = {}, harness = "pi", { limits, tools = [] } = {}) {
  await serverStore();
  // Keep Codex below its compaction threshold while spending nearly $5 on the first answer.
  const codex = harness === "codex";
  const gateway = await startFauxGateway({ text: "Answered.", usage: { input: codex ? 16_600 : 166_000, output: 2 }, ...gatewayOptions });
  t.after(() => gateway.close());
  const model = { pi: "gpt-6.1-terra", "claude-agent": "claude-sonnet-5-5", codex: "gpt-5.4-mini" }[harness];
  withEnv(t, { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: model, AGENT_MODEL_PRICE: codex ? "300,1000" : "30,100" },
    ["AGENT_MODEL_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);
  const server = await serve(t, { faux: undefined, runner: false });
  const { api, store } = server;

  let current;
  const up = async ({ holdPause = false, asItParks, raiseLate, parksAtRaise = false, diesAt, failsPause = false, timing } = {}) => {
    let release, pausing = false, paused = false, late = false, failed = false, ran;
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
            if (pause && failsPause && !failed) {
              failed = true;
              throw Object.assign(new Error("the store could not write the pause"), typeof failsPause === "string" ? { name: failsPause } : {});
            }
            if (pause && holdPause) (pausing = true, await held);
            const committed = await value.apply(target, args);
            paused ||= pause;
            const landed = { raise: () => text.includes('"agentrun.raise"'), followUp: () => text.includes('"type":"submission"') && text.includes("agentrun:raise:") };
            if (diesAt && !late && landed[diesAt]()) {
              late = true;
              runner.kill();
              await held;
            }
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
    const runner = { release, pausing: () => pausing, late: () => late, failed: () => failed, kill: close.kill, down: () => (closed ??= (release(), close())) };
    t.after(runner.down);
    current = runner;
    return runner;
  };

  assert.equal((await api("POST", "/agents", agent("spender", { harness, tools, max_cost_usd: 5 }))).status, 201);
  const started = await api("POST", "/agents/spender/runs", { input: { content: "Remember heron." }, model_key: KEY, limits });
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
  const queue = async (text, id = "queued") => (queued = await sendCommand(store, runId, { kind: "steer", body: { text, message_id: id } }));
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

for (const harness of ["pi", "claude-agent", "codex"]) {
  test(`${harness}: a run with limits in parts, paused in the middle of its work, goes on in the same run once its limits are raised`, { timeout: 200_000 }, async (t) => {
    // The write has room under the whole cap. The next model request cannot draw on Daytona's allowance.
    const limits = { time_usd: 0, other_usd: 5, allowances: [{ provider: "daytona", usd: 25 }] };
    const name = harness === "claude-agent" ? "mcp__hands__write" : "write";
    const at = await setup(t, {
      call: () => at.posts().length === 1 ? { name, input: { path: "bird.txt", content: "heron" } } : undefined,
    }, harness, { limits, tools: ["write"] });
    const checkWork = async (run) => {
      const records = await journalRecords(at.store.readJournal(at.runId), BACKGROUND_CONTEXT);
      assert.deepEqual(callsOf(records).map(({ tool, status }) => [tool, status]), [["write", "done"]]);

      const requests = records.entries.filter(({ kind }) => kind === "runner.request");
      const turns = records.entries.filter(({ kind }) => kind === "runner.turn");
      const key = ({ conversationId, data }) => `${conversationId}:${data.turn}`;
      assert.equal(requests.length, at.posts().length);
      assert.equal(new Set(requests.map(key)).size, requests.length, "distinct requests");
      assert.deepEqual(turns.map(key), requests.map(key), "each request booked once");
      assert.ok(turns.every(({ data }) => data.usd > 0));
      const booked = turns.reduce((sum, { data }) => sum + data.usd, 0);
      assert.ok(Math.abs(run.cost.usd - booked) < 1e-9, `cost ${run.cost.usd}, booked ${booked}`);
      assert.ok(booked <= run.cost.limits.other_usd && booked <= run.cost.cap_usd);
      return records;
    };
    await at.up();
    await at.parked();
    const paused = await at.read();
    assert.deepEqual([paused.status, paused.pending?.kind], ["input_required", "budget"]);
    assert.equal(at.posts().length, 1);
    assert.deepEqual(paused.cost.limits, limits);
    assert.equal(paused.cost.cap_usd, 30);
    await checkWork(paused);

    const raised = { ...limits, other_usd: 15 };
    const cap = raised.other_usd + raised.allowances[0].usd;
    const answer = await at.api("PATCH", `/runs/${at.runId}`, { limits: raised, ceiling_usd: cap });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual([answer.body.run_id, answer.body.resumed, answer.body.max_cost_usd], [at.runId, true, cap]);
    assert.deepEqual(answer.body.limits, raised);

    await at.completed();
    const run = await at.read();
    assert.equal(run.run_id, at.runId);
    assert.equal(run.cost.cap_usd, cap);
    assert.deepEqual(run.cost.limits, raised);
    assert.equal(run.cost.limits.other_usd - paused.cost.limits.other_usd, cap - paused.cost.cap_usd);
    assert.equal(at.posts().length, 2, "one more request after the raise");
    const records = await checkWork(run);
    const words = `The cap was raised to $${cap}; continue the task.`;
    assert.equal(count(messagesOf(records).map(({ text }) => text), words), 1);
    assert.equal(at.asked().join("\n").split(words).length - 1, 1, "the model saw the raise once");
  });
}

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

test("the end of a run stopped at its cap does not say that it was at work", { timeout: 200_000 }, async (t) => {
  const at = await setup(t);
  await at.paused();
  await at.stop();
  const ends = (await journalRecords(at.store.readJournal(at.runId), BACKGROUND_CONTEXT)).entries.filter(({ kind }) => kind === KINDS.end);
  const { outcome, byPerson, atWork } = ends.at(-1).data;
  assert.deepEqual([outcome, byPerson, atWork], ["stopped", true, undefined]);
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

/** The host's usual order: a person's message is written first, the raise behind it, and both rows stand before a runner
 *  takes the run. The message finds its run stopped at its cap, or was sent while the turn was at work and still unread
 *  when the run paused there. pi with an enough raise of a stopped run is "a raise before the reopened run is claimed is
 *  taken", above. */
const LATE = "Also say the word crane.";
for (const harness of ["pi", "claude-agent"]) for (const found of ["stopped", "unread", "parking"]) for (const enough of [true, false]) {
  if (harness === "pi" && found === "stopped" && enough) continue;
  const where = { stopped: "sent to a run stopped at its cap", unread: "sent while the turn was at work, unread at the pause", parking: "landing untaken as the run parks at its cap" }[found];
  const then = enough ? "is read once, in one turn" : "stands unread while the run pauses anew and is let go, and the next raise answers it once";
  test(`${harness}: a message ${where}, the raise behind it, ${enough ? "enough" : "too small"}: the message ${then}`, { timeout: 200_000 }, async (t) => {
    let letGo;
    const first = new Promise((resolve) => (letGo = resolve));
    // Unread: the first answer calls a tool, so its turn asks again, and waits until the message is in.
    const at = await setup(t, found !== "unread" ? {} : {
      call: (request) => (JSON.stringify(request.body).includes("toolu_") || JSON.stringify(request.body).includes("no_such_tool") ? undefined : { name: "no_such_tool", input: {} }),
      wait: () => first,
    }, harness);
    const said = (request) => JSON.stringify(request.body.messages ?? request.body.input).split(LATE).length - 1;
    const row = async () => (await at.store.commands(at.runId, 0)).find((one) => one.kind === "steer" && one.body.text === LATE);
    const atRest = async () => (await at.state()) === "parked" && (await at.store.runs.get(at.runId)).runner === null && (await at.read()).pending?.kind === "budget";
    // Parking: the row is written as the claim lets go, past the route, which refuses a message from then on.
    await at.up(found === "parking" ? { asItParks: () => at.queue(LATE) } : {});
    if (found === "parking") {
      await follow(at.api, at.runId, ["completed", "failed"]);
      assert.equal((await at.send("first ask")).status, 202);
      await until(atRest, "paused at the cap");
      await until(row, "queued");
      await at.running().down();
      assert.equal((await row()).takenAt, null, "untaken at the pause");
    } else if (found === "stopped") {
      await follow(at.api, at.runId, ["completed", "failed"]);
      assert.equal((await at.send("first ask")).status, 202);
      await until(atRest, "paused at the cap");
      await at.stop();
      await at.running().down();
      assert.equal((await at.send(LATE)).status, 202);
    } else {
      await until(() => at.posts().length === 1, "asked");
      assert.equal((await at.send(LATE)).status, 202);
      // The runner has handed it to the turn: what the loop does with it is its own.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      letGo();
      await until(atRest, "paused at the cap");
      await at.running().down();
    }
    const before = at.posts().length;
    const pauses = await at.pauses();
    t.diagnostic(`at the first pause the message's row is ${(await row()).takenAt === null ? "untaken" : "taken"}`);
    assert.equal(before, 1, "one request before the raise");
    await at.raise(enough ? 30 : 5.01);
    await at.up();
    if (!enough) {
      await until(async () => (await at.pauses()) > pauses && (await atRest()), "paused anew and let go");
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      assert.equal(at.posts().length, before, "nothing sent past the cap");
      assert.equal((await row()).refused, null);
      t.diagnostic(`at the second pause the message's row is ${(await row()).takenAt === null ? "untaken" : "taken"}`);
      await at.raise(30);
    }
    await at.completed();
    await until(async () => (await at.store.runs.get(at.runId)).runner === null, "let go");
    const after = at.posts().slice(before);
    t.diagnostic(`requests after the raise: ${after.length}, the message in each: ${after.map(said).join(",")}`);
    assert.equal(said(after.at(-1)), 1, "the model read it once");
    assert.equal((await row()).refused, null);
    assert.deepEqual((await at.read()).refused_messages ?? [], []);
  });
}

/** The same order, where the claim the raise wakes is refused further on: past one step it covered, or with a second
 *  message behind the first. pi starts nothing queued behind a refused turn. */
const SECOND = "And add the word wren.";
for (const harness of ["pi", "claude-agent"]) for (const [what, messages, usd, wake] of [
  ["a message landing untaken as the run parks, the raise enough for one step alone", [LATE], 10.01],
  ["two messages landing untaken as the run parks, the raise too small", [LATE, SECOND], 5.01],
  ["a message landing untaken as the run parks, the raise too small, its wake set", [LATE], 5.01, true],
]) if (!wake || harness === "pi") test(`${harness}: ${what}: the run pauses anew and is let go, and the next raise answers each once`, { timeout: 200_000 }, async (t) => {
  // The message's first step calls a tool, so its turn asks again.
  const tool = (request) => { const body = JSON.stringify(request.body); return body.includes(LATE) && !body.includes("no_such_tool") ? { name: "no_such_tool", input: {} } : undefined; };
  const at = await setup(t, messages.length === 1 ? { call: tool } : {}, harness);
  const wakes = async () => (await at.store.triggers.all('"wake"')).map(({ id, enabled, nextAt, source }) => ({ id, enabled, nextAt, source }));
  const atRest = async () => (await at.state()) === "parked" && (await at.store.runs.get(at.runId)).runner === null && (await at.read()).pending?.kind === "budget";
  await at.up({ asItParks: async () => { for (const [n, words] of messages.entries()) await at.queue(words, `queued-${n}`); } });
  await follow(at.api, at.runId, ["completed", "failed"]);
  assert.equal((await at.send("first ask")).status, 202);
  await until(atRest, "paused at the cap");
  await at.running().down();
  const pauses = await at.pauses();
  // With `wake`, one of the run's own, written as its runner writes what its wake tool sets.
  if (wake) await wakeCall(at.store, { runId: at.runId, agentId: "spender", labels: {} }, { action: "set", reason: "Look again.", in_s: 36_000 }, "call-wake", Date.now());
  const [was, before] = [await wakes(), at.posts().length];
  assert.deepEqual(was.map((one) => one.enabled), wake ? [true] : []);
  await at.raise(usd);
  await at.up();
  await until(async () => (await at.pauses()) > pauses && (await atRest()), "paused anew and let go");
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(at.posts().length - before, usd === 10.01 ? 1 : 0, "nothing sent past the cap");
  assert.deepEqual(await wakes(), was, "the wake as it was set");
  await at.raise(60);
  await at.completed();
  const last = JSON.stringify(at.posts().at(-1).body.messages ?? at.posts().at(-1).body.input);
  assert.deepEqual(messages.map((words) => last.split(words).length - 1), messages.map(() => 1), "the model read each once");
  assert.deepEqual((await at.read()).refused_messages ?? [], []);
});

/** A stopped run has no pause for a raise to answer, so no follow-up is sent: the message's turn is the claim's own. */
for (const [steps, usd] of [["one step", 10.01], ["several steps", 20]]) test(`pi: a message sent to a run stopped at its cap, the raise behind it enough for ${steps} of the message's turn: the run pauses anew and is let go, and the next raise answers it once`, { timeout: 200_000 }, async (t) => {
  // The message's turn calls a tool at every step until the last raise.
  let working = true;
  const at = await setup(t, { call: (request) => (working && JSON.stringify(request.body).includes(LATE) ? { name: "no_such_tool", input: {} } : undefined) });
  const atRest = async () => (await at.state()) === "parked" && (await at.store.runs.get(at.runId)).runner === null && (await at.read()).pending?.kind === "budget";
  await at.paused();
  await at.stop();
  await at.running().down();
  assert.equal((await at.send(LATE)).status, 202);
  assert.equal((await at.raise(usd)).resumed, false);
  const pauses = await at.pauses();
  await at.up();
  await until(async () => (await at.pauses()) > pauses && (await atRest()), "paused anew and let go");
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const sent = at.posts().length;
  t.diagnostic(`requests sent before the run paused anew: ${sent - 1}`);
  assert.ok(steps === "one step" ? sent === 2 : sent > 2, `${sent - 1} steps, nothing past the cap`);
  assert.ok((await at.read()).cost.usd <= usd);
  assert.equal(at.asked().filter((text) => RAISED.test(text)).length, 0, "no follow-up: the raise answered no pause");
  working = false;
  await at.raise(60);
  await at.completed();
  assert.equal(at.posts().length, sent + 1);
  assert.equal(count(at.asked(), LATE), 1);
  assert.deepEqual((await at.read()).refused_messages ?? [], []);
});

/** The same order, the runner the raise wakes lost after the raise entry's commit: the next claim sends the follow-up. */
for (const [lost, options] of [
  ["before its follow-up is sent", { diesAt: "raise" }],
  ["with its follow-up queued behind the message's turn", { diesAt: "followUp" }],
]) test(`pi: a message, then a raise too small for its turn, the runner lost ${lost}: the run pauses anew and is let go, and the next raise answers it once`, { timeout: 200_000 }, async (t) => {
  const at = await setup(t);
  const atRest = async () => (await at.state()) === "parked" && (await at.store.runs.get(at.runId)).runner === null && (await at.read()).pending?.kind === "budget";
  await at.up({ asItParks: () => at.queue(LATE) });
  await follow(at.api, at.runId, ["completed", "failed"]);
  assert.equal((await at.send("first ask")).status, 202);
  await until(atRest, "paused at the cap");
  await until(() => at.queued() !== undefined, "queued");
  await at.running().down();
  const pauses = await at.pauses();
  await at.raise(5.01);
  // A pause the lost runner would still write is held, so the next claim is the one that finds the turn refused.
  const lease = { leaseMs: 3_000, renewEveryMs: 500, stopMarginMs: 500 };
  const first = await at.up({ ...options, holdPause: true, timing: lease });
  await until(() => first.late(), "the runner lost");
  await at.up({ timing: lease });
  await until(async () => (await at.pauses()) > pauses && (await atRest()), "paused anew and let go");
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(at.posts().length, 1, "nothing sent past the cap");
  await at.raise(60);
  await at.completed();
  assert.equal(count(at.asked(), LATE), 1);
  assert.deepEqual((await at.read()).refused_messages ?? [], []);
});

/** The message and the raise are two requests: the raise may come once the run has parked again on the message's first one. */
for (const [when, parking] of [["once the runner has let the parked run go", false], ["while the run parks", true]]) test(`pi: a message sent to a run stopped at its cap, the run parked again, then a raise for one step ${when}: the run pauses anew and is let go, and the next raise answers it once`, { timeout: 200_000 }, async (t) => {
  // Every step from the raise to the last one calls a tool, so the turn asks again.
  let working = false;
  const at = await setup(t, { call: () => (working ? { name: "no_such_tool", input: {} } : undefined) });
  const atRest = async () => (await at.state()) === "parked" && (await at.store.runs.get(at.runId)).runner === null && (await at.read()).pending?.kind === "budget";
  const raiseStep = async () => {
    assert.equal(at.posts().length, 1, "the message's first request was refused");
    working = true;
    assert.equal((await at.raise(10.01)).resumed, true, "it answers the new pause");
  };
  await at.paused();
  await at.stop();
  await at.running().down();
  assert.equal((await at.send(LATE)).status, 202);
  const pauses = await at.pauses();
  await at.up(parking ? { asItParks: raiseStep } : {});
  if (!parking) {
    await until(async () => (await at.pauses()) === pauses + 1 && (await atRest()), "parked again");
    await raiseStep();
  }
  await until(async () => (await at.pauses()) === pauses + 2 && (await atRest()), "paused anew and let go");
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(at.posts().length, 2, "one step, nothing past the cap");
  working = false;
  await at.raise(60);
  await at.completed();
  assert.equal(at.posts().length, 3);
  assert.equal(count(at.asked(), LATE), 1);
  assert.deepEqual((await at.read()).refused_messages ?? [], []);
});

/** A refusal no raise can fix, here booked spend past the raised cap. */
for (const [what, messages] of [["with no message ahead of the raise", []], ["with a message landing untaken as the run parks", [LATE]]]) test(`pi: a raised turn refused for good, ${what}: the run ends failed and is let go`, { timeout: 200_000 }, async (t) => {
  // The first step after the raise calls a tool and is billed far past the raised cap.
  let raised = false, dear = false;
  const at = await setup(t, {
    call: () => (raised && !dear ? ((dear = true), { name: "no_such_tool", input: {} }) : undefined),
    usage: { get input() { return dear ? 1_000_000 : 166_000; }, output: 2 },
  });
  const atRest = async () => (await at.state()) === "parked" && (await at.store.runs.get(at.runId)).runner === null && (await at.read()).pending?.kind === "budget";
  await at.up(messages.length ? { asItParks: () => at.queue(LATE) } : {});
  await follow(at.api, at.runId, ["completed", "failed"]);
  assert.equal((await at.send("first ask")).status, 202);
  await until(atRest, "paused at the cap");
  await at.running().down();
  raised = true;
  await at.raise(10.01);
  await at.up();
  await until(async () => (await at.read()).status === "failed" && (await at.store.runs.get(at.runId)).runner === null, "failed and let go");
  const run = await at.read();
  t.diagnostic(`the run's end: ${JSON.stringify([run.status, run.state, (await at.store.runs.get(at.runId)).summary])}`);
  assert.match((await at.store.runs.get(at.runId)).summary, /over its cap of \$10\.01/);
  assert.equal(at.posts().length, 2, "nothing sent past the cap");
});

/** The new pause's write failing once, in a claim that goes on being held. */
for (const [what, messages] of [["with no message ahead of the raise", []], ["with a message landing untaken as the run parks", [LATE]]]) test(`pi: a raise too small and the new pause's write failing, ${what}: the run ends failed and is let go`, { timeout: 200_000 }, async (t) => {
  const at = await setup(t);
  const atRest = async () => (await at.state()) === "parked" && (await at.store.runs.get(at.runId)).runner === null && (await at.read()).pending?.kind === "budget";
  await at.up(messages.length ? { asItParks: () => at.queue(LATE) } : {});
  await follow(at.api, at.runId, ["completed", "failed"]);
  assert.equal((await at.send("first ask")).status, 202);
  await until(atRest, "paused at the cap");
  await at.running().down();
  await at.raise(5.01);
  const runner = await at.up({ failsPause: true });
  await until(async () => (await at.read()).status === "failed" && (await at.store.runs.get(at.runId)).runner === null, "failed and let go");
  assert.equal(runner.failed(), true, "a write of the pause failed");
  t.diagnostic(`the run's end: ${JSON.stringify((await at.store.runs.get(at.runId)).summary)}`);
  assert.match((await at.store.runs.get(at.runId)).summary, /the store could not write the pause/);
  assert.equal(at.posts().length, 1, "nothing sent past the cap");
});

test("pi: a message landing untaken as the run parks, the raise too small, the new pause's write failing with a fault a retry mends: the run pauses anew and is let go, and the next raise answers it once", { timeout: 200_000 }, async (t) => {
  const at = await setup(t);
  const atRest = async () => (await at.state()) === "parked" && (await at.store.runs.get(at.runId)).runner === null && (await at.read()).pending?.kind === "budget";
  await at.up({ asItParks: () => at.queue(LATE) });
  await follow(at.api, at.runId, ["completed", "failed"]);
  assert.equal((await at.send("first ask")).status, 202);
  await until(atRest, "paused at the cap");
  await at.running().down();
  const pauses = await at.pauses();
  await at.raise(5.01);
  const runner = await at.up({ failsPause: "StoreBusy" });
  await until(async () => (await at.pauses()) > pauses && (await atRest()), "paused anew and let go");
  assert.equal(runner.failed(), true, "a write of the pause failed");
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(at.posts().length, 1, "nothing sent past the cap");
  await at.raise(60);
  await at.completed();
  assert.equal(count(at.asked(), LATE), 1);
  assert.deepEqual((await at.read()).refused_messages ?? [], []);
});
