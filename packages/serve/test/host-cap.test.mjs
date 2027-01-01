// A run's cap in its host's own dollars (host_cap, hostcap/1): who may send it, what it must be, that no read answers it,
// that the run's own cap and cost are the same with and without it, and the cap and rate that stand after raises.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { centsDown, centsUp, hostCapOf, moneyOf, raisedWords, refusalMoney } from "../dist/host-cap.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { turnPolicy } from "../dist/runner/turn-limits.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, serve } from "./support.mjs";

const raise = (capUsd, host_cap, refused = null) => ({ kind: "raise", body: { capUsd, ...(host_cap ? { host_cap } : {}) }, refused });

test("the cap and the rate that stand: the newest cap named, the highest rate sent", () => {
  const launch = { maxCostUsd: 6, hostCap: { usd: 12, rate: 2 } };
  assert.deepEqual(moneyOf(launch, []), { most: 12, rate: 2, host: true });
  assert.deepEqual(moneyOf(launch, [raise(11, { usd: 20, rate: 1.5 })]), { most: 20, rate: 2, host: true }, "the rate never falls");
  assert.deepEqual(moneyOf(launch, [raise(9, { usd: 20, rate: 3 }), raise(10)]), { most: 20, rate: 3, host: true, may: 30 }, "one without it leaves the last, and says what the run's own cap comes to");
  assert.deepEqual(moneyOf(launch, [raise(10), raise(11, { usd: 21, rate: 2 })]), { most: 21, rate: 2, host: true });
  assert.deepEqual(moneyOf(launch, [raise(9, { usd: 20, rate: 3 }, "refused")]), { most: 12, rate: 2, host: true });
  assert.deepEqual(moneyOf({ maxCostUsd: 1, hostCap: { usd: "none", rate: 2 } }, [raise(3)]), { rate: 2, host: true, may: 6 }, "a cap that grows is not told as one");
  assert.deepEqual(moneyOf({ maxCostUsd: 1 }, []), { most: 1, rate: 1 });
  assert.deepEqual(moneyOf({ maxCostUsd: 1 }, [raise(3)]), { most: 3, rate: 1 });
  const lower = { kind: "steer", body: { cap_fence: true, max_cost_usd: 2 }, refused: null };
  assert.deepEqual(moneyOf({ maxCostUsd: 5 }, [lower]), { most: 2, rate: 1 }, "a message lowered it");
  assert.deepEqual(moneyOf(launch, [lower]), { most: 4, rate: 2, host: true });
  assert.deepEqual(moneyOf(launch, [raise(10), lower]), { most: 4, rate: 2, host: true, may: 4 });
  assert.deepEqual(moneyOf({ maxCostUsd: 12, limits: { timeUsd: 0, otherUsd: 12, allowances: [], rates: { anthropic: 2, fal: 1.5 } } }, []), { most: 12, rate: 2 }, "limits.rates: spending counts in the cap's dollars");
  assert.deepEqual(moneyOf(undefined, []), { rate: 1 });
});

test("a second message counts both turns against the raised whole-run cap in the host's dollars", async (t) => {
  // The first message spent $0.50 here. The raised $3 covers both messages in the host's dollars.
  const launch = { maxCostUsd: 0.5, hostCap: { usd: 1, rate: 2 } };
  const commands = [{ kind: "steer", body: { text: "Continue." } }, { ...raise(1.5, { usd: 3, rate: 2 }), takenAt: 1 }];
  const { most, rate } = moneyOf(launch, commands);
  assert.deepEqual([most, rate], [3, 2]);
  const turn = { turnId: "second", baselineSequence: 1, guardUsd: 1000, earlierUsd: 0.5, spentUsd: 0.75, earlierHeldUsd: 0, heldUsd: 0 };
  const settings = { get: async () => ({ epoch: 2, settled: 0, open: {} }) };
  const ledger = runnerLedger({ settings, commands: async () => commands }, { runId: "run", epoch: 2 },
    launch.maxCostUsd, undefined, undefined, async () => turn).over(undefined);
  await assert.rejects(ledger.admit({ id: "step", name: "search", holdUsd: 0.5, basis: "quote" }), (error) => {
    assert.equal(error.code, "spend_cap_reached");
    const { pending, words } = turnPolicy(launch, {}).park(error, 1.5);
    assert.deepEqual([pending.cap_usd, pending.spent_usd, pending.needs_usd, pending.least_cap_usd], [1.5, 1.25, 0.5, 1.75]);
    assert.equal(words, "Not sent: this run has spent $2.50 of its $3 cap, and the next step, search, could cost up to $1 (quote). Raise the cap to at least $3.50 to continue.");
    assert.equal(3.50 / rate, pending.least_cap_usd);
    return true;
  });
});

