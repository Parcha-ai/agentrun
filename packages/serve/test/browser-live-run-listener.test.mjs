// A run's browser viewer on a runner that starts each claim in a process of its own (run-child-host.ts childLoops): the
// runner makes the viewer's listening socket and hands it to the run's process (fd 5, AGENTRUN_VIEWER_FD), and every
// hand-over of the claim names that socket's port and the runner's own host. The run's process says only which session's
// viewer is ready (its resource, tag, path id and token): a port or a host it names is never written, so the server never connects
// where the run's code points it (another service on the runner's loopback, another machine on its network).
//
// The run's process is a stand-in that serves its viewer's page on the socket it was handed and hands over a viewer at a
// canary's port, on loopback and on another host; the canary counts every connection the server makes to it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineDoc, Harness } from "@earendil-works/pi-durable";

const { openSqliteStore } = await import("../dist/store/index.js");
const { childLoops, heldFor } = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { launchBody } = await import("../dist/run-launch.js");
const { readLiveViewers, viewerAnswers, handoverAt } = await import("../dist/browser-live.js");
const { dialHost, liveReachOf, refusedHostWords } = await import("../dist/live-reach.js");

const SEAL_KEY = Buffer.alloc(32, 7);
const ID = "A".repeat(22);
const TOKEN = "B".repeat(43);
const CHANNEL = pathToFileURL(join(import.meta.dirname, "../dist/runner/run-channel.js")).href;

/** The run's process: on the socket its runner handed it (if any) it serves its viewer's page; then it hands over a
 *  viewer at the canary's port twice (on loopback, and on another host), writes what it saw, and waits for `done`. */
const STAND_IN = `import { writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { Socket } from "node:net";
const [channelUrl, out, done, canary, id, token] = process.argv.slice(2);
const { Channel } = await import(channelUrl);
const channel = new Channel(new Socket({ fd: 4, readable: true, writable: true }), { onClose: () => process.exit(0) });
// Its loop runs until the test is done with it.
channel.expose("loop", (method) => (method === "start" ? new Promise(() => {}) : undefined));
const said = process.env.AGENTRUN_VIEWER_FD;
let own = null;
if (said) {
  const server = createServer((req, res) => res.writeHead(req.url === "/v/" + id ? 200 : 404).end());
  await new Promise((resolve) => server.listen({ fd: Number(said) }, resolve));
  own = server.address().port;
}
const near = await channel.call("held", "liveViewerPut", [{ port: Number(canary), id, token, tag: "near", resourceId: "near" }]);
const far = await channel.call("held", "liveViewerPut", [{ port: Number(canary), host: "10.9.8.7", id, token, tag: "far", resourceId: "far" }]);
writeFileSync(out, JSON.stringify({ fd: said ?? null, own, near, far }));
setInterval(() => { if (existsSync(done)) process.exit(0); }, 20);
`;

async function browserSessions(store, claim, tags) {
  const inventory = defineDoc({ kind: "browser.inventory", version: 1, scope: "session", initial: () => ({ rows: {} }) });
  const sessions = defineDoc({ kind: "browser.sessions", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({ sessions: [] }) });
  const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  try {
    const { id } = await harness.root(ctx);
    await harness.commit(async (tx) => {
      const rows = (await tx.doc(inventory)).rows;
      const records = (await tx.doc(sessions, id)).sessions;
      for (const tag of tags) {
        rows[tag] = { tag, conversationId: id, resourceId: tag, state: "live" };
        records.push({ tag, resourceId: tag, state: "live" });
      }
    }, ctx);
  } finally {
    await harness.close(ctx);
  }
}

