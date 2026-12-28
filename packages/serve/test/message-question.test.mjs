// POST /runs/{id}/messages with `question_asked_at`: the message is the answer to the question the run asked then, or
// nothing. It is checked in the message's write turn against the run read there, so an answer written first (this
// route's, or one with no precondition, as the console sends) makes a later one 412 precondition_failed, never a steer
// or a follow-up; two sent at once write one. On the faux model, whose asker asks "Which region should I use?".
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { openStore } from "../dist/store/index.js";
import { serve } from "./support.mjs";

/** The run's read until `check` holds on it. */
async function until(api, runId, check, what) {
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const read = (await api("GET", `/runs/${runId}`)).body;
    if (check(read)) return read;
  }
  assert.fail(`run ${runId} never ${what}`);
}

/** A message that is the answer to the question asked at `asked`. */
const answer = (api, runId, content, asked) => api("POST", `/runs/${runId}/messages`, { content, question_asked_at: asked });

test("a message naming its question is sent only while that question is the one the run waits on: another, none, or one answered at once is 412 and writes nothing", { timeout: 120_000 }, async (t) => {
  // Each message is held at its door (beforeSubmit: inside its agent's write turn, after its checks) until `release`,
  // so a second message sent meanwhile queues behind it.
  const submits = [];
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const server = await serve(t, {
    beforeSubmit: async (runId, content) => {
      submits.push(content);
      await held;
    },
  });
  const { api } = server;
  assert.equal((await api("POST", "/agents", { definition: { id: "asker", name: "asker", instructions: "Answer.", tools: ["ask_person"] } })).status, 201);
  const runId = (await api("POST", "/agents/asker/runs", { input: { content: "Pick a region." } })).body.run_id;
  const waiting = await until(api, runId, (read) => read.pending?.kind === "question", "asked");
  const asked = waiting.pending.asked_at;

  const wrongType = await answer(api, runId, "eu", 7);
  assert.deepEqual([wrongType.status, wrongType.body.error.fields[0].field], [422, "question_asked_at"]);
  const another = await answer(api, runId, "eu", "2020-01-01T00:00:00.000Z");
  assert.deepEqual([another.status, another.body.error.code, another.body.error.details], [412, "precondition_failed", { reason: "question_not_pending", question_asked_at: asked }]);
  // The server knows its own runner by name and incarnation. An older runner
  // alongside it can still reopen a run, even if it reports the checkout's version.
  const other = { runner: "other", incarnation: "another-process", refused: null, slots: 1, version: "0.1.0-beta.83" };
  await server.store.runners.put(other);
  const blocked = await answer(api, runId, "eu", asked);
  assert.equal(blocked.status, 503);
  assert.match(blocked.body.error.message, /other at 0.1.0-beta.83/);
  await server.store.runners.remove(other.runner, other.incarnation);
  assert.deepEqual(submits, [], "nothing reached the door");

  // Two answers to the question at once: the first is held at its door, the second waits for its turn, then reads the
  // run going on from the first.
  const first = answer(api, runId, "eu", asked);
  for (const end = Date.now() + 10_000; !submits.length; await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < end, "the first reached its door");
  const second = answer(api, runId, "us", asked);
  await new Promise((resolve) => setTimeout(resolve, 300));
  release();
  const [sent, late] = await Promise.all([first, second]);
  assert.deepEqual([sent.status, sent.body.mode], [202, "answer"], JSON.stringify(sent.body));
  assert.deepEqual([late.status, late.body.error.code, late.body.error.details], [412, "precondition_failed", { reason: "question_not_pending", question_asked_at: null }]);
  assert.match(late.body.error.message, /^Not sent: the run waits on no question now/);
  assert.deepEqual(submits, ["eu"], "one answer written");

  const done = await until(api, runId, (read) => read.status === "completed", "completed");
  assert.deepEqual(JSON.parse(done.result.final_answer), { region: "eu" });
  // Ended: the question is gone, so an answer to it is refused.
  assert.equal((await answer(api, runId, "us", asked)).status, 412);
  assert.deepEqual(submits, ["eu"]);
});

