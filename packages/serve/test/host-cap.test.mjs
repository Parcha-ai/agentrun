// A run's cap in its host's own dollars (host_cap, hostcap/1): who may send it, what it must be, that no read answers it,
// that the run's own cap and cost are the same with and without it, and the cap and rate that stand after raises.
import "./store-helpers.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { centsDown, centsUp, hostCapOf, moneyOf, raisedWords } from "../dist/host-cap.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";

const raise = (capUsd, host_cap, refused = null) => ({ kind: "raise", body: { capUsd, ...(host_cap ? { host_cap } : {}) }, refused });

test("the cap and the rate that stand: the newest cap named, the highest rate sent", () => {
  const launch = { maxCostUsd: 6, hostCap: { usd: 12, rate: 2 } };
  assert.deepEqual(moneyOf(launch, []), { most: 12, rate: 2, host: true });
  assert.deepEqual(moneyOf(launch, [raise(11, { usd: 20, rate: 1.5 })]), { most: 20, rate: 2, host: true }, "the rate never falls");
  assert.deepEqual(moneyOf(launch, [raise(9, { usd: 20, rate: 3 }), raise(10)]), { most: 20, rate: 3, host: true }, "one without it leaves the last");
  assert.deepEqual(moneyOf(launch, [raise(9, { usd: 20, rate: 3 }, "refused")]), { most: 12, rate: 2, host: true });
  assert.deepEqual(moneyOf({ maxCostUsd: 1, hostCap: { usd: "none", rate: 2 } }, [raise(3)]), { rate: 2, host: true }, "a cap that grows is not told as one");
  assert.deepEqual(moneyOf({ maxCostUsd: 1 }, []), { most: 1, rate: 1 });
  assert.deepEqual(moneyOf({ maxCostUsd: 1 }, [raise(3)]), { most: 3, rate: 1 });
  const lower = { kind: "steer", body: { cap_fence: true, max_cost_usd: 2 }, refused: null };
  assert.deepEqual(moneyOf({ maxCostUsd: 5 }, [lower]), { most: 2, rate: 1 }, "a message lowered it");
  assert.deepEqual(moneyOf(launch, [lower]), { most: 4, rate: 2, host: true });
  assert.deepEqual(moneyOf({ maxCostUsd: 12, limits: { timeUsd: 0, otherUsd: 12, allowances: [], rates: { anthropic: 2, fal: 1.5 } } }, []), { most: 12, rate: 2 }, "limits.rates: spending counts in the cap's dollars");
  assert.deepEqual(moneyOf(undefined, []), { rate: 1 });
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

test("the launch keeps it and reads it back; a raised run's follow-up then names no sum", () => {
  const base = { input: { content: "hi" }, title: "hi", place: { mode: "runner" }, maxCostUsd: 6 };
  const kept = readLaunchBody(launchBody({ ...base, hostCap: { usd: 12, rate: 2 } }));
  assert.deepEqual(kept.hostCap, { usd: 12, rate: 2 });
  assert.equal(raisedWords(kept)(9).text, "The cap was raised; continue the task.");
  assert.equal(raisedWords(readLaunchBody(launchBody(base)))(9).text, "The cap was raised to $9; continue the task.");
  for (const bad of [null, 2, {}, { usd: 12 }, { rate: 2 }, { usd: null, rate: 2 }, { usd: 0, rate: 2 }, { usd: 12, rate: 0.99 }, { usd: 12, rate: Infinity }, { usd: NaN, rate: 2 }, { usd: 12, rate: 2, more: 1 }]) assert.equal(hostCapOf(bad), undefined, JSON.stringify(bad));
});

test("a start and a raise take it from the host alone, checked; no read answers it, and the run's own cap and cost are as without it", { timeout: 180_000 }, async (t) => {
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
  const called = await start({ max_cost_usd: 6, host_cap }, { "agentrun-caller": "someone" });
  assert.equal(called.status, 403, JSON.stringify(called.body));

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

test("a run's shell finds neither figure in its environment or its files", { timeout: 180_000 }, async (t) => {
  const log = join(await scratch(t), "answers.ndjson");
  withEnv(t, { AGENTRUN_TEST_TEAM_LOG: log });
  const { api } = await serve(t, { faux: new URL("./fixtures/faux-team.mjs", import.meta.url).pathname });
  assert.equal((await api("POST", "/agents", agent("looks", { tools: ["bash"] }))).status, 201);
  const command = "env; grep -rsE '1\\.7654321|12\\.34' . && echo FOUND; echo looked";
  const run = await api("POST", "/agents/looks/runs", { input: { content: `Calls ${JSON.stringify([["bash", { command }]])}` }, max_cost_usd: 6, host_cap: { usd: 12.34, rate: 1.7654321 } });
  assert.ok(run.status < 300, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"], { deadlineMs: 120_000 });
  const { said } = JSON.parse(readFileSync(log, "utf8").split("\n")[0]);
  assert.match(said, /PATH=[\s\S]*looked/, "the shell did look");
  assert.doesNotMatch(said, /FOUND|1\.7654321|12\.34|host_cap/i);
});

test("a raise takes it beside a cap or budgets, and a raise sent twice writes one", { timeout: 60_000 }, async (t) => {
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
  assert.deepEqual(await raises(run), [{ capUsd: 11, host_cap: { usd: 20, rate: 1.5 } }]);
  assert.equal((await api("PATCH", `/runs/${run}`, { max_cost_usd: 12, host_cap: { usd: 21, rate: 0 } })).status, 422);
  assert.equal((await api("PATCH", `/runs/${run}`, { max_cost_usd: 12, host_cap: { usd: 21, rate: 2 } }, { "agentrun-caller": "someone" })).status, 403);
  const split = await start({ limits: { time_usd: 1, other_usd: 5 }, host_cap: { usd: 12, rate: 2 } });
  const more = await api("PATCH", `/runs/${split}`, { limits: { other_usd: 9 }, host_cap: { usd: 20, rate: 2 } });
  assert.equal(more.status, 200, JSON.stringify(more.body));
  assert.deepEqual((await raises(split)).map(({ capUsd, host_cap }) => [capUsd, host_cap]), [[10, { usd: 20, rate: 2 }]]);
  const rated = await start({ limits: { time_usd: 1, other_usd: 5, rates: { anthropic: 2 } } });
  assert.equal((await api("PATCH", `/runs/${rated}`, { limits: { other_usd: 9 }, host_cap: { usd: 20, rate: 2 } })).status, 422);
});
