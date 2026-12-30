// A host moves part of a run's unused allowance to its shared budget (PATCH /runs/{run_id} `move`), the run's cap
// unchanged: the run's runner takes it or refuses it, once per id. A run paused because the shared budget was spent while
// an allowance had room goes on. The budgets add up to the same cap before and after, whatever else lands beside the move:
// a second move, a raise, a lost claim, a stop. No key, no network: a scripted model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { follow, serve, startInProcessRunner } from "./support.mjs";
import { made } from "./trigger-support.mjs";
import { piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { cap, capRun, quiet, rootEntries, SONNET, sleep } from "./adapter-pi-cap-support.mjs";

/** The tests' faux model priced on output only, $100 a million: a request's least (1,024 tokens) is $0.1024. Its charge
 *  names no provider, so it draws the shared budget alone. */
const OUTPUT_PRICED = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;
const SETTLED = ["input_required", "completed", "failed", "cancelled"];
const ENDED = ["completed", "failed", "cancelled"];
const fields = (answer) => (answer.body.error?.fields ?? []).map((f) => [f.field, f.reason]);
const allowance = (provider, usd) => ({ provider, usd });
const micros = (usd) => {
  assert.equal(Math.round(usd * 1e6) / 1e6, usd, `a whole number of micro-dollars, to the last digit: ${usd}`);
  return Math.round(usd * 1e6);
};
/** What a run's budgets add up to, in whole micro-dollars. */
const sum = (limits) => micros(limits.time_usd) + micros(limits.other_usd) + limits.allowances.reduce((total, one) => total + micros(one.usd), 0);

const LIMITS = { time_usd: 0.01, other_usd: 0.03, allowances: [allowance("daytona", 2), allowance("e2b", 1)] };
const CAP = 3.04;

async function pausedRun(api, id, limits = LIMITS) {
  await made(api, id);
  const created = await api("POST", `/agents/${id}/runs`, { input: { content: "Write one.md" }, limits });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  await follow(api, created.body.run_id, SETTLED);
  const { pending } = (await api("GET", `/runs/${created.body.run_id}`)).body;
  assert.equal(pending?.kind, "budget", JSON.stringify(pending));
  return created.body.run_id;
}
const mover = (api, runId) => (id, from, usd) => api("PATCH", `/runs/${runId}`, { move: { id, from, usd } });
async function settledMove(send, ...move) {
  for (const from = Date.now(); ; await sleep(50)) {
    const answer = await send(...move);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    if (answer.body.move.state !== "pending") return answer.body;
    if (Date.now() - from > 30_000) throw new Error(`still pending: ${JSON.stringify(answer.body)}`);
  }
}

test("a run paused by the split of its cap goes on once part of an unused allowance is moved: the cap and the sum stay the same, and the same id again has one effect", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  assert.equal((await api("GET", "/capabilities")).body.budgets.moves, true);
  const runId = await pausedRun(api, "moved");
  const move = mover(api, runId);
  // What shows that the split refused the step, and not the cap.
  const { pending } = (await api("GET", `/runs/${runId}`)).body;
  assert.ok(pending.allowance && pending.spent_usd + pending.held_usd + pending.needs_usd <= pending.cap_usd, JSON.stringify(pending));
  const first = await move("m-1", "daytona", 0.5);
  assert.deepEqual([first.status, first.body.max_cost_usd, first.body.move.id, first.body.move.from, first.body.move.usd, first.body.resumed], [200, CAP, "m-1", "daytona", 0.5, true], JSON.stringify(first.body));
  assert.ok(first.body.message_id, "the follow-up it goes on with");
  const taken = await settledMove(move, "m-1", "daytona", 0.5);
  assert.deepEqual(taken.move, { id: "m-1", from: "daytona", usd: 0.5, state: "taken" });
  const expected = { time_usd: 0.01, other_usd: 0.53, allowances: [allowance("daytona", 1.5), allowance("e2b", 1)] };
  assert.deepEqual([taken.max_cost_usd, taken.limits, sum(taken.limits)], [CAP, expected, micros(CAP)]);
  await follow(api, runId, ENDED, { deadlineMs: 60_000 });
  const run = (await api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([run.status, run.cost.cap_usd, run.cost.limits], ["completed", CAP, expected], JSON.stringify(run.cost));
  // Once, on a run that has ended since too.
  const again = await move("m-1", "daytona", 0.5);
  assert.deepEqual([again.status, again.body.move.state, again.body.limits, again.body.resumed], [200, "taken", expected, false], JSON.stringify(again.body));
  const other = await move("m-1", "daytona", 0.25);
  assert.deepEqual([other.status, other.body.error.code], [409, "idempotency_mismatch"], JSON.stringify(other.body));
  const late = await move("m-2", "daytona", 0.25);
  assert.deepEqual([late.status, late.body.error.code], [409, "not_continuable"], JSON.stringify(late.body));
  // One follow-up, in words that don't say the cap was raised.
  const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  assert.ok(!rows.some((row) => /cap was raised/.test(`${row.summary} ${row.text ?? ""}`)), JSON.stringify(rows));
  assert.equal(rows.filter((row) => row.kind === "phase" && /has room again/.test(row.summary)).length, 1, JSON.stringify(rows));
});

test("a move is refused with nothing written where it is not one, and no tool takes one", { timeout: 120_000 }, async (t) => {
  const { api, baseUrl, token } = await serve(t, { faux: OUTPUT_PRICED });
  const runId = await pausedRun(api, "refused");
  const url = `/runs/${runId}`;
  const good = { id: "m-1", from: "daytona", usd: 0.5 };
  // No tool of the server's asks for one either, so no agent can.
  const listed = await (await fetch(`${baseUrl}/mcp`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  })).text();
  assert.ok(listed.includes("runs_start"), listed.slice(0, 400));
  assert.ok(!/"move"/.test(listed), "no tool takes a move");
  const cases = [
    [{ move: "all" }, "move"],
    [{ move: { ...good, id: " " } }, "move.id"],
    [{ move: { ...good, id: "x".repeat(201) } }, "move.id"],
    [{ move: { ...good, to: "time_usd" } }, "move.to"],
    [{ move: { ...good, from: "fal" } }, "move.from"],
    [{ move: { ...good, usd: 0 } }, "move.usd"],
    [{ move: { ...good, usd: -0.5 } }, "move.usd"],
    [{ move: { ...good, usd: 0.1234567 } }, "move.usd"],
    [{ move: { ...good, usd: 2.000001 } }, "move.usd"],
    [{ move: good, limits: { other_usd: 1 } }, "move"],
    [{ move: good, max_cost_usd: 9 }, "move"],
  ];
  for (const [body, field] of cases) {
    const answer = await api("PATCH", url, body);
    assert.deepEqual([answer.status, fields(answer)[0]?.[0]], [422, field], JSON.stringify([body, answer.body]));
  }
  const plain = await api("POST", "/agents/refused/runs", { input: { content: "Write one.md" }, max_cost_usd: 0.05 });
  await follow(api, plain.body.run_id, SETTLED);
  const unsplit = await api("PATCH", `/runs/${plain.body.run_id}`, { move: good });
  assert.deepEqual([unsplit.status, ...fields(unsplit)], [422, ["move", "not_allowed"]], JSON.stringify(unsplit.body));
  const run = (await api("GET", url)).body;
  assert.deepEqual([run.pending?.kind, run.cost.cap_usd, run.cost.limits], ["budget", CAP, LIMITS], "nothing moved");
});