test("an answer with no precondition (the console's) written first makes a named answer 412", { timeout: 120_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  assert.equal((await api("POST", "/agents", { definition: { id: "asker", name: "asker", instructions: "Answer.", tools: ["ask_person"] } })).status, 201);
  const runId = (await api("POST", "/agents/asker/runs", { input: { content: "Pick a region." } })).body.run_id;
  const asked = (await until(api, runId, (read) => read.pending?.kind === "question", "asked")).pending.asked_at;
  const plain = await api("POST", `/runs/${runId}/messages`, { content: "eu" });
  assert.deepEqual([plain.status, plain.body.mode], [202, "answer"]);
  const late = await answer(api, runId, "us", asked);
  assert.deepEqual([late.status, late.body.error.details.reason], [412, "question_not_pending"]);
  const done = await until(api, runId, (read) => read.status === "completed", "completed");
  assert.deepEqual(JSON.parse(done.result.final_answer), { region: "eu" });
});

/** The one sentence the server puts in front of words that came after their question was answered. */
const LATE = "This came after the question was answered. It is not the answer.";
/** An answer that is passed on as a plain message when its question was answered first. */
const passing = (api, runId, content, asked, more = {}, headers) => api("POST", `/runs/${runId}/messages`, { content, question_asked_at: asked, if_answered: "pass_on", ...more }, headers);
const textsOf = async (store, runId) => (await store.commands(runId, 0)).map((command) => command.body?.text);

test("two answers at once with if_answered: one is the answer, the other is passed on behind one sentence, and the run has each once", { timeout: 120_000 }, async (t) => {
  const submits = [];
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const server = await serve(t, { beforeSubmit: async (runId, content) => void (submits.push(content), await held) });
  const { api, store } = server;
  assert.equal((await api("POST", "/agents", { definition: { id: "asker", name: "asker", instructions: "Answer.", tools: ["ask_person"] } })).status, 201);
  const runId = (await api("POST", "/agents/asker/runs", { input: { content: "Pick a region." } })).body.run_id;
  const asked = (await until(api, runId, (read) => read.pending?.kind === "question", "asked")).pending.asked_at;

  const first = passing(api, runId, "eu", asked);
  for (const end = Date.now() + 10_000; !submits.length; await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < end, "the first reached its door");
  const second = passing(api, runId, "us", asked);
  await new Promise((resolve) => setTimeout(resolve, 300));
  release();
  const [sent, late] = await Promise.all([first, second]);
  assert.deepEqual([sent.status, sent.body.mode, sent.body.passed_on], [202, "answer", undefined], JSON.stringify(sent.body));
  assert.deepEqual([late.status, late.body.passed_on], [202, true], JSON.stringify(late.body));
  assert.equal(late.body.mode, "follow_up");
  assert.deepEqual(await textsOf(store, runId), ["eu", `${LATE}\n\nus`]);

  await until(api, runId, (read) => read.status === "completed", "completed");
  for (const end = Date.now() + 30_000; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const said = (await api("GET", `/runs/${runId}/timeline`)).body.rows.filter((row) => row.kind === "user_message").map((row) => row.text);
    if (said.includes(`${LATE}\n\nus`) || Date.now() > end) {
      assert.deepEqual(said.filter((text) => text === "eu" || text.startsWith(LATE)), ["eu", `${LATE}\n\nus`]);
      break;
    }
  }
});

