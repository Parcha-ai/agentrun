// A pi run whose first request its cap refused, raised, goes on: it comes to rest on a question or an approval, takes the
// answer, raises beside it, a later message, a wake. A claim goes by the newest message's turn. A raise at rest changes the
// cap alone: what the run waits for stands and the model is asked nothing. No key, no network.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sendCommand } from "../dist/runner/commands.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { runEntries } from "./goes-on-support.mjs";
import { agent, scratch, serve, withEnv } from "./support.mjs";
import { armed, fakeClock, until } from "./trigger-support.mjs";

const FAUX = new URL("./fixtures/faux-wake-ask-priced.mjs", import.meta.url).pathname;
const FAUX_WEB = new URL("./fixtures/faux-gate-web.mjs", import.meta.url).pathname;
const ask = (question = "Which region?") => ["ask_person", { question }];
const write = (path) => ["write", { path, content: `The text of ${path}.` }];
// Costs enough that no request fits after it under a cap of LITTLE, which has room for one.
const LONG = ["write", { path: "long.md", content: "A line of text. ".repeat(100) }];
const LITTLE = 0.11;
const FETCH = ["web_fetch", { url: "http://public.example/" }];
const WAKE = ["wake", { action: "set", reason: "Look again.", in_s: 60 }];
const LOST = { leaseMs: 6_000, renewEveryMs: 500, stopMarginMs: 1_000 };
const gate = () => { let open; const opened = new Promise((resolve) => (open = resolve)); return { opened, open }; };

/** Holds on a run's runners: while `claims` is set, a claim waits for it before it reaches the store; from the first commit
 *  that `after` picks on, the first runner's later commits wait, and `reached` says one does, until `release()`. */
function holds(t) {
  const held = { claims: undefined, after: undefined, reached: gate(), rest: gate() };
  held.release = () => { held.claims?.open(); held.claims = undefined; held.after = undefined; held.rest.open(); };
  t.after(held.release);
  let runners = 0, landed = false;
  held.watchRunnerStore = (store) => {
    for (const [on, key] of [[store.runs, "claimMany"], [store, "claim"]]) {
      const own = on[key].bind(on);
      on[key] = async (...args) => { await held.claims?.opened; return own(...args); };
    }
    if (runners++ > 0) return;
    const journal = store.journal.bind(store);
    store.journal = (...claim) => new Proxy(journal(...claim), {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (key !== "commit") return value.bind(target);
        return async (...args) => {
          if (landed) { held.reached.open(); await held.rest.opened; }
          const result = await value.apply(target, args);
          landed ||= held.after?.(args[0].flat()) === true;
          return result;
        };
      },
    });
  };
  return held;
}

/** A run whose first request its cap refused, raised to `to`, and then in `status` as its follow-up's turn, the first of
 *  `turns`, leaves it. With `first`, the calls its first turn makes under `cap`, which refuses a later request of that turn;
 *  `meanwhile` acts on the run once it is made. */
