// The HTTP and save boundaries of corrections, learned workflow changes and reset.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { resetAtKey } from "../dist/learn/promote.js";
import { blobOid } from "../dist/learn/rows.js";
import { saveSignIn, signInsOverStore } from "../dist/sign-ins-store.js";
import { openStore } from "../dist/store/index.js";
import { LISTING_HELD } from "../dist/store/schema.js";
import { putLearning, savesOf } from "./learn-support.mjs";
import { answerFlow, call, cookieOf, serve, withEnv } from "./support.mjs";

const root = "/v2/agents/keeper/learning";
const corrections = root + "/corrections";
const readme = "workflows/answer/README.md";
const workflow = "workflows/answer/workflow.json";
const path = root + "/files/" + encodeURIComponent(readme);
const active = "---\nname: answer\ndescription: Answers a question as a number; use when asked for the answer\n---\n";
const pending = active.replace("\n---\n", "\nstatus: pending\n---\n");
const retired = pending.replace("status: pending", "status: retired\nretired_from: pending");
const tag = (text) => '"' + blobOid(text) + '"';
const stale = tag("older");
const secretReason = "it holds a value the host named as secret";

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00Z") });
  const seal = randomBytes(32);
  const password = randomUUID();
  const hostValue = "synthetic-host-value";
  const live = "ctx/fixture-live-pointer";
  const forgotten = "agentrun-fixture-forgotten";
  withEnv(t, { AGENTRUN_SEAL_KEY: seal.toString("base64"), LEARNING_TEST_SECRET: hostValue });
  const logs = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (chunk, ...args) => {
    logs.push(String(chunk));
    return write(chunk, ...args);
  });
  const refreshes = [];
  const { store, token, port } = await serve(t, {
    runner: false, accounts: true, openSetup: true, learning: "on", listerIdleMs: Infinity, log: (line) => logs.push(line),
    openStore: async (options) => {
      const opened = await openStore(options);
      const relist = opened.runs.relist;
      t.mock.method(opened.runs, "relist", (scope) => {
        if (scope.flags === LISTING_HELD && scope.agentId) refreshes.push(scope.agentId);
        return relist(scope);
      });
      // Let the reset pass its watermark without waiting for wall time.
      const put = opened.settings.put;
      t.mock.method(opened.settings, "put", async (name, value) => {
        const result = await put(name, value);
        if (name === resetAtKey("keeper")) t.mock.timers.tick(1);
        return result;
      });
      return opened;
    },
  });
  const privateValues = [hostValue, live, forgotten, password, token, seal.toString("base64")];
  const clean = (value) => {
    const raw = JSON.stringify(value);
    for (const word of privateValues) assert.ok(!raw.includes(word), "a private fixture value escaped");
  };
  t.after(() => clean(logs));
  const headers = { origin: "http://127.0.0.1:" + port, "content-type": "application/json", "x-request-id": "learning-writes" };
  const setup = await call(port, { method: "POST", path: "/v2/setup", headers, body: { password } });
  clean(setup);
  assert.equal(setup.status, 201);
  const owner = { cookie: cookieOf(setup) };
  const bearer = { authorization: "Bearer " + token };
  await store.agents.create({ id: "keeper", name: "Keeper" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: [], learning: true } });
  const saves = () => savesOf(store, "keeper");
  async function request(method, url, status, { match, body, auth = owner } = {}) {
    const before = status >= 400 ? await saves() : undefined;
    const reply = await call(port, { method, path: url, headers: { ...headers, ...auth, "if-match": match }, body });
    clean(reply);
    assert.equal(reply.status, status, reply.text);
    if (before) assert.ok(isDeepStrictEqual(await saves(), before), "no save on refusal");
    return reply;
  }
  async function pointers() {
    await saveSignIn(store, seal, { agentId: "keeper", provider: "kernel", pointer: forgotten });
    await signInsOverStore(store, seal, { remove: async () => {} }).forget("keeper", (await store.signIns.list("keeper"))[0].name);
    await saveSignIn(store, seal, { agentId: "keeper", provider: "browserbase", pointer: live });
  }
  const change = (action, match, status, auth) => request("POST", path + "/" + action, status, { body: {}, match, auth });
  return { store, request, saves, pointers, change, bearer, refreshes, hostValue, live, forgotten };
}

test("corrections require one raw tag and refuse current host and sign-in values", async (t) => {
  const { store, request, saves, pointers, hostValue, live, forgotten } = await fixture(t);
  const kept = "- Ask " + live + " or " + forgotten + " for " + hostValue + ".\n";
  await putLearning(store, "keeper", { "corrections.md": kept });
  await pointers();
  const get = () => request("GET", corrections, 200);
  const read = await get();
  const etag = tag(kept);
  assert.equal(read.headers.etag, etag);
  assert.equal(read.text, JSON.stringify({ text: "- Ask [redacted] or [redacted] for [redacted].\n", etag, cap_bytes: 8192 }));
  const text = "- Be concise.\n";
  const put = (match, status, value = text) => request("PUT", corrections, status, { body: { text: value }, match });
  await put(undefined, 428);
  await put("*", 428);
  await put(stale, 412);
  await put(etag + ", " + stale, 412);
  for (const word of [hostValue, live, forgotten]) {
    const reply = await put(etag, 422, "- Avoid " + word + ".\n");
    assert.equal(reply.text, JSON.stringify({ error: {
      code: "input_invalid", message: secretReason, retryable: false, request_id: "learning-writes",
      fields: [{ field: "text", reason: "secret_value", message: secretReason }],
    } }));
  }
  assert.equal((await get()).text, read.text);
  const saved = await put(etag, 200);
  assert.equal(saved.headers.etag, tag(text));
  assert.equal(saved.text, JSON.stringify({ text, etag: tag(text), cap_bytes: 8192 }));
  assert.equal((await get()).text, saved.text);
  await put(etag, 412);
  assert.equal((await saves()).length, 2);
});