/** A run of `harness` with no runner: its journal written by hand, so a test says when it asks. */
async function unrun(t, harness = "pi", options = {}) {
  // No runner and so no model is called: claude-agent and codex only need to read as set up.
  for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) {
    const was = process.env[name];
    process.env[name] = "fake-test-key";
    t.after(() => { was === undefined ? delete process.env[name] : (process.env[name] = was); });
  }
  let db;
  // The faux model is pi's and claude-agent's; codex runs an OpenAI model, so it starts without the faux.
  const server = await serve(t, { runner: false, openStore: async (given) => (db = await openStore(given)), ...(harness === "codex" ? { faux: undefined } : {}), ...options });
  const { api, store } = server;
  assert.equal((await api("POST", "/agents", { definition: { id: "asker", name: "asker", harness, instructions: "Answer.", tools: ["ask_person"], ...(harness === "codex" ? { model: "openai/gpt-6.1-sol" } : {}) } })).status, 201);
  const start = await api("POST", "/agents/asker/runs", { input: { content: "Choose." } });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  const id = start.body.run_id;
  let at = Date.now() - 60_000;
  let asks = 0;
  /** Claims the run, writes a turn that asks `question` and parks it: the question's asked_at. */
  const ask = async (question) => {
    const held = await store.claim(id, "runner", { leaseMs: 60_000 });
    const journal = store.journal(held);
    at += 1_000;
    const call = `call-${++asks}`;
    const writes = asks === 1 ? [{ type: "conversation", value: { id: 1 } }] : [];
    for (const [kind, message] of [
      ["pi.user", { role: "user", content: "Choose." }],
      ["pi.assistant", { role: "assistant", stopReason: "tool_use", content: [{ type: "toolCall", id: call, name: "ask_person", arguments: { questions: [{ question }] } }] }],
      ["pi.tool-result", { role: "tool", toolCallId: call, content: [{ type: "text", text: "ok" }] }],
    ]) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ ...message, timestamp: at }] } });
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
    // Due at once, so the next ask may claim it again: nothing else claims here.
    await store.release(held, { state: "parked", wakeAt: Date.now() - 1 });
    return new Date(at).toISOString();
  };
  return { server, api, store, db, id, ask, read: async () => (await api("GET", `/runs/${id}`)).body };
}

for (const harness of ["pi", "claude-agent", "codex"]) {
  test(`${harness}: two answers at once, then the same key again after a lost reply: one answer, one message passed on, the same reply`, { timeout: 120_000 }, async (t) => {
    const run = await unrun(t, harness);
    const asked = await run.ask("Where?");
    const keys = [{ "Idempotency-Key": "from-eu" }, { "Idempotency-Key": "from-us" }];
    const replies = await Promise.all(["eu", "us"].map((words, i) => passing(run.api, run.id, words, asked, {}, keys[i])));
    assert.deepEqual(replies.map((reply) => reply.status), [202, 202], JSON.stringify(replies.map((reply) => reply.body)));
    const lost = replies.findIndex((reply) => reply.body.passed_on === true);
    const words = ["eu", "us"];
    assert.deepEqual([replies[lost].body.mode, replies[1 - lost].body.mode, replies[1 - lost].body.passed_on], ["follow_up", "answer", undefined]);
    assert.deepEqual(await textsOf(run.store, run.id), [words[1 - lost], `${LATE}\n\n${words[lost]}`]);
    // The reply to the passed-on one never arrived: the same request again, and then only asked about.
    for (const more of [{}, { resolve_only: true }]) {
      const again = await passing(run.api, run.id, words[lost], asked, more, keys[lost]);
      assert.deepEqual([again.status, again.body, again.headers.get("idempotent-replayed")], [202, replies[lost].body, "true"]);
    }
    const other = await passing(run.api, run.id, "asia", asked, {}, keys[lost]);
    assert.deepEqual([other.status, other.body.error.code], [409, "idempotency_mismatch"]);
    assert.equal((await run.store.commands(run.id, 0)).length, 2);
  });

  test(`${harness}: late words never answer another question, waiting or asked as they are written`, { timeout: 120_000 }, async (t) => {
    const run = await unrun(t, harness);
    const first = await run.ask("Where?");
    const second = await run.ask("Why?");
    const before = (await run.read()).pending;
    assert.equal(before.asked_at, second);
    const refused = await passing(run.api, run.id, "eu", first, {}, { "Idempotency-Key": "late" });
    assert.deepEqual([refused.status, refused.body.error.details], [412, { reason: "question_not_pending", question_asked_at: second }]);
    assert.equal((await passing(run.api, run.id, "eu", first, {}, { "Idempotency-Key": "late" })).status, 412);
    assert.deepEqual(await run.store.commands(run.id, 0), []);
    assert.deepEqual((await run.read()).pending, before);
  });

  test(`${harness}: a question asked between the check and the write refuses the late words`, { timeout: 120_000 }, async (t) => {
    const run = await unrun(t, harness);
    const command = run.db.command.bind(run.db);
    let second;
    t.mock.method(run.db, "command", async (runId, input, options) => {
      second ??= await run.ask("Why?");
      return command(runId, input, options);
    });
    // Queued and waiting on nothing as it is read, so the words are on their way in as a plain message.
    const refused = await passing(run.api, run.id, "eu", "2020-01-01T00:00:00.000Z", {}, { "Idempotency-Key": "raced" });
    assert.deepEqual([refused.status, refused.body.error.details], [412, { reason: "question_not_pending", question_asked_at: second }]);
    assert.deepEqual(await run.store.commands(run.id, 0), []);
    assert.equal((await run.read()).pending.asked_at, second);
  });
}

