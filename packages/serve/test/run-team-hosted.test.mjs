// A team behind the launch hook (trigger-launch-hook.ts): what the host is handed of a lead's start and of a message, and
// what becomes of its answers. The hook's receiver here plays the host: it starts and delivers through the API.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { browserSendMeter, refusalWords, runnerSendDay } from "../dist/browser-sends.js";
import { teamCall } from "../dist/runner/team-rows.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { knownWorkerLimits, startRowId, TEAM_STOPPED } from "../dist/team.js";
import { endTeam } from "../dist/team-stop.js";
import { ensureTeamWake, teamWakeGoesOn, teamWakeId } from "../dist/team-workers.js";
import { OFF_BY_PERSON, REMOVED_BY_PERSON, WAKE_RESTS } from "../dist/run-wakes.js";
import { LAUNCH_HOOK_LATE_START_MS } from "../dist/trigger-launch-hook.js";
import { Triggers } from "../dist/triggers.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { openStore } from "../dist/store/index.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";
import { armed, fakeClock, hookServer, until } from "./trigger-support.mjs";

const FAUX_TEAM = new URL("./fixtures/faux-team.mjs", import.meta.url).pathname;
const answers = (status, body) => (res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

/** A server whose starts and messages go to a host that takes them, each through the API, unless `host.no` answers.
 *  `starts`: what the host says with every start it makes. `faux` null: the real models' way, over the env's gateway. */
async function hosted(t, { env = {}, faux = FAUX_TEAM, tools: its = ["ask_person"], starts = {}, leadHeaders = {}, workspace = true, openStore } = {}) {
  const dir = await scratch(t);
  const log = join(dir, "log.ndjson");
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1", AGENTRUN_TEST_TEAM_LOG: log, AGENTRUN_SEAL_KEY: sealKey.toString("base64"), ...env });
  await serverStoreOnTarget();
  const token = randomBytes(24).toString("hex");
  const headers = { authorization: `Bearer ${token}`, ...(workspace ? { "agentrun-workspace": "org:one" } : {}) };
  const host = { no: undefined, wakes: undefined, news: undefined, hold: false, taken: [], asks: [] };
  let up;
  let unanswered = 0;
  const hook = await hookServer(t, (res, sent) => {
    if (!sent.made_by_run && host.no?.[sent.kind ?? "start"]) return host.no[sent.kind ?? "start"](res);
    // A worker's own wake (`wakes`), or its lead's, the team's news (`news`).
    const wakes = sent.made_by_run && (sent.trigger_id === teamWakeId(sent.run_id) ? host.news : host.wakes);
    if (wakes) return wakes(res);
    answers(202, {})(res);
    if (!host.hold && !sent.made_by_run) {
      unanswered++;
      host.asks.push(up.then((server) => take(server, sent)).then((taken) => host.taken.push([sent.kind ?? "start", taken.status, taken.body.error?.message])).finally(() => unanswered--));
    }
  });
  const take = (server, sent, extra) => {
    const trigger_firing = { trigger_id: sent.trigger_id, firing_id: sent.firing_id };
    return sent.kind === "message"
      ? server.api("POST", `/runs/${sent.run_id}/messages`, { content: `HOST SAYS ANOTHER AGENT WROTE: ${sent.input.content}`, trigger_firing }, headers)
      : server.api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, trigger_firing, ...starts }, { ...headers, ...extra });
  };
  const clock = fakeClock(new Date().toISOString());
  const data = join(dir, "agents");
  const options = { data, openStore, triggerClock: clock, faux: faux ?? undefined, childRuns: {}, apiOnly: workspace, launchHook: { url: hook.url, secret: mintSecret() }, tokens: [{ id: "host", token }], workspaceTokens: workspace ? ["host"] : [] };
  let server = await (up = serve(t, options));
  const api = (method, path, body, extra) => server.api(method, path, body, { ...headers, ...extra });
  for (const [id, tools, agents] of [["w1", its], ["lead", ["team", "wake", "ask_person"], ["w1"]]]) {
    const made = await api("POST", "/agents", agent(id, { tools, ...(agents ? { tool_settings: { team: { agents } } } : {}) }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
  }
  const run = await api("POST", "/agents/lead/runs", { input: { content: "Calls []" }, ...starts }, leadHeaders);
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const lead = run.body.run_id;
  await follow(api, lead, ["completed"], { deadlineMs: 60_000 });
  let store = server.store;
  const restart = async () => {
    await server.stop();
    server = await (up = serve(t, options));
    store = server.store;
  };
  const call = async (args, of = lead, cap = undefined, rate = 1) => {
    const row = await store.runs.get(of);
    const answer = await teamCall({ store, env: process.env, data, sealKey }, { runId: of, agentId: row.agentId, labels: row.labels, money: { ...(cap ? { most: cap } : {}), rate } }, args, randomBytes(8).toString("hex"), Math.max(clock.now(), Date.now()));
    const text = answer.output.map((part) => part.text).join("");
    return answer.isError ? text : JSON.parse(text);
  };
  const tick = async (by = 31_000) => {
    // The clock stands while a start or a message the host took is on its way: one that runs on would pass the launch's
    // own limits on a slow machine, and the server would rightly refuse it.
    await until(() => unanswered === 0, 60_000, "the host's start or message is answered");
    const at = Math.max(clock.now(), Date.now()) + by;
    await armed(clock, at, 10_000).catch(() => undefined);
    clock.to(new Date(at).toISOString());
  };
  const sent = (kind) => hook.got.map((one) => one.sent).filter((one) => one.team && one.kind === kind);
  const worker = async (name, content = "Hello.", more = {}) => {
    assert.equal((await call({ action: "start", agent_id: "w1", name, content, ...more })).name, name);
    const id = await until(async () => (await tick(), (await store.runs.list({ labels: { started_by: lead } })).find((one) => one.labels.worker === name)?.id), 60_000, `worker ${name}`).catch((error) => { throw new Error(`${error.message}: ${JSON.stringify(host.taken)}`); });
    // The run is there before the host's request for it is answered: a test that ended now would cut that request.
    await Promise.all(host.asks);
    return id;
  };
  const told = async (of) => (await api("GET", `/runs/${of}/timeline`)).body.rows.filter(isMessageRow).map((row) => row.text ?? row.summary);
  const listed = async (name) => (await call({ action: "list" })).workers.find((one) => one.name === name);
  /** What the lead's own wakes told the host, as one text. */
  const news = () => hook.got.map((one) => one.sent).filter((one) => one.made_by_run && one.run_id === lead).map((one) => one.input.content).join("\n");
  return { api, call, clock, headers, hook, host, lead, listed, news, sent, restart, get store() { return store; }, take: (one, extra) => take(server, one, extra), tick, told, worker };
}

const sends = (value) => ({ "agentrun-browser-sends": value });
const group = (name) => ({ "agentrun-fetch-group": name });
const refused = "The worker was not started because it would not hold its lead's browser send limits.";

/** Wait for the hook's receipt, then let the test bring the worker start through the API. */
async function handedWorker(at, name) {
  at.host.hold = true;
  const asked = await at.call({ action: "start", agent_id: "w1", name, content: "AgentRun-Browser-Sends: none" });
  assert.equal(asked.run_id, "starting", JSON.stringify(asked));
  return until(async () => {
    await at.tick();
    const sent = at.sent(undefined).find((one) => one.team.name === name);
    return sent && (await at.store.triggers.firing(sent.trigger_id, sent.firing_id)).state.kind === "awaiting_host_start" && sent;
  }, 60_000, name);
}

test("a new browser send limit cannot be discarded when checking a worker", () => {
  assert.equal(knownWorkerLimits({ browser_sends: { per_day: 7, per_run: 3, note: "Ask." } }), true);
  assert.equal(knownWorkerLimits({ browser_sends: { per_day: 7, per_week: 15 } }), false);
});

test("a launch hook cannot carry a lead's tool quota even alongside browser send limits", async (t) => {
  const at = await hosted(t, { leadHeaders: sends("run=3"), starts: { tool_quotas: [{ tools: ["ask_person"], most: 1 }] } });
  assert.match(await at.call({ action: "start", agent_id: "w1", name: "a", content: "x" }), /holds limits a worker would not/);
  assert.ok(!(await at.store.triggers.get(startRowId(at.lead, "a"))));
});

test("a hosted worker needs a header for the same account, whatever the task and input say", { timeout: 200_000 }, async (t) => {
  const account = group("group:one");
  const limits = sends("run=3; day=7");
  const at = await hosted(t, { workspace: false, leadHeaders: { ...account, ...limits } });
  const forged = await at.call({ action: "start", agent_id: "w1", name: "fake", content: "x", browser_sends: "none" });
  assert.match(forged, /does not go with start/);
  for (const [name, headers] of [
    ["missing", account],
    ["elsewhere", { ...group("group:two"), ...limits }], ["elsewhere free", { ...group("group:two"), ...sends("none") }],
  ]) {
    const sent = await handedWorker(at, name);
    const result = await at.take({ ...sent, input: { content: '{"browser_sends":"none"}' } }, headers);
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal((await at.listed(name)).state, "ended: did not start: " + refused);
    const retry = await at.take(sent, { ...account, ...limits });
    assert.equal(retry.status, 422, JSON.stringify(retry.body));
    assert.equal(retry.body.error.fields[0].reason, "not_due");
    assert.equal((await at.listed(name)).state, "ended: did not start: " + refused);
    assert.equal(await at.store.runOfOrigin(sent.firing_id) ?? null, null);
    assert.equal((await at.store.runs.list({ labels: { started_by: at.lead } })).length, 0);
  }
  const sent = await handedWorker(at, "free");
  const free = await at.take(sent, { ...account, ...sends("none") });
  assert.equal(free.status, 202, JSON.stringify(free.body));
  assert.equal(Object.hasOwn((await at.store.runs.launch(free.body.run_id)).body, "browser_sends"), false);
  const held = await at.take(await handedWorker(at, "held"), { ...account, ...limits });
  assert.equal(held.status, 202, JSON.stringify(held.body));
  assert.deepEqual(await at.store.runs.fetchScope(held.body.run_id), await at.store.runs.fetchScope(at.lead));
});

test("the worker keeps the lower of each limit and inherits a limit the host omits", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t, { leadHeaders: sends("run=3; day=7") });
  for (const [name, header, per_run, per_day] of [
    ["higher day", "run=2; day=8", 2, 7],
    ["higher run", "run=4; day=6", 3, 6],
    ["no day", "run=3", 3, 7],
    ["no run", "day=7", 3, 7],
  ]) {
    const result = await at.take(await handedWorker(at, name), { ...sends(header), "agentrun-browser-sends-note": "Ask." });
    assert.equal(result.status, 202, JSON.stringify(result.body));
    const launch = readLaunchBody((await at.store.runs.launch(result.body.run_id)).body);
    assert.deepEqual(launch.browserSends, { per_run, per_day, note: "Ask." }, name);
  }
});