test("cents: what is spent never counts for less, what is left never for more", () => {
  for (const rate of [1, 1.05, 1.2, 1.37, 2]) for (let cent = 1; cent <= 2_000; cent += 7) {
    const spent = centsUp((cent / 100 / rate) * rate);
    assert.equal(spent, cent / 100, `${cent} at ${rate}`);
    const left = centsDown(20 - spent);
    assert.equal(left, (2_000 - cent) / 100);
  }
  assert.deepEqual([centsUp(1.001), centsDown(1.009)], [1.01, 1]);
});

test("the launch keeps it and reads it back; a raised run's follow-up names no sum once its start or a raise said it", async () => {
  const base = { input: { content: "hi" }, title: "hi", place: { mode: "runner" }, maxCostUsd: 6 };
  const kept = readLaunchBody(launchBody({ ...base, hostCap: { usd: 12, rate: 2 } }));
  assert.deepEqual(kept.hostCap, { usd: 12, rate: 2 });
  const words = async (launch, ...raises) => (await raisedWords(launch, async () => raises)(9)).text;
  const plain = readLaunchBody(launchBody(base));
  assert.equal(await words(kept, raise(9)), "The cap was raised; continue the task.");
  assert.equal(await words(plain, raise(9, { usd: 18, rate: 2 })), "The cap was raised; continue the task.", "a raise is the first to say it");
  assert.equal(await words(plain, raise(8, { usd: 16, rate: 2 }, "refused"), raise(9)), "The cap was raised to $9; continue the task.");
  for (const bad of [null, 2, {}, { usd: 12 }, { rate: 2 }, { usd: null, rate: 2 }, { usd: 0, rate: 2 }, { usd: 12, rate: 0.99 }, { usd: 12, rate: Infinity }, { usd: NaN, rate: 2 }, { usd: 12, rate: 2, more: 1 }]) assert.equal(hostCapOf(bad), undefined, JSON.stringify(bad));
});

test("a start and a raise take it from the host alone, checked; no read answers it, and the run's own cap and cost are as without it", { timeout: 180_000 }, async (t) => {
  await serverStoreOnTarget();
  const server = await serve(t);
  const { api } = server;
  assert.equal((await api("POST", "/agents", agent("asks", { tools: ["ask_person"] }))).status, 201);
  assert.equal((await api("GET", "/capabilities")).body.budgets.host_cap, true);
  const start = (body, headers) => api("POST", "/agents/asks/runs", { input: { content: "hi" }, ...body }, headers);
  const host_cap = { usd: 12.34, rate: 1.7654321 };
  const refused = (answer, reason) => {
    assert.deepEqual([answer.status, answer.body.error?.fields?.map((f) => [f.field, f.reason])], [422, [["host_cap", reason]]], JSON.stringify(answer.body));
    assert.doesNotMatch(JSON.stringify(answer.body), /1\.7654321|12\.34/);
  };
  refused(await start({ max_cost_usd: 6, host_cap: { ...host_cap, rate: 0.5 } }), "wrong_type");
  refused(await start({ max_cost_usd: 6, host_cap: { rate: 1.7654321 } }), "wrong_type");
  refused(await start({ host_cap }), "not_allowed");
  refused(await start({ host_cap, limits: { time_usd: 1, other_usd: 5, rates: { anthropic: 2 } } }), "not_allowed");

  const runs = [];
  for (const body of [{ max_cost_usd: 6 }, { max_cost_usd: 6, host_cap }]) {
    const made = await start(body);
    assert.ok(made.status < 300, JSON.stringify(made.body));
    await follow(api, made.body.run_id, ["completed"], { deadlineMs: 60_000 });
    runs.push(made.body.run_id);
  }
  const [without, withIt] = await Promise.all(runs.map(async (id) => (await api("GET", `/runs/${id}`)).body));
  assert.deepEqual(withIt.cost, without.cost, "its cap and its cost");
  const reads = await Promise.all(["", "/timeline", "/usage"].map((path) => api("GET", `/runs/${runs[1]}${path}`)));
  for (const read of [...reads, await api("GET", "/runs")]) {
    assert.equal(read.status, 200);
    assert.doesNotMatch(JSON.stringify(read.body), /host_cap|hostCap|1\.7654321|12\.34/);
  }
});

