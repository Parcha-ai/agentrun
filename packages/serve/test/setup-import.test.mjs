// Setup's offer to import this machine's sessions: a box in the console's setup, never ticked for the owner, on a server
// on this machine only. Nothing is imported unless the owner ticks it as they set the password; ticked, the sessions
// arrive, and the signed-in owner can read how the import stands.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { agentIdOf } from "../dist/import.js";
import { listRuns } from "../dist/store-reads/runs.js";
import { answerStoreCall, importStoreProxy } from "../dist/import-proxy.js";
import { StoreBusy, StoreConstraint } from "../dist/store/index.js";
import { launchBody } from "../dist/run-launch.js";
import { at as minute, claudeSession, claudeSubagent, codexSession, piSession } from "./fixtures/import-sessions.mjs";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { call, client, cookieOf, EMAIL_HOOK_URL, FAUX, LAUNCH_HOOK_URL, relaySigningCanary, scratch, serve, startServe, WEBHOOK_URL, withEnv } from "./support.mjs";

// The import finds each source's folders where the environment puts them: none of this machine's, for a server started
// with this process's environment, so its scratch home is all it reads.
for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME", "OPENCODE_DB"]) delete process.env[name];

const LAUNCHER = new URL("../launcher/agentrun-serve", import.meta.url).pathname;
const json = { "content-type": "application/json" };
const page = (server) => ({ ...json, origin: `http://127.0.0.1:${server.port}` });
const pw = (name) => `not-a-secret-${name}`;
const PASSWORD = pw("owner");

async function machine(t) {
  const root = await scratch(t);
  const home = join(root, "home");
  const site = join(home, "code", "acme-site");
  mkdirSync(site, { recursive: true });
  claudeSession(home, site, 1);
  codexSession(home, site, 2);
  return { sessionsHome: { home, temp: join(root, "tmp") } };
}

// The server's store, read as a runner (a WAL reader that coexists with the server's exclusive owner), so the tests read
// what the import wrote without opening the old agent store against the data directory. Opened and closed per read, so each
// read sees what the running import has committed by then.
const readStore = (data) => openSqliteStore({ dataDir: data, role: "runner" });
const agentsOf = async (data) => {
  if (!existsSync(join(data, "store.sqlite"))) return [];
  const store = await readStore(data);
  try {
    return await store.agents.list();
  } finally {
    await store.close();
  }
};
const runsOf = async (data) => {
  if (!existsSync(join(data, "store.sqlite"))) return [];
  const store = await readStore(data);
  try {
    return await listRuns(store, {}, ctx);
  } finally {
    await store.close();
  }
};
const agentsIn = async (data) => (await agentsOf(data)).length;
/** The offer's counts, apart from the projects it names to choose from (their own test). */
const counts = (offer) => ({ projects: offer?.projects, sessions: offer?.sessions });
/** The offer once the count has ended. */
async function offerOf(server) {
  const read = () => call(server.port, { path: "/v2/setup/import", headers: { "sec-fetch-site": "same-origin" } });
  let found = await read();
  for (const deadline = Date.now() + 30_000; found.status === 202 && Date.now() < deadline; ) (await sleep(100), (found = await read()));
  return found;
}
/** A machine with two projects: acme-site (a Claude Code session and a Codex one) and billing-api (one Claude Code session). */
async function twoProjects(t) {
  const root = await scratch(t);
  const home = join(root, "home");
  const [site, billing] = [join(home, "code", "acme-site"), join(home, "code", "billing-api")];
  for (const dir of [site, billing]) mkdirSync(dir, { recursive: true });
  claudeSession(home, site, 1);
  codexSession(home, site, 2);
  claudeSession(home, billing, 3);
  return { site, billing, sessionsHome: { home, temp: join(root, "tmp") } };
}

test("before its owner is set, a server on this machine says at once that it can import (202 while it counts), then how many projects and sessions", { timeout: 60_000 }, async (t) => {
  const server = await serve(t, { accounts: true, openSetup: true, ...(await machine(t)) });
  // As the page's fetch sends it: no Origin and no body on a same-origin GET, only the browser's own Sec-Fetch-Site.
  const read = () => call(server.port, { path: "/v2/setup/import", headers: { "sec-fetch-site": "same-origin" } });
  const first = await read();
  assert.deepEqual([first.status, first.json], [202, { counting: true }], "the first read starts the count and does not wait for it");
  let found = first;
  for (const deadline = Date.now() + 30_000; found.status === 202 && Date.now() < deadline; ) (await sleep(100), (found = await read()));
  assert.deepEqual([found.status, counts(found.json)], [200, { projects: 1, sessions: 2 }]);
});

test("a first start with countSessions counts before any read: the page's first read has the numbers", { timeout: 60_000 }, async (t) => {
  const server = await serve(t, { accounts: true, openSetup: true, countSessions: true, ...(await machine(t)) });
  // Long enough for a worker to count two sessions on a busy machine, with no read to start it.
  await sleep(8_000);
  const found = await call(server.port, { path: "/v2/setup/import", headers: { "sec-fetch-site": "same-origin" } });
  assert.deepEqual([found.status, counts(found.json)], [200, { projects: 1, sessions: 2 }]);
});

test("setting the password without the box imports nothing", async (t) => {
  for (const body of [{ password: PASSWORD }, { password: PASSWORD, import: false }]) {
    const server = await serve(t, { accounts: true, openSetup: true, ...(await machine(t)) });
    const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body });
    assert.deepEqual([made.status, made.json], [201, { signed_in: true }], made.text);
    await sleep(500);
    assert.equal(await agentsIn(server.data), 0, `nothing imported for ${JSON.stringify(body)}`);
    assert.equal((await call(server.port, { path: "/v2/setup/import", headers: page(server) })).status, 404, "nothing to a browser that is not signed in");
    // The owner's first page reads it: no import asked is an answer, never a 404 the browser logs as an error.
    const none = await call(server.port, { path: "/v2/setup/import", headers: { cookie: cookieOf(made) } });
    assert.deepEqual([none.status, none.json], [200, { offer: false }], "and no import to report to the owner");
  }
});

test("with the box ticked, the sessions arrive as agents after the password is set, and the signed-in owner reads the import running, then done", { timeout: 60_000 }, async (t) => {
  const server = await serve(t, { accounts: true, openSetup: true, ...(await machine(t)) });
  const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD, import: true } });
  assert.deepEqual([made.status, made.json], [201, { signed_in: true, importing: true }], made.text);
  const state = async () => (await call(server.port, { path: "/v2/setup/import", headers: { cookie: cookieOf(made) } })).json;
  assert.ok(["running", "done"].includes((await state()).state));
  for (const deadline = Date.now() + 30_000; (await state()).state === "running" && Date.now() < deadline; ) await sleep(100);
  assert.deepEqual(await state(), { state: "done", agents: 1, runs: 2, skipped: 0 });
  assert.equal((await call(server.port, { path: "/v2/setup/import", headers: page(server) })).status, 404, "not to a browser that is not signed in");
  const deadline = Date.now() + 30_000;
  while ((await agentsOf(server.data)).length === 0 && Date.now() < deadline) await sleep(100);
  const [agent] = await agentsOf(server.data);
  assert.equal(agent?.name, "acme-site");
  for (const deadlineRuns = Date.now() + 30_000; (await runsOf(server.data)).length < 2 && Date.now() < deadlineRuns; ) await sleep(100);
  assert.deepEqual((await runsOf(server.data)).map((r) => r.importedFrom.source).sort(), ["claude-code", "codex"]);
});

