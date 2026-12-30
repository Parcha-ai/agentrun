import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { format } from "node:util";
import { ARCHIL_S3_URLS, saveArchilSettings, storeAgentDisk } from "../dist/archil-settings.js";
import { archilKeyEnv } from "../dist/workspace/archil-key.js";
import { ApiError } from "../dist/errors.js";
import { openStore } from "../dist/store/index.js";
import { archilWorkspace } from "../dist/workspace/archil.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { call, cookieOf, serve, serverLog, withEnv } from "./support.mjs";

const key = "synthetic-archil-for-workspace-contract";
const region = "aws-us-east-1";
const settings = "/workspace/archil";
const disk = "/workspace/disk";
const files = disk + "/files";
const note = files + "/desk/note.md";
const agentDisk = "dsk-accccccccccc0001";
const now = Date.UTC(2026, 6, 6, 12);
const hash = (text) => createHash("sha256").update(text).digest("hex");

// Repeated responses must match byte for byte, including field order and refusal words.
const savedSettings = "0372bcbd495eeb01fd63c1d5a65e8c53810a1b34f892e5f567aba698e9a2c165";
const disabledSettings = "e56825147725094fa762fe212a839166d4f4fe41b2c10f52c236c7bedada51b3";
const envSettings = "73f789c22ebfec654e926e6d55c14bee3e5ca188e830f51afd3cfbd0f840c553";
const noteWritten = "11379c28e17a11d97512bc1c8b1e6585b08aac0870114591a1cb966ab2110731";
const notFound = "4a0ed7022cc3a9953b210ed91577a6e2fba15a0b2324512b4b8a30b75aead93b";
const hello = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const diskMade = "da5e78bf528da8abbc6411714480b6e687a47285a1ec16f323f3f619eeafe103";

function clean(value) {
  assert.ok(!value.includes(key), "account key escaped");
}

async function fixture(t, { owner = false, scoped = false } = {}) {
  withEnv(t, {
    AGENTRUN_SEAL_KEY: Buffer.alloc(32, 47).toString("base64"),
    ...(owner ? {} : { ARCHIL_API_KEY: key }),
  }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  t.mock.timers.enable({ apis: ["Date"], now });
  const log = serverLog(t);
  const messages = [];
  t.mock.method(console, "warn", (...args) => messages.push(format(...args)));
  const errorBody = ApiError.prototype.body;
  t.mock.method(ApiError.prototype, "body", function (id) {
    messages.push(this.message);
    return errorBody.call(this, id);
  });
  const warning = (error) => messages.push(error.message);
  process.on("warning", warning);
  t.after(() => {
    process.off("warning", warning);
    clean(log.text() + messages.join("\n"));
  });
  const control = archilControlFetch({ region, strict: true, disks: [{ id: agentDisk }] });
  const disks = new Map();
  const makeDisk = ({ disk: id }) => {
    if (!disks.has(id)) disks.set(id, Object.assign(new FakeArchilDisk(), { id }));
    return disks.get(id);
  };
  let host;
  const server = await serve(t, {
    runner: false, shed: false, accounts: owner, openSetup: owner, apiOnly: scoped,
    archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk },
    log: (line) => messages.push(line),
    openStore: async (options) => (host = await openStore(options)),
  });
  const store = server.store;
  let auth = { host: "127.0.0.1:7340", authorization: "Bearer " + server.token };
  if (owner) {
    const origin = "http://127.0.0.1:" + server.port;
    const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: randomBytes(24).toString("hex") } });
    assert.equal(setup.status, 201);
    auth = { cookie: cookieOf(setup), origin, "content-type": "application/json" };
    // Pin the store timestamp used in the public key metadata.
    const all = host.sealedKeys.all.bind(host.sealedKeys);
    t.mock.method(host.sealedKeys, "all", async () => (await all()).map((row) => ({ ...row, updatedAt: now })));
  } else await saveArchilSettings(store, { region, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });

  async function request(method, path, status, digest, body, headers = {}) {
    const reply = await call(server.port, {
      method, path: "/v2" + path, body,
      headers: { ...auth, "x-request-id": "workspace-1", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    }).catch((error) => {
      clean(error.message);
      throw error;
    });
    clean(reply.text + JSON.stringify(reply.headers));
    assert.equal(reply.status, status, method + " " + path);
    assert.equal(hash(reply.text), digest);
    assert.equal(reply.headers["cache-control"], "no-store");
    return reply;
  }
  const agent = (id, workspace) => store.agents.create({ id, name: id, workspace }, { id: "rev-" + id, kind: "agentic", body: { instructions: "Answer." } });
  return { request, store, host, agent, control, disks };
}