test("neither figure is in a run's environment or its files", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const [model, seen, data] = [join(dir, "model.mjs"), join(dir, "env.json"), join(dir, "agents")];
  // The model runs in the run's own process, which is handed all that its tools may be.
  writeFileSync(model, `import { writeFileSync } from "node:fs";\nexport default async (context, faux) => (writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env)), faux.message("Done."));\n`);
  const { api } = await serve(t, { data, faux: model, childRuns: {} });
  assert.equal((await api("POST", "/agents", agent("looks"))).status, 201);
  const run = await api("POST", "/agents/looks/runs", { input: { content: "hi" }, max_cost_usd: 6, host_cap: { usd: 12.34, rate: 1.7654321 } });
  assert.ok(run.status < 300, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"], { deadlineMs: 120_000 });
  const told = /1\.7654321|12\.34|host_cap/i;
  assert.match(readFileSync(seen, "utf8"), /PATH/);
  assert.doesNotMatch(readFileSync(seen, "utf8"), told);
  // The store alone holds them.
  const files = readdirSync(data, { recursive: true, withFileTypes: true }).filter((file) => file.isFile() && !/^store\.sqlite/.test(file.name));
  assert.deepEqual(files.filter((file) => told.test(readFileSync(join(file.parentPath, file.name), "utf8"))).map((file) => file.name), []);
});

test("a raise takes it beside a cap or budgets, and a raise sent twice counts once", { timeout: 60_000 }, async (t) => {
  await serverStoreOnTarget();
  const server = await serve(t, { runner: false });
  const { api } = server;
  assert.equal((await api("POST", "/agents", agent("raised"))).status, 201);
  const start = async (body) => (await api("POST", "/agents/raised/runs", { input: { content: "hi" }, ...body })).body.run_id;
  const raises = async (id) => (await server.store.commands(id, 0)).filter(({ kind }) => kind === "raise").map(({ body }) => body);
  const run = await start({ max_cost_usd: 6, host_cap: { usd: 12, rate: 2 } });
  const body = { max_cost_usd: 11, host_cap: { usd: 20, rate: 1.5 } };
  for (let n = 0; n < 2; n++) {
    const answer = await api("PATCH", `/runs/${run}`, body);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.doesNotMatch(JSON.stringify(answer.body), /host_cap|"rate"/);
  }
  // Sent again before a runner took the first, it stands twice and counts once.
  const kept = await raises(run);
  for (const one of kept) assert.deepEqual(one, { capUsd: 11, host_cap: { usd: 20, rate: 1.5 } });
  assert.deepEqual(moneyOf({ maxCostUsd: 6, hostCap: { usd: 12, rate: 2 } }, kept.map((one) => raise(one.capUsd, one.host_cap))), { most: 20, rate: 2, host: true });
  assert.equal((await api("PATCH", `/runs/${run}`, { max_cost_usd: 12, host_cap: { usd: 21, rate: 0 } })).status, 422);
  const split = await start({ limits: { time_usd: 1, other_usd: 5 }, host_cap: { usd: 12, rate: 2 } });
  const more = await api("PATCH", `/runs/${split}`, { limits: { other_usd: 9 }, host_cap: { usd: 20, rate: 2 } });
  assert.equal(more.status, 200, JSON.stringify(more.body));
  assert.deepEqual((await raises(split)).map(({ capUsd, host_cap }) => [capUsd, host_cap]), [[10, { usd: 20, rate: 2 }]]);
  const rated = await start({ limits: { time_usd: 1, other_usd: 5, rates: { anthropic: 2 } } });
  assert.equal((await api("PATCH", `/runs/${rated}`, { limits: { other_usd: 9 }, host_cap: { usd: 20, rate: 2 } })).status, 422);
});

