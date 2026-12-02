// A code node's sandbox on a runner that runs each run in a process of its own (run-child-host.ts childLoops): the run's
// process asks its runner for one across the channel, and the runner makes the claim itself, as the in-process spec
// makes it (workflow-spec.ts): folderless, with no network, on the provider its own settings name. The process names
// nothing of it: the run's revision and place never become a code sandbox's claim, so a workflow placed on the runner
// still gets its sandbox. No key, no network, nothing rented.
import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { heldFor } = await import("../dist/runner/run-child-host.js");
const { childDeps } = await import("../dist/runner/run-child-deps.js");
const { NO_FOLDER } = await import("../dist/runner/code-sandbox.js");
const { launchBody } = await import("../dist/run-launch.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { Channel } = await import("../dist/runner/run-channel.js");

const SEAL_KEY = Buffer.alloc(32, 9);

/** The runner's side (heldFor) for a claim of a workflow placed on the runner, over a recording computerForClaim, exposed
 *  on one end of a channel; the run's process's deps (childDeps) on the other. */
async function across(t, env) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-flow", name: "agent-flow" }, { id: "rev-flow", kind: "workflow", body: { workflow: { nodes: [] } } });
  await store.runs.create({ id: "run-flow", agentId: "agent-flow", revisionId: "rev-flow" }, { body: launchBody({ input: {}, title: "Flow", place: { mode: "runner" } }) });
  const claim = await store.claim("run-flow", "runner-1", { leaseMs: 60_000 });
  const claims = [];
  const computerForClaim = async (launch, _store, given) => {
    claims.push({ launch, given });
    return { release: async () => {} };
  };
  const reads = { claim, run: { agentId: "agent-flow", revisionId: "rev-flow", signInHanded: null }, launch: { input: {}, place: { mode: "runner" } }, revision: { kind: "workflow", body: {} }, claimed: {} };
  const side = heldFor({ store, sealKey: SEAL_KEY, env, data: "/nonexistent-data", computerForClaim, computerDeps: {} }, reads, heldRedactor((text) => text), () => {});
  const [runnerEnd, childEnd] = duplexPair();
  const runner = new Channel(runnerEnd);
  const child = new Channel(childEnd);
  runner.expose("held", (method, args) => side.held[method](...args));
  t.after(() => (runner.close(), child.close()));
  const deps = childDeps({ claim, data: "/nonexistent-data", signal: new AbortController().signal }, store, {}, child.remote("held"), child);
  return { deps, claim, claims };
}

/** The claim the run's spec asks for a code node (workflow-spec.ts), as the run's process asks it. */
const codeClaim = (deps, claim) => deps.computerForClaim(
  { runId: claim.runId, epoch: claim.epoch, claim, folderless: true, boxAllow: "none" },
  deps.store,
  { workspace: NO_FOLDER, compute: { ledger: { paid: { admit: async () => ({ ok: true }), settle: async () => {} }, pause: async () => {}, pauseAtCreate: true } } },
);

test("a code node's sandbox, asked across the channel, is the runner's own folderless claim with no network, on the provider its settings name", { timeout: 60_000 }, async (t) => {
  const { deps, claim, claims } = await across(t, { AGENTRUN_CODE_NODES_SANDBOX: "faux-sandbox" });
  await codeClaim(deps, claim);
  assert.equal(claims.length, 1);
  const [{ launch, given }] = claims;
  assert.equal(launch.runId, claim.runId);
  assert.equal(launch.folderless, true, "a code sandbox holds no folder");
  assert.equal(launch.boxAllow, "none", "a code sandbox reaches no network, whatever the run's launch allows");
  assert.deepEqual(launch.computer, { kind: "sandbox", provider: "faux-sandbox" }, "on the provider the runner's settings name");
  assert.equal(launch.revisionId, undefined, "the run's revision names no computer for a code node");
  assert.equal(launch.place, undefined, "the run's place never becomes a code sandbox's claim");
  assert.equal(given.workspace, NO_FOLDER, "no folder of the runner's is handed to it");
  assert.equal(given.compute.ledger.pauseAtCreate, true, "a cap with no room parks the run before the sandbox is made");
});

test("a runner with no code-node sandbox set claims one with no computer named, never the run's own", { timeout: 60_000 }, async (t) => {
  const { deps, claim, claims } = await across(t, {});
  await codeClaim(deps, claim);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].launch.folderless, true);
  assert.equal(claims[0].launch.boxAllow, "none");
  assert.equal(claims[0].launch.computer, undefined);
  assert.equal(claims[0].launch.place, undefined);
});

test("the run's process asks for a code sandbox only for a folderless claim", { timeout: 60_000 }, async () => {
  const asks = [];
  const held = { computer: async (ask) => (asks.push(ask), { release: async () => {} }) };
  const claim = { runId: "run-x", epoch: 1 };
  const deps = childDeps({ claim, data: "/nonexistent-data", signal: new AbortController().signal }, {}, {}, held, { post: () => {}, call: async () => undefined });
  await deps.computerForClaim({ runId: "run-x", epoch: 1, claim, folderless: true }, {}, {});
  await deps.computerForClaim({ runId: "run-x", epoch: 1, claim }, {}, {});
  assert.equal(asks[0].code, true);
  assert.equal(asks[1].code, undefined, "the run's own computer is asked as before");
});
