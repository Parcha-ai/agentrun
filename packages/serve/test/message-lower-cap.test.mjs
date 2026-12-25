// A message that continues a stopped or waiting run may lower the run's cap (max_cost_usd) in the same write, before any
// request of the new turn. From then on a raise of that run names the message that opened its newest turn
// (after_message_id), so an older raise never undoes the lower cap. The gateway is a loopback stand-in.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { capNowOf, ceilingNowOf, keyNowOf, KINDS } from "../dist/runner/journal-kinds.js";
import { runEntries } from "../dist/store-reads/journal.js";
import { message } from "../dist/runs-over-store.js";
import { CapFenced, lastMessageId, WITHDRAWN_BY_STOP } from "../dist/store/store.js";
import { openStore } from "../dist/store/index.js";
import { refuseMovedOn } from "../dist/store/sqlite/run-patch.js";
import { queue, stores } from "./runner-support.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { client, onPostgres, postgresOnly, serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, serve, startInProcessRunner, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const KEY = (n) => `not-a-secret-${"lower-cap-key"}-${n}`;
const SPENT = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" };

/** A pi run behind a gateway: its first request calls a tool no one has (a booked step, no computer), the next is answered
 *  as `state` says. */
async function behindGateway(t, { definition = {}, server: options = {}, gateway = {}, price = "10,20" } = {}) {
  await serverStoreOnTarget();
  const state = { refusal: undefined };
  const gw = await startFauxGateway({
    text: "Answered.", call: () => (posts().length === 1 ? { name: "nothing_here", input: {} } : undefined),
    refuse: () => (posts().length > 1 ? state.refusal : undefined), ...gateway,
  });
  const posts = () => gw.requests.filter((request) => request.method === "POST");
  t.after(() => gw.close());
  // Shared runners refuse code mode with a user-owned test binary. Exercise the same cap and
  // queue behavior through classic Codex there. The local store still covers code mode.
  const model = onPostgres && definition.harness === "codex" ? "gpt-5.4-mini" : "gpt-6.1-terra";
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: model, AGENT_MODEL_PRICE: price }, NAMES);
  const server = await serve(t, { faux: undefined, ...options });
  const made = await server.api("POST", "/agents", agent("spender", { max_cost_usd: 5, ...definition }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const read = async (runId) => (await server.api("GET", `/runs/${runId}`)).body;
  const settle = async (runId, done) => {
    await follow(server.api, runId, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 150_000, ...(done ? { done } : {}) });
    return read(runId);
  };
  const start = async (extra = {}) => {
    const started = await server.api("POST", "/agents/spender/runs", { input: { content: "Remember the word heron." }, model_key: KEY(1), on_model_key_spent: "wait", ...extra });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    return started.body.run_id;
  };
  /** A run waiting on a spent key, its first request booked. */
  const waiting = async (extra) => {
    state.refusal = SPENT;
    const runId = await start(extra);
    const run = await settle(runId);
    assert.equal(run.pending?.kind, "model_key_spent", JSON.stringify(run));
    assert.ok((price === "0,0" || run.cost.usd > 0) && !run.cost.upper_bound, JSON.stringify(run.cost));
    state.refusal = undefined;
    return { runId, spent: run.cost.usd };
  };
  const send = (runId, body, headers) => server.api("POST", `/runs/${runId}/messages`, { content: "Go on.", model_key: KEY(2), ...body }, headers);
  const raise = (runId, body) => server.api("PATCH", `/runs/${runId}`, body);
  return { ...server, gw, state, posts, start, settle, waiting, read, send, raise };
}

test("a message lowers the cap, the read and the answer say it, and a replay changes nothing", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  const { runId } = await at.waiting();
  const headers = { "idempotency-key": "lower-1" }, sent = await at.send(runId, { max_cost_usd: 2 }, headers);
  assert.deepEqual([sent.status, sent.body.max_cost_usd], [202, 2], JSON.stringify(sent.body));
  assert.equal((await at.read(runId)).cost.cap_usd, 2);
  assert.equal((await at.read(runId)).after_message_id, sent.body.message_id);
  const done = await at.settle(runId, () => at.posts().length === 3);
  assert.deepEqual([done.status, done.cost.cap_usd, done.after_message_id], ["completed", 2, sent.body.message_id], JSON.stringify(done));
  const replay = await at.send(runId, { max_cost_usd: 2 }, headers);
  assert.deepEqual([replay.status, replay.body], [202, sent.body]);
  assert.equal(at.posts().length, 3, "one message, one request");
  const plain = await at.send(runId, { after_message_id: done.after_message_id });
  assert.equal(plain.status, 202, JSON.stringify(plain.body));
  assert.ok(!("max_cost_usd" in plain.body), "absent when the message sent none");
  const next = await at.settle(runId, () => at.posts().length === 4);
  const keyed = await at.send(runId, { after_message_id: next.after_message_id }, { "idempotency-key": "lower-2" });
  assert.deepEqual([next.after_message_id, keyed.status], [plain.body.message_id, 202], JSON.stringify(keyed.body));
});

test("the new turn is held to the lower cap before its first request", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  const { runId, spent } = await at.waiting();
  const cap = spent * 1.0001;
  assert.equal((await at.send(runId, { max_cost_usd: cap })).status, 202);
  const paused = await at.settle(runId, async () => false).catch(() => at.read(runId));
  assert.equal(paused.pending?.kind, "budget", JSON.stringify(paused));
  assert.equal(at.posts().length, 2, "no request past the lower cap");
});