import { memorySessionStore } from "../../run-adapters/dist/testing.js";
import { runCap, TOOL_SESSION, parkOf } from "../../run-adapters/dist/kernel/cap/index.js";
import { unraisedOf } from "../dist/paid-calls.js";

const modelCode = "spend_cap_reached (out of budget): ";
const paidCode = "spend_cap_reached: ";
const noSum = "Not sent: the next step doesn't fit what this run may still spend.";
const hosted = { maxCostUsd: 0.5, hostCap: { usd: 1, rate: 2 } };
const step = (id, holdUsd) => ({ id, name: "search", holdUsd, basis: "quote" });

async function refusal(launch, commands = [], { cap = 0.5, paid = false, alone = false, held = 0, spent = 0.45, needs = 0.101, turnFigure } = {}) {
  const sessions = memorySessionStore();
  const run = runCap({
    sessions, capUsd: () => cap, spentUsd: () => spent, heldUsd: () => held, turnFigure: () => turnFigure,
    modelOf: () => ({ id: "m", api: "openai", price: { input: 1, output: 0 }, outputCeiling: 1024 }),
    refusalMoney: async () => moneyOf(launch, commands),
  });
  const tools = await run.tools(await sessions.open(TOOL_SESSION));
  if (alone) await tools.admit(step("open", 0.011));
  if (paid) return tools.admit(step("next", needs)).catch(error => error);
  const answer = await run.before({ key: "chat", turn: 1, model: "m", inputTokensMax: Math.round(needs * 1e6), outputTokensAsked: 1024 });
  return { message: answer.refuse, figures: answer.figures, forGood: answer.forGood };
}

// Of the $0.45 spent, $0.20 preceded this turn. At $0.30 the turn and run have the same room left.
for (const [kind, usd, hostUsd, shown] of [
  ["before the run cap", 0.28, 1, "$0.56"],
  ["tied with the run cap", 0.30, 1, "$0.60"],
  ["without a named host cap", 0.28, "none", "$0.56"],
]) test("a turn pause " + kind + " names only the turn in host dollars", async () => {
  const options = { turnFigure: { usd, fromUsd: 0.2 } };
  const plain = await refusal(undefined, [], options);
  const converted = await refusal({ maxCostUsd: 0.5, hostCap: { usd: hostUsd, rate: 2 } }, [], options);
  const pause = parkOf(converted, 0.5);
  assert.equal(pause.outcome, "parked");
  assert.equal(pause.pending.limit, "turn");
  assert.deepEqual(converted.figures, plain.figures);
  assert.deepEqual(pause.pending, parkOf(plain, 0.5).pending);
  assert.equal(pause.words, `Not sent: this turn has spent $0.50 of the ${shown} it may cost, and the next step needs at least $0.21. Send a message to go on; a figure for its turn of at least $0.22 sends this step.`);
});