/** A loopback listener that counts the connections made to it. */
async function canary(t) {
  const seen = { count: 0 };
  const server = createServer((socket) => {
    seen.count += 1;
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { port: server.address().port, seen };
}

const until = async (done, what, ms = 30_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

test("a run's process that hands over a viewer at another service's port, or on another host, gets neither written: the row names the listener its runner made and handed it, the server connects there and never to the canary", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "live-run-listener-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  const stops = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: [] } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Do the task." }, title: "t", place: { mode: "runner" }, harness: "pi" }) });
  const target = await canary(t);
  const script = join(dir, "stand-in.mjs");
  const out = join(dir, "seen.json");
  const done = join(dir, "done");
  await writeFile(script, STAND_IN);
  const deps = { store, data: dir, sealKey: SEAL_KEY, env: {}, serverFacts: () => ({ runner: { placement: "beside" } }), computerForClaim: async () => assert.fail("the run names no computer") };
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, argv: [process.execPath, script, CHANNEL, out, done, String(target.port), ID, TOKEN] })({
    signal: new AbortController().signal, journal: (claim) => store.journal(claim), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
  });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await browserSessions(store, claim, ["near", "far"]);
  const ended = loop.start(claim).then(() => undefined, (error) => error);
  // Before the folder goes (the hooks run in the order they were added): the run's process ends, and its claim with it.
  stops.push(async () => {
    await writeFile(done, "");
    await ended;
  });
  const seen = JSON.parse(await until(() => readFile(out, "utf8").catch(() => undefined), "the run's process handed its viewers over"));

  // What the server reads and asks, as it does for GET /computer (server.ts answers): every row of the run.
  const rows = await readLiveViewers(store, SEAL_KEY, "run-1");
  const reach = liveReachOf({}, SEAL_KEY);
  for (const row of rows) await viewerAnswers(row, reach);
  assert.equal(target.seen.count, 0, `the server made no connection to the port the run's process named: ${JSON.stringify(rows.map(({ token: _token, ...row }) => row))}`);

  assert.equal(seen.fd, "5", "the run's process was handed its viewer's listening socket on fd 5");
  assert.equal(typeof seen.own, "number");
  assert.deepEqual([seen.near, seen.far], [true, true], "the hand-overs were taken, as ready viewers");
  assert.deepEqual(rows.map((row) => [row.tag, row.port, row.host ?? null]).sort(), [["far", seen.own, null], ["near", seen.own, null]], "each row names the runner's listener (on loopback), never the port or host the process named");
  assert.equal(await viewerAnswers(rows[0], reach), true, "the server reaches the run's viewer on the listener its runner handed it");
  assert.equal(target.seen.count, 0);
});

test("the runner writes no hand-over for a claim it made no viewer listener for, nor one whose path id or token is not a viewer's", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "live-run-listener-held-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: [] } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Do the task." }, title: "t", place: { mode: "runner" }, harness: "pi" }) });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await browserSessions(store, claim, ["s"]);
  const reads = (viewer) => ({ claim, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch: { input: { content: "x" } }, revision: { kind: "agentic", body: {} }, claimed: {}, login: undefined, ...(viewer ? { viewer } : {}) });
  const deps = { store, sealKey: SEAL_KEY, env: {}, data: dir };
  const none = heldFor(deps, reads(undefined), heldRedactor((text) => text), () => {}).held;
  assert.equal(await none.liveViewerPut({ port: 1234, id: ID, token: TOKEN, tag: "s", resourceId: "s" }), false, "no listener: nothing is handed over");
  const own = heldFor(deps, reads({ port: 40_001 }), heldRedactor((text) => text), () => {}).held;
  assert.equal(await own.liveViewerPut({ port: 1234, id: "not an id", token: TOKEN, tag: "s", resourceId: "s" }), false);
  assert.equal(await own.liveViewerPut({ port: 1234, id: ID, token: "short", tag: "s", resourceId: "s" }), false);
  assert.deepEqual(await readLiveViewers(store, SEAL_KEY, "run-1"), [], "nothing was written");
  assert.equal(await own.liveViewerPut({ port: 1234, host: "10.0.0.1", id: ID, token: TOKEN, tag: "s", resourceId: "s" }), true);
  assert.deepEqual((await readLiveViewers(store, SEAL_KEY, "run-1")).map((row) => [row.port, row.host ?? null]), [[40_001, null]], "the listener's port, on loopback");
  // On a runner on another host: the runner's live host, whatever the process names.
  assert.deepEqual(handoverAt({ port: 1, host: "10.0.0.1", id: ID, token: TOKEN, tag: "t" }, { port: 40_002, host: "runner-2.internal" }), { tag: "t", id: ID, token: TOKEN, port: 40_002, host: "runner-2.internal" });
});

test("the server dials loopback alone with no AGENTRUN_RUNNER_HOSTS, and a listed runner's host or block with it; any other host is refused in words, and nothing is dialled", () => {
  const refused = [];
  const bare = { ...liveReachOf({}, SEAL_KEY), refused: (host) => refused.push(host) };
  assert.equal(dialHost(undefined, bare), "127.0.0.1");
  assert.equal(dialHost("10.9.8.7", bare), undefined);
  const listed = { ...liveReachOf({ AGENTRUN_RUNNER_HOSTS: "runner-2.internal, 10.32.0.0/16" }, SEAL_KEY), refused: (host) => refused.push(host) };
  assert.equal(dialHost("runner-2.internal", listed), "runner-2.internal");
  assert.equal(dialHost("10.32.4.5", listed), "10.32.4.5");
  assert.equal(dialHost("10.33.0.1", listed), undefined);
  assert.deepEqual(refused, ["10.9.8.7", "10.33.0.1"]);
  assert.match(refusedHostWords("10.33.0.1"), /10\.33\.0\.1.*not one of AGENTRUN_RUNNER_HOSTS: nothing is dialled there/);
});
