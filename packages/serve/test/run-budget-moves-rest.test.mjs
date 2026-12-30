// A host moves part of a run's unused allowance to its shared budget (PATCH /runs/{run_id} `move`) while the run rests on
// something else than its cap: a question, an approval, an idle pause with a wake set. The budgets change and nothing else
// does: what it waits for stands under its id, no turn opens, the model is asked nothing, its wakes keep their times, and
// the claim that took the move ends by itself. What the run waited for then takes it on as ever. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";
import { sendCommand } from "../dist/runner/commands.js";
import { agent, follow, serve, withEnv } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { codexServe, pausedSoon, talked } from "./codex-attach-support.mjs";
import { dueWake, hasWoken, runEntries } from "./goes-on-support.mjs";
import { until } from "./trigger-support.mjs";

const FAUX = new URL("./fixtures/faux-wake-ask.mjs", import.meta.url).pathname;
const LIMITS = { time_usd: 0.5, other_usd: 1, allowances: [{ provider: "daytona", usd: 2 }] };
const MOVED = { time_usd: 0.5, other_usd: 1.5, allowances: [{ provider: "daytona", usd: 1.5 }] };
const GATE = { faux: FAUX, harnessTable: fauxTable(FAUX), fauxWeb: new URL("./fixtures/faux-gate-web.mjs", import.meta.url).pathname, accounts: true, openSetup: true };
const REQUESTS = new Set(["agentrun.request_started", "runner.request"]);
const ended = (n) => (rows) => rows.some((row) => row.text === `Turn ${n} over.` || row.summary === `Turn ${n} over.`);

/** Run `id` at rest: no runner has it, for a second and a half. */
async function atRest({ store }, id) {
  let quiet = 0, last;
  await until(async () => {
    last = await store.runs.get(id);
    const now = last.state === "parked" && last.runner === null;
    quiet = now ? quiet || Date.now() : 0;
    return now && Date.now() - quiet >= 1_500;
  }, 60_000, "the run rests");
  return last;
}
/** What a move may not change: the row's words, what the run waits for, its rows, its messages, its requests, its spend. */
async function standing(server, id) {
  const { summary } = await atRest(server, id);
  const run = (await server.api("GET", `/runs/${id}`)).body;
  const { rows } = (await server.api("GET", `/runs/${id}/timeline`)).body;
  const entries = await runEntries(server.store, id);
  const wakes = (await server.api("GET", "/triggers")).body.triggers.filter((one) => one.target.run_id === id);
  return {
    summary, status: run.status, state: run.state, pending: run.pending, spent: run.cost.usd, wake: run.wake, takes: run.takes_wakes, idle: run.idle_paused,
    rows: rows.map((row) => [row.id, row.kind, row.text ?? row.summary, row.tool_status]),
    messages: (await server.store.commands(id, 0)).filter((one) => one.kind !== "move").map((one) => [one.id, one.kind, one.takenAt === null]),
    requests: entries.filter((entry) => REQUESTS.has(entry.kind)).length, wakes: wakes.map((one) => [one.trigger_id ?? one.id, one.enabled, one.next_at ?? one.source.at]),
  };
}
/** The move: taken in one claim, which ends by itself; the budgets are the new ones and all else stands as it did. The
 *  timeline has no more than what any claim says of itself: where it runs, and `notes`, once each. */
async function movesAlone(server, id, asked = () => 0, notes = []) {
  const before = await standing(server, id);
  const { cap_usd: cap, limits } = (await server.api("GET", `/runs/${id}`)).body.cost;
  const moved = { ...limits, other_usd: limits.other_usd + 0.5, allowances: [{ provider: "daytona", usd: limits.allowances[0].usd - 0.5 }] };
  const { epoch } = await server.store.runs.get(id);
  const requests = asked();
  const move = () => server.api("PATCH", `/runs/${id}`, { move: { id: "m-rest", from: "daytona", usd: 0.5 } });
  const first = await move();
  assert.deepEqual([first.status, first.body.resumed, first.body.message_id], [200, false, undefined], JSON.stringify(first.body));
  let last;
  await until(async () => ((last = await move()).body.move?.state ?? "none") !== "pending", 60_000, "the move judged");
  assert.deepEqual([last.body.move.state, last.body.limits, last.body.max_cost_usd], ["taken", moved, cap], JSON.stringify(last.body));
  const after = await standing(server, id);
  const known = new Set(before.rows.map(([row]) => row));
  const said = after.rows.filter(([row]) => !known.has(row));
  assert.deepEqual({ ...after, rows: after.rows.filter(([row]) => known.has(row)) }, before);
  assert.deepEqual(said.map(([, kind, text]) => [kind, text.replace(/^Run isolation — .*/, "Run isolation")]), ["Run isolation", ...notes].map((text) => ["phase", text]));
  assert.equal(asked(), requests, "the model was asked nothing");
  // One claim and its release: no claim after it comes back for the same move.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const row = await server.store.runs.get(id);
  assert.deepEqual([row.epoch - epoch, row.state, row.runner], [2, "parked", null]);
  assert.deepEqual((await server.api("GET", `/runs/${id}`)).body.cost.limits, moved);
  return after;
}