test("a refused lower cap writes nothing, the message included", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  const { runId, spent } = await at.waiting();
  const before = (await at.store.commands(runId, 0)).length;
  for (const [body, status] of [
    [{ max_cost_usd: spent / 2 }, 422],
    [{ max_cost_usd: 0 }, 422],
    [{ max_cost_usd: "2" }, 422],
    [{ max_cost_usd: 2, expect_mode: "steer" }, 422],
  ]) {
    const refused = await at.send(runId, body);
    assert.equal(refused.status, status, `${JSON.stringify(body)}: ${JSON.stringify(refused.body)}`);
  }
  assert.equal((await at.store.commands(runId, 0)).length, before);
  const run = await at.read(runId);
  assert.deepEqual([run.pending?.kind, run.cost.cap_usd, at.posts().length], ["model_key_spent", 5, 2]);
  assert.equal((await at.send(runId, {})).status, 202);
  const done = await at.settle(runId, () => at.posts().length === 3);
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.equal((await at.send(runId, { max_cost_usd: 2 })).status, 409);
});

test("a message sets a higher cap: the turn it opens is held to that one, and a raise then has to name the message", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  assert.equal((await at.api("GET", "/capabilities")).body.features.message_sets_cap, true);
  const { runId } = await at.waiting({ max_cost_usd: 0.2 });
  // The most output a request asks for is what the run's cap leaves it.
  const room = (request) => request.body.max_output_tokens;
  const sent = await at.send(runId, { max_cost_usd: 8 });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal((await at.read(runId)).cost.cap_usd, 8);
  const unnamed = await at.raise(runId, { max_cost_usd: 9 });
  assert.deepEqual([unnamed.status, unnamed.body.error?.code], [409, "raise_superseded"], JSON.stringify(unnamed.body));
  const done = await at.settle(runId, () => at.posts().length === 3);
  assert.deepEqual([done.status, done.cost.cap_usd], ["completed", 8], JSON.stringify(done));
  assert.ok(room(at.posts()[2]) > 2 * room(at.posts()[0]), `${room(at.posts()[0])} under $0.20, ${room(at.posts()[2])} under $8`);
});

test("a run started with budgets takes no lower cap", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  at.state.refusal = SPENT;
  const runId = await at.start({ max_cost_usd: undefined, limits: { time_usd: 0, allowances: [], other_usd: 5 } });
  await at.settle(runId);
  const refused = await at.send(runId, { max_cost_usd: 2 });
  assert.deepEqual([refused.status, refused.body.error?.fields?.[0].field], [422, "max_cost_usd"], JSON.stringify(refused.body));
});

test("a run a person stopped takes a lower cap above what its cut request was booked at", { timeout: 200_000 }, async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const at = await behindGateway(t, { gateway: { wait: (request) => (request.method === "POST" && at.posts().length === 2 ? held : undefined) } });
  const runId = await at.start();
  for (let tries = 0; at.posts().length < 2 && tries < 600; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok((await at.api("POST", `/runs/${runId}/stop`, {})).status < 300);
  const stopped = await at.settle(runId);
  assert.equal(stopped.pending?.kind, "stopped", JSON.stringify(stopped));
  const cap = stopped.cost.usd + 0.5;
  // The read may say stopped before the stop's end is written: the host sends the same message again, as for any 503.
  let sent;
  for (let tries = 0; tries < 600; tries++) {
    sent = await at.send(runId, { max_cost_usd: cap }, { "idempotency-key": "lower-stopped" });
    if (sent.status !== 503) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal((await at.read(runId)).cost.cap_usd, cap);
});

test("a lower cap sent before a stop's end is written is answered retry, and taken once it is", { timeout: 200_000 }, async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let write;
  const written = new Promise((resolve) => (write = resolve));
  t.after(() => (release(), write()));
  // The runner's commit that ends the run stopped, held: the cut is booked and the read says stopped, the row does not.
  const watchRunnerStore = (store) => {
    const journal = store.journal.bind(store);
    store.journal = (...claim) => {
      const own = journal(...claim);
      return new Proxy(own, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== "function") return value;
          if (prop !== "commit") return value.bind(target);
          return async (...args) => {
            if (JSON.stringify(args[0]).includes(`"${KINDS.end}"`)) await written;
            return value.apply(target, args);
          };
        },
      });
    };
  };
  const at = await behindGateway(t, { server: { watchRunnerStore }, gateway: { wait: (request) => (request.method === "POST" && at.posts().length === 2 ? held : undefined) } });
  const runId = await at.start();
  for (let tries = 0; at.posts().length < 2 && tries < 600; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok((await at.api("POST", `/runs/${runId}/stop`, {})).status < 300);
  const stopped = await at.settle(runId);
  assert.equal(stopped.pending?.kind, "stopped", JSON.stringify(stopped));
  assert.notEqual((await at.store.runs.get(runId)).state, "stopped", "the end is not written yet");
  const before = (await at.store.commands(runId, 0)).length;
  const body = { max_cost_usd: stopped.cost.usd + 0.5 };
  const headers = { "idempotency-key": "lower-unwritten" };
  const early = await at.send(runId, body, headers);
  assert.deepEqual([early.status, early.body.error?.code], [503, "unavailable"], JSON.stringify(early.body));
  assert.equal((await at.store.commands(runId, 0)).length, before, "nothing written");
  write();
  for (let tries = 0; (await at.store.runs.get(runId)).state !== "stopped" && tries < 600; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  const sent = await at.send(runId, body, headers);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal((await at.read(runId)).cost.cap_usd, body.max_cost_usd);
});

