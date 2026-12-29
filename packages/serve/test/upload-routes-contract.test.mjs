// Exercise the upload routes over both stores, including what a download can see.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { clearArchilSettings, saveArchilSettings } from "../dist/archil-settings.js";
import { WorkspaceUploads } from "../dist/uploads-archil.js";
import { workspaceNow } from "../dist/workspace-scope.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { call, serve, withEnv } from "./support.mjs";

const stamp = "2026-07-01T12:00:00.000Z";
const expires = "2026-07-02T12:00:00.000Z";
const region = "aws-us-east-1";
const settings = { region, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
const sha = (text) => createHash("sha256").update(text).digest("hex");
const page = (files, next_cursor = null) => ({ files, next_cursor });
const refusal = (code, message) => ({ error: { code, message, retryable: false, request_id: "upload-contract" } });
const missing = (id) => refusal("not_found", `no file ${id}: GET /v2/files lists the files this server keeps`);
const unavailable = (id) => refusal("not_found", `no ready file ${id}: GET /v2/files/${id} says whether it is ready`);

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(stamp) });
  withEnv(t, { ARCHIL_API_KEY: "fake-test-key" }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const control = archilControlFetch({ region, strict: true });
  const disk = new FakeArchilDisk();
  const scoped = randomBytes(24).toString("hex");
  const operator = randomBytes(24).toString("hex");
  const server = await serve(t, {
    runner: false, apiOnly: true, uploadRetention: "off",
    tokens: [{ id: "v2", token: scoped }, { id: "ops", token: operator }], workspaceTokens: ["v2"],
    archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: ({ disk: id }) => Object.assign(disk, { id }) },
  });

  async function request(method, suffix, status, { workspace, key, body, type } = {}) {
    const reply = await call(server.port, { method, path: "/v2/files" + suffix, body, headers: {
      authorization: "Bearer " + (workspace ? scoped : operator), host: "127.0.0.1:7340", "x-request-id": "upload-contract",
      "agentrun-workspace": workspace, "idempotency-key": key, "content-type": type,
    } });
    assert.equal(reply.status, status, method + " " + suffix);
    return reply;
  }

  // The ID is minted by the store. Check the full envelope including its PUT path.
  function created(reply, fields) {
    const id = reply.json.file.file_id;
    assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    const file = { file_id: id, ...fields, created_at: stamp, expires_at: null };
    const upload = { method: "PUT", url: "/v2/files/" + id, expires_at: expires };
    assert.equal(reply.text, JSON.stringify({ file, upload }));
    return file;
  }

  async function put(path, workspace) {
    const reply = await request("POST", "?path=" + path, 201, { workspace, body: path, type: "text/plain" });
    return created(reply, { path, size_bytes: path.length, content_type: "text/plain", sha256: sha(path), status: "ready" });
  }

  async function check(method, suffix, status, expected, options) {
    const reply = await request(method, suffix, status, options);
    assert.equal(reply.text, typeof expected === "string" ? expected : JSON.stringify(expected));
    return reply.headers;
  }
  return { ...server, request, created, put, check };
}

test("a path selects one-call upload even for JSON, and replay and mismatch discard their incoming bytes", async (t) => {
  const { request, created, check, data } = await fixture(t);
  const options = { type: "application/json", key: "once", body: '{"n":1}' };
  const suffix = "?path=one.json";
  const first = await request("POST", suffix, 201, options);
  const file = created(first, { path: "one.json", size_bytes: 7, content_type: options.type, sha256: sha(options.body), status: "ready" });
  assert.equal(first.headers["idempotent-replayed"], undefined);
  const replay = await check("POST", suffix, 201, first.text, options);
  assert.equal(replay["idempotent-replayed"], "true");
  await check("POST", suffix, 409, refusal("idempotency_mismatch", "this Idempotency-Key was used with another body"), { ...options, body: '{"n":2}' });
  await check("GET", "", 200, page([file]));
  assert.deepEqual(await readdir(join(data, "files")), [file.file_id]);
});