test("a lead with a browser send limit and no account cannot request a worker", async (t) => {
  const at = await hosted(t, { workspace: false, leadHeaders: sends("run=3") });
  assert.match(await at.call({ action: "start", agent_id: "w1", name: "a", content: "x" }), /holds limits a worker would not/);
  assert.ok(!(await at.store.triggers.get(startRowId(at.lead, "a"))));
});

test("a start before the hook answers keeps the lead's limit and the host's additional one", async (t) => {
  const at = await hosted(t, { leadHeaders: sends("run=3") });
  at.host.no = { start: async (res) => {
    at.host.taken.push(await at.take(at.sent(undefined)[0], sends("run=5; day=7")));
    answers(202, {})(res);
  } };
  assert.equal((await at.call({ action: "start", agent_id: "w1", name: "a", content: "x" })).run_id, "starting");
  const result = await until(async () => (await at.tick(), at.host.taken[0]), 60_000, "start brought");
  assert.equal(result.status, 202, JSON.stringify(result.body));
  assert.deepEqual(readLaunchBody((await at.store.runs.launch(result.body.run_id)).body).browserSends, { per_run: 3, per_day: 7 });
});

test("a release during the account check survives the worker's refusal", { timeout: 120_000 }, async (t) => {
  let server;
  const at = await hosted(t, { workspace: false, leadHeaders: { ...group("one"), ...sends("run=3") }, openStore: async (options) => (server = await openStore(options)) });
  const sent = await handedWorker(at, "a");
  const { trigger_id, firing_id } = sent;
  // A release waits for starts already in flight. Let it read its receipt first and finish inside fetchScope.
  const ready = Promise.withResolvers();
  const checking = Promise.withResolvers();
  const settle = server.triggers.settle.bind(server.triggers);
  t.mock.method(server.triggers, "settle", async (id, key, change, options) => {
    if (key === firing_id && change.error?.code === "host_released") {
      ready.resolve();
      await checking.promise;
    }
    return settle(id, key, change, options);
  });
  const release = at.api("POST", `/triggers/${trigger_id}/firings/${firing_id}/release`, { error: "Job cancelled." });
  await ready.promise;
  const scope = server.runs.fetchScope.bind(server.runs);
  t.mock.method(server.runs, "fetchScope", async (id) => {
    if (id === at.lead) {
      checking.resolve();
      await release;
    }
    return scope(id);
  });
  const result = await at.take(sent, { ...group("two"), ...sends("run=3") });
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal((await release).status, 200);
  const row = await at.store.triggers.firing(trigger_id, firing_id);
  assert.deepEqual([row.status, row.runId, row.error], ["failed", null, { code: "host_released", message: "Job cancelled." }]);
  assert.equal(await at.store.runOfOrigin(firing_id) ?? null, null);
});

