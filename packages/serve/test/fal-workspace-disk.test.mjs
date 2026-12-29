// A hosted run's fal tool names the folder it delivers into by the run's workspace and its agent's disk id. A legacy
// agent disk row names no region, and the default region can live only in the runner's environment, so reading that
// identity must not resolve a region.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDiskIdOf, agentDiskOf } from "../dist/archil-settings.js";
import { buildToolHost } from "../dist/runner/adapter-run-spec.js";
import { localWorkspace } from "../dist/workspace/index.js";

const DISK = "dsk-0123456789abcdef";

// Env-only settings: no "archil" row, only the agent's region-less disk row.
function storeOf(rows) {
  return {
    settings: { get: async (key) => rows[key] },
    runs: { workspace: async () => "ws-1" },
  };
}

function hostOf(store, archilRun) {
  return buildToolHost({
    root: "/nowhere", workspace: localWorkspace("/nowhere"), claim: { runId: "run-1" }, env: {}, run: { falDelivery: {} },
    store, sealKey: undefined, life: { register: {} }, redact: (text) => text, archilRun,
  });
}

test("fal's workspace reads a region-less agent disk row with env-only settings", async () => {
  const store = storeOf({ "archil.agent.agent-1": { diskId: DISK } });
  await assert.rejects(agentDiskOf(store, "agent-1"), /no usable region/, "the region-resolving read still refuses");
  assert.equal(await agentDiskIdOf(store, "agent-1"), DISK);
  const host = hostOf(store, { agentId: "agent-1", disk: null });
  assert.equal(await host.falWorkspace(), JSON.stringify(["ws-1", DISK]));
});

test("fal's workspace keeps the launch disk, and an agent with no disk yet gives none", async () => {
  const store = storeOf({});
  assert.equal(await hostOf(store, { agentId: "agent-1", disk: "dsk-fedcba9876543210" }).falWorkspace(), JSON.stringify(["ws-1", "dsk-fedcba9876543210"]));
  assert.equal(await hostOf(store, { agentId: "agent-1", disk: null }).falWorkspace(), undefined);
});

test("the disk id read still refuses a row saved under another scope", async () => {
  const store = storeOf({ "archil.agent.agent-1": { diskId: DISK, scope: { kind: "agent", id: "agent-2" } } });
  await assert.rejects(agentDiskIdOf(store, "agent-1"), /different scope/);
});