test("two moves at once and a raise between them keep every dollar: the sum is the cap, whichever is written first", { timeout: 120_000 }, async (t) => {
  // The run pauses under a runner that then stops, so nothing below is taken until a runner starts again.
  const { api, data } = await serve(t, { faux: OUTPUT_PRICED, runner: false });
  const stopRunner = await startInProcessRunner(data, { faux: OUTPUT_PRICED });
  const runId = await pausedRun(api, "beside");
  await stopRunner();
  const move = mover(api, runId);
  const answers = await Promise.all([move("m-1", "daytona", 0.3), move("m-2", "daytona", 0.7), move("m-1", "daytona", 0.3)]);
  assert.deepEqual(answers.map((one) => [one.status, one.body.move?.state]), [[200, "pending"], [200, "pending"], [200, "pending"]], JSON.stringify(answers.map((one) => one.body)));
  // Not in force yet: the raise is built on the figures the run shows.
  assert.deepEqual(answers[0].body.limits, LIMITS);
  const raised = await api("PATCH", `/runs/${runId}`, { limits: { other_usd: 0.13, allowances: [allowance("daytona", 2.5)] } });
  assert.deepEqual([raised.status, raised.body.max_cost_usd], [200, 3.64], JSON.stringify(raised.body));
  assert.equal((await move("m-3", "e2b", 0.2)).status, 200);
  const stopAgain = await startInProcessRunner(data, { faux: OUTPUT_PRICED });
  try {
    await follow(api, runId, ENDED, { deadlineMs: 60_000 });
  } finally {
    await stopAgain();
  }
  const run = (await api("GET", `/runs/${runId}`)).body;
  const expected = { time_usd: 0.01, other_usd: 1.33, allowances: [allowance("daytona", 1.5), allowance("e2b", 0.8)] };
  assert.deepEqual([run.status, run.cost.cap_usd, run.cost.limits, sum(run.cost.limits)], ["completed", 3.64, expected, micros(3.64)], JSON.stringify(run.cost));
  // Three moves and a raise answered one pause: the run is told once.
  const rows = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  assert.equal(rows.filter((row) => row.kind === "phase" && /continue the task/.test(row.summary)).length, 1, JSON.stringify(rows));
});

