// A wake of a run that had a model key of its own: the end of each turn erases that key, so a wake that brings none doesn't
// open the run, and it never goes on on the server's key. The gateway is a stand-in on loopback (fixtures/faux-gateway.mjs)
// that keeps which key each request came with.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { needsOwnKey, wakeTarget } from "../dist/run-wakes.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { chatgptServer, CHATGPT_ACCESS } from "./host-login-support.mjs";
import { onPostgres, serverStoreOnTarget } from "./store-target.mjs";
import { agent, serve, withEnv } from "./support.mjs";
import { hookServer, quickClock, until } from "./trigger-support.mjs";

const KEYS = { one: `not-a-secret-${"own-key-one"}-5c1e`, two: `not-a-secret-${"own-key-two"}-7a90`, server: `not-a-secret-${"server-key"}-31bd` };
const NAMES = ["AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENROUTER_API_KEY"];
const ERASED = "This run has a model key of its own, which its last turn's end erased: send model_key with a message that starts a turn.";
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";

/** A server with a model key of its own and a run of `harness`, started with `key` (null: none), its first turn over. */
async function ranOnce(t, { harness = "pi", key = KEYS.one, hook, up, commands } = {}) {
  await serverStoreOnTarget();
  const gateway = await startFauxGateway({ text: "Answered." });
  t.after(() => gateway.close());
  const model = harness === "claude-agent" ? "claude-sonnet-5-5" : harness === "codex" ? "gpt-5.4-mini" : "openai/gpt-6.3-astra";
  withEnv(t, { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: model, AGENT_MODEL_API_KEY: KEYS.server, AGENT_MODEL_PRICE: "1,2", AGENTRUN_RUN_WAKES: commands ? "0" : "1", AGENTRUN_SERVE_HARNESSES: "pi,claude-agent,codex" }, NAMES);
  const lines = [];
  const server = await serve(t, { faux: undefined, triggerClock: quickClock, childRuns: { log: (line) => void lines.push(line) }, ...(hook ? { launchHook: { url: hook.url, secret: mintSecret() } } : {}) });
  const { api, store } = server;
  up?.(api);
  const made = await api("POST", "/agents", agent("keeper", { harness, max_cost_usd: 5, tools: ["wake"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const began = await api("POST", "/agents/keeper/runs", { input: { content: "Keep the price list current." }, ...(commands ? { command_seconds: 60 } : {}), ...(key ? { model_key: key } : {}) });
  assert.equal(began.status, 202, JSON.stringify(began.body));
  const run = began.body.run_id;
  /** Whose key each request so far came with. */
  const paid = () => gateway.requests.filter(({ method }) => method === "POST").map(({ headers }) => Object.keys(KEYS).find((name) => [headers["x-api-key"], headers.authorization?.slice("Bearer ".length)].includes(KEYS[name])));
  const view = async () => (await api("GET", `/runs/${run}`)).body;
  const turns = async (n) => {
    await until(async () => (await store.commands(run, 0)).length >= n && (await store.runs.get(run)).endedAt !== null, 60_000, `message ${n} and its turn's end`);
    const now = await view();
    assert.equal(now.status, "completed", `${JSON.stringify(now.error)}\n${lines.slice(-12).join("\n")}`);
  };
  await turns(0);
  /** Wake `id`'s next time is now, once that is a later second than each of its firings': a firing is kept by its time to
   *  the second. */
  const dueNow = async (id) => {
    const last = Math.max(...(await store.triggers.firings(id)).map(({ nominalAt }) => nominalAt));
    await until(() => Date.now() >= Math.floor(last / 1000) * 1000 + 1000, 5_000, `a second past the last firing of ${id}`);
    await store.triggers.update(id, { nextAt: Date.now() });
  };
  return {
    api, store, run, paid, view, turns, dueNow,
    say: (body) => api("POST", `/runs/${run}/messages`, { content: "And now?", ...body }),
    /** A wake the run set, due in a moment; with `every_s`, again and again. */
    wake: async (id, every_s) => {
      const at = Date.now() + 500, start = new Date(at).toISOString();
      await store.triggers.create({ id, agentId: "keeper", name: id, enabled: true, source: { kind: "schedule", ...(every_s ? { every_s, start_at: start } : { at: start }) }, target: wakeTarget(run, { by: "run", reason: "Look again.", ...(commands ? { commands } : {}) }), nextAt: at, catchupWindowS: 3_600 });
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
  assert.deepEqual((await at.fired("w", 1)).map(({ status }) => status), ["skipped"]);
  await at.dueNow("w");
  assert.deepEqual((await at.fired("w", 2)).map(({ status }) => status), ["skipped", "skipped"]);
  assert.equal((await at.say({ model_key: KEYS.two })).status, 202);
  await at.turns(1);
  await at.dueNow("w");
  assert.deepEqual((await at.fired("w", 3)).map(({ reason }) => reason), [ERASED, ERASED, ERASED]);
  assert.equal((await at.store.triggers.get("w")).enabled, true);
  assert.deepEqual([...new Set(at.paid())], ["one", "two"], "never the server's");
});

test("a run that got its first key by a message has one of its own from then on", { timeout: 200_000 }, async (t) => {
  const at = await ranOnce(t, { key: null });
  assert.deepEqual([...new Set(at.paid())], ["server"]);
  assert.equal((await at.say({ model_key: KEYS.two })).status, 202);
  await at.turns(1);
  // As every version wrote it for a person's key, so a wake finds the same on a row from before.
  assert.deepEqual((await at.store.commands(at.run, 0)).findLast(({ kind }) => kind === "steer").body.goal, { host_key: false });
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

test("a host that brings a key with the wake opens it on that key; without one it is refused", { timeout: 200_000 }, async (t) => {
  const { bring, sent, hook, up } = await keyHost(t);
  bring.model_key = KEYS.two;
  const at = await ranOnce(t, { hook, up });
  await at.wake("first");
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
  await at.dueNow("w");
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
  // What an earlier version's rows hold: a person's key, its host's, and either beside words of its host's own.
  const before = [{ host_key: false }, { host_key: true }, { host_key: false, by_host: true }, { host_key: true, by_host: true }].map((goal) => [none, [{ body: { goal } }], true]);
  const login = { kind: "host_login", provider: "chatgpt", connection_id: "conn-1", generation: 5 };
  for (const [body, commands, needs] of [[own, [], true], [none, keyed, true], [none, plain, false], [{ ...own, model_access: login }, keyed, false], [null, keyed, false], [undefined, [], false], [none, [{ body: { goal: { by_host: true } } }], false], ...before]) {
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

for (const hand of [false, true]) test("a command wake on a run with its own key " + (hand ? "opens on the key brought" : "waits for the next message"), async t => {
  const host = hand && await keyHost(t);
  if (host) host.bring.model_key = KEYS.two;
  const at = await ranOnce(t, { ...(host || {}), commands: ["1@100"] });
  await at.wake("ended");
  if (hand) {
    await at.turns(1);
    assert.equal(host.sent.length, 1);
  } else {
    assert.equal((await at.fired("ended"))[0].reason, ERASED);
    assert.equal((await at.store.commands(at.run, 0)).length, 0);
    assert.equal((await at.say({ model_key: KEYS.two })).status, 202);
    await at.turns(1);
    assert.equal((await at.say({ model_key: KEYS.two })).status, 202);
    await at.turns(2);
    const { journalEntries } = await import("../dist/runner/journal-reader.js");
    const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
    const rows = await journalEntries(at.store.readJournal(at.run), BACKGROUND_CONTEXT);
    assert.equal(rows.filter(r => r.data?.commands?.includes("1@100") && r.data.words.includes("Look again.")).length, 1);
  }
  assert.deepEqual([...new Set(at.paid())], ["one", "two"]);
});
