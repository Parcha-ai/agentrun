// A run's view of its workspace's disk (workspace/run-view.ts): the whole disk read-only at /ws beside the run's own
// folder, given only to a run whose folder is on its own workspace's disk, decided by the runner at every claim. Each row
// is one of the layers that keep a run from reading another workspace's folders. Then the folder's mount spec with the
// view (run-workspace.ts) and what the run is told of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDiskKey, workspaceDiskKey } from "../dist/archil-settings.js";
import { openRunWorkspace, runKey } from "../dist/workspace/index.js";
import { noExecOf, RUN_VIEW, runViewLine, runViewOf, sharedDiskOf, viewMounted, viewSession, withViewLine } from "../dist/workspace/run-view.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

const DISK = "dsk-00000000000fa4e0";
const OTHER = "dsk-0000000000000bad";
const WS = "team:acme";

/** A store whose settings hold `rows`, run r1 in `runWs`, and agent a1 in `agentWs`. A read that throws: `broken`. */
const storeOf = (rows, { runWs = WS, agentWs = WS, broken = false } = {}) => ({
  settings: {
    all: async ({ prefix }) => {
      if (broken) throw new Error("the store is gone");
      return Object.entries(rows).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value }));
    },
  },
  runs: { workspace: async () => runWs },
  agents: { workspace: async () => agentWs },
});
const ownDisk = { [workspaceDiskKey(WS)]: { diskId: DISK, region: "aws-us-east-1" } };
const claim = (diskKind = "workspace", id = DISK) => ({ disk: { id }, diskKind });
const viewOf = (store, archil = claim()) => runViewOf({ store, runId: "r1", agentId: "a1", archil });

test("runViewOf: a run whose launch pinned its own workspace's disk, it and its agent in that workspace, gets the view", async () => {
  assert.equal(await viewOf(storeOf(ownDisk)), true);
});

test("runViewOf layer 1: only the run's own workspace's disk, as that workspace's row says now (another workspace's disk, or a disk no workspace owns, never)", async () => {
  assert.equal(await viewOf(storeOf({ [workspaceDiskKey("team:other")]: { diskId: DISK } })), false, "another workspace's disk");
  assert.equal(await viewOf(storeOf({})), false, "no workspace owns the disk (its row gone, or never one)");
  assert.equal(await viewOf(storeOf(ownDisk), claim("workspace", OTHER)), false, "the claim's disk is not the workspace's own now");
});

test("runViewOf layer 2: never a run in no workspace (the requests with no workspace are every unscoped caller's at once), even on the no-workspace disk", async () => {
  for (const runWs of [null, undefined, ""]) {
    assert.equal(await viewOf(storeOf({ [workspaceDiskKey(null)]: { diskId: DISK } }, { runWs, agentWs: runWs })), false, `run workspace ${JSON.stringify(runWs)}`);
  }
});

test("runViewOf layer 3: never an agent's own disk, nor a disk the start named, nor a disk an agent keeps as its own", async () => {
  assert.equal(await viewOf(storeOf(ownDisk), claim("agent")), false, "the agent's own disk");
  assert.equal(await viewOf(storeOf(ownDisk), claim("launch")), false, "a disk the start named (a caller's)");
  assert.equal(await viewOf(storeOf({ ...ownDisk, [agentDiskKey("a2")]: { diskId: DISK } })), false, "an agent keeps the workspace's disk as its own");
});

test("runViewOf layer 4: a shared backend agent (an agent of no workspace, or of another) never gets it, whatever workspace its run is in", async () => {
  assert.equal(await viewOf(storeOf(ownDisk, { agentWs: null })), false, "an agent of no workspace");
  assert.equal(await viewOf(storeOf(ownDisk, { agentWs: "team:other" })), false, "an agent of another workspace");
});

