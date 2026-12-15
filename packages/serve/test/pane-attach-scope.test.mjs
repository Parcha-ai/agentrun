// Exercise the server's upgrade with a real run and a loopback session in place of the runner's CLI.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { putAgentAttach } from "../dist/agent-attach.js";
import { serve, withEnv } from "./support.mjs";

const token = () => randomBytes(32).toString("base64url");
const team = "org:team.one";

async function setup(t, { apiOnly = true, runWorkspace } = {}) {
  const key = randomBytes(32);
  withEnv(t, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1", AGENTRUN_SEAL_KEY: key.toString("base64") });
  const scoped = token(), admin = token();
  const { store, url } = await serve(t, {
    runner: false, apiOnly, workspaceTokens: apiOnly ? ["scoped"] : [],
    tokens: [{ id: "admin", token: admin }, { id: "scoped", token: scoped }],
  });
  await store.agents.create({ id: "agent", name: "Example", workspace: team }, { id: "rev", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "desk", agentId: "agent", revisionId: "rev", workspace: runWorkspace, pane: true }, { body: { pane: "codex" } });
  const claim = await store.claim("desk", "runner", { leaseMs: 60_000 });

  async function handOver(held = claim, cli = "codex") {
    const session = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(session, "listening");
    t.after(() => session.close());
    session.on("connection", (peer) => peer.on("message", (bytes) => peer.send(bytes)));
    assert.equal(await putAgentAttach(store, key, held, { cli, port: session.address().port, token: token() }), true);
  }

  function dial(workspace, { bearer = scoped, run = "desk", cli = "codex" } = {}) {
    const headers = { authorization: `Bearer ${bearer}` };
    if (workspace !== undefined) headers["AgentRun-Workspace"] = workspace;
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${run}/attach/${cli}`, { headers, handshakeTimeout: 5_000 });
    t.after(() => ws.terminate());
    return ws;
  }
  return { store, claim, admin, handOver, dial };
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
  assert.equal((await refusal(dial(team, { cli: "pi" }))).status, 403);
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

test("a live handover for another CLI cannot override the launch's pane kind", async (t) => {
  const { handOver, dial, claim } = await setup(t);
  await handOver(claim, "pi");
  assert.equal((await refusal(dial(team, { cli: "pi" }))).status, 403);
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