test("a turn pause quotes paid steps and outstanding holds in host dollars", async () => {
  const turnFigure = { usd: 0.28, fromUsd: 0.2 };
  const paid = await refusal(hosted, [], { turnFigure, paid: true });
  assert.equal(paid.message, paidCode + "Not sent: this turn has spent $0.50 of the $0.56 it may cost, and the next step, search, could cost up to $0.21 (quote). Send a message to go on; a figure for its turn of at least $0.22 sends this step.");
  assert.match(unraisedOf(paid), /search could cost up to \$0\.21 .*more than this turn has left/);
  const alone = await refusal(hosted, [], { turnFigure, alone: true });
  assert.equal(alone.message, modelCode + "Not sent: this turn has spent $0.50 of the $0.56 it may cost and is holding $0.03 for steps still running, and the next step needs at least $0.21, more than it leaves even once the steps still running settle. Send a message to go on; a figure for its turn of at least $0.22 sends this step.");
});

test("a turn pause quotes no amounts when the host rate cannot be read", async () => {
  const cap = runCap({
    sessions: memorySessionStore(), modelOf, capUsd: () => 0.5, turnFigure: () => ({ usd: 0.05, fromUsd: 0 }),
    refusalMoney: refusalMoney(hosted, { commands: async () => { throw new Error("command history unavailable"); } }, "run"),
  });
  const answer = await cap.before(ask);
  assert.equal(answer.figures.limit, "turn");
  assert.equal(answer.refuse, modelCode + noSum);
});

for (const [kind, options, plain, host] of [
  ["room", { held: 0.011 },
    modelCode + "Not sent: this run has spent $0.45 and holds $0.01 for steps still running, of its $0.50 cap, and the next step needs at least $0.11. Raise the cap to at least $0.57 to continue.",
    modelCode + "Not sent: this run has spent $0.90 and holds $0.03 for steps still running, of its $1 cap, and the next step needs at least $0.21. Raise the cap to at least $1.14 to continue."],
  ["alone", { alone: true },
    modelCode + "Not sent: this run has spent $0.45 of its $0.50 cap and is holding $0.01 for steps still running; the next step needs at least $0.11, more than the cap leaves even once the steps still running settle. Raise the cap to at least $0.56 to continue.",
    modelCode + "Not sent: this run has spent $0.90 of its $1 cap and is holding $0.03 for steps still running; the next step needs at least $0.21, more than the cap leaves even once the steps still running settle. Raise the cap to at least $1.12 to continue."],
  ["paid", { paid: true },
    paidCode + "Not sent: this run has spent $0.45 of its $0.50 cap, and the next step, search, could cost up to $0.101 (quote). Raise the cap to at least $0.56 to continue.",
    paidCode + "Not sent: this run has spent $0.90 of its $1 cap, and the next step, search, could cost up to $0.21 (quote). Raise the cap to at least $1.12 to continue."],
  ["never raised", { paid: true },
    paidCode + "Not sent: search could cost up to $0.101 (quote), more than this run has left for it. Nothing was sent or charged, and this run's budget will not be raised: go on without search.",
    paidCode + "Not sent: search could cost up to $0.21 (quote), more than this run has left for it. Nothing was sent or charged, and this run's budget will not be raised: go on without search."],
]) {
  const words = error => kind === "never raised" ? unraisedOf(error) : error.message;
  test(kind + " keeps the plain refusal and every server figure", async () => {
    const ordinary = await refusal(undefined, [], options);
    const converted = await refusal(hosted, [], options);
    assert.equal(words(ordinary), plain);
    assert.deepEqual(converted.figures, ordinary.figures);
    assert.deepEqual(parkOf(converted, 0.5).pending, parkOf(ordinary, 0.5).pending);
  });
  test(kind + " names host amounts and rounds up", async () => {
    assert.equal(words(await refusal(hosted, [], options)), host);
  });
  test(kind + " with no host sum names no amount or raise", async () => {
    assert.equal(words(await refusal({ hostCap: { usd: "none", rate: 2 } }, [], options)), (options.paid ? paidCode : modelCode) + noSum);
  });
}

