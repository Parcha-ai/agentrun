// A run's read whose cut is refused time after time (not-ready.ts): refused (503) for a while, then answered without its
// words, with its status, its times and its figures, and whole again once its cut is made. Every value is synthetic.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { storeOn } from "./store-helpers.mjs";
import { serve } from "./support.mjs";
import { fakeClock, firings, made, schedule, until } from "./trigger-support.mjs";
import { assistant, call, result, user } from "./timeline-lib-support.mjs";

const { NotReadyClock, notReadyAfter } = await import("../dist/not-ready.js");
const { CutNotReadYet } = await import("../dist/run-cut.js");
const { ApiError } = await import("../dist/errors.js");
const { rowCutBudget, ROW_CUT_INLINE_CHARS } = await import("../dist/row-cut-pool.js");
const { FIRST_READ_CHARS, firstReadBudget } = await import("../dist/first-read-pool.js");
const { runNotReadyOverStore, runViewOverStore } = await import("../dist/store-view.js");
const { personCountOf } = await import("../dist/person-text.js");
const { errorWithoutWords } = await import("../dist/end-evidence.js");
const { capacityEnd } = await import("../dist/computer-capacity.js");
const { previousResultNotReady } = await import("../dist/trigger-targets.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { tasksExtension } = await import("../dist/mcp-tasks.js");
const { NOT_READY_WORDS, pendingWithoutWords } = await import("../dist/run-view.js");

const WORD = "zebrafinch";
const prose = (chars) => `${WORD} notes say the order shipped on time. `.repeat(Math.ceil(chars / 48));
const typed = () => `${randomBytes(4).toString("hex")} ${prose(FIRST_READ_CHARS * 1.3)}`;
const never = () => new Promise(() => {});
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

/** The refusals and the wait of this file's reads, put back after `t`. */
function settings(t) {
  const was = { first: firstReadBudget.ms, row: rowCutBudget.ms, ...notReadyAfter };
  const back = () => {
    firstReadBudget.ms = was.first;
    rowCutBudget.ms = was.row;
    Object.assign(notReadyAfter, { ms: was.ms, graceMs: was.graceMs, askMs: was.askMs, most: was.most });
  };
  t.after(back);
  return { whole: () => { firstReadBudget.ms = was.first; rowCutBudget.ms = was.row; } };
}

test("the clock: refused while it is short, answered without the words past it, whole again ends it, and the next refusal starts it anew", async () => {
  let now = 0;
  const clock = new NotReadyClock(() => now);
  const refuse = async () => { throw new CutNotReadYet(); };
  const without = async () => "without";
  await assert.rejects(clock.read("run-1", refuse, without), CutNotReadYet);
  now = notReadyAfter.ms - 1;
  await assert.rejects(clock.read("run-1", refuse, without), CutNotReadYet);
  await assert.rejects(clock.read("run-2", refuse, without), CutNotReadYet, "each run has its own");
  now = notReadyAfter.ms;
  assert.equal(await clock.read("run-1", refuse, without), "without");
  await assert.rejects(clock.read("run-2", refuse, without), CutNotReadYet);
  assert.equal(await clock.read("run-1", async () => "whole", without), "whole");
  await assert.rejects(clock.read("run-1", refuse, without), CutNotReadYet, "begun anew");
});

test("the clock: a read that fails for another reason is that failure and starts none; a refusal's clock outlives one", async () => {
  let now = 0;
  const clock = new NotReadyClock(() => now);
  const refuse = async () => { throw new CutNotReadYet(); };
  const missing = async () => { throw new ApiError("not_found", "no run"); };
  await assert.rejects(clock.read("run-1", missing, never), { code: "not_found" });
  now = notReadyAfter.ms;
  await assert.rejects(clock.read("run-1", refuse, never), CutNotReadYet, "the first refusal begins it");
  now += notReadyAfter.ms;
  await assert.rejects(clock.read("run-1", missing, never), { code: "not_found" }, "past it, a failure of another kind is still told");
  assert.equal(await clock.read("run-1", refuse, async () => "without"), "without");
});

test("the clock: a read still waiting when it is reached is answered then, one read goes on behind the answers, and its end lets the next be whole", async (t) => {
  const { ms, graceMs } = notReadyAfter;
  t.after(() => Object.assign(notReadyAfter, { ms, graceMs }));
  Object.assign(notReadyAfter, { ms: 120, graceMs: 40 });
  const clock = new NotReadyClock();
  let [begun, finish] = [0, undefined];
  const slow = () => (begun++, new Promise((resolve) => { finish = resolve; }));
  const at = performance.now();
  assert.equal(await clock.read("run-1", slow, async () => "without"), "without");
  assert.ok(performance.now() - at >= 110, "it waited until then");
  for (let i = 0; i < 3; i++) assert.equal(await clock.read("run-1", slow, async () => "without"), "without");
  assert.equal(begun, 1, "one read behind them all");
  finish("older");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await clock.read("run-1", async () => "newer", never), "newer", "read again, never an earlier caller's");
});