/** A run waiting on a person's approval of its first tool call. `hold.next`, once set, is awaited by a message before it
 *  reads which message is the newest: after its first read of the run and before its cap is checked. */
async function waitingOnApproval(t) {
  const hold = {};
  const at = await behindGateway(t, {
    definition: { tools: ["web_fetch"], tool_settings: { web_fetch: { permission: "ask" } }, place: { mode: "runner" } },
    gateway: { call: () => (at.posts().length === 1 ? { name: "web_fetch", input: { url: "https://example.com/" } } : undefined) },
    server: {
      // An approval needs someone who can give it.
      accounts: true, openSetup: true,
      openStore: async (config) => {
        const store = await openStore(config);
        const commands = store.commands.bind(store);
        store.commands = async (...args) => {
          const held = hold.next;
          if (held && new Error().stack.includes("refuseSuperseded")) {
            hold.next = undefined;
            await held();
          }
          return commands(...args);
        };
        return store;
      },
    },
  });
  const runId = await at.start();
  const run = await at.settle(runId);
  assert.equal(run.pending?.kind, "approval", JSON.stringify(run));
  const body = { content: "Go on under this.", max_cost_usd: run.cost.usd + 0.5, after_message_id: run.after_message_id ?? null };
  return { ...at, hold, runId, body };
}