test("a server at a public address offers no import, and refuses one asked for", async (t) => {
  const server = await serve(t, { accounts: true, publicUrl: "https://agents.example.test", ...(await machine(t)) });
  const offer = await call(server.port, { path: "/v2/setup/import", headers: page(server) });
  assert.deepEqual([offer.status, offer.json], [200, { offer: false }], "no offer, said as an answer and not a 404");
  const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: { authorization: `Bearer ${server.token}`, ...json }, body: { password: PASSWORD, import: true } });
  assert.equal(made.status, 422, made.text);
  assert.equal(made.json.error.fields[0].field, "import");
  assert.equal(await agentsIn(server.data), 0);
  const set = await call(server.port, { method: "POST", path: "/v2/setup", headers: { authorization: `Bearer ${server.token}`, ...json }, body: { password: PASSWORD } });
  assert.equal(set.status, 201, set.text);
  const after = await call(server.port, { path: "/v2/setup/import", headers: { cookie: cookieOf(set) } });
  assert.deepEqual([after.status, after.json], [200, { offer: false }], "nor to its signed-in owner");
});

test("the counts are a read of the page only: a request with neither the browser's same-origin mark nor this server's Origin is refused", async (t) => {
  const server = await serve(t, { accounts: true, openSetup: true, ...(await machine(t)) });
  const at = (headers) => call(server.port, { path: "/v2/setup/import", headers });
  assert.equal((await at({})).status, 403, "no mark and no Origin, as a script sends it");
  assert.equal((await at({ "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await at({ origin: "https://evil.example" })).status, 403);
  assert.ok([200, 202].includes((await at({ origin: `http://127.0.0.1:${server.port}` })).status), "this server's own Origin");
});

/** An address of this machine's own bridge (Docker's), reachable from this host and its containers only, never a
 *  public one; else the first non-loopback IPv4 one (a container's own). */
function bridgeAddress() {
  const all = Object.entries(networkInterfaces()).flatMap(([name, list]) => (list ?? []).filter((a) => a.family === "IPv4" && !a.internal).map((a) => ({ name, address: a.address })));
  return (all.find((a) => /^(docker|br-)/.test(a.name)) ?? all[0])?.address;
}
const at = (host, port, { method = "GET", path, headers = {}, body }) =>
  new Promise((resolve, reject) => {
    const req = request({ host, port, method, path, headers: { host: `${host}:${port}`, ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk) => (text += chunk)).on("end", () => {
        let json;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.once("error", reject).end(body === undefined ? undefined : JSON.stringify(body));
  });

test("open setup on an address other than loopback offers no import and refuses one asked for, and leaves the owner unset", { skip: bridgeAddress() ? false : "no address but loopback here" }, async (t) => {
  const host = bridgeAddress();
  const server = await serve(t, { accounts: true, openSetup: true, host, ...(await machine(t)) });
  const origin = `http://${host}:${server.port}`;
  const offer = await at(host, server.port, { path: "/v2/setup/import", headers: { "sec-fetch-site": "same-origin" } });
  assert.deepEqual([offer.status, offer.json], [200, { offer: false }]);
  const asked = await at(host, server.port, { method: "POST", path: "/v2/setup", headers: { ...json, origin }, body: { password: PASSWORD, import: true } });
  assert.equal(asked.status, 422, asked.text);
  assert.deepEqual([asked.json.error.fields[0].field, asked.json.error.fields[0].reason], ["import", "not_allowed"]);
  const session = await at(host, server.port, { path: "/v2/auth/session" });
  assert.equal(session.json.password_set, false, "the refusal set no owner");
  assert.equal(await agentsIn(server.data), 0);
});

test("open setup with a public address, though it listens on loopback (behind a proxy), offers no import and refuses one asked for", async (t) => {
  const server = await serve(t, { accounts: true, openSetup: true, publicUrl: "https://agents.example.test", ...(await machine(t)) });
  const offer = await call(server.port, { path: "/v2/setup/import", headers: { "sec-fetch-site": "same-origin" } });
  assert.deepEqual([offer.status, offer.json], [200, { offer: false }]);
  const asked = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD, import: true } });
  assert.equal(asked.status, 422, asked.text);
  assert.equal(asked.json.error.fields[0].field, "import");
  assert.equal(await agentsIn(server.data), 0);
});

// The import worker opens no store of its own (the server holds the one exclusive owner): it reaches the server's open store
// over its parentPort (import-proxy.ts). These drive that proxy over a real MessageChannel, so each round trip is a
// structured clone as the worker's is. `serveStore` is the server's onWorker listener: a message carrying `req` is answered
// against the store and posted back.
const serveStore = (port, store) => port.on("message", (message) => void answerStoreCall(store, ctx, message).then((reply) => port.postMessage(reply)));
const importInput = (id, session) => ({ id, agentId: "agent-1", revisionId: "rev-1", importedFrom: { source: "codex", session }, launch: { body: launchBody({ input: { content: "do it" }, title: "do it", place: { mode: "runner" } }) }, startedAt: 0, transcript: [[{ type: "conversation", value: { id: 1 } }]] });

test("the two store errors the import tells apart cross the port as their own classes; any other keeps its name", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const { port1, port2 } = new MessageChannel();
  t.after(() => (port1.close(), port2.close()));
  serveStore(port1, store);
  const proxy = importStoreProxy(port2);
  // A session imported twice is one run's: the store throws StoreConstraint, which crosses the port as itself (the import's
  // dedup tells it apart from a busy store).
  await proxy.importRun(importInput("imp-a", "s-1"));
  await assert.rejects(proxy.importRun(importInput("imp-b", "s-1")), (error) => error instanceof StoreConstraint);
  // A busy store and any other error, thrown by a stand-in the way the server would: StoreBusy as itself, the rest as an
  // Error that keeps the thrown name.
  const { port1: a, port2: b } = new MessageChannel();
  t.after(() => (a.close(), b.close()));
  serveStore(a, { flush: async () => { throw new StoreBusy("the database stayed locked"); }, agents: { get: async () => { throw Object.assign(new Error("gone"), { name: "StoreLaunchMissing" }); } } });
  const stand = importStoreProxy(b);
  await assert.rejects(stand.flush(), (error) => error instanceof StoreBusy && error.message === "the database stayed locked");
  await assert.rejects(stand.agents.get("x"), (error) => !(error instanceof StoreBusy) && error.name === "StoreLaunchMissing" && error.message === "gone");
});

test("the import writes its runs one at a time over the port, each in one commit; a worker lost between two leaves the committed runs whole and no partial next", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  const { port1, port2 } = new MessageChannel();
  t.after(() => (port1.close(), port2.close()));
  // The order the store serves importRun: the next one reaches it only after the last has been answered.
  const served = [];
  port1.on("message", (message) => void (async () => {
    if (typeof message === "object" && message !== null && "req" in message && message.path[0] === "importRun") served.push(message.args[0].id);
    port1.postMessage(await answerStoreCall(store, ctx, message));
  })());
  const proxy = importStoreProxy(port2);
  // Two runs as runImport writes them: each awaited before the next, so one is in flight at a time.
  await proxy.importRun(importInput("run-a", "s-a"));
  await proxy.importRun(importInput("run-b", "s-b"));
  assert.deepEqual(served, ["run-a", "run-b"], "one run in flight at a time, in order");
  assert.deepEqual((await listRuns(store, {}, ctx)).map((row) => row.id).sort(), ["run-a", "run-b"]);
  // The worker is lost (its port closes) before a third run is sent: the two already committed stay whole, and nothing of a
  // next run is half-written, since importRun is one commit.
  port1.close();
  port2.close();
  assert.deepEqual((await listRuns(store, {}, ctx)).map((row) => row.id).sort(), ["run-a", "run-b"], "the committed runs are whole; no partial next run");
});

test("the owner's yes outlives a stop: the next start goes on with the import, and clears it once done", { timeout: 60_000 }, async (t) => {
  const { sessionsHome } = await machine(t);
  const data = join(await scratch(t), "agents");
  mkdirSync(data, { recursive: true });
  // As a server stopped mid-import leaves it.
  writeFileSync(join(data, ".import-at-setup"), "", { mode: 0o600 });
  const server = await startServe({ data, port: 0, faux: FAUX, drainTimeout: "5s", accounts: true, openSetup: true, sessionsHome });
  t.after(() => server.close());
  for (const deadline = Date.now() + 30_000; existsSync(join(data, ".import-at-setup")) && Date.now() < deadline; ) await sleep(100);
  assert.equal(existsSync(join(data, ".import-at-setup")), false, "cleared once the import ended");
  assert.deepEqual((await runsOf(data)).map((r) => r.importedFrom.source).sort(), ["claude-code", "codex"]);
});

test("a server closed during the import at setup stops it between sessions and waits for it: nothing writes the store after close", { timeout: 60_000 }, async (t) => {
  const root = await scratch(t);
  const home = join(root, "home");
  const site = join(home, "code", "acme-site");
  mkdirSync(site, { recursive: true });
  for (let n = 1; n <= 40; n++) claudeSession(home, site, n, { prompt: `Task ${n}.` });
  const data = join(root, "agents");
  const server = await startServe({ data, port: 0, faux: FAUX, drainTimeout: "5s", accounts: true, openSetup: true, sessionsHome: { home, temp: join(root, "tmp") } });
  let closed = false;
  t.after(() => (closed ? undefined : server.close()));
  const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD, import: true } });
  assert.equal(made.status, 201, made.text);
  await server.close();
  closed = true;
  const count = async () => (await runsOf(data)).length;
  const atClose = await count();
  await sleep(1_500);
  assert.equal(await count(), atClose, "no run written after close");
  assert.equal(existsSync(join(data, ".import-at-setup")), atClose < 40, "the yes is kept while the import is unfinished");
  // Waited for, not ended: the stopped import answered what it took, and the yes keeps it (setup wrote it empty).
  if (atClose < 40) assert.equal(JSON.parse(readFileSync(join(data, ".import-at-setup"), "utf8") || "{}").runs, atClose, "the import stopped between sessions and said so");
});

