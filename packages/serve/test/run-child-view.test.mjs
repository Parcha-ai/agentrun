// A run's view of its workspace's disk where the run runs in a process of its own (run-child-host.ts heldFor): the runner,
// which holds the claim's reads, decides it at the claim (workspace/run-view.ts) and opens the run's folder with it, so
// the computer it makes for the run mounts the whole disk read-only at /ws; the process is told it in the archil answer
// (archil-claim.ts heldRunView) and never decides it. A run on its agent's own disk gets none, and neither does a run
// whose agent is in no workspace. Over the in-memory disk and the control fake: no call leaves this machine.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";

const host = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { saveArchilSettings, storeAgentDisk, workspaceDiskKey } = await import("../dist/archil-settings.js");
const { ARCHIL_API_KEY_ROW } = await import("../dist/workspace/index.js");
const { runKey } = await import("../dist/workspace/paths.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");

const KEY = randomBytes(32);
const AGENT = "agent-view";
const RUN = "run-view";
const WS = "team:acme";
const DISK = { diskId: "dsk-0000000000000003", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };

/** `store` with run RUN in `runWs` and agent AGENT in `agentWs`, everything else its own. */
const scoped = (store, runWs, agentWs) => {
  const over = (part, workspace) => new Proxy(part, { get: (target, key) => (key === "workspace" ? async () => workspace : (typeof target[key] === "function" ? target[key].bind(target) : target[key])) });
  return new Proxy(store, { get: (target, key) => (key === "runs" ? over(target.runs, runWs) : key === "agents" ? over(target.agents, agentWs) : target[key]) });
};

async function claimOn(t, { launchDisk, agentWs = WS, agentDisk = false } = {}) {
  const { store: own } = await storeOn(t);
  const store = scoped(own, WS, agentWs);
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "archil-view-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const disk = new FakeArchilDisk();
  disk.id = DISK.diskId;
  const control = archilControlFetch({ disks: [{ id: DISK.diskId }] });
  await saveArchilSettings(own, DISK);
  await own.settings.put(workspaceDiskKey(WS), { diskId: DISK.diskId, region: DISK.region });
  if (agentDisk) await storeAgentDisk(own, AGENT, { diskId: DISK.diskId });
  await own.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0003"));
  const mounts = [];
  const deps = {
    store, sealKey: KEY, env: {}, data,
    makeArchilDisk: () => disk,
    mountControl: { baseUrl: control.baseUrl, fetch: control.fetch },
    computerForClaim: async (_claim, _store, computerDeps) => (mounts.push(await computerDeps.workspace.mountSpec()), { release: async () => {} }),
  };
  const launch = { input: { content: "Hello." }, ...(launchDisk ? { archilDisk: launchDisk } : {}) };
  const reads = { claim: { runId: RUN, epoch: 1 }, run: { agentId: AGENT, revisionId: "rev-view", signInHanded: null }, launch, revision: { kind: "agentic", body: {} }, claimed: {} };
  const side = host.heldFor(deps, reads, heldRedactor((text) => text), () => {});
  t.after(() => side.release());
  await side.inputs();
  const archil = await side.held.archil();
  await side.held.computer({ hadComputer: async () => false });
  return { archil, mounts };
}

test("a run whose launch pinned its own workspace's disk: the runner opens its folder with the view, its computer mounts /ws with the view's own token, and the process is told", async (t) => {
  const { archil, mounts } = await claimOn(t, { launchDisk: { diskId: DISK.diskId, kind: "workspace", region: DISK.region } });
  assert.equal(archil.view, true);
  assert.equal(mounts.length, 1);
  const [mount] = mounts;
  assert.equal(mount.folder, runKey(AGENT, RUN), "the run's own folder, never the agent's workspace");
  assert.equal(mount.view, true);
  assert.ok(typeof mount.viewToken === "string" && mount.viewToken !== mount.token, "the view's own token, never the run's");
});

test("a run on its agent's own disk gets no view, and neither does one whose agent is in no workspace (a backend's shared agent)", async (t) => {
  for (const [what, options] of [
    ["the agent's own disk", { agentDisk: true }],
    ["an agent of no workspace", { launchDisk: { diskId: DISK.diskId, kind: "workspace", region: DISK.region }, agentWs: null }],
  ]) {
    const { archil, mounts } = await claimOn(t, options);
    assert.equal(archil.view, undefined, what);
    assert.equal(mounts.length, 1, `${what}: its computer still mounts the run's folder`);
    assert.equal(mounts[0].folder, runKey(AGENT, RUN), what);
    assert.equal(mounts[0].view, undefined, what);
    assert.equal(mounts[0].viewToken, undefined, what);
  }
});
