// The command rows stay in the store, with no runner to consume them. A question and a tool call
// are journal entries, so their answer can race another HTTP write without racing a model.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { format } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { ApiError } from "../dist/errors.js";
import { startServe } from "../dist/index.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { openStore } from "../dist/store/index.js";
import { openRunLaunch, sealRunLaunch, unsealColumn } from "../dist/store/seal.js";
import { answerFlow, call, clientOwnerSession, FAUX, scratch, serve, serverLog, withEnv } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";

const held = "not-a-secret-fixture-previous";
const given = "not-a-secret-fixture-incoming";
const now = Date.UTC(2026, 6, 1);
const asked = new Date(now + 2000).toISOString();
const refusal = (code, message, extra) =>
  JSON.stringify({ error: { code, message, retryable: false, request_id: "commands", ...extra } });
const messages = "/runs/sample/messages";
const approval = "/runs/sample/approvals/c%31";

async function fixture(t, options = {}) {
  const key = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: key.toString("base64") });
  const hidden = [held, given, key.toString("base64")];
  const clean = (value) => {
    const text = JSON.stringify(value);
    assert.ok(!hidden.some((secret) => text.includes(secret)), "private fixture value in the clear");
  };
  const log = serverLog(t);
  const lines = [];
  const errors = t.mock.method(ApiError.prototype, "body");
  const warning = (error) => lines.push(error.message);
  process.on("warning", warning);
  t.mock.method(console, "warn", (...args) => lines.push(format(...args)));
  t.after(() => {
    process.off("warning", warning);
    clean([log.text(), lines, errors.mock.calls.map((c) => c.this.message)]);
  });
  let db;
  const server = await serve(t, {
    runner: false, accounts: true, openSetup: true, ...options,
    log: (line) => lines.push(line),
    openStore: async (opts) => (db = await openStore(opts)),
  });
  const owner = await clientOwnerSession(server);
  hidden.push(server.token, owner.cookie);
  const token = { authorization: "Bearer " + server.token };
  const { store } = server;
  async function seed({ workflow = false, sealed } = {}) {
    await store.agents.create({ id: "unit", name: "Unit" }, {
      id: "rev-unit", kind: workflow ? "workflow" : "agentic", body: workflow ? { workflow: answerFlow() } : { instructions: "Answer." },
    });
    await store.runs.create(
      { id: "sample", agentId: "unit", revisionId: "rev-unit" },
      { body: { title: "Hi", place: { mode: "runner" }, max_cost_usd: 0.5, input: { message: "Hello." } }, ...(sealed ? { sealed } : {}) },
    );
  }

  async function post(path, body, headers = token) {
    const reply = await call(server.port, {
      method: "POST", path: "/v2" + path, body,
      headers: { "x-request-id": "commands", "content-type": "application/json", ...headers },
    });
    clean([reply.headers, reply.text]);
    assert.equal(reply.headers["x-request-id"], "commands");
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["x-content-type-options"], "nosniff");
    return reply;
  }

  async function rows() {
    const commands = await store.commands("sample", 0);
    clean(commands);
    return commands.map(({ kind, body }) => ({ kind, body }));
  }
  return { server, key, db, store, rows, seed, post, owner, token };
}

function sent(reply, message_id, mode = "steer", replayed = false) {
  assert.equal(reply.status, 202, reply.text);
  assert.equal(reply.headers["idempotent-replayed"], replayed ? "true" : undefined);
  assert.equal(reply.text, JSON.stringify({
    run_id: "sample", message_id, mode, status: mode === "answer" ? "working" : "queued", state: "working", poll_after_ms: 1000,
  }));
}