test("a setup with the box ticked still being answered when the server closes starts no import after close: the yes waits for the next start", { timeout: 60_000 }, async (t) => {
  const { sessionsHome } = await machine(t);
  const data = join(await scratch(t), "agents");
  const server = await startServe({ data, port: 0, faux: FAUX, drainTimeout: "5s", accounts: true, openSetup: true, sessionsHome });
  // Close begins as the request is in, most often while it hashes the password; its handler goes on after its
  // connection is cut. Whichever way it fell, nothing writes the store after close.
  const asked = call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD, import: true } }).catch(() => undefined);
  await sleep(10);
  await server.close();
  await asked;
  await sleep(2_000);
  assert.equal(await agentsIn(data), 0, "no agent written after close");
  // Setup took the yes (the password is set) exactly when it is kept for the next start.
  const owner = join(data, "owner.json");
  const set = existsSync(owner) && JSON.parse(readFileSync(owner, "utf8")).password !== undefined;
  assert.equal(existsSync(join(data, ".import-at-setup")), set, set ? "the owner's yes is kept for the next start" : "no yes was taken");
});

test("a server that fails to listen takes up no import and starts no count: it has no close to stop them", { timeout: 60_000 }, async (t) => {
  const { sessionsHome } = await machine(t);
  const data = join(await scratch(t), "agents");
  mkdirSync(data, { recursive: true });
  // The owner's yes from a server stopped mid-import, and a port another process holds.
  writeFileSync(join(data, ".import-at-setup"), "", { mode: 0o600 });
  const { createServer } = await import("node:net");
  const taken = createServer();
  await new Promise((done) => taken.listen(0, "127.0.0.1", done));
  t.after(() => taken.close());
  await assert.rejects(startServe({ data, port: taken.address().port, faux: FAUX, drainTimeout: "5s", accounts: true, openSetup: true, countSessions: true, sessionsHome }), /EADDRINUSE/);
  await sleep(3_000);
  assert.equal(await agentsIn(data), 0, "nothing imported by a server that never started");
  assert.ok(existsSync(join(data, ".import-at-setup")), "the yes is kept for a start that listens");
});

