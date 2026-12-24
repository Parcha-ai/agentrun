// Exercise the server's upgrade with a real run and a loopback session in place of the runner's CLI.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect } from "node:net";
import { buffer, text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { putAgentAttach } from "../dist/agent-attach.js";
import { openStore } from "../dist/store/index.js";
import { serve, withEnv } from "./support.mjs";

const token = () => randomBytes(32).toString("base64url");
const team = "org:team.one";

async function setup(t, { apiOnly = true, runWorkspace, pane = "codex" } = {}) {
  const key = randomBytes(32);
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_SEAL_KEY: key.toString("base64") });
  const scoped = token(), admin = token();
  let serverStore;
  const { store, url, port } = await serve(t, {
    runner: false, apiOnly, workspaceTokens: apiOnly ? ["scoped"] : [],
    tokens: [{ id: "admin", token: admin }, { id: "scoped", token: scoped }],
    openStore: async (options) => (serverStore = await openStore(options)),
  });
  await store.agents.create({ id: "agent", name: "Example", workspace: team }, { id: "rev", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "desk", agentId: "agent", revisionId: "rev", workspace: runWorkspace, pane: true }, { body: { pane } });
  const claim = await store.claim("desk", "runner", { leaseMs: 60_000 });

  async function handOver(held = claim) {
    const session = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(session, "listening");
    t.after(() => session.close());
    session.on("connection", (peer) => peer.on("message", (bytes) => peer.send(bytes)));
    assert.equal(await putAgentAttach(store, key, held, { cli: "codex", port: session.address().port, token: token() }), true);
    return session;
  }

  function dial(workspace, { bearer = scoped, run = "desk", cli = "codex" } = {}) {
    const headers = { authorization: `Bearer ${bearer}` };
    if (workspace !== undefined) headers["AgentRun-Workspace"] = workspace;
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${run}/attach/${cli}`, { headers, handshakeTimeout: 5_000 });
    t.after(() => ws.terminate());
    return ws;
  }
  return { store, serverStore, port, claim, admin, scoped, handOver, dial };
}

// Keep the entire refusal so another workspace's run and a missing one must look alike.
function refusal(ws) {
  return new Promise((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => reject(new Error("unexpected upgrade")));
    ws.once("unexpected-response", (_req, res) => {
      text(res).then((body) => resolve({ status: res.statusCode, headers: res.headers, body }), reject);
    });
  });
}

async function probe(ws) {
  await once(ws, "open");
  ws.close();
  await once(ws, "close");
}

test("a workspace token attaches to its agent's pane and exchanges frames", async (t) => {
  const { handOver, dial } = await setup(t);
  await handOver();
  const ws = dial(team);
  const [[response]] = await Promise.all([once(ws, "upgrade"), once(ws, "open")]);
  assert.equal(response.statusCode, 101);
  assert.equal(response.headers["agentrun-workspace"], undefined, "the session's handshake passes through unchanged");
  ws.send("hello");
  const [reply] = await once(ws, "message");
  assert.equal(reply.toString(), "hello");
  ws.close();
  await once(ws, "close");
});

test("a foreign and an unknown run give the same empty 403 and leave the pane parked", async (t) => {
  const { store, claim, dial } = await setup(t);
  await store.release(claim, { state: "parked" });
  const before = await store.runs.get("desk");
  assert.equal(before.state, "parked");
  assert.equal(before.wakeAt, null);
  const foreign = await refusal(dial("org:other"));
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body, "");
  assert.deepEqual(await refusal(dial("org:other", { run: "missing" })), foreign);
  assert.deepEqual(await store.runs.get("desk"), before);
  assert.deepEqual(await store.runs.claimable(), [], "a wake would make the run claimable even while still parked");
});

test("a foreign live pane and a missing run give identical 403 bytes without reading or forwarding a handover", async (t) => {
  const { serverStore, port, scoped, handOver, dial } = await setup(t);
  const session = await handOver();
  const connected = t.mock.fn();
  session.on("connection", connected);
  const launches = t.mock.method(serverStore.runs, "launch");
  const handovers = t.mock.method(serverStore.agentAttaches, "of");
  async function denied(run) {
    const socket = connect(port, "127.0.0.1");
    socket.setTimeout(5_000, () => socket.destroy(new Error("the refused upgrade did not close")));
    socket.write([
      `GET /v2/runs/${run}/attach/codex HTTP/1.1`, `Host: 127.0.0.1:${port}`,
      `Authorization: Bearer ${scoped}`, "AgentRun-Workspace: org:other", "Connection: Upgrade", "Upgrade: websocket",
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13", "", "",
    ].join("\r\n"));
    return buffer(socket);
  }
  const foreign = await denied("desk");
  assert.deepEqual(foreign, Buffer.from("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"));
  assert.deepEqual(await denied("missing"), foreign);
  assert.equal(launches.mock.callCount(), 0, "a refused upgrade must not read a launch");
  assert.equal(handovers.mock.callCount(), 0, "a refused upgrade must not read a live handover");
  assert.equal(connected.mock.callCount(), 0, "a refused upgrade must not reach the session");

  await probe(dial(team));
  // The server also builds a view of the run in the background, which reads its launch: count the attach route's reads.
  const byRoute = launches.mock.calls.filter(({ stack }) => /\/routes\/attach\.[jt]s/.test(stack.stack));
  assert.equal(byRoute.length, 1, "the authorized probe checks the pane kind");
  assert.equal(handovers.mock.callCount(), 1, "the authorized probe reads the live handover");
  assert.equal(connected.mock.callCount(), 1);
});

test("a scoped attach requires both a workspace and a pane launch on the run", async (t) => {
  const { store, dial } = await setup(t);
  await store.agents.create({ id: "other", name: "Other" }, { id: "rev-other", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "unscoped", agentId: "other", revisionId: "rev-other", pane: true }, { body: { pane: "codex" } });
  await store.runs.create({ id: "no-launch", agentId: "agent", revisionId: "rev" });
  await store.runs.create({ id: "no-pane", agentId: "agent", revisionId: "rev" }, { body: { input: { content: "Hello" } } });
  for (const run of ["unscoped", "no-launch", "no-pane"]) {
    assert.equal((await refusal(dial(team, { run }))).status, 403, run);
  }
});

test("only the matching CLI wakes a parked pane in the workspace", async (t) => {
  const { store, claim, handOver, dial } = await setup(t);
  await store.release(claim, { state: "parked" });
  // agy has no route. Claude Code's and pi's are a run's own TUI's, and a Codex pane takes neither: answered as a missing
  // run, as Codex's route answers a run that takes no Codex client. None wakes the pane.
  assert.equal((await refusal(dial(team, { cli: "agy" }))).status, 404, "agy");
  for (const cli of ["claude", "pi"]) assert.equal((await refusal(dial(team, { cli }))).status, 403, cli);
  assert.deepEqual(await store.runs.claimable(), []);
  const runner = async () => {
    for (const end = Date.now() + 5_000; Date.now() < end; await delay(25)) {
      const [woken] = await store.runs.claimMany("runner", 1, { leaseMs: 60_000 });
      if (woken) return handOver(woken);
    }
    assert.fail("the matching attach did not wake the pane");
  };
  await Promise.all([probe(dial(team)), runner()]);
});

test("a live Codex handover cannot override a saved launch for a retired CLI", async (t) => {
  const { handOver, dial } = await setup(t, { pane: "pi" });
  await handOver();
  assert.equal((await refusal(dial(team))).status, 403);
});

test("each reconnect after a successful probe checks the token and workspace again", async (t) => {
  const { handOver, dial } = await setup(t);
  await handOver();
  await probe(dial(team));
  assert.equal((await refusal(dial(team, { bearer: token() }))).status, 401);
  assert.equal((await refusal(dial())).status, 403);
  assert.equal((await refusal(dial("org:other"))).status, 403);
  await probe(dial(team));
});

test("an admin can attach unscoped, and naming a workspace uses the run's own workspace first", async (t) => {
  const { admin, handOver, dial } = await setup(t, { runWorkspace: "org:run" });
  await handOver();
  await probe(dial(undefined, { bearer: admin }));
  assert.equal((await refusal(dial(team, { bearer: admin }))).status, 403);
  await probe(dial("org:run", { bearer: admin }));
});

test("a server outside API-only mode refuses the workspace header even for a matching pane", async (t) => {
  const { admin, handOver, dial } = await setup(t, { apiOnly: false });
  await handOver();
  assert.equal((await refusal(dial(team, { bearer: admin }))).status, 403);
  await probe(dial(undefined, { bearer: admin }));
});