test("a run that stops while a message lowering its cap is being taken gets the message as a stopped run, with no approval denied", { timeout: 200_000 }, async (t) => {
  const at = await waitingOnApproval(t);
  let held = false;
  at.hold.next = async () => {
    held = true;
    assert.ok((await at.api("POST", `/runs/${at.runId}/stop`, {})).status < 300);
    for (let tries = 0; (await at.store.runs.get(at.runId)).state !== "stopped" && tries < 600; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  };
  const sent = await at.send(at.runId, at.body);
  assert.ok(held, "the stop landed between the message's two reads");
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal(sent.body.mode, "follow_up", JSON.stringify(sent.body));
  const done = await at.settle(at.runId);
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.equal(done.cost.cap_usd, at.body.max_cost_usd);
  const written = await at.store.commands(at.runId, 0);
  assert.equal(written.filter((row) => row.kind === "deny").length, 0, JSON.stringify(written));
  assert.equal(written.filter((row) => row.body?.message_id === sent.body.message_id).length, 1, JSON.stringify(written));
});

test("a run still waiting on its approval takes no cap with a message, and writes nothing", { timeout: 200_000 }, async (t) => {
  const at = await waitingOnApproval(t);
  const before = (await at.store.commands(at.runId, 0)).length;
  const sent = await at.send(at.runId, at.body);
  assert.deepEqual([sent.status, sent.body.error?.code], [409, "not_continuable"], JSON.stringify(sent.body));
  assert.equal((await at.store.commands(at.runId, 0)).length, before, "nothing written");
  assert.equal((await at.read(at.runId)).pending?.kind, "approval");
});

test("a spend that is not final takes no cap", async () => {
  const { messageCapOf } = await import("../dist/runs-over-store.js");
  const store = (unsettled = false) => ({ runs: { launch: async () => ({ body: {} }) }, toolAdmissions: { hasUnsettledTools: async () => unsettled } });
  const row = { id: "run_1", state: "stopped", endedAt: 1, epoch: 1 };
  const view = (cost = {}) => ({ status: "input_required", state: "idle", pending: { kind: "stopped" }, cost: { usd: 3, cap_usd: 8, ...cost } });
  assert.deepEqual(await messageCapOf(store(), row, view(), 6), { capUsd: 6, endedAt: 1 });
  for (const cost of [{ upper_bound: true }, { usd: null }, { usd: null, unknown: "booking_unread" }, { unpriced: 1 }, { repair: "pending" }, { cap_usd: null }]) {
    await assert.rejects(messageCapOf(store(), row, view(cost), 6), { code: "input_invalid" }, JSON.stringify(cost));
  }
  await assert.rejects(messageCapOf(store(true), row, view(), 6), { code: "input_invalid" });
  await assert.rejects(messageCapOf(store(), { ...row, state: "running", endedAt: null }, view(), 6), { code: "unavailable" });
  await assert.rejects(messageCapOf(store(), { ...row, state: "running", endedAt: null }, { ...view(), status: "working", state: "working", pending: null }, 6), { code: "not_continuable" });
});

test("a paid tool call past the lower cap is refused, its provider never reached", { timeout: 200_000 }, async (t) => {
  const { FAUX, PARALLEL_KEYLESS } = await import("./support.mjs");
  const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
  withEnv(t, { [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel" }), PARALLEL_API_KEY: "not-a-secret", AGENTRUN_SERVE_FAUX: FAUX, AGENTRUN_SERVE_FAUX_PARALLEL: new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname }, [PARALLEL_KEYLESS]);
  const at = await behindGateway(t, {
    price: "0,0",
    definition: { tools: ["web_search"] },
    gateway: { call: () => (at.posts().length === 2 ? { name: "web_search", input: { objective: "What herons eat.", queries: ["herons diet"] } } : undefined), refuse: () => (at.posts().length === 1 ? at.state.refusal : undefined) },
  });
  const { runId } = await at.waiting();
  assert.equal((await at.send(runId, { max_cost_usd: 0.0005 })).status, 202);
  const paused = await at.settle(runId, async () => false).catch(() => at.read(runId));
  assert.equal(paused.pending?.kind, "budget", JSON.stringify(paused));
  assert.equal(paused.cost.usd, 0);
});

test("once lowered, a raise names the message that opened the newest turn", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  const { runId } = await at.waiting();
  at.state.refusal = SPENT;
  const second = await at.send(runId, { max_cost_usd: 2 });
  await at.settle(runId, () => at.posts().length === 3);
  const id2 = second.body.message_id;
  // A raise sent while the run waits: refused, nothing stored, with the id or without it.
  const before = (await at.store.commands(runId, 0)).length;
  for (const body of [{ max_cost_usd: 3 }, { max_cost_usd: 3, after_message_id: id2 }]) assert.equal((await at.raise(runId, body)).status, 409);
  assert.equal((await at.store.commands(runId, 0)).length, before);
  // A message that lowers nothing opens the next turn: its id replaces the lowering one.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  at.state.refusal = undefined;
  await at.closeRunner();
  const third = await at.send(runId, {});
  assert.equal(third.status, 202, JSON.stringify(third.body));
  for (const body of [{ max_cost_usd: 3 }, { max_cost_usd: 3, after_message_id: id2 }, { max_cost_usd: 2, after_message_id: id2 }, { max_cost_usd: 3, after_message_id: "msg_other" }]) {
    const refused = await at.raise(runId, body);
    assert.deepEqual([refused.status, refused.body.error?.code], [409, "raise_superseded"], `${JSON.stringify(body)}: ${JSON.stringify(refused.body)}`);
  }
  assert.equal((await at.read(runId)).cost.cap_usd, 2);
  const raised = await at.raise(runId, { max_cost_usd: 3, after_message_id: third.body.message_id });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
});

test("a raise of budgets that names an older message is refused and raises nothing", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  const { runId } = await at.waiting({ limits: { time_usd: 0, other_usd: 2 } });
  await at.closeRunner();
  const sent = await at.send(runId, {});
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const rows = (await at.store.commands(runId, 0)).length;
  for (const after_message_id of [null, "msg_other"]) {
    const refused = await at.raise(runId, { limits: { other_usd: 3 }, after_message_id });
    assert.deepEqual([refused.status, refused.body.error?.code], [409, "raise_superseded"], JSON.stringify(refused.body));
  }
  const wrong = await at.raise(runId, { limits: { other_usd: 3 }, after_message_id: 7 });
  assert.equal(wrong.status, 422, JSON.stringify(wrong.body));
  assert.equal((await at.store.commands(runId, 0)).length, rows, "nothing is written");
  const raised = await at.raise(runId, { limits: { other_usd: 3 }, after_message_id: sent.body.message_id });
  assert.deepEqual([raised.status, raised.body.max_cost_usd], [200, 3], JSON.stringify(raised.body));
});

test("a raise written after the message and before its claim lands on top of the lower cap", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  const { runId } = await at.waiting();
  await at.closeRunner();
  const sent = await at.send(runId, { max_cost_usd: 2 });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal((await at.read(runId)).cost.cap_usd, 2);
  // A second lower cap while the first turn is not over: refused, nothing written.
  const before = (await at.store.commands(runId, 0)).length;
  const second = await at.send(runId, { max_cost_usd: 1 });
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal((await at.store.commands(runId, 0)).length, before);
  // A raise that names the message is taken, back up to the old figure too.
  assert.equal((await at.raise(runId, { max_cost_usd: 5, after_message_id: sent.body.message_id })).status, 200);
  const close = await startInProcessRunner(at.data, { runnerTiming: { name: at.beside.runner, incarnation: at.beside.incarnation } });
  t.after(() => close());
  const done = await at.settle(runId, () => at.posts().length === 3);
  assert.deepEqual([done.status, done.cost.cap_usd], ["completed", 5], JSON.stringify(done));
});

test("a runner that dies before it journals the lower cap leaves it in force for the next claim", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  const { runId, spent } = await at.waiting();
  await at.closeRunner();
  const cap = spent * 1.0001;
  assert.equal((await at.send(runId, { max_cost_usd: cap })).status, 202);
  const timing = { name: at.beside.runner, incarnation: at.beside.incarnation };
  let dying;
  let died = false;
  dying = await startInProcessRunner(at.data, { runnerTiming: timing, failJournalCommit: () => {
    died = true;
    dying?.kill();
    return new Error("the runner died (a test's fault)");
  } });
  t.after(() => dying.kill());
  for (let tries = 0; !died && tries < 600; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(died, "the claim reached its first journal commit");
  assert.equal(at.posts().length, 2, "no request before the lower cap is journaled");
  const close = await startInProcessRunner(at.data, { runnerTiming: timing });
  t.after(() => close());
  const paused = await at.settle(runId, async () => false).catch(() => at.read(runId));
  assert.deepEqual([paused.pending?.kind, paused.cost.cap_usd, at.posts().length], ["budget", cap, 2], JSON.stringify(paused));
});

test("a raise left untaken from before a stop is over by the stop's end, and never undoes the lower cap", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  await at.closeRunner();
  // A runner that dies at its second write, before any request, so the raise and the stop find the run claimed and nothing takes the raise.
  let dying;
  let died = false;
  const timing = { name: at.beside.runner, incarnation: at.beside.incarnation };
  dying = await startInProcessRunner(at.data, { runnerTiming: { ...timing, leaseMs: 3_000, renewEveryMs: 500, stopMarginMs: 500, pollMs: 50, commandPollMs: 50 }, failJournalCommit: (n) => {
    if (n < 2) return undefined;
    died = true;
    dying?.kill();
    return new Error("the runner died (a test's fault)");
  } });
  t.after(() => dying());
  const runId = await at.start();
  for (let tries = 0; !died && tries < 600; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await at.raise(runId, { max_cost_usd: 8 })).status, 200);
  assert.ok((await at.api("POST", `/runs/${runId}/stop`, {})).status < 300);
  const raiseRow = async () => (await at.store.commands(runId, 0)).find((command) => command.kind === "raise");
  assert.equal((await raiseRow()).takenAt, null, "the raise is untaken at the stop");
  const close = await startInProcessRunner(at.data, { runnerTiming: timing });
  t.after(() => close());
  for (let tries = 0; (await at.store.runs.get(runId)).state !== "stopped" && tries < 600; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  const old = await raiseRow();
  assert.notEqual(old.takenAt, null, "no raise is left to take once the run is stopped");
  const sent = await at.send(runId, { max_cost_usd: 2 });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const done = await at.settle(runId, (rows) => rows.some((row) => JSON.stringify(row).includes("Answered.")));
  assert.deepEqual([done.status, done.cost.cap_usd], ["completed", 2], JSON.stringify(done));
});