test("under its launcher (node started from a string), setup counts this machine's sessions and imports them, and the worker prints nothing", { timeout: 90_000 }, async (t) => {
  const root = await scratch(t);
  const home = join(root, "home");
  const site = join(home, "code", "acme-site");
  mkdirSync(site, { recursive: true });
  claudeSession(home, site, 1);
  codexSession(home, site, 2);
  piSession(home, site, 3);
  // Its own temp directory, apart from the home: a project under the temp directory is left out.
  const [data, config, temp] = [join(root, "agents"), join(root, "config"), join(root, "tmp")];
  mkdirSync(temp, { recursive: true });
  const { AGENTRUN_PUBLIC_URL: _, RENDER_EXTERNAL_URL: __, AGENTRUN_TOKEN: ___, ...inherited } = process.env;
  const child = spawn(LAUNCHER, ["--data", data, "--port", "0"], { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...inherited, HOME: home, TMPDIR: temp, XDG_CONFIG_HOME: config } });
  // Its group is signalled only while it is alive: once it has exited, the group's number may be another's.
  let alive = true;
  const exited = new Promise((resolve) => child.once("exit", () => resolve((alive = false))));
  t.after(async () => {
    if (alive) process.kill(-child.pid, "SIGTERM");
    await exited;
  });
  let [out, err] = ["", ""];
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  for (const deadline = Date.now() + 30_000; !/AGENTRUN_BASE_URL=http:\/\/[^:]+:(\d+)/.test(out); ) {
    assert.ok(Date.now() < deadline, `the server started: ${out}${err}`);
    await sleep(50);
  }
  const port = Number(/AGENTRUN_BASE_URL=http:\/\/[^:]+:(\d+)/.exec(out)[1]);
  const read = () => call(port, { path: "/v2/setup/import", headers: { "sec-fetch-site": "same-origin" } });
  let found = await read();
  for (const deadline = Date.now() + 30_000; found.status === 202 && Date.now() < deadline; ) (await sleep(100), (found = await read()));
  assert.deepEqual([found.status, counts(found.json)], [200, { projects: 1, sessions: 3 }], err);
  const made = await call(port, { method: "POST", path: "/v2/setup", headers: { ...json, origin: `http://127.0.0.1:${port}` }, body: { password: PASSWORD, import: true } });
  assert.deepEqual([made.status, made.json], [201, { signed_in: true, importing: true }], made.text);
  const state = async () => (await call(port, { path: "/v2/setup/import", headers: { cookie: cookieOf(made) } })).json;
  for (const deadline = Date.now() + 30_000; (await state()).state === "running" && Date.now() < deadline; ) await sleep(100);
  assert.deepEqual(await state(), { state: "done", agents: 1, runs: 3, skipped: 0 }, err);
  // The one line a first start says: where it made the seal key (seal-key.ts), only its path. The runner's computer
  // janitor speaks of this host's Docker (no Docker, or no computer daemon built), never of the worker: not counted.
  const host = /^agentrun-serve runner: the computer janitor could not sweep \S+ computers: /;
  const others = err.split("\n").filter((line) => line && !/^agentrun-serve: made a new seal key at \S+ \(0600\), beside the store/.test(line) && !host.test(line));
  assert.deepEqual(others, [], "no other line on stderr: no refused worker, no node:sqlite warning");
});

test("a server whose process runs with flags a worker may not take (as a test runner's child does on Node 24) still counts and imports: its worker inherits what Node passes on", { timeout: 90_000 }, async (t) => {
  const root = await scratch(t);
  const home = join(root, "home");
  const site = join(home, "code", "acme-site");
  mkdirSync(site, { recursive: true });
  claudeSession(home, site, 1);
  codexSession(home, site, 2);
  const script = join(root, "serve.mjs");
  writeFileSync(
    script,
    `import { startServe } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
const serve = await startServe({ data: ${JSON.stringify(join(root, "agents"))}, port: 0, faux: ${JSON.stringify(FAUX)}, accounts: true, openSetup: true, sessionsHome: { home: ${JSON.stringify(home)}, temp: ${JSON.stringify(join(root, "tmp"))} } });
console.log(\`port \${serve.port}\`);
process.on("SIGTERM", () => void serve.close().then(() => process.exit(0)));
`,
  );
  // --stack-trace-limit is a V8 flag: given to a worker by name, Node refuses the worker.
  const child = spawn(process.execPath, ["--stack-trace-limit=10", script], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => (child.kill("SIGTERM"), await exited));
  let [out, err] = ["", ""];
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  for (const deadline = Date.now() + 30_000; !/port (\d+)/.test(out); ) {
    assert.ok(Date.now() < deadline, `the server started: ${out}${err}`);
    await sleep(50);
  }
  const port = Number(/port (\d+)/.exec(out)[1]);
  const read = () => call(port, { path: "/v2/setup/import", headers: { "sec-fetch-site": "same-origin" } });
  let found = await read();
  for (const deadline = Date.now() + 30_000; found.status === 202 && Date.now() < deadline; ) (await sleep(100), (found = await read()));
  assert.deepEqual([found.status, counts(found.json)], [200, { projects: 1, sessions: 2 }], err);
  const made = await call(port, { method: "POST", path: "/v2/setup", headers: { ...json, origin: `http://127.0.0.1:${port}` }, body: { password: PASSWORD, import: true } });
  assert.deepEqual([made.status, made.json], [201, { signed_in: true, importing: true }], made.text);
  const state = async () => (await call(port, { path: "/v2/setup/import", headers: { cookie: cookieOf(made) } })).json;
  for (const deadline = Date.now() + 30_000; (await state()).state === "running" && Date.now() < deadline; ) await sleep(100);
  assert.deepEqual(await state(), { state: "done", agents: 1, runs: 2, skipped: 0 }, err);
});

/** Every file under `dir` that holds `value`, by its path under `dir`. */
const holding = (dir, value) => {
  const found = [];
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (readFileSync(path).includes(value)) found.push(path.slice(dir.length + 1));
    }
  };
  walk(dir);
  return found;
};

test("setup's count of a big home reads none of its sessions for keys: it answers, and the server stopped after it exits", { timeout: 120_000 }, async (t) => {
  const root = await scratch(t);
  const home = join(root, "home");
  const site = join(home, "code", "big");
  mkdirSync(site, { recursive: true });
  claudeSession(home, site, 1);
  // One subagent's file of about 20 MB under 5,000 names (hard links: 20 MB on disk). A count that reads the sessions for
  // keys reads every name, about 100 GB, for minutes; a count's listing reads none of them.
  const notes = Array.from({ length: 400_000 }, (_, i) => `line ${i} of the subagent's notes, read and kept`).join("\n");
  const first = claudeSubagent(home, site, 1, 1, { answer: notes });
  for (let k = 2; k <= 5_000; k++) linkSync(first, join(dirname(first), `agent-a${k}.jsonl`));
  const [data, config, temp] = [join(root, "agents"), join(root, "config"), join(root, "tmp")];
  mkdirSync(temp, { recursive: true });
  // The server's own drain window, set short.
  const [DRAIN, DRAIN_MS] = ["2s", 2_000];
  const { AGENTRUN_PUBLIC_URL: _, RENDER_EXTERNAL_URL: __, AGENTRUN_TOKEN: ___, ...inherited } = process.env;
  const child = spawn(LAUNCHER, ["--data", data, "--port", "0", "--drain-timeout", DRAIN], { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...inherited, HOME: home, TMPDIR: temp, XDG_CONFIG_HOME: config } });
  // Its group is signalled only while it is alive: once it has exited, the group's number may be another's.
  let alive = true;
  const exited = new Promise((resolve) => child.once("exit", () => resolve((alive = false))));
  t.after(async () => {
    if (alive) process.kill(-child.pid, "SIGKILL");
    await exited;
  });
  let [out, err] = ["", ""];
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  for (const deadline = Date.now() + 30_000; !/AGENTRUN_BASE_URL=http:\/\/[^:]+:(\d+)/.test(out); ) {
    assert.ok(Date.now() < deadline, `the server started: ${out}${err}`);
    await sleep(50);
  }
  const port = Number(/AGENTRUN_BASE_URL=http:\/\/[^:]+:(\d+)/.exec(out)[1]);
  // A server the CLI starts with no owner counts as it starts: a listing answers in moments, a scan would still be reading.
  const read = () => call(port, { path: "/v2/setup/import", headers: { "sec-fetch-site": "same-origin" } });
  let found = await read();
  for (const deadline = Date.now() + 30_000; found.status === 202 && Date.now() < deadline; ) (await sleep(100), (found = await read()));
  assert.deepEqual([found.status, counts(found.json)], [200, { projects: 1, sessions: 1 }], `the count read no subagent's file: ${err}`);
  const stopped = Date.now();
  if (alive) process.kill(-child.pid, "SIGTERM");
  // Unreferenced: the bound holds no exited test's process open.
  const outcome = await Promise.race([exited.then(() => "exited"), sleep(DRAIN_MS + 10_000, "still running", { ref: false })]);
  assert.equal(outcome, "exited", `${Date.now() - stopped} ms after SIGTERM with a ${DRAIN} drain window`);
});