test("message replay skips the workspace and seal reads and keeps the first command", async (t) => {
  const { seed, store, rows, db, post, key, token } = await fixture(t);
  await seed();
  await store.mcp.put({ name: "unit", url: "https://example.invalid/mcp", auth: "per_run", tools: [], sealed: null });
  const workspace = t.mock.method(db.runs, "workspace");
  const headers = { ...token, "idempotency-key": "once" };
  const body = { content: "Use " + given, said: "Keep " + given, expect_mode: "steer" };
  const passed = { "x-fixture": given };
  const first = await post(messages, { ...body, mcp_auth: { unit: { headers: passed } } }, headers);
  assert.equal(first.status, 202, first.text);
  const id = first.json.message_id;
  assert.ok(id);
  sent(first, id);
  const commands = [{ kind: "steer", body: { text: "Use [redacted]", message_id: id, said: "Keep [redacted]", reopens: false } }];
  assert.deepEqual(await rows(), commands);
  const launch = await store.runs.launch("sample");
  const bytes = unsealColumn(key, { table: "run_launch", row: "sample", column: "sealed" }, launch.sealed);
  const expected = { mcp: { unit: { headers: passed, origin: "https://example.invalid" } } };
  assert.ok(bytes.equals(Buffer.from(JSON.stringify(expected))), "sealed fields and order");
  assert.equal(openRunLaunch(key, "different", launch.sealed), undefined);
  assert.ok(workspace.mock.callCount() > 0);
  workspace.mock.resetCalls();

  // A replacement that would fail validation for new work cannot invalidate the kept answer.
  const retry = await post(messages, { ...body, model_key: 7 }, headers);
  sent(retry, id, "steer", true);
  assert.equal(retry.text, first.text);
  assert.equal(workspace.mock.callCount(), 0);
  assert.deepEqual((await store.runs.launch("sample")).sealed, launch.sealed);
  assert.deepEqual(await rows(), commands);
  assert.equal((await post(messages, { ...body, model_key: 7 })).status, 422);
  assert.deepEqual(await rows(), commands);
});

test("message shape wins over key resolution without fencing the steer", async (t) => {
  const { seed, db, token, post, rows } = await fixture(t);
  await seed();
  const headers = { ...token, "idempotency-key": "resolve" };
  const body = { content: "Stay", expect_mode: "steer" };
  const fence = t.mock.method(db, "fenceMessage");
  const lookup = t.mock.method(db, "mutationReceipt");
  for (const [invalid, field] of [
    [{ extra: true, content: "" }, "extra"],
    [{ content: "", said: 1 }, "content"],
    [{ said: 1, learn: 1 }, "said"],
    [{ learn: 1, question_asked_at: 1 }, "learn"],
    [{ question_asked_at: 1, expect_mode: "unknown" }, "question_asked_at"],
    [{ expect_mode: "unknown" }, "expect_mode"],
  ]) {
    const reply = await post(messages, { ...body, ...invalid, resolve_only: true }, headers);
    assert.equal(reply.status, 422, reply.text);
    assert.equal(reply.json.error.fields[0].field, field);
  }
  assert.equal(fence.mock.callCount(), 0);
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(await rows(), []);
  const first = await post(messages, body, headers);
  sent(first, first.json.message_id);
});

test("a keyed steer stores its pre-write 202 and replays it after the run ends", async (t) => {
  const { seed, db, store, token, post, rows } = await fixture(t);
  await seed();
  const headers = { ...token, "idempotency-key": "snapshot" };
  const body = { content: "Keep going", expect_mode: "steer" };
  const lookup = t.mock.method(db, "mutationReceipt");
  const write = db.command.bind(db);
  // Finish after the command commits, before the sender regains control.
  t.mock.method(db, "command", async (...args) => {
    const result = await write(...args);
    const claim = await store.claim("sample", "runner", { leaseMs: 60_000 });
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done", costUsd: 0, endedAt: Date.now() });
    await store.release(claim);
    return result;
  });
  const first = await post(messages, body, headers);
  const id = first.json.message_id;
  sent(first, id);
  const receipt = await store.mutationReceipt(lookup.mock.calls[0].arguments[0]);
  assert.ok(receipt?.commandId);
  assert.equal(receipt.answer.status, first.status);
  assert.equal(JSON.stringify(receipt.answer.body), first.text);
  for (const retry of [body, { ...body, resolve_only: true }]) {
    const replay = await post(messages, retry, headers);
    sent(replay, id, "steer", true);
    assert.equal(replay.text, first.text);
  }
  assert.equal((await rows()).length, 1);
  const follow = await post(messages, { content: "One more", expect_mode: "follow_up" });
  sent(follow, follow.json.message_id, "follow_up");
});