test("a lowering entry drops the older raise's ceiling and key figure, and an earlier build's runner refuses the message", async () => {
  const entries = [
    { kind: KINDS.raise, data: { capUsd: 8, takes: [1], ceilingUsd: 9, keyUsd: 8 } },
    { kind: KINDS.raise, data: { capUsd: 6, takes: [], lowers: 2 } },
  ];
  assert.deepEqual([capNowOf(5, entries), ceilingNowOf(10, entries), keyNowOf(entries)], [6, undefined, undefined]);
  assert.equal(keyNowOf([...entries, { kind: KINDS.raise, data: { capUsd: 7, takes: [3], keyUsd: 7 } }]), 7);
  const live = (version) => ({ live: async () => [{ runner: "r", incarnation: "i", version }] });
  const { refuseMessageCapWhileEarlierRunner } = await import("../dist/runner/presence.js");
  await assert.rejects(refuseMessageCapWhileEarlierRunner(live("0.1.0-beta.1399")), { code: "unavailable" });
  await refuseMessageCapWhileEarlierRunner(live("0.1.0-beta.1400"));
});

test("a message that lands while the run is ending takes over the fence with the turn it opens", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  const { runId } = await at.waiting();
  await at.closeRunner();
  const second = await at.send(runId, { max_cost_usd: 2 });
  assert.equal(second.status, 202, JSON.stringify(second.body));
  // The lowered turn is claimed and takes its message; a third one is written before its end.
  const claim = await at.store.claim(runId, "a-runner", { leaseMs: 60_000 });
  const rows = await at.store.commands(runId, 0);
  for (const row of rows.filter((each) => each.takenAt === null)) await at.store.take(claim, row.id);
  const third = await at.send(runId, {});
  assert.equal(third.status, 202, JSON.stringify(third.body));
  await at.store.runs.update(claim, { state: "ended", outcome: "completed", summary: "done" });
  assert.equal((await at.store.runs.get(runId)).state, "running", "the end opened the run again for the third message");
  const late = await at.raise(runId, { max_cost_usd: 3, after_message_id: second.body.message_id });
  assert.deepEqual([late.status, late.body.error?.code], [409, "raise_superseded"], JSON.stringify(late.body));
  assert.equal((await at.raise(runId, { max_cost_usd: 3, after_message_id: third.body.message_id })).status, 200);
});

test("a raise sent while a newer message's write is uncommitted is superseded", { timeout: 200_000, ...postgresOnly("row locks") }, async (t) => {
  const at = await behindGateway(t);
  const { runId } = await at.waiting();
  await at.closeRunner();
  const second = await at.send(runId, { max_cost_usd: 2 });
  assert.equal(second.status, 202, JSON.stringify(second.body));
  const claim = await at.store.claim(runId, "a-runner", { leaseMs: 60_000 });
  for (const row of (await at.store.commands(runId, 0)).filter((each) => each.takenAt === null)) await at.store.take(claim, row.id);
  // The run's row held by another session: a third message queues on it, then a raise that read the second.
  const holder = await client(process.env.AGENTRUN_STORE_SCHEMA);
  t.after(() => holder.end());
  await holder.query("BEGIN");
  await holder.query("SELECT 1 FROM runs WHERE id = $1 FOR UPDATE", [runId]);
  const blocked = async (count) => {
    for (const until = Date.now() + 20_000; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
      const { rows } = await holder.query("SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND split_part(application_name, ':', 2) = $1", [process.env.AGENTRUN_STORE_SCHEMA]);
      if (rows[0].n >= count) return;
      assert.ok(Date.now() < until, `${rows[0].n} sessions wait on a lock, not ${count}`);
    }
  };
  const third = at.send(runId, {});
  await blocked(1);
  const raising = at.raise(runId, { max_cost_usd: 3, after_message_id: second.body.message_id });
  await blocked(2);
  await holder.query("COMMIT");
  const joined = await third;
  assert.equal(joined.status, 202, JSON.stringify(joined.body));
  const late = await raising;
  assert.deepEqual([late.status, late.body.error?.code], [409, "raise_superseded"], JSON.stringify(late.body));
  assert.equal((await at.store.commands(runId, 0)).filter((each) => each.kind === "raise").length, 0);
});