test("settings refresh precedes PUT and DELETE replies on success and refusal without exposing the key", async (t) => {
  const { request, store, host } = await fixture(t, { owner: true });
  const body = { region, keys: { ARCHIL_API_KEY: key } };
  await request("GET", settings, 200, "08c37379eecb228e846259cab27e7add89c1d6bce4805e3bd98d385552ed23f5");
  const get = host.settings.get.bind(host.settings);
  async function refresh(method, status, digest, data, expected) {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let reads = 0;
    const events = [];
    const head = ServerResponse.prototype.writeHead;
    const response = t.mock.method(ServerResponse.prototype, "writeHead", function (...args) {
      if (this.req.url === "/v2" + settings) events.push("response");
      return head.apply(this, args);
    });
    const held = t.mock.method(host.settings, "get", async (name) => {
      if (name === "archil" && ++reads === expected) {
        entered.resolve("refresh");
        await release.promise;
        const value = await get(name);
        events.push("refreshed");
        return value;
      }
      return get(name);
    });
    const pending = request(method, settings, status, digest, data);
    try {
      assert.equal(await Promise.race([entered.promise, pending.then(() => "answer")]), "refresh");
    } finally {
      release.resolve();
      held.mock.restore();
      await pending;
      response.mock.restore();
    }
    assert.deepEqual(events, ["refreshed", "response"]);
  }
  await refresh("PUT", 200, savedSettings, body, 2);
  await request("GET", settings, 200, savedSettings);
  await request("POST", settings + "/test", 200, "1865076f911aa74e630950828080b61c728157c52b246de5f06c5facdd3f6978");
  // The invalid field fails before a view read. DELETE reads the new view before refreshing.
  await refresh("PUT", 422, "a3c8c123516f33e1fcc191d7ddcd3342359897a587ecc46b7e815ca64bae6a58", { ...body, diskId: "extra" }, 1);
  await request("GET", settings, 200, savedSettings);
  assert.equal((await store.sealedKeys.all()).filter((row) => row.name === "archil.api_key").length, 1);
  const remove = t.mock.method(host.settings, "remove", async () => {
    throw new ApiError("forbidden", "fixture refused removal");
  }, { times: 1 });
  await refresh("DELETE", 403, "49c781861dcfa4fa0f00bd5656fa9473cf7fd2d87a2c20312669f1cf4c7ed580", undefined, 1);
  remove.mock.restore();
  await request("GET", settings, 200, savedSettings);
  await refresh("DELETE", 200, disabledSettings, undefined, 2);
  await request("GET", settings, 200, disabledSettings);
});

test("each Archil request closes its own controller", async (t) => {
  const { request } = await fixture(t);
  const seen = [];
  const emit = IncomingMessage.prototype.emit;
  const abort = AbortController.prototype.abort;
  let closing = false;
  t.mock.method(IncomingMessage.prototype, "emit", function (event, ...args) {
    if (event !== "close" || !this.url?.startsWith("/v2/workspace/")) return emit.call(this, event, ...args);
    closing = true;
    try {
      return emit.call(this, event, ...args);
    } finally {
      closing = false;
    }
  });
  t.mock.method(AbortController.prototype, "abort", function (...args) {
    if (closing) seen.push(this.signal);
    return abort.apply(this, args);
  });
  await request("GET", settings, 200, envSettings);
  await request("GET", settings, 200, envSettings);
  await request("GET", disk, 200, "c3d3b0b4b90f7982eac1116572ff36c94f0ac3ff6985565305bc3626208bff7a");
  assert.equal(new Set(seen).size, 3);
  assert.ok(seen.every((signal) => signal.aborted));
});

