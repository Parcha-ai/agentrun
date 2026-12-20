// A run on a workspace's own disk, through both spec builders (pi's and the CLI's), over the Archil fake: its claim takes
// the path of a region with no serverless exec (run-view.ts noExecOf), so with no computer it gets no shell, where the same
// run on its agent's own disk in the same region gets bash on Archil's exec; and the CLI spec's session is sent this
// claim's system prompt with one digest of what it says of /ws (run-view.ts viewSession), where a run off a shared disk
// gets neither.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mode2Run } from "./fixtures/mode2-mounted-run.mjs";

const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
const { viewSession } = await import("../dist/workspace/run-view.js");

const DISK = "dsk-0000000000000001";
const SHARED = { archilDisk: { diskId: DISK, kind: "workspace" } };
const names = (spec) => spec.session.tools.map((tool) => tool.name);

for (const [name, harness, build] of [["pi's spec", undefined, adapterRunSpecFromLaunch], ["the CLI spec (opencode)", "opencode", cliRunSpecFromLaunch]]) {
  test(`${name}, Mode 2 with serverless exec, no computer: a run on its agent's own disk gets bash on Archil's exec; the same run on a workspace's own disk gets no shell`, { timeout: 120_000 }, async (t) => {
    const body = { tools: ["read", "write", "bash"] };
    const own = await mode2Run(t, { harness, disk: new FakeArchilDisk(), computer: false, body });
    const { spec: onOwn } = await own.claimNext(build);
    assert.ok(names(onOwn).includes("bash"), `on its agent's disk: ${names(onOwn).join(", ")}`);
    const shared = await mode2Run(t, { harness, disk: new FakeArchilDisk(), computer: false, body, launch: SHARED });
    const { spec: onShared } = await shared.claimNext(build);
    assert.ok(!names(onShared).includes("bash"), `on a workspace's disk: ${names(onShared).join(", ")}`);
    assert.ok(names(onShared).includes("read"), "its file tools stay");
  });
}

test("the CLI spec on a shared disk: its session is sent each claim's system prompt, with the digest of what this claim says of /ws; off a shared disk, neither", { timeout: 120_000 }, async (t) => {
  const own = await mode2Run(t, { harness: "opencode", disk: new FakeArchilDisk() });
  const { spec: onOwn } = await own.claimNext(cliRunSpecFromLaunch);
  assert.equal(onOwn.session.systemEachClaim, undefined);
  assert.equal(onOwn.session.withdrawable, undefined);
  const shared = await mode2Run(t, { harness: "opencode", disk: new FakeArchilDisk(), launch: SHARED });
  const { spec: onShared } = await shared.claimNext(cliRunSpecFromLaunch);
  assert.equal(onShared.session.systemEachClaim, true);
  // The run and its agent are in no workspace here, so no view: what it says of /ws is "nothing", and that is its digest.
  assert.deepEqual(onShared.session.withdrawable, viewSession(true, false, false).digests);
  assert.doesNotMatch(onShared.session.system.join("\n"), /\/ws/);
});