test("a server stopped while setup still lists a home's session files exits at once: the count, which writes nothing, is ended, not waited for", { timeout: 120_000 }, async (t) => {
  const root = await scratch(t);
  const home = join(root, "home");
  const site = join(home, "code", "many");
  mkdirSync(site, { recursive: true });
  claudeSession(home, site, 1);
  // 120,000 empty session files: a count lists and stats every one before it reads any, for seconds.
  const many = join(home, ".claude", "projects", "-many");
  mkdirSync(many, { recursive: true });
  for (let k = 0; k < 120_000; k++) writeFileSync(join(many, `${k}.jsonl`), "");
  const [data, config, temp] = [join(root, "agents"), join(root, "config"), join(root, "tmp")];
  mkdirSync(temp, { recursive: true });
  const { AGENTRUN_PUBLIC_URL: _, RENDER_EXTERNAL_URL: __, AGENTRUN_TOKEN: ___, ...inherited } = process.env;
  const child = spawn(LAUNCHER, ["--data", data, "--port", "0"], { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...inherited, HOME: home, TMPDIR: temp, XDG_CONFIG_HOME: config } });
  // Its group is signalled only while it is alive: once it has exited, the group's number may be another's.
  let alive = true;
  const exited = new Promise((resolve) => child.once("exit", () => resolve((alive = false))));
  // stderr is whole only at "close" (after "exit", once its stdio has drained).
  const closed = new Promise((resolve) => child.once("close", resolve));
  t.after(async () => {
    if (alive) process.kill(-child.pid, "SIGKILL");
    await exited;
  });
  let [out, err] = ["", ""];
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  for (const deadline = Date.now() + 30_000; !/AGENTRUN_BASE_URL=http:\/\/[^:]+:(\d+)/.test(out); ) {
    assert.ok(Date.now() < deadline, `the server started: ${out}${err}`);
    await sleep(50);
  }
  const port = Number(/AGENTRUN_BASE_URL=http:\/\/[^:]+:(\d+)/.exec(out)[1]);
  // A server the CLI starts with no owner counts as it starts: stopped while that count still lists.
  const read = await call(port, { path: "/v2/setup/import", headers: { "sec-fetch-site": "same-origin" } });
  assert.deepEqual([read.status, read.json], [202, { counting: true }], read.text);
  const stopped = Date.now();
  if (alive) process.kill(-child.pid, "SIGTERM");
  // Unreferenced: the bound holds no exited test's process open.
  const outcome = await Promise.race([exited.then(() => "exited"), sleep(5_000, "still running", { ref: false })]);
  assert.equal(outcome, "exited", `${Date.now() - stopped} ms after SIGTERM, the count still listing`);
  await closed;
  assert.doesNotMatch(err, /the count of this machine's sessions failed/, "an ended count is no failed one");
});

test("under its launcher, setup's import cuts each of the server's own secrets out of everything it writes: a session's text, the project's instructions and its skills", { timeout: 90_000 }, async (t) => {
  // A value of its own for every name the launcher protects (its SECRETS line), each handed over its pipe: no environment
  // of the server's has one. The seal key is one a server takes: 32 bytes in base64. All but the store's URL, which the
  // server opens its store from (a value that is no store is refused at start): its password's custody is
  // secret-custody.test.mjs's; and the secret hook's, whose custody is there too. The token list's is one id:secret entry, the only form the server takes. Each value is told
  // apart by its random part, not its name, and is as long as a provider's real key (109 characters, about an Anthropic
  // key's): with every name set, several times the page a pipe holds unread. The launch hook's secret is a whsec_ one, as
  // the server takes it, with the hook's URL beside it (a secret alone is refused at start). The relay signing key's is an Ed25519 PEM led by its random part, the only key the server signs with.
  const names = /^SECRETS='([A-Z0-9_ ]+)'$/m.exec(readFileSync(LAUNCHER, "utf8"))[1].split(" ").filter((name) => name && name !== "AGENTRUN_STORE_URL" && name !== "AGENTRUN_SECRET_HOOK_SECRET");
  const keys = Object.fromEntries(names.map((name) => [name, name === "AGENTRUN_SEAL_KEY" ? randomBytes(32).toString("base64") : name === "AGENTRUN_TOKENS" ? `import:not-a-secret-${randomBytes(48).toString("hex")}` : name === "AGENTRUN_LAUNCH_HOOK_SECRET" || name === "AGENTRUN_EMAIL_HOOK_SECRET" || name === "AGENTRUN_WEBHOOK_SECRET" ? `whsec_${randomBytes(48).toString("base64")}` : name === "AGENTRUN_RELAY_SIGNING_KEY" ? relaySigningCanary(`not-a-secret-${randomBytes(48).toString("hex")}`) : `not-a-secret-${randomBytes(48).toString("hex")}`]));
  const KEY = Object.values(keys).join(" ");
  const root = await scratch(t);
  const home = join(root, "home");
  const site = join(home, "code", "acme-site");
  mkdirSync(join(site, ".claude", "skills", "deploy"), { recursive: true });
  writeFileSync(join(site, "CLAUDE.md"), `Deploy with ${KEY}.\n`);
  writeFileSync(join(site, ".claude", "skills", "deploy", "SKILL.md"), `---\nname: deploy\n---\nThe key is ${KEY}.\n`);
  claudeSession(home, site, 1, { output: `README.md (env ${KEY})`, env: { OPENAI_API_KEY: KEY } });
  const [data, config, temp] = [join(root, "agents"), join(root, "config"), join(root, "tmp")];
  mkdirSync(temp, { recursive: true });
  const { AGENTRUN_PUBLIC_URL: _, RENDER_EXTERNAL_URL: __, AGENTRUN_TOKEN: ___, ...inherited } = process.env;
  const child = spawn(LAUNCHER, ["--data", data, "--port", "0"], { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...inherited, HOME: home, TMPDIR: temp, XDG_CONFIG_HOME: config, ...LAUNCH_HOOK_URL, ...EMAIL_HOOK_URL, ...WEBHOOK_URL, ...keys } });
  // Its group is signalled only while it is alive: once it has exited, the group's number may be another's.
  let alive = true;
  const exited = new Promise((resolve) => child.once("exit", () => resolve((alive = false))));
  t.after(async () => {
    if (alive) process.kill(-child.pid, "SIGTERM");
    await exited;
  });
  let [out, err] = ["", ""];
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  for (const deadline = Date.now() + 30_000; !/AGENTRUN_BASE_URL=http:\/\/[^:]+:(\d+)/.test(out); ) {
    assert.ok(Date.now() < deadline, `the server started: ${out}${err}`);
    await sleep(50);
  }
  const port = Number(/AGENTRUN_BASE_URL=http:\/\/[^:]+:(\d+)/.exec(out)[1]);
  const made = await call(port, { method: "POST", path: "/v2/setup", headers: { ...json, origin: `http://127.0.0.1:${port}` }, body: { password: PASSWORD, import: true } });
  assert.deepEqual([made.status, made.json], [201, { signed_in: true, importing: true }], made.text);
  const state = async () => (await call(port, { path: "/v2/setup/import", headers: { cookie: cookieOf(made) } })).json;
  for (const deadline = Date.now() + 30_000; (await state()).state === "running" && Date.now() < deadline; ) await sleep(100);
  assert.deepEqual(await state(), { state: "done", agents: 1, runs: 1, skipped: 0 }, err);
  for (const [name, value] of Object.entries(keys)) assert.deepEqual(holding(data, value), [], `no file under the data directory holds ${name}'s value`);
});