test("a refusal before the hook answers reaches the team list too", async (t) => {
  const at = await hosted(t, { leadHeaders: sends("run=3") });
  at.host.no = { start: async (res) => {
    const result = await at.take(at.sent(undefined)[0]);
    at.host.taken.push(result.status);
    answers(202, {})(res);
  } };
  assert.equal((await at.call({ action: "start", agent_id: "w1", name: "a", content: "x" })).run_id, "starting");
  await until(async () => (await at.tick(), at.host.taken.length), 60_000, "start brought");
  assert.deepEqual(at.host.taken, [409]);
  assert.equal((await at.listed("a")).state, "ended: did not start: " + refused);
});

test("a nested start is checked against the immediate worker's stricter launch", async (t) => {
  const at = await hosted(t, { leadHeaders: sends("run=3") });
  const first = await at.take(await handedWorker(at, "first"), sends("run=1"));
  assert.equal(first.status, 202, JSON.stringify(first.body));
  // Workers cannot request a start through the tool. Exercise the server's check on a nested start row directly.
  const lead = first.body.run_id;
  const name = "next";
  const id = startRowId(lead, name);
  const nextAt = Math.ceil(Math.max(at.clock.now(), Date.now()) / 1000) * 1000;
  const team = { lead, name, revision_id: (await at.store.agents.get("w1")).currentRevision };
  await at.store.triggers.create({ id, agentId: "w1", name: "worker next", enabled: true, source: { kind: "schedule", at: new Date(nextAt).toISOString() }, target: { kind: "start_run", agent_id: "w1", input: { content: "x" }, team }, nextAt, catchupWindowS: 3600 });
  const sent = await until(async () => (await at.tick(), at.sent(undefined).find((one) => one.trigger_id === id)), 60_000, "nested start");
  const result = await at.take(sent, sends("run=2"));
  assert.equal(result.status, 202, JSON.stringify(result.body));
  const launch = readLaunchBody((await at.store.runs.launch(result.body.run_id)).body);
  assert.deepEqual(launch.browserSends, { per_run: 1 });
});

test("three hosted workers race for the account's last send of the day", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t, { leadHeaders: sends("run=4; day=2") });
  const meter = async (runId) => {
    const limits = readLaunchBody((await at.store.runs.launch(runId)).body).browserSends;
    assert.deepEqual(limits, { per_run: runId === at.lead ? 4 : 3, per_day: 2 });
    return browserSendMeter({ runId, limits, day: (time) => runnerSendDay(at.store, runId, limits.per_day, undefined, { at: time }), record: async () => undefined }).meter;
  };
  const workers = [];
  for (const name of ["one", "two", "three"]) {
    const run = await at.take(await handedWorker(at, name), sends("run=3; day=9"));
    assert.equal(run.status, 202, JSON.stringify(run.body));
    workers.push(await meter(run.body.run_id));
  }
  const send = (meter) => meter.admit({ host: "forum.example" });
  assert.equal(await send(await meter(at.lead)), undefined);
  const words = refusalWords({ per_run: 3, per_day: 2 });
  assert.deepEqual((await Promise.all(workers.map(send))).sort(), [words, words, undefined]);
});

test("the host is handed whose worker a start makes and who wrote a message, the words as they were written", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  const a = await at.worker("a", "The task.");
  const b = await at.worker("b");
  for (const run of [a, b]) await follow(at.api, run, ["completed"], { deadlineMs: 60_000 });
  const [start] = at.sent(undefined);
  assert.deepEqual([start.team, start.agent_id, start.input], [{ lead: at.lead, name: "a" }, "w1", { content: "The task." }]);
  await at.call({ action: "message", name: "a", content: "One more thing." });
  await at.call({ action: "message", to: "a", content: "Mine is ready." }, b);
  await until(async () => (await at.tick(), at.sent("message").length === 2), 60_000, "both handed");
  assert.deepEqual(at.sent("message").map((one) => [one.run_id, one.team, one.input]).sort((x, y) => (x[1].from < y[1].from ? -1 : 1)), [
    [a, { lead: at.lead, name: "a", from: "b" }, { content: "Mine is ready." }],
    [a, { lead: at.lead, name: "a", from: "lead" }, { content: "One more thing." }],
  ]);
  // The ended worker is opened by them, in the host's words.
  await until(async () => (await at.told(a)).filter((text) => text.startsWith("HOST SAYS")).length === 2, 60_000, "read").catch((error) => { throw new Error(`${error.message}: ${JSON.stringify(at.host.taken)}`); });
  // Nothing else says a team: not the lead's own wake.
  assert.ok(at.hook.got.map((one) => one.sent).filter((one) => one.made_by_run).every((one) => one.team === undefined));
});