for (const [kind, launch, commands, expected] of [
  ["new host cap and rate", hosted, [raise(1, { usd: 3, rate: 3 })], "Not sent: this run has spent $2.70 of its $3 cap, and the next step needs at least $0.61. Raise the cap to at least $3.33 to continue."],
  ["lower cap", { hostCap: { usd: 6, rate: 2 } }, [{ kind: "steer", body: { cap_fence: true, max_cost_usd: 1 } }], "Not sent: this run has spent $1.80 of its $2 cap, and the next step needs at least $0.41. Raise the cap to at least $2.22 to continue."],
  ["raise without a host amount counts the larger cap", hosted, [raise(1)], "Not sent: this run has spent $1.80 of its $2 cap, and the next step needs at least $0.41. Raise the cap to at least $2.22 to continue."],
  ["raise no higher than the named cap", { hostCap: { usd: 2.22, rate: 2 } }, [raise(1)], noSum],
  ["no host sum even after a raise", { hostCap: { usd: "none", rate: 2 } }, [raise(1)], noSum],
  ["fractional cent raise", { hostCap: { usd: 1.3, rate: 1.3 } }, [], "Not sent: this run has spent $1.17 of its $1.30 cap, and the next step needs at least $0.27. Raise the cap to at least $1.45 to continue."],
]) test(kind, async () => {
  const error = await refusal(launch, commands, { cap: 1, spent: 0.9, needs: 0.201 });
  assert.equal(error.figures.leastCapUsd, 1.11);
  assert.equal(error.message, modelCode + expected);
});

test("a run in its own process pauses in host dollars and resumes at the named raise", { timeout: 180_000 }, async t => {
  const faux = new URL("./fixtures/faux-output-priced.mjs", import.meta.url).pathname;
  await serverStoreOnTarget();
  const { api } = await serve(t, { faux, childRuns: {} });
  assert.equal((await api("POST", "/agents", agent("words"))).status, 201);
  const { run_id } = (await api("POST", "/agents/words/runs", { input: { content: "Write one.md" }, max_cost_usd: 0.05, host_cap: { usd: 0.1, rate: 2 } })).body;
  await follow(api, run_id, ["input_required"], { deadlineMs: 60000 });
  const { pending } = (await api("GET", `/runs/${run_id}`)).body;
  assert.deepEqual([pending.cap_usd, pending.spent_usd, pending.needs_usd, pending.least_cap_usd], [0.05, 0, 0.1024, 0.11]);
  assert.equal(pending.said, "Not sent: the next step needs at least $0.21, and this run's cap is $0.10. Raise the cap to at least $0.22 to continue.");
  const usd = Number(/Raise the cap to at least \$([\d.]+)/.exec(pending.said)[1]);
  const raised = await api("PATCH", `/runs/${run_id}`, { max_cost_usd: usd / 2, host_cap: { usd, rate: 2 } });
  assert.equal(raised.body.resumed, true);
  await follow(api, run_id, ["completed"], { deadlineMs: 60000 });
});

const ask = { key: "chat", turn: 1, model: "m", inputTokensMax: 100_000, outputTokensAsked: 1024 };
const modelOf = () => ({ id: "m", api: "openai", chargedBy: "provider", price: { input: 1, output: 0 }, outputCeiling: 1024 });

for (const launch of [hosted, { maxCostUsd: 0.5 }]) {
  test("a failed command read keeps a paid call unsent and its pause intact " + (launch.hostCap ? "with a host cap" : "before the first host cap"), async () => {
    let reads = 0;
    const store = { commands: async () => {
      if (++reads === 1) throw new Error("command history unavailable");
      return [];
    } };
    const sessions = memorySessionStore();
    const cap = runCap({ sessions, capUsd: () => 0.5, spentUsd: () => 0.45, modelOf, refusalMoney: refusalMoney(launch, store, "run") });
    const tools = await cap.tools(await sessions.open(TOOL_SESSION));
    const refused = async id => {
      const error = await tools.admit(step(id, 0.101)).catch(error => error);
      assert.equal(error.code, "spend_cap_reached");
      assert.equal(error.forGood, false);
      const pause = parkOf(error, 0.5);
      assert.equal(pause.outcome, "parked");
      return { error, pause };
    };
    const first = await refused("first");
    assert.equal(first.error.message, paidCode + noSum);
    assert.equal(unraisedOf(first.error), paidCode + noSum);
    assert.equal(first.pause.words, noSum);
    const second = await refused("second");
    assert.match(second.pause.words, launch.hostCap ? /at least \$1\.12/ : /at least \$0\.56/);
    assert.deepEqual(first.pause.pending, second.pause.pending);
    assert.equal(first.pause.pending.least_cap_usd, 0.56);
    assert.equal(reads, 2);
    assert.deepEqual(await sessions.read(TOOL_SESSION), [], "no request or booking");
  });
}

