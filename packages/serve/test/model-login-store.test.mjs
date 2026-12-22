// One sealed model login per connection, at its reserved place on the workspace's disk (model-login-store.ts):
// PUT, GET and DELETE /v2/workspace/disk/model-logins/{connection_id}. The server's own token, sent for no person, alone;
// kept byte for byte, whole or not at all, at most 64 KiB; and no file route of the disk reaches it by any spelling.
// Over the fake control plane and fake disks; nothing leaves this process.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { test } from "node:test";
import { saveArchilSettings } from "../dist/archil-settings.js";
import { deskWriter } from "../dist/workspace/desk-write.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { mcpClient } from "./computers-held-fixture.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { call, cookieOf, serve, withEnv } from "./support.mjs";

const KEY = "fake-archil-account-key-0009";
const SCOPED = randomBytes(24).toString("hex");
const MAX = 64 * 1024;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const at = (id) => `/v2/workspace/disk/model-logins/${encodeURIComponent(id)}`;
const FILES = "/v2/workspace/disk/files";

/** A server in disk mode. `raw` sends a request whose path is put on the wire as it is given: fetch would fold its dots. */
async function setup(t, options = {}) {
  withEnv(t, { ARCHIL_API_KEY: KEY }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_ARCHIL_PLACEMENT"]);
  const control = archilControlFetch({ region: "aws-us-east-1", strict: true });
  const disks = new Map();
  const makeDisk = (given) => {
    if (!disks.has(given.disk)) disks.set(given.disk, Object.assign(new FakeArchilDisk(), { id: given.disk }));
    return disks.get(given.disk);
  };
  const server = await serve(t, { runner: false, archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk }, ...options });
  if (options.archil !== false) await saveArchilSettings(server.store, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  const port = Number(new URL(server.url).port);
  const raw = (method, path, { body, headers = {}, token = options.apiOnly ? SCOPED : server.token } = {}) => new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/octet-stream", "content-length": String(body.length) }), ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const bytes = Buffer.concat(chunks);
        let json;
        try { json = JSON.parse(bytes.toString("utf8")); } catch { json = undefined; }
        resolve({ status: res.statusCode, headers: res.headers, bytes, json, text: bytes.toString("latin1") });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
  /** A workspace's disk made: the fake behind it. */
  const diskFor = async (headers = {}) => {
    const made = await raw("POST", "/v2/workspace/disk", { headers });
    assert.equal(made.status, 200, made.text);
    return disks.get(made.json.workspace_disk.disk_id);
  };
  return { ...server, raw, disks, diskFor };
}

const reserved = (disk) => [...disk.files.keys()].filter((key) => key.startsWith("."));

test("a sealed login is written, read back byte for byte with its version, replaced whole, and deleted once or twice", { timeout: 120_000 }, async (t) => {
  const { raw, diskFor } = await setup(t);
  const id = "conn:Team_1.a-b";
  for (const method of ["GET", "PUT", "DELETE"]) {
    const none = await raw(method, at(id), method === "PUT" ? { body: Buffer.from("x") } : {});
    assert.deepEqual([none.status, none.json.error.code, none.json.error.details.reason], [404, "not_found", "no_workspace_disk"], method);
  }
  const disk = await diskFor();
  const absent = await raw("GET", at(id));
  assert.deepEqual([absent.status, absent.json.error.code, absent.json.error.details.reason], [404, "not_found", "no_model_login"]);

  const first = randomBytes(700); // not text: kept as bytes, never read as UTF-8 or JSON
  const wrote = await raw("PUT", at(id), { body: first });
  assert.equal(wrote.status, 200, wrote.text);
  assert.deepEqual(wrote.json, { connection_id: id, version: sha(first), size_bytes: 700 });
  assert.equal(wrote.headers.etag, `"${sha(first)}"`);
  const read = await raw("GET", at(id));
  assert.deepEqual([read.status, read.headers["content-type"], read.headers.etag, read.headers["cache-control"], read.headers["x-content-type-options"]], [200, "application/octet-stream", `"${sha(first)}"`, "no-store", "nosniff"]);
  assert.ok(read.bytes.equals(first), "the bytes as they were sent");

  // A body that says it is JSON is still the object, byte for byte.
  const json = Buffer.from('{"content":"sealed"}');
  assert.equal((await raw("PUT", at(id), { body: json, headers: { "content-type": "application/json" } })).status, 200);
  assert.ok((await raw("GET", at(id))).bytes.equals(json));
  assert.equal(reserved(disk).length, 1, "one object per connection, replaced in place");

  const gone = await raw("DELETE", at(id));
  assert.deepEqual([gone.status, gone.bytes.length], [204, 0]);
  assert.deepEqual(reserved(disk), [], "nothing left on the disk");
  assert.equal((await raw("DELETE", at(id))).status, 204, "again");
  assert.equal((await raw("GET", at(id))).status, 404);
});

test("ids that a folder could take for one name, or for a way out of it, are each their own object", { timeout: 120_000 }, async (t) => {
  const { raw, diskFor } = await setup(t);
  const disk = await diskFor();
  const before = new Set(disk.files.keys());
  const ids = ["conn", "CONN", "conn.", ".conn", "...", "a:b", "-", "x".repeat(128)];
  for (const id of ids) assert.equal((await raw("PUT", at(id), { body: Buffer.from(`sealed ${id}`) })).status, 200, id);
  for (const id of ids) assert.equal((await raw("GET", at(id))).bytes.toString(), `sealed ${id}`, id);
  assert.equal(new Set(reserved(disk).map((key) => key.toLowerCase())).size, ids.length, "no two share a name on a disk that folds case");
  assert.ok(reserved(disk).every((key) => /^\.model-logins\/[0-9a-f]{64}$/.test(key)), reserved(disk).join(" "));
  const kept = new Set(disk.files.keys());
  for (const id of ["x".repeat(129), "has space", "a/b", "../desk/AGENTS.md", "a\\b", "a\0b", "é", "a%2fb"]) {
    for (const method of ["PUT", "GET", "DELETE"]) {
      const answer = await raw(method, at(id), method === "PUT" ? { body: Buffer.from("x") } : {});
      assert.deepEqual([answer.status, answer.json.error.code], [400, "bad_request"], `${method} ${id}`);
    }
  }
  assert.equal((await raw("GET", "/v2/workspace/disk/model-logins/%zz")).status, 400);
  assert.deepEqual(new Set(disk.files.keys()), kept, "a refused id writes and removes nothing");
  assert.ok([...before].every((key) => kept.has(key)));
});

test("an object is 1 byte to 64 KiB: a larger or empty one is refused and the one there is kept", { timeout: 120_000 }, async (t) => {
  const { raw, diskFor } = await setup(t);
  await diskFor();
  const caps = (await raw("GET", "/v2/capabilities")).json;
  assert.equal(caps.limits.sealed_model_login_max_bytes, MAX);
  const full = randomBytes(MAX);
  assert.equal((await raw("PUT", at("c"), { body: full })).status, 200);
  const over = await raw("PUT", at("c"), { body: Buffer.alloc(MAX + 1, 1) });
  assert.deepEqual([over.status, over.json.error.code, over.json.error.details], [413, "payload_too_large", { limit: "sealed_model_login_max_bytes" }]);
  const empty = await raw("PUT", at("c"), { body: Buffer.alloc(0) });
  assert.deepEqual([empty.status, empty.json.error.code], [400, "bad_request"]);
  assert.ok((await raw("GET", at("c"))).bytes.equals(full));
});

test("a write is whole or not at all, and If-Match keeps one that read an older version from landing", { timeout: 120_000 }, async (t) => {
  const { raw, diskFor } = await setup(t);
  const disk = await diskFor();
  const [one, two, three] = ["one", "two", "three"].map((text) => Buffer.from(`sealed ${text}`));
  const tag = (bytes) => ({ "if-match": `"${sha(bytes)}"` });
  const early = await raw("PUT", at("c"), { body: one, headers: tag(one) });
  assert.deepEqual([early.status, early.json.error.code, early.json.error.details], [412, "precondition_failed", { reason: "version_mismatch", version: null }], "nothing there matches no version");
  assert.equal((await raw("PUT", at("c"), { body: one, headers: { "if-match": "*" } })).status, 412);
  assert.equal((await raw("PUT", at("c"), { body: one })).status, 200);

  // Held at the disk, a write is not seen by a reader: the old object, never part of the new one.
  let release;
  disk.hold = new Promise((resolve) => (release = resolve));
  const writing = raw("PUT", at("c"), { body: two, headers: tag(one) });
  const second = raw("PUT", at("c"), { body: three, headers: tag(one) });
  while (!disk.calls.some((call) => call.op === "putObject" && call.size === two.length)) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok((await raw("GET", at("c"))).bytes.equals(one));
  disk.hold = undefined;
  release();
  const answers = [await writing, await second];
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 412], "of two writes over one version, one lands");
  const now = answers[0].status === 200 ? two : three;
  assert.ok((await raw("GET", at("c"))).bytes.equals(now));
  assert.deepEqual(answers.find((answer) => answer.status === 412).json.error.details, { reason: "version_mismatch", version: sha(now) });

  const stale = await raw("DELETE", at("c"), { headers: tag(one) });
  assert.deepEqual([stale.status, stale.json.error.details.version], [412, sha(now)]);
  for (const weak of [`W/"${sha(now)}"`, sha(now), '""', ""]) assert.equal((await raw("DELETE", at("c"), { headers: { "if-match": weak } })).status, 412, `If-Match ${JSON.stringify(weak)} names no version: refused, never taken as none`);
  assert.equal((await raw("DELETE", at("c"), { headers: { "if-match": `"${"0".repeat(64)}", "${sha(now)}"` } })).status, 204);
  assert.equal((await raw("DELETE", at("c"), { headers: tag(now) })).status, 204, "already gone is gone");
});