test("workflow changes match any listed tag and refresh held listings only on success", async (t) => {
  const { store, change, saves, bearer, refreshes } = await fixture(t);
  await putLearning(store, "keeper", { [readme]: pending, [workflow]: JSON.stringify(answerFlow()) });
  const etag = tag(pending);
  await change("approve", etag, 401, {});
  await change("approve", etag, 403, bearer);
  await change("retire", undefined, 428);
  await change("retire", "*", 428);
  await change("retire", stale, 412);
  assert.deepEqual(refreshes, []);
  async function changed(action, match, expected) {
    const reply = await change(action, match, 200);
    assert.equal(reply.text, expected);
    assert.equal(reply.headers.etag, tag(expected));
    assert.equal(reply.headers["content-security-policy"], "sandbox");
    assert.equal(reply.headers["x-content-type-options"], "nosniff");
    assert.equal(reply.headers["cache-control"], "no-store");
  }
  await changed("retire", stale + ", " + etag, retired);
  await changed("retire", tag(retired), retired);
  assert.equal((await saves()).length, 2, "retiring again saves nothing");
  await change("restore", tag(retired), 403, bearer);
  await changed("restore", tag(retired), pending);
  await changed("approve", tag(pending), active);
  await change("approve", tag(active), 400);
  assert.deepEqual((await saves()).map((save) => save.by.person), ["approved", "restored", "retired", undefined]);
  assert.deepEqual(refreshes, Array(4).fill("keeper"));
});

test("retire cuts values added after a save and restore checks the draft again", async (t) => {
  const { store, pointers, change, hostValue, live, forgotten } = await fixture(t);
  const raw = active + "Use " + live + " or " + forgotten + " with " + hostValue + ".\n";
  await putLearning(store, "keeper", { [readme]: raw, [workflow]: JSON.stringify(answerFlow()) });
  await pointers();
  const reply = await change("retire", tag(raw), 200);
  assert.equal(reply.text, active.replace("\n---\n", "\nstatus: retired\nretired_from: active\n---\n") + "Use [redacted] or [redacted] with [redacted].\n");
  const refused = await change("restore", reply.headers.etag, 400);
  assert.equal(refused.text, JSON.stringify({ error: {
    code: "bad_request", message: "The workflow does not pass the checks: secret_value.", retryable: false, request_id: "learning-writes",
    problems: [{ rule: "secret_value", path: readme, detail: secretReason }],
  } }));
});

test("restore checks the current draft permissions even with the same README", async (t) => {
  const { store, change } = await fixture(t);
  const draft = { v: 2, name: "answer", schemas: { In: { type: "object", properties: { url: { type: "string" } }, required: ["url"] }, Page: { type: "object" } },
    input: { schemaId: "In" }, output: { schemaId: "Page", path: "page" },
    root: { node: "call", label: "fetch", via: "tool", tool: "web_fetch", args: { url: "{url}" }, out: "Page", as: "page", deadline_s: 30 } };
  await putLearning(store, "keeper", { [readme]: retired, [workflow]: JSON.stringify(draft) });
  const revise = (permission) => store.agents.addRevision({ agentId: "keeper", id: "rev-" + permission, kind: "agentic",
    body: { instructions: "Answer.", tools: ["web_fetch"], toolSettings: { web_fetch: { permission } }, learning: true } });
  await revise("allow");
  await change("restore", tag(retired), 200);
  await change("retire", tag(pending), 200);
  await revise("deny");
  const checked = await change("restore", tag(retired), 400);
  assert.match(checked.text, /web_fetch, which is set to deny for this agent/);
});

test("a busy reset leaves the run and saves alone, and a successful retry refreshes the list", async (t) => {
  const { store, request, saves, refreshes } = await fixture(t);
  await putLearning(store, "keeper", { [readme]: pending });
  const body = { input: { content: "Question" }, title: "Question", place: { mode: "runner" } };
  await store.runs.create({ id: "busy", agentId: "keeper", revisionId: "rev-1" }, { body });
  const busy = await request("DELETE", root, 409);
  assert.deepEqual([busy.json.error.code, busy.json.error.retryable, busy.json.error.details.runs, busy.json.error.retry_after_ms],
    ["learning_busy", true, ["busy"], 5000]);
  assert.equal((await store.runs.get("busy")).state, "queued");
  assert.deepEqual(await store.commands("busy", 0), []);
  assert.equal(await store.settings.get(resetAtKey("keeper")), undefined);
  assert.deepEqual(refreshes, []);
  await store.runs.update(await store.claim("busy", "worker", { leaseMs: 60_000 }), { state: "ended", costUsd: 0.12, metrics: { path: "agent" } });
  const usage = () => request("GET", "/v2/usage?from=2026-01-01&to=2026-01-02", 200);
  const before = await usage();
  assert.equal(before.json.total_usd, 0.12);
  for (let i = 1; i <= 2; i++) {
    const reply = await request("DELETE", root, 204);
    assert.equal(reply.text, "");
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["x-content-type-options"], "nosniff");
    assert.deepEqual(await saves(), []);
    assert.deepEqual(refreshes, Array(i).fill("keeper"));
    assert.equal((await usage()).text, before.text);
    assert.equal((await store.runs.get("busy")).costUsd, 0.12);
  }
});
