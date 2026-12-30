// A team behind the launch hook (trigger-launch-hook.ts): what the host is handed of a lead's start and of a message, and
// what becomes of its answers. The hook's receiver here plays the host: it starts and delivers through the API.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { teamCall } from "../dist/runner/team-rows.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { startRowId, TEAM_STOPPED } from "../dist/team.js";
import { endTeam } from "../dist/team-stop.js";
import { ensureTeamWake, teamWakeGoesOn, teamWakeId } from "../dist/team-workers.js";
import { OFF_BY_PERSON, REMOVED_BY_PERSON, WAKE_RESTS } from "../dist/run-wakes.js";
import { LAUNCH_HOOK_LATE_START_MS } from "../dist/trigger-launch-hook.js";
import { Triggers } from "../dist/triggers.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { workerWaitsLine } from "../dist/wake-run.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";
import { armed, fakeClock, hookServer, until } from "./trigger-support.mjs";

const FAUX_TEAM = new URL("./fixtures/faux-team.mjs", import.meta.url).pathname;
const answers = (status, body) => (res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

/** A server whose starts and messages go to a host that takes them, each through the API, unless `host.no` answers.
 *  `starts`: what the host says with every start it makes. `faux` null: the real models' way, over the env's gateway. */
async function hosted(t, { env = {}, faux = FAUX_TEAM, tools: its = ["ask_person"], starts = {} } = {}) {
  const dir = await scratch(t);
  const log = join(dir, "log.ndjson");
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1", AGENTRUN_TEST_TEAM_LOG: log, AGENTRUN_SEAL_KEY: sealKey.toString("base64"), ...env });
  await serverStoreOnTarget();
  const token = randomBytes(24).toString("hex");
  const headers = { authorization: `Bearer ${token}`, "agentrun-workspace": "org:one" };
  const host = { no: undefined, wakes: undefined, news: undefined, hold: false, taken: [], asks: [] };
  let up;
  const hook = await hookServer(t, (res, sent) => {
    if (!sent.made_by_run && host.no?.[sent.kind ?? "start"]) return host.no[sent.kind ?? "start"](res);
    // A worker's own wake (`wakes`), or its lead's, the team's news (`news`).
    const wakes = sent.made_by_run && (sent.trigger_id === teamWakeId(sent.run_id) ? host.news : host.wakes);
    if (wakes) return wakes(res);
    answers(202, {})(res);
    if (!host.hold && !sent.made_by_run) host.asks.push(up.then((server) => take(server, sent)).then((taken) => host.taken.push([sent.kind ?? "start", taken.status, taken.body.error?.message])));
  });
  const take = (server, sent) => {
    const trigger_firing = { trigger_id: sent.trigger_id, firing_id: sent.firing_id };
    return sent.kind === "message"
      ? server.api("POST", `/runs/${sent.run_id}/messages`, { content: `HOST SAYS ANOTHER AGENT WROTE: ${sent.input.content}`, trigger_firing }, headers)
      : server.api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, trigger_firing, ...starts }, headers);
  };
  const clock = fakeClock(new Date().toISOString());
  const data = join(dir, "agents");
  const server = await (up = serve(t, { data, triggerClock: clock, faux: faux ?? undefined, childRuns: {}, apiOnly: true, launchHook: { url: hook.url, secret: mintSecret() }, tokens: [{ id: "host", token }], workspaceTokens: ["host"] }));
  const api = (method, path, body) => server.api(method, path, body, headers);
  for (const [id, tools, agents] of [["w1", its], ["lead", ["team", "wake", "ask_person"], ["w1"]]]) {
    const made = await api("POST", "/agents", agent(id, { tools, ...(agents ? { tool_settings: { team: { agents } } } : {}) }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
  }
  const run = await api("POST", "/agents/lead/runs", { input: { content: "Calls []" }, ...starts });
  const lead = run.body.run_id;
  await follow(api, lead, ["completed"], { deadlineMs: 60_000 });
  const store = server.store;
  const call = async (args, of = lead, cap = undefined, rate = 1) => {
    const row = await store.runs.get(of);
    const answer = await teamCall({ store, env: process.env, data, sealKey }, { runId: of, agentId: row.agentId, labels: row.labels, money: { ...(cap ? { most: cap } : {}), rate } }, args, randomBytes(8).toString("hex"), Math.max(clock.now(), Date.now()));
    const text = answer.output.map((part) => part.text).join("");
    return answer.isError ? text : JSON.parse(text);
  };
  const tick = async (by = 31_000) => {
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
  return { api, call, clock, headers, hook, host, lead, listed, news, sent, store, take: (one) => take(server, one), tick, told, worker };
}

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
  const leadTold = async (words) => {
    await until(async () => (await at.store.triggers.firings(teamWakeId(at.lead))).some((one) => String(one.payload).includes(words)), 60_000, `the news is kept: ${words}`);
    const wake = await until(async () => (await at.tick(), at.hook.got.map((one) => one.sent).find((one) => one.made_by_run && one.run_id === at.lead && one.input.content.includes(words))), 60_000, `the lead is told: ${words}`);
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
  await leadTold("A worker you started did not start");
  assert.doesNotMatch(at.news(), /cost cap/, "in fixed words");
  assert.equal(at.sent(undefined).length, 1);

  at.host.no = { start: answers(503, { code: "team_check_unread", message: "Later." }) };
  assert.match((await at.call({ action: "start", agent_id: "w1", name: "b", content: "x" })).note, /^it is not up yet, and may still be refused\. .*only once list says it is working\.$/);
  assert.equal((await offered())[0].last_start_refused, undefined, "a newer start stands");
  await until(async () => (await at.tick(), at.sent(undefined).length > 1), 60_000, "handed");
  at.host.no = undefined;
  const b = await until(async () => (await at.tick(120_000), (await at.store.runs.list({ labels: { started_by: at.lead } }))[0]?.id), 60_000, "started later");
  await follow(at.api, b, ["completed"], { deadlineMs: 60_000 });
  await leadTold(`Run ${b} ended: completed.`);

  at.host.no = { message: answers(409, { code: "team_words_refused", message: "Not sent." }) };
  await at.call({ action: "message", name: "b", content: "bad words" });
  await until(async () => (await at.tick(), (await at.listed("b")).messages_not_delivered), 60_000, "refused");
  assert.deepEqual((await at.listed("b")).messages_not_delivered, ["team_words_refused: Not sent."]);
  await leadTold("A message in your team was not delivered");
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
