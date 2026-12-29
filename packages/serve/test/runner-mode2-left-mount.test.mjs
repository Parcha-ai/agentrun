// A Mode 2 run's sandbox, its folder mounted from the run's Archil disk with the claim's mount credential, when the
// runner loses the claim while it goes on (its process held past the lease, say). The loss aborts the claim's signal,
// and the claim's Archil step drops its keys at that abort. The sandbox is left running for the same runner's next claim
// of the run (computer-left.ts), and that claim takes it back with what runs on it and the mount it carries: so the
// credential that mount was made with must outlive the loss. It is removed where the sandbox goes: at the next claim's
// end, which took it on, or by the left sandbox's own drop, LEFT_MS after the loss, where no claim took it back.
// Both spec builders, pi's (adapterRunSpecFromLaunch) and the CLI harnesses' (cliRunSpecFromLaunch), over the Archil
// fake and its control plane's fake (fixtures/mode2-mounted-run.mjs), the runner's loss played as the runner makes it:
// its fence says lost (LoopDeps.claimLost), then the claim's signal aborts. A runner's shutdown keeps the sandbox for the
// next runner's claim and aborts the same signal, so the credential must outlive that abort too.
import assert from "node:assert/strict";
import { test } from "node:test";

const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { LEFT_MS, takeLeft } = await import("../dist/workspace/computer-left.js");
const { serverIdOf } = await import("../dist/workspace/agent-computer.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
const { firstToolCall, RUN, mode2Run } = await import("./fixtures/mode2-mounted-run.mjs");
const { until } = await import("./runner-support.mjs");

const BUILDERS = [["pi's spec", undefined, adapterRunSpecFromLaunch], ["the CLI spec (opencode)", "opencode", cliRunSpecFromLaunch]];
const INCARNATION = "inc-a";
/** The claim's lease in the fixture (claimNext's default), which the store's clock is moved past for the next claim. */
const LEASE_MS = 60_000;

async function takeLeftFor(run, claim, epoch) {
  const { store } = run.deps;
  const { runId, runner } = claim;
  const server = await serverIdOf(store);
  const { startedAt } = await store.runs.get(runId);
  return takeLeft({ runId, server, startedAt, epoch }, { runner, incarnation: INCARNATION }, { provider: "e2b", kind: "sandbox", folder: "archil" });
}

/** The run's mount credentials still at Archil, by their token users' nicknames (agentrun:<run>:<epoch>). */
const credentials = (run) => [...run.control.users.values()].map((user) => user.nickname).filter((name) => name?.startsWith("agentrun:")).sort();
/** The requests to the control plane that remove a credential. */
const removes = (run) => run.control.requests.filter((one) => one.method === "DELETE");

/** A few turns of the event loop and a moment of the wall clock, for what must not happen (a remove at the loss); what
 *  must happen (a remove at an end or a drop) is waited for (`until`), however loaded the machine. */
async function settle() {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 50));
}

/** Claim 1 of the run, by runner-a under INCARNATION, its sandbox made by its first tool call, then its loss while the
 *  runner goes on: the fence says lost, the claim's signal aborts, and the loop lets its spec go. */
async function lostClaim(t, run, build) {
  const loss = new AbortController();
  let lost = false;
  const first = await run.claimNext(build, { stillHolds: () => !lost, run: { signal: loss.signal, incarnation: INCARNATION, claimLost: () => lost } });
  assert.equal(first.claim.epoch, 1);
  assert.equal(run.mounts.length, 0, "the claim mounted nothing: the sandbox starts at the run's first tool call that uses it");
  await firstToolCall(first.spec);
  assert.equal(run.mounts.length, 1, "the sandbox mounted the run's folder");
  assert.deepEqual(credentials(run), [`agentrun:${RUN}:1`], "its mount's credential, minted by claim 1");
  lost = true;
  loss.abort(new Error(`run ${RUN}: claim lost (not-renewed)`));
  await first.spec.release();
  await settle();
  return first;
}