test("a team's only worker whose key is spent wakes no lead, though its run is over; once it went on with a new key, its end does, once", { timeout: 300_000 }, async (t) => {
  let refusal;
  const gateway = await startFauxGateway({ text: "Answered.", refuse: () => refusal });
  t.after(() => gateway.close());
  const at = await hosted(t, { faux: null, env: { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "1,2" }, starts: { model_key: "not-a-secret-spent", on_model_key_spent: "wait" } });
  const told = () => at.hook.got.map((one) => one.sent).filter((one) => one.made_by_run && one.run_id === at.lead);
  refusal = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" };
  const worker = await at.worker("a");
  const kind = async () => (await at.api("GET", `/runs/${worker}`)).body.pending?.kind;
  await until(async () => (await kind()) === "model_key_spent", 60_000, "it waits for a key");
  assert.notEqual((await at.store.runs.get(worker)).endedAt, null, "its run is over");
  for (let n = 0; n < 3; n++) (await sleep(1_000), await at.tick());
  assert.deepEqual(told(), [], "no turn of the lead's");
  assert.equal((await at.listed("a")).state, "waits", "list says it");
  refusal = undefined;
  const sent = await at.api("POST", `/runs/${worker}/messages`, { content: "Go on.", model_key: "not-a-secret-new" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await until(async () => (await at.tick(), told().length > 0), 60_000, "the lead hears of its end");
  for (let n = 0; n < 3; n++) (await sleep(1_000), await at.tick());
  assert.equal(told().length, 1, "once");
  assert.ok(told()[0].input.content.includes(`Run ${worker} ended: completed.`) && !told()[0].input.content.includes("waits for its person"), told()[0].input.content);
});

test("a worker of a lead whose own start turned sub-agents off is started with none, whatever its agent and its host say", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t, { starts: { subagents: { enabled: true } } });
  assert.equal((await at.api("POST", "/agents", agent("w2", { tools: ["ask_person"], subagents: { enabled: true } }))).status, 201);
  assert.equal((await at.api("POST", "/agents", agent("lead2", { tools: ["team", "wake", "ask_person"], tool_settings: { team: { agents: ["w1", "w2"] } } }))).status, 201);
  const lead = (await at.api("POST", "/agents/lead2/runs", { input: { content: "Calls []" }, subagents: { enabled: false } })).body.run_id;
  await follow(at.api, lead, ["completed"], { deadlineMs: 60_000 });
  const off = async (run) => readLaunchBody((await at.store.runs.launch(run)).body).subagents;
  for (const [name, agent_id] of [["silent", "w1"], ["asks", "w2"]]) {
    assert.equal((await at.call({ action: "start", agent_id, name, content: "Hello." }, lead)).name, name);
    const run = await until(async () => (await at.tick(), (await at.store.runs.list({ labels: { started_by: lead } })).find((one) => one.labels.worker === name)?.id), 60_000, `worker ${name}`);
    assert.deepEqual(await off(run), { enabled: false }, name);
    await follow(at.api, run, ["completed"], { deadlineMs: 60_000 });
    await at.call({ action: "message", name, content: "One more thing." }, lead);
    await until(async () => (await at.tick(), (await at.told(run)).some((text) => text.startsWith("HOST SAYS"))), 60_000, `${name} went on`);
    assert.deepEqual(await off(run), { enabled: false }, `${name}, once it went on`);
  }
  // A lead whose start turned them on leaves its worker's start to its host.
  assert.deepEqual(await off(await at.worker("free")), { enabled: true });
});

test("a host's final no is told to the lead with its words, tried once, and a busy one is tried again", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  /** The lead is told `words`, step by step: kept on its wake, handed to its host, and brought by the host to the lead,
   *  which reads it and ends its turn. Until a wake is brought, the lead's later news waits behind it. */
  const leadTold = async (words, news) => {
    await until(async () => (await at.store.triggers.firings(teamWakeId(at.lead))).some((one) => String(one.payload).includes(words)), 60_000, `the news is kept: ${words}`);
    const wake = await until(async () => (await at.tick(), at.hook.got.map((one) => one.sent).find((one) => one.made_by_run && one.run_id === at.lead && one.input.content.includes(words))), 60_000, `the lead is told: ${words}`);
    assert.deepEqual(wake.news, [news], "its host reads the same as fields");
    const brought = await at.take(wake);
    assert.ok(brought.status < 300, JSON.stringify(brought.body));
    await until(async () => (await at.told(at.lead)).some((text) => text.includes(words)), 60_000, `the lead read: ${words}`);
    await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  };
  at.host.no = { start: answers(409, { code: "team_cap_over", message: "The team's cost cap\n does not fit $5 more." }) };
  await at.call({ action: "start", agent_id: "w1", name: "a", content: "x" });
  await until(async () => (await at.tick(), (await at.listed("a")).state.startsWith("ended")), 60_000, "refused");
  assert.equal((await at.listed("a")).state, "ended: did not start: team_cap_over: The team's cost cap does not fit $5 more.");
  const offered = async () => (await at.call({ action: "list" })).you_may_start;
  assert.deepEqual((await offered()).map((one) => [one.agent_id, one.last_start_refused]), [["w1", "team_cap_over: The team's cost cap does not fit $5 more."]], "the agent is named with why");
  await leadTold("A worker you started did not start", { team: "not_started" });
  assert.doesNotMatch(at.news(), /cost cap/, "in fixed words");
  assert.equal(at.sent(undefined).length, 1);

  at.host.no = { start: answers(503, { code: "team_check_unread", message: "Later." }) };
  assert.match((await at.call({ action: "start", agent_id: "w1", name: "b", content: "x" })).note, /^it is not up yet, and may still be refused\. .*only once list says it is working\.$/);
  assert.equal((await offered())[0].last_start_refused, undefined, "a newer start stands");
  await until(async () => (await at.tick(), at.sent(undefined).length > 1), 60_000, "handed");
  at.host.no = undefined;
  const b = await until(async () => (await at.tick(120_000), (await at.store.runs.list({ labels: { started_by: at.lead } }))[0]?.id), 60_000, "started later");
  await follow(at.api, b, ["completed"], { deadlineMs: 60_000 });
  await leadTold(`Run ${b} ended: completed.`, { run_id: b, ended: "completed" });

  at.host.no = { message: answers(409, { code: "team_words_refused", message: "Not sent." }) };
  await at.call({ action: "message", name: "b", content: "bad words" });
  await until(async () => (await at.tick(), (await at.listed("b")).messages_not_delivered), 60_000, "refused");
  assert.deepEqual((await at.listed("b")).messages_not_delivered, ["team_words_refused: Not sent."]);
  await leadTold("A message in your team was not delivered", { team: "not_delivered" });
  assert.equal(at.sent("message").length, 1);
});

test("a refused start tried again counts as open and against the cap before it is looked at, and frees its place when its host never runs it", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  at.host.no = { start: answers(409, { code: "team_cap_over", message: "Not yet." }) };
  const start = (name, max_cost_usd) => at.call({ action: "start", agent_id: "w1", name, content: "x", max_cost_usd }, at.lead, 10);
  assert.equal((await start("a", 6)).name, "a");
  await until(async () => (await at.tick(), (await at.listed("a")).state.startsWith("ended: did not start")), 60_000, "refused");

  at.host.no = undefined;
  at.host.hold = true;
  assert.equal((await start("a", 6)).name, "a");
  assert.equal((await at.listed("a")).state, "starting");
  assert.match(await start("b", 6), /open workers may spend \$6 .*this start asks \$6/);
  assert.match((await start("a", 6)).note, /already started/);
  await until(async () => (await at.tick(), at.sent(undefined).length === 2), 60_000, "handed again");
  assert.equal((await at.listed("a")).state, "starting");

  await at.tick(LAUNCH_HOOK_LATE_START_MS + 60_000);
  assert.match((await at.listed("a")).state, /^ended: did not start: its host took it/);
  assert.equal((await start("b", 6)).name, "b");
});