test("a runner that dies with the lower cap journaled and the message not yet placed: the next claim starts that turn", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  const { runId } = await at.waiting();
  await at.closeRunner();
  const headers = { "idempotency-key": "lower-then-die" };
  const sent = await at.send(runId, { max_cost_usd: 2 }, headers);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const timing = { name: at.beside.runner, incarnation: at.beside.incarnation };
  // Crash at the first write after the cap change. A claim may journal any number of
  // phase entries before that change, including its sandbox policy.
  let lowered = false;
  let dying;
  let died = false;
  dying = await startInProcessRunner(at.data, { runnerTiming: { ...timing, leaseMs: 3_000, renewEveryMs: 500, stopMarginMs: 500, pollMs: 50, commandPollMs: 50 }, failJournalCommit: (_n, batches) => {
    if (!lowered) {
      lowered = batches.some(batch => batch.some(write => write.type === "entry" && write.value.kind === KINDS.raise));
      return undefined;
    }
    died = true;
    dying?.kill();
    return new Error("the runner died (a test's fault)");
  } });
  t.after(() => dying());
  for (let tries = 0; !died && tries < 600; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(died && lowered, "the fault fired after the lowering entry");
  const kinds = async () => (await runEntries(at.store, runId, BACKGROUND_CONTEXT)).map((entry) => entry.kind);
  assert.deepEqual([(await kinds()).at(-1), at.posts().length], [KINDS.raise, 2], "the lowering is the journal's last entry and the old turn asked nothing");
  const close = await startInProcessRunner(at.data, { runnerTiming: timing });
  t.after(() => close());
  const done = await at.settle(runId, () => at.posts().length === 3);
  assert.deepEqual([done.status, done.cost.cap_usd], ["completed", 2], JSON.stringify(done));
  assert.match(at.posts()[2].raw, /Go on\./);
  const again = await at.send(runId, { max_cost_usd: 2 }, headers);
  assert.deepEqual([again.status, again.body], [202, sent.body]);
  assert.deepEqual([at.posts().length, (await kinds()).filter((kind) => kind === KINDS.raise).length], [3, 1], "one turn, one lowering");
});

test("a message written into a claim's turn takes over the raise fence, with no end between", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  const { runId } = await at.waiting();
  await at.closeRunner();
  const second = await at.send(runId, { max_cost_usd: 2 });
  assert.equal(second.status, 202, JSON.stringify(second.body));
  const claim = await at.store.claim(runId, "a-runner", { leaseMs: 60_000 });
  for (const row of (await at.store.commands(runId, 0)).filter((each) => each.takenAt === null)) await at.store.take(claim, row.id);
  const third = await at.send(runId, {});
  assert.equal(third.status, 202, JSON.stringify(third.body));
  const late = await at.raise(runId, { max_cost_usd: 3, after_message_id: second.body.message_id });
  assert.deepEqual([late.status, late.body.error?.code], [409, "raise_superseded"], JSON.stringify(late.body));
  assert.equal((await at.store.commands(runId, 0)).filter((each) => each.kind === "raise").length, 0);
  assert.equal((await at.raise(runId, { max_cost_usd: 3, after_message_id: third.body.message_id })).status, 200);
});

test("a media run takes no lower cap", async () => {
  const { messageCapOf } = await import("../dist/runs-over-store.js");
  const store = { runs: { launch: async () => ({ body: { media_program: { version: 1 } } }) }, toolAdmissions: { hasUnsettledTools: async () => false } };
  const view = { status: "input_required", state: "idle", pending: { kind: "stopped" }, cost: { cap_usd: 5, usd: 1 } };
  await assert.rejects(messageCapOf(store, { id: "r", state: "stopped", endedAt: 1 }, view, 2), (error) => error.fields?.[0]?.reason === "not_allowed" || /cannot be set/.test(JSON.stringify(error.message)));
});

for (const harness of ["codex"]) {
  test(`${harness}: a message queued inside the lowered turn opens the next one in the same claim, and an older raise moves nothing`, { timeout: 400_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
    const releases = [];
    t.after(() => releases.splice(0).forEach((release) => release()));
    const hold = () => new Promise((resolve) => releases.push(resolve));
    const held = new Map();
    const at = await behindGateway(t, { definition: { harness }, gateway: { wait: (request) => held.get(at.posts().indexOf(request)) } });
    const { runId } = await at.waiting();
    const asked = at.posts().length;
    held.set(asked, hold()).set(asked + 1, hold());
    const second = await at.send(runId, { max_cost_usd: 2 });
    assert.equal(second.status, 202, JSON.stringify(second.body));
    const posted = async (count) => {
      for (let tries = 0; at.posts().length < count && tries < 900; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(at.posts().length, count);
    };
    await posted(asked + 1);
    const { epoch } = await at.store.runs.get(runId);
    const third = await at.send(runId, { content: "And then this." });
    assert.equal(third.status, 202, JSON.stringify(third.body));
    // One older raise at the moment the queued message's turn starts, and one once it is under way.
    const racing = at.raise(runId, { max_cost_usd: 3, after_message_id: second.body.message_id });
    releases[0]();
    const together = await racing;
    assert.deepEqual([together.status, together.body.error?.code], [409, "raise_superseded"], JSON.stringify(together.body));
    await posted(asked + 2);
    assert.match(at.posts()[asked + 1].raw, /And then this/);
    assert.equal((await at.store.runs.get(runId)).epoch, epoch, "the same claim");
    const late = await at.raise(runId, { max_cost_usd: 3, after_message_id: second.body.message_id });
    assert.deepEqual([late.status, late.body.error?.code], [409, "raise_superseded"], JSON.stringify(late.body));
    assert.equal((await at.read(runId)).cost.cap_usd, 2);
    releases[1]();
    const done = await at.settle(runId, () => at.posts().length === asked + 2);
    assert.deepEqual([done.status, done.cost.cap_usd], ["completed", 2], JSON.stringify(done));
  });
}

test("a message names the stop it answers: after a 503 and another caller's turn it is refused, never applied to the later stop", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  const { runId } = await at.waiting();
  assert.equal((await at.read(runId)).after_message_id, null, "the start opened the stopped turn");
  const headers = { "idempotency-key": "answers-stop-1" };
  const body = { max_cost_usd: 4, after_message_id: null };
  const runner = { runner: "runner-old", incarnation: "i-old", refused: null, slots: 0 };
  await at.store.runners.put({ ...runner, version: "0.1.0-beta.1399" });
  assert.equal((await at.send(runId, body, headers)).status, 503);
  await at.store.runners.put({ ...runner, version: "0.1.0-beta.1400" });
  at.state.refusal = SPENT;
  const other = await at.send(runId, {});
  assert.equal(other.status, 202, JSON.stringify(other.body));
  const stopped = await at.settle(runId, () => at.posts().length === 3);
  assert.deepEqual([stopped.pending?.kind, stopped.after_message_id], ["model_key_spent", other.body.message_id], JSON.stringify(stopped));
  at.state.refusal = undefined;
  const rows = (await at.store.commands(runId, 0)).length;
  const late = await at.send(runId, body, headers);
  assert.deepEqual([late.status, late.body.error?.code], [409, "raise_superseded"], JSON.stringify(late.body));
  const run = await at.read(runId);
  assert.deepEqual([run.pending?.kind, run.cost.cap_usd, at.posts().length, (await at.store.commands(runId, 0)).length], ["model_key_spent", 5, 3, rows]);
});