test("setup's import cuts the secrets this server made and keeps, pasted into a session: its webhook signing secret, its token and its sign-in sessions' secret", { timeout: 90_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, ["AGENTRUN_SEAL_KEY"]);
  const root = await scratch(t);
  const data = join(root, "agents");
  // An earlier start, before accounts: its webhook set, its secret shown once.
  const first = await startServe({ data, port: 0, faux: FAUX, drainTimeout: "5s" });
  let firstOpen = true;
  t.after(() => firstOpen && first.close());
  const api = client(first.baseUrl, first.token);
  const set = await api("PUT", "/settings/webhook", { url: "https://hooks.example/hook" });
  assert.equal(set.status, 201, JSON.stringify(set.body));
  await first.close();
  firstOpen = false;
  // This start sets the owner, and with it the sign-in sessions' secret; the sessions are written before the box is ticked.
  const home = join(root, "home");
  const site = join(home, "code", "hooks");
  mkdirSync(site, { recursive: true });
  claudeSession(home, site, 1);
  const server = await serve(t, { data, accounts: true, openSetup: true, sessionsHome: { home, temp: join(root, "tmp") } });
  const own = {
    webhook: set.body.signing_secret,
    token: server.token,
    session: readFileSync(join(data, ".session-secret"), "utf8").trim(),
  };
  for (const [name, value] of Object.entries(own)) assert.ok(typeof value === "string" && value.length >= 32, `${name}: ${typeof value}`);
  claudeSession(home, site, 2, { prompt: `The webhook's secret is ${own.webhook}, check the receiver.`, output: `token ${own.token}` });
  codexSession(home, site, 3, { prompt: `The session secret is ${own.session}.` });
  const kept = new Map(Object.entries(own).map(([name, value]) => [name, holding(data, value)]));
  const ticked = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD, import: true } });
  assert.deepEqual([ticked.status, ticked.json], [201, { signed_in: true, importing: true }], ticked.text);
  const state = async () => (await call(server.port, { path: "/v2/setup/import", headers: { cookie: cookieOf(ticked) } })).json;
  for (const deadline = Date.now() + 30_000; (await state()).state === "running" && Date.now() < deadline; ) await sleep(100);
  assert.deepEqual(await state(), { state: "done", agents: 1, runs: 3, skipped: 0 });
  // Only the server's own files hold them, as before the import.
  for (const [name, value] of Object.entries(own)) assert.deepEqual(holding(data, value), kept.get(name), `${name}: no file the import wrote holds it`);
});

test("a key saved on the Tool keys page is cut out of everything setup's import writes, and so is the server's own key of the same name when it differs: a session's text and title, its subagent's file, and a session named after its file, kept under a redacted- id that the next start's import finds again", { timeout: 90_000 }, async (t) => {
  // Built here, so no scanner reads either as a credential.
  const saved = ["not-a-secret", "monid", randomBytes(8).toString("hex")].join("-");
  const own = ["not-a-secret", "monid-own", randomBytes(8).toString("hex")].join("-");
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, ["MONID_API_KEY"]);
  const root = await scratch(t);
  const home = join(root, "home");
  const site = join(home, "code", "acme-site");
  mkdirSync(site, { recursive: true });
  claudeSession(home, site, 1, { prompt: `Use ${saved} to list the files.`, output: `README.md (with ${saved}, then ${own})` });
  claudeSubagent(home, site, 1, 1, { answer: `It is ${saved}.` });
  // A session file whose records carry no session id, named with the key: the import names the session after its file.
  const unnamed = claudeSession(home, site, 2, { prompt: "Check the logs." });
  const lines = readFileSync(unnamed, "utf8").trimEnd().split("\n").map((line) => {
    const { sessionId: _, ...rest } = JSON.parse(line);
    return JSON.stringify(rest);
  });
  rmSync(unnamed);
  const named = join(dirname(unnamed), `${saved}.jsonl`);
  writeFileSync(named, `${lines.join("\n")}\n`);
  utimesSync(named, new Date(minute(10)), new Date(minute(10)));
  const data = join(root, "agents");
  const start = () => startServe({ data, port: 0, faux: FAUX, drainTimeout: "5s", accounts: true, openSetup: true, sessionsHome: { home, temp: join(root, "tmp") } });
  let server = await start();
  t.after(() => server.close());
  // On the switch a secret takes the owner's signed-in session, not the API token: set the owner (the box unticked, so no
  // import yet), then save the key on the Tool keys page under that session.
  const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD } });
  assert.deepEqual([made.status, made.json], [201, { signed_in: true }], made.text);
  const kept = await call(server.port, { method: "PUT", path: "/v2/settings/tool-keys/monid", headers: { ...page(server), cookie: cookieOf(made) }, body: { values: { MONID_API_KEY: saved } } });
  assert.equal(kept.status, 204, kept.text);
  // The server starts again with a MONID_API_KEY of its own, a different value: the saved one stays in the store. The owner's
  // yes (as a setup stopped mid-import leaves it) drives the import at the next start, with the key already saved.
  await server.close();
  process.env.MONID_API_KEY = own;
  writeFileSync(join(data, ".import-at-setup"), "", { mode: 0o600 });
  server = await start();
  for (const deadline = Date.now() + 30_000; existsSync(join(data, ".import-at-setup")) && Date.now() < deadline; ) await sleep(100);
  assert.equal(existsSync(join(data, ".import-at-setup")), false, "the import ran at the next start");
  assert.equal((await runsOf(data)).length, 2, "both sessions imported");
  const nowhere = (when) => {
    const names = [];
    const walk = (at) => {
      for (const name of readdirSync(at)) {
        names.push(name);
        if (statSync(join(at, name)).isDirectory()) walk(join(at, name));
      }
    };
    walk(data);
    for (const [which, value] of [["the saved key", saved], ["the server's own", own]]) assert.deepEqual([holding(data, value), names.filter((name) => name.includes(value))], [[], []], `${when}: no file under the data directory holds ${which}, or is named after it`);
  };
  nowhere("the first import");
  // The new store keeps the transcript in its one file: the redacted id is written there, not under a per-run disk folder.
  assert.ok(holding(data, "[redacted]").length > 0, "[redacted] where it was");
  const sessions = async () => (await runsOf(data)).map((run) => run.importedFrom.session).sort();
  const first = await sessions();
  assert.equal(first.filter((id) => /^redacted-[0-9a-f]{16}$/.test(id)).length, 1, "the session named after its file, under its id as kept");
  // The file named with the key grows by a turn; setup's import, gone on with at the next start, finds the run the first
  // made of it under the id as kept: no second run of it.
  const last = JSON.parse(lines.at(-1));
  appendFileSync(named, `${JSON.stringify({ ...last, type: "user", uuid: "u9-2", parentUuid: last.uuid ?? null, timestamp: minute(9), message: { role: "user", content: "One more thing." } })}\n`);
  utimesSync(named, new Date(minute(20)), new Date(minute(20)));
  await server.close();
  writeFileSync(join(data, ".import-at-setup"), "", { mode: 0o600 });
  server = await start();
  for (const deadline = Date.now() + 30_000; existsSync(join(data, ".import-at-setup")) && Date.now() < deadline; ) await sleep(100);
  assert.equal(existsSync(join(data, ".import-at-setup")), false, "the next start's import ended");
  assert.deepEqual(await sessions(), first, "no run made twice");
  nowhere("the next start's import");
});