test("workspace layout excludes archived and foreign agents and preserves edits on another ensure", async (t) => {
  withEnv(t, {}, ["AGENTRUN_ARCHIL_PLACEMENT", ...Object.keys(ARCHIL_S3_URLS).map(archilKeyEnv)]);
  const { request, agent, store } = await fixture(t, { scoped: true });
  await agent("local");
  await agent("archived");
  await store.agents.archive("archived", true);
  await agent("alpha", "org:a");
  await agent("beta", "org:b");
  const a = { "agentrun-workspace": "org:a" };
  const b = { "agentrun-workspace": "org:b" };
  const local = await request("POST", disk, 200, "7fc42b9a0cf03e49a9031ebb847f01cc3ae83b461433504b26cfabf6e2ed4415");
  assert.deepEqual(local.json.workspace_disk.agents.map((row) => row.agent_id), ["local"]);
  const first = await request("POST", disk, 200, "8e2622ee75fd9184908f8f913a3b1b488f816d36e9dfa410a3871deba226eb0f", undefined, a);
  assert.ok(!Object.hasOwn(first.json.workspace_disk, "region"));
  await request("GET", disk, 200, hash(JSON.stringify({ on: true, workspace_disk: first.json.workspace_disk })), undefined, a);
  const other = await request("POST", disk, 200, "b6286def8a028a027fa67d6152bb79d818723c5f04653796cd372758418a184d", undefined, b);
  assert.notEqual(first.json.workspace_disk.disk_id, other.json.workspace_disk.disk_id);
  assert.deepEqual(first.json.workspace_disk.agents.map((row) => row.agent_id), ["alpha"]);
  await request("PUT", note, 200, noteWritten, { content: "hello" }, a);
  await request("POST", disk, 200, "8b9b1641e948b0da95417b6d7c6f059cf34199cda6e131b725a4c495725b3163", undefined, a);
  await request("GET", note, 404, notFound, undefined, b);
  await request("GET", note, 200, hello, undefined, a);
});

test("agent disk deletion checks ownership and counts live launches before removal", async (t) => {
  const { request, agent, store, control } = await fixture(t);
  const path = "/agents/alpha/archil";
  await request("GET", path, 404, "ffbef5bf6527137a9c07cc114ce556d5e4a6de094854211f7492ec68af97eee2");
  await agent("alpha");
  await storeAgentDisk(store, "alpha", { diskId: agentDisk });
  await request("GET", path, 200, "7a2ca2e8594e765a2949f20fa54260935c6c0e2b00ccc10cb05db0f135472e15");
  await request("DELETE", path, 412, "52088d2f06c6b94bede3835cb8a1892ff1fba932b540903a955d5167b461230b");
  await store.runs.create({ id: "busy", agentId: "alpha", revisionId: "rev-alpha" },
    { body: { input: { content: "hi" }, title: "busy", place: { mode: "runner" } } });
  await store.agents.archive("alpha", true);
  await request("DELETE", path, 412, "9c75dbaebe174d59b5c057f87fd3e0668c0889c3331748e471655107c75c19d5");
  assert.ok(control.disks.has(agentDisk));
});

test("the source owner can remove its unarchived disk when the live launch uses another", async (t) => {
  const { request, store, control } = await fixture(t);
  await store.runs.createInline({
    agent: { id: "inline", name: "inline", ref: "grep:expert:1" },
    revision: { id: "rev-inline", version: "1", kind: "agentic", body: { instructions: "Answer." } },
    run: { id: "elsewhere" },
    launch: { body: { input: { content: "hi" }, title: "run", place: { mode: "runner" }, archil_disk: { disk_id: "dsk-a000000000000001", kind: "launch" } } },
  });
  await storeAgentDisk(store, "inline", { diskId: agentDisk });
  await request("DELETE", "/agents/inline/archil", 200, "82b79d7676b6355e1166158aafeda112016c92451820fe9ede9bca210eef0727");
  assert.equal(control.disks.has(agentDisk), false);
  await request("DELETE", "/agents/inline/archil", 200, "67e43d360212e72e8521495806a4f561d523f2ca21926162e6f4768bcbafcd88");
  assert.equal(control.requests.filter((r) => r.method === "DELETE").length, 1);
});

for (const method of ["PUT", "DELETE"]) {
  test(method + " probes for a disk before the protected path or malformed body", async (t) => {
    const { request, disks } = await fixture(t);
    const path = files + "/repos/item";
    const body = method === "PUT" ? "{" : undefined;
    await request(method, path, 404, "d7d47d56336b144d7942595c63816252d87f1fe944641192747d4dcf3880a46a", body);
    const made = await request("POST", disk, 200, diskMade);
    const backend = disks.get(made.json.workspace_disk.disk_id);
    const before = [...backend.files.keys()];
    await request(method, path, 403, method === "PUT" ? "f6188fc90e2fe6a0730723f72cb50f5e38879d5fd067589c30c8aad1691a8a21" : "5156186b164bc5a7c388d4e4149a98e5ce527a3f5e32c362716693991d316703", body);
    assert.deepEqual([...backend.files.keys()], before);
  });
}