test("a raise after a move is over the budgets as they stand, and loses nothing the move did", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t, { faux: OUTPUT_PRICED });
  // Too little for the step: it is taken, and the run pauses anew.
  const runId = await pausedRun(api, "after");
  const first = (await api("GET", `/runs/${runId}`)).body.pending;
  const move = mover(api, runId);
  const firstPause = (await move("m-1", "e2b", 0.01)).body.message_id;
  assert.ok(firstPause);
  assert.equal((await settledMove(move, "m-1", "e2b", 0.01)).move.state, "taken");
  for (const from = Date.now(); ; await sleep(50)) {
    const { pending } = (await api("GET", `/runs/${runId}`)).body;
    if (pending?.kind === "budget" && pending.allowance.pool_left_usd > first.allowance.pool_left_usd) break;
    assert.ok(Date.now() - from < 30_000, `paused anew: ${JSON.stringify(pending)}`);
  }
  const lower = await api("PATCH", `/runs/${runId}`, { limits: { other_usd: 0.035 } });
  assert.deepEqual([lower.status, ...fields(lower)], [422, ["limits.other_usd", "invalid"]], "0.04 stands: a raise only rises");
  const raised = await api("PATCH", `/runs/${runId}`, { limits: { allowances: [allowance("e2b", 1.5)] } });
  const expected = { time_usd: 0.01, other_usd: 0.04, allowances: [allowance("daytona", 2), allowance("e2b", 1.5)] };
  assert.deepEqual([raised.status, raised.body.limits, raised.body.max_cost_usd], [200, expected, 3.55], JSON.stringify(raised.body));
  assert.equal(raised.body.resumed, true);
  assert.notEqual(raised.body.message_id, firstPause, "each pause has its own follow-up id");
  assert.equal((await settledMove(move, "m-2", "daytona", 1)).move.state, "taken");
  await follow(api, runId, ENDED, { deadlineMs: 60_000 });
  const { cost } = (await api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([cost.cap_usd, cost.limits], [3.55, { time_usd: 0.01, other_usd: 1.04, allowances: [allowance("daytona", 1), allowance("e2b", 1.5)] }]);
});

test("a stop wins: a move not taken before it is refused, and none is written after it", { timeout: 120_000 }, async (t) => {
  const { api, data } = await serve(t, { faux: OUTPUT_PRICED, runner: false });
  const stopRunner = await startInProcessRunner(data, { faux: OUTPUT_PRICED });
  const runId = await pausedRun(api, "stopped");
  await stopRunner();
  const move = mover(api, runId);
  assert.equal((await move("m-1", "daytona", 0.5)).body.move.state, "pending");
  const stop = await api("POST", `/runs/${runId}/cancel`, {});
  assert.ok(stop.status < 300, JSON.stringify(stop.body));
  const late = await move("m-2", "daytona", 0.5);
  assert.deepEqual([late.status, late.body.error?.code], [409, "not_continuable"], JSON.stringify(late.body));
  const stopAgain = await startInProcessRunner(data, { faux: OUTPUT_PRICED });
  try {
    const { move: ended, limits, max_cost_usd: capUsd } = await settledMove(move, "m-1", "daytona", 0.5);
    assert.deepEqual([ended.state, ended.reason, limits, capUsd], ["refused", "run_ended", LIMITS, CAP]);
  } finally {
    await stopAgain();
  }
  assert.equal((await api("GET", `/runs/${runId}`)).body.status, "cancelled");
});

