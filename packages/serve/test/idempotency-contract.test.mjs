// These checks go through the two public create paths. The server has no runner,
// so the run can be read back at every boundary without racing a claim.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { agent, call, serve, withEnv } from "./support.mjs";

const now = Date.UTC(2026, 6, 1);
const seal = Buffer.alloc(32, 37);
const value = "synthetic-request-value";
const named = "/agents/calc/runs";
const input = { content: "Hello." };
const id = (n) => `018f7d21-5af1-72ad-8000-00000000000${n}`;
const body = { input, max_cost_usd: 0.125, run_id: id(1) };
const inline = {
  ...body, external: { source: "client", kind: "sample", id: "example", version: 1 },
  definition: { name: "Example", instructions: "Answer.", tools: [] },
};
const hash = (text) => createHash("sha256").update(text).digest("hex");
const file = (server) => join(server.data, ".idempotency.json");
const prefix = "idempotency.at_work.";
const marks = (server) => server.store.settings.all({ prefix });

function clean(data) {
  const text = JSON.stringify(data);
  assert.ok(!text.includes(value) && !text.includes(seal.toString("base64")), "fixture value exposed");
}

// Give each fixture its own millisecond so the UUIDv7 counter starts fresh even
// when the test runner selects only one case.
function fixture(t, offset, options = {}) {
  withEnv(t, { AGENTRUN_SEAL_KEY: seal.toString("base64") });
  t.mock.timers.enable({ apis: ["Date"], now: now + offset });
  const random = crypto.getRandomValues.bind(crypto);
  t.mock.method(crypto, "getRandomValues", (bytes) => bytes instanceof Uint8Array && bytes.length === 16 ? bytes.fill(37) : random(bytes));
  const logs = [];
  t.after(() => clean(logs));
  return (data) => serve(t, { ...(data ? { data } : {}), runner: false, log: (line) => logs.push(line), ...options });
}

async function post(server, path, key, sent, { read, host = "127.0.0.1:7340", headers } = {}) {
  const reply = await call(new URL(server.baseUrl).port, {
    method: "POST", path: "/v2" + path, body: sent,
    headers: {
      host, authorization: "Bearer " + server.token, "content-type": "application/json",
      "x-request-id": "keyed-create", "idempotency-key": key, "agentrun-replay-only": read, ...headers,
    },
  });
  clean([reply.text, reply.headers]);
  return reply;
}

function check(reply, status, digest, replay = false) {
  assert.equal(reply.status, status, reply.json?.error?.code);
  assert.equal(reply.headers["idempotent-replayed"], replay ? "true" : undefined);
  assert.equal(reply.headers.location, status === 202 ? "/v2/runs/" + reply.json.run_id : undefined);
  assert.equal(hash(reply.text), digest);
}

const read = { read: "true" };
const missing = "034de7e8935323e1a16c5e3e603a14110a4e4ad421c1f14a0a6a2297a41eb930";
const invalid = "4ccaf20990be67f0f80874c7b9609eeab38ab8315eace0a0d30735ba626a2edd";
const waiting = "0e6be5994bcec5f4503c6c6c0914620523d78569aff7e50af83fdb268f580000";
const created = "26877c82d029b85e9acd8539255bce53b8dd442d6bee99da5bd00220cd32734b";
const replayed = "fdcfe5ec2e8151522c3345362d3bce923172e640ec6d2d441d38c2a3e7d1df88";