test("only the server's own token, sent for no person, reaches a sealed login: a person's key, a page's session, a run's or a runner's credential are refused before anything is read", { timeout: 120_000 }, async (t) => {
  const { raw, port, diskFor, dial } = await setup(t, { accounts: true, openSetup: true });
  const disk = await diskFor();
  const sealed = Buffer.from("sealed login");
  assert.equal((await raw("PUT", at("c"), { body: sealed })).status, 200);
  // The owner's signed-in page, and a key it makes for another person's program.
  const origin = `http://127.0.0.1:${port}`;
  const set = await call(port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: `owner-${randomBytes(12).toString("hex")}` } });
  assert.equal(set.status, 201, set.text);
  const session = { cookie: cookieOf(set), origin };
  const made = await call(port, { method: "POST", path: "/v2/settings/api-keys", headers: { ...session, "content-type": "application/json" }, body: { name: "member" } });
  assert.equal(made.status, 201, made.text);
  const member = made.json.api_key;
  assert.match(member, /^ar_key_/);
  assert.equal((await raw("GET", "/v2/workspace/disk", { token: member })).status, 200, "the key opens the API");
  assert.equal((await raw("GET", "/v2/workspace/disk", { token: null, headers: session })).status, 200, "and so does the page");
  // What a run's own machine holds: the token its create minted, which opens its socket and its daemon's build alone.
  const machine = await dial.tokens.mint("computer-00000000000a", { kind: "linux", os: "linux", arch: "amd64", expiresAt: new Date(Date.now() + 60_000) });
  const calls = disk.calls.length;
  const callers = [
    ["a key made in the console", { token: member }, 403],
    ["the server's token for a person", { headers: { "agentrun-caller": "person-1" } }, 403],
    ["no credential", { token: null }, 401],
    ["the owner's signed-in page", { token: null, headers: { ...session, "content-type": "application/json" } }, 403],
    ["a run's machine", { token: machine }, 401],
    ["a source connector's", { token: `ar_connector_${randomBytes(24).toString("hex")}` }, 401],
  ];
  for (const [who, sent, status] of callers) for (const method of ["GET", "PUT", "DELETE"]) for (const id of ["c", "never", "has space"]) {
    const answer = await raw(method, at(id), { ...sent, ...(method === "PUT" ? { body: Buffer.from("theirs") } : {}) });
    assert.equal(answer.status, status, `${who}: ${method} ${id}: ${answer.text}`);
    if (status === 403) assert.deepEqual([answer.json.error.code, answer.json.error.details], ["forbidden", { reason: "model_login_store_server_token" }], who);
  }
  assert.equal(disk.calls.length, calls, "the disk was never asked");
  assert.ok((await raw("GET", at("c"))).bytes.equals(sealed));
});