test("the clock holds no more runs than its bound, and never drops one being read", async (t) => {
  const { most } = notReadyAfter;
  t.after(() => { notReadyAfter.most = most; });
  notReadyAfter.most = 2;
  let now = 0;
  const clock = new NotReadyClock(() => now);
  const refuse = async () => { throw new CutNotReadYet(); };
  for (const run of ["a", "b", "c"]) await assert.rejects(clock.read(run, refuse, never), CutNotReadYet);
  now = notReadyAfter.ms;
  await assert.rejects(clock.read("a", refuse, never), CutNotReadYet, "the oldest was dropped: its clock begins again");
  assert.equal(await clock.read("c", refuse, async () => "without"), "without");
});

test("the clock asks a reader back for `askMs` from the first refused read, then no more, and anew after a restart", async () => {
  let now = 0;
  const refuse = async () => { throw new CutNotReadYet(); };
  const asks = async (askAgain) => askAgain;
  const clock = new NotReadyClock(() => now);
  await assert.rejects(clock.read("run-1", refuse, asks), CutNotReadYet);
  now = notReadyAfter.askMs - 1;
  assert.equal(await clock.read("run-1", refuse, asks), true);
  now = notReadyAfter.askMs;
  assert.equal(await clock.read("run-1", refuse, asks), false);
  now += 3_600_000;
  assert.equal(await clock.read("run-1", refuse, asks), false, "an hour on, still no more");
  assert.equal(await clock.read("run-1", async () => "whole", asks), "whole", "words that come late are whole all the same");
  const restarted = new NotReadyClock(() => now);
  await assert.rejects(restarted.read("run-1", refuse, asks), CutNotReadYet);
  now += notReadyAfter.askMs;
  assert.equal(await restarted.read("run-1", refuse, asks), false, "one more such wait, and an end");
});

// A client that gives up on a run after 300 s without an answer, and on one read after 30 s.
for (const [name, plan] of [
  ["one server", [{ from: 0 }]],
  ["a restart just before the first clock ends, with 90 s down", [{ from: 0, to: 59_000 }, { from: 149_000 }]],
]) {
  test(`a run whose cut is never made answers within 300 s by its client's reads: ${name}`, async () => {
    let now = 0;
    const refuse = async () => { throw new CutNotReadYet(); };
    const servers = plan.map((one) => ({ ...one, clock: new NotReadyClock(() => now) }));
    let answered;
    // Refused after most of a read's 30 s, asked again 5 s later.
    while (answered === undefined && now < 600_000) {
      const server = servers.find(({ from, to = Infinity }) => now >= from && now < to);
      if (server) await server.clock.read("run-1", refuse, async () => { answered = now; }).catch(() => undefined);
      if (answered === undefined) now += 5_000 + (server ? 1_000 : 0);
    }
    assert.ok(answered < 300_000, `answered at ${answered}`);
  });
}

test("two servers side by side, each with its own clock and asked in turn, still answer within 300 s", async () => {
  let now = 0;
  const refuse = async () => { throw new CutNotReadYet(); };
  const servers = [new NotReadyClock(() => now), new NotReadyClock(() => now)];
  let answered;
  for (let turn = 0; answered === undefined && now < 600_000; turn++, now += 35_000) {
    await servers[turn % 2].read("run-1", refuse, async () => { answered = now; }).catch(() => undefined);
  }
  assert.ok(answered < 300_000, `answered at ${answered}`);
});

