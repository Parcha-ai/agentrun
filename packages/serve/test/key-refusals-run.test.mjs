// A saved model key that its provider accepts at the save's check (a list of models, which costs nothing) and then refuses
// on a run's request (its account out of credit, or the key revoked since) reads so on GET /v2/settings/tool-keys:
// `run_refusal`, the provider's words as the run's harness was sent them (the key cut), its status, when, and the run.
// Heard by a pi run's and a workflow model node's proxy, in the runner's process or in a run's own; the key's next
// request the provider takes clears it, a key saved again hides one heard before, and a run still on the key it replaced
// never marks the new one, nor replaces the new one's refusal with its own. No network: Anthropic's Messages API on
// loopback.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { KEY_REFUSALS_KEY, keyRefusalsOf } from "../dist/key-refusals.js";
import { PROVIDER_KEYS } from "../dist/model.js";
import { agent, answered, answerFlow, flowAgent, follow, serve, withEnv } from "./support.mjs";

const MODEL_ENV = [
  ...new Set([...Object.values(PROVIDER_KEYS).flat(), "AGENT_MODEL_API_KEY", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_GATEWAY_IDS", "AGENT_MODEL_PRICE", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "AGENTRUN_SEAL_KEY"]),
];
const CREDIT = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";

/** Anthropic on loopback: its key check (GET /v1/models) always 200; a message answers as `mode.now` says: `credit` (the
 *  400 Anthropic gives an organization out of credit), `revoked` (a 401 that echoes the key back), `bare` (a 401 with
 *  no body), `echo` (a 401 whose words echo `mode.echo`, another secret the server keeps, after `mode.pad`, split by a blank after `mode.split` characters), `held` (the credit 400 once `mode.held.released` settles, each key it was sent kept in `mode.held.sent`,
 *  `mode.held.arrived` called as each comes), or `ok` (a text). */
async function anthropic(t) {
  const mode = { now: "ok" };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://stand-in");
      const json = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.method === "GET" && url.pathname === "/v1/models") return json(200, { data: [{ type: "model", id: "claude-sonnet-5-5", display_name: "Claude", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: null, last_id: null });
      if (req.method !== "POST" || url.pathname !== "/v1/messages") return json(404, { type: "error", error: { type: "not_found_error", message: "no such route" } });
      const credit = () => json(400, { type: "error", error: { type: "invalid_request_error", message: CREDIT }, request_id: "req_stand_in" });
      if (mode.now === "held") {
        mode.held.sent.push(req.headers["x-api-key"]);
        mode.held.arrived();
        return void mode.held.released.then(credit);
      }
      if (mode.now === "credit") return credit();
      if (mode.now === "revoked") return json(401, { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${req.headers["x-api-key"]}` } });
      if (mode.now === "echo") return json(401, { type: "error", error: { type: "authentication_error", message: `invalid x-api-key; this organization also uses ${mode.pad ?? ""}${mode.split ? `${mode.echo.slice(0, mode.split)} ${mode.echo.slice(mode.split)}` : mode.echo}` } });
      if (mode.now === "bare") { res.writeHead(401); return void res.end(); }
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch {}
      const message = { id: "msg_stand_in", type: "message", role: "assistant", model: body.model ?? "claude", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } };
      if (!body.stream) return json(200, { ...message, content: [{ type: "text", text: "Answered." }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 5 } });
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "message_start", message },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Answered." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, mode };
}

/** A run of agent `id` with `input`, followed to its end; its id and last status. */
async function ran(api, id, input) {
  const started = await api("POST", `/agents/${id}/runs`, { input });
  assert.ok(started.status === 201 || started.status === 202, `the run starts: ${started.status} ${JSON.stringify(started.body)}`);
  const { last } = await follow(api, started.body.run_id, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 60_000 });
  return { runId: started.body.run_id, status: last.status };
}

/** The Anthropic key's row of GET /settings/tool-keys, read until `done` holds of it (the runner keeps a refusal as the
 *  run's request ends, beside its answer, so the row can come a moment after the run's end). */
async function anthropicRow(api, done = () => true) {
  let row;
  for (let i = 0; i < 100; i++) {
    row = (await api("GET", "/settings/tool-keys")).body.keys.find((key) => key.id === "anthropic");
    if (done(row)) return row;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return row;
}

/** The runner's kept refusal of the Anthropic key, as its store row holds it (its key version with it), read until `done`
 *  holds of it. */
async function keptRefusal(store, done) {
  let kept;
  for (let i = 0; i < 100; i++) {
    kept = keyRefusalsOf(await store.settings.get(KEY_REFUSALS_KEY)).get("anthropic");
    if (done(kept)) return kept;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return kept;
}

/** A server on Anthropic's stand-in with no model key where it starts, a key saved in Settings, and a pi agent and a
 *  workflow agent on it. */
async function onSavedKey(t, options = {}) {
  const standIn = await anthropic(t);
  withEnv(t, { ANTHROPIC_BASE_URL: standIn.url }, MODEL_ENV);
  const server = await serve(t, { faux: undefined, harnesses: false, ...options });
  const key = `not-a-secret-refused-${process.pid}-${Date.now()}`;
  await answered(server.api("PUT", "/settings/tool-keys/anthropic", { values: { ANTHROPIC_API_KEY: key } }), 204);
  await answered(server.api("POST", "/agents", agent("on-key")), 201);
  return { ...server, standIn, key };
}

test("a saved key its check accepted and a run's request then finds out of credit reads so in Settings, with the run and the provider's words; the key's next request taken clears it, a revoked key echoed back is told with the key cut, and a 401 with no body is told by its status", { timeout: 180_000 }, async (t) => {
  const { api, standIn, key } = await onSavedKey(t);
  const saved = await anthropicRow(api);
  assert.equal(saved.check?.state, "accepted", "the save's check (a list of models) accepts the key");
  assert.equal(saved.run_refusal, null, "no run has heard anything of it yet");
  // Each tool key's row carries the field too, always null: only a model key's runs hear their provider.
  assert.ok((await api("GET", "/settings/tool-keys")).body.keys.filter((row) => row.kind === "tool").every((row) => row.run_refusal === null));

  standIn.mode.now = "credit";
  const drained = await ran(api, "on-key", { content: "Report." });
  assert.equal(drained.status, "failed");
  const refusal = (await anthropicRow(api, (row) => row.run_refusal !== null)).run_refusal;
  assert.deepEqual({ ...refusal, at: typeof refusal?.at }, { kind: "no_credit", status: 400, words: CREDIT, at: "string", run_id: drained.runId });
  assert.equal((await anthropicRow(api)).check?.state, "accepted", "the save's check still says what it said: run_refusal is beside it");

  standIn.mode.now = "ok";
  const topped = await ran(api, "on-key", { content: "Report again." });
  assert.equal(topped.status, "completed");
  assert.equal((await anthropicRow(api, (row) => row.run_refusal === null)).run_refusal, null, "the key's next request taken clears it");

  standIn.mode.now = "revoked";
  const revoked = await ran(api, "on-key", { content: "Report once more." });
  assert.equal(revoked.status, "failed");
  const told = (await anthropicRow(api, (row) => row.run_refusal !== null)).run_refusal;
  assert.equal(told.kind, "refused");
  assert.equal(told.status, 401);
  assert.equal(told.run_id, revoked.runId);
  assert.ok(told.words.startsWith("invalid x-api-key ") && !told.words.includes(key), `the provider's words, the key cut: ${told.words}`);

  // A 401 that says nothing (no body) is a refusal of the key all the same: its status says so, its words are empty.
  standIn.mode.now = "bare";
  const bare = await ran(api, "on-key", { content: "Report a last time." });
  assert.equal(bare.status, "failed");
  const wordless = (await anthropicRow(api, (row) => row.run_refusal?.run_id === bare.runId)).run_refusal;
  assert.deepEqual({ ...wordless, at: typeof wordless?.at }, { kind: "refused", status: 401, words: "", at: "string", run_id: bare.runId });

  // A key saved again: a refusal heard before it was of the key it replaced.
  await answered(api("PUT", "/settings/tool-keys/anthropic", { values: { ANTHROPIC_API_KEY: `${key}-new` } }), 204);
  assert.equal((await anthropicRow(api)).run_refusal, null);
});

test("a workflow's model node on the saved key, and a pi run in a run's own process (told to its runner across the run's channel), each have their provider's refusal read in Settings", { timeout: 180_000 }, async (t) => {
  await t.test("a workflow's model node", async (t) => {
    const { api, standIn } = await onSavedKey(t);
    await answered(api("POST", "/agents", flowAgent("flow-on-key", answerFlow())), 201);
    standIn.mode.now = "credit";
    const flow = await ran(api, "flow-on-key", { question: "What is six times seven?" });
    assert.notEqual(flow.status, "completed");
    const refusal = (await anthropicRow(api, (row) => row.run_refusal?.run_id === flow.runId)).run_refusal;
    assert.deepEqual([refusal?.kind, refusal?.status, refusal?.run_id], ["no_credit", 400, flow.runId], JSON.stringify(refusal));
  });
  await t.test("a pi run in its own process", async (t) => {
    const { api, standIn } = await onSavedKey(t, { childRuns: {} });
    standIn.mode.now = "credit";
    const drained = await ran(api, "on-key", { content: "Report." });
    assert.equal(drained.status, "failed");
    const refusal = (await anthropicRow(api, (row) => row.run_refusal !== null)).run_refusal;
    assert.deepEqual([refusal?.kind, refusal?.status, refusal?.words, refusal?.run_id], ["no_credit", 400, CREDIT, drained.runId], JSON.stringify(refusal));
  });
});

test("a provider's refusal that echoes another secret the server keeps reads in Settings with that secret cut, from a workflow's model node and from a pi run in a run's own process", { timeout: 180_000 }, async (t) => {
  // A secret the server keeps sealed that is neither the route's key nor a header the proxy adds: the runner's redactor
  // holds it, so the words kept for Settings carry it no more than a run's journal would.
  const other = `not-a-secret-openai-${process.pid}-${Date.now()}`;
  const echoing = async (t, options, pad, split) => {
    const server = await onSavedKey(t, options);
    server.standIn.mode.pad = pad;
    server.standIn.mode.split = split;
    // OpenAI's key is saved unchecked (key-check.ts NOT_CHECKED), so the save reaches no network.
    await answered(server.api("PUT", "/settings/tool-keys/openai", { values: { OPENAI_API_KEY: other } }), 204);
    server.standIn.mode.now = "echo";
    server.standIn.mode.echo = other;
    return server;
  };
  const cut = (refusal) => {
    assert.deepEqual([refusal?.kind, refusal?.status], ["refused", 401], JSON.stringify(refusal));
    assert.ok(refusal.words.startsWith("invalid x-api-key; this organization also uses "), `the provider's words are kept: ${refusal.words}`);
    // No part of it either: its first characters are already one no other secret shares.
    assert.ok(!refusal.words.includes(other.slice(0, 16)), `the other secret is cut: ${refusal.words}`);
  };
  await t.test("a workflow's model node", async (t) => {
    const { api } = await echoing(t);
    await answered(api("POST", "/agents", flowAgent("flow-on-key", answerFlow())), 201);
    const flow = await ran(api, "flow-on-key", { question: "What is six times seven?" });
    assert.notEqual(flow.status, "completed");
    cut((await anthropicRow(api, (row) => row.run_refusal?.run_id === flow.runId)).run_refusal);
  });
  await t.test("a pi run in its own process", async (t) => {
    const { api } = await echoing(t, { childRuns: {} });
    const refused = await ran(api, "on-key", { content: "Report." });
    assert.equal(refused.status, "failed");
    cut((await anthropicRow(api, (row) => row.run_refusal?.run_id === refused.runId)).run_refusal);
  });
  // The words are kept to 300 characters. A secret that crosses the 300th is cut whole, never kept in part: a run's
  // process cuts its words to 300 before its runner, which holds the secret, sees them.
  const across = "and also ".repeat(25); // the secret then starts at character 273
  // Split by a blank, which the redactor still reads as the secret, the limit falls in its second part.
  for (const [name, options, split] of [["a workflow's model node", undefined], ["a pi run in its own process", { childRuns: {} }], ["a pi run in its own process", { childRuns: {} }, 20]]) {
    await t.test(`${name}, the secret crossing the 300th character${split ? ", split by a blank" : ""}`, async (t) => {
      const { api } = await echoing(t, options, across, split);
      if (!options) await answered(api("POST", "/agents", flowAgent("flow-on-key", answerFlow())), 201);
      const refused = options ? await ran(api, "on-key", { content: "Report." }) : await ran(api, "flow-on-key", { question: "What is six times seven?" });
      assert.notEqual(refused.status, "completed");
      cut((await anthropicRow(api, (row) => row.run_refusal?.run_id === refused.runId)).run_refusal);
    });
  }
});

test("a run claimed before its key was saved again keeps sending the key it opened: its refusal is of that key and never shows on the new one, and a run claimed after the save is shown", { timeout: 180_000 }, async (t) => {
  const { api, store, standIn, key } = await onSavedKey(t);
  let arrived;
  const came = new Promise((resolve) => (arrived = resolve));
  let release;
  const released = new Promise((resolve) => (release = resolve));
  Object.assign(standIn.mode, { now: "held", held: { arrived, released, sent: [] } });
  const started = await api("POST", "/agents/on-key/runs", { input: { content: "Report." } });
  assert.ok(started.status === 201 || started.status === 202, `the run starts: ${started.status} ${JSON.stringify(started.body)}`);
  await came;
  // Saved again while the run's request is with its provider.
  await answered(api("PUT", "/settings/tool-keys/anthropic", { values: { ANTHROPIC_API_KEY: `${key}-new` } }), 204);
  release();
  const { last } = await follow(api, started.body.run_id, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 60_000 });
  assert.equal(last.status, "failed");
  assert.ok(standIn.mode.held.sent.length > 0 && standIn.mode.held.sent.every((sent) => sent === key), "the run sent the key its claim opened, and only it");
  const kept = await keptRefusal(store, (refusal) => refusal?.run_id === started.body.run_id);
  assert.equal(kept?.run_id, started.body.run_id, "its runner kept the refusal");
  assert.match(kept.key_version, /^saved:\d+$/);
  const row = await anthropicRow(api);
  assert.equal(row.run_refusal, null, "of the key it replaced: Settings shows none on the key in use");
  assert.equal(Object.hasOwn(row, "key_version"), false);

  standIn.mode.now = "credit";
  const after = await ran(api, "on-key", { content: "Report again." });
  assert.equal(after.status, "failed");
  const shown = (await anthropicRow(api, (one) => one.run_refusal?.run_id === after.runId)).run_refusal;
  assert.deepEqual(Object.keys(shown).sort(), ["at", "kind", "run_id", "status", "words"], "the version is the runner's, never the API's");
  assert.deepEqual([shown.kind, shown.run_id], ["no_credit", after.runId], "a run claimed after the save is of the key in use");
});

test("a run still on a key saved again since, refused after a run on the new key was, leaves the new key's refusal in Settings", { timeout: 180_000 }, async (t) => {
  const { api, standIn, key } = await onSavedKey(t);
  let arrived;
  const came = new Promise((resolve) => (arrived = resolve));
  let release;
  const released = new Promise((resolve) => (release = resolve));
  Object.assign(standIn.mode, { now: "held", held: { arrived, released, sent: [] } });
  const old = await api("POST", "/agents/on-key/runs", { input: { content: "Report." } });
  assert.ok(old.status === 201 || old.status === 202, `the run starts: ${old.status} ${JSON.stringify(old.body)}`);
  await came;
  // Saved again while the old run's request is with its provider; then a run on the new key is refused for credit.
  await answered(api("PUT", "/settings/tool-keys/anthropic", { values: { ANTHROPIC_API_KEY: `${key}-new` } }), 204);
  standIn.mode.now = "credit";
  const fresh = await ran(api, "on-key", { content: "Report again." });
  assert.equal(fresh.status, "failed");
  assert.equal((await anthropicRow(api, (row) => row.run_refusal?.run_id === fresh.runId)).run_refusal?.run_id, fresh.runId, "the new key's refusal is shown");
  // Then the old run's request is refused, on the key its claim opened.
  release();
  const { last } = await follow(api, old.body.run_id, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 60_000 });
  assert.equal(last.status, "failed");
  assert.ok(standIn.mode.held.sent.length > 0 && standIn.mode.held.sent.every((sent) => sent === key), "the old run sent the key its claim opened, and only it");
  // Its runner keeps a refusal as the request ends, a moment after the run's end at most: the new key's stays throughout.
  for (let i = 0; i < 20; i++) {
    assert.equal((await anthropicRow(api)).run_refusal?.run_id, fresh.runId, "the old key's refusal never takes the new key's place");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});