test("the steer receipt lifetime reads the API-only profile at request time", async (t) => {
  // Keep the original options object so the profile can change after construction.
  let db;
  const options = {
    data: await scratch(t), port: 0, faux: FAUX, apiOnly: false,
    openStore: async (opts) => (db = await openStore(opts)),
  };
  const server = await startServe(options);
  t.after(() => server.close());
  await db.agents.create({ id: "unit", name: "Unit" }, {
    id: "rev-unit", kind: "agentic", body: { instructions: "Answer." },
  });
  await db.runs.create({ id: "sample", agentId: "unit", revisionId: "rev-unit" },
    { body: { title: "Hi", place: { mode: "runner" }, input: { message: "Hello." } } });
  const lookup = t.mock.method(db, "mutationReceipt");
  for (const days of [7, 1]) {
    options.apiOnly = days === 7;
    const reply = await call(server.port, {
      method: "POST", path: "/v2" + messages, body: { content: "Go", expect_mode: "steer" },
      headers: { authorization: "Bearer " + server.token, "content-type": "application/json", "idempotency-key": "days-" + days },
    });
    sent(reply, reply.json.message_id);
    assert.equal(lookup.mock.calls.at(-1).arguments[0].lifetimeMs, days * 86_400_000);
  }
});

test("a workflow refuses a message before parsing its body", async (t) => {
  const { seed, rows, post } = await fixture(t);
  await seed({ workflow: true });
  const answer = await post(messages, []);
  assert.equal(answer.status, 501);
  assert.equal(answer.text, refusal("unsupported_here", "A workflow run takes no messages here: its workflow runs to its end, or a cancel ends it.", {
    capability: "messages.steer_workflow_runs",
  }));
  assert.deepEqual(await rows(), []);
});

test("message length counts said in code points and content in code units", async (t) => {
  const { seed, rows, post } = await fixture(t);
  await seed();
  const said = "🍋".repeat(4000);
  const content = "🍋".repeat(10_000);
  for (const [body, field, reason] of [
    [{ content: content + "a" }, "content", "too_long"],
    [{ content: "ok", said: said + "a" }, "said", "too_long"],
    [{ content: "ok", said: "text", learn: false }, "learn", "not_allowed"],
    [{ content: "ok", question_asked_at: 1, expect_mode: "other" }, "question_asked_at", "wrong_type"],
  ]) {
    const reply = await post(messages, body);
    assert.equal(reply.status, 422);
    assert.deepEqual(reply.json.error.fields.map((f) => [f.field, f.reason]), [[field, reason]]);
  }
  assert.deepEqual(await rows(), []);
  const kept = await post(messages, { content, said });
  sent(kept, kept.json.message_id);
  const privateTurn = await post(messages, { content: "wait", learn: false });
  sent(privateTurn, privateTurn.json.message_id);
  assert.deepEqual(await rows(), [
    { kind: "steer", body: { text: content, message_id: kept.json.message_id, said } },
    { kind: "steer", body: { text: "wait", message_id: privateTurn.json.message_id, learn: false } },
  ]);
});

test("message mode takes precedence over a stale question and writes nothing", async (t) => {
  const { seed, rows, post } = await fixture(t);
  await seed();
  const mismatch = await post(messages, { content: "yes", question_asked_at: asked, expect_mode: "answer" });
  assert.equal(mismatch.status, 412);
  assert.equal(mismatch.text, refusal("precondition_failed", "Not sent: the run would take this message as a steer now. Read the run again.", {
    details: { reason: "mode_not_expected", mode: "steer" },
  }));
  assert.deepEqual(await rows(), []);
});