async function raisedOnce(t, turns, { harness, status = "input_required", cap = 0.05, to = 3, first = [], meanwhile, again = false, ...options } = {}) {
  const server = await serve(t, { faux: FAUX, fauxWeb: FAUX_WEB, accounts: true, openSetup: true, ...options });
  const { api, store } = server;
  const words = `Turns ${JSON.stringify(harness ? turns : [first, ...turns])}`;
  const made = await api("POST", "/agents", agent("asker", { instructions: words, tools: ["ask_person", "web_fetch", "wake", "write"], ...(harness ? { harness } : {}), tool_settings: { web_fetch: { permission: "ask" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await api("POST", "/agents/asker/runs", { input: { content: words }, max_cost_usd: cap });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const read = async () => (await api("GET", `/runs/${id}`)).body;
  const free = async () => (await store.runs.get(id)).runner === null;
  /** The run once `done` holds of its read and no runner has it. */
  let spent = 0;
  const rests = async (done, what) => {
    let now;
    await until(async () => done(now = await read()) && (await free()), 90_000, what);
    [run.charged, spent] = [Number((now.cost.usd - spent).toFixed(6)), now.cost.usd];
    return now;
  };
  const asks = (question = "Which region?") => rests((now) => now.pending?.question === question, `the question: ${question}`);
  const raise = async (usd) => {
    const raised = await api("PATCH", `/runs/${id}`, { max_cost_usd: usd });
    assert.equal(raised.status, 200, JSON.stringify(raised.body));
    return raised.body;
  };
  const says = async (content, mode) => {
    const sent = await api("POST", `/runs/${id}/messages`, { content });
    assert.deepEqual([sent.status, sent.body.mode], [202, mode], JSON.stringify(sent.body));
  };
  const answers = (content = "Region two.") => says(content, "answer");
  const texts = async () => (await api("GET", `/runs/${id}/timeline`)).body.rows.filter((row) => row.kind !== "phase" && row.kind !== "usage").map((row) => [row.id, row.kind, row.text ?? row.summary, row.tool_status]);
  const wakes = async () => (await api("GET", "/triggers")).body.triggers.filter((one) => one.target.run_id === id);
  const files = async () => {
    const { files: listed } = (await api("GET", `/runs/${id}/files`)).body;
    return Promise.all(listed.map(async ({ path }) => [path, (await api("GET", `/runs/${id}/files/${path}`)).body]));
  };
  /** How the run ended, its last answer, how many messages and requests its model had, what it was charged since it last
   *  rested. */
  const ended = async () => {
    const now = await rests((one) => ["completed", "failed"].includes(one.status), "the run over");
    const entries = await runEntries(store, id);
    return [now.status, now.result?.final_answer, entries.filter((entry) => entry.kind === "pi.user").length, entries.filter((entry) => entry.kind === "runner.request").length, run.charged];
  };
  /** Raises the run at rest to `usd`: the claim that takes it changes its cap alone. `meanwhile`: before that claim is over. */
  const raisesAlone = async (usd, meanwhile) => {
    const standing = async () => {
      const { status: at, state, pending, error, result, cost } = await read();
      const entries = await runEntries(store, id);
      return { at, state, pending, error, result, spent: cost.usd, model: entries.filter((entry) => ["pi.user", "runner.request", KINDS.input].includes(entry.kind)).length, rows: await texts(), wakes: (await wakes()).map((one) => [one.enabled, one.next_at]), files: await files() };
    };
    const before = await standing();
    assert.equal((await raise(usd)).resumed, false);
    await meanwhile?.();
    await until(async () => (await store.commands(id, 0)).at(-1).takenAt !== null && (await free()), 90_000, "the raise taken");
    assert.deepEqual(await standing(), before);
    assert.equal((await read()).cost.cap_usd, usd);
  };
  const messages = async () => (await runEntries(store, id)).filter((entry) => entry.kind === "pi.user").map((entry) => JSON.stringify(entry));
  /** The sum of the run's booked requests, how many went out, and what the run reads as spent. */
  const booked = async () => {
    const entries = await runEntries(store, id);
    const turns = entries.filter((entry) => entry.kind === "runner.turn");
    const sum = turns.reduce((total, entry) => total + entry.data.bookedUsd, 0);
    return { sent: entries.filter((entry) => entry.kind === "runner.request").length, booked: turns.length, sum: Number(sum.toFixed(6)), spent: (await read()).cost.usd };
  };
  const self = { ...server, id, read, rests, asks, raise, says, answers, texts, wakes, files, ended, raisesAlone, messages, booked };
  await meanwhile?.(self);
  await rests((now) => now.pending?.kind === "budget", "paused at its cap");
  assert.equal((await raise(to)).resumed, true);
  await rests((now) => now.status === status && (again ? now.pending?.kind === "budget" && now.cost.cap_usd === to && now.cost.usd > 0 : now.pending?.kind !== "budget"), "at rest after the raise");
  return self;
}

test("a raised pi run that rests on a question: each further raise leaves the question and its files, and each answer runs once", { timeout: 180_000 }, async (t) => {
  const run = await raisedOnce(t, [[write("notes.md"), ask()], [ask("Which zone?")]]);
  await run.raisesAlone(5);
  await run.raisesAlone(7);
  await run.answers();
  await run.asks("Which zone?");
  await run.raisesAlone(9);
  assert.ok((await run.files()).some(([path, text]) => path === "notes.md" && text === "The text of notes.md."));
  await run.answers("Zone three.");
  assert.deepEqual(await run.ended(), ["completed", "Turn 4 over.", 4, 4, 0.0003]);
});

test("a raised pi run that rests on a question, its runner lost once a further raise is taken: the next claim leaves the question standing", { timeout: 180_000 }, async (t) => {
  const held = holds(t);
  held.after = (writes) => writes.some((one) => one.type === "entry" && one.value?.kind === KINDS.raise && one.value.data.capUsd === 5);
  const run = await raisedOnce(t, [[ask()]], { watchRunnerStore: held.watchRunnerStore, runnerTiming: LOST });
  await run.raisesAlone(5, async () => { await held.reached.opened; await run.crashRunner(); });
  await run.answers();
  assert.deepEqual(await run.ended(), ["completed", "Turn 3 over.", 3, 2, 0.0003]);
});

/** An answer and a raise, by when the run's claims read them. */
const ORDERS = {
  "the answer alone": (run) => run.answers(),
  "the answer, then a raise, read by one claim": async (run, held) => { held.claims = gate(); await run.answers(); await run.raise(5); held.release(); },
  "a raise, then the answer, read by one claim": async (run, held) => { held.claims = gate(); await run.raise(5); await run.answers(); held.release(); },
  "a raise while the answer's turn runs": async (run, held) => { held.after = isAnswer; await run.answers(); await held.reached.opened; await run.raise(5); await until(async () => (await run.store.commands(run.id, 0)).length === run.sent + 2, 10_000, "the raise written"); await new Promise((resolve) => setTimeout(resolve, 500)); held.release(); },
  "the answer's runner lost, then a raise read by the next claim": async (run, held) => { held.after = isAnswer; await run.answers(); await held.reached.opened; held.claims = gate(); await run.crashRunner(); await run.raise(5); held.claims.open(); held.claims = undefined; },
};
const isAnswer = (writes) => JSON.stringify(writes).includes("Region two.");
for (const [order, drive] of Object.entries(ORDERS)) {
  test(`a raised pi run answers its question, ${order}: the run finishes, that turn made and charged once`, { timeout: 180_000 }, async (t) => {
    const held = holds(t);
    const run = await raisedOnce(t, [[ask()]], { watchRunnerStore: held.watchRunnerStore, runnerTiming: LOST });
    await drive({ ...run, sent: (await run.store.commands(run.id, 0)).length }, held);
    assert.deepEqual(await run.ended(), ["completed", "Turn 3 over.", 3, 2, 0.0003]);
  });
}

for (const order of Object.keys(ORDERS).slice(0, 3)) {
  test(`a raised pi run that finished, was sent a message and asks its question, ${order}: the run finishes again, its first answer and its files still there`, { timeout: 180_000 }, async (t) => {
    const held = holds(t);
    const run = await raisedOnce(t, [[write("notes.md")], [write("more.md"), ask()]], { status: "completed", watchRunnerStore: held.watchRunnerStore });
    assert.equal((await run.read()).result.final_answer, "Turn 2 over.");
    await run.says("Go on.", "follow_up");
    await run.asks();
    await run.raisesAlone(4);
    await ORDERS[order](run, held);
    assert.deepEqual(await run.ended(), ["completed", "Turn 4 over.", 4, 5, 0.0003]);
    assert.ok((await run.texts()).some(([, , text]) => text === "Turn 2 over."), "the first answer");
    const files = Object.fromEntries(await run.files());
    assert.deepEqual([files["notes.md"], files["more.md"]], ["The text of notes.md.", "The text of more.md."]);
  });
}

test("a raised pi run with a wake set: a further raise at its approval leaves the call and the wake, and the wake comes at its time, once", { timeout: 240_000 }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  const clock = fakeClock(new Date().toISOString());
  const run = await raisedOnce(t, [[WAKE, FETCH]], { childRuns: {}, triggerClock: clock });
  await run.raisesAlone(5);
  const { pending } = await run.read();
  assert.equal(pending.kind, "approval", JSON.stringify(pending));
  assert.equal((await run.wakes()).length, 1);
  // The owner's answer (a token gives none), as the console's route writes it.
  await sendCommand(run.store, run.id, { kind: "deny", body: { approval: pending.id } });
  assert.deepEqual((await run.ended()).slice(0, 3), ["completed", "Turn 2 over.", 2]);
  // Asleep, it takes no raise.
  assert.equal((await run.api("PATCH", `/runs/${run.id}`, { max_cost_usd: 7 })).status, 409);
  assert.equal((await run.read()).wake?.why, "Look again.");
  const at = Math.max(clock.now(), Date.now()) + 75_000;
  await armed(clock, at, 30_000);
  clock.to(new Date(at).toISOString());
  await until(async () => (await run.texts()).some(([, , text]) => text === "Turn 3 over."), 60_000, "the wake's turn");
  const [status, answer, , , charged] = await run.ended();
  assert.deepEqual([status, answer, charged], ["completed", "Turn 3 over.", 0.0003], "one turn, one request");
  assert.equal((await run.read()).wake, undefined);
});

for (const together of [false, true]) {
  test(`a raised pi run that rests on an approval, raised again${together ? ", that raise and the yes read by one claim" : ", then given the yes"}: the call runs once and the run finishes`, { timeout: 180_000 }, async (t) => {
    const log = join(await scratch(t), "calls");
    withEnv(t, { FAUX_WEB_LOG: log });
    const held = holds(t);
    const run = await raisedOnce(t, [[FETCH]], { watchRunnerStore: held.watchRunnerStore });
    const { pending } = await run.read();
    assert.equal(pending.kind, "approval", JSON.stringify(pending));
    if (together) { held.claims = gate(); await run.raise(5); } else await run.raisesAlone(5);
    assert.equal(existsSync(log), false, "no call before the yes");
    await sendCommand(run.store, run.id, { kind: "approve", body: { approval: pending.id } });
    held.release();
    assert.deepEqual(await run.ended(), ["completed", "Turn 2 over.", 2, 2, 0.0003]);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["http://public.example/"]);
    assert.equal((await run.texts()).filter(([, kind]) => kind === "tool_use").length, 1);
  });
}

for (const asked of [false, true]) {
  test(`a pi run sent a message while its first request is out, that turn then refused at its cap, raised${asked ? ", asks its question and is answered" : ""}: the model has each message once, and the run finishes`, { timeout: 180_000 }, async (t) => {
    const hold = join(await scratch(t), "hold");
    withEnv(t, { FAUX_HOLD: hold });
    const run = await raisedOnce(t, [[], asked ? [ask()] : []], { cap: LITTLE, first: [LONG], status: asked ? "input_required" : "completed", meanwhile: async (made) => {
      await until(() => existsSync(`${hold}.waiting`), 60_000, "the first request out");
      await made.says("Mind the birds.", "steer");
      writeFileSync(hold, "");
    } });
    if (asked) await run.answers();
    const [status, answer, messages] = await run.ended();
    assert.deepEqual([status, answer, messages], ["completed", asked ? "Turn 4 over." : "Turn 3 over.", asked ? 4 : 3]);
    assert.equal((await run.messages()).filter((text) => text.includes("Mind the birds.")).length, 1);
    const kinds = (await runEntries(run.store, run.id)).filter((entry) => entry.kind === KINDS.budget || JSON.stringify(entry).includes("Mind the birds.") && entry.kind === "pi.user").map((entry) => entry.kind);
    assert.deepEqual(kinds, ["pi.user", KINDS.budget], "taken by the turn the cap refused");
    const { sent, booked, sum, spent } = await run.booked();
    assert.deepEqual([sent, booked, spent], [asked ? 3 : 2, asked ? 3 : 2, sum]);
  });
}

test("a raised pi run that its cap stops again, raised again: it goes on, the first raise said once, each request made and charged once, under the last cap", { timeout: 180_000 }, async (t) => {
  const run = await raisedOnce(t, [[LONG], [ask()]], { to: LITTLE, again: true });
  assert.ok((await run.read()).cost.usd <= LITTLE);
  assert.equal((await run.raise(3)).resumed, true);
  await run.asks();
  await run.answers();
  assert.deepEqual((await run.ended()).slice(0, 3), ["completed", "Turn 4 over.", 4]);
  const messages = await run.messages();
  for (const cap of ["$0.11", "$3"]) assert.equal(messages.filter((text) => text.includes(`raised to ${cap}`)).length, 1, `${cap}: ${messages}`);
  const { sent, booked, sum, spent } = await run.booked();
  assert.deepEqual([sent, booked, spent], [3, 3, sum]);
  assert.ok(spent < 3);
});

test("a raised pi run that finished with a wake set, whose wake asks a question, the answer alone: the run finishes again, that turn made and charged once", { timeout: 240_000 }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  const clock = fakeClock(new Date().toISOString());
  const run = await raisedOnce(t, [[WAKE], [ask()]], { status: "completed", childRuns: {}, triggerClock: clock });
  assert.equal((await run.read()).wake?.why, "Look again.");
  const at = Math.max(clock.now(), Date.now()) + 75_000;
  await armed(clock, at, 30_000);
  clock.to(new Date(at).toISOString());
  await run.asks();
  await run.answers();
  const [status, answer, , , charged] = await run.ended();
  assert.deepEqual([status, answer, charged], ["completed", "Turn 4 over.", 0.0003]);
});

for (const harness of ["claude-agent", "codex"]) {
  test(`a raised ${harness} run that rests on a question: a further raise leaves the question standing, and its answer goes on with it`, { timeout: 180_000 }, async (t) => {
    const run = await raisedOnce(t, [[[...ask(), "holds"]]], { harness, harnessTable: fauxTable(new URL("./fixtures/faux-wake-ask.mjs", import.meta.url).pathname) });
    await run.raisesAlone(5);
    await run.answers();
    assert.deepEqual((await run.ended()).slice(0, 2), ["completed", "Turn 2 over."]);
  });
}