test("an answer another server wrote between the check and the write passes these words on", { timeout: 120_000 }, async (t) => {
  const run = await unrun(t);
  const asked = await run.ask("Where?");
  const command = run.db.command.bind(run.db);
  let raced = false;
  t.mock.method(run.db, "command", async (runId, input, options) => {
    if (!raced) (raced = true), await command(runId, { kind: "steer", body: { text: "us", message_id: "m-other" } });
    return command(runId, input, options);
  });
  const reply = await passing(run.api, run.id, "eu", asked, {}, { "Idempotency-Key": "second" });
  assert.deepEqual([reply.status, reply.body.passed_on, reply.body.mode], [202, true, "follow_up"], JSON.stringify(reply.body));
  assert.deepEqual(await textsOf(run.store, run.id), ["us", `${LATE}\n\neu`]);
});

test("if_answered takes pass_on alone, on a message that names its question, with nothing that is not an answer's", { timeout: 120_000 }, async (t) => {
  const run = await unrun(t);
  const asked = await run.ask("Where?");
  const named = { content: "eu", question_asked_at: asked, if_answered: "pass_on" };
  for (const [body, field, reason] of [
    [{ ...named, if_answered: "drop" }, "if_answered", "not_an_option"],
    [{ ...named, if_answered: true }, "if_answered", "not_an_option"],
    [{ content: "eu", if_answered: "pass_on" }, "if_answered", "not_allowed"],
    [{ ...named, trigger_firing: {} }, "if_answered", "not_allowed"],
    [{ ...named, follow_up_after: "1.2" }, "if_answered", "not_allowed"],
    [{ ...named, max_cost_usd: 1 }, "if_answered", "not_allowed"],
    [{ ...named, model_access: { kind: "model_key" }, model_key: "not-a-secret" }, "if_answered", "not_allowed"],
    [{ ...named, expect_mode: "steer" }, "if_answered", "not_allowed"],
    [{ ...named, expect_mode: "follow_up" }, "if_answered", "not_allowed"],
  ]) {
    const reply = await run.api("POST", `/runs/${run.id}/messages`, body);
    assert.deepEqual([reply.status, reply.body.error?.fields?.[0]?.field, reply.body.error?.fields?.[0]?.reason], [422, field, reason], JSON.stringify([body, reply.body]));
  }
  assert.deepEqual(await run.store.commands(run.id, 0), []);
  // While its question waits it is an ordinary answer, expect_mode answer or none.
  const reply = await passing(run.api, run.id, "eu", asked, { expect_mode: "answer" });
  assert.deepEqual([reply.status, reply.body.mode, reply.body.passed_on], [202, "answer", undefined]);
  // And once it is answered, expect_mode answer holds no late words back.
  const late = await passing(run.api, run.id, "us", asked, { expect_mode: "answer" }, { "Idempotency-Key": "late" });
  assert.deepEqual([late.status, late.body.passed_on, late.body.mode], [202, true, "follow_up"]);
  const without = await answer(run.api, run.id, "asia", asked);
  assert.deepEqual([without.status, without.body.error.details.reason], [412, "question_not_pending"]);
});