async function park(store, question) {
  const claim = await store.claim("sample", "runner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const tool = question ? "ask_person" : "example";
  const args = question ? { question: "Which region?" } : { label: "one" };
  const entries = [
    { kind: "pi.user", model: [{ role: "user", content: "Hello.", timestamp: now }] },
    { kind: "pi.assistant", model: [{
      role: "assistant", stopReason: "tool_use", timestamp: now + 1000, usage: { cost: { total: 0 } },
      content: [{ type: "toolCall", id: "c1", name: tool, arguments: args }],
    }] },
    question
      ? { kind: "pi.tool-result", model: [{ role: "tool", toolCallId: "c1", content: [{ type: "text", text: "ok" }], timestamp: now + 2000 }] }
      : { kind: "agentrun.ask", data: { callId: "c1", tool, args, requestedAt: asked, destructive: true } },
  ];
  const writes = [{ type: "conversation", value: { id: 1 } }];
  for (const entry of entries) writes.push({ type: "entry", value: { ...entry, id: await journal.mintId(), conversationId: 1 } });
  const seq = await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  await store.release(claim);
  // No runner advances the journal before the answer records its next commit.
  return Number(seq) + 1;
}

test("a held answer makes a second answer stale inside its write turn", { timeout: 30_000 }, async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const seen = [];
  const { store, seed, db, rows, post } = await fixture(t, {
    beforeSubmit: async (id, text) => {
      seen.push([id, text]);
      entered.resolve();
      await release.promise;
    },
  });
  await seed();
  const journalAt = await park(store, true);
  const first = post(messages, { content: "east", question_asked_at: asked });
  let second;
  try {
    // The second request reaches the workspace lookup only after it has read the waiting run.
    await Promise.race([entered.promise, first.then((r) => assert.fail(r.text))]);
    const lookedUp = Promise.withResolvers();
    const workspace = db.runs.workspace.bind(db.runs);
    t.mock.method(db.runs, "workspace", (...args) => {
      lookedUp.resolve();
      return workspace(...args);
    });
    second = post(messages, { content: "west", question_asked_at: asked });
    await Promise.race([lookedUp.promise, second.then((r) => assert.fail(r.text))]);
    assert.deepEqual(await rows(), []);
  } finally {
    release.resolve();
  }
  const [winner, late] = await Promise.all([first, second]);
  sent(winner, winner.json.message_id, "answer");
  assert.equal(late.status, 412, late.text);
  assert.equal(late.text, refusal("precondition_failed", "Not sent: the run waits on no question now (answered meanwhile, or it went on). Read the run again.", {
    details: { reason: "question_not_pending", question_asked_at: null },
  }));
  assert.deepEqual(seen, [["sample", "east"]]);
  assert.deepEqual(await rows(), [{ kind: "steer", body: { text: "east", message_id: winner.json.message_id, reopens: false, journal_at: journalAt } }]);
});

test("a firing needs the host and replays its own message id", async (t) => {
  const hook = await hookServer(t);
  const { server, seed, rows, post, token } = await fixture(t, { launchHook: { url: hook.url, secret: mintSecret() } });
  await seed();
  const created = await server.api("POST", "/triggers", {
    name: "pings", source: { kind: "webhook" },
    target: { kind: "message_run", run_id: "sample", input: { content: "Ping." } },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body.error));
  const id = created.body.id;
  const fired = await server.api("POST", "/triggers/" + id + "/fire", undefined, { "idempotency-key": "one" });
  assert.equal(fired.status, 202);
  assert.equal(hook.got.length, 1);
  const key = fired.body.key;
  const body = { content: "Ping.", trigger_firing: { trigger_id: id, firing_id: key } };
  const denied = await post(messages, body, { ...token, "agentrun-caller": "reader" });
  const words = "trigger_firing is taken only from the launch hook's host: a request a server token (AGENTRUN_TOKENS) opened, naming no person (no AgentRun-Caller). A key made in the console, a console or owner session, or a server token sent for a person can't deliver a trigger's message.";
  assert.equal(denied.status, 403);
  assert.equal(denied.text, refusal("forbidden", words, { fields: [{ field: "trigger_firing", reason: "forbidden", message: words }] }));
  assert.equal((await post(messages, body, { ...token, "idempotency-key": "second" })).status, 422);
  const extra = await post(messages, { ...body, said: "words", learn: false });
  assert.deepEqual(extra.json.error.fields.map((f) => f.field), ["said", "learn"]);
  assert.deepEqual(await rows(), []);
  sent(await post(messages, body), key);
  sent(await post(messages, body), key, "steer", true);
  const [only] = await rows();
  assert.equal((await rows()).length, 1);
  assert.equal(only.body.origin.trigger_id, id);
  assert.equal(only.body.message_id, key);
});