/** A run on `api`, started with `content` and ended completed with `answer`, or as `end` says. */
async function endedRun(api, store, { content = "Read the notes.", answer, end = {} }) {
  await api("POST", "/agents", { definition: { id: "reader", name: "reader", instructions: "Answer.", tools: [] } });
  const id = (await api("POST", "/agents/reader/runs", { input: { content } })).body.run_id;
  return ended(store, id, { content, answer, end });
}

/** Run `id` claimed, answered and ended. */
async function ended(store, id, { content, answer, end = {} }) {
  const claim = await store.claim(id, "runner-a", { leaseMs: 600_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], context);
  for (const entry of [user(content), assistant([{ type: "text", text: answer }])]) await commitWrites(journal, [{ type: "entry", value: { ...entry, id: await journal.mintId(), conversationId: 1 } }], context);
  await journal.close();
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Read.", costUsd: 0.01, endedAt: Date.now(), ...end });
  return id;
}

for (const [name, refuse, run] of [
  ["its person's words are not counted in time", () => { firstReadBudget.ms = 0; }, () => ({ content: typed(), answer: `The ${WORD} order shipped.` })],
  ["its rows are not cut in time", () => { rowCutBudget.ms = 0; }, () => ({ answer: prose(4 * ROW_CUT_INLINE_CHARS).trimEnd() })],
]) {
  test(`over HTTP, a completed run while ${name}: 503 first, then its status and cost without its words, and whole once the cut is made`, { timeout: 120_000 }, async (t) => {
    const { whole } = settings(t);
    const { api, store } = await serve(t, { runner: false });
    refuse();
    const given = run();
    const id = await endedRun(api, store, given);
    const first = await api("GET", `/runs/${id}`);
    assert.deepEqual([first.status, first.headers.get("retry-after")], [503, "5"]);
    notReadyAfter.ms = 0;
    for (let i = 0; i < 2; i++) {
      const read = await api("GET", `/runs/${id}`);
      assert.equal(read.status, 200, JSON.stringify(read.body).slice(0, 300));
      const { status, state, result, error, cost, ended_at, text_not_ready, learning_receipt } = read.body;
      assert.deepEqual({ status, state, result, error, text_not_ready, learning_receipt }, { status: "completed", state: "idle", result: null, error: null, text_not_ready: { retry_after_ms: 5000, message: "The run finished. Its answer can't be shown yet." }, learning_receipt: null });
      assert.equal(cost.usd, 0.01);
      assert.ok(ended_at);
      assert.equal(JSON.stringify(read.body).includes(WORD), false, "no word of the run");
      // A new server's refusal is not the end of the figures either.
      const usage = await api("GET", `/runs/${id}/usage`);
      assert.equal(usage.status, 200, JSON.stringify(usage.body).slice(0, 300));
    }
    whole();
    const read = await api("GET", `/runs/${id}`);
    assert.deepEqual([read.status, read.body.status, read.body.result.final_answer, "text_not_ready" in read.body], [200, "completed", given.answer, false]);
    assert.equal("text_not_ready" in (await api("GET", `/runs/${id}/usage`)).body, false);
  });
}

test("over HTTP, a working run whose start was never counted keeps its status and claim, and a missing run is still 404", { timeout: 120_000 }, async (t) => {
  const { whole } = settings(t);
  const { api, store } = await serve(t, { runner: false });
  await api("POST", "/agents", { definition: { id: "reader", name: "reader", instructions: "Answer.", tools: [] } });
  firstReadBudget.ms = 0;
  const id = (await api("POST", "/agents/reader/runs", { input: { content: typed() } })).body.run_id;
  const journal = store.journal(await store.claim(id, "runner-a", { leaseMs: 600_000 }));
  t.after(() => journal.close());
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], context);
  await commitWrites(journal, [{ type: "entry", value: { ...user(WORD), id: await journal.mintId(), conversationId: 1 } }], context);
  notReadyAfter.ms = 0;
  const read = await api("GET", `/runs/${id}`);
  assert.deepEqual([read.status, read.body.status, read.body.result, read.body.text_not_ready], [200, "working", null, { retry_after_ms: 5000, message: "The run's words can't be shown yet." }]);
  assert.ok(read.body.claim);
  assert.equal(JSON.stringify(read.body).includes(WORD), false);
  const usage = await api("GET", `/runs/${id}/usage`);
  assert.deepEqual([usage.status, usage.body.reason, usage.body.text_not_ready], [200, "running", { retry_after_ms: 5000, message: "The run's words can't be shown yet." }]);
  whole();
  const later = (await api("GET", `/runs/${id}`)).body;
  assert.equal("text_not_ready" in later, false);
  for (const field of ["status", "state", "last_progress_at", "cost"]) assert.deepEqual(read.body[field], later[field], field);
  assert.equal(read.body.claim.runner_id, later.claim.runner_id);
  for (const path of ["", "/usage"]) assert.equal((await api("GET", `/runs/no-such-run${path}`)).status, 404);
});

