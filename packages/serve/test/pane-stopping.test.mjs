// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): a pane with a stop (or a cancel) asked of it is no pane to join. A
// pane start right after `agentrun runs stop` makes a fresh pane where the old one was never claimed (queued: no
// workspace mounted, nothing to tear down), ending the old one as its stop would, so it is no longer listed. Where the old
// one was claimed (it still runs, or parked) the start is refused in one line saying it is still stopping (409
// agent_not_runnable, details.reason pane_stopping, retryable), never joined to a run that is ending, never a second pane
// on the workspace beside it, and the stopping pane stays listed until it ends.
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.AGENTRUN_EXPERIMENTAL_CODEX_TUI = "1";
const { agent, scratch, serve, withEnv } = await import("./support.mjs");
const { schemaProblems } = await import("./schema-support.mjs");
const { mkdir, writeFile } = await import("node:fs/promises");
const { join } = await import("node:path");

const FAKE_DOCKER = new URL("./fixtures/fake-docker.mjs", import.meta.url).pathname;
/** A fake docker first on PATH and Docker's box listed (agent-workspace.test.mjs's): a pane's agent has a sandbox computer,
 *  and with no runner here none is ever started. */
async function fakeDocker(t) {
  const dir = await scratch(t);
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  await mkdir(bin);
  await mkdir(state);
  await writeFile(join(bin, "docker"), `#!/bin/sh\nexport FAKE_DOCKER_STATE='${state}'\nexec '${process.execPath}' '${FAKE_DOCKER}' "$@"\n`, { mode: 0o755 });
  withEnv(t, { PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_STATE: state, AGENTRUN_BOXES: "docker" }, ["AGENTRUN_DOCKER_IMAGE", "AGENTRUN_BOX_ALLOW", "DAYTONA_API_KEY"]);
}
const boxed = (id) => agent(id, { computer: { kind: "sandbox", provider: "docker" } });

async function paneServer(t) {
  await fakeDocker(t);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", boxed("coder"))).status, 201);
  const pane = () => server.api("POST", "/agents/coder/runs", { input: { content: "" }, pane: "codex" });
  const live = async () => (await server.store.runs.list({ agentId: "coder" })).filter((row) => !["ended", "stopped", "failed"].includes(row.state)).map((row) => row.id);
  return { server, pane, live };
}

test("a pane start right after a stop of the agent's pane that holds nothing (queued: never claimed) makes a fresh pane, not a join of the one ending", { timeout: 120_000 }, async (t) => {
  const { server, pane } = await paneServer(t);
  const first = await pane();
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const stop = await server.api("POST", `/runs/${first.body.run_id}/stop`, {});
  assert.equal(stop.status, 200, JSON.stringify(stop.body));
  const next = await pane();
  assert.equal(next.status, 202, `a fresh pane: ${JSON.stringify(next.body)}`);
  assert.notEqual(next.body.run_id, first.body.run_id, "not the pane that is stopping");
  assert.equal(next.body.existing, undefined);
  // The old pane ended as its stop ends a pane, so the listing holds the fresh one alone.
  const old = await server.store.runs.get(first.body.run_id);
  assert.deepEqual([old.state, old.outcome], ["stopped", "cancelled"]);
  const listed = await server.api("GET", "/agents/coder/panes");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.panes.map((one) => one.run_id), [next.body.run_id]);
  // The fresh pane is the agent's pane now: a start after it joins it.
  const again = await pane();
  assert.deepEqual([again.status, again.body.run_id, again.body.existing], [200, next.body.run_id, true]);
});

test("a pane start right after a stop of the agent's pane that still runs (claimed: it holds the agent's workspace) is refused in one line saying it is still stopping; once it ended, a start makes a fresh pane", { timeout: 120_000 }, async (t) => {
  const { server, pane, live } = await paneServer(t);
  const first = await pane();
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const claim = await server.store.claim(first.body.run_id, "runner-t");
  assert.ok(claim, "the pane is claimed: it runs");
  assert.equal((await server.api("POST", `/runs/${first.body.run_id}/stop`, {})).status, 200);
  const refused = await pane();
  assert.equal(refused.status, 409, `refused, not joined: ${JSON.stringify(refused.body)}`);
  assert.equal(refused.body.error?.code, "agent_not_runnable");
  assert.equal(refused.body.error?.message, `This agent's pane (run ${first.body.run_id}) is still stopping: start again once it has ended (agentrun runs get ${first.body.run_id} shows it).`);
  assert.deepEqual([refused.body.error?.retryable, refused.body.error?.details], [true, { reason: "pane_stopping", run_id: first.body.run_id }]);
  // The body is the served contract's: the error envelope, and agent_not_runnable's declared details.
  const doc = await (await fetch(`${server.baseUrl}/openapi.json`)).json();
  assert.deepEqual(schemaProblems(doc, doc.components.schemas.Error, refused.body), [], JSON.stringify(refused.body));
  const shape = doc.components.schemas.ErrorBody.properties.details["x-agentrun-serve-details"].agent_not_runnable;
  assert.deepEqual(schemaProblems(doc, shape, refused.body.error.details), [], JSON.stringify(refused.body.error.details));
  assert.notDeepEqual(schemaProblems(doc, shape, { reason: "pane_stopping" }), [], "run_id is required");
  assert.notDeepEqual(schemaProblems(doc, shape, { reason: "other", run_id: first.body.run_id }), [], "the reason is pane_stopping alone");
  assert.deepEqual(await live(), [first.body.run_id], "no second pane beside the one stopping");
  const listed = await server.api("GET", "/agents/coder/panes");
  assert.deepEqual(listed.body.panes.map((one) => [one.run_id, one.stopping]), [[first.body.run_id, true]], "the stopping pane is still listed");
  // Ended (its runner applied the stop), the agent's next pane start makes a fresh one.
  await server.store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped by a person" });
  const fresh = await pane();
  assert.equal(fresh.status, 202, JSON.stringify(fresh.body));
  assert.notEqual(fresh.body.run_id, first.body.run_id);
});

test("a pane with no stop asked of it is joined as before", { timeout: 120_000 }, async (t) => {
  const { pane } = await paneServer(t);
  const first = await pane();
  const second = await pane();
  assert.deepEqual([second.status, second.body.run_id, second.body.existing], [200, first.body.run_id, true]);
});

test("a scoped pane start joins only a pane with the same host reference", async (t) => {
  withEnv(t, { AGENTRUN_LIVE_USAGE_V1: "1" });
  const { server, live } = await paneServer(t);
  const start = (id) => server.api("POST", "/agents/coder/runs", {
    input: { content: "" }, pane: "codex",
    host_scope: { source: "example", kind: "session", id, version: "1" },
  });
  const first = await start("pane-one");
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const joined = await start("pane-one");
  assert.deepEqual([joined.status, joined.body.run_id, joined.body.existing], [200, first.body.run_id, true]);
  const other = await start("pane-two");
  assert.equal(other.status, 409);
  assert.equal(other.body.error.code, "agent_not_runnable");
  assert.deepEqual(await live(), [first.body.run_id]);
});