test("a run that waits on an approval takes no late words, which approve nothing", { timeout: 120_000 }, async (t) => {
  const faux = new URL("./fixtures/faux-question-choices.mjs", import.meta.url).pathname;
  const server = await serve(t, { faux, accounts: true, openSetup: true });
  const { api, store } = server;
  await store.settings.put("approvers", { approvers: true });
  assert.equal((await api("POST", "/agents", { definition: { id: "gated", name: "gated", instructions: "Answer.", tools: ["read"], tool_settings: { read: { permission: "ask" } } } })).status, 201);
  const runId = (await api("POST", "/agents/gated/runs", { input: { content: JSON.stringify(["read"]) } })).body.run_id;
  const waiting = await until(api, runId, (read) => read.pending?.kind === "approval", "asked for an approval");
  const refused = await passing(api, runId, "yes", waiting.pending.requested_at);
  assert.deepEqual([refused.status, refused.body.error.details.reason], [412, "question_not_pending"], JSON.stringify(refused.body));
  assert.deepEqual(await store.commands(runId, 0), []);
  assert.deepEqual((await api("GET", `/runs/${runId}`)).body.pending, waiting.pending);
});

test("a cap pause, a sign-in, a hand-over and a stopped turn each wait for a person, so none takes late words", async () => {
  const { momentOf } = await import("../dist/run-view.js");
  const facts = { paused: () => false, budgetWaiting: () => false, browserAsk: () => undefined };
  const start = { id: "1:1", kind: "user_message", text: "Start" };
  const run = { id: "r", agentId: "a", kind: "agentic", harness: "pi", submitted: 0, rows: [start], turns: { end: () => undefined, open: 0 }, meta: {} };
  assert.equal(momentOf(run, facts, true).waitsForPerson, undefined);
  for (const [name, view, state] of [
    ["cap", { ...run, pausedWords: "Raise the cap" }, { ...facts, budgetWaiting: () => true }],
    ["sign-in", run, { ...facts, browserAsk: () => ({}) }],
    ["hand-over", run, { ...facts, computerAsk: () => ({}) }],
    ["stopped", { ...run, turns: { end: () => ({ status: "interrupted" }), open: 0 } }, facts],
  ]) assert.equal(momentOf(view, state, true).waitsForPerson, true, name);
});

test("a cancelled run takes no late words and starts no turn; an archived or failed one refuses them as it does any message", { timeout: 120_000 }, async (t) => {
  const run = await unrun(t);
  const asked = await run.ask("Where?");
  assert.equal((await run.api("POST", `/runs/${run.id}/archive`, {})).status, 200);
  const archived = await passing(run.api, run.id, "eu", asked);
  assert.deepEqual([archived.status, archived.body.error.code, archived.body.error.details.reason], [409, "not_continuable", "archived"], JSON.stringify(archived.body));
  assert.equal((await run.api("POST", `/runs/${run.id}/unarchive`, {})).status, 200);
  assert.equal((await run.api("POST", `/runs/${run.id}/cancel`, {})).status, 202);
  const before = await run.store.commands(run.id, 0);
  const cancelled = await passing(run.api, run.id, "eu", asked, {}, { "Idempotency-Key": "after-cancel" });
  assert.deepEqual([cancelled.status, cancelled.body.error.code], [409, "not_continuable"], JSON.stringify(cancelled.body));
  assert.deepEqual(await run.store.commands(run.id, 0), before);
});