test("the disk's file routes refuse the reserved folder for every verb and spelling, the disk's MCP tools and a pane's desk_write too, and no list names it", { timeout: 120_000 }, async (t) => {
  const { raw, diskFor, ...server } = await setup(t);
  const disk = await diskFor();
  const sealed = Buffer.from("sealed login 7f3a");
  assert.equal((await raw("PUT", at("c"), { body: sealed })).status, 200);
  const [object] = reserved(disk);
  const name = object.split("/")[1];
  const before = [...disk.files.entries()].map(([path, bytes]) => [path, sha(bytes)]);
  const spellings = [
    object, ".model-logins", ".model-logins/", `./${object}`, `/${object}`, `desk/../${object}`, `desk/x/../../${object}`, `.model-logins/./${name}`, `.model-logins//${name}`,
    `%2emodel-logins/${name}`, `%2Emodel-logins%2F${name}`, `desk/%2e%2e/${object}`, `desk%2F..%2F${object}`, `desk/..%2f${object}`, `%252emodel-logins/${name}`,
    `.Model-Logins/${name}`, `.MODEL-LOGINS/${name.toUpperCase()}`, `.model-logins\\${name}`, `.model-logins%00/${name}`,
    `%EF%BC%8Emodel-logins/${name}`, `%E2%80%8B.model-logins/${name}`, `.model%C2%AD-logins/${name}`, `.model-login%C5%BF/${name}`,
  ];
  for (const path of spellings) for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
    const answer = await raw(method, `${FILES}/${path}`, method === "PUT" ? { body: Buffer.from("theirs") } : {});
    assert.ok([400, 403, 404, 405].includes(answer.status), `${method} ${path}: ${answer.status}`);
    assert.ok(!answer.text.includes("sealed login"), `${method} ${path}`);
  }
  for (const [path, reason] of [[object, "host_owned"], [`.Model-Logins/${name}`, "host_owned"], [`%EF%BC%8Emodel-logins/${name}`, "host_owned"]]) for (const method of ["GET", "PUT", "DELETE"]) {
    const answer = await raw(method, `${FILES}/${path}`, method === "PUT" ? { body: Buffer.from("theirs") } : {});
    assert.deepEqual([answer.status, answer.json.error.code, answer.json.error.details?.reason], [403, "system_file_forbidden", reason], `${method} ${path}`);
  }
  for (const under of [".model-logins", ".model-logins/", "./.model-logins", "desk/../.model-logins", ".Model-Logins", "．model-logins", ".", "..", "/", ""]) {
    const answer = await raw("GET", `${FILES}?under=${encodeURIComponent(under)}`);
    assert.ok([400, 403].includes(answer.status), `list under ${JSON.stringify(under)}: ${answer.status} ${answer.text}`);
  }
  for (const query of ["", "?under=desk", "?under=wt"]) {
    const listed = await raw("GET", `${FILES}${query}`);
    assert.equal(listed.status, 200, listed.text);
    assert.ok(!listed.text.includes("model-logins") && !listed.text.includes(name), query);
  }
  // A link a pane made in its own folder leads a reader nowhere.
  disk.links.set("wt/pane-a/link", `../../${object}`);
  const linked = await raw("GET", `${FILES}/wt/pane-a/link`);
  assert.notEqual(linked.status, 200);
  assert.ok(!linked.text.includes("sealed login"));
  // Nor does a pane's own write of the shared folders.
  const write = deskWriter(disk, "agent-1");
  for (const path of [object, `/ws/${object}`, `/ws/desk/../${object}`, `.Model-Logins/${name}`, `．model-logins/${name}`]) {
    const answer = await write(path, "theirs");
    assert.deepEqual([answer.ok, answer.refused], [false, true], path);
  }
  // Nor do the disk's MCP tools, which go through the same routes.
  const mcp = mcpClient(server);
  for (const [tool, args] of [["disks_read", { path: object }], ["disks_write", { path: object, content: "theirs" }], ["disks_delete", { path: object }], ["disks_files", { under: ".model-logins" }], ["disks_read", { path: `desk/../${object}` }]]) {
    const { structuredContent: answer } = await mcp.tool(tool, args, { ok: false });
    assert.ok(["system_file_forbidden", "invalid_file_path", "bad_request"].includes(answer.error.code), `${tool}: ${JSON.stringify(answer)}`);
    assert.ok(!JSON.stringify(answer).includes("sealed login"), tool);
  }
  assert.deepEqual([...disk.files.entries()].map(([path, bytes]) => [path, sha(bytes)]), before, "nothing on the disk moved");
});