test("approval requires confirmation, cuts the trimmed note and keeps the first decision", async (t) => {
  const { store, key, seed, rows, post, owner } = await fixture(t);
  await seed({ sealed: sealRunLaunch(key, "sample", { keys: { FIXTURE_KEY: held } }) });
  await park(store, false);
  const malformed = await post(approval, { extra: 1, decision: "other", note: 7, confirm_destructive: false }, owner);
  assert.equal(malformed.status, 422);
  assert.deepEqual(malformed.json.error.fields.map((f) => f.field), ["extra", "confirm_destructive", "decision", "note"]);
  const first = await post(approval, { decision: "allow" }, owner);
  const message = "The tool call c1 is one its MCP server marks destructive. To allow it, confirm a second time and send the allow again with confirm_destructive: true.";
  assert.equal(first.status, 422);
  assert.equal(first.text, refusal("input_invalid", message, { fields: [{ field: "confirm_destructive", reason: "missing", message, example: true }] }));
  assert.deepEqual(await rows(), []);
  for (const note of ["  omit " + held + "  ", "changed"]) {
    const ok = await post(approval, { decision: "allow", note, confirm_destructive: true }, owner);
    assert.equal(ok.status, 204, ok.text);
    assert.equal(ok.text, "");
  }
  const opposite = await post(approval, { decision: "deny" }, owner);
  assert.equal(opposite.status, 409);
  assert.equal(opposite.text, refusal("not_continuable", "The tool call c1 was already answered: allow.", {
    details: { reason: "already_answered", decision: "allow" },
  }));
  const commands = await rows();
  assert.equal(commands.length, 1);
  assert.equal(commands[0].kind, "approve");
  assert.deepEqual([commands[0].body.approval, commands[0].body.note], ["c1", "omit [redacted]"]);
});

test("approval with a withheld note is refused before writing, blank notes still work", async (t) => {
  const { store, seed, rows, post, owner } = await fixture(t);
  await seed({ sealed: new Uint8Array(64).fill(9) });
  await park(store, false);
  const refused = await post(approval, { decision: "deny", note: "Wait." }, owner);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error.details.reason, "withheld");
  assert.deepEqual(await rows(), []);
  const accepted = await post(approval, { decision: "deny", note: "   " }, owner);
  assert.equal(accepted.status, 204);
  const commands = await rows();
  assert.equal(commands.length, 1);
  assert.equal(commands[0].kind, "deny");
  assert.equal(Object.hasOwn(commands[0].body, "note"), false);
});

test("a keyed answer replays its receipt after the question closes and a different answer cannot reuse it", async (t) => {
  const { store, seed, post, token, rows } = await fixture(t);
  await seed();
  const journalAt = await park(store, true);
  const headers = { ...token, "idempotency-key": "answer-a" };
  const body = { content: "east", question_asked_at: asked, expect_mode: "answer" };
  const first = await post(messages, body, headers);
  sent(first, first.json.message_id, "answer");
  for (const retry of [body, { ...body, resolve_only: true }]) {
    const reply = await post(messages, retry, headers);
    sent(reply, first.json.message_id, "answer", true);
    assert.deepEqual(reply.json, first.json);
  }
  const other = await post(messages, { ...body, content: "west" }, headers);
  assert.equal(other.json.error.code, "idempotency_mismatch");
  assert.deepEqual(await rows(), [{ kind: "steer", body: { text: "east", message_id: first.json.message_id, reopens: false, journal_at: journalAt } }]);
});

for (const race of ["answer", "cancel", "fence"]) {
  test(`a competing ${race} after the question read prevents a stale answer from committing`, async (t) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { store, seed, post, token, rows } = await fixture(t, {
      beforeSubmit: async () => { entered.resolve(); await release.promise; },
    });
    await seed();
    await park(store, true);
    const headers = { ...token, "idempotency-key": "answer-a" };
    const body = { content: "late", question_asked_at: asked, expect_mode: "answer" };
    const pending = post(messages, body, headers);
    try {
      await Promise.race([entered.promise, pending.then((r) => assert.fail(r.text))]);
      if (race === "fence") {
        assert.equal((await post(messages, { ...body, resolve_only: true }, headers)).status, 412);
      } else {
        // A separate writer shares the store but never enters this server's process-local queue.
        await store.command("sample", race === "answer" ? { kind: "steer", body: { text: "winner" } } : { kind: "cancel" });
      }
    } finally {
      release.resolve();
    }
    assert.equal((await pending).status, 412);
    assert.equal((await rows()).length, race === "fence" ? 0 : 1);
  });
}