for (const end of ["spent key", "cancel"]) {
  test(`a repeat of an accepted message gets its first answer after a later ${end}, and starts nothing`, { timeout: 200_000 }, async (t) => {
    const at = await behindGateway(t);
    const { runId } = await at.waiting();
    const headers = { "idempotency-key": "accepted-once" };
    const body = { max_cost_usd: 4, after_message_id: null };
    at.state.refusal = SPENT;
    const [first, twin] = await Promise.all([at.send(runId, body, headers), at.send(runId, body, headers)]);
    const accepted = [first, twin].find((answer) => answer.status === 202);
    assert.ok(accepted, JSON.stringify([first.body, twin.body]));
    await at.settle(runId, () => at.posts().length === 3);
    assert.equal((await at.store.commands(runId, 0)).filter((row) => row.kind === "steer").length, 1, "two sends at once are one message");
    if (end === "cancel") assert.ok((await at.api("POST", `/runs/${runId}/cancel`, {})).status < 300);
    const before = await at.settle(runId);
    const rows = (await at.store.commands(runId, 0)).length;
    const again = await at.send(runId, body, headers);
    assert.deepEqual([again.status, again.body], [202, accepted.body]);
    const after = await at.read(runId);
    assert.deepEqual([after.status, after.cost.cap_usd, at.posts().length, (await at.store.commands(runId, 0)).length], [before.status, 4, 3, rows]);
  });
}

test("a repeat of an accepted message after a raise leaves the raised cap", { timeout: 200_000 }, async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const at = await behindGateway(t, { gateway: { wait: (request) => (request.method === "POST" && at.posts().length === 3 ? held : undefined) } });
  const { runId } = await at.waiting();
  const headers = { "idempotency-key": "before-the-raise" };
  const body = { max_cost_usd: 2, after_message_id: null };
  const sent = await at.send(runId, body, headers);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  for (let tries = 0; at.posts().length < 3 && tries < 600; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  const stale = await at.raise(runId, { max_cost_usd: 3, after_message_id: null });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal((await at.raise(runId, { max_cost_usd: 3, after_message_id: sent.body.message_id })).status, 200);
  release();
  await at.settle(runId, () => at.posts().length === 3);
  assert.deepEqual((await at.send(runId, body, headers)).body, sent.body);
  assert.equal((await at.read(runId)).cost.cap_usd, 3);
});

// message() is called past the route's early check, so each refusal here is the write's own: a sender that lost the race.
test("the deny a message declined an approval with is a message: a sender that read before it is refused, nothing written", async () => {
  const { server } = await stores({ runners: 0 });
  await queue(server, "run-1");
  const moment = { id: "run-1", agentId: "agent-1", kind: "agentic", cancelled: false, terminal: false, working: false, waitsOnPerson: true, waitingApprovalId: "c1" };
  const { messageId } = await message(server, moment, "no");
  const superseded = { code: "raise_superseded", status: 409 };
  await assert.rejects(message(server, { ...moment, waitingApprovalId: undefined }, "late", { afterMessageId: null }), superseded);
  await assert.rejects(server.command("run-1", { kind: "raise", body: { capUsd: 8, after_message_id: null } }), superseded);
  await server.command("run-1", { kind: "deny", body: { approval: "c2" } });
  const rows = await server.commands("run-1", 0);
  assert.deepEqual([rows.length, lastMessageId(rows)], [2, messageId], "a deny without a message_id is no message");
});

test("a withdrawn message that lowered the cap is still the newest one; one that lowered nothing is not", async () => {
  const row = (id, more = {}, refused = null) => ({ kind: "steer", body: { message_id: id, ...more }, refused });
  const lower = { max_cost_usd: 2, cap_fence: true };
  const store = (rows) => ({ all: async () => rows.map((one) => ({ ...one, body: JSON.stringify(one.body) })) });
  const lowered = [row("m1"), row("m2", lower, WITHDRAWN_BY_STOP)], plain = [row("m1"), row("m2", {}, WITHDRAWN_BY_STOP)];
  assert.deepEqual([lastMessageId(lowered), lastMessageId(plain), lastMessageId([row("m1", lower), row("m2", {}, WITHDRAWN_BY_STOP)])], ["m2", "m1", "m1"]);
  for (const named of ["m1", undefined, null]) await assert.rejects(refuseMovedOn(store(lowered), "run", named, true), CapFenced, `a raise naming ${named}`);
  await assert.rejects(refuseMovedOn(store(lowered), "run", "m1"), CapFenced, "a message naming m1");
  await refuseMovedOn(store(lowered), "run", "m2", true);
  await refuseMovedOn(store(plain), "run", "m1", true);
});