const parkRule = (capUsd) => ({ capUsd, park: (refusal, capNow = capUsd) => cap.parkOf(refusal, capNow), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf });
const moveRow = (server, id, from, usd) => import("../dist/runner/commands.js").then(({ sendCommand }) => sendCommand(server, "run-1", { kind: "move", body: { id, from, usd } }));
const settledRow = async (server, id) => {
  for (const from = Date.now(); Date.now() - from < 10_000; await sleep(20)) {
    const row = (await server.commands("run-1", id - 1)).find((one) => one.id === id);
    if (row.takenAt !== null) return row;
  }
  throw new Error(`command ${id} was not settled`);
};

test("a move never leaves an allowance below what it has spent and holds, to the micro-dollar, and a step refused for room fits once one is taken", { timeout: 60_000 }, async (t) => {
  const { paidStep } = await import("../dist/paid-calls.js");
  const script = [{ call: "lookup" }, { say: "done" }];
  // parallel holds $0.40 and has spent $0.25 of its $1; the lookup's own provider has none, and the shared budget $0.10.
  const LAUNCH = 2.1;
  const allowances = () => [allowance("parallel", 1), allowance("anthropic", 1)];
  let server;
  const seen = {};
  const specOf = (sent) => async (claim, run) => {
    const lookup = {
      name: "lookup",
      replaySafe: false,
      run: async () => {
        const { paid } = run.ledger;
        await paid.admit({ id: "spent", name: "search", holdUsd: 0.25, basis: "one search", chargedBy: "parallel" });
        await paid.settle("spent", 0.25);
        await paid.admit({ id: "held", name: "search", holdUsd: 0.4, basis: "one search", chargedBy: "parallel", hold: true });
        const settle = async (...move) => settledRow(server, (await moveRow(server, ...move)).id);
        seen.over = await settle("m-1", "parallel", 0.350001);
        seen.none = await settle("m-2", "exa", 0.1);
        const fee = { name: "lookup", holdUsd: 0.45, basis: "one lookup", by: "daytona" };
        const refused = await paidStep(paid, "lookup", fee, async () => assert.fail("sent"), () => 0.45, run.ledger.pause);
        assert.match(refused.refused, /budget can't cover/);
        seen.exact = await settle("m-3", "parallel", 0.35);
        seen.after = await settle("m-4", "parallel", 0.000001);
        await paid.settle("held", 0.4);
        return "looked up";
      },
    };
    return piAdapterSpec({ script, tools: { lookup }, hooks: quiet }, { fetch: scriptedOrigin(script, sent) })(claim, run);
  };
  const { row, sent, store } = await capRun(t, {
    script, specOf, during: async (opened) => { server = opened; }, cap: parkRule(LAUNCH),
    runCap: { capUsd: () => LAUNCH, modelOf: () => ({ ...SONNET, chargedBy: "anthropic" }), allowances },
  });
  assert.match(seen.over.refused ?? "", /below what it has spent and holds/, JSON.stringify(seen.over));
  assert.match(seen.none.refused ?? "", /no allowance/, JSON.stringify(seen.none));
  assert.equal(seen.exact.refused, null, "all of what is free is moved");
  assert.match(seen.after.refused ?? "", /below what it has spent and holds/, "not one micro-dollar more");
  // The paid call refused for room fits the moved budget, so the run never pauses for it.
  assert.deepEqual([row.state, sent.length, (await rootEntries(store, "agentrun.budget")).length], ["ended", 2, 0], JSON.stringify(row));
  const [entry, ...more] = await rootEntries(store, "agentrun.raise");
  assert.equal(more.length, 0);
  assert.deepEqual([entry.capUsd, entry.allowances, entry.moves], [LAUNCH, [allowance("parallel", 0.65), allowance("anthropic", 1)], [{ id: "m-3", from: "parallel", usd: 0.35 }]]);
});

test("a claim lost as a move is taken leaves the move whole or not at all: the next claim goes on with it once", { timeout: 60_000 }, async (t) => {
  const script = [{ say: "done" }];
  const LAUNCH = 1.0001;
  let server;
  let lost = 0;
  const { row, sent, store } = await capRun(t, {
    script, cap: parkRule(LAUNCH),
    runCap: { capUsd: () => LAUNCH, modelOf: () => ({ ...SONNET, chargedBy: "anthropic" }), allowances: () => [allowance("anthropic", 0.0001), allowance("openai", 1)] },
    // The first commit that would take it fails, as a store lost mid-write does.
    journalOf: (journal) => new Proxy(journal, {
      get(target, name) {
        const value = target[name];
        if (typeof value !== "function") return value;
        return (...args) => {
          if (lost === 0 && JSON.stringify(args, (_key, one) => (typeof one === "bigint" ? String(one) : one))?.includes('"moves"')) {
            lost += 1;
            throw new Error("the store went away");
          }
          return value.apply(target, args);
        };
      },
    }),
    during: async (opened) => {
      server = opened;
      for (const from = Date.now(); (await server.runs.get("run-1")).state !== "parked"; await sleep(20)) assert.ok(Date.now() - from < 15_000, "paused");
      const { id } = await moveRow(server, "m-1", "openai", 1);
      await settledRow(server, id);
      for (const from = Date.now(); (await server.runs.get("run-1")).state !== "ended"; await sleep(20)) assert.ok(Date.now() - from < 15_000, JSON.stringify(await server.runs.get("run-1")));
    },
  });
  void row;
  assert.equal(lost, 1, "the first write was lost");
  assert.equal((await server.runs.get("run-1")).state, "ended");
  assert.equal(sent.length, 1, "one request, once there was room");
  assert.equal(JSON.stringify(sent[0]).split("has room again").length - 1, 1, "told once, in the move's words");
  assert.ok(!JSON.stringify(sent[0]).includes("cap was raised"));
  const raises = await rootEntries(store, "agentrun.raise");
  assert.equal(raises.length, 1, `one effect: ${JSON.stringify(raises)}`);
  // An allowance moved whole stays none: the launch's never comes back.
  const { allowancesNowOf, capNowOf } = await import("../dist/runner/journal-kinds.js");
  const entries = raises.map((data) => ({ kind: "agentrun.raise", data }));
  assert.equal(capNowOf(LAUNCH, entries), LAUNCH);
  assert.deepEqual(allowancesNowOf(entries), [allowance("anthropic", 0.0001), allowance("openai", 0)]);
});

test("a refused move leaves the run at the same pause, with nothing told; one taken after it goes on, told once", { timeout: 60_000 }, async (t) => {
  const LAUNCH = 1.0001;
  let server;
  const { sent, store } = await capRun(t, {
    script: [{ say: "done" }], cap: parkRule(LAUNCH),
    runCap: { capUsd: () => LAUNCH, modelOf: () => ({ ...SONNET, chargedBy: "anthropic" }), allowances: () => [allowance("anthropic", 0.0001), allowance("openai", 1)] },
    during: async (opened) => {
      server = opened;
      const resting = async (state) => {
        for (const from = Date.now(); ; await sleep(20)) {
          const row = await server.runs.get("run-1");
          if (row.state === state && row.runner === null) return row;
          assert.ok(Date.now() - from < 15_000, JSON.stringify(row));
        }
      };
      const before = await resting("parked");
      const refused = await settledRow(server, (await moveRow(server, "m-1", "parallel", 0.5)).id);
      assert.match(refused.refused ?? "", /no allowance/);
      const after = await resting("parked");
      assert.equal(after.summary, before.summary);
      const taken = await settledRow(server, (await moveRow(server, "m-2", "openai", 1)).id);
      assert.equal(taken.refused, null);
      await resting("ended");
    },
  });
  assert.equal((await rootEntries(store, "agentrun.budget")).length, 1, "one pause, never written anew");
  assert.deepEqual(sent.map((body) => JSON.stringify(body).split("has room again").length - 1), [1]);
});
