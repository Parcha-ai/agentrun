// A team behind the launch hook (trigger-launch-hook.ts): what the host is handed of a lead's start and of a message, and
// what becomes of its answers. The hook's receiver here plays the host: it starts and delivers through the API.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { browserSendMeter, refusalWords, runnerSendDay } from "../dist/browser-sends.js";
import { teamCall } from "../dist/runner/team-rows.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { knownWorkerLimits, LEAD_PAUSED, PERSON_STOPPED, startRowId, TEAM_STOPPED } from "../dist/team.js";
import { endTeam } from "../dist/team-stop.js";
import { ensureTeamWake, teamWakeGoesOn, teamWakeId, waitingWorkers } from "../dist/team-workers.js";
import { OFF_BY_PERSON, REMOVED_BY_PERSON, RUN_STOPPED, WAKE_KEPT_TOO_LONG, WAKE_RESTS, wakeTarget } from "../dist/run-wakes.js";
import { LAUNCH_HOOK_LATE_START_MS } from "../dist/trigger-launch-hook.js";
import { Triggers } from "../dist/triggers.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { openStore } from "../dist/store/index.js";
import { endedReason, NEVER_DELIVERED } from "../dist/store/store.js";
import { waitOverLine, workerWaitsLine } from "../dist/wake-run.js";
import { fakeDesktopProvider } from "./computer-live-support.mjs";
import { connect, deliver, fakeGitHub, PUBLIC } from "./github-support.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { raw, serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, serve, startInProcessRunner, withEnv } from "./support.mjs";
import { armed, fakeClock, hookServer, until } from "./trigger-support.mjs";