for (const end of ["stop", "cancel"]) {
  test(`a ${end} before the turn withdraws the message that lowered the cap: the lower cap stays, and what was written before that message is refused`, { timeout: 200_000 }, async (t) => {
    const at = await behindGateway(t);
    const { runId } = await at.waiting();
    const old = (await at.read(runId)).after_message_id;
    await at.closeRunner();
    const lower = await at.send(runId, { max_cost_usd: 2 });
    assert.equal(lower.status, 202, JSON.stringify(lower.body));
    // A claim that ends before it takes the message, as a runner whose computer is not up yet does.
    const claim = await at.store.claim(runId, "runner-gone", { leaseMs: 30_000 });
    assert.ok(claim, "the message opened the run");
    assert.ok((await at.api("POST", `/runs/${runId}/${end}`, {})).status < 300);
    await at.store.runs.update(claim, { state: "stopped", ...(end === "stop" ? { summary: "stopped by a person", outcome: "stopped" } : { summary: "cancelled", outcome: "cancelled" }) });
    const run = await at.read(runId), id = lower.body.message_id;
    assert.deepEqual([run.refused_messages.map((one) => one.message_id), run.after_message_id, at.posts().length], [[id], id, 2], JSON.stringify(run));
    const rows = async () => (await at.store.commands(runId, 0)).length;
    const before = await rows();
    // A stopped run takes no raise until a message opens it, whatever the raise names; a cancelled one is over.
    const raises = [];
    for (const body of [{}, { after_message_id: old }, { after_message_id: id }]) raises.push((await at.raise(runId, { max_cost_usd: 4, ...body })).body.error?.code);
    assert.deepEqual(raises, end === "stop" ? ["raise_superseded", "raise_superseded", "not_continuable"] : ["not_continuable", "not_continuable", "not_continuable"]);
    const stale = await at.send(runId, { max_cost_usd: 4, after_message_id: old });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(await rows(), before, "nothing is written");
    if (end === "cancel") return;
    assert.equal((await at.read(runId)).cost.cap_usd, 2, "the lower cap stays");
    const close = await startInProcessRunner(at.data, { runnerTiming: { name: at.beside.runner, incarnation: at.beside.incarnation } });
    t.after(() => close());
    assert.equal(stale.body.error?.code, "raise_superseded");
    const keyless = await at.send(runId, { model_key: undefined, after_message_id: id });
    assert.deepEqual([keyless.status, keyless.body.error?.code, await rows()], [422, "model_key_required", before], JSON.stringify(keyless.body));
    const next = await at.send(runId, { after_message_id: id });
    assert.equal(next.status, 202, JSON.stringify(next.body));
    const done = await at.settle(runId, () => at.posts().length === 3);
    assert.deepEqual([done.status, done.cost.cap_usd, done.after_message_id, at.posts().length], ["completed", 2, next.body.message_id, 3], JSON.stringify(done));
  });
}

// A host that lost the answer to a message looks it up (resolve_only) by what the message named: after_message_id.
test("a lost message that names after_message_id is looked up: its receipt, or a fence a delayed send cannot pass", { timeout: 200_000 }, async (t) => {
  const at = await behindGateway(t);
  const { runId } = await at.waiting();
  const written = async () => (await at.store.commands(runId, 0)).length;
  const before = await written();
  const body = { after_message_id: null, max_cost_usd: 8 };
  // The lookup carries no secret: what a message hands is no part of what names it.
  const look = (key, extra = {}) => at.send(runId, { ...body, model_key: undefined, resolve_only: true, ...extra }, { "idempotency-key": key });

  for (const lookup of await Promise.all([look("never-sent"), look("never-sent")])) assert.equal(lookup.status, 412, JSON.stringify(lookup.body));
  const delayed = await at.send(runId, body, { "idempotency-key": "never-sent" });
  assert.equal(delayed.status, 412, JSON.stringify(delayed.body));
  assert.equal(await written(), before, "a fenced key writes nothing");

  // A lookup while the send is on its way: one of them wins, and both say the same.
  const [raced, during] = await Promise.all([at.send(runId, body, { "idempotency-key": "raced" }), look("raced")]);
  assert.equal(raced.status, during.status, JSON.stringify([raced.body, during.body]));
  assert.equal(await written(), before + (raced.status === 202 ? 1 : 0));

  const after = (await at.read(runId)).after_message_id;
  if (raced.status === 202) await at.settle(runId, () => at.posts().length === 3);
  const next = { after_message_id: after };
  const sent = await at.send(runId, next, { "idempotency-key": "kept" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const count = await written();
  const found = () => at.send(runId, { ...next, model_key: undefined, resolve_only: true }, { "idempotency-key": "kept" });
  assert.deepEqual([(await found()).status, (await found()).body], [202, sent.body]);
  await at.api("POST", `/runs/${runId}/stop`);
  await at.settle(runId);
  assert.deepEqual([(await found()).status, (await found()).body], [202, sent.body], "a Stop in between changes nothing");
  assert.equal(await written(), count + 1, "the Stop's row alone");
});
