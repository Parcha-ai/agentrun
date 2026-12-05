// A ready upload's bytes (file-content.ts, GET /v2/files/{file_id}/content): read with a server token alone, in the
// request's workspace as GET /v2/files/{file_id} reads the file, streamed and never past its size_bytes. A key made in
// the console or a server token sent for a person (AgentRun-Caller) is 403 there, no credential 401; a pending file,
// another workspace's and an unknown id are one 404. Mode 1 (uploads.ts) and Mode 2 (uploads-archil.ts) stream the same
// bytes.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { call, cookieOf, scratch, serve, withEnv } from "./support.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const { servedApiOnly, servedScoped } = await import("../dist/api-only.js");
const { ROUTES } = await import("../dist/server.js");
const { CONTENT_PIECE, Uploads } = await import("../dist/uploads.js");
const { WorkspaceUploads } = await import("../dist/uploads-archil.js");
const { archilWorkspace } = await import("../dist/workspace/index.js");

const SCOPED = randomBytes(24).toString("hex");
const OPERATOR = randomBytes(24).toString("hex");
const W1 = "org:acme.one_1";
const W2 = "org:other-2";

/** One request: its status, headers and body bytes. `workspace` the header (none when undefined), `token` the bearer
 *  (none when null). */
async function read(server, method, path, { workspace, token = SCOPED, headers = {}, body } = {}) {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...(workspace === undefined ? {} : { "agentrun-workspace": workspace }), ...headers },
    ...(body === undefined ? {} : { body }),
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json;
  try {
    json = JSON.parse(bytes.toString("utf8"));
  } catch {}
  return { status: res.status, headers: res.headers, bytes, json };
}

/** `bytes` sent in one call at `path` in `workspace` (the operator's, unscoped, when undefined): the ready File. */
async function sent(server, workspace, path, bytes) {
  const answer = await read(server, "POST", `/v2/files?path=${encodeURIComponent(path)}`, { workspace, token: workspace === undefined ? OPERATOR : SCOPED, headers: { "content-type": "application/octet-stream" }, body: bytes });
  assert.equal(answer.status, 201, answer.bytes.toString("utf8"));
  return answer.json.file;
}

/** An API-only server, no runner, with a workspace token (`v2`) and the operator's (`ops`). */
async function scopedServer(t) {
  const root = join(await scratch(t), "templates");
  mkdirSync(root, { recursive: true });
  return serve(t, { templates: root, runner: false, apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"] });
}

test("a server token reads a ready upload's bytes byte for byte in its own workspace; another workspace's, a pending one and an unknown id are the same 404", { timeout: 120_000 }, async (t) => {
  const server = await scopedServer(t);
  const bytes = randomBytes(300_000);
  const file = await sent(server, W1, "docs/steps.md", bytes);
  const path = `/v2/files/${file.file_id}/content`;

  const own = await read(server, "GET", path, { workspace: W1 });
  assert.equal(own.status, 200, own.bytes.toString("utf8"));
  assert.deepEqual(own.bytes, bytes, "the bytes as sent");
  assert.equal(own.headers.get("content-length"), String(bytes.length));
  assert.equal(own.headers.get("content-type"), "application/octet-stream");
  assert.equal(own.headers.get("agentrun-workspace"), W1, "named in the workspace, as every scoped answer is");
  const head = await read(server, "HEAD", path, { workspace: W1 });
  assert.deepEqual([head.status, head.headers.get("content-length"), head.bytes.length], [200, String(bytes.length), 0]);
  // The operator's token, unscoped, reads every workspace's file, as GET /v2/files/{file_id} does: a run's dispatch start.
  assert.deepEqual((await read(server, "GET", path, { token: OPERATOR })).bytes, bytes);

  const reserved = await read(server, "POST", "/v2/files", { workspace: W1, headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "later.md", size_bytes: 5 }) });
  assert.equal(reserved.status, 201);
  const missing = `${file.file_id.slice(0, -6)}ffffff`;
  for (const [what, id, workspace] of [["another workspace's", file.file_id, W2], ["a pending one", reserved.json.file.file_id, W1], ["an unknown id", missing, W1], ["no id", "not-an-id", W1]]) {
    const answer = await read(server, "GET", `/v2/files/${id}/content`, { workspace });
    assert.deepEqual([answer.status, answer.json?.error?.code], [404, "not_found"], `${what}: ${answer.bytes.toString("utf8")}`);
    assert.equal(answer.headers.get("content-type"), "application/json", `${what}: no byte of the file`);
  }
  // Another method is no operation of the address: the API-only gate's unknown path.
  assert.equal((await read(server, "PUT", path, { workspace: W1, body: "x" })).status, 404);

  const caps = await read(server, "GET", "/v2/capabilities", { token: OPERATOR });
  assert.equal(caps.json.features.files.content, true);
});