test("runViewOf: Mode 1 (no Archil claim) gets none, and a read that fails gives none rather than failing the claim", async () => {
  assert.equal(await runViewOf({ store: storeOf(ownDisk), runId: "r1", agentId: "a1", archil: undefined }), false);
  assert.equal(await viewOf(storeOf(ownDisk, { broken: true })), false);
});

/** A claim as archilClaim gives it, over a fake disk, minting each token from a counter. */
const fullClaim = (disk) => ({ disk, diskKind: "workspace", region: "aws-us-east-1", image: undefined, secrets: new Set(), release() {}, token: async () => "tok-run-0123456789abcdef", viewToken: async () => "tok-view-ro-fedcba9876543210" });
const KEEP = Object.defineProperty((text) => text, "heldValues", { value: () => [] });

test("layer 5: a run's folder with the view mounts as itself, plus the whole disk with the view's own read-only token; without it, as before", async () => {
  const disk = new FakeArchilDisk();
  const viewed = await openRunWorkspace({ mode: 2, view: true, redact: KEEP, agentId: "a1", runId: "r1", archil: fullClaim(disk), log: () => {} });
  assert.deepEqual(await viewed.workspace.mountSpec(), { kind: "archil", disk: disk.id, region: "aws-us-east-1", folder: runKey("a1", "r1"), token: "tok-run-0123456789abcdef", view: true, viewToken: "tok-view-ro-fedcba9876543210" });
  const plain = await openRunWorkspace({ mode: 2, redact: KEEP, agentId: "a1", runId: "r2", archil: fullClaim(disk), log: () => {} });
  assert.deepEqual(await plain.workspace.mountSpec(), { kind: "archil", disk: disk.id, region: "aws-us-east-1", folder: runKey("a1", "r2"), token: "tok-run-0123456789abcdef" });
  // A claim with no view token to mint is refused, never mounted with the run's own token in its place.
  const { viewToken: _none, ...noViewToken } = fullClaim(disk);
  const refused = await openRunWorkspace({ mode: 2, view: true, redact: KEEP, agentId: "a1", runId: "r3", archil: noViewToken, log: () => {} });
  await assert.rejects(refused.workspace.mountSpec(), /read-only disk user of its own/);
});