test("fresh startup accepts a keyed create, malformed keys on either path write no mark", async (t) => {
  const steps = [];
  const server = await fixture(t, 0, { keyAtWorkAt: (step, mark) => steps.push([step, mark]) })();
  assert.equal((await server.api("POST", "/agents", agent("calc"))).status, 201);
  for (const [path, sent] of [[named, body], ["/runs", inline]]) {
    check(await post(server, path, "x".repeat(256), sent), 400, invalid);
    check(await post(server, path, "", sent, read), 400, invalid);
    check(await post(server, path, undefined, sent, read), 400, "6474c57c335b95f94b84b512a122347a6138a09b376c1aff1cba00800babb621");
    check(await post(server, path, "first", sent, { read: "false" }), 400, "7f20c60524b49c48b0985e8c8f4ce1dff197de5c6bd7da5c42949861025ff3d3");
    check(await post(server, path, "first", sent, read), 404, missing);
  }
  assert.deepEqual(steps, []);
  assert.deepEqual(await marks(server), []);
  assert.deepEqual((await server.api("GET", "/runs")).body.runs, []);

  const answer = await post(server, named, "first", body);
  check(answer, 202, created);
  const slot = named + "\nfirst";
  const mark = steps[0][1];
  assert.ok(mark.startsWith(prefix + "idk_" + hash(slot).slice(0, 32) + "."));
  assert.deepEqual(steps, [["mark", mark], ["work", mark], ["unmark", mark]]);
  assert.deepEqual(await marks(server), []);
  check(await post(server, "/runs", "first", inline, read), 404, missing);
  check(await post(server, named, "first", { ...body, input: {} }), 409, "e83b65f4f86c201a5867408f30c0e6bc43e0daf8348d04713089dc1685c7e3e9");
  const again = await post(server, named, "first", body, { host: "127.0.0.1:7341" });
  check(again, 202, "3b0fd6e256b1aba8b7aafb81645fa30cc2dae6e157edcf36b44b02249bf882a1", true);
  assert.deepEqual(again.json.input, input);
  assert.equal(new URL(again.json.console_url).port, "7341");
  const kept = await post(server, named, "first", "not JSON", read);
  check(kept, 202, replayed, true);
  assert.equal(kept.json.input, null);
  assert.equal(kept.json.cost.cap_usd, 0.125);

  const fingerprintKey = createHmac("sha256", seal).update("agentrun-serve idempotency fingerprint").digest();
  const fingerprint = createHmac("sha256", fingerprintKey).update(JSON.stringify(body)).digest("hex");
  const saved = { status: 202, body: answer.json, headers: { location: "/v2/runs/" + id(1) } };
  const bytes = await fs.readFile(file(server), "utf8");
  clean(bytes);
  assert.equal(bytes, JSON.stringify({ version: 1, entries: [[slot, { fingerprint, at: now, answer: saved }]] }));
  assert.equal((await server.api("GET", "/runs")).body.runs.length, 1);
});

test("a committed run wins over its live mark before the reply is kept", async (t) => {
  const pending = Promise.withResolvers(), release = Promise.withResolvers();
  const server = await fixture(t, 1, {
    beforeKeep: async (path) => {
      if (path === "/runs") {
        pending.resolve();
        await release.promise;
      }
    },
  })();
  await server.store.mcp.put({ name: "fixture", url: "https://example.invalid/mcp", auth: "per_run", tools: [], sealed: null });
  const sent = { ...inline, mcp_auth: { fixture: { headers: { "x-example": value } } } };
  const posting = post(server, "/runs", "one", sent);
  try {
    await Promise.race([pending.promise, posting.then(() => assert.fail("create bypassed beforeKeep"))]);
    assert.equal((await marks(server)).length, 1);
    const reply = await post(server, "/runs", "one", {}, read);
    check(reply, 202, "2e5a721b20f32e5aa3db37bd787c0ffc189c820255c50bdbf27a08856f95d411", true);
    assert.equal(reply.json.input, null);
    check(await post(server, "/runs", "one", sent), 409, waiting);
  } finally {
    release.resolve();
  }
  check(await posting, 202, "de3e363e2829057137c29cf61c8753ece0dc7c1a10b6e8325f2e93c944074271");
  assert.deepEqual(await marks(server), []);
  check(await post(server, "/runs", "one", {}, read), 202, "2e5a721b20f32e5aa3db37bd787c0ffc189c820255c50bdbf27a08856f95d411", true);
  clean(await fs.readFile(file(server), "utf8"));
  assert.equal((await server.api("GET", "/runs")).body.runs.length, 1);
});