test("setup counts sessions as the import takes them: a thread resumed in a second file of the same id is one session", { timeout: 60_000 }, async (t) => {
  const root = await scratch(t);
  const home = join(root, "home");
  const site = join(home, "code", "acme-site");
  mkdirSync(site, { recursive: true });
  claudeSession(home, site, 1);
  const first = codexSession(home, site, 2);
  // The thread resumed in a file of its own under the same id.
  const resumed = codexSession(home, site, 3);
  const records = readFileSync(resumed, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)).map((r) => (r.type === "session_meta" ? { ...r, payload: { ...r.payload, id: JSON.parse(readFileSync(first, "utf8").split("\n")[0]).payload.id } } : r));
  writeFileSync(resumed, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  const old = new Date(Date.now() - 60 * 60_000);
  for (const file of [first, resumed]) utimesSync(file, old, old);
  const server = await serve(t, { accounts: true, openSetup: true, sessionsHome: { home, temp: join(root, "tmp") } });
  const read = () => call(server.port, { path: "/v2/setup/import", headers: { "sec-fetch-site": "same-origin" } });
  let found = await read();
  for (const deadline = Date.now() + 30_000; found.status === 202 && Date.now() < deadline; ) (await sleep(100), (found = await read()));
  assert.deepEqual([found.status, counts(found.json)], [200, { projects: 1, sessions: 2 }], "the Claude Code session and the thread, not its two files");
});

test("a setup with the box ticked that cannot keep the owner's yes sets no owner: it fails whole, and a retry sets the owner and imports", { timeout: 60_000 }, async (t) => {
  const server = await serve(t, { accounts: true, openSetup: true, ...(await machine(t)) });
  // A directory where the yes is kept: writing it fails.
  const yes = join(server.data, ".import-at-setup");
  mkdirSync(yes);
  const failed = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD, import: true } });
  assert.ok(failed.status >= 500, `${failed.status} ${failed.text}`);
  const session = await call(server.port, { path: "/v2/auth/session", headers: page(server) });
  assert.equal(session.json.password_set, false, "no owner was set");
  rmSync(yes, { recursive: true });
  const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD, import: true } });
  assert.deepEqual([made.status, made.json], [201, { signed_in: true, importing: true }], made.text);
  const state = async () => (await call(server.port, { path: "/v2/setup/import", headers: { cookie: cookieOf(made) } })).json;
  for (const deadline = Date.now() + 30_000; (await state()).state === "running" && Date.now() < deadline; ) await sleep(100);
  assert.deepEqual(await state(), { state: "done", agents: 1, runs: 2, skipped: 0 });
});

test("an import at setup stopped part way and gone on with at the next start says what the whole import took", { timeout: 90_000 }, async (t) => {
  const root = await scratch(t);
  const home = join(root, "home");
  const site = join(home, "code", "acme-site");
  mkdirSync(site, { recursive: true });
  for (let n = 1; n <= 60; n++) claudeSession(home, site, n, { prompt: `Task ${n}.` });
  const data = join(root, "agents");
  const options = { data, port: 0, faux: FAUX, drainTimeout: "5s", accounts: true, openSetup: true, sessionsHome: { home, temp: join(root, "tmp") } };
  const runs = async () => (await runsOf(data)).length;
  const first = await startServe(options);
  const made = await call(first.port, { method: "POST", path: "/v2/setup", headers: page(first), body: { password: PASSWORD, import: true } });
  assert.equal(made.status, 201, made.text);
  // Stopped once some sessions are in, not all.
  for (const deadline = Date.now() + 30_000; (await runs()) === 0 && Date.now() < deadline; ) await sleep(20);
  await first.close();
  const before = await runs();
  assert.ok(before > 0 && before < 60, `stopped part way: ${before} of 60 in`);
  const second = await startServe(options);
  t.after(() => second.close());
  const signedIn = await call(second.port, { method: "POST", path: "/v2/auth/sign-in", headers: page(second), body: { password: PASSWORD } });
  assert.equal(signedIn.status, 200, signedIn.text);
  const state = async () => (await call(second.port, { path: "/v2/setup/import", headers: { cookie: cookieOf(signedIn) } })).json;
  for (const deadline = Date.now() + 60_000; (await state())?.state !== "done" && Date.now() < deadline; ) await sleep(100);
  assert.deepEqual(await state(), { state: "done", agents: 1, runs: 60, skipped: 0 }, "every session, the first start's part included");
});