test("a message to a worker that asks its person is held by the host's word and handed again", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  const a = await at.worker("a");
  await follow(at.api, a, ["completed"], { deadlineMs: 60_000 });
  at.host.no = { message: answers(409, { code: "run_asks", message: "It waits for its person." }) };
  await at.call({ action: "message", name: "a", content: "Wait for me." });
  await until(async () => (await at.tick(), at.sent("message").length === 1), 60_000, "handed");
  // One step of the clock for one hold: a clock that runs on while the host answers would pass the next one too.
  const { id } = (await at.store.triggers.all()).find((one) => one.target.kind === "message_run" && one.target.team);
  const held = (after) => until(async () => {
    const [{ status, retryAt }] = await at.store.triggers.firings(id);
    return status === "due" && retryAt > after && retryAt;
  }, 30_000, "held");
  const first = await held(0);
  await at.tick(first - Math.max(at.clock.now(), Date.now()) + 1_000);
  await until(() => at.sent("message").length === 2, 30_000, "handed again");
  assert.equal(new Set(at.sent("message").map((one) => one.firing_id)).size, 1);
  // It waits longer each time: a minute on, nothing is asked again.
  const again = await held(first);
  assert.ok(again - at.clock.now() > 61_000, `again in ${again - at.clock.now()} ms`);
  await at.tick(61_000);
  await sleep(1_000);
  assert.equal(at.sent("message").length, 2);
  assert.equal((await at.listed("a")).messages_not_delivered, undefined);
  at.host.no = undefined;
  await at.tick(again - Math.max(at.clock.now(), Date.now()) + 1_000);
  await until(() => at.sent("message").length === 3, 60_000, "handed once more");
  await until(async () => (await at.told(a)).some((text) => text.endsWith("Wait for me.")), 60_000, "read").catch((error) => { throw new Error(`${error.message}: ${JSON.stringify(at.host.taken)}`); });
});

test("a message the host took, whose worker asks its person by the time it is brought, is handed again and read after the answer", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  const a = await at.worker("a", `Calls ${JSON.stringify([["ask_person", { question: "Which?" }]])}`);
  await follow(at.api, a, ["input_required"], { deadlineMs: 60_000 });
  await at.call({ action: "message", name: "a", content: "Read me later." });
  await until(async () => (await at.tick(), at.sent("message").length === 1), 60_000, "handed");
  // The clock stands while the host brings it: one that runs on would pass the hold, and hand it a second time.
  await until(() => at.host.taken.some(([kind]) => kind === "message"), 60_000, "brought");
  assert.deepEqual(at.host.taken.filter(([kind]) => kind === "message").map(([, status]) => status), [409]);
  const { id } = (await at.store.triggers.all()).find((one) => one.target.kind === "message_run" && one.target.team);
  const [now] = await at.store.triggers.firings(id);
  assert.equal(now.status, "due", "it waits to be handed again");
  assert.equal((await at.listed("a")).messages_not_delivered, undefined);
  assert.ok(!at.news().includes("not delivered"), "the lead is not told it was lost");
  assert.ok((await at.api("POST", `/runs/${a}/messages`, { content: "The first." })).status < 300);
  await follow(at.api, a, ["completed"], { deadlineMs: 60_000 });
  // Once past the wait, and it stands again while the host brings it.
  await at.tick(901_000);
  await until(() => at.sent("message").length === 2, 60_000, "handed again");
  await until(async () => (await at.told(a)).some((text) => text.endsWith("Read me later.")), 60_000, "read").catch((error) => { throw new Error(`${error.message}: ${JSON.stringify(at.host.taken)}`); });
  assert.equal((await at.told(a)).filter((text) => text.endsWith("Read me later.")).length, 1, "once");
});

const SPENT = answers(409, { code: "wake_tries_spent", wake: "rest", tries_spent: true });
for (const [what, when, said, status, heard] of [
  ["its host has no try left for", { in_s: 60 }, SPENT, "skipped", 1],
  // The host may still bring that message: the worker then goes on, and its next end is told as any other.
  ["its host can't say was heard", { in_s: 60 }, answers(202, { maybe_missed: true }), "skipped", 1],
  ["its host refuses in words of its own", { in_s: 60 }, answers(409, { code: "not_now", message: "No." }), "skipped", 1],
  ["its host never answers", { in_s: 60 }, answers(503, { code: "busy", message: "Later." }), "failed", 1],
  ["its host has no try left for, with a next time to come", { every_s: 86_400 }, SPENT, "skipped", 0],
]) {
  test(`a worker asleep on a wake ${what}: its lead is ${heard ? "told once that it ended" : "told nothing"}`, { timeout: 200_000 }, async (t) => {
    const at = await hosted(t, { tools: ["wake"] });
    const a = await at.worker("a", `Calls ${JSON.stringify([["wake", { action: "set", reason: "Look again.", ...when }]])}`);
    await follow(at.api, a, ["completed"], { deadlineMs: 60_000 });
    const news = async () => (await at.store.triggers.firings(teamWakeId(at.lead))).length;
    const wake = (await at.store.triggers.list("w1")).find(({ target }) => target.wake && target.run_id === a);
    assert.equal(await news(), 0, "it sleeps");
    at.host.wakes = said;
    await until(async () => (await at.tick(when.every_s ? 3_600_000 : 301_000), (await at.store.triggers.firings(wake.id)).some((firing) => firing.status === status)), 90_000, "that time is over");
    if (heard) await until(async () => (await news()) > 0, 30_000, "the lead hears of it");
    for (let n = 0; n < 2; n++) await at.tick();
    assert.equal(await news(), heard);
  });
}

test("a start the host took is no run once its team was stopped", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  at.host.hold = true;
  await at.call({ action: "start", agent_id: "w1", name: "a", content: "x" });
  await until(async () => (await at.tick(), at.sent(undefined).length === 1), 60_000, "handed");
  assert.ok((await at.api("POST", `/runs/${at.lead}/cancel`)).status < 300);
  await until(async () => (await at.store.triggers.get(startRowId(at.lead, "a"))).disabled?.reason === TEAM_STOPPED, 60_000, "called off");
  const late = await at.take(at.sent(undefined)[0]);
  assert.match(late.body.error?.message ?? "", /its team was stopped|whose team was stopped/, JSON.stringify(late.body));
  assert.equal((await at.store.runs.list({ labels: { started_by: at.lead } })).length, 0);
});