test("a failed command read at a model refusal leaves the step unsent and the same pause figures", async () => {
  let reads = 0;
  const store = { commands: async () => {
    if (++reads === 1) throw new Error("command history unavailable");
    return [raise(0.5, hosted.hostCap)];
  } };
  const cap = runCap({
    sessions: memorySessionStore(), modelOf, capUsd: () => 0.5,
    refusalMoney: refusalMoney({ maxCostUsd: 0.3 }, store, "run"),
    turnBudget: async () => ({ guardUsd: 1, spentUsd: 0.45, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0,
      reserve: () => assert.fail("a refused request never reaches reservation") }),
  });
  const pause = async turn => {
    const answer = await cap.before({ ...ask, turn });
    assert.equal(answer.code, "spend_cap_reached");
    assert.equal(answer.forGood, false);
    return parkOf({ ...answer, message: answer.refuse }, 0.5);
  };
  const first = await pause(1);
  assert.equal(first.outcome, "parked");
  assert.equal(first.words, noSum);
  const next = await pause(2);
  assert.match(next.words, /at least \$1\.10/);
  assert.equal(first.pending.least_cap_usd, 0.55);
  assert.deepEqual(first.pending, next.pending);
});

for (const [kind, options, launch] of [
  ["turn guard", { capUsd: () => undefined, turnBudget: async () => ({ guardUsd: 0.5, spentUsd: 0.45, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 }) }, { hostCap: { usd: "none", rate: 2 } }],
  ["provider allowance", { capUsd: () => 0.5, allowances: () => [{ provider: "provider", usd: 0.05 }, { provider: "other", usd: 0.45 }] }, hosted],
]) test(kind + " keeps its limit, finality and figures in host wording", async () => {
  const judge = view => runCap({ sessions: memorySessionStore(), modelOf, ...options, refusalMoney: async () => moneyOf(view, []) }).before(ask);
  const plain = await judge(undefined);
  const converted = await judge(launch);
  assert.deepEqual([plain.code, plain.limit, plain.forGood], ["spend_cap_reached", "usd", false]);
  assert.deepEqual([converted.code, converted.limit, converted.forGood], [plain.code, plain.limit, plain.forGood]);
  assert.deepEqual(converted.figures, plain.figures);
  if (kind === "provider allowance") assert.equal(plain.figures.allowance.provider, "provider");
});

test("a final model budget refusal keeps its verdict and omits both sums after a host raise", async () => {
  const judge = commands => runCap({
    sessions: memorySessionStore(), modelOf, capUsd: () => 0.5, modelKeyUsd: () => 0.05,
    refusalMoney: refusalMoney({ maxCostUsd: 0.25 }, { commands: async () => commands }, "run"),
  }).before(ask);
  const plain = await judge([raise(0.5)]);
  assert.equal(plain.refuse, "The run's budget for model requests ($0.05) has $0.05 left, less than one more request on m needs, and raising the run's cap does not add to it.");
  assert.deepEqual([plain.code, plain.limit, plain.forGood, plain.figures], ["spend_cap_reached", "usd", true, undefined]);
  const converted = await judge([raise(0.5, hosted.hostCap)]);
  assert.deepEqual(converted, { ...plain, refuse: "The run's budget for model requests has less left than one more request on m needs, and raising the run's cap does not add to it." });
});
