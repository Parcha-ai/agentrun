// A person's stop of a run in a process of its own (run-child-host.ts): its grace moves by what the process says its
// release still needs (releaseHeld), so a last copy that still moves is not cut by the kill at the grace's end.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const { childLoops } = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { launchBody } = await import("../dist/run-launch.js");

const RUN = "run-1";
/** What a stop gives a turn before its release's bound counts (run-child-host.ts STOP_GRACE_MS): taken off that bound
 *  here, so the whole grace is GRACE_MS. */
const TURN_MS = 30_000;
const GRACE_MS = 1_500;
const MARGIN_MS = 100;

/** A run's process that, once stopped, asks its runner for `heldMs` more and ends `stopsInMs` later. */
const stopsLate = (heldMs, stopsInMs) => `
  import { Socket } from "node:net";
  import { Channel } from ${JSON.stringify(new URL("../dist/runner/run-channel.js", import.meta.url).href)};
  const channel = new Channel(new Socket({ fd: 4, readable: true, writable: true }), { onClose: () => process.exit(0) });
  let ended;
  const end = new Promise((resolve) => (ended = resolve));
  channel.expose("loop", async (method) => {
    if (method === "start") {
      channel.post("runner", "log", ["the loop runs"]);
      await end;
      return { state: "interrupted" };
    }
    if (method !== "stop") return;
    if (${heldMs} > 0) channel.post("runner", "releaseHeld", [${heldMs}]);
    await new Promise((resolve) => setTimeout(resolve, ${stopsInMs}));
    ended();
  });
`;

async function stopped(t, heldMs, stopsInMs) {
  const { store, dir: data } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi", maxCostUsd: 40 }) });
  const claim = await store.claim(RUN, "runner-1", { leaseMs: 60_000 });
  const lines = [];
  const up = Promise.withResolvers();
  const log = (line) => (lines.push(line), line.includes("the loop runs") && up.resolve());
  const loop = childLoops({ deps: { store, data, sealKey: randomBytes(32), env: {} }, isolation: { kind: "process", why: "a test's runner" }, log, argv: [process.execPath, "--input-type=module", "-e", stopsLate(heldMs, stopsInMs)] })({
    signal: t.signal, journal: (one) => store.journal(one), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
    releaseBoundMs: GRACE_MS - MARGIN_MS - TURN_MS, releaseMarginMs: MARGIN_MS,
  });
  const ending = loop.start(claim).then((end) => end.state, () => "died");
  await Promise.race([up.promise, ending.then((end) => assert.fail(`ended before its stop: ${end}; ${lines.join("\n")}`))]);
  await loop.stop({ kind: "command", commandId: 1 });
  return { end: await ending, killed: lines.some((line) => line.includes("did not stop within its stop's grace")) };
}

test("a person's stop waits past its grace for a process whose release says it still gets further, and kills one that says nothing", { timeout: 60_000 }, async (t) => {
  assert.deepEqual(await stopped(t, 30_000, 2 * GRACE_MS), { end: "interrupted", killed: false });
  assert.deepEqual(await stopped(t, 0, 50_000), { end: "died", killed: true });
});

test("a run's own process asks its runner for a waiting stop, and hears its answer or that it is not known", { timeout: 60_000 }, async (t) => {
  const { store, dir: data } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi", maxCostUsd: 4 }) });
  const claim = await store.claim(RUN, "runner-1", { leaseMs: 60_000 });
  const lines = [];
  const asks = `
    import { Socket } from "node:net";
    import { Channel } from ${JSON.stringify(new URL("../dist/runner/run-channel.js", import.meta.url).href)};
    const channel = new Channel(new Socket({ fd: 4, readable: true, writable: true }), { onClose: () => process.exit(0) });
    channel.expose("loop", async (method) => {
      if (method !== "start") return;
      for (let i = 0; i < 3; i++) channel.post("runner", "log", ["heard " + await channel.call("runner", "stopFirst", []).catch(() => "not known")]);
      return { state: "interrupted" };
    });
  `;
  const answers = [async () => true, async () => false, async () => { throw new Error("the store did not answer"); }];
  const loop = childLoops({ deps: { store, data, sealKey: randomBytes(32), env: {} }, isolation: { kind: "process", why: "a test's runner" }, log: (line) => lines.push(line), argv: [process.execPath, "--input-type=module", "-e", asks] })({
    signal: t.signal, journal: (one) => store.journal(one), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text), stopFirst: () => answers.shift()(),
  });
  await loop.start(claim);
  assert.deepEqual(lines.flatMap((line) => /heard (.*)$/.exec(line)?.[1] ?? []), ["true", "false", "not known"]);
});