test("raw and JSON writes return the stored entry, reads stream ranges, only a file is removed", async (t) => {
  const { request } = await fixture(t);
  await request("POST", disk, 200, diskMade);
  await request("GET", files + "/desk", 404, notFound);
  await request("PUT", note, 200, noteWritten, "hello", { "content-type": "text/plain" });
  const part = await request("GET", note, 206, "baea96500997ff5cd6cfd26592a978d6b73d480b4ad33d002499cf0041ac9996", undefined, { range: "bytes=1-3" });
  assert.equal(part.text, "ell");
  assert.equal(part.headers["content-range"], "bytes 1-3/5");
  await request("PUT", note, 422, "7571be87d22f750d0252f98e7188ee254aa675997408aad8c4932364d0354777", { mode: "append", content: 0 });
  await request("GET", note, 200, hello);
  await request("PUT", note, 200, "fd526bda540bc2a3ca60870a45e2e718d1eba4eee9463e6588b32d4f2212b289", { content: "café\n" });
  await request("GET", note, 200, "7b49b9e063bd91a4f9252b413261f5557b9c570aa61516989499f64a62dbcdd6");
  await request("PUT", files + "/desk/sub/item", 200, "919714432318e3098e5d586afa8286ebea5f58512c27b342642b265cf9a07795", { content: "one" });
  await request("DELETE", files + "/desk/sub", 400, "2d407a91771c275ee3fd8c14bfb85ca40d1df349c25bc99d4f04aa1dabe1efa5");
  const removed = await request("DELETE", note, 204, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(removed.headers["x-content-type-options"], "nosniff");
  await request("DELETE", note, 404, notFound);
});

test("list sorts within roots and truncates after the first two thousand paths", async (t) => {
  const { request, disks } = await fixture(t);
  const made = await request("POST", disk, 200, diskMade);
  const backend = disks.get(made.json.workspace_disk.disk_id);
  const put = (path) => backend.files.set(path, Buffer.from("x"));
  put("desk/z.txt");
  for (let i = 1997; i >= 0; i--) put("agents/a/f" + String(i).padStart(4, "0"));
  const first = (await request("GET", files, 200, "1e4add2b1bb222f627e8aa77a2430faff03f6549620120a430b619b4aadf3a41")).json;
  assert.equal(first.truncated, false);
  assert.equal(first.files.length, 2000);
  assert.deepEqual(first.files.slice(0, 3).map((file) => file.path), ["desk/AGENTS.md", "desk/z.txt", "agents/a/f0000"]);
  put("agents/a/f1998");
  const next = (await request("GET", files, 200, "e4d54a395a538b215da4a5a3b3c56ae556b0b7ef87407eb18fb6376ccd63208e")).json;
  assert.equal(next.truncated, true);
  assert.deepEqual(next.files, first.files);
  await request("GET", files + "?under=desk%2F", 200, "f93c765b1342e0f5191d654a0dde7913e1a1bb1becc40552f36de2f4da8b6cab");
});

test("a failed write, read-back, lookup and removal have distinct replies and effects", async (t) => {
  const { request, disks } = await fixture(t);
  const made = await request("POST", disk, 200, diskMade);
  const backend = disks.get(made.json.workspace_disk.disk_id);
  const prototype = Object.getPrototypeOf(archilWorkspace(backend, "desk"));
  async function fail(operation, method, digest) {
    const fault = t.mock.method(prototype, operation, async () => { throw new Error("disk unavailable"); });
    try {
      await request(method, note, 424, digest, method === "PUT" ? { content: "hello" } : undefined);
    } finally {
      fault.mock.restore();
    }
  }
  await fail("write", "PUT", "f7c9e0f8004ace8072e871eb9cc349eccfdad6777c30f53efb43e5a1817f89d3");
  assert.equal(backend.files.has("desk/note.md"), false);
  await fail("list", "PUT", "9579d61f08ba3f948b45a856b97ecb855e5bc638c763f0db8faa01c68336132c");
  await request("GET", note, 200, hello);
  await fail("list", "DELETE", "84787d0c9198d249752fdb795dfe5a742d5c90868df4b141ad7924317b8da3d8");
  await fail("remove", "DELETE", "6a77b62a43f91bfd9169b1e85706164fa07c78e7bb6b714ea4523e9c940044a3");
  await request("GET", note, 200, hello);
});
// Played once more on this commit.
