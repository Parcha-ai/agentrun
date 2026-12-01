// Remote runners beside runners on the store, and the server going away under them (design T9, T10):
//   - T9: a runner on the store (an earlier build's shape, claiming with SQL) and a runner in remote mode (claiming through
//     the runner API) share one store. A run the remote runner held, taken by the legacy runner once its lease lapsed, is
//     fenced for the remote runner: its next commit is refused on the epoch, and nothing is committed twice. Mixed, they
//     run every queued run exactly once.
//   - T10: the runner API gone for less than the lease (a redeploy's handoff): the remote runner's renewals and commits
//     are tried again until it is back, and the run ends. Gone for longer: the claim lapses, another runner takes the run
//     and ends it, and no entry the remote claim committed is lost.
// On SQLite, and on Postgres with AGENTRUN_TEST_PG_URL (npm run test:pg).
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { apiOver } from "./runner-api-support.mjs";
import { fauxLoops, queue, sleep, stores, until } from "./runner-support.mjs";

const { RemoteRunnerPort } = await import("../dist/runner/runner-port.js");
const { startRemoteRunner } = await import("../dist/runner/remote-runner.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { Fenced } = await import("../dist/store/store.js");

/** Every entry id in `runId`'s journal, read on the server's store. */
async function entriesOf(server, runId) {
  const reads = server.readJournal(runId);
  try {
    const ids = [];
    for (const conversation of (await reads.scanConversations({}, 100, undefined, BACKGROUND_CONTEXT)).items) {
      ids.push(...(await reads.scanEntries({ conversationId: conversation.id, order: "ascending" }, 1_000, undefined, BACKGROUND_CONTEXT)).items.map((entry) => entry.id));
    }
    return ids;
  } finally {
    await reads.close(BACKGROUND_CONTEXT);
  }
}

test("T9: a runner on the store takes over a run whose remote claim lapsed; the remote runner's next commit is refused on the epoch and nothing is committed twice", async (t) => {
  const { server, clock, runners: [legacy] } = await stores({ runners: 1 });
  const leaseMs = 2_000;
  const { url, pin, keys } = await apiOver(t, server, { leaseMs });
  await queue(server, "taken-over");
  const port = new RemoteRunnerPort({ url: new URL(url), key: keys[0], pin, runner: "remote-1", retryMs: 500 });
  t.after(() => port.close());
  const [claim] = await port.runs.claimMany("remote-1", 1, {});
  assert.equal(claim.runId, "taken-over");
  const journal = port.journal(claim);
  const root = await journal.mintId();
  const first = await journal.mintId();
  await commitWrites(journal, [{ type: "conversation", value: { id: root } }, { type: "entry", value: { id: first, conversationId: root, kind: "message" } }], BACKGROUND_CONTEXT);
  // Its lease lapses (the store's clock past it); the runner on the store takes the run, at the next epoch.
  clock.skewMs += leaseMs + 1_000;
  const taken = await legacy.claim("taken-over", "legacy-1", { leaseMs: 60_000 });
  assert.ok(taken && taken.epoch > claim.epoch, "the legacy runner took the run at a later epoch");
  clock.skewMs -= leaseMs + 1_000;
  // The remote claim's next commit is refused on its epoch, through the API, whatever its lease reads now.
  const late = await journal.mintId().then(() => assert.fail("a mint under a lost claim"), (error) => error);
  assert.ok(late instanceof Fenced, `fenced: ${late}`);
  await assert.rejects(commitWrites(journal, [{ type: "entry", value: { id: first + 100, conversationId: root, kind: "message" } }], BACKGROUND_CONTEXT), (error) => error instanceof Fenced);
  // The legacy claim's own commit lands after it.
  const legacyJournal = legacy.journal(taken);
  const second = await legacyJournal.mintId();
  await commitWrites(legacyJournal, [{ type: "entry", value: { id: second, conversationId: root, kind: "message" } }], BACKGROUND_CONTEXT);
  assert.deepEqual(await entriesOf(server, "taken-over"), [first, second], "the remote claim's entry once, the legacy claim's after it, and nothing of the fenced commit");
  // Its renew is fenced too, and its token gone.
  const [renewed] = await port.renewMany([claim]);
  assert.ok(renewed instanceof Fenced);
});

test("T9: a runner on the store and a runner in remote mode, side by side on one store, run every queued run once", { timeout: 60_000 }, async (t) => {
  const { server, runners: [legacyStore] } = await stores({ runners: 1 });
  const { url, pin, keys } = await apiOver(t, server, { leaseMs: 5_000 });
  const shared = fauxLoops({ turns: 2, turnMs: 20 });
  const starts = [];
  const tagged = (by) => (deps) => {
    const loop = shared.createLoop(deps);
    const start = loop.start.bind(loop);
    loop.start = (claim) => (starts.push({ by, runId: claim.runId }), start(claim));
    return loop;
  };
  const ids = Array.from({ length: 8 }, (_, i) => `mixed-${i}`);
  for (const id of ids) await queue(server, id);
  const legacy = startRunner({ store: legacyStore, createLoop: tagged("legacy"), name: "legacy-1", loops: 2, pollMs: 50 });
  t.after(() => legacy.close());
  const remote = await startRemoteRunner({ remote: { url: new URL(url), key: keys[0], pin }, name: "remote-1", createLoop: tagged("remote"), loops: 2, warn: () => {}, waitMs: 200 });
  t.after(() => remote.close());
  await until(async () => (await Promise.all(ids.map((id) => server.runs.get(id)))).every((run) => run.state === "ended"), "every run ended", 45_000);
  assert.deepEqual(starts.map((one) => one.runId).sort(), [...ids].sort(), `each run started once: ${JSON.stringify(starts)}`);
  assert.ok(starts.some((one) => one.by === "remote"), "the remote runner ran some");
});

test("T10: the runner API gone for less than the lease: the remote runner's renewals and commits ride through it and the run ends where it was", { timeout: 60_000 }, async (t) => {
  const { server } = await stores({ runners: 0 });
  const leaseMs = 4_000;
  const first = await apiOver(t, server, { leaseMs });
  const loops = fauxLoops({ turns: 25, turnMs: 100 });
  await queue(server, "rides-through");
  const remote = await startRemoteRunner({ remote: { url: new URL(first.url), key: first.keys[0], pin: first.pin }, name: "remote-1", createLoop: loops.createLoop, loops: 1, warn: () => {}, waitMs: 200 });
  t.after(() => remote.close());
  await until(() => loops.loops.length === 1, "the run started", 10_000);
  const epoch = (await server.runs.get("rides-through")).epoch;
  await sleep(300);
  // A redeploy's handoff: the API closed and back on the same port, with the same key, inside the lease.
  await first.api.close();
  await sleep(1_500);
  await apiOver(t, server, { leaseMs, keys: first.keys, tls: first.tls, port: first.api.port });
  await until(async () => (await server.runs.get("rides-through")).state === "ended", "the run ended", 30_000);
  assert.equal(loops.loops.length, 1, "started once: never lost, never taken again");
  assert.equal(loops.loops[0].commitErrors.length, 0, `no commit failed: ${JSON.stringify(loops.loops[0].commitErrors)}`);
  const ended = await server.runs.get("rides-through");
  assert.equal(ended.epoch, epoch + 1, "one claim, ended by its own end commit");
});

test("T10: the runner API gone for longer than the lease: the remote claim lapses, another runner takes the run and ends it, and every entry the remote claim committed is still there", { timeout: 90_000 }, async (t) => {
  const { server, runners: [legacyStore] } = await stores({ runners: 1 });
  const leaseMs = 3_000;
  const first = await apiOver(t, server, { leaseMs });
  const loops = fauxLoops({ turns: 60, turnMs: 50 });
  await queue(server, "taken-elsewhere");
  const remote = await startRemoteRunner({ remote: { url: new URL(first.url), key: first.keys[0], pin: first.pin }, name: "remote-1", createLoop: loops.createLoop, loops: 1, warn: () => {}, waitMs: 200 });
  t.after(() => remote.close());
  await until(async () => (await entriesOf(server, "taken-elsewhere")).length >= 3, "the remote claim committed", 10_000);
  await first.api.close();
  const committed = await entriesOf(server, "taken-elsewhere");
  // Past the lease, a runner on the store takes the run (the same faux loops, so its turns go on from the journal).
  const legacy = startRunner({ store: legacyStore, createLoop: loops.createLoop, name: "legacy-1", loops: 1, pollMs: 100 });
  t.after(() => legacy.close());
  await until(async () => (await server.runs.get("taken-elsewhere")).state === "ended", "the run ended on the store's runner", 30_000);
  const at = await entriesOf(server, "taken-elsewhere");
  assert.deepEqual(committed.filter((id) => !at.includes(id)), [], "no entry the remote claim committed is lost");
  assert.ok(loops.loops[0].stopCalls.some((reason) => reason.kind === "claim-lost"), `the remote loop was told its claim was lost: ${JSON.stringify(loops.loops[0].stopCalls)}`);
});