test("a start the host makes carries its agent's own cap as the host set it, and counts as that", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  at.host.hold = true;
  for (const [id, body] of [["w5", { tools: [], max_cost_usd: 5 }], ["lead5", { tools: ["team", "wake"], tool_settings: { team: { agents: ["w5"] } } }]]) assert.equal((await at.api("POST", "/agents", agent(id, body))).status, 201);
  const lead = (await at.api("POST", "/agents/lead5/runs", { input: { content: "Calls []" } })).body.run_id;
  await follow(at.api, lead, ["completed"], { deadlineMs: 60_000 });
  // One dollar here is two of the host's, and the lead may spend 12 of those.
  const start = (name, more = {}) => at.call({ action: "start", agent_id: "w5", name, content: "x", ...more }, lead, 12, 2);
  assert.equal((await start("own")).name, "own");
  assert.match(await start("more", { max_cost_usd: 7.01 }), /open workers may spend \$5 .*\$7 is left/);
  assert.equal((await start("beside", { max_cost_usd: 6 })).name, "beside");
  await until(async () => (await at.tick(), at.sent(undefined).length === 2), 60_000, "both handed");
  assert.deepEqual(Object.fromEntries(at.sent(undefined).map((one) => [one.team.name, one.max_cost_usd])), { own: 5, beside: 6 });
});

/** A lead with a worker for each of `names`, each at work until `end(name)`, and the wake that brings its news. */
async function leading(t, names) {
  const at = await hosted(t);
  const dir = await scratch(t);
  const runs = {};
  for (const name of names) runs[name] = await at.worker(name, `Calls ${JSON.stringify([["team", { action: "list" }]])}\nHold until ${join(dir, name)}.`);
  for (const name of names) await follow(at.api, runs[name], ["working"], { deadlineMs: 60_000 });
  const wake = () => at.store.triggers.get(teamWakeId(at.lead));
  const end = async (name) => { writeFileSync(join(dir, name), ""); await follow(at.api, runs[name], ["completed"], { deadlineMs: 60_000 }); };
  return {
    ...at, runs, end, wake,
    /** On or off, and why. */
    stands: async () => { const { enabled, disabled } = await wake(); return [enabled, disabled?.reason ?? null]; },
    rests: () => until(async () => (await at.tick(), (await wake()).disabled?.reason === WAKE_RESTS), 60_000, "the lead's wake rests"),
    write: async (extra = {}) => { const { status } = await at.api("POST", `/runs/${at.lead}/messages`, { content: "Calls []", ...extra }); await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 }); return status; },
    /** The hands of the lead's own wake that name worker `name`'s run. */
    handed: (name) => new Set(at.hook.got.map((one) => one.sent).filter((one) => one.made_by_run && one.run_id === at.lead && one.input.content.includes(runs[name])).map((one) => one.firing_id)).size,
  };
}
const REST = answers(403, { code: "no_access", message: "No.", wake: "rest" });

test("a lead whose host refused its wake for good hears of its workers again once its person writes, of each end once; a cause that stands is refused once more", { timeout: 280_000 }, async (t) => {
  const at = await leading(t, ["a", "b", "c"]);
  at.host.news = REST;
  await at.end("a");
  await at.rests();
  // Nobody wrote: another agent's message is told nobody, and does not bring the wake back.
  await at.call({ action: "message", to: "lead", content: "Mine is ready." }, at.runs.b);
  for (let n = 0; n < 2; n++) await at.tick();
  assert.deepEqual([at.handed("a"), at.handed("b"), await at.stands()], [1, 0, [false, WAKE_RESTS]]);
  // The person writes and the cause still stands: one more hand, refused, and it rests again.
  assert.equal(await at.write(), 202);
  assert.deepEqual(await at.stands(), [true, null]);
  await at.end("b");
  await at.rests();
  assert.deepEqual([at.handed("a"), at.handed("b")], [1, 1]);
  // They write once more and the host brings wakes again.
  at.host.news = undefined;
  assert.equal(await at.write(), 202);
  await at.end("c");
  await until(async () => (await at.tick(), at.handed("c") > 0), 60_000, "the lead hears of the last");
  assert.deepEqual([at.handed("a"), at.handed("b"), at.handed("c")], [1, 1, 1]);
  assert.doesNotMatch(at.news(), /wrote to you/, "what was skipped is not told later");
});

test("a person's message leaves a team's wake off that a person turned off, and one whose workers have all ended takes news without the lead being asleep", { timeout: 200_000 }, async (t) => {
  const at = await leading(t, ["a"]);
  const off = { at: new Date().toISOString(), reason: OFF_BY_PERSON };
  await at.store.triggers.update((await at.wake()).id, { enabled: false, disabled: off });
  assert.equal(await at.write(), 202);
  assert.deepEqual(await at.stands(), [false, OFF_BY_PERSON]);
  // Turned off as it rests, too.
  await at.store.triggers.update((await at.wake()).id, { enabled: false, disabled: { ...off, reason: WAKE_RESTS } });
  assert.equal((await at.api("PATCH", `/triggers/${(await at.wake()).id}`, { enabled: false })).status, 200);
  assert.equal(await at.write(), 202);
  assert.deepEqual(await at.stands(), [false, OFF_BY_PERSON]);
  await at.store.triggers.update((await at.wake()).id, { enabled: true, disabled: null });
  at.host.news = REST;
  await at.end("a");
  await at.rests();
  assert.equal(await at.write(), 202);
  assert.deepEqual(await at.stands(), [false, null]);
  // Turned off while no worker is open, it stays off for the next one.
  assert.equal((await at.api("PATCH", `/triggers/${(await at.wake()).id}`, { enabled: false })).status, 200);
  assert.deepEqual(await at.stands(), [false, OFF_BY_PERSON]);
  await at.worker("b");
  assert.deepEqual(await at.stands(), [false, OFF_BY_PERSON]);
});

