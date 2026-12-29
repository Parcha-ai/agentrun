// A wake of a run that had a model key of its own: the end of each turn erases that key, so a wake that brings none doesn't
// open the run, and it never goes on on the server's key. The gateway is a stand-in on loopback (fixtures/faux-gateway.mjs)
// that keeps which key each request came with.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { goalTarget, needsOwnKey, wakeTarget } from "../dist/run-wakes.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { goalRowId } from "../dist/store/goal-row.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { server as goingServer } from "./goes-on-support.mjs";
import { chatgptServer, CHATGPT_ACCESS } from "./host-login-support.mjs";
import { onPostgres, serverStoreOnTarget } from "./store-target.mjs";
import { agent, serve, withEnv } from "./support.mjs";
import { hookServer, until } from "./trigger-support.mjs";

const KEYS = { one: `not-a-secret-${"own-key-one"}-5c1e`, two: `not-a-secret-${"own-key-two"}-7a90`, server: `not-a-secret-${"server-key"}-31bd` };
const NAMES = ["AGENTRUN_RUN_GOES_ON", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENROUTER_API_KEY"];
const ERASED = "This run has a model key of its own, which its last turn's end erased: send model_key with a message that starts a turn.";
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";

/** A server with a model key of its own and a run of `harness`, started with `key` (null: none), its first turn over. */
async function ranOnce(t, { harness = "pi", key = KEYS.one, goes, hook, up } = {}) {
  await serverStoreOnTarget();
  const gateway = await startFauxGateway({ text: "Answered.", call: ({ body }) => ((body?.tools ?? []).some(({ name }) => name === "answer") ? { name: "answer", input: { reason: "The list is old.", nearer: false, answer: "not_yet" } } : undefined) });
  t.after(() => gateway.close());
  const model = harness === "claude-agent" ? "claude-sonnet-5-5" : harness === "codex" ? "gpt-5.4-mini" : "openai/gpt-6.3-astra";
  withEnv(t, { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: model, AGENT_MODEL_API_KEY: KEYS.server, AGENT_MODEL_PRICE: "1,2", AGENTRUN_RUN_WAKES: "1", AGENTRUN_SERVE_HARNESSES: "pi,claude-agent,codex", ...(goes ? { AGENTRUN_RUN_GOES_ON: "granted" } : {}) }, NAMES);
  const lines = [];
  const server = await serve(t, { faux: undefined, childRuns: { log: (line) => void lines.push(line) }, ...(hook ? { launchHook: { url: hook.url, secret: mintSecret() } } : {}) });
  const { api, store } = server;
  up?.(api);
  const made = await api("POST", "/agents", agent("keeper", { harness, max_cost_usd: 5, tools: ["wake"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const began = await api("POST", "/agents/keeper/runs", { input: { content: "Keep the price list current." }, ...(key ? { model_key: key } : {}) });
  assert.equal(began.status, 202, JSON.stringify(began.body));
  const run = began.body.run_id;
  /** Whose key each request so far came with. */
  const paid = () => gateway.requests.filter(({ method }) => method === "POST").map(({ headers }) => Object.keys(KEYS).find((name) => [headers["x-api-key"], headers.authorization?.slice("Bearer ".length)].includes(KEYS[name])));
  const view = async () => (await api("GET", `/runs/${run}`)).body;
  const turns = async (n) => {
    await until(async () => (await store.runs.get(run)).endedAt !== null && (await store.commands(run, 0)).length >= n, 60_000, `message ${n} and its turn's end`);
    const now = await view();
    assert.equal(now.status, "completed", `${JSON.stringify(now.error)}\n${lines.slice(-12).join("\n")}`);
  };
  await turns(0);
  return {
    api, store, run, paid, view, turns,
    say: (body) => api("POST", `/runs/${run}/messages`, { content: "And now?", ...body }),
    /** A wake the run set, due in a moment; with `every_s`, again and again. */
    wake: async (id, every_s) => {
      const at = Date.now() + 500, start = new Date(at).toISOString();
      await store.triggers.create({ id, agentId: "keeper", name: id, enabled: true, source: { kind: "schedule", ...(every_s ? { every_s, start_at: start } : { at: start }) }, target: wakeTarget(run, { by: "run", reason: "Look again." }), nextAt: at, catchupWindowS: 3_600 });
    },
    /** Its first `n` firings, none of them due any more, oldest first. */
    fired: (id, n = 1) => until(async () => {
      const over = (await store.triggers.firings(id)).filter(({ status }) => status !== "due").sort((a, b) => a.nominalAt - b.nominalAt);
      return over.length >= n && over.slice(0, n);
    }, 60_000, `${n} firings of ${id}`),
  };
}

for (const harness of ["pi", "claude-agent", "codex"]) {
  test(`${harness}: a wake of a run started with its own key doesn't open it, and says why`, { timeout: 200_000, skip: harness !== "pi" && noSetpriv }, async (t) => {
    const at = await ranOnce(t, { harness });
    const before = at.paid();
    assert.ok(before.length > 0 && before.every((name) => name === "one"), JSON.stringify(before));
    const rows = (await at.store.commands(at.run, 0)).length;
    await at.wake("w");
    const [{ status, reason }] = await at.fired("w");
    assert.deepEqual([status, reason], ["skipped", ERASED]);
    assert.deepEqual([at.paid(), (await at.store.commands(at.run, 0)).length, (await at.view()).status], [before, rows, "completed"], "no request, and nothing written");
  });
}

test("one that comes again stays on: skipped each time, before a message with a key and after that message's turn", { timeout: 200_000 }, async (t) => {
  const at = await ranOnce(t);
  await at.wake("w", 60);
  /** Its next time is now. */
  const now = async () => at.store.triggers.update("w", { nextAt: Date.now() });
  assert.deepEqual((await at.fired("w", 1)).map(({ status }) => status), ["skipped"]);
  await now();
  assert.deepEqual((await at.fired("w", 2)).map(({ status }) => status), ["skipped", "skipped"]);
  assert.equal((await at.say({ model_key: KEYS.two })).status, 202);
  await at.turns(1);
  await now();
  assert.deepEqual((await at.fired("w", 3)).map(({ reason }) => reason), [ERASED, ERASED, ERASED]);
  assert.equal((await at.store.triggers.get("w")).enabled, true);
  assert.deepEqual([...new Set(at.paid())], ["one", "two"], "never the server's");
});

test("a run that got its first key by a message has one of its own from then on", { timeout: 200_000 }, async (t) => {
  const at = await ranOnce(t, { key: null });
  assert.deepEqual([...new Set(at.paid())], ["server"]);
  assert.equal((await at.say({ model_key: KEYS.two })).status, 202);
  await at.turns(1);
  const before = at.paid();
  await at.wake("w");
  assert.equal((await at.fired("w"))[0].reason, ERASED);
  assert.deepEqual(at.paid(), before);
});

test("a run that never had one is opened by its wake, as ever; so is one with its own by a person's message", { timeout: 200_000 }, async (t) => {
  await t.test("no key", async (t) => {
    const at = await ranOnce(t, { key: null });
    await at.wake("w");
    assert.equal((await at.fired("w"))[0].status, "sent");
    await at.turns(1);
    assert.deepEqual([...new Set(at.paid())], ["server"]);
  });
  await t.test("a person's message", async (t) => {
    const at = await ranOnce(t);
    assert.equal((await at.say({})).status, 202);
    await at.turns(1);
  });
});

test("a goal still open there: the end sets no wake and tells the person, once, what the run needs", { timeout: 200_000 }, async (t) => {
  const at = await ranOnce(t, { goes: true });
  const { status, review, goes_on } = await at.view();
  assert.deepEqual([status, review?.kind, goes_on], ["completed", "goal_open", undefined]);
  assert.ok(JSON.stringify(review).includes("The goal is still open. This run was started with its own model key: write to it with a key to go on."), JSON.stringify(review));
  assert.notEqual((await at.store.triggers.get(goalRowId(at.run)))?.enabled, true);
  assert.deepEqual([...new Set(at.paid())], ["one"], "the reader's request is on the run's own key too");
  // A wake of the server's that stands all the same, as an earlier build left it, opens nothing.
  const due = Date.now() + 500;
  const row = { enabled: true, source: { kind: "schedule", at: new Date(due).toISOString() }, target: goalTarget(at.run, "The list is old.", false), nextAt: due };
  if (await at.store.triggers.get(goalRowId(at.run))) await at.store.triggers.update(goalRowId(at.run), row);
  else await at.store.triggers.create({ id: goalRowId(at.run), agentId: "keeper", name: "goal", catchupWindowS: 3_600, ...row });
  assert.equal((await at.fired(goalRowId(at.run)))[0].reason, ERASED);
  assert.deepEqual([...new Set(at.paid())], ["one"]);
});

test("a turn there that failed on an outage keeps its own error: no wake is set and the run doesn't go on; without a key of its own it does", { timeout: 200_000 }, async (t) => {
  // A key of the run's own needs a model behind the gateway. The scripted harness fails the turn, so nothing is asked of it.
  withEnv(t, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL: "openai/gpt-6.3-astra", AGENT_MODEL_API_KEY: KEYS.server, AGENT_MODEL_PRICE: "1,2", AGENTRUN_SERVE_HARNESSES: "pi,codex" }, NAMES);
  const { api, store, answers } = await goingServer(t, { answer: "not_yet", reason: "x" }, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("keeper", { instructions: "Keep the list.\nFail with unexpected status 503 Service Unavailable: the service is overloaded", harness: "codex", tools: ["wake"] }))).status, 201);
  for (const key of [KEYS.one, undefined]) {
    const began = await api("POST", "/agents/keeper/runs", { input: { content: "Keep the price list current." }, max_cost_usd: 1, ...(key ? { model_key: key } : {}) });
    assert.equal(began.status, 202, JSON.stringify(began.body));
    const run = began.body.run_id;
    await until(async () => (await store.runs.get(run)).endedAt !== null, 90_000, "the turn's end");
    const { status, error, review, goes_on } = (await api("GET", `/runs/${run}`)).body;
    assert.deepEqual([status, review ?? undefined, goes_on, (await store.triggers.get(goalRowId(run)))?.enabled], ["failed", undefined, key ? undefined : true, key ? undefined : true]);
    assert.match(JSON.stringify(error), /503/);
    assert.deepEqual((await answers(run)).map(({ answer }) => answer).slice(0, 1), ["unanswered"]);
  }
});

/** A launch hook's host that delivers each wake with the key `bring.model_key` says, if any; `sent`: what it was answered, `hands`: what it was handed. */
async function keyHost(t) {
  const bring = { api: undefined, model_key: undefined };
  const [sent, hands] = [[], []];
  const hook = await hookServer(t, async (res, hand) => {
    if (hand.run_id === undefined) return void res.writeHead(422, { "content-type": "application/json" }).end(JSON.stringify({ code: "unknown_kind" }));
    hands.push(hand);
    const answer = await bring.api("POST", `/runs/${hand.run_id}/messages`, { content: hand.input.content, trigger_firing: { trigger_id: hand.trigger_id, firing_id: hand.firing_id }, ...(bring.model_key ? { model_key: bring.model_key } : {}) });
    sent.push(answer);
    res.writeHead(answer.status === 202 ? 202 : 400, { "content-type": "application/json" }).end("{}");
  });
  return { bring, sent, hands, hook, up: (server) => (bring.api = server) };
}

test("a host that brings a key with the wake opens it on that key, and the server sets its wake there; without one it is refused", { timeout: 200_000 }, async (t) => {
  const { bring, sent, hook, up } = await keyHost(t);
  bring.model_key = KEYS.two;
  // The hook may be asked as the first turn ends, before ranOnce returns.
  const at = await ranOnce(t, { goes: true, hook, up });
  assert.equal((await at.store.triggers.get(goalRowId(at.run))).enabled, true, "its host may bring a key, so the goal's wake is set");
  assert.equal((await at.view()).review ?? null, null);
  await until(() => sent.some(({ status }) => status === 202), 60_000, "the host's delivery");
  await until(() => at.paid().includes("two"), 60_000, "a request on the key it brought");
  assert.ok(!at.paid().includes("server"));
  await at.turns(1);
  bring.model_key = undefined;
  await at.wake("w");
  await until(async () => sent.some(({ status }) => status === 422), 60_000, "a delivery with no key");
  assert.equal(sent.find(({ status }) => status === 422).body.error.code, "model_key_required");
  assert.ok(!at.paid().includes("server"));
});

test("a wake its host delivers with no key is skipped alone: the run's wakes stand, and its next time opens the run on the key that comes", { timeout: 200_000 }, async (t) => {
  const { bring, sent, hands, hook, up } = await keyHost(t);
  const at = await ranOnce(t, { hook, up });
  await at.wake("w", 3_600);
  const other = Date.now() + 7_200_000;
  await at.store.triggers.create({ id: "other", agentId: "keeper", name: "other", enabled: true, source: { kind: "schedule", at: new Date(other).toISOString() }, target: wakeTarget(at.run, { by: "run", reason: "Look later." }), nextAt: other, catchupWindowS: 3_600 });
  const [{ status, reason }] = await at.fired("w");
  await until(() => sent.length === 1, 60_000, "the delivery's answer");
  assert.deepEqual([status, reason, sent[0].status], ["skipped", ERASED, 422]);
  for (const id of ["w", "other"]) {
    const { enabled, disabled, nextAt } = await at.store.triggers.get(id);
    assert.deepEqual([id, enabled, disabled ?? null, nextAt > Date.now()], [id, true, null, true]);
  }
  bring.model_key = KEYS.two;
  await at.store.triggers.update("w", { nextAt: Date.now() });
  await until(() => sent.length === 2, 60_000, "the next delivery's answer");
  await at.turns(1);
  assert.deepEqual([sent.map(({ status }) => status), [...new Set(at.paid())]], [[422, 202], ["one", "two"]]);
  // Its host takes the next time as a new one: the refused firing isn't named as one it never delivered.
  assert.deepEqual(hands.map(({ trigger_id, earlier_firing_ids }) => [trigger_id, earlier_firing_ids]), [["w", undefined], ["w", undefined]]);
});

test("what counts is a key the run had, by its launch or by a message; never on its host's model login, nor by a launch from before this", () => {
  const launch = { input: { content: "hi" }, title: "hi", place: { mode: "runner" }, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } };
  const [own, none] = [launchBody({ ...launch, ownKey: true }), launchBody(launch)];
  assert.equal(readLaunchBody(own).ownKey, true);
  assert.ok(!("own_key" in none), "a run without one keeps the launch it always had");
  const keyed = [{ body: { goal: { host_key: null } } }], plain = [{ body: { goal: {} } }, { body: {} }, {}];
  const login = { kind: "host_login", provider: "chatgpt", connection_id: "conn-1", generation: 5 };
  for (const [body, commands, needs] of [[own, [], true], [none, keyed, true], [none, plain, false], [{ ...own, model_access: login }, keyed, false], [null, keyed, false], [undefined, [], false]]) {
    assert.equal(needsOwnKey(body, commands), needs, JSON.stringify([body, commands]));
  }
});

test("codex: a run back on its host's model login is opened by a wake that brings nothing, whatever key it had between", { timeout: 300_000, skip: (onPostgres && "the login's server keeps its own store") || noSetpriv }, async (t) => {
  const at = await chatgptServer(t, { gateway: true, env: { AGENTRUN_RUN_WAKES: "1", AGENT_MODEL: "openai/gpt-6.1-sol", AGENT_MODEL_API_KEY: KEYS.server } });
  const run = await at.start("conn-ok");
  await at.end(run);
  await at.say(run, { content: "On a key now.", model_access: { kind: "model_key" }, model_key: KEYS.one });
  await at.say(run, { content: "And back.", model_access: { ...CHATGPT_ACCESS, connection_id: "conn-ok", generation: 6 } });
  assert.deepEqual([needsOwnKey((await at.store.runs.launch(run)).body, await at.store.commands(run, 0)), (await at.store.commands(run, 0)).some(({ body }) => body?.goal?.host_key !== undefined)], [false, true]);
  const before = at.openai.tokens().length, due = Date.now() + 500;
  await at.store.triggers.create({ id: "w", agentId: "coder", name: "w", enabled: true, source: { kind: "schedule", at: new Date(due).toISOString() }, target: wakeTarget(run, { by: "run", reason: "Look again." }), nextAt: due, catchupWindowS: 3_600 });
  const [firing] = await until(async () => { const all = await at.store.triggers.firings("w"); return all.length > 0 && all; }, 60_000, "its firing");
  await at.known();
  const sent = await until(async () => { const one = await at.api("POST", `/runs/${run}/messages`, { content: "Awake.", trigger_firing: { trigger_id: "w", firing_id: firing.key } }); return one.status === 202 && one; }, 60_000, "the host's delivery").catch(async (error) => assert.fail(`${error.message}: ${JSON.stringify(await at.store.triggers.firings("w"))}`));
  assert.equal(sent.status, 202);
  await until(() => at.openai.tokens().length > before, 60_000, "the wake's request");
  assert.deepEqual([...new Set(at.openai.tokens().slice(before))].filter((token) => !["a", "b"].includes(token)), [], "on the login alone");
});