test("a replacement server resolves the original answer without a process-local replay file", async (t) => {
  const { server, store, seed, post, token } = await fixture(t);
  await seed();
  await park(store, true);
  const body = { content: "east", question_asked_at: asked, expect_mode: "answer" };
  const key = { "idempotency-key": "restart-answer" };
  const first = await post(messages, body, { ...token, ...key });
  sent(first, first.json.message_id, "answer");
  await server.stop();
  const next = await serve(t, { data: server.data, runner: false, accounts: true, openSetup: true });
  const recovered = await next.api("POST", messages, { ...body, resolve_only: true }, key);
  assert.equal(recovered.status, 202, JSON.stringify(recovered.body));
  assert.equal(recovered.headers.get("idempotent-replayed"), "true");
  assert.deepEqual(recovered.body, first.json);
  assert.equal((await next.store.commands("sample", 0)).length, 1);
});

test("an answer without expect_mode waits until no earlier runner can reopen the run", async (t) => {
  const { server, store, seed, post, token, rows } = await fixture(t);
  await seed();
  await park(store, true);
  const headers = { ...token, "idempotency-key": "answer-floor" };
  const body = { content: "east", question_asked_at: asked };
  await store.runners.put({ runner: "old", incarnation: "first", refused: null, slots: 1, version: "0.1.0-beta.569" });
  const blocked = await post(messages, body, headers);
  assert.equal(blocked.status, 503);
  assert.match(blocked.json.error.message, /expect_mode/);
  assert.deepEqual(await rows(), []);
  await store.runners.remove("old", "first");
  // A different incarnation under the server's own runner name is still a
  // separate process, even when its version matches the source checkout.
  const name = server.beside.runner;
  await store.runners.put({ runner: name, incarnation: "replacement", refused: null, slots: 1, version: "0.1.0-beta.83" });
  assert.equal((await post(messages, body, headers)).status, 503);
  assert.deepEqual(await rows(), []);
  await store.runners.remove(name, "replacement");
  const accepted = await post(messages, body, headers);
  sent(accepted, accepted.json.message_id, "answer");
  assert.equal((await rows())[0].body.reopens, false);
});

/** What a message with no expect_mode can be sent as, the run made `ready` for each. */
const unnamed = [
  { sentAs: "steer", ready: async () => {}, said: { status: "queued", state: "working" }, kind: "steer" },
  { sentAs: "answer", ready: (store) => park(store, true), kind: "steer" },
  { sentAs: "answer", ready: (store) => park(store, false), kind: "deny", of: "a tool call's approval" },
  {
    sentAs: "follow_up", kind: "steer", said: { status: "queued", state: "working" },
    ready: async (store) => {
      const claim = await store.claim("sample", "runner", { leaseMs: 60_000 });
      await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done", costUsd: 0, endedAt: Date.now() });
      await store.release(claim);
    },
  },
];

for (const { sentAs, ready, said, kind, of = "" } of unnamed) {
  test(`a keyed message with no expect_mode, sent as ${sentAs}${of && ` to ${of}`}, is written once when its answer was lost`, async (t) => {
    const { server, store, seed, rows } = await fixture(t);
    await seed();
    await ready(store);
    const body = { content: "Use the east region." };
    const key = { "idempotency-key": "plain" };
    const send = (api, input = body) => api("POST", messages, input, key);
    const first = await send(server.api);
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const written = await rows();
    assert.deepEqual(written.map((row) => row.kind), [kind]);
    await server.stop();
    // What a server that went down between the message's command and its kept answer leaves: the command alone.
    await rm(join(server.data, ".idempotency.json"));
    const next = await serve(t, { data: server.data, runner: false, accounts: true, openSetup: true });
    const again = await send(next.api);
    assert.equal(again.status, 202, JSON.stringify(again.body));
    assert.equal(again.headers.get("idempotent-replayed"), "true");
    assert.deepEqual([again.body.mode, again.body.message_id], [sentAs, written[0].body.message_id]);
    assert.equal(again.body.message_id, first.body.message_id);
    if (said) assert.deepEqual({ status: again.body.status, state: again.body.state }, said);
    assert.equal((await send(next.api, { content: "Use the west region." })).body.error?.code, "idempotency_mismatch");
    assert.equal((await next.store.commands("sample", 0)).length, 1);
  });
}