test("the offer names each project to choose from, and a setup that names one imports that project alone", { timeout: 60_000 }, async (t) => {
  const { site, billing, sessionsHome } = await twoProjects(t);
  const server = await serve(t, { accounts: true, openSetup: true, sessionsHome });
  const found = await offerOf(server);
  assert.deepEqual(counts(found.json), { projects: 2, sessions: 3 });
  const byName = Object.fromEntries(found.json.candidates.map((c) => [c.name, c]));
  assert.deepEqual(found.json.candidates.map((c) => c.name).sort(), ["acme-site", "billing-api"]);
  assert.deepEqual({ ...byName["acme-site"], last_active: null }, { id: agentIdOf(site), name: "acme-site", path: site, sessions: 2, sources: ["claude-code", "codex"], last_active: null });
  assert.deepEqual({ ...byName["billing-api"], last_active: null }, { id: agentIdOf(billing), name: "billing-api", path: billing, sessions: 1, sources: ["claude-code"], last_active: null });
  for (const candidate of found.json.candidates) assert.ok(Number.isFinite(Date.parse(candidate.last_active)), `when its latest session ended: ${candidate.last_active}`);
  const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD, import: [agentIdOf(billing)] } });
  assert.deepEqual([made.status, made.json], [201, { signed_in: true, importing: true }], made.text);
  const state = async () => (await call(server.port, { path: "/v2/setup/import", headers: { cookie: cookieOf(made) } })).json;
  for (const deadline = Date.now() + 30_000; (await state()).state === "running" && Date.now() < deadline; ) await sleep(100);
  assert.deepEqual(await state(), { state: "done", agents: 1, runs: 1, skipped: 0 });
  assert.deepEqual((await agentsOf(server.data)).map((a) => a.name), ["billing-api"], "nothing of the project not chosen");
  assert.equal((await runsOf(server.data)).length, 1);
});

test("a setup's import names project ids only, and a choice of none imports nothing", async (t) => {
  for (const [named, why] of [[["../acme-site"], "a path"], [[7], "a number"], [{ projects: [] }, "an object"], ["all", "a word"], [Array.from({ length: 501 }, (_, i) => `imp-${String(i).padStart(32, "0")}`), "more than the offer names"]]) {
    const server = await serve(t, { accounts: true, openSetup: true, ...(await machine(t)) });
    const refused = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD, import: named } });
    assert.equal(refused.status, 422, `${why}: ${refused.text}`);
    assert.equal(refused.json.error.fields[0].field, "import");
    assert.equal((await call(server.port, { path: "/v2/auth/session", headers: page(server) })).json.password_set, false, "no owner was set");
  }
  const server = await serve(t, { accounts: true, openSetup: true, ...(await machine(t)) });
  const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD, import: [] } });
  assert.deepEqual([made.status, made.json], [201, { signed_in: true }], made.text);
  await sleep(500);
  assert.equal(existsSync(join(server.data, ".import-at-setup")), false, "no yes was kept");
  assert.equal(await agentsIn(server.data), 0);
});

test("the owner's choice outlives a stop: the next start imports the projects chosen, and no other", { timeout: 60_000 }, async (t) => {
  const { billing, sessionsHome } = await twoProjects(t);
  const data = join(await scratch(t), "agents");
  mkdirSync(data, { recursive: true });
  // As a server stopped before its import began leaves it.
  writeFileSync(join(data, ".import-at-setup"), JSON.stringify({ projects: [agentIdOf(billing)] }), { mode: 0o600 });
  const server = await startServe({ data, port: 0, faux: FAUX, drainTimeout: "5s", accounts: true, openSetup: true, sessionsHome });
  t.after(() => server.close());
  for (const deadline = Date.now() + 30_000; existsSync(join(data, ".import-at-setup")) && Date.now() < deadline; ) await sleep(100);
  assert.equal(existsSync(join(data, ".import-at-setup")), false, "cleared once the import ended");
  assert.deepEqual((await agentsOf(data)).map((a) => a.name), ["billing-api"]);
});

test("an import that three starts began and none ended is given up: the next start does not take it up, and says so to the owner", { timeout: 60_000 }, async (t) => {
  const { sessionsHome } = await machine(t);
  const data = join(await scratch(t), "agents");
  mkdirSync(data, { recursive: true });
  // As three starts leave it when the server ended during each one's import: each counted before its worker ran.
  writeFileSync(join(data, ".import-at-setup"), JSON.stringify({ starts: 3 }), { mode: 0o600 });
  const server = await startServe({ data, port: 0, faux: FAUX, drainTimeout: "5s", accounts: true, openSetup: true, sessionsHome });
  t.after(() => server.close());
  for (const deadline = Date.now() + 30_000; existsSync(join(data, ".import-at-setup")) && Date.now() < deadline; ) await sleep(100);
  assert.equal(existsSync(join(data, ".import-at-setup")), false, "the yes is dropped");
  const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD } });
  assert.equal(made.status, 201, made.text);
  assert.deepEqual((await call(server.port, { path: "/v2/setup/import", headers: { cookie: cookieOf(made) } })).json, { state: "failed" });
  assert.equal(await agentsIn(data), 0, "nothing was imported");
});

test("a kept choice that cannot be read is never taken for every project: nothing is imported, and the owner is told it failed", { timeout: 120_000 }, async (t) => {
  for (const kept of ["{not json", JSON.stringify({ projects: "every" }), JSON.stringify({ projects: [1] }), "[]"]) {
    const { sessionsHome } = await machine(t);
    const data = join(await scratch(t), "agents");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, ".import-at-setup"), kept, { mode: 0o600 });
    const server = await startServe({ data, port: 0, faux: FAUX, drainTimeout: "5s", accounts: true, openSetup: true, sessionsHome });
    t.after(() => server.close());
    for (const deadline = Date.now() + 30_000; existsSync(join(data, ".import-at-setup")) && Date.now() < deadline; ) await sleep(100);
    assert.equal(existsSync(join(data, ".import-at-setup")), false, `${kept}: the yes is dropped`);
    const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: page(server), body: { password: PASSWORD } });
    assert.equal(made.status, 201, made.text);
    assert.deepEqual((await call(server.port, { path: "/v2/setup/import", headers: { cookie: cookieOf(made) } })).json, { state: "failed" }, kept);
    assert.equal(await agentsIn(data), 0, `${kept}: nothing was imported`);
  }
});

test("a start that begins the import is counted until it ends: two earlier starts that did not end it leave one more try, which imports", { timeout: 60_000 }, async (t) => {
  const { sessionsHome } = await machine(t);
  const data = join(await scratch(t), "agents");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, ".import-at-setup"), JSON.stringify({ starts: 2 }), { mode: 0o600 });
  const server = await startServe({ data, port: 0, faux: FAUX, drainTimeout: "5s", accounts: true, openSetup: true, sessionsHome });
  t.after(() => server.close());
  for (const deadline = Date.now() + 30_000; existsSync(join(data, ".import-at-setup")) && Date.now() < deadline; ) await sleep(100);
  assert.equal((await runsOf(data)).length, 2, "the third start's import ran");
});