for (const [name, harness, build] of BUILDERS) {
  test(`${name} in Mode 2, a claim this runner lost while it goes on: the sandbox it leaves keeps its mount's credential, and the runner's next claim takes both back`, async (t) => {
    const run = await mode2Run(t, { harness, disk: new FakeArchilDisk() });
    await lostClaim(t, run, build);
    assert.deepEqual(removes(run), [], "nothing removed at the loss: the left sandbox's mount still carries the credential");
    assert.deepEqual(credentials(run), [`agentrun:${RUN}:1`], "the credential stands at Archil");
    assert.equal(run.mounts[0].releasedAt, undefined, "the sandbox is left running");

    // The runner's next poll claims the run again once its lease ran out on the store's clock.
    run.time.skewMs += LEASE_MS;
    const second = await run.claimNext(build, { run: { incarnation: INCARNATION } });
    assert.equal(second.claim.epoch, 2);
    assert.equal(run.mounts.length, 1, "taken back: no new sandbox, no new mount");
    assert.equal(run.mounts[0].releasedAt, undefined, "the same sandbox, still running");
    assert.deepEqual(credentials(run), [`agentrun:${RUN}:1`], "its mount's credential is still there: the reattached sandbox's mount is live");
    assert.equal(await takeLeftFor(run, second.claim, second.claim.epoch), undefined, "the next claim consumed the left sandbox");

    await second.spec.release();
    await until(() => credentials(run).length === 0 && run.mounts[0].releasedAt !== undefined, "the run's end lands", 10_000).catch(() => undefined);
    assert.deepEqual(credentials(run), [], "the run's end removes the credential the next claim took on");
    assert.notEqual(run.mounts[0].releasedAt, undefined, "and lets the sandbox go");
  });

  test(`${name} in Mode 2, a runner's shutdown: the sandbox it keeps for the next runner's claim keeps its mount's credential, and that claim takes both back`, async (t) => {
    const run = await mode2Run(t, { harness, disk: new FakeArchilDisk() });
    const closing = new AbortController();
    let shutDown = false;
    const first = await run.claimNext(build, { run: { signal: closing.signal, incarnation: INCARNATION, claimLost: () => false, shutDown: () => shutDown } });
    await firstToolCall(first.spec);
    assert.deepEqual(credentials(run), [`agentrun:${RUN}:1`], "its mount's credential, minted by claim 1");
    // As the runner's close does: the loop stopped for a shutdown, the claim's signal aborted, then the release.
    shutDown = true;
    closing.abort(new Error("the runner is closing"));
    await first.spec.release({ parked: "shutdown" });
    await settle();
    assert.equal(run.mounts[0].releasedAt, undefined, "the sandbox is kept");
    assert.deepEqual(removes(run), [], "nothing removed at the abort: the kept sandbox's mount still carries the credential");

    run.time.skewMs += LEASE_MS;
    const second = await run.claimNext(build, { run: { incarnation: "inc-b" } });
    assert.equal(run.mounts.length, 1, "taken back: no new sandbox, no new mount");
    assert.deepEqual(credentials(run), [`agentrun:${RUN}:1`], "its mount's credential is still there");
    await second.spec.release();
    await until(() => credentials(run).length === 0 && run.mounts[0].releasedAt !== undefined, "the run's end lands", 10_000).catch(() => undefined);
    assert.deepEqual(credentials(run), [], "the run's end removes the credential the next claim took on");
  });
}

test("pi's spec in Mode 2, a claim this runner lost while it goes on, never claimed again: the left sandbox is deleted at LEFT_MS and its mount's credential removed then", async (t) => {
  const run = await mode2Run(t, { disk: new FakeArchilDisk() });
  // The left sandbox's timer is the one setTimeout armed at the release; the store's own timers run as ever.
  const realSetTimeout = globalThis.setTimeout;
  let leftTimer;
  globalThis.setTimeout = (callback, ms, ...rest) => {
    const timer = realSetTimeout(callback, ms, ...rest);
    if (ms === LEFT_MS) leftTimer = callback;
    return timer;
  };
  let first;
  try {
    first = await lostClaim(t, run, adapterRunSpecFromLaunch);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.deepEqual(credentials(run), [`agentrun:${RUN}:1`], "left with its credential at the loss");
  assert.equal(typeof leftTimer, "function", "the left sandbox's LEFT_MS timer is armed");
  assert.equal(run.mounts[0].releasedAt, undefined, "still running before LEFT_MS");

  leftTimer();
  await until(() => credentials(run).length === 0 && run.mounts[0].releasedAt !== undefined, "the left sandbox's drop lands", 10_000).catch(() => undefined);
  assert.equal(await takeLeftFor(run, first.claim, first.claim.epoch + 1), undefined, "expiry leaves no sandbox for the next claim");
  assert.notEqual(run.mounts[0].releasedAt, undefined, "the left sandbox deleted");
  assert.deepEqual(credentials(run), [], "its mount's credential removed with it, by the lost claim's revoke");
});