test("what the run is told: where /ws is when its computer mounts the folder; that it is not there on a synced box or with no computer; nothing without the view (Mode 1 included)", () => {
  assert.equal(RUN_VIEW, "/ws");
  assert.equal(viewMounted(true, {}), true, "an Archil mount");
  assert.equal(viewMounted(true, { finalSync: { provider: "daytona" } }), false, "a synced folder holds no Archil client");
  assert.equal(viewMounted(false, {}), false, "no computer mounts the folder (Archil's serverless exec, or none)");
  const line = "Today is Sunday. You are running on AgentRun.";
  assert.equal(withViewLine(line, false, true), line, "no view: the line as before");
  assert.equal(withViewLine(line, true, true), `${line} ${runViewLine(true)}`);
  assert.match(runViewLine(true), /readable at \/ws, read-only: every run's folder is \/ws\/agents\/<agent>\/runs\/<run>\/work/);
  assert.match(runViewLine(true), /The read tool opens a file there; nothing under \/ws can be written/);
  assert.match(withViewLine(line, true, false), /not mounted at \/ws in this run/);
});

test("runViewOf: two workspaces' rows naming the same disk give no view to either (whose disk it is can't be told)", async () => {
  const both = { ...ownDisk, [workspaceDiskKey("team:other")]: { diskId: DISK, region: "aws-us-east-1" } };
  assert.equal(await viewOf(storeOf(both)), false);
  assert.equal(await viewOf(storeOf(both, { runWs: "team:other", agentWs: "team:other" })), false);
  assert.equal(await viewOf(storeOf({ ...ownDisk, [workspaceDiskKey(null)]: { diskId: DISK } })), false, "a workspace's and the no-workspace row");
});

test("sharedDiskOf and noExecOf: a run on a workspace's own disk (pinned, or named by its start) runs no command through Archil's serverless exec, whose raw output a view could read; elsewhere as before", async () => {
  assert.equal(await sharedDiskOf(storeOf({}), claim("workspace")), true, "pinned as a workspace's");
  assert.equal(await sharedDiskOf(storeOf(ownDisk), claim("launch")), true, "a disk the start named that is a workspace's own");
  assert.equal(await sharedDiskOf(storeOf(ownDisk), claim("agent", OTHER)), false, "an agent's own disk");
  assert.equal(await sharedDiskOf(storeOf(ownDisk), undefined), false, "Mode 1");
  assert.equal(await sharedDiskOf(storeOf(ownDisk, { broken: true }), claim("launch")), true, "a read that fails counts as shared");
  assert.equal(noExecOf(undefined, true, "aws-us-east-1"), "aws-us-east-1", "shared: no serverless exec");
  assert.equal(noExecOf(undefined, false, "aws-us-east-1"), undefined, "not shared: exec as before");
  assert.equal(noExecOf("gcp-us-central1", false, "gcp-us-central1"), "gcp-us-central1", "a region with none stays so");
});

test("viewSession: on a shared disk each claim sends its own system prompt and one digest of what it says of /ws, so a change of view starts a thread that keeps its first instructions again; off it, nothing", async () => {
  assert.deepEqual(viewSession(false, false, false), { digests: [] });
  const mounted = viewSession(true, true, true);
  const absent = viewSession(true, true, false);
  const none = viewSession(true, false, false);
  for (const one of [mounted, absent, none]) {
    assert.equal(one.systemEachClaim, true);
    assert.equal(one.digests.length, 1);
  }
  assert.equal(new Set([mounted.digests[0], absent.digests[0], none.digests[0]]).size, 3, "each state its own digest");
  const { withdrawnSince } = await import("@parcha/agentrun-kernel");
  assert.equal(withdrawnSince(mounted.digests, none.digests), true, "a thread told of /ws, resumed by a claim without it: started again");
  assert.equal(withdrawnSince(none.digests, mounted.digests), true, "and the other way");
  assert.equal(withdrawnSince(mounted.digests, mounted.digests), false, "the same view: the thread goes on");
});

test("a run's own process is told by its runner whether its disk is shared (and so runs no serverless exec), and its view: never decided in the process", async () => {
  const { setHeld } = await import("../dist/runner/held.js");
  const { archilWhereHeld, heldRunView, heldSharedDisk } = await import("../dist/workspace/archil-claim.js");
  const ws = { read: async () => new Uint8Array() };
  const answer = (fields) => ({ archil: async () => ({ region: "aws-us-east-1", workspace: ws, revoke: async () => {}, inherit: async () => {}, release: async () => {}, ...fields }) });
  try {
    for (const [fields, shared, view] of [[{}, false, false], [{ shared: true }, true, false], [{ view: true, shared: true }, true, true], [{ view: true }, true, true]]) {
      setHeld(answer(fields));
      const claim = await archilWhereHeld({ signal: new AbortController().signal });
      assert.equal(heldSharedDisk(claim), shared, JSON.stringify(fields));
      assert.equal(heldRunView(claim), view, JSON.stringify(fields));
    }
  } finally {
    setHeld(undefined);
  }
  assert.equal(heldSharedDisk({}), undefined, "a runner's own claim reads it itself");
});

test("a computer that mounts the folder with exec off (no shell for the agent) still has the view mounted: the run is told /ws is there and read opens it", () => {
  // run-tools.ts gives `mounted` apart from `shell` (workspace-computer-tools.test.mjs: an exec-off desktop is mounted with
  // shell "none"); the line follows `mounted`, never the shell.
  const line = "Today is Sunday. You are running on AgentRun.";
  assert.match(withViewLine(line, true, viewMounted(true, {})), /readable at \/ws, read-only/);
  assert.doesNotMatch(withViewLine(line, true, viewMounted(true, {})), /not mounted/);
});
