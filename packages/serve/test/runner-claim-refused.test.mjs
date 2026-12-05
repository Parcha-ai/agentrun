// A claim its spec refuses (loop-contract.ts ClaimRefused) ends the run failed in the refusal's words, once, even when the
// claim is a resume from a park: the adapter loop writes the end itself, so the runner never takes it for a resume that
// failed (runner.ts resumeFailed: back to parked, its waking row retried after a backoff). Two refusals: a handed browser
// sign-in that won't read back (runs.ts UNREADABLE_SIGN_IN, sign-ins-store.ts handedSignInReadsBack) and an MCP pin
// refused on resume (mcp-claim.ts McpClaimRefused, now a ClaimRefused). Waited on by the runner's own events.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { queue, stores } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { ClaimRefused } = await import("../dist/runner/loop-contract.js");
const { McpClaimRefused } = await import("../dist/runner/mcp-claim.js");
const { META_REASON } = await import("../dist/mcp-meta.js");
const { UNREADABLE_SIGN_IN } = await import("../dist/run-view.js");
const { endedReason } = await import("../dist/store/store.js");
const { handedSignInReadsBack, pointerHash } = await import("../dist/sign-ins-store.js");

const TIMING = { leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
/** A test seal key, no real one. */
const KEY = randomBytes(32);

/** A run parked after an earlier claim was handed a sign-in that is kept nowhere now, woken by a steer; one runner whose
 *  spec is `specOf`. Resolves with the runner's first release of the run, the spec's calls, and the run's row then. */
async function resumed(t, specOf, { stop = false } = {}) {
  const opened = await stores();
  await queue(opened.server, "run-1");
  const earlier = await opened.server.claim("run-1", "runner-earlier", { leaseMs: 60_000 });
  await opened.server.runs.update(earlier, { signInHanded: [pointerHash(`ctx-${randomBytes(8).toString("hex")}`)] });
  await opened.server.release(earlier, { state: "parked" });
  await opened.server.command("run-1", { kind: "steer", body: { content: "Go on." } });
  // A person's stop, queued before the resume's claim.
  const stopRow = stop ? await opened.server.command("run-1", { kind: "stop" }) : undefined;
  const calls = [];
  const events = [];
  let released;
  const first = new Promise((resolve) => (released = resolve));
  const runner = startRunner({
    store: opened.runners[0],
    name: "runner-1",
    ...TIMING,
    createLoop: createAdapterLoop(async (claim) => {
      calls.push(claim.from);
      return specOf(opened.runners[0], claim);
    }),
    onEvent: (event) => {
      events.push(event);
      if (event.type === "released" && event.runId === "run-1") released(event);
    },
  });
  t.after(() => runner.close());
  const release = await first;
  const commands = await opened.server.commands("run-1", 0);
  return { release, calls, events, row: await opened.server.runs.get("run-1"), stop: stopRow && commands.find((row) => row.id === stopRow.id) };
}

test("a claim resuming from a park whose handed sign-in won't read back ends failed in UNREADABLE_SIGN_IN, once, with no resume retry", async (t) => {
  const r = await resumed(t, async (store, claim) => {
    if (!(await handedSignInReadsBack(store, KEY, await store.runs.get(claim.runId)))) throw new ClaimRefused(UNREADABLE_SIGN_IN);
    throw new Error("the sign-in read back: not this test's case");
  });
  assert.deepEqual(r.calls, ["parked"], "one claim, a resume from the park");
  assert.equal(r.release.end, "failed", `ended failed, not parked again for a retry: ${JSON.stringify(r.release)}`);
  assert.equal(r.row.state, "failed", JSON.stringify(r.row));
  assert.equal(r.row.summary, UNREADABLE_SIGN_IN);
  assert.equal(r.row.backoffUntil ?? null, null, "no resume backoff");
  assert.equal(r.events.filter((event) => event.type === "released" && event.runId === "run-1").length, 1, "exactly one end");
});

test("a claim resuming from a park that is refused before any loop starts (the dispatch's: a harness this host never holds) ends failed in its words, once, with no resume retry", async (t) => {
  const words = "This server has 384 MB of memory and keeps 128 MB for itself; a claude-agent run needs about 288 MB more, so it can't start here. pi and codex runs fit.";
  const { NeverFits } = await import("../dist/runner/harness-loops.js");
  const opened = await stores();
  await queue(opened.server, "run-1");
  const earlier = await opened.server.claim("run-1", "runner-earlier", { leaseMs: 60_000 });
  await opened.server.release(earlier, { state: "parked" });
  await opened.server.command("run-1", { kind: "steer", body: { content: "Go on." } });
  const events = [];
  let released;
  const first = new Promise((resolve) => (released = resolve));
  const froms = [];
  // As the dispatch's resolve throws it: from start(), before any inner loop exists.
  const runner = startRunner({
    store: opened.runners[0],
    name: "runner-1",
    ...TIMING,
    createLoop: () => ({ start: async (claim) => (froms.push(claim.from), Promise.reject(new NeverFits(words))), command: async () => ({ later: "no loop" }), stop: async () => {} }),
    onEvent: (event) => {
      events.push(event);
      if (event.type === "released" && event.runId === "run-1") released(event);
    },
  });
  t.after(() => runner.close());
  const release = await first;
  const row = await opened.server.runs.get("run-1");
  assert.deepEqual(froms, ["parked"], "one claim, a resume from the park");
  assert.equal(release.end, "failed", `ended failed, not parked again for a retry: ${JSON.stringify(release)}`);
  assert.deepEqual([row.state, row.summary, row.backoffUntil ?? null], ["failed", words, null], JSON.stringify(row));
  assert.equal(events.filter((event) => event.type === "released" && event.runId === "run-1").length, 1, "exactly one end");
});

test("a claim resuming from a park whose records no longer cross the channel to its process (FrameTooLarge) ends failed in words naming the size and the limit, once, with no resume retry; the approval that woke it is answered that the run failed", async (t) => {
  // As the live Cursor run met it: a person's approval brought the run back, and the answer carrying its records was
  // past the channel's limit. No try can fit them: the run ends in words, never parked again on an answered approval.
  const { FrameTooLarge } = await import("../dist/runner/run-channel.js");
  const opened = await stores();
  await queue(opened.server, "run-1");
  const earlier = await opened.server.claim("run-1", "runner-earlier", { leaseMs: 60_000 });
  await opened.server.release(earlier, { state: "parked" });
  const approve = await opened.server.command("run-1", { kind: "approve", body: { approval: "acp-perm-1" } });
  const events = [];
  let released;
  const first = new Promise((resolve) => (released = resolve));
  const froms = [];
  const runner = startRunner({
    store: opened.runners[0],
    name: "runner-1",
    ...TIMING,
    createLoop: () => ({ start: async (claim) => (froms.push(claim.from), Promise.reject(new FrameTooLarge("an answer of 34369258 bytes is past the channel's 33554432"))), command: async () => ({ later: "no loop" }), stop: async () => {} }),
    onEvent: (event) => {
      events.push(event);
      if (event.type === "released" && event.runId === "run-1") released(event);
    },
  });
  t.after(() => runner.close());
  const release = await first;
  const row = await opened.server.runs.get("run-1");
  assert.deepEqual(froms, ["parked"], "one claim, a resume from the park");
  assert.equal(release.end, "failed", `ended failed, not parked again for a retry: ${JSON.stringify(release)}`);
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.match(row.summary ?? "", /34369258 bytes/, "the size");
  assert.match(row.summary ?? "", /33554432/, "the limit");
  assert.equal(row.backoffUntil ?? null, null, "no resume backoff");
  assert.equal(events.filter((event) => event.type === "released" && event.runId === "run-1").length, 1, "exactly one end");
  const answered = (await opened.server.commands("run-1", 0)).find((one) => one.id === approve.id);
  assert.equal(answered?.refused, endedReason("failed"), "the approval is answered that the run failed, never left untaken");
});

test("a claim resuming from a park whose turn's commit is past the channel's frame (TurnTooLarge) ends failed in those words, once, with no resume retry; the message that woke it is answered that the run failed", async (t) => {
  // A person's message brought the run back, and the turn it ran could not commit: the run ends in words, never parked
  // again to run that turn once more.
  const { TurnTooLarge } = await import("../dist/runner/run-channel.js");
  const opened = await stores();
  await queue(opened.server, "run-1");
  const earlier = await opened.server.claim("run-1", "runner-earlier", { leaseMs: 60_000 });
  await opened.server.release(earlier, { state: "parked" });
  const woke = await opened.server.command("run-1", { kind: "steer", body: { text: "Go on." } });
  const events = [];
  let released;
  const first = new Promise((resolve) => (released = resolve));
  const froms = [];
  const words = "turn result too large (37748811 bytes, frame 33554432)";
  const runner = startRunner({
    store: opened.runners[0],
    name: "runner-1",
    ...TIMING,
    createLoop: () => ({ start: async (claim) => (froms.push(claim.from), Promise.reject(new TurnTooLarge(words))), command: async () => ({ later: "no loop" }), stop: async () => {} }),
    onEvent: (event) => {
      events.push(event);
      if (event.type === "released" && event.runId === "run-1") released(event);
    },
  });
  t.after(() => runner.close());
  const release = await first;
  const row = await opened.server.runs.get("run-1");
  assert.deepEqual(froms, ["parked"], "one claim, a resume from the park");
  assert.equal(release.end, "failed", `ended failed, not parked again for a retry: ${JSON.stringify(release)}`);
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.equal(row.summary, words, "the run ends in the turn's words");
  assert.equal(row.backoffUntil ?? null, null, "no resume backoff: the end is for good");
  assert.equal(events.filter((event) => event.type === "released" && event.runId === "run-1").length, 1, "exactly one end");
  const answered = (await opened.server.commands("run-1", 0)).find((one) => one.id === woke.id);
  assert.equal(answered?.refused, endedReason("failed"), "the message is answered that the run failed, never left untaken");
});

test("a run whose claims end on a read with no room for its answer (ReadsBusy) is claimed again with a backoff, and fails in words after READS_BUSY_TRIES in a row; a claim that starts resets the count", async (t) => {
  const { ReadsBusy } = await import("../dist/runner/big-reads.js");
  const { READS_BUSY_TRIES } = await import("../dist/runner/runner.js");
  assert.equal(READS_BUSY_TRIES, 5);
  const opened = await stores();
  await queue(opened.server, "run-1");
  const events = [];
  let failed;
  const ended = new Promise((resolve) => (failed = resolve));
  const words = "a read of 209715200 bytes found no room in 120 s among the answers not yet pulled (the run's 0 of 268435456 bytes, the runner's 1006632960 of 1073741824); read it again";
  // Two busy claims, then one that gets its room and starts (ending interrupted on its own): the count restarts there, so
  // the run fails on the third busy claim in a row after it, never on the third busy claim in all.
  const script = ["busy", "busy", "interrupted", "busy", "busy", "busy"];
  const starts = [];
  const runner = startRunner({
    store: opened.runners[0],
    name: "runner-1",
    ...TIMING,
    interruptBackoffMs: 5,
    readsBusyTries: 3,
    createLoop: () => ({
      start: async () => {
        const step = script[starts.length] ?? "busy";
        starts.push(step);
        if (step === "busy") throw new ReadsBusy(words);
        return { state: "interrupted" };
      },
      command: async () => ({ later: "no loop" }),
      stop: async () => {},
    }),
    onEvent: (event) => {
      events.push(event);
      if (event.type === "released" && event.runId === "run-1" && event.end === "failed") failed(event);
    },
  });
  t.after(() => runner.close());
  await ended;
  const row = await opened.server.runs.get("run-1");
  assert.equal(starts.length, script.length, `claimed again after each busy claim until the third in a row: ${starts}`);
  assert.deepEqual(events.filter((event) => event.type === "released" && event.runId === "run-1").map((event) => event.end), ["interrupted", "interrupted", "interrupted", "interrupted", "interrupted", "failed"]);
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.equal(row.summary, `${words}; 3 claims in a row found no room for a read's answer, so the run ends`);
});

test("a claim resuming from a park whose MCP pin is refused on resume ends failed in the refusal's words, once, with no resume retry; a stop queued before it is answered that the run already failed", async (t) => {
  const words = `mcp:fake/COMPOSIO_MULTI_EXECUTE_TOOL can't be granted: ${META_REASON}`;
  const r = await resumed(t, async () => {
    throw new McpClaimRefused(words);
  }, { stop: true });
  assert.deepEqual(r.calls, ["parked"]);
  assert.equal(r.release.end, "failed", `ended failed, not parked again for a retry: ${JSON.stringify(r.release)}`);
  assert.equal(r.row.state, "failed", JSON.stringify(r.row));
  assert.equal(r.row.summary, words);
  assert.equal(r.row.backoffUntil ?? null, null, "no resume backoff");
  assert.equal(r.events.filter((event) => event.type === "released" && event.runId === "run-1").length, 1, "exactly one end");
  // The stop is answered in the words the store refuses a final run's untaken rows with: the run had already failed.
  assert.ok(r.stop, "the stop row is there");
  assert.notEqual(r.stop.takenAt, null, "answered");
  assert.equal(r.stop.refused, endedReason("failed"));
  assert.equal(r.stop.refused, "the run failed before this command was taken");
  assert.ok(!/ctx-|mcp-token|https?:/.test(r.stop.refused), "no pointer in its words");
});