test("over HTTP, a finished run without its words asks its reader back, then stops asking and still says so; a task over MCP follows", { timeout: 120_000 }, async (t) => {
  const { whole } = settings(t);
  const { api, store } = await serve(t, { runner: false });
  firstReadBudget.ms = 0;
  const id = await endedRun(api, store, { content: typed(), answer: `The ${WORD} order.` });
  notReadyAfter.ms = 0;
  const said = "The run finished. Its answer can't be shown yet.";
  const asked = (await api("GET", `/runs/${id}`)).body;
  assert.deepEqual([asked.status, asked.poll_after_ms, asked.result, asked.text_not_ready.message], ["completed", 5000, null, said]);
  const task = async () => (await tasksExtension().answer("tasks/get", { taskId: `run:${id}` }, { tool: async () => ({ content: [], structuredContent: (await api("GET", `/runs/${id}`)).body }) }, { extensions: { "io.modelcontextprotocol/tasks": {} } })).result;
  const working = await task();
  assert.deepEqual([working.status, working.pollIntervalMs, working.statusMessage.startsWith(said)], ["working", 5000, true]);
  notReadyAfter.askMs = 0;
  const left = (await api("GET", `/runs/${id}`)).body;
  assert.deepEqual([left.status, left.poll_after_ms, left.result, left.text_not_ready.message], ["completed", 0, null, said], "never a run that gave no answer");
  const done = await task();
  assert.deepEqual([done.status, done.statusMessage, done.result.content[0].text], ["completed", said, said]);
  whole();
  const read = (await api("GET", `/runs/${id}`)).body;
  assert.deepEqual([read.poll_after_ms, read.result.final_answer, "text_not_ready" in read], [0, `The ${WORD} order.`, false]);
});

test("over HTTP, a failed run keeps its error's code, its message withheld", { timeout: 120_000 }, async (t) => {
  const { whole } = settings(t);
  const { api, store } = await serve(t, { runner: false });
  firstReadBudget.ms = 0;
  const id = await endedRun(api, store, { content: typed(), answer: `The ${WORD} order.`, end: { state: "failed", outcome: null, summary: capacityEnd(WORD, "sandbox") } });
  notReadyAfter.ms = 0;
  const { error, status, text_not_ready } = (await api("GET", `/runs/${id}`)).body;
  assert.deepEqual([status, error, Boolean(text_not_ready)], ["failed", { code: "computer_unavailable", message: NOT_READY_WORDS, retryable: true, details: { reason: "capacity" } }, true]);
  whole();
  const read = (await api("GET", `/runs/${id}`)).body.error;
  assert.deepEqual([read.code, read.message.includes(WORD)], ["computer_unavailable", true]);
});

test("an error without its words keeps its code, its limit and a class of this server's, and nothing else of its details", () => {
  assert.deepEqual(errorWithoutWords({ code: "spend_cap_reached", message: WORD, retryable: false, limit: "usd" }, "fixed"), { code: "spend_cap_reached", message: "fixed", retryable: false, limit: "usd" });
  assert.deepEqual(errorWithoutWords({ code: "computer_unavailable", message: WORD, retryable: true, details: { reason: "rate_limited", provider: WORD, status: 429 } }, "fixed"), { code: "computer_unavailable", message: "fixed", retryable: true, details: { reason: "rate_limited" } });
  assert.deepEqual(errorWithoutWords({ code: "run_failed", message: WORD, retryable: false, details: { reason: "no_answer", model: WORD } }, "fixed").details, { reason: "no_answer" });
  assert.equal("details" in errorWithoutWords({ code: "run_failed", message: WORD, retryable: false, details: { reason: WORD } }, "fixed"), false);
});