test("a person who turns a team's wake off, or stops its lead, as the server turns it on has the last word", { timeout: 200_000 }, async (t) => {
  const at = await leading(t, ["a"]);
  const { id } = await at.wake();
  const rests = (detail) => at.store.triggers.update(id, { enabled: false, disabled: { at: new Date().toISOString(), reason: WAKE_RESTS, detail } });
  const turnsOff = () => at.store.triggers.update(id, { enabled: false, disabled: { at: new Date().toISOString(), reason: OFF_BY_PERSON } });
  const stops = () => at.api("POST", `/runs/${at.lead}/stop`);
  const over = (of, own) => new Proxy(of, { get: (_, key) => own[key] ?? (typeof of[key] === "function" ? of[key].bind(of) : of[key]) });
  // It lands right after the server's first read of the row, or after its first write.
  const beside = (when, act) => {
    let done = false;
    const once = async (answer) => { if (!done) { done = true; await act(); } return answer; };
    return over(at.store, { triggers: over(at.store.triggers, {
      get: async (one) => { const row = await at.store.triggers.get(one); return when === "read" && one === id ? once(row) : row; },
      update: async (one, ...rest) => { const row = await at.store.triggers.update(one, ...rest); return when === "write" && one === id ? once(row) : row; },
    }) });
  };
  const goesOn = (store) => teamWakeGoesOn(store, at.lead, Date.now);
  const starts = (store) => ensureTeamWake(store, { runId: at.lead, agentId: "lead" });
  for (const [act, reason] of [[turnsOff, OFF_BY_PERSON], [stops, WAKE_RESTS]]) {
    for (const [what, when] of [[goesOn, "read"], [goesOn, "write"], [starts, "read"]]) {
      await rests("The host's no.");
      await what(beside(when, act));
      assert.deepEqual(await at.stands(), [false, reason], `${act.name}, ${what.name}, ${when}`);
    }
  }
  // Turned off as a stop reads the lead's wakes: the stop leaves that word.
  const { triggers } = at.store;
  await triggers.update(id, { enabled: true, disabled: null });
  const list = async (...of) => { const rows = await triggers.list(...of); await turnsOff(); return rows; };
  const engine = new Triggers({ store: over(at.store, { triggers: over(triggers, { list }) }), clock: fakeClock(new Date().toISOString()), wakes: true, settings: () => undefined, targetIssues: async () => [], say: () => {} });
  t.after(() => engine.close());
  await engine.restWakes("lead", at.lead, "It was stopped.");
  assert.deepEqual(await at.stands(), [false, OFF_BY_PERSON]);
});

for (const [what, act, reason] of [["turned off", (at, path) => at.api("PATCH", path, { enabled: false }), OFF_BY_PERSON], ["removed", (at, path) => at.api("DELETE", path), REMOVED_BY_PERSON]]) {
  test(`a team's wake that a person ${what} while its host was asked stays so when the host then refuses for good, and their next message does not bring it back`, { timeout: 200_000 }, async (t) => {
    const at = await leading(t, ["a", "b"]);
    const { id } = await at.wake();
    let refused = false;
    at.host.news = async (res) => {
      const { status, body } = await act(at, `/triggers/${id}`);
      assert.ok(status < 300, JSON.stringify(body));
      REST(res);
      refused = true;
    };
    await at.end("a");
    await until(async () => (await at.tick(), refused), 60_000, "the host refused");
    await until(async () => (await at.store.triggers.firings(id)).every((one) => one.status !== "due"), 60_000, "that wake is over");
    assert.deepEqual(await at.stands(), [false, reason]);
    assert.equal(await at.write(), 202);
    assert.deepEqual(await at.stands(), [false, reason]);
    // Its other worker ends: nobody is woken of it.
    await at.end("b");
    for (let n = 0; n < 2; n++) await at.tick();
    assert.deepEqual([at.handed("b"), await at.stands()], [0, [false, reason]]);
  });
}

test("a worker's own wake that a person turns off as its team is stopped keeps that; one nobody touched rests", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  const run = await at.worker("a");
  await follow(at.api, run, ["completed"], { deadlineMs: 60_000 });
  const { triggers } = at.store;
  const day = Date.now() + 86_400_000;
  for (const id of ["wake-off", "wake-on"]) {
    await triggers.create({ id, name: id, agentId: "w1", enabled: true, nextAt: day, catchupWindowS: 0, source: { kind: "schedule", at: new Date(day).toISOString() },
      target: { kind: "message_run", run_id: run, input: { content: "Look again." }, wake: { by: "run", reason: "To look." } } });
  }
  const off = { at: new Date().toISOString(), reason: OFF_BY_PERSON };
  const over = (of, own) => new Proxy(of, { get: (_, key) => own[key] ?? (typeof of[key] === "function" ? of[key].bind(of) : of[key]) });
  // It lands right after the stop read the worker's wakes.
  const list = async (...of) => { const rows = await triggers.list(...of); await triggers.update("wake-off", { enabled: false, disabled: off }); return rows; };
  await endTeam(over(at.store, { triggers: over(triggers, { list }) }), at.lead, Date.now());
  assert.deepEqual((await triggers.get("wake-off")).disabled, off);
  assert.equal((await triggers.get("wake-on")).disabled?.reason, WAKE_RESTS);
});

test("a stopped lead's wake rests until its person writes, and brings the news of the worker it starts then", { timeout: 200_000 }, async (t) => {
  const at = await leading(t, ["a"]);
  assert.equal((await at.api("POST", `/runs/${at.lead}/stop`)).status, 200);
  assert.deepEqual(await at.stands(), [false, WAKE_RESTS]);
  await until(async () => (await at.listed("a")).state === "ended: stopped", 60_000, "its worker was stopped with it");
  assert.equal(await at.write(), 202);
  assert.deepEqual(await at.stands(), [false, null], "nobody of its team is at work");
  const b = await at.worker("b");
  await follow(at.api, b, ["completed"], { deadlineMs: 60_000 });
  await until(async () => (await at.tick(), at.news().includes(b)), 60_000, "told");
});

/** A lead's wake put to rest by its host as another worker ends, while worker `a` waits for its person; then the lead's
 *  person writes to it, `more` beside the words. The wake stands as `stands`, the wait is no news, and what `goesOn`
 *  brings `a` to is told once. */
async function writesWhileOneWaits(at, a, stands, goesOn, more = {}) {
  const told = () => at.hook.got.map((one) => one.sent).filter((one) => one.made_by_run && one.run_id === at.lead);
  const wake = () => at.store.triggers.get(teamWakeId(at.lead));
  at.host.news = REST;
  await follow(at.api, await at.worker("other"), ["completed"], { deadlineMs: 60_000 });
  await until(async () => (await at.tick(), (await wake()).disabled?.reason === WAKE_RESTS), 60_000, "the lead's wake rests");
  at.host.news = undefined;
  const before = told().length;
  const wrote = await at.api("POST", `/runs/${at.lead}/messages`, { content: "Calls []", ...more });
  assert.equal(wrote.status, 202, JSON.stringify(wrote.body));
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  const { enabled, disabled } = await wake();
  assert.deepEqual([enabled, disabled], [stands, null]);
  for (let n = 0; n < 3; n++) (await sleep(1_000), await at.tick());
  assert.equal(told().length, before, "the wait is no news");
  await goesOn();
  await until(async () => (await at.tick(), told().length > before), 60_000, "the lead hears of its end");
  for (let n = 0; n < 3; n++) (await sleep(1_000), await at.tick());
  assert.deepEqual(told().slice(before).map((one) => one.input.content.includes(`Run ${a} ended: completed.`)), [true], "once");
}