test("a completed run takes late words as its next turn; a person's stop is not undone by them", { timeout: 120_000 }, async (t) => {
  const server = await serve(t);
  const { api, store } = server;
  assert.equal((await api("POST", "/agents", { definition: { id: "asker", name: "asker", instructions: "Answer.", tools: ["ask_person"] } })).status, 201);
  const start = async () => (await api("POST", "/agents/asker/runs", { input: { content: "Pick a region." } })).body.run_id;
  const runId = await start();
  const asked = (await until(api, runId, (read) => read.pending?.kind === "question", "asked")).pending.asked_at;
  assert.equal((await answer(api, runId, "eu", asked)).status, 202);
  await until(api, runId, (read) => read.status === "completed", "completed");
  const late = await passing(api, runId, "us", asked, {}, { "Idempotency-Key": "after-the-end" });
  assert.deepEqual([late.status, late.body.passed_on, late.body.mode, late.body.status], [202, true, "follow_up", "queued"], JSON.stringify(late.body));
  await until(api, runId, (read) => read.status === "completed" && read.result?.final_answer?.includes("us"), "answered the late words");
  assert.deepEqual(await textsOf(store, runId), ["eu", `${LATE}\n\nus`]);
  const again = await passing(api, runId, "us", asked, {}, { "Idempotency-Key": "after-the-end" });
  assert.deepEqual([again.status, again.body], [202, late.body]);

  const other = await start();
  const second = (await until(api, other, (read) => read.pending?.kind === "question", "asked")).pending.asked_at;
  assert.equal((await api("POST", `/runs/${other}/stop`)).status, 200);
  await until(api, other, (read) => read.pending?.kind === "stopped", "stopped");
  const refused = await passing(api, other, "us", second);
  assert.deepEqual([refused.status, refused.body.error.details.reason], [412, "question_not_pending"], JSON.stringify(refused.body));
  assert.deepEqual((await store.commands(other, 0)).filter((command) => command.kind === "steer"), []);
});

test("late words written while the agent works never answer the question it asks next", { timeout: 120_000 }, async (t) => {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "agentrun-late-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const release = join(dir, "release");
  const server = await serve(t, { faux: fileURLToPath(new URL("./fixtures/faux-ask-after-hold.mjs", import.meta.url)) });
  const { api, store } = server;
  assert.equal((await api("POST", "/agents", { definition: { id: "asker", name: "asker", instructions: "Answer.", tools: ["ask_person"] } })).status, 201);
  const runId = (await api("POST", "/agents/asker/runs", { input: { content: "Choose." } })).body.run_id;
  const first = (await until(api, runId, (read) => read.pending?.kind === "question", "asked")).pending.asked_at;
  assert.equal((await answer(api, runId, `Ask again once ${release} exists.`, first)).status, 202);
  await until(api, runId, (read) => read.status === "working" && !read.pending, "worked on the answer");
  const late = await passing(api, runId, "us", first);
  assert.deepEqual([late.status, late.body.passed_on, late.body.mode], [202, true, "follow_up"], JSON.stringify(late.body));
  // Long enough for the runner to hand the words to the turn in flight.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  await writeFile(release, "");
  const read = await until(api, runId, (now) => now.pending?.kind === "question" && now.pending.asked_at !== first, "asked again");
  const second = read.pending.asked_at;
  // The new question stays the person's: the late words neither answer it nor wake the run to answer it.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const still = (await api("GET", `/runs/${runId}`)).body;
  assert.deepEqual([still.status, still.pending?.asked_at], ["input_required", second], JSON.stringify(still.pending));
  assert.equal((await answer(api, runId, "Because.", second)).status, 202);
  await until(api, runId, (now) => now.status === "completed", "completed");
  const said = (await api("GET", `/runs/${runId}/timeline`)).body.rows.filter((row) => row.kind === "user_message").map((row) => row.text);
  assert.equal(said.filter((text) => text.startsWith(LATE)).length, 1, JSON.stringify(said));
  assert.ok(said.indexOf("Because.") < said.indexOf(`${LATE}\n\nus`), JSON.stringify(said));
  assert.deepEqual((await store.commands(runId, 0)).filter((command) => command.kind === "steer" && command.takenAt === null), []);
});