test("what a run waits on without its words, each kind: the kind, ids, times and figures stay", () => {
  const at = "2026-12-01T10:00:00.000Z";
  const cards = {
    question: { question: WORD, asked_at: at },
    approval: { id: "c1", tool: WORD, call_id: "c1", args_preview: WORD, summary: WORD, asks_because: WORD, child: WORD, requested_at: at, price: 0.02, destructive: true },
    budget: { limit: "user", cap_usd: 1, spent_usd: 0.5, suggested_cap_usd: 3, allowance: { provider: WORD, allowance_left_usd: 0, pool_left_usd: 0 }, said: WORD, at, node: WORD },
    browser: { instruction: WORD, completion_condition: WORD, asked_at: at, expires_at: at },
    computer: { computer: "phone", instruction: WORD, completion_condition: WORD, asked_at: at, expires_at: at },
    stopped: { reason: "model_login_plan_limit", message: WORD },
    model_key_spent: { said: WORD, at },
  };
  for (const [kind, fields] of Object.entries(cards)) {
    const shown = pendingWithoutWords({ kind, ...fields });
    assert.equal(shown.kind, kind);
    assert.equal(JSON.stringify(shown).includes(WORD), false, kind);
    for (const [name, value] of Object.entries(fields)) if (value !== WORD && !JSON.stringify(value).includes(WORD)) assert.deepEqual(shown[name], value, `${kind}.${name}`);
  }
  assert.equal(pendingWithoutWords(null), null);
});

const deps = (held) => ({ origin: "https://run.test", serverSecrets: () => held, sealKey: undefined, keyEnv: () => ({}), now: () => T0 + 2_000 });
/** Every string of `value` by its path. */
function strings(value, path = "", out = new Map()) {
  if (typeof value === "string") out.set(path, value);
  else if (value !== null && typeof value === "object") for (const [key, one] of Object.entries(value)) strings(one, `${path}/${key}`, out);
  return out;
}

test("each field the cut touches in a whole read is empty or a fixed sentence in one without the words, for a run waiting on each kind and an ended one", async (t) => {
  const { store } = await storeOn(t);
  const key = `cv${randomBytes(16).toString("hex")}`;
  const said = `${WORD} ${key}`;
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  const waits = {
    approval: { kind: "agentrun.ask", data: { callId: "c1", tool: "web_fetch", args: { url: said }, requestedAt: iso(T0 + 1_500), price: 0.02 } },
    budget: { kind: "agentrun.budget", data: { pending: { kind: "budget", cap_usd: 0.5, spent_usd: 0.3, held_usd: 0.1, needs_usd: 1, least_cap_usd: 1.4, suggested_cap_usd: 11 }, words: `${WORD} budget` } },
    browser: { kind: "agent.handover", data: { state: "waiting", id: "h1", session: "browser-1", instruction: said, completion_condition: said, asked_at: iso(T0 + 1_000), expires_at: iso(T0 + 3_600_000) } },
    completed: undefined,
  };
  for (const [kind, entry] of Object.entries(waits)) {
    const id = `run-${kind}`;
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: said }, title: said, place: { mode: "runner" } } });
    const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
    const journal = store.journal(claim);
    const add = async (one) => commitWrites(journal, [{ type: "entry", value: { ...one, id: await journal.mintId(), conversationId: 1 } }], context);
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], context);
    await add(user(said));
    if (entry) {
      await add(assistant([call("c1", "web_fetch", { url: said })]));
      await add(entry);
      await store.release(claim);
    } else {
      await add(assistant([call("c1", "bash", { command: said })]));
      await add(result("c1", "bash", said));
      await add(assistant([{ type: "text", text: `The answer: ${said}.` }]));
      await store.runs.update(claim, { state: "ended", outcome: "completed", summary: said, costUsd: 0.25, endedAt: T0 + 5_000 });
    }
    const whole = (await runViewOverStore(store, id, deps([key]))).view;
    const without = (await runNotReadyOverStore(store, id, deps([key]))).view;
    assert.deepEqual([...strings(whole)].filter(([, text]) => text.includes(key)), [], `${kind}, whole`);
    const cut = [...strings(whole)].filter(([, text]) => text.includes("[redacted]") || text.includes(WORD));
    assert.ok(cut.length > 0, `${kind}: the whole read has fields the cut touched`);
    const left = strings(without);
    for (const [path] of cut) assert.ok(["", undefined, "Not ready yet"].includes(left.get(path)), `${kind}${path}: ${left.get(path)}`);
    assert.deepEqual([...left].filter(([, text]) => text.includes(WORD) || text.includes(key)), [], kind);
    assert.deepEqual(without.text_not_ready, { retry_after_ms: 5000, message: entry ? "The run waits on a person. What it waits on can't be shown yet." : "The run finished. Its answer can't be shown yet." });
    for (const field of ["run_id", "status", "state", "ended_at", "last_progress_at", "cost", "claim"]) assert.deepEqual(without[field], whole[field], `${kind}.${field}`);
    assert.equal(without.pending?.kind, whole.pending?.kind);
    if (entry) assert.equal(without.pending.kind, kind);
  }
});