test("a reservation becomes readable on PUT, then DELETE removes the record and bytes", async (t) => {
  const { request, created, check } = await fixture(t);
  const options = { body: { path: "two.txt", size_bytes: 3 }, type: "application/json", key: "reserve" };
  const first = await request("POST", "", 201, options);
  const pending = created(first, { ...options.body, content_type: "text/plain; charset=utf-8", sha256: null, status: "pending" });
  const path = "/" + pending.file_id;
  const content = path + "/content";
  await check("GET", path, 200, pending);
  await check("GET", content, 404, unavailable(pending.file_id));
  const ready = { ...pending, sha256: sha("abc"), status: "ready" };
  await check("PUT", path, 200, ready, { body: "abc" });
  await check("GET", path, 200, ready);
  const replay = await check("POST", "", 201, first.text, options);
  assert.equal(replay["idempotent-replayed"], "true");
  for (const method of ["GET", "HEAD"]) {
    const headers = await check(method, content, 200, method === "GET" ? "abc" : "");
    assert.equal(headers["content-length"], "3");
    assert.equal(headers["content-type"], "application/octet-stream");
    assert.equal(headers["cache-control"], "no-store");
    assert.equal(headers["x-content-type-options"], "nosniff");
  }
  assert.equal((await check("DELETE", path, 204, ""))["cache-control"], "no-store");
  await check("GET", path, 404, missing(pending.file_id));
  await check("DELETE", path, 404, missing(pending.file_id));
  await check("GET", content, 404, unavailable(pending.file_id));
});

test("limit wins over a bad cursor and a scoped offset counts only visible files", async (t) => {
  const { put, check } = await fixture(t);
  const mine = { workspace: "org:mine" };
  const older = await put("older.txt", mine.workspace);
  const newer = await put("newer.txt", mine.workspace);
  const hidden = await put("hidden.txt", "org:other");
  await check("GET", "?limit=0&cursor=bad", 400, refusal("bad_request", "limit is an integer from 1 to 100"), mine);
  await check("GET", "?limit=1", 200, page([newer], "MQ"), mine);
  await check("GET", "?limit=1&cursor=MQ", 200, page([older]), mine);
  await check("GET", "?limit=1", 200, page([hidden], "MQ"));
  await check("GET", "?limit=1&cursor=MQ", 200, page([newer], "Mg"));
  await check("GET", "/" + hidden.file_id, 404, missing(hidden.file_id), mine);
  await check("GET", "/" + hidden.file_id + "/content", 404, unavailable(hidden.file_id), mine);
  await check("DELETE", "/" + hidden.file_id, 404, missing(hidden.file_id), mine);
  await check("GET", "/" + hidden.file_id + "/content", 200, hidden.path, { workspace: "org:other" });
});

test("a second list during an index pass starts no second pass", async (t) => {
  const { check, put, store } = await fixture(t);
  const mine = { workspace: "org:mine" };
  const local = await put("local.txt", mine.workspace);
  await saveArchilSettings(store, settings);
  const remote = await put("remote.txt", mine.workspace);
  await put("other.txt", "org:other");

  // Hold the pass before its first listing so both requests use the fallback.
  const release = Promise.withResolvers();
  const scopes = [];
  const index = WorkspaceUploads.prototype.index;
  const passes = t.mock.method(WorkspaceUploads.prototype, "index", async function () {
    scopes.push(workspaceNow());
    await release.promise;
    return index.call(this);
  });
  const lookup = t.mock.method(WorkspaceUploads.prototype, "idsIn");
  try {
    await check("GET", "", 200, page([remote]), mine);
    assert.equal(passes.mock.callCount(), 1);
    assert.deepEqual(scopes, [undefined]);
    assert.equal(lookup.mock.callCount(), 2);
    await check("GET", "", 200, page([remote]), mine);
    assert.equal(passes.mock.callCount(), 1);
    assert.equal(lookup.mock.callCount(), 3);
  } finally {
    release.resolve();
    await Promise.all(passes.mock.calls.map(({ result }) => result));
  }
  await check("GET", "", 200, page([remote]), mine);
  assert.equal(passes.mock.callCount(), 1);
  await check("GET", "/" + remote.file_id + "/content", 200, remote.path, mine);
  await clearArchilSettings(store);
  await check("GET", "", 200, page([local]), mine);
});