test("each workspace's sealed logins are on its own disk; a disk that fails is 424 in words, with no byte of the object", { timeout: 120_000 }, async (t) => {
  const { raw, diskFor } = await setup(t, { apiOnly: true, tokens: [{ id: "v2", token: SCOPED }], workspaceTokens: ["v2"] });
  const [one, two] = ["org:one", "org:two"].map((workspace) => ({ "agentrun-workspace": workspace }));
  const disk = await diskFor(one);
  await diskFor(two);
  assert.equal((await raw("PUT", at("c"), { body: Buffer.from("sealed for one"), headers: one })).status, 200);
  assert.equal((await raw("GET", at("c"), { headers: two })).status, 404, "another workspace has none by that id");
  assert.equal((await raw("DELETE", at("c"), { headers: two })).status, 204);
  assert.equal((await raw("GET", at("c"), { headers: one })).bytes.toString(), "sealed for one");
  assert.ok([400, 403].includes((await raw("GET", at("c"))).status), "the token must name a workspace");
  assert.equal((await raw("GET", at("c"), { headers: { ...one, "agentrun-caller": "person-1" } })).status, 403);

  // An object no write here could have made is not handed on as one.
  const [object] = reserved(disk);
  disk.files.set(object, Buffer.alloc(MAX + 1, 1));
  assert.equal((await raw("GET", at("c"), { headers: one })).status, 424);
  assert.equal((await raw("DELETE", at("c"), { headers: one })).status, 204, "and can still be deleted");

  disk.gone = { region: "aws-us-east-1", words: "disk not found" };
  for (const method of ["GET", "PUT", "DELETE"]) {
    const answer = await raw(method, at("c"), { headers: one, ...(method === "PUT" ? { body: Buffer.from("sealed again") } : {}) });
    assert.deepEqual([answer.status, answer.json.error.code], [424, "upstream_failed"], `${method}: ${answer.text}`);
    assert.ok(!answer.text.includes("sealed again") && !answer.text.includes(KEY));
  }
});

test("capabilities say whether the server keeps sealed logins: only where it keeps workspace disks", { timeout: 120_000 }, async (t) => {
  const { raw, store } = await setup(t, { archil: false });
  assert.equal((await raw("GET", "/v2/capabilities")).json.features.model_login_store, false);
  await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  assert.equal((await raw("GET", "/v2/capabilities")).json.features.model_login_store, true);
});