test("a run whose person's words can never be counted is withheld as before, its status and cost read, with no `text_not_ready` and no 503", { timeout: 120_000 }, async (t) => {
  settings(t);
  const { api, store } = await serve(t, { runner: false });
  const inline = personCountOf.inline;
  t.after(() => { personCountOf.inline = inline; });
  personCountOf.inline = async () => { throw new Error("rule threw"); };
  const id = await endedRun(api, store, { content: `${randomBytes(4).toString("hex")} ${WORD}`, answer: WORD });
  for (const ms of [60_000, 0]) {
    notReadyAfter.ms = ms;
    const { status, body } = await api("GET", `/runs/${id}`);
    assert.deepEqual([status, body.status, body.cost.usd, "text_not_ready" in body], [200, "completed", 0.01, false]);
    assert.equal(JSON.stringify(body).includes(WORD), false);
    assert.equal((await api("GET", `/runs/${id}/usage`)).status, 403);
  }
});

test("a schedule whose last run can never be read: its next firing is refused at first, then starts one run, told so, and none is failed", { timeout: 120_000 }, async (t) => {
  settings(t);
  const clock = fakeClock("2026-06-01T00:00:00Z");
  const { api, store } = await serve(t, { runner: false, triggerClock: clock });
  await made(api, "digest");
  const content = typed();
  const created = await api("POST", "/triggers", { ...schedule("digest", { every_s: 600, start_at: "2026-06-01T00:10:00Z" }), target: { kind: "start_run", agent_id: "digest", input: { content }, max_cost_usd: 0.5 } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  const all = async () => (await api("GET", `/triggers/${id}/firings`)).body.firings;
  firstReadBudget.ms = 0;
  clock.to("2026-06-01T00:10:00Z");
  const [first] = await firings(api, id, 1);
  assert.equal(first.status, "started", JSON.stringify(first));
  await ended(store, first.run_id, { content, answer: `The ${WORD} order shipped.` });

  // Refused while the clock is short: the firing stays due, never started as if there were no last result.
  clock.to("2026-06-01T00:20:00Z");
  const due = await until(async () => (await all()).find((f) => f.status === "due" && f.attempts === 1), 20_000, "the firing's first try is refused");
  assert.equal(due.run_id, null, JSON.stringify(due));
  // Past it, with the last run as unreadable as before, the same firing starts its run.
  notReadyAfter.ms = 0;
  const second = await until(async () => {
    // Set at each look: the refused try is written before the timer of its next one is armed.
    clock.to("2026-06-01T00:20:06Z");
    return (await all()).find((f) => f.key === due.key && f.status === "started");
  }, 20_000, "the firing starts");
  const said = readLaunchBody((await store.runs.launch(second.run_id)).body).input.content;
  assert.ok(said.endsWith(previousResultNotReady(first.run_id)), `told that the last result can't be read yet: ${said.slice(-400)}`);
  assert.equal(said.includes(`The ${WORD} order shipped.`), false, "no word of the last run's answer");
  // Tried again later, it starts no second run, and the trigger is on with no failure counted.
  clock.to("2026-06-01T00:29:00Z");
  assert.deepEqual((await firings(api, id, 2)).map((f) => f.status), ["started", "started"]);
  assert.equal((await api("GET", "/runs?agent_id=digest")).body.runs.length, 2);
  const trigger = (await api("GET", `/triggers/${id}`)).body;
  assert.deepEqual([trigger.enabled, trigger.failures_in_a_row], [true, 0]);
});