test("a crash after the partial write leaves a complete old file until the next rename", async (t) => {
  const start = fixture(t, 2);
  const server = await start();
  assert.equal((await server.api("POST", "/agents", agent("calc"))).status, 201);
  const initial = "9dd0731551a2e6c70c6da2cfb7f3ca0ffff5580f10df52ea2e3424cad7a27a66";
  check(await post(server, named, "first", body), 202, initial);
  const path = file(server), partial = path + ".partial";
  const old = await fs.readFile(path, "utf8");
  const mode = async (name) => (await fs.stat(name)).mode & 0o777;
  assert.equal(await mode(path), 0o600);

  // Interrupt publication at the filesystem boundary. Observe the files before
  // the exception, since a failed save still answers from the in-memory map.
  const rename = fs.rename;
  const snapshots = [];
  const fail = t.mock.method(fs, "rename", async (from, to) => {
    if (to !== path) return rename(from, to);
    snapshots.push([from, await mode(from), await fs.readFile(to, "utf8"), await fs.readFile(from, "utf8")]);
    throw new Error("interrupted before publish");
  });
  syncBuiltinESMExports();
  const second = { ...body, run_id: id(2) };
  try {
    check(await post(server, named, "next", second), 202, "6cdaf0d30d5c934ce938ff378d8e2ec5f0df514e3cce7b4867c15210b78a7b7f");
    check(await post(server, named, "next", second), 202, "6cdaf0d30d5c934ce938ff378d8e2ec5f0df514e3cce7b4867c15210b78a7b7f", true);
  } finally {
    fail.mock.restore();
    syncBuiltinESMExports();
  }
  const staged = await fs.readFile(partial, "utf8");
  assert.deepEqual(snapshots, [[partial, 0o600, old, staged]]);
  assert.deepEqual(JSON.parse(staged).entries.map(([key]) => key), [named + "\nfirst", named + "\nnext"]);
  assert.equal(await fs.readFile(path, "utf8"), old);
  await server.stop();

  // Even a torn scratch file cannot displace the published answer.
  await fs.truncate(partial, 9);
  const next = await start(server.data);
  assert.equal(await fs.readFile(path, "utf8"), old);
  check(await post(next, named, "first", body), 202, initial, true);
  check(await post(next, named, "next", {}, read), 202, "e9e5682f7396ed3d9492fb83c66871c499af1e84b4509d70ad19f86e26c909ca", true);
  check(await post(next, named, "next", second), 202, "6cdaf0d30d5c934ce938ff378d8e2ec5f0df514e3cce7b4867c15210b78a7b7f", true);
  const published = await fs.readFile(path, "utf8");
  assert.equal(await mode(path), 0o600);
  assert.deepEqual(JSON.parse(published).entries.map(([key]) => key), [named + "\nfirst", named + "\nnext"]);
  await assert.rejects(fs.stat(partial), { code: "ENOENT" });
  await next.stop();
  const last = await start(server.data);
  assert.equal(await fs.readFile(path, "utf8"), published);
  check(await post(last, named, "next", second), 202, "6cdaf0d30d5c934ce938ff378d8e2ec5f0df514e3cce7b4867c15210b78a7b7f", true);
  assert.equal((await last.api("GET", "/runs")).body.runs.length, 2);
});

test("marks and retained answers include the exact expiry instant", async (t) => {
  const server = await fixture(t, 3)();
  const mark = prefix + "idk_" + hash("/runs\nheld").slice(0, 32) + ".other";
  await server.store.settings.put(mark, { at: Date.now() - 600_000 });
  check(await post(server, "/runs", "held", {}, read), 409, waiting);
  assert.equal((await marks(server)).length, 1);
  t.mock.timers.tick(1);
  check(await post(server, "/runs", "held", {}, read), 404, missing);
  assert.deepEqual(await marks(server), []);

  // A kept agent create has no run origin that could hide an expired entry.
  const saved = agent("calc");
  const first = await post(server, "/agents", "item", saved);
  assert.equal(first.status, 201);
  t.mock.timers.tick(86_400_000);
  const last = await post(server, "/agents", "item", saved);
  assert.equal(last.text, first.text);
  assert.equal(last.headers["idempotent-replayed"], "true");
  t.mock.timers.tick(1);
  const expired = await post(server, "/agents", "item", saved);
  assert.equal(expired.headers["idempotent-replayed"], undefined);
  assert.equal(expired.status, 409);
});

test("a workspace scopes both its kept slot and the store origin", async (t) => {
  const token = "synthetic-scoped-token-for-tests-only";
  const start = fixture(t, 86_400_010, { apiOnly: true, tokens: [{ id: "client", token }], workspaceTokens: ["client"] });
  const server = await start();
  const one = { headers: { authorization: "Bearer " + token, "agentrun-workspace": "org:one" } };
  const two = { headers: { ...one.headers, "agentrun-workspace": "org:two" } };
  const made = await post(server, "/agents", undefined, {
    definition: { name: "Example", version: 1, instructions: "Answer.", tools: [] },
  }, one);
  assert.equal(made.status, 201);
  const path = "/agents/" + made.json.agent_id + "/runs";
  assert.equal((await post(server, path, "shared", { input }, one)).status, 202);
  async function verify(host) {
    check(await post(host, path, "shared", {}, { ...two, ...read }), 404, "88bba20571dfd2d5984a8ed2731263da02a42adb6c4ae258a43bfeaac5e55969");
    const own = await post(host, path, "shared", {}, { ...one, ...read });
    assert.equal(own.status, 202);
    assert.equal(own.json.input, null);
  }
  await verify(server);
  assert.equal(JSON.parse(await fs.readFile(file(server), "utf8")).entries[0][0], "org:one|" + path + "\nshared");
  await server.stop();
  await fs.rm(file(server));
  await verify(await start(server.data));
});