const start = async ({ api }, harness, id, turns, extra = {}) => {
  const words = `Turns ${JSON.stringify(turns)}`;
  const made = await api("POST", "/agents", agent(id, { instructions: words, tools: ["ask_person", "web_fetch"], harness, ...extra }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await api("POST", `/agents/${id}/runs`, { input: { content: words }, limits: LIMITS });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["input_required"], { deadlineMs: 60_000 });
  return run.body.run_id;
};

for (const harness of ["pi", "claude-agent", "codex"]) {
  test(`a move to a ${harness} run that rests on a question: the same question stands, no turn opens, and its answer goes on with it`, { timeout: 180_000 }, async (t) => {
    const server = await serve(t, { faux: FAUX, harnessTable: fauxTable(FAUX) });
    const id = await start(server, harness, "asker", [[["ask_person", { question: "Which region?" }, "holds"]]]);
    const { pending } = await movesAlone(server, id);
    assert.deepEqual([pending?.kind, pending?.question], ["question", "Which region?"]);
    const sent = await server.api("POST", `/runs/${id}/messages`, { content: "Region two." });
    assert.deepEqual([sent.status, sent.body.mode], [202, "answer"], JSON.stringify(sent.body));
    await follow(server.api, id, ["completed"], { deadlineMs: 60_000, done: ended(2) });
    assert.deepEqual((await server.api("GET", `/runs/${id}`)).body.cost.limits, MOVED);
  });

  test(`a move to a ${harness} run that rests on an approval: the same call waits under its id, nothing runs, and its answer goes on with it`, { timeout: 180_000 }, async (t) => {
    const server = await serve(t, GATE);
    assert.equal((await server.api("PUT", "/settings/tools", { web_fetch: { permission: "ask" } })).status, 200);
    const id = await start(server, harness, "fetcher", [[["web_fetch", { url: "http://public.example/" }]]]);
    const { pending } = await movesAlone(server, id);
    assert.equal(pending?.kind, "approval", JSON.stringify(pending));
    // The owner's answer (a token gives none), as the console's route writes it.
    await sendCommand(server.store, id, { kind: "deny", body: { approval: pending.id } });
    const { rows } = await follow(server.api, id, ["completed"], { deadlineMs: 60_000, done: ended(1) });
    assert.equal(rows.filter((row) => row.kind === "tool_result").length, 1, "answered once");
  });
}

test("a move to a run paused idle with a wake set: it pauses again with no turn, its wake at its time, and the wake then opens one turn", { timeout: 240_000 }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  const wake = { name: "wake", arguments: JSON.stringify({ action: "set", reason: "Look again.", in_s: 36_000 }) };
  const sets = (body) => JSON.stringify(body.input?.findLast((item) => item.role === "user") ?? "").includes("set a wake") && body.input.at(-1).type !== "function_call_output";
  const server = await codexServe(t, { childRuns: {} }, { attachIdleMs: 2_000, attachFirstMs: 4_000 }, (body) => (sets(body) ? wake : "Codex answered."), { FAKE_CODEX_MODEL: "responses" });
  const asked = () => server.gw.seen.length;
  assert.equal((await server.api("POST", "/agents", agent("goer", { harness: "codex", tools: ["wake"] }))).status, 201);
  const made = await server.api("POST", "/agents/goer/runs", { input: { content: "" }, limits: LIMITS });
  assert.equal(made.status, 202, JSON.stringify(made.body));
  const { id } = await talked(t, server, "set a wake", made.body.run_id);
  await hasWoken(server, id);
  await pausedSoon(server, id);
  const after = await movesAlone(server, id, asked, ["Resumed", IDLE_PAUSED_WORDS]);
  assert.deepEqual([after.idle, after.takes, after.wakes.length], [true, true, 1], JSON.stringify(after));
  const before = asked();
  const became = await dueWake(server, "goer", id);
  await until(async () => (await became())[0] !== "due", 90_000, "what became of the wake");
  assert.deepEqual(await became(), ["sent", null]);
  await until(() => asked() > before, 60_000, "the wake's turn");
  await pausedSoon(server, id);
  assert.equal(asked(), before + 1, "one turn");
  assert.deepEqual((await server.api("GET", `/runs/${id}`)).body.cost.limits, MOVED);
});