const FAUX_TEAM = new URL("./fixtures/faux-team.mjs", import.meta.url).pathname;
const answers = (status, body) => (res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

/** A server whose starts and messages go to a host that takes them, each through the API, unless `host.no` answers.
 *  `starts`: what the host says with every start it makes. `faux` null: the real models' way, over the env's gateway.
 *  `more`: tools the lead and its worker have besides; `runKeys`: a start may hand its run their keys. `computer`: both
 *  agents' own; `serves`: more of the server's options. */
async function hosted(t, { env = {}, faux = FAUX_TEAM, tools: its = ["ask_person"], starts = {}, leadCap, leadHeaders = {}, workspace = true, runKeys, more = [], openStore, watchRunnerStore, computer, serves = {}, log: say } = {}) {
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
  const options = { data, openStore, watchRunnerStore, ...(say ? { log: say } : {}), runKeys, triggerClock: clock, faux: faux ?? undefined, childRuns: {}, apiOnly: workspace, launchHook: { url: hook.url, secret: mintSecret() }, tokens: [{ id: "host", token }], workspaceTokens: workspace ? ["host"] : [], ...serves };
  let server = await (up = serve(t, options));
  const api = (method, path, body, extra) => server.api(method, path, body, { ...headers, ...extra });
  for (const [id, tools, agents] of [["w1", [...its, ...more]], ["lead", ["team", "wake", "ask_person", ...more], ["w1"]]]) {
    const made = await api("POST", "/agents", agent(id, { tools, ...(computer ? { computer } : {}), ...(agents ? { tool_settings: { team: { agents } } } : {}) }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
  }
  const run = await api("POST", "/agents/lead/runs", { input: { content: "Calls []" }, ...starts, max_cost_usd: leadCap }, leadHeaders);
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
  return { api, call, clock, data, dir, headers, hook, host, lead, listed, news, sent, restart, get server() { return server; }, get store() { return store; }, take: (one, extra) => take(server, one, extra), tick, told, worker };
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

test("behind a launch hook the server writes its team numbers on the lead's launch, and none on its worker's", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t, { env: { AGENTRUN_TEAM_OPEN: "7", AGENTRUN_TEAM_STARTS: "9" } });
  const worker = await at.worker("a");
  const bounds = async (run) => (await at.store.runs.launch(run)).body.team_bounds;
  assert.deepEqual([await bounds(at.lead), await bounds(worker)], [{ open: 7, starts: 9 }, undefined]);
});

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

test("a team's only worker whose key is spent wakes its lead once, by its name and why; once it went on with a new key, its end does, once", { timeout: 300_000 }, async (t) => {
  let refusal;
  const gateway = await startFauxGateway({ text: "Answered.", refuse: () => refusal });
  t.after(() => gateway.close());
  const at = await hosted(t, { faux: null, env: { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "1,2" }, starts: { model_key: "not-a-secret-spent", on_model_key_spent: "wait" } });
  // Each firing once: this host brings the lead nothing, so one is handed to it again.
  const told = () => [...new Map(at.hook.got.map((one) => one.sent).filter((one) => one.made_by_run && one.run_id === at.lead).map((one) => [one.firing_id, one])).values()];
  refusal = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" };
  const worker = await at.worker("a");
  const kind = async () => (await at.api("GET", `/runs/${worker}`)).body.pending?.kind;
  await until(async () => (await kind()) === "model_key_spent", 60_000, "it waits for a key");
  assert.notEqual((await at.store.runs.get(worker)).endedAt, null, "its run is over");
  await until(async () => (await at.tick(), told().length > 0), 60_000, "the lead hears that it waits");
  for (let n = 0; n < 3; n++) (await sleep(1_000), await at.tick());
  assert.equal(told().length, 1, "once, though it waits on");
  assert.ok(told()[0].input.content.includes(workerWaitsLine("a", "model_key_spent")), told()[0].input.content);
  assert.ok(!told()[0].input.content.includes("Budget"), "none of the provider's words");
  assert.equal((await at.listed("a")).state, "waits", "list says it");
  refusal = undefined;
  const sent = await at.api("POST", `/runs/${worker}/messages`, { content: "Go on.", model_key: "not-a-secret-new" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await until(async () => (await at.tick(), told().length > 1), 60_000, "the lead hears of its end");
  for (let n = 0; n < 3; n++) (await sleep(1_000), await at.tick());
  assert.equal(told().length, 2, "once");
  assert.ok(told()[1].input.content.includes(`Run ${worker} ended: completed.`) && !told()[1].input.content.includes("waits for its person"), told()[1].input.content);
});

test("a worker's wait that is over by the time its lead's host is asked again is told as over, and no field says that it waits", { timeout: 300_000 }, async (t) => {
  let refusal;
  const gateway = await startFauxGateway({ text: "Answered.", refuse: () => refusal });
  t.after(() => gateway.close());
  const at = await hosted(t, { faux: null, env: { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "1,2" }, starts: { model_key: "not-a-secret-spent", on_model_key_spent: "wait" } });
  const hands = () => at.hook.got.map((one) => one.sent).filter((one) => one.made_by_run && one.run_id === at.lead);
  const waits = workerWaitsLine("a", "model_key_spent");
  refusal = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" };
  const worker = await at.worker("a");
  // Its host ended the turn before it ran: the same wait is told under a new firing, which the host can't take yet.
  at.host.news = answers(409, { code: "wake_unrun", wake: "unrun", retry_after_s: 60 });
  const [first] = await until(async () => (await at.tick(), hands().length > 0 && hands()), 60_000, "the host is asked to wake the lead");
  at.host.news = answers(503, {});
  const next = await until(async () => (await at.tick(), hands().find((one) => one.firing_id !== first.firing_id)), 60_000, "it is asked under a new firing");
  for (const one of [first, next]) assert.deepEqual([one.news, one.input.content.includes(waits)], [[{ run_id: worker, waits: "model_key_spent" }], true], one.input.content);
  refusal = undefined;
  const sent = await at.api("POST", `/runs/${worker}/messages`, { content: "Go on.", model_key: "not-a-secret-new" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await until(async () => (await at.api("GET", `/runs/${worker}`)).body.status === "completed", 60_000, "it went on and ended");
  const before = hands().length;
  at.host.news = undefined;
  const again = await until(async () => (await at.tick(2 * 60_000), hands()[before]), 60_000, "the host is asked again");
  assert.equal(again.firing_id, next.firing_id, "for the same message");
  assert.ok(again.input.content.includes(waitOverLine(waits)), again.input.content);
  assert.ok(!("news" in again), JSON.stringify(again.news));
});

test("each question of a team whose runs hold keys of their own wakes the lead once, as a question", { timeout: 240_000 }, async (t) => {
  // A run started with a key keeps it sealed, and what the run says is withheld from a reader without the seal key.
  const at = await hosted(t, { runKeys: true, more: ["web_search"], starts: { keys: { PARALLEL_API_KEY: "fake-test-key" } } });
  const ask = `Calls ${JSON.stringify([["ask_person", { question: "Which colour?" }]])}`;
  const runs = [];
  for (const name of ["a", "b"]) {
    const run = await at.worker(name, ask);
    runs.push(run);
    await until(async () => (await at.api("GET", `/runs/${run}`)).body.pending?.kind === "question", 60_000, `${name} asks`);
    await until(async () => (await at.tick(), at.news().includes(`Run ${run} asks a question.`)), 60_000, `the lead hears of ${name}`);
  }
  for (const run of runs) assert.notEqual((await at.store.runs.launch(run)).sealed ?? null, null, "it holds a sealed key");
  assert.equal((await at.store.triggers.firings(teamWakeId(at.lead))).length, 2, "the second question tells nothing of the first");
  const waits = await waitingWorkers(at.store, at.lead, true);
  assert.deepEqual(waits.map(({ name, kind }) => [name, kind]), [["a", "question"], ["b", "question"]]);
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

test("a team's news its lead's host asks a moment for is asked again with no try counted, then told", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  at.host.no = { start: answers(409, { code: "team_cap_over", message: "Over." }) };
  at.host.news = (res) => res.writeHead(503, { "retry-after": "30" }).end();
  await at.call({ action: "start", agent_id: "w1", name: "a", content: "x" });
  const hands = () => at.hook.got.map((one) => one.sent).filter((one) => one.made_by_run && one.run_id === at.lead);
  const newsFiring = async () => (await at.store.triggers.firings(teamWakeId(at.lead))).find((one) => one.key === hands()[0]?.firing_id);
  // More hands than the tries a firing has: each one a wait.
  await until(async () => (await at.tick(), hands().length >= 7), 90_000, "asked again and again");
  const waiting = await newsFiring();
  assert.deepEqual([waiting.status, waiting.attempts, waiting.error], ["due", 0, null], JSON.stringify(waiting));
  at.host.news = undefined;
  const before = hands().length;
  const wake = await until(async () => (await at.tick(), hands()[before]), 60_000, "asked once more, and taken");
  assert.equal(new Set(hands().map((one) => one.firing_id)).size, 1, "one firing");
  const brought = await at.take(wake);
  assert.ok(brought.status < 300, JSON.stringify(brought.body));
  await until(async () => (await at.told(at.lead)).some((text) => text.includes("A worker you started did not start")), 60_000, "the lead read it");
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  assert.equal((await at.store.triggers.get(teamWakeId(at.lead))).failuresInARow, 0);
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

for (const stopped of [false, true]) test(`a lead's message to a worker that rests for want of a computer ${stopped ? "and that a person stopped as it waited opens nothing" : "opens it through its host, once, and is read once"}`, { timeout: 240_000 }, async (t) => {
  const provider = await fakeDesktopProvider({ resources: { cpus: 2, memoryMb: 4096 } }).load();
  let none;
  const create = async (spec, context) => (none && context.requestId.includes(none) ? { ok: false, error: { code: "limit", message: "none free" } } : await provider.create(spec, context));
  const at = await hosted(t, { computer: { kind: "desktop", provider: "e2b" }, env: { E2B_API_KEY: "fake-test-key" }, serves: { computers: { load: async () => ({ ...provider, create }) }, runnerTiming: { computerBackoffMs: stopped ? 60_000 : 5 } } });
  const work = `Calls ${JSON.stringify([["team", { action: "list" }]])}`;
  const a = await at.worker("a", work);
  await follow(at.api, a, ["completed"], { deadlineMs: 60_000 });
  const page = async () => (await at.api("GET", `/runs/${a}`)).body;
  const write = async (words, n) => {
    await at.call({ action: "message", name: "a", content: `${words} ${work}` });
    await until(async () => (await at.tick(), at.sent("message").length === n), 60_000, `handed ${n}`);
    await Promise.all(at.host.asks);
  };
  none = a;
  await write("Once more.", 1);
  if (stopped) {
    await until(async () => (await page()).computer_wait, 60_000, "it waits for its computer");
    assert.equal((await at.api("POST", `/runs/${a}/stop`)).body.stopped, true);
  }
  await until(async () => (await at.store.runs.get(a)).state === "stopped", 90_000, "it rests");
  assert.deepEqual((await page()).pending.computer_unavailable, stopped ? undefined : { reason: "capacity" });
  none = undefined;
  const times = async (words) => (await at.told(a)).join("\n").split(words).length - 1;
  if (stopped) {
    assert.equal(await at.call({ action: "message", name: "a", content: `And again. ${work}` }), "team: This worker takes no messages from its team until its person writes to it.");
    await at.tick();
    return assert.deepEqual([at.sent("message").length, (await at.store.runs.get(a)).state, await times("And again.")], [1, "stopped", 0]);
  }
  await write("And again.", 2);
  await follow(at.api, a, ["completed"], { deadlineMs: 90_000 });
  assert.deepEqual([at.host.taken.map(([, status]) => status), await times("Once more."), await times("And again.")], [[202, 202, 202], 1, 1]);
});

test("a team's message refused after it was accepted keeps its message id", { timeout: 200_000 }, async (t) => {
  let runner;
  const at = await hosted(t, { watchRunnerStore: store => { runner = store; } });
  const a = await at.worker("a");
  await follow(at.api, a, ["completed"], { deadlineMs: 60_000 });
  const one = runner.claim, many = runner.runs.claimMany;
  runner.claim = function (id, name, ...rest) { return id === a && name !== "prior" ? Promise.resolve(null) : one.call(this, id, name, ...rest); };
  runner.runs.claimMany = (name, count, options) => many(name, count, { ...options, except: [...(options.except ?? []), a] });
  try {
    at.host.hold = true;
    await at.call({ action: "message", name: "a", content: "One more thing." });
    await until(async () => (await at.tick(), at.sent("message").length === 1), 60_000, "handed");
    const [sent] = at.sent("message");
    const first = await at.take(sent);
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(first.body.message_id, sent.firing_id);
    const messages = async () => (await at.store.commands(a, 0)).filter(c => c.body?.message_id === sent.firing_id);
    const [row] = await messages();
    const claim = await runner.claim(a, "prior", { leaseMs: 60_000 });
    await runner.take(claim, row.id, "refused", NEVER_DELIVERED);
    await runner.runs.update(claim, { state: "ended", outcome: "completed" });
    const again = await at.take(sent);
    assert.equal(again.status, 202, JSON.stringify(again.body));
    assert.equal(again.body.message_id, first.body.message_id);
    assert.equal(again.headers.get("idempotent-replayed"), "true");
    assert.deepEqual((await messages()).map(c => c.id), [row.id]);
    const firing = await at.store.triggers.firing(sent.trigger_id, sent.firing_id);
    assert.deepEqual([firing.status, firing.reason], ["skipped", NEVER_DELIVERED]);
    assert.deepEqual((await at.listed("a")).messages_not_delivered, [NEVER_DELIVERED]);
  } finally {
    runner.claim = one;
    runner.runs.claimMany = many;
  }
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

test("a message the host took, whose worker its person stops before it is brought, is refused, and the lead hears once that it was not delivered", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  const { run } = await atWork(t, at, "a");
  at.host.hold = true;
  assert.deepEqual(await at.call({ action: "message", name: "a", content: "One more thing." }), { sent: "a" });
  await until(async () => (await at.tick(), at.sent("message").length === 1), 60_000, "handed");
  const [sent] = at.sent("message");
  const firing = () => at.store.triggers.firing(sent.trigger_id, sent.firing_id);
  await until(async () => (await firing()).state.kind === "awaiting_host_delivery", 30_000, "taken");
  assert.equal((await at.api("POST", `/runs/${run}/stop`)).status, 200);
  await stateIs(at, run, "stopped");
  // The host brings it twice: the second finds its firing over.
  assert.deepEqual([(await at.take(sent)).status, (await at.take(sent)).status], [409, 422]);
  assert.deepEqual([(await firing()).status, (await firing()).reason], ["skipped", PERSON_STOPPED]);
  const told = (await at.store.triggers.firings(teamWakeId(at.lead))).filter(({ payload }) => payload?.includes("not delivered"));
  assert.deepEqual(told.map(({ payload }) => payload), [`A message to a was not delivered. ${PERSON_STOPPED}`]);
  assert.ok(!(await at.store.commands(run, 0)).some(({ body }) => body?.message_id === sent.firing_id), "nothing was written to the worker");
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

for (const [what, off, window] of [
  ["a person turns it off", async (at, wake) => assert.equal((await at.api("PATCH", `/triggers/${wake.id}`, { enabled: false })).status, 200)],
  // A wake of one time is off once its time came: the lead hears once the host may no longer bring it.
  ["its agent is archived", async (at) => assert.equal((await at.api("POST", "/agents/w1/archive")).status, 200), LAUNCH_HOOK_LATE_START_MS + 60_000],
]) {
  test(`a worker asleep on a wake that its host has, and ${what}: its lead is told once that it ended`, { timeout: 200_000 }, async (t) => {
    const at = await hosted(t, { tools: ["wake"] });
    const a = await at.worker("a", `Calls ${JSON.stringify([["wake", { action: "set", reason: "Look again.", in_s: 60 }]])}`);
    await follow(at.api, a, ["completed"], { deadlineMs: 60_000 });
    const news = async (worker) => (await at.store.triggers.firings(teamWakeId(at.lead))).filter(({ attrs }) => attrs?.worker === worker).length;
    const wake = (await at.store.triggers.list("w1")).find(({ target }) => target.wake && target.run_id === a);
    await until(async () => (await at.tick(61_000), (await at.store.triggers.wakesAtHost(a)).length > 0), 60_000, "its host has the wake");
    // A later worker's end told: the server has read this one's end, with its wake as it stood.
    await follow(at.api, await at.worker("b"), ["completed"], { deadlineMs: 60_000 });
    await until(async () => (await at.tick(), (await news("b")) > 0), 60_000, "the lead hears of a later one");
    assert.equal(await news("a"), 0, "it sleeps");
    await off(at, wake);
    await until(async () => (window && (await at.tick(window)), (await news("a")) > 0), 30_000, "the lead hears of it");
    for (let n = 0; n < 2; n++) await at.tick();
    assert.equal(await news("a"), 1);
  });
}

for (const held of ["is due", "is with its host"]) {
  test(`news of a pull request ${held} as its connection goes: the host may deliver it no more, so the lead hears of the end at once, once; a turn after the wake is on again ends anew`, { timeout: 280_000 }, async (t) => {
    const github = await fakeGitHub(t);
    const at = await hosted(t, { tools: ["wake"], workspace: false, serves: { publicUrl: PUBLIC, githubApi: github.url } });
    await connect(at.server);
    const send = async (event, payload) => assert.ok((await deliver(at.server.baseUrl, github.app.webhook_secret, event, payload)).status < 300);
    const installation = (action) => send("installation", { action, installation: { id: 777, account: { login: "acme" }, app_id: 4242 } });
    const news = async (worker) => (await at.store.triggers.firings(teamWakeId(at.lead))).filter(({ attrs }) => attrs?.worker === worker || attrs?.workers?.includes(worker)).length;
    const asleep = async (name, number) => {
      const run = await at.worker(name, `Calls ${JSON.stringify([["wake", { action: "set", reason: "Look again.", pull_request: { repository: "acme/widgets", number } }]])}`);
      await follow(at.api, run, ["completed"], { deadlineMs: 60_000 });
      return { name, run, number, wake: (await at.store.triggers.list("w1")).find(({ target }) => target.wake && target.run_id === run) };
    };
    const [a, c] = [await asleep("a", 12), await asleep("c", 13)];
    // A later worker's end told: the server has read these two ends, with their wakes as they stood.
    await follow(at.api, await at.worker("b"), ["completed"], { deadlineMs: 60_000 });
    await until(async () => (await at.tick(), (await news("b")) > 0), 60_000, "the lead hears of a later one");
    for (const { number } of [a, c]) {
      const page = `https://github.com/acme/widgets/pull/${number}`;
      await send("pull_request_review", { action: "submitted", repository: { full_name: "acme/widgets" }, installation: { id: 777 }, sender: { login: "ada" }, pull_request: { number, html_url: page, head: { sha: "a".repeat(40) } }, review: { id: number, state: "approved", html_url: `${page}#pullrequestreview-1`, author_association: "MEMBER", user: { login: "ada", type: "User" } } });
    }
    const firing = async ({ wake }) => (await at.store.triggers.firings(wake.id))[0];
    const handed = ({ wake }) => at.hook.got.map((one) => one.sent).find((one) => one.trigger_id === wake.id && one.kind === "message");
    const atHost = async ({ run }) => (await at.store.triggers.wakesAtHost(run)).length;
    await until(async () => (await firing(a))?.status && (await firing(c))?.status, 30_000, "both have news");
    if (held === "is with its host") await until(async () => (await at.tick(61_000), (await atHost(a)) && (await atHost(c))), 60_000, "their host has both");
    assert.deepEqual([await news("a"), await news("c"), await atHost(a) > 0], [0, 0, held === "is with its host"], "each waits for its turn");
    github.installations.delete(777);
    await installation("deleted");
    // No clock moves: no firing is dropped, and neither has had a turn.
    await until(async () => (await news("a")) > 0 && (await news("c")) > 0, 30_000, "the lead hears of both at once");
    assert.deepEqual([await news("a"), await news("c"), (await firing(a)).status === "skipped"], [1, 1, false]);
    if (held === "is with its host") {
      const refused = await at.take(handed(a));
      assert.match(refused.body.error?.message ?? "", /its wake is over: nothing is delivered for it/);
    }

    github.installations.set(777, { account: "acme", suspended_at: null });
    await installation("created");
    assert.equal((await at.api("PATCH", `/triggers/${c.wake.id}`, { enabled: true })).status, 200);
    if (held === "is due") await until(async () => (await at.tick(61_000), handed(c)), 60_000, "its host is handed the news");
    const taken = await at.take(handed(c));
    assert.equal(taken.status, 202, JSON.stringify(taken.body));
    await follow(at.api, c.run, ["completed"], { deadlineMs: 60_000, done: (rows) => rows.filter(isMessageRow).length > 0 });
    assert.equal((await at.api("PATCH", `/triggers/${c.wake.id}`, { enabled: false })).status, 200);
    await until(async () => (await at.tick(), (await news("c")) > 1), 60_000, "the lead hears of the new end");
    assert.equal(await news("c"), 2);

    // One piece of news written for the lead is one row of its team's wake: of a's end, of b's, and of c's two.
    const written = async () => (await at.store.triggers.firings(teamWakeId(at.lead))).map(({ key }) => key).sort();
    const before = await written();
    assert.equal(before.length, 4);
    await until(async () => (await at.tick(2 * 24 * 60 * 60_000), (await firing(a)).status === "skipped"), 60_000, "a's pull request news is dropped");
    assert.equal((await firing(a)).reason, WAKE_KEPT_TOO_LONG);
    for (let n = 0; n < 2; n++) await at.tick();
    assert.deepEqual(await written(), before, "not again as the firing is dropped");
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

/** A turn that stays at work until `file` is there. */
const held = (file) => `Calls ${JSON.stringify([["team", { action: "list" }]])}\nHold until ${file}.`;
/** A file a held turn waits for, written at the test's end at the latest: no turn waits for ever. */
function gate(t, at, name) {
  const file = join(at.dir, name);
  const open = () => writeFile(file, "");
  t.after(open);
  return { file, open };
}
const rowOf = (at, name) => at.store.triggers.get(startRowId(at.lead, name));
const offOf = async (at, name) => (await rowOf(at, name)).disabled?.reason;
const restOf = async (at) => (await at.store.triggers.get(teamWakeId(at.lead))).disabled?.reason;
/** How often the lead's wake holds the news that `run` ended. */
const endsTold = async (at, run) => (await at.store.triggers.firings(teamWakeId(at.lead))).filter((one) => String(one.payload).includes(`Run ${run} ended`)).length;
/** How many wakes told the lead's host that `run` ended (one the host has not brought is handed to it again, and a firing
 *  loses its words once it is dropped). */
const endsHanded = (at, run) => new Set(at.hook.got.map((one) => one.sent).filter((one) => one.made_by_run && one.run_id === at.lead && one.input.content.includes(`Run ${run} ended`)).map((one) => one.firing_id)).size;
const wakeFirings = async (at) => (await at.store.triggers.firings(teamWakeId(at.lead))).length;
const runOf = (at, run) => at.store.runs.get(run);
const stateIs = (at, run, state) => until(async () => (await runOf(at, run)).state === state, 60_000, `${run} is ${state}`);
/** The person's own message to run `run`. */
const write = async (at, run, content) => {
  const sent = await at.api("POST", `/runs/${run}/messages`, { content });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
};
const stopLead = async (at) => {
  const stopped = await at.api("POST", `/runs/${at.lead}/stop`);
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
};
/** A worker at work, until its gate opens. */
const atWork = async (t, at, name) => {
  const until_ = gate(t, at, name);
  const run = await at.worker(name, held(until_.file));
  await follow(at.api, run, ["working"], { deadlineMs: 60_000 });
  return { run, open: until_.open };
};
/** Its person writes to stopped worker `run`, which is then at work until the gate opens. */
const again = async (t, at, run, name) => {
  const next = gate(t, at, `${name}.again`);
  await write(at, run, held(next.file));
  await follow(at.api, run, ["working"], { deadlineMs: 60_000 });
  return next;
};
/** Time enough for a run's end to have been told to the lead, had it been news. */
const settled = async (at) => {
  for (let n = 0; n < 3; n++) (await sleep(1_000), await at.tick());
};

for (const how of ["at work", "at rest"]) {
  test(`a lead stopped ${how}: a worker its person writes to is stopped no longer, and its end wakes no lead`, { timeout: 200_000 }, async (t) => {
    const at = await hosted(t);
    const a = await atWork(t, at, "a");
    if (how === "at work") {
      const turn = gate(t, at, "lead");
      await write(at, at.lead, held(turn.file));
      await follow(at.api, at.lead, ["working"], { deadlineMs: 60_000 });
    }
    await stopLead(at);
    await stateIs(at, a.run, "stopped");
    await stateIs(at, at.lead, how === "at work" ? "stopped" : "ended");
    assert.equal(await offOf(at, "a"), TEAM_STOPPED);
    assert.equal(await restOf(at), WAKE_RESTS);
    const lead = await runOf(at, at.lead);

    const next = await again(t, at, a.run, "a");
    assert.equal(await offOf(at, "a"), undefined, "off the mark as it opens, not at its end");
    await until(async () => (await at.listed("a")).state === "working", 60_000, "list says it works");
    await next.open();
    await stateIs(at, a.run, "ended");
    await settled(at);
    assert.equal((await at.listed("a")).state, "ended: completed");
    assert.equal(await endsTold(at, a.run), 0);
    assert.equal(await restOf(at), WAKE_RESTS, "the lead is as its person left it");
    const after = await runOf(at, at.lead);
    assert.deepEqual([after.state, after.epoch], [lead.state, lead.epoch]);
  });
}

test("a lead started again hears of its restarted worker's end once and writes to it, not to the one that stayed stopped; stopped once more, it stops both", { timeout: 300_000 }, async (t) => {
  const at = await hosted(t);
  const c = await at.worker("c");
  await follow(at.api, c, ["completed"], { deadlineMs: 60_000 });
  await until(async () => (await at.tick(), endsHanded(at, c) === 1), 60_000, "c's end told");
  const a = await atWork(t, at, "a");
  const b = await atWork(t, at, "b");
  await stopLead(at);
  for (const { run } of [a, b]) await stateIs(at, run, "stopped");
  const next = await again(t, at, a.run, "a");

  await write(at, at.lead, "Calls []");
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  assert.equal(await restOf(at), undefined, "its wake takes news again");
  assert.equal(await endsTold(at, a.run), 0, "it has not ended");
  await next.open();
  await until(async () => (await at.tick(), at.news().includes(`Run ${a.run} ended: completed.`)), 60_000, "its end is told");
  await settled(at);
  assert.deepEqual([endsHanded(at, a.run), endsHanded(at, b.run), endsHanded(at, c), await wakeFirings(at)], [1, 0, 1, 2], "each end once, none again");
  assert.equal((await at.listed("a")).state, "ended: completed");
  assert.equal((await at.call({ action: "read", name: "a" })).name, "a");

  const last = gate(t, at, "a.last");
  assert.deepEqual(await at.call({ action: "message", name: "a", content: `Go on.\n${held(last.file)}` }), { sent: "a" });
  assert.match(await at.call({ action: "message", name: "b", content: "You too." }), /that worker was stopped/);
  await until(async () => (await at.tick(), (await at.told(a.run)).some((text) => text.includes("Go on."))), 60_000, "a reads it");
  await follow(at.api, a.run, ["working"], { deadlineMs: 60_000 });
  assert.equal((await runOf(at, b.run)).state, "stopped");

  await stopLead(at);
  await stateIs(at, a.run, "stopped");
  for (const name of ["a", "b", "c"]) assert.equal(await offOf(at, name), TEAM_STOPPED, name);
  assert.equal(await restOf(at), WAKE_RESTS);
  await settled(at);
  assert.deepEqual([endsHanded(at, a.run), await wakeFirings(at)], [1, 2], "the stop is no news");
});

test("a worker's start row stands as before the stop once its person writes: turned off or removed stays so, and its end is told", { timeout: 300_000 }, async (t) => {
  const at = await hosted(t);
  const a = await atWork(t, at, "a");
  const b = await atWork(t, at, "b");
  assert.ok((await at.api("DELETE", `/triggers/${startRowId(at.lead, "a")}`)).status < 300);
  await at.store.triggers.update(startRowId(at.lead, "b"), { disabled: { at: new Date().toISOString(), reason: OFF_BY_PERSON } });
  const prior = new Map();
  for (const name of ["a", "b"]) prior.set(name, (await rowOf(at, name)).disabled);
  // The lead's own stop of one worker leaves the same mark, and the lead goes on.
  for (const name of ["a", "b"]) assert.deepEqual(await at.call({ action: "stop", name }), { stopped: name });
  for (const [{ run }, name, before] of [[a, "a", REMOVED_BY_PERSON], [b, "b", OFF_BY_PERSON]]) {
    await stateIs(at, run, "stopped");
    assert.equal(await offOf(at, name), TEAM_STOPPED);
    const next = await again(t, at, run, name);
    assert.equal(await offOf(at, name), before);
    assert.deepEqual((await rowOf(at, name)).disabled, prior.get(name));
    await next.open();
    await until(async () => (await at.tick(), (await endsTold(at, run)) === 1), 60_000, `${name}'s end is told`);
    assert.equal((await rowOf(at, name)).enabled, false);
  }
});

test("a person's message that is there as the stop ends the turn, or comes while the stop is on its way, takes the mark off too", { timeout: 300_000 }, async (t) => {
  const at = await hosted(t);
  const a = await atWork(t, at, "a");
  const b = await atWork(t, at, "b");
  // With no runner there, the stop and both messages wait for the next one.
  await at.server.closeRunner();
  const first = gate(t, at, "a.again");
  const second = gate(t, at, "b.again");
  await write(at, a.run, held(first.file));
  await stopLead(at);
  assert.equal(await offOf(at, "a"), TEAM_STOPPED, "written before the stop");
  await write(at, b.run, held(second.file));
  assert.equal(await offOf(at, "b"), undefined, "written after it: at once");
  const close = await startInProcessRunner(at.data, { faux: FAUX_TEAM, childRuns: {}, mcpOwn: at.server.own, serverFacts: at.server.serverFacts });
  t.after(close);
  await until(async () => (await offOf(at, "a")) === undefined, 60_000, "off as the run goes on");
  for (const { run } of [a, b]) await follow(at.api, run, ["working"], { deadlineMs: 60_000 });
  await write(at, at.lead, "Calls []");
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  for (const name of ["a", "b"]) assert.deepEqual(await at.call({ action: "message", name, content: "One more thing." }), { sent: name });
  await Promise.all([first.open(), second.open()]);
  for (const { run } of [a, b]) await until(async () => (await at.tick(), (await endsTold(at, run)) > 0), 60_000, "its end is told");
});

/** A database that refuses one kind of write, as a server that ended before it: `what` of `table` where `when`. */
async function refusing(at, what, table, when) {
  const db = await raw(process.env.AGENTRUN_STORE_SCHEMA ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(at.data, "store.sqlite"));
  if (db.kind === "postgres") {
    await db.exec("CREATE FUNCTION refuse_a_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'the server ended here'; END $$");
    await db.exec(`CREATE TRIGGER refuse_a_write BEFORE ${what} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION refuse_a_write()`);
  } else await db.exec(`CREATE TRIGGER refuse_a_write BEFORE ${what} ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'the server ended here'); END`);
  return async () => {
    await db.exec(db.kind === "postgres" ? `DROP TRIGGER refuse_a_write ON ${table}; DROP FUNCTION refuse_a_write()` : "DROP TRIGGER refuse_a_write");
    await db.close();
  };
}

test("a server that ends between the message and the mark leaves the worker stopped and no message", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  const a = await atWork(t, at, "a");
  await stopLead(at);
  await stateIs(at, a.run, "stopped");
  const whole = async () => [await offOf(at, "a"), await restOf(at), (await runOf(at, a.run)).state, (await at.store.commands(a.run, 0)).length];
  const before = await whole();
  assert.deepEqual(before.slice(0, 3), [TEAM_STOPPED, WAKE_RESTS, "stopped"]);
  for (const [what, table, when] of [
    ["INSERT", "commands", "NEW.kind = 'steer'"],
    ["UPDATE", "triggers", "OLD.disabled IS NOT NULL AND NEW.disabled IS NULL"],
  ]) {
    const mend = await refusing(at, what, table, when);
    const sent = await at.api("POST", `/runs/${a.run}/messages`, { content: "Go on." });
    assert.ok(sent.status >= 500, `${table}: ${JSON.stringify(sent.body)}`);
    await mend();
    assert.deepEqual(await whole(), before, `${what} on ${table} refused`);
  }
  const next = await again(t, at, a.run, "a");
  assert.equal(await offOf(at, "a"), undefined);
  await next.open();
});

test("only a person's message takes the mark off: a trigger's, a wake's, the lead's and another worker's are refused", { timeout: 300_000 }, async (t) => {
  const at = await hosted(t, { tools: ["wake", "ask_person"] });
  // A cap of its own, without which no trigger may message it.
  const capped = async (name, content) => {
    assert.equal((await at.call({ action: "start", agent_id: "w1", name, content, max_cost_usd: 5 })).name, name);
    return until(async () => (await at.tick(), (await at.store.runs.list({ labels: { started_by: at.lead } })).find((one) => one.labels.worker === name)?.id), 60_000, `worker ${name}`);
  };
  const turn = gate(t, at, "a");
  const a = await capped("a", `Calls ${JSON.stringify([["wake", { action: "set", reason: "Look again.", in_s: 86_400 }]])}\nHold until ${turn.file}.`);
  await until(async () => (await at.store.triggers.list("w1")).some((row) => row.target.wake && row.target.run_id === a), 60_000, "its wake is set");
  // A trigger of the person's that messages it, written to the store: this server's API makes none.
  const poke = `trg_${randomBytes(12).toString("hex")}`;
  await at.store.triggers.create({ id: poke, agentId: "w1", name: "poke", enabled: false, source: { kind: "schedule", at: new Date().toISOString() }, target: { kind: "message_run", run_id: a, input: { content: "A trigger's words." } }, nextAt: null, catchupWindowS: 3600 });
  const b = await atWork(t, at, "b");
  await stopLead(at);
  for (const run of [a, b.run]) await stateIs(at, run, "stopped");
  const next = await again(t, at, b.run, "b");
  const untouched = async (who) => assert.deepEqual([await offOf(at, "a"), (await runOf(at, a)).state], [TEAM_STOPPED, "stopped"], who);

  assert.match(await at.call({ action: "message", name: "a", content: "The lead's words." }), /that worker was stopped/);
  assert.match(await at.call({ action: "message", to: "a", content: "Another worker's words." }, b.run), /that worker was stopped/);
  await untouched("the team's messages");
  // The wake the stop put to rest, set again as one left behind would be.
  const wake = (await at.store.triggers.list("w1")).find((row) => row.target.wake && row.target.run_id === a);
  await at.store.triggers.update(wake.id, { enabled: true, disabled: null, nextAt: Math.ceil(Date.now() / 1000) * 1000 });
  await at.store.triggers.update(poke, { enabled: true, nextAt: Math.ceil(Date.now() / 1000) * 1000 });
  await until(async () => (await at.tick(), (await at.store.triggers.firings(wake.id)).some((one) => one.status === "skipped")), 60_000, "the wake's is skipped");
  // The trigger's is handed to the server's host, which brings it: the server does not take it.
  const brought = () => at.host.taken.find(([kind]) => kind === "message");
  await until(async () => (await at.tick(), brought() !== undefined), 60_000, "the trigger's is brought");
  assert.ok(brought()[1] >= 400, JSON.stringify(brought()));
  await untouched("a trigger's and a wake's");

  // As the store takes them, where a stop came between the check above and the write: a row that names its writer is no
  // person's, whichever door it takes.
  const origin = { kind: "trigger", trigger_id: poke, source: "schedule", owner: false };
  await at.store.runs.reopen(a, { kind: "steer", body: { text: "A trigger's words.", answers: false, origin } });
  assert.equal(await offOf(at, "a"), TEAM_STOPPED);
  await at.store.command(a, { kind: "steer", body: { text: "A trigger's words.", answers: false, origin } });
  assert.equal(await offOf(at, "a"), TEAM_STOPPED);
  await next.open();
});

test("a trigger's message that opens a lead stopped at rest, and a restarted worker's message to another, leave the lead's wake at rest", { timeout: 300_000 }, async (t) => {
  const at = await hosted(t);
  const a = await atWork(t, at, "a");
  const b = await atWork(t, at, "b");
  await stopLead(at);
  for (const { run } of [a, b]) await stateIs(at, run, "stopped");
  assert.equal(await restOf(at), WAKE_RESTS);
  const origin = { kind: "trigger", trigger_id: startRowId(at.lead, "a"), source: "schedule", owner: false };
  await at.store.runs.reopen(at.lead, { kind: "steer", body: { text: "A trigger's words.", answers: false, origin } });
  assert.equal(await restOf(at), WAKE_RESTS);
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });

  const first = await again(t, at, a.run, "a");
  const second = await again(t, at, b.run, "b");
  assert.deepEqual(await at.call({ action: "message", to: "b", content: "Mine is ready." }, a.run), { sent: "b" });
  assert.equal(await restOf(at), WAKE_RESTS);
  await Promise.all([first.open(), second.open()]);
  for (const { run } of [a, b]) await stateIs(at, run, "ended");
  await settled(at);
  assert.deepEqual([await endsTold(at, a.run), await endsTold(at, b.run)], [0, 0]);
});

test("a restarted worker occupies exactly one of the five places", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  const a = await atWork(t, at, "a");
  await stopLead(at);
  await stateIs(at, a.run, "stopped");
  await write(at, at.lead, "Calls []");
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  const next = await again(t, at, a.run, "a");
  at.host.hold = true;
  const start = (name) => at.call({ action: "start", agent_id: "w1", name, content: "Hello." });
  for (const name of ["b", "c", "d", "e"]) assert.equal((await start(name)).name, name);
  assert.match(await start("f"), /5 workers are open/);
  await next.open();
  await stateIs(at, a.run, "ended");
  assert.equal((await start("f")).name, "f");
});

test("a restarted worker spends under its own cap and counts once under its lead's, and one at its cap spends no more", { timeout: 300_000 }, async (t) => {
  // Made-up prices: a turn of 1000 tokens in and 100 out costs $1.20.
  const gateway = await startFauxGateway({ text: "Answered.", usage: { input: 1_000, output: 100 } });
  t.after(() => gateway.close());
  const at = await hosted(t, { faux: null, env: { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "1000,2000" }, starts: { model_key: "not-a-secret" }, leadCap: 20 });
  const start = async (name, max_cost_usd) => at.call({ action: "start", agent_id: "w1", name, content: "Hello.", max_cost_usd }, at.lead, 20);
  const runNamed = (name) => until(async () => (await at.tick(), (await at.store.runs.list({ labels: { started_by: at.lead } })).find((one) => one.labels.worker === name)?.id), 60_000, `worker ${name}`);
  const costOf = async (run) => (await at.api("GET", `/runs/${run}`)).body.cost;
  const spentByEnded = async () => Number(/ended ones spent \$([0-9.]+)/.exec(await start("too-much", 100))[1]);

  assert.equal((await start("a", 6)).name, "a");
  const a = await runNamed("a");
  await follow(at.api, a, ["completed"], { deadlineMs: 60_000 });
  // One whose cap is below what its next step needs: paused at its limit, nothing spent.
  assert.equal((await start("small", 1)).name, "small");
  const small = await runNamed("small");
  const pausedAtCap = () => until(async () => (await at.api("GET", `/runs/${small}`)).body.pending?.kind === "budget", 60_000, "small is paused at its cap");
  await pausedAtCap();
  await stopLead(at);
  await stateIs(at, small, "stopped");
  const once = (await costOf(a)).usd;
  assert.equal(once, 1.2);
  assert.equal(await spentByEnded(), once);

  const sent = await at.api("POST", `/runs/${a}/messages`, { content: "Go on.", model_key: "not-a-secret" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await until(async () => (await costOf(a)).usd > once && (await runOf(at, a)).state === "ended", 60_000, "it spent more");
  const cost = await costOf(a);
  assert.equal(cost.cap_usd, 6, "its own cap still");
  assert.deepEqual([cost.usd, await spentByEnded()], [2.4, 2.4], "all it spent, once");

  // The one at its cap, as any run at it: its person's message is taken, and the run stands at the cap with no model call.
  const calls = gateway.requests.length;
  const full = await at.api("POST", `/runs/${small}/messages`, { content: "Go on.", model_key: "not-a-secret" });
  assert.equal(full.status, 202, JSON.stringify(full.body));
  await pausedAtCap();
  assert.equal(await offOf(at, "small"), undefined);
  assert.deepEqual([(await costOf(small)).usd, (await costOf(small)).cap_usd, gateway.requests.length], [0, 1, calls]);
});

test("a team that spent its cap cannot message a restarted worker with room under its own cap", { timeout: 200_000 }, async (t) => {
  const gateway = await startFauxGateway({ text: "Answered.", usage: { input: 1_000, output: 100 } });
  t.after(() => gateway.close());
  const at = await hosted(t, { faux: null, env: { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "1000,2000" }, starts: { model_key: "not-a-secret" }, leadCap: 8 });
  const a = await at.worker("a", "Hello.", { max_cost_usd: 6 });
  await follow(at.api, a, ["completed"], { deadlineMs: 60_000 });
  await stopLead(at);
  const again = async (run) => {
    const sent = await at.api("POST", `/runs/${run}/messages`, { content: "Go on.", model_key: "not-a-secret" });
    assert.equal(sent.status, 202);
    await stateIs(at, run, "ended");
  };
  await again(at.lead);
  await again(a);
  // The worker has spent $2.40 in two turns. Give the lead the remaining $5.60 of the team's $8.
  const db = await raw(process.env.AGENTRUN_STORE_SCHEMA ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(at.data, "store.sqlite"));
  try { await db.run("UPDATE runs SET cost_usd = ? WHERE id = ?", 5.6, at.lead); } finally { await db.close(); }
  const cost = (await at.api("GET", `/runs/${a}`)).body.cost;
  assert.deepEqual([cost.usd, cost.cap_usd], [2.4, 6]);
  const refused = await at.call({ action: "message", name: "a", content: "One more turn." }, at.lead, 8);
  assert.match(refused, /not sent: a has ended.*ended ones spent \$2\.4: \$0 is left/);
  assert.equal((await runOf(at, a)).state, "ended");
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
async function leading(t, names, given) {
  const at = await hosted(t, given);
  const dir = await scratch(t);
  const runs = {};
  for (const name of names) runs[name] = await at.worker(name, `Calls ${JSON.stringify([["team", { action: "list" }]])}\nHold until ${join(dir, name)}.`);
  for (const name of names) await follow(at.api, runs[name], ["working"], { deadlineMs: 60_000 });
  const wake = () => at.store.triggers.get(teamWakeId(at.lead));
  const end = async (name) => { writeFileSync(join(dir, name), ""); await follow(at.api, runs[name], ["completed"], { deadlineMs: 60_000 }); };
  return Object.assign(at, {
    runs, end, wake,
    /** On or off, and why. */
    stands: async () => { const { enabled, disabled } = await wake(); return [enabled, disabled?.reason ?? null]; },
    /** Until its wake rests and none of its news is still to come. */
    rests: () => until(async () => (await at.tick(), (await wake()).disabled?.reason === WAKE_RESTS && (await at.store.triggers.pending(teamWakeId(at.lead))).every((one) => one.status !== "due")), 60_000, "the lead's wake rests"),
    /** The workers whose news the lead's own read says no turn heard. */
    missed: async () => (await at.api("GET", `/runs/${at.lead}`)).body.wake_missed?.workers,
    write: async (extra = {}) => { const { status } = await at.api("POST", `/runs/${at.lead}/messages`, { content: "Calls []", ...extra }); await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 }); return status; },
    /** The hands of the lead's own wake that name worker `name`'s run. */
    handed: (name) => new Set(at.hook.got.map((one) => one.sent).filter((one) => one.made_by_run && one.run_id === at.lead && one.input.content.includes(runs[name])).map((one) => one.firing_id)).size,
  });
}
const REST = answers(403, { code: "no_access", message: "No.", wake: "rest" });

test("a lead's message restores news after a lasting delivery refusal and the worker's end is told once", { timeout: 200_000 }, async (t) => {
  const at = await leading(t, ["a", "b"]);
  at.host.news = REST;
  await at.end("a");
  await at.rests();
  at.host.news = undefined;
  assert.deepEqual(await at.call({ action: "message", name: "b", content: "Finish your work." }), { sent: "b" });
  assert.deepEqual(await at.stands(), [true, null]);
  await until(async () => (await at.tick(), at.host.taken.some(([kind, status]) => kind === "message" && status === 202)), 60_000, "message delivered");
  await at.end("b");
  await until(async () => (await at.tick(), (await at.told(at.runs.b)).some((text) => text.includes("Finish your work."))), 60_000, "b reads it");
  await until(async () => (await at.tick(), endsHanded(at, at.runs.b) === 1), 60_000, "b's end is told");
  await settled(at);
  // No turn of the lead heard of a's end: it is told with b's.
  assert.deepEqual([endsHanded(at, at.runs.a), endsHanded(at, at.runs.b)], [2, 1]);
  assert.ok(wakeHands(at).at(-1).input.content.includes(`Run ${at.runs.a} ended`));
});

test("a lead's message after a trigger reopened a stopped lead leaves its worker's end untold", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  const a = await atWork(t, at, "a");
  await stopLead(at);
  await stateIs(at, a.run, "stopped");
  const wake = () => at.store.triggers.get(teamWakeId(at.lead));
  const stopped = (await wake()).disabled;
  assert.equal(stopped.reason, WAKE_RESTS);
  const origin = { kind: "trigger", trigger_id: startRowId(at.lead, "a"), source: "schedule", owner: false };
  await at.store.runs.reopen(at.lead, { kind: "steer", body: { text: "A trigger's words.", answers: false, origin } });
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  const next = await again(t, at, a.run, "a");
  assert.deepEqual(await at.call({ action: "message", name: "a", content: "Finish your work." }), { sent: "a" });
  assert.deepEqual((await wake()).disabled, stopped);
  await until(async () => (await at.tick(), at.host.taken.some(([kind, status]) => kind === "message" && status === 202)), 60_000, "message delivered");
  await next.open();
  await until(async () => (await at.tick(), (await at.told(a.run)).some((text) => text.includes("Finish your work."))), 60_000, "a reads it");
  await stateIs(at, a.run, "ended");
  await settled(at);
  assert.deepEqual([await endsTold(at, a.run), endsHanded(at, a.run)], [0, 0]);
});

test("after two refused wakes and two personal messages the next wake tells the lead all three ends once each", { timeout: 280_000 }, async (t) => {
  const at = await leading(t, ["a", "b", "c"]);
  at.host.news = REST;
  await at.end("a");
  await at.rests();
  assert.deepEqual(await at.missed(), ["a"]);
  // Nobody wrote: another agent's message is told nobody, and does not bring the wake back.
  await at.call({ action: "message", to: "lead", content: "Mine is ready." }, at.runs.b);
  for (let n = 0; n < 2; n++) await at.tick();
  assert.deepEqual([at.handed("a"), at.handed("b"), await at.stands()], [1, 0, [false, WAKE_RESTS]]);
  // The person writes and the cause still stands: one more hand, refused, and it rests again.
  assert.equal(await at.write(), 202);
  assert.deepEqual([await at.stands(), await at.missed()], [[true, null], undefined]);
  await at.end("b");
  await at.rests();
  assert.deepEqual([at.handed("a"), at.handed("b"), await at.missed()], [2, 1, ["b"]]);
  assertEnds(wakeHands(at).at(-1), [at.runs.a, at.runs.b]);
  // They write once more and the host brings wakes again.
  at.host.news = undefined;
  assert.equal(await at.write(), 202);
  await at.end("c");
  await until(async () => (await at.tick(), at.handed("c") > 0), 60_000, "the lead hears of the last");
  assert.deepEqual([at.handed("a"), at.handed("b"), at.handed("c")], [3, 2, 1]);
  assertEnds(wakeHands(at).at(-1), Object.values(at.runs));
  assert.doesNotMatch(at.news(), /wrote to you/, "what was skipped is not told later");
});

test("a lead names every worker whose news no turn heard since the last message: tried to the end, refused together after it, or come since its host took the wake the run then refused", { timeout: 280_000 }, async (t) => {
  const at = await leading(t, ["a", "b", "c", "d", "e"]);
  at.host.news = answers(503, {});
  await at.end("a");
  assert.deepEqual(await until(async () => (await at.tick(), await at.missed()), 60_000, "its tries are over"), ["a"]);
  at.host.news = REST;
  await at.end("b");
  await at.end("c");
  await until(async () => (await at.store.triggers.pending(teamWakeId(at.lead))).filter((one) => one.status === "due").length === 2, 60_000, "both to come");
  await at.rests();
  assert.deepEqual([at.handed("b"), at.handed("c"), await at.missed()], [1, 1, ["a", "b", "c"]]);
  assert.equal(await at.write(), 202);
  assert.equal(await at.missed(), undefined);
  // Its host takes the next one, and brings it as a version the run can't go on with.
  at.host.news = undefined;
  await at.end("d");
  await until(async () => (await at.tick(), at.handed("d") > 0), 60_000, "the host takes it");
  await at.end("e");
  // News that comes once the wake rests is nobody's: the last one's is here before the run refuses the one before it.
  await until(async () => (await at.store.triggers.firings(teamWakeId(at.lead))).length === 5, 60_000, "the last one's news");
  const { trigger_id, firing_id, input } = at.hook.got.map((one) => one.sent).findLast((one) => one.made_by_run && one.run_id === at.lead);
  const brought = await at.api("POST", `/runs/${at.lead}/messages`, { content: input.content, revision: "none", trigger_firing: { trigger_id, firing_id } });
  assert.ok(brought.status >= 400 && brought.status < 500, JSON.stringify(brought));
  await at.rests();
  assert.deepEqual(await at.missed(), ["d", "e"]);
  assert.equal(await at.write(), 202);
  assert.equal(await at.missed(), undefined);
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
  const other = await at.worker("other");
  await follow(at.api, other, ["completed"], { deadlineMs: 60_000 });
  await until(async () => (await at.tick(), (await wake()).disabled?.reason === WAKE_RESTS), 60_000, "the lead's wake rests");
  at.host.news = undefined;
  const before = told().length;
  const wrote = await at.api("POST", `/runs/${at.lead}/messages`, { content: "Calls []", ...more });
  assert.equal(wrote.status, 202, JSON.stringify(wrote.body));
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  const { enabled, disabled } = await wake();
  assert.deepEqual([enabled, disabled], [stands, null]);
  for (let n = 0; n < 3; n++) (await sleep(1_000), await at.tick());
  // The other's end may be told now: where the wake was put to rest before it, the lead has not heard of it. Its message
  // says who waits, too: that is no news of the wait.
  const says = (words) => told().slice(before).filter((one) => one.input.content.includes(words)).length;
  const waitAlone = () => told().slice(before).map((one) => one.input.content).filter((words) => words.includes("waits for its person") && !words.includes(`Run ${other} ended: completed.`));
  assert.deepEqual(waitAlone(), [], "the wait is no news");
  await goesOn();
  await until(async () => (await at.tick(), says(`Run ${a} ended: completed.`) > 0), 60_000, "the lead hears of its end");
  for (let n = 0; n < 3; n++) (await sleep(1_000), await at.tick());
  assert.deepEqual([says(`Run ${a} ended: completed.`), waitAlone()], [1, []], "once");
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

/** The lead at work on a message, and stopped in the middle of it: by its host, or with no `query` by a person. */
async function leadStopped(t, at, { query = "?by_host=true", before = async () => {} } = {}) {
  const gate = join(await scratch(t), "gate");
  assert.equal((await at.api("POST", `/runs/${at.lead}/messages`, { content: `Calls ${JSON.stringify([["team", { action: "list" }]])}\nHold until ${gate}.` })).status, 202);
  await follow(at.api, at.lead, ["working"], { deadlineMs: 60_000 });
  await before();
  const { status, body } = await at.api("POST", `/runs/${at.lead}/stop${query}`);
  assert.deepEqual([status, body.stopped], [200, true], JSON.stringify(body));
  writeFileSync(gate, "");
  await until(async () => (await at.store.runs.get(at.lead)).state === "stopped", 60_000, "the stop's end is written");
}
const starts = (at, name) => at.sent(undefined).filter((one) => one.team.name === name);

test("a lead its host paused keeps its workers, and hears once of one that ended meanwhile, after somebody went on with it", { timeout: 280_000 }, async (t) => {
  const at = await leading(t, ["a", "b"]);
  await leadStopped(t, at);
  assert.deepEqual([(await at.listed("a")).state, await at.stands()], ["working", [true, null]]);
  at.host.news = answers(503, { code: "wake_not_yet", wake: "keep", retry_after_s: 60 });
  await at.end("a");
  await until(async () => (await at.tick(), at.handed("a") === 1), 60_000, "its host is asked");
  assert.deepEqual([(await at.store.runs.get(at.lead)).state, await at.stands()], ["stopped", [true, null]]);
  assert.equal(await at.write(), 202);
  at.host.news = undefined;
  const hands = () => at.hook.got.map((one) => one.sent).filter((one) => one.made_by_run && one.run_id === at.lead && one.input.content.includes(at.runs.a)).length;
  const kept = hands();
  await until(async () => (await at.tick(), hands() > kept), 60_000, "handed again");
  for (let n = 0; n < 3; n++) (await sleep(500), await at.tick());
  assert.deepEqual([hands(), at.handed("a")], [kept + 1, 1], "the same firing, taken once");
  assert.equal((await at.listed("b")).state, "working");
});

test("a start and a message on their way as a lead's host pauses it wait, and go once after somebody went on with it", { timeout: 280_000 }, async (t) => {
  const at = await hosted(t);
  const a = await at.worker("a");
  await follow(at.api, a, ["completed"], { deadlineMs: 60_000 });
  await leadStopped(t, at, { before: async () => {
    await at.call({ action: "start", agent_id: "w1", name: "b", content: "Hello." });
    await at.call({ action: "message", name: "a", content: "Wait for me." });
  } });
  for (let n = 0; n < 3; n++) (await at.tick(), await sleep(300));
  assert.deepEqual([starts(at, "b").length, at.sent("message").length], [0, 0]);
  const [due] = await at.store.triggers.firings(startRowId(at.lead, "b"));
  assert.deepEqual([due.status, due.reason, due.attempts], ["due", LEAD_PAUSED, 0]);
  assert.equal((await at.listed("b")).state, "starting");
  assert.equal((await at.api("POST", `/runs/${at.lead}/messages`, { content: "Calls []" })).status, 202);
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  await until(async () => (await at.tick(), starts(at, "b").length > 0 && at.sent("message").length > 0 && (await at.told(a)).some((text) => text.endsWith("Wait for me."))), 90_000, "both go");
  for (let n = 0; n < 3; n++) (await at.tick(), await sleep(300));
  assert.deepEqual([starts(at, "b").length, at.sent("message").length], [1, 1], "once");
});

/** Until worker b's start is due and says that it waits for its lead's host. */
const startWaits = (at) => until(async () => (await at.tick(), (await at.store.triggers.firings(startRowId(at.lead, "b"))).some((one) => one.status === "due" && one.reason === LEAD_PAUSED)), 60_000, "b's start waits");

for (const [what, end] of [
  ["a person's stop", (at) => at.api("POST", `/runs/${at.lead}/stop`)],
  ["a cancel", (at) => at.api("POST", `/runs/${at.lead}/cancel`)],
]) {
  test(`${what} of a lead its host paused ends its team, a start on its way too`, { timeout: 280_000 }, async (t) => {
    const at = await leading(t, ["a"]);
    await leadStopped(t, at, { before: () => at.call({ action: "start", agent_id: "w1", name: "b", content: "Hello." }) });
    await startWaits(at);
    assert.ok((await end(at)).status < 300);
    await until(async () => (await at.listed("a")).state === "ended: stopped", 60_000, "its worker ends");
    assert.equal((await at.store.triggers.get(startRowId(at.lead, "b"))).disabled?.reason, TEAM_STOPPED);
    // Its host's pause after it brings none back.
    await at.api("POST", `/runs/${at.lead}/stop?by_host=true`);
    for (let n = 0; n < 2; n++) (await at.tick(), await sleep(300));
    assert.equal(starts(at, "b").length, 0);
  });
}

for (const [when, made] of [["before", true], ["across", true], ["after", false]]) {
  test(`a start handed out between the cancel of a lead its host paused and the end of its team, which its host makes ${when} that end, ${made ? "makes a run that ends without a model request" : "is refused"}`, { timeout: 280_000 }, async (t) => {
    let [served, runners] = [];
    const at = await leading(t, ["a"], { openStore: async (given) => (served = await openStore(given)), watchRunnerStore: (store) => (runners = store) });
    at.host.hold = true;
    await leadStopped(t, at, { before: () => at.call({ action: "start", agent_id: "w1", name: "b", content: `Calls ${JSON.stringify([["team", { action: "list" }]])}` }) });
    await startWaits(at);
    /** Every call of `store`'s triggers method `name` that `from` makes stands still from `reached` until `go`. */
    const standing = ({ triggers }, name, from) => {
      const real = triggers[name];
      let [stands, go] = [];
      const reached = new Promise((resolve) => (stands = resolve));
      const gate = new Promise((resolve) => (go = resolve));
      t.after(() => go());
      triggers[name] = async function (...query) {
        if (new Error().stack.includes(from)) await (stands(), gate);
        return real.apply(this, query);
      };
      return { reached, go };
    };
    const team = standing(served, "all", "endTeam");
    // Before: its runner has taken the run, and asks whether its team ended only once it has. Across: the start is let
    // through while the team stands, and its run is written once the team's end has looked for its workers.
    const waits = when === "before" ? standing(runners, "get", "stoppedOnItsWay") : when === "across" ? standing(served, "firing", "handedStart") : undefined;
    const ended = at.api("POST", `/runs/${at.lead}/cancel`);
    await team.reached;
    // Its host's answer is written too: the team's end skips a start that is still due.
    await until(async () => (await at.tick(), (await at.store.triggers.firings(startRowId(at.lead, "b"))).some((one) => one.state.kind === "awaiting_host_start")), 60_000, "b's start is handed out");
    const start = () => at.take(starts(at, "b")[0]);
    const early = waits && start();
    await waits?.reached;
    team.go();
    assert.equal((await ended).status, 202);
    assert.equal((await at.store.triggers.get(startRowId(at.lead, "b"))).disabled?.reason, TEAM_STOPPED);
    waits?.go();
    const { status, body } = await (early ?? start());
    assert.equal(status, made ? 202 : 422, JSON.stringify(body));
    const runs = (await at.store.runs.list({ labels: { started_by: at.lead } })).filter((run) => run.labels.worker === "b");
    assert.equal(runs.length, made ? 1 : 0);
    if (!made) return;
    await stateIs(at, body.run_id, "stopped");
    const { rows } = (await at.api("GET", `/runs/${body.run_id}/timeline`)).body;
    assert.deepEqual(rows.filter((row) => row.kind === "assistant" || row.kind === "tool" || row.usage?.requests), [], JSON.stringify(rows));
  });
}

test("a lead's message to a worker that its host stopped is refused", { timeout: 200_000 }, async (t) => {
  const at = await leading(t, ["a"]);
  assert.equal((await at.api("POST", `/runs/${at.runs.a}/stop?by_host=true`)).status, 200);
  await stateIs(at, at.runs.a, "stopped");
  assert.equal(await at.call({ action: "message", name: "a", content: "Go on." }), "team: This worker takes no messages from its team until its person writes to it.");
});

test("a stop of a lead without its host's word ends its workers, with a server token too", { timeout: 280_000 }, async (t) => {
  const at = await leading(t, ["a"]);
  await leadStopped(t, at, { query: "" });
  await until(async () => (await at.listed("a")).state === "ended: stopped", 60_000, "its worker ends");
  await at.api("POST", `/runs/${at.lead}/stop?by_host=true`);
  await at.tick();
  assert.equal((await at.listed("a")).state, "ended: stopped");
});

const UNTOLD_END = "A worker has finished, but this run could not be told. Open the worker to see its result, or send this run a message.";
const UNTOLD_OWN = "This run was due to wake up, but it could not be started. Send it a message to go on.";
const UNTOLD_NEWS = "A worker has news, but this run could not be told. Open the worker, or send this run a message.";
const DOWN = answers(500, {});
const wakeFailed = async (at) => (await at.store.triggers.firings(teamWakeId(at.lead))).filter((one) => one.status === "failed");
/** Until the wake's `n`th firing has failed after all its tries. */
const lost = (at, n) => until(async () => (await at.tick(), (await wakeFailed(at)).length === n), 90_000, `${n} firings failed`);
const missedOf = async (at) => (await at.api("GET", `/runs/${at.lead}`)).body.wake_missed;
const wakeHands = (at) => at.hook.got.map((one) => one.sent).filter((one) => one.made_by_run && one.run_id === at.lead);
const times = (text, part) => text.split(part).length - 1;
/** The lead's newest hand once it tells that `run` ended, brought to it as its host brings it. */
async function brought(at, run) {
  const sent = await until(async () => (await at.tick(), wakeHands(at).findLast((one) => one.input.content.includes(`Run ${run} ended`))), 60_000, `${run}'s end is handed`);
  const { trigger_id, firing_id, input } = sent;
  const answer = await at.api("POST", `/runs/${at.lead}/messages`, { content: input.content, trigger_firing: { trigger_id, firing_id } });
  assert.equal(answer.status, 202, JSON.stringify(answer.body));
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  return sent;
}
const autoPause = (at) => at.store.triggers.update(teamWakeId(at.lead), { enabled: false, nextAt: null, failuresInARow: 5, disabled: { at: new Date().toISOString(), reason: "auto_paused" } });
const failures = async (at) => (await at.store.triggers.get(teamWakeId(at.lead))).failuresInARow;

test("a lead whose host takes no try of a worker's end reads that a worker has finished, and the firing keeps the hook's failure", { timeout: 200_000 }, async (t) => {
  const at = await leading(t, ["a"]);
  at.host.news = DOWN;
  await at.end("a");
  await lost(at, 1);
  assert.equal((await missedOf(at))?.reason, UNTOLD_END);
  assert.equal((await wakeFailed(at))[0].error.code, "hook_failed");
});

test("a lead whose host takes no try of a worker's question reads that a worker has news", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  at.host.news = DOWN;
  await at.worker("a", `Calls ${JSON.stringify([["ask_person", { question: "Which colour?" }]])}`);
  await lost(at, 1);
  assert.equal((await missedOf(at))?.reason, UNTOLD_NEWS);
});

/** A lead with worker `k` at work, so its wake stays on, and five workers' ends its host took no try of, one after
 *  another. `each`: called after each, with how many are lost. */
async function loseFive(at, each = () => {}) {
  at.host.news = DOWN;
  for (const [n, name] of ["a", "b", "c", "d", "e"].entries()) {
    at.runs[name] = await at.worker(name);
    await lost(at, n + 1);
    each(n + 1);
  }
}

test("five ends a lead's host took no try of leave its wake on, and the next one tells it of all six, each once, a restart between", { timeout: 400_000 }, async (t) => {
  const said = [];
  const at = await leading(t, ["k"], { log: (line) => said.push(line) });
  const lines = () => said.filter((line) => line.includes("trigger_wake_failing"));
  await loseFive(at, (n) => n < 5 && assert.equal(lines().length, 0, lines().join("\n")));
  // Said just after the firing is written as failed.
  await until(() => lines().length > 0, 10_000, "the fifth failure is said");
  assert.equal(lines().length, 1, lines().join("\n"));
  assert.ok(lines()[0].includes(`trigger=${teamWakeId(at.lead)} run=${at.lead} failures=5`), lines()[0]);
  assert.deepEqual([await at.stands(), await failures(at)], [[true, null], 5]);
  await at.restart();
  // The first try of the message that tells them all fails too: the next one carries each once all the same.
  let tried = 0;
  at.host.news = (res) => (tried++ ? answers(202, {}) : DOWN)(res);
  await at.end("k");
  await until(async () => (await at.tick(), tried > 1), 90_000, "tried again");
  const sent = await brought(at, at.runs.k);
  for (const run of Object.values(at.runs)) assert.equal(times(sent.input.content, `Run ${run} ended`), 1, sent.input.content);
  assert.deepEqual(sent.news.map((one) => one.run_id).sort(), Object.values(at.runs).sort());
  assert.equal(await missedOf(at), undefined);
  assert.equal(await failures(at), 0);
  // What was told is not told again.
  const g = await at.worker("g");
  const next = await brought(at, g);
  assert.equal(times(next.input.content, " ended: "), 1, next.input.content);
});

function assertEnds(sent, runs) {
  assert.equal(times(sent.input.content, " ended: "), runs.length, sent.input.content);
  for (const run of runs) assert.equal(times(sent.input.content, `Run ${run} ended`), 1, sent.input.content);
  assert.deepEqual(sent.news.map((one) => one.run_id).sort(), [...runs].sort());
}

test("a team wake the model was not given leaves both ends for the next wake, each once", { timeout: 240_000 }, async t => {
  let runner;
  const at = await leading(t, ["a", "b", "c"], { watchRunnerStore: store => { runner = store; } });
  await at.write({ content: `Calls ${JSON.stringify([["wake", { action: "set", reason: "Look again.", in_s: 86_400 }]])}` });
  await at.end("a");
  await at.end("b");
  await until(async () => (await at.store.triggers.pending(teamWakeId(at.lead))).filter(one => one.status === "due").length === 2, 60_000, "both ends due");
  const sent = await until(async () => (await at.tick(), wakeHands(at)[0]), 60_000, "two ends together");
  assertEnds(sent, [at.runs.a, at.runs.b]);
  // The message is not placed.
  const many = runner.runs.claimMany;
  const one = runner.claim;
  runner.claim = function (id, name, ...rest) { return id === at.lead && name !== "prior" ? Promise.resolve(null) : one.call(this, id, name, ...rest); };
  runner.runs.claimMany = (name, count, options) => many(name, count, { ...options, except: [...(options.except ?? []), at.lead] });
  assert.equal((await at.take(sent)).status, 202);
  for (let i = 0; i < 3; i++) {
    assert.ok(await runner.claim(at.lead, "prior", { leaseMs: 1 }));
    await sleep(5);
  }
  runner.runs.claimMany = many;
  runner.claim = one;
  await until(async () => (await at.store.runs.get(at.lead)).state === "stopped", 60_000, "lead lost its turn");
  await at.end("c");
  const next = await brought(at, at.runs.c);
  assertEnds(next, Object.values(at.runs));
});

test("a team wake the model was not given reads as missed after the host's stop, and a second stop changes nothing", { timeout: 240_000 }, async t => {
  let runner;
  const at = await leading(t, ["a"], { watchRunnerStore: store => { runner = store; } });
  const many = runner.runs.claimMany;
  const one = runner.claim;
  runner.claim = function (id, ...rest) { return id === at.lead ? Promise.resolve(null) : one.call(this, id, ...rest); };
  runner.runs.claimMany = (name, count, options) => many(name, count, { ...options, except: [...(options.except ?? []), at.lead] });
  let sent;
  try {
    await at.end("a");
    sent = await until(async () => (await at.tick(), wakeHands(at)[0]), 60_000, "a's end is handed");
    const { trigger_id, firing_id, input } = sent;
    assert.equal((await at.api("POST", `/runs/${at.lead}/messages`, { content: input.content, trigger_firing: { trigger_id, firing_id } })).status, 202);
    const stopped = await at.api("POST", `/runs/${at.lead}/stop?by_host=true`);
    assert.deepEqual([stopped.status, stopped.body.stopped], [200, true], JSON.stringify(stopped.body));
  } finally {
    runner.claim = one;
    runner.runs.claimMany = many;
  }
  await stateIs(at, at.lead, "stopped");
  const reason = endedReason("stopped");
  const kept = async () => {
    const { takenAt, refused } = (await at.store.commands(at.lead, 0)).find((row) => row.body?.message_id === sent.firing_id);
    const { status, reason: why, attrs } = await at.store.triggers.firing(sent.trigger_id, sent.firing_id);
    return { takenAt, refused, status, why, attrs, missed: await missedOf(at) };
  };
  const first = await kept();
  assert.deepEqual([first.refused, first.status, first.why, first.attrs?.over_at], [reason, "skipped", reason, first.takenAt]);
  assert.equal(first.missed?.reason, reason);
  await at.api("POST", `/runs/${at.lead}/stop?by_host=true`);
  assert.deepEqual(await kept(), first);
});

test("after a person's message the next wake tells the lead all five lost ends and the new end once each", { timeout: 400_000 }, async (t) => {
  const at = await leading(t, ["k"]);
  await loseFive(at);
  assert.equal(await at.write(), 202);
  assert.equal(await missedOf(at), undefined);
  at.host.news = undefined;
  await at.end("k");
  assertEnds(await brought(at, at.runs.k), Object.values(at.runs));
  const next = await at.worker("g");
  assertEnds(await brought(at, next), [next]);
});

test("after the lead lists its workers in a person's turn the next wake tells only the new end of six", { timeout: 400_000 }, async (t) => {
  const at = await leading(t, ["k"]);
  await loseFive(at);
  assert.equal(await at.write({ content: `Calls ${JSON.stringify([["team", { action: "list" }]])}` }), 202);
  at.host.news = undefined;
  await at.end("k");
  assertEnds(await brought(at, at.runs.k), [at.runs.k]);
});

test("an end given up after the person wrote during its tries is told with the next worker's end", { timeout: 300_000 }, async (t) => {
  const at = await leading(t, ["a", "b"]);
  at.host.news = DOWN;
  await at.end("a");
  await until(async () => (await at.tick(), (await at.store.triggers.pending(teamWakeId(at.lead))).some((one) => one.attempts > 0)), 60_000, "a try failed");
  assert.equal((await wakeFailed(at)).length, 0);
  assert.equal(await at.write(), 202);
  await lost(at, 1);
  assert.deepEqual([(await missedOf(at))?.reason, await at.missed()], [UNTOLD_END, ["a"]]);
  at.host.news = undefined;
  await at.end("b");
  const sent = await brought(at, at.runs.b);
  for (const run of Object.values(at.runs)) assert.equal(times(sent.input.content, `Run ${run} ended`), 1, sent.input.content);
  const next = await brought(at, await at.worker("c"));
  assert.equal(times(next.input.content, " ended: "), 1, next.input.content);
});

/** A wake the lead set itself, for the clock's next look; `hand`: what its host was handed of it, once there is one. */
async function ownWake(at, { repeat = false } = {}) {
  const next = Math.max(at.clock.now(), Date.now()) + 1_000;
  const start = new Date(next).toISOString();
  const source = repeat ? { kind: "schedule", every_s: 3_600, start_at: start } : { kind: "schedule", at: start };
  await at.store.triggers.create({ id: "own", agentId: "lead", name: "own", enabled: true, source, target: wakeTarget(at.lead, { by: "run", reason: "Look again." }), nextAt: next, catchupWindowS: 3_600 });
  const hands = () => wakeHands(at).filter((one) => one.trigger_id === "own");
  return { hands, hand: (n = 1) => until(async () => (await at.tick(), hands()[n - 1]), 60_000, "the lead's own wake is handed") };
}
/** `sent` brought to the lead, as its host brings it. */
async function bring(at, { trigger_id, firing_id, input }) {
  const answer = await at.api("POST", `/runs/${at.lead}/messages`, { content: input.content, trigger_firing: { trigger_id, firing_id } });
  assert.equal(answer.status, 202, JSON.stringify(answer.body));
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
}

test("deleting a webhook after it messages the lead leaves a lost worker end for the next wake", { timeout: 300_000 }, async (t) => {
  const at = await leading(t, ["a", "b"], { workspace: false, leadCap: 10 });
  const made = await at.api("POST", "/triggers", { name: "ping", source: { kind: "webhook" }, target: { kind: "message_run", run_id: at.lead, input: { content: "A ping came." } } });
  assert.equal(made.status, 201);
  const { id } = made.body;
  at.host.news = DOWN;
  await at.end("a");
  await lost(at, 1);
  // A webhook can steer a working lead. Keep it at work without reading its workers.
  const turn = gate(t, at, "turn");
  await write(at, at.lead, `Calls ${JSON.stringify([["wake", { action: "list" }]])}\nHold until ${turn.file}.`);
  await follow(at.api, at.lead, ["working"], { deadlineMs: 60_000 });
  assert.ok((await at.api("POST", `/triggers/${id}/fire`, undefined, { "idempotency-key": "ping" })).status < 300);
  await Promise.all(at.host.asks);
  assert.ok(at.host.taken.some(([kind, status]) => kind === "message" && status === 202));
  await turn.open();
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  assert.ok((await at.api("DELETE", `/triggers/${id}`)).status < 300);
  assert.equal(await at.store.triggers.get(id), undefined);
  at.host.news = undefined;
  await at.end("b");
  assertEnds(await brought(at, at.runs.b), Object.values(at.runs));
});

test("removing the lead's repeating wake leaves the five lost ends it told out of the next worker's news", { timeout: 400_000 }, async (t) => {
  const at = await leading(t, ["k"]);
  await loseFive(at);
  assert.equal(await at.write(), 202);
  at.host.news = undefined;
  const sent = await (await ownWake(at, { repeat: true })).hand();
  assertEnds(sent, ["a", "b", "c", "d", "e"].map((name) => at.runs[name]));
  await bring(at, sent);
  assert.equal(await at.write({ content: `Calls ${JSON.stringify([["wake", { action: "remove", id: sent.trigger_id }]])}` }), 202);
  assert.equal(await at.store.triggers.get(sent.trigger_id), undefined);
  await at.end("k");
  assertEnds(await brought(at, at.runs.k), [at.runs.k]);
});

test("a lost end is told with the lead's own wake, in its text and its news, and not again with the next worker's end", { timeout: 300_000 }, async (t) => {
  const at = await leading(t, ["a", "b"]);
  at.host.news = DOWN;
  await at.end("a");
  await lost(at, 1);
  at.host.news = undefined;
  // The first try of it fails: the same words are handed again.
  let tried = 0;
  at.host.wakes = (res) => (tried++ ? answers(202, {}) : DOWN)(res);
  const own = await ownWake(at);
  const sent = await own.hand(2);
  await bring(at, sent);
  await at.end("b");
  const next = await brought(at, at.runs.b);
  const line = `Run ${at.runs.a} ended: completed.`;
  assert.deepEqual([own.hands()[0], sent, next].map((one) => [times(one.input.content, line), (one.news ?? []).filter((news) => news.run_id === at.runs.a)]), [[1, [{ run_id: at.runs.a, ended: "completed" }]], [1, [{ run_id: at.runs.a, ended: "completed" }]], [0, []]]);
  assert.ok(sent.input.content.includes("Look again.") && sent.input.content === own.hands()[0].input.content, sent.input.content);
});

test("a lead whose own wake is missed after a worker's end was given up still names that worker, until it is written to", { timeout: 300_000 }, async (t) => {
  const at = await leading(t, ["a", "b"]);
  at.host.news = DOWN;
  await at.end("a");
  await lost(at, 1);
  at.host.wakes = DOWN;
  await ownWake(at);
  await until(async () => (await at.tick(), (await at.store.triggers.firings("own")).some((one) => one.status === "failed")), 90_000, "the lead's own wake failed");
  const { reason, workers } = await missedOf(at);
  assert.deepEqual([reason, workers], [UNTOLD_OWN, ["a"]]);
  assert.equal(await at.write(), 202);
  assert.equal(await missedOf(at), undefined);
});

test("a lost end is not told with the lead's own wake once a person turned the team's wake off", { timeout: 300_000 }, async (t) => {
  const at = await leading(t, ["a", "b"]);
  at.host.news = DOWN;
  await at.end("a");
  await lost(at, 1);
  assert.equal((await at.api("PATCH", `/triggers/${teamWakeId(at.lead)}`, { enabled: false })).status, 200);
  const sent = await (await ownWake(at)).hand();
  assert.deepEqual([times(sent.input.content, " ended: "), sent.news], [0, undefined], sent.input.content);
});

test("an end that comes while the host holds the lead's own wake is told after it, once", { timeout: 300_000 }, async (t) => {
  const at = await leading(t, ["a", "b"]);
  at.host.wakes = answers(503, { code: "wake_not_yet", wake: "keep", retry_after_s: 60 });
  const own = await ownWake(at);
  await own.hand();
  at.host.news = DOWN;
  await at.end("a");
  await own.hand(3);
  assert.deepEqual([(await wakeFailed(at)).length, wakeHands(at).filter((one) => one.trigger_id !== "own").length], [0, 0], "nothing of the team is tried meanwhile");
  at.host.wakes = undefined;
  const count = own.hands().length;
  const sent = await own.hand(count + 1);
  await bring(at, sent);
  await lost(at, 1);
  at.host.news = undefined;
  await at.end("b");
  const next = await brought(at, at.runs.b);
  assert.deepEqual([sent, next].map((one) => times(one.input.content, `Run ${at.runs.a} ended`)), [0, 1]);
});

test("a lost end of a worker that went on since is not told with the next news", { timeout: 300_000 }, async (t) => {
  const at = await leading(t, ["a", "b"]);
  at.host.news = DOWN;
  await at.end("a");
  await lost(at, 1);
  at.host.news = undefined;
  const hold = join(at.dir, "again");
  t.after(() => writeFileSync(hold, ""));
  await write(at, at.runs.a, `Calls ${JSON.stringify([["team", { action: "list" }]])}\nHold until ${hold}.`);
  await follow(at.api, at.runs.a, ["working"], { deadlineMs: 60_000 });
  // The message to the worker is no message to the lead: only its going on keeps the end untold.
  await at.end("b");
  const sent = await brought(at, at.runs.b);
  assert.equal(times(sent.input.content, `Run ${at.runs.a} ended`), 0, sent.input.content);
});

test("a lost end the lead read meanwhile is not told with the next news", { timeout: 300_000 }, async (t) => {
  let held;
  const at = await leading(t, ["a", "b"], { openStore: async (given) => (held = await openStore(given)) });
  const read = join(at.dir, "read");
  t.after(() => writeFileSync(read, ""));
  const list = ["team", { action: "list" }];
  await write(at, at.lead, `Calls ${JSON.stringify([list, list])}\nHold second until ${read}.`);
  await follow(at.api, at.lead, ["working"], { deadlineMs: 60_000 });
  at.host.news = DOWN;
  await at.end("a");
  await until(async () => (await at.store.triggers.pending(teamWakeId(at.lead))).length === 1, 60_000, "a's end waits for the lead's turn");
  // The journal can't be read as the end is first told, so it is handed, and lost.
  const journal = held.readJournal;
  let unreadable = true;
  t.after(() => (held.readJournal = journal));
  held.readJournal = function (...query) {
    if (unreadable && new Error().stack.includes("endsShown")) throw new Error("the store is slow");
    return journal.apply(this, query);
  };
  writeFileSync(read, "");
  await follow(at.api, at.lead, ["completed"], { deadlineMs: 60_000 });
  await lost(at, 1);
  unreadable = false;
  at.host.news = undefined;
  await at.end("b");
  const sent = await brought(at, at.runs.b);
  assert.equal(times(sent.input.content, `Run ${at.runs.a} ended`), 0, sent.input.content);
});

test("a team's wake that failures turned off in the store is on again with the lead's next message, and with its next started worker", { timeout: 300_000 }, async (t) => {
  const at = await leading(t, ["a"]);
  await autoPause(at);
  await at.restart();
  assert.deepEqual(await at.call({ action: "message", name: "a", content: "Go on." }), { sent: "a" });
  assert.deepEqual([await at.stands(), await failures(at)], [[true, null], 0]);
  await autoPause(at);
  await at.restart();
  await at.worker("b");
  assert.deepEqual([(await at.stands())[1], await failures(at)], [null, 0]);
});

test("a team's wake that failures turned off in the store takes news again once its person writes", { timeout: 300_000 }, async (t) => {
  const at = await leading(t, ["a"]);
  await autoPause(at);
  await at.restart();
  assert.equal(await at.write(), 202);
  assert.deepEqual([await at.stands(), await failures(at)], [[true, null], 0]);
  await at.end("a");
  await brought(at, at.runs.a);
});

/** Five failed firings counted against the lead's wake `id`, which is off. */
async function failedFive(at, id) {
  for (let n = 0; n < 5; n++) {
    await at.store.triggers.record(id, [{ key: `fir_${n}`, by: "run", nominalAt: at.clock.now(), status: "due", payload: "x", shown: false }]);
    await at.store.triggers.settle(id, `fir_${n}`, { status: "failed", error: { code: "hook_failed", message: "No." } }, { failure: true, pauseAt: 5 });
  }
}

test("a team's wake that a person turned off stays so through five failures, a lead's message and a new worker", { timeout: 300_000 }, async (t) => {
  const at = await leading(t, ["a"]);
  const { id } = await at.wake();
  const disabled = { at: new Date().toISOString(), reason: OFF_BY_PERSON };
  await at.store.triggers.update(id, { enabled: false, disabled });
  await failedFive(at, id);
  assert.deepEqual(await at.call({ action: "message", name: "a", content: "Go on." }), { sent: "a" });
  await at.worker("b");
  assert.deepEqual((await at.wake()).disabled, disabled);
});

test("a team's wake that rests after a stop stays so through five failures and a lead's message", { timeout: 300_000 }, async (t) => {
  const at = await leading(t, ["a"]);
  const { id } = await at.wake();
  const disabled = { at: new Date().toISOString(), reason: WAKE_RESTS, detail: RUN_STOPPED };
  await at.store.triggers.update(id, { enabled: false, disabled });
  await failedFive(at, id);
  assert.deepEqual(await at.call({ action: "message", name: "a", content: "Go on." }), { sent: "a" });
  assert.deepEqual((await at.wake()).disabled, disabled);
});

test("a team's wake that failures turned off rests with its lead's stop, and stays off until the person writes", { timeout: 300_000 }, async (t) => {
  const at = await leading(t, ["a"]);
  await autoPause(at);
  assert.equal((await at.api("POST", `/runs/${at.lead}/stop`)).status, 200);
  assert.deepEqual([await at.stands(), await failures(at)], [[false, WAKE_RESTS], 0]);
  await until(async () => (await at.listed("a")).state === "ended: stopped", 60_000, "its worker was stopped with it");
  assert.equal(at.handed("a"), 0);
  assert.equal(await at.write(), 202);
  assert.deepEqual(await at.stands(), [false, null]);
});

test("a stop of a lead rests every wake of a worker that failures turned off, its own and its team's", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  const run = await at.worker("a");
  await follow(at.api, run, ["completed"], { deadlineMs: 60_000 });
  await ensureTeamWake(at.store, { runId: run, agentId: "w1" });
  await at.store.triggers.create({ id: "own", agentId: "w1", name: "own", enabled: true, source: { kind: "schedule", every_s: 3_600 }, target: wakeTarget(run, { by: "run", reason: "Look again." }), nextAt: null, catchupWindowS: 3_600 });
  const wakes = [teamWakeId(run), "own"];
  for (const id of wakes) await at.store.triggers.update(id, { enabled: false, failuresInARow: 5, disabled: { at: new Date().toISOString(), reason: "auto_paused" } });
  await endTeam(at.store, at.lead, Date.now());
  for (const id of wakes) {
    const { disabled, failuresInARow } = await at.store.triggers.get(id);
    assert.deepEqual([disabled?.reason, failuresInARow], [WAKE_RESTS, 0], id);
  }
});

test("a team's wake that failures turned off is on again with the next started worker after the lead's host stopped it", { timeout: 200_000 }, async (t) => {
  const at = await hosted(t);
  const started = () => ensureTeamWake(at.store, { runId: at.lead, agentId: "lead" });
  await leadStopped(t, at, { before: async () => void (await started(), await autoPause(at)) });
  assert.equal(await started(), true);
  assert.deepEqual([(await at.store.triggers.get(teamWakeId(at.lead))).disabled, await failures(at)], [null, 0]);
});

test("a team's wake that reads as turned off by failures after its lead's stop stays off for a new worker, until the person writes", { timeout: 300_000 }, async (t) => {
  const at = await hosted(t);
  const turn = gate(t, at, "lead");
  await write(at, at.lead, held(turn.file));
  await follow(at.api, at.lead, ["working"], { deadlineMs: 60_000 });
  await ensureTeamWake(at.store, { runId: at.lead, agentId: "lead" });
  await stopLead(at);
  await stateIs(at, at.lead, "stopped");
  await autoPause(at);
  assert.equal(await ensureTeamWake(at.store, { runId: at.lead, agentId: "lead" }), false);
  at.host.hold = true;
  await at.call({ action: "start", agent_id: "w1", name: "b", content: "Hello." });
  const stands = async () => { const { enabled, disabled } = await at.store.triggers.get(teamWakeId(at.lead)); return [enabled, disabled?.reason ?? null]; };
  assert.deepEqual(await stands(), [false, "auto_paused"]);
  await write(at, at.lead, "Calls []");
  await until(async () => (await stands())[1] === null, 60_000, "the person's message takes it up");
  assert.equal(await failures(at), 0);
});