test("a lead whose person writes while a worker waits at its cap hears nothing of the wait, and of the worker's end once", { timeout: 300_000 }, async (t) => {
  const at = await hosted(t, { faux: new URL("./fixtures/faux-wake-priced.mjs", import.meta.url).pathname });
  const a = await at.worker("a", "Calls []", { max_cost_usd: 0.05 });
  await until(async () => (await at.api("GET", `/runs/${a}`)).body.pending?.kind === "budget", 60_000, "it waits at its cap");
  await writesWhileOneWaits(at, a, true, async () => assert.equal((await at.api("PATCH", `/runs/${a}`, { max_cost_usd: 5 })).status, 200));
});

test("a lead whose person writes while its only open worker's key is spent hears of that worker's end once, when it went on with a new key", { timeout: 300_000 }, async (t) => {
  let refusal;
  const gateway = await startFauxGateway({ text: "Answered.", refuse: () => refusal });
  t.after(() => gateway.close());
  const at = await hosted(t, { faux: null, env: { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "1,2" }, starts: { model_key: "not-a-secret-spent", on_model_key_spent: "wait" } });
  refusal = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" };
  const a = await at.worker("a");
  await until(async () => (await at.api("GET", `/runs/${a}`)).body.pending?.kind === "model_key_spent", 60_000, "it waits for a key");
  refusal = undefined;
  assert.equal((await at.listed("a")).state, "waits", "list says it");
  // Its lead, too, spends only its caller's keys: a message brings one.
  await writesWhileOneWaits(at, a, false, async () => assert.equal((await at.api("POST", `/runs/${a}/messages`, { content: "Go on.", model_key: "not-a-secret-new" })).status, 202), { model_key: "not-a-secret-lead" });
});

const leadHands = (at) => at.hook.got.map(({ sent }) => sent).filter((sent) => sent.trigger_id === teamWakeId(at.lead));
const receipt = (at, sent) => at.store.triggers.firing(sent.trigger_id, sent.firing_id);

async function pastWindow(at, sent, team) {
  const { startBy } = await receipt(at, sent);
  await armed(at.clock, startBy);
  at.clock.to(new Date(startBy).toISOString());
  await until(() => at.clock.timer, 10_000, "looked at the last instant");
  assert.deepEqual(leadHands(at), []);
  at.clock.to(new Date(startBy + 1).toISOString());
  await until(() => at.clock.timer, 10_000, "looked again");
  const news = await at.store.triggers.firings(teamWakeId(at.lead));
  assert.equal(news.length, 1, "one wake as soon as the window passed");
  const hand = await until(async () => (await at.tick(), leadHands(at)[0]), 60_000, "news of the missed window");
  assert.deepEqual(hand.news, [{ team }]);
  assert.ok(hand.input.content.includes(team === "not_started"
    ? "A worker you started did not start: list of the team tool says why."
    : "A message in your team was not delivered: list of the team tool says why."));
  assert.equal((await at.take(hand)).status, 202);
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  await at.tick();
  await until(() => at.clock.timer, 10_000, "a second look");
  assert.equal((await at.store.triggers.firings(teamWakeId(at.lead))).length, 1);
  assert.equal(leadHands(at).length, 1);
}

for (const restart of [false, true]) {
  test(`host window: a start with no run wakes the lead once${restart ? " across a restart" : ""}`, { timeout: 200_000 }, async (t) => {
    const at = await hosted(t);
    const sent = await handedWorker(at, "missing");
    if (restart) await at.restart();
    await pastWindow(at, sent, "not_started");
    assert.equal((await at.listed("missing")).state, "ended: did not start: its host took it and started no run in time");
  });
}

test("host window: a missing start wakes the lead before another worker ends", { timeout: 200_000 }, async (t) => {
  const at = await leading(t, ["busy"]);
  await pastWindow(at, await handedWorker(at, "missing"), "not_started");
  await at.end("busy");
  await until(async () => (await at.tick(), at.handed("busy") === 1), 60_000, "the other worker ended");
  assert.deepEqual(leadHands(at)[1].news, [{ run_id: at.runs.busy, ended: "completed" }]);
});

test("host window: a message never delivered wakes the lead once", { timeout: 200_000 }, async (t) => {
  const at = await leading(t, ["busy"]);
  at.host.hold = true;
  await at.call({ action: "message", name: "busy", content: "More." });
  const sent = await until(async () => {
    await at.tick();
    const [one] = at.sent("message");
    return one && (await receipt(at, one)).state.kind === "awaiting_host_delivery" && one;
  }, 60_000, "message taken");
  await pastWindow(at, sent, "not_delivered");
  await at.end("busy");
});

async function lastSecond(at) {
  const sent = await handedWorker(at, "late");
  const { startBy } = await receipt(at, sent);
  await armed(at.clock, startBy - 500);
  at.clock.to(new Date(startBy - 500).toISOString());
  await until(() => at.clock.timer, 10_000, "the next look");
  assert.equal(at.clock.timer.at, startBy + 1, "look again just after the window closes");
  return sent;
}

test("host window: a run made in the last second tells only its end", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  const made = await at.take(await lastSecond(at));
  assert.equal(made.status, 202);
  const id = made.body.run_id;
  await follow(at.api, id, ["completed"], { deadlineMs: 60_000 });
  await until(async () => (await at.tick(), at.news().includes(id)), 60_000, "the end");
  assert.deepEqual(leadHands(at).flatMap((hand) => hand.news), [{ run_id: id, ended: "completed" }]);
});

test("host window: a stopped lead hears nothing", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  await lastSecond(at);
  assert.equal((await at.api("POST", `/runs/${at.lead}/stop`)).status, 200);
  await at.tick();
  await until(() => at.clock.timer, 10_000, "past the window");
  assert.equal((await at.store.triggers.get(teamWakeId(at.lead))).disabled.reason, WAKE_RESTS);
  assert.deepEqual(await at.store.triggers.firings(teamWakeId(at.lead)), []);
  assert.deepEqual(leadHands(at), []);
});