test("a key made in the console and the owner's session are 403 there: a server token alone reads the bytes; no credential, or one this server does not take, is 401", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { accounts: true, openSetup: true, runner: false });
  const origin = `http://127.0.0.1:${server.port}`;
  const set = await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: "not-a-secret" } });
  assert.equal(set.status, 201, set.text);
  const cookie = cookieOf(set);
  const made = await call(server.port, { method: "POST", path: "/v2/settings/api-keys", headers: { cookie, origin, "content-type": "application/json" }, body: { name: "app" } });
  assert.equal(made.status, 201, made.text);
  const bytes = Buffer.from("Follow the steps in the attached file exactly.\n");
  const upload = await fetch(`${server.url}/v2/files?path=steps.md`, { method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/octet-stream" }, body: bytes });
  assert.equal(upload.status, 201);
  const path = `/v2/files/${(await upload.json()).file.file_id}/content`;

  for (const [what, options] of [["a key made in the console", { token: made.json.api_key }], ["the owner's session", { token: null, headers: { cookie } }]]) {
    const answer = await read(server, "GET", path, options);
    assert.deepEqual([answer.status, answer.json?.error?.code], [403, "forbidden"], `${what}: ${answer.bytes.toString("utf8")}`);
  }
  assert.equal((await read(server, "GET", path.replace(/\/content$/, ""), { token: made.json.api_key })).status, 200, "the key reads the file's record");
  for (const [what, options] of [["no credential", { token: null }], ["a token this server does not take", { token: "not-a-token-of-this-server-at-all-000000" }]]) {
    const answer = await read(server, "GET", path, options);
    assert.deepEqual([answer.status, answer.json?.error?.code], [401, "unauthenticated"], `${what}: ${answer.bytes.toString("utf8")}`);
  }
  const token = await read(server, "GET", path, { token: server.token });
  assert.deepEqual([token.status, token.bytes], [200, bytes]);
});

test("a server token sent for a person (AgentRun-Caller) is 403 there, in a workspace and out of one: the host's token alone, naming nobody, reads the bytes", { timeout: 120_000 }, async (t) => {
  const server = await scopedServer(t);
  const bytes = randomBytes(4_096);
  const file = await sent(server, W1, "docs/brief.md", bytes);
  const path = `/v2/files/${file.file_id}/content`;
  const person = { "agentrun-caller": "person-42" };

  for (const [what, options] of [["the operator's token, unscoped", { token: OPERATOR }], ["a workspace token in its workspace", { workspace: W1 }]]) {
    for (const method of ["GET", "HEAD"]) {
      const forPerson = await read(server, method, path, { ...options, headers: person });
      assert.equal(forPerson.status, 403, `${what}, ${method} for a person: ${forPerson.json ? JSON.stringify(forPerson.json) : `${forPerson.bytes.length} bytes`}`);
      if (method === "GET") assert.equal(forPerson.json?.error?.code, "forbidden", what);
      assert.notDeepEqual(forPerson.bytes, bytes, `${what}: no byte of the file`);
    }
    const host = await read(server, "GET", path, options);
    assert.deepEqual([host.status, host.bytes], [200, bytes], `${what}, naming nobody`);
  }
});

test("the API-only gates serve a GET of the address, in a workspace and out of one, and no other method", () => {
  for (const method of ["GET", "HEAD"]) {
    assert.equal(servedApiOnly(ROUTES, method, "/v2/files/f1/content"), true, method);
    assert.equal(servedScoped(ROUTES, method, "/v2/files/f1/content"), "served", method);
  }
  for (const method of ["PUT", "POST", "DELETE"]) assert.equal(servedApiOnly(ROUTES, method, "/v2/files/f1/content"), false, method);
  assert.equal(servedApiOnly(ROUTES, "GET", "/v2/files/f1/content/more"), false);
});

/** Each store's read of a ready file, past one piece, and of one whose kept bytes run past its size_bytes. */
for (const [mode, storeOf] of [
  ["Mode 1", async (t) => {
    const root = await scratch(t);
    const uploads = new Uploads(root);
    return { uploads, extend: (file, more) => appendFile(join(root, file.file_id, "bytes"), more) };
  }],
  ["Mode 2", async () => {
    const disk = new FakeArchilDisk();
    const uploads = new WorkspaceUploads(archilWorkspace(disk, "files"));
    return { uploads, extend: async (file, more) => disk.files.set(`files/${file.file_id}/bytes`, Buffer.concat([Buffer.from(disk.files.get(`files/${file.file_id}/bytes`)), more])) };
  }],
]) {
  test(`${mode}: a file's content is its bytes across pieces, never past its size_bytes; an empty file's is none, and one whose bytes are gone is null`, { timeout: 60_000 }, async (t) => {
    const { uploads, extend } = await storeOf(t);
    const send = async (path, bytes) => (await (await uploads.take(new URLSearchParams({ path }), "application/octet-stream", [bytes])).commit()).file;
    const collect = async (stream) => {
      const parts = [];
      for await (const part of stream) parts.push(Buffer.from(part));
      return Buffer.concat(parts);
    };
    const bytes = randomBytes(CONTENT_PIECE * 2 + 1234);
    const file = await send("big.bin", bytes);
    assert.deepEqual(await collect(await uploads.content(file)), bytes);
    await extend(file, Buffer.from("appended after it was ready"));
    assert.deepEqual(await collect(await uploads.content(file)), bytes, "its size_bytes bounds the read");
    const empty = await send("empty.txt", Buffer.alloc(0));
    assert.equal((await collect(await uploads.content(empty))).length, 0);
    await uploads.remove(file.file_id);
    assert.equal(await uploads.content(file), null);
  });
}
