// A message its run can't be handed is tried again after a pause that grows, and is refused by name after the last one. A
// stop or a cancel waits for no such pause, and only an end that left the message counts. A run that waits on a question or
// an approval tries its answer the same way, and once that is refused it waits as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { sendCommand } from "../dist/runner/commands.js";
import { suiteTools } from "../dist/runner/conformance/harness.js";
import { journalEntries, messagesOf } from "../dist/runner/journal-reader.js";
import { quiet } from "../dist/runner/loop.js";
import { startRunner } from "../dist/runner/runner.js";
import { refusedMessagesOf, viewOverStore } from "../dist/store-view.js";
import { askPerson, askPersonExtension } from "../dist/tools.js";
import { Unanswered } from "../dist/store/index.js";
import { NEVER_DELIVERED } from "../dist/store/store.js";
import * as claude from "./conformance-claude-agent.mjs";
import * as codex from "./conformance-codex.mjs";
import * as pi from "./conformance-pi-adapter.mjs";
import { hostToolsOf } from "./host-tools-of.mjs";
import { commandRow, queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const VIEW_DEPS = { origin: "https://run.test", serverSecrets: () => [] };
const PAUSES = [5_000, 15_000, 45_000, 120_000];
const HARNESSES = [
  ["Pi", pi.piAdapterSpec, pi.closeOpenSessions],
  ["Claude Code", claude.claudeAgentSpec, claude.closeOpenSessions],
  ["Codex", codex.codexSpec, codex.closeOpenSessions],
];
const steer = (text, more = {}) => ({ kind: "steer", body: { text, ...more } });

/** A run that ended once, on a runner whose loop hands on no steer `held` names; its claims are counted. */
async function endedRun(t, [name, specOf, close], held) {
  const { server, runners: [store], clock } = await stores();
  const { tools } = suiteTools();
  const spec = specOf({ tools, script: [{ say: "first answer" }, { sayLastSteer: true }, { sayLastSteer: true }, { sayLastSteer: true }], hooks: quiet, received: () => {} }, name === "Claude Code" ? {} : { requests: [] });
  const inner = createAdapterLoop(spec);
  const seen = { claims: 0 };
  const createLoop = (deps) => {
    const loop = inner(deps);
    return {
      ...loop,
      start: (claim) => { seen.claims++; return loop.start(claim); },
      command: (command) => (command.kind === "steer" && held(command.body.text) ? Promise.resolve({ later: "not handed over" }) : loop.command(command)),
    };
  };
  await queue(server, "run");
  let runner;
  const start = () => { runner = startRunner({ store, createLoop, name: "runner-a", ...STEADY_LEASE, pollMs: 10, commandPollMs: 10 }); };
  start();
  t.after(async () => { await runner.close(); await close(); });
  const run = () => server.runs.get("run");
  const final = () => until(async () => { const now = await run(); return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null ? now : undefined; }, "the run to end", 20_000);
  /** The run opened again and let go by its `count`th claim, waiting. The claims are read before the run: read after it, a
   *  claim that began in between passes for one let go, and the test goes on before the pause is written. */
  const waiting = (count) => until(async () => { const claims = seen.claims; const now = await run(); return claims === count && now.state === "running" && now.runner === null ? now : undefined; }, `the wait after claim ${count}`, 20_000);
  const answers = async () => messagesOf(await journalEntries(server.readJournal("run"), BACKGROUND_CONTEXT)).filter((message) => message.role === "model").map((message) => message.text);
  await final();
  return { server, store, clock, seen, final, waiting, answers, pause: () => runner.close(), start };
}

const left = (run, clock) => run.backoffUntil - (Date.now() + clock.skewMs);

for (const harness of HARNESSES) {
  const [name] = harness;

  test(`${name}: a message no claim can hand over is tried again after growing pauses, then refused, and the run keeps its end`, { timeout: 90_000 }, async (t) => {
    const { server, clock, seen, final, waiting, answers } = await endedRun(t, harness, () => true);
    const row = await server.runs.reopen("run", steer("Never."));
    for (const [i, pause] of PAUSES.entries()) {
      const now = await waiting(i + 3);
      const ahead = left(now, clock);
      assert.ok(ahead > pause - 4_000 && ahead <= pause, `pause ${i + 1} is ${pause} ms: ${ahead} left`);
      clock.skewMs += pause;
    }
    const end = await final();
    assert.equal(end.state, "ended");
    assert.equal(seen.claims, 7, "its first turn's claim, then six that tried the message");
    const refused = await commandRow(server, "run", row.id);
    assert.equal(refused.refused, NEVER_DELIVERED);
    assert.equal(refused.body.text, "Never.", "still readable");
    assert.deepEqual((await server.refusedMessages("run")).map((message) => message.id), [row.id], "shown on the run");
    assert.equal((await answers()).length, 1, "no turn began");
  });

  test(`${name}: a message handed over after a pause is answered once`, { timeout: 90_000 }, async (t) => {
    let shut = true;
    const { server, clock, final, waiting, answers } = await endedRun(t, harness, () => shut);
    const first = await server.runs.reopen("run", steer("Later."));
    await waiting(3);
    shut = false;
    clock.skewMs += PAUSES[0];
    await until(async () => (await answers()).length === 2, "the first message's answer", 20_000);
    await final();
    assert.equal((await commandRow(server, "run", first.id)).refused, null);
    assert.ok((await answers())[1].includes("Later."));
  });

  test(`${name}: the messages behind one that is refused are answered once each, in order`, { timeout: 90_000 }, async (t) => {
    const { server, clock, final, waiting, answers, pause, start } = await endedRun(t, harness, (text) => text === "Never.");
    await pause();
    const never = await server.runs.reopen("run", steer("Never."));
    const behind = [await sendCommand(server, "run", steer("Second.")), await sendCommand(server, "run", steer("Third."))];
    start();
    for (const i of PAUSES.keys()) {
      if ((await commandRow(server, "run", never.id)).refused !== null) break;
      await waiting(i + 3);
      clock.skewMs += PAUSES[i];
    }
    await until(async () => (await Promise.all(behind.map((row) => commandRow(server, "run", row.id)))).every((row) => row.takenAt !== null), "both messages taken", 20_000);
    await final();
    assert.equal((await commandRow(server, "run", never.id)).refused, NEVER_DELIVERED);
    assert.match((await answers()).slice(1).join(" "), /^(?:echo: )?Second\.\s*(?:echo: )?Third\.$/);
    for (const row of behind) assert.equal((await commandRow(server, "run", row.id)).refused, null);
  });
}

const PI = HARNESSES[0];

for (const kind of ["stop", "cancel"]) {
  test(`a ${kind} waits for no pause, and the waiting message is not run first`, { timeout: 60_000 }, async (t) => {
    let shut = true;
    const { server, final, waiting, answers } = await endedRun(t, PI, () => shut);
    const row = await server.runs.reopen("run", steer("Wait."));
    await waiting(3);
    shut = false;
    const began = Date.now();
    await sendCommand(server, "run", { kind, body: {} });
    const end = await final();
    assert.ok(Date.now() - began < 4_000, "before the pause was over");
    assert.equal(end.state, "stopped", JSON.stringify(end));
    assert.notEqual((await commandRow(server, "run", row.id)).refused, null);
    assert.equal((await answers()).length, 1);
  });
}

test("a stop whose own end was refused keeps its wait beside a waiting message", { timeout: 60_000 }, async (t) => {
  const { server, store, waiting, pause, clock } = await endedRun(t, PI, () => true);
  await server.runs.reopen("run", steer("Wait."));
  await waiting(3);
  await pause();
  const stop = await sendCommand(server, "run", { kind: "stop", body: {} });
  assert.deepEqual(await server.runs.claimable(), ["run"], "a stop not tried yet passes the pause");
  // The stop's end refused once: a claim counts the try and gives the run back with its wait.
  const [claim] = await store.runs.claimMany("runner-b", 1, { leaseMs: 60_000 });
  await store.retry(claim, stop.id);
  await store.release(claim, { state: "running", backoffUntil: Date.now() + clock.skewMs + 5_000 });
  assert.deepEqual(await server.runs.claimable(), []);
});

test("a claim lost or given back in the pause's try does not count the message", { timeout: 60_000 }, async (t) => {
  const { server, store, waiting, pause, clock } = await endedRun(t, PI, () => true);
  const row = await server.runs.reopen("run", steer("Wait."));
  await waiting(3);
  await pause();
  const tries = async () => (await commandRow(server, "run", row.id)).tries;
  assert.equal(await tries(), 2);
  clock.skewMs += PAUSES[0];
  const [given] = await store.runs.claimMany("runner-b", 1, { leaseMs: 60_000 });
  await store.release(given, { cut: "drain" });
  const [lost] = await store.runs.claimMany("runner-b", 1, { leaseMs: 1_000 });
  assert.ok(lost);
  clock.skewMs += 2_000;
  assert.equal((await store.runs.claimMany("runner-c", 1, { leaseMs: 60_000 })).length, 1, "taken over");
  assert.equal(await tries(), 2);
});

/** A run that waits on a person (`asks`: "question" or "approval"), on a runner that, while `shut`, hands on no message and
 *  opens no loop on an approval's answer. */
async function askingRun(t, [name, specOf, close], asks) {
  const { server, runners: [store], clock } = await stores();
  const { tools, ran } = suiteTools();
  const script = asks === "question" ? [{ call: "ask_person", args: { question: "Which region?" } }, { sayLastSteer: true }] : [{ call: "asked" }, { say: "done" }];
  const options = { Pi: { requests: [], extensions: [askPersonExtension] }, "Claude Code": {}, Codex: { requests: [] } }[name];
  const spec = specOf({ tools, script, hooks: quiet, received: () => {} }, options);
  const withAsk = async (claim, run) => {
    const given = await spec(claim, run);
    return { ...given, session: { ...given.session, tools: hostToolsOf({}, ["ask_person"], BACKGROUND_CONTEXT, new Map(), [askPerson]) } };
  };
  const inner = createAdapterLoop(asks === "question" && name !== "Pi" ? withAsk : spec);
  const seen = { claims: 0, shut: true };
  const createLoop = (deps) => {
    const loop = inner(deps);
    return {
      ...loop,
      start: (claim) => {
        seen.claims++;
        if (seen.shut && seen.claims > 1 && asks === "approval") return Promise.reject(new Error("no loop opened"));
        return loop.start(claim);
      },
      command: (command) => (seen.shut && command.kind === "steer" ? Promise.resolve({ later: "not handed over" }) : loop.command(command)),
    };
  };
  await queue(server, "run");
  const events = [];
  let runner;
  const start = (name = "runner-a") => { runner = startRunner({ store, createLoop, name, ...STEADY_LEASE, pollMs: 10, commandPollMs: 10, resumeBackoffMs: 10, onEvent: (event) => events.push(event) }); };
  start();
  t.after(async () => { await runner.close(); await close(); });
  /** The run at rest after its `count`th claim. The claims are read before the run, as in `waiting` above. */
  const rests = (count) => until(async () => { const claims = seen.claims; const now = await server.runs.get("run"); return claims === count && now.state === "parked" && now.runner === null ? now : undefined; }, `the wait after claim ${count}`, 20_000);
  const final = () => until(async () => { const now = await server.runs.get("run"); return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null ? now : undefined; }, "the run to end", 20_000);
  const view = () => viewOverStore(server, "run", VIEW_DEPS);
  await rests(1);
  const refused = async (id) => until(async () => (await commandRow(server, "run", id)).refused ?? undefined, "the refusal", 20_000);
  return { server, store, clock, seen, events, ran, rests, final, view, refused, asked: (await view()).pending, pause: () => runner.close(), start };
}

for (const harness of HARNESSES) {
  test(`${harness[0]}: an answer no claim can hand over is refused after its pauses, the question still waits, and the next answer counts`, { timeout: 90_000 }, async (t) => {
    const { server, clock, seen, events, rests, final, view, refused, asked } = await askingRun(t, harness, "question");
    const row = await sendCommand(server, "run", steer("Oregon.", { message_id: "m-1", reopens: false }));
    for (const [i, pause] of PAUSES.entries()) {
      const ahead = left(await rests(i + 3), clock);
      assert.ok(ahead > pause - 4_000 && ahead <= pause, `pause ${i + 1} is ${pause} ms: ${ahead} left`);
      clock.skewMs += pause;
    }
    assert.equal(await refused(row.id), NEVER_DELIVERED);
    await rests(7);
    const now = await view();
    assert.equal(asked.kind, "question");
    assert.deepEqual([now.status, now.pending], ["input_required", asked], "asked, not answered");
    assert.deepEqual((await server.refusedMessages("run")).map(({ body }) => [body.message_id, body.text]), [["m-1", "Oregon."]]);
    // The next answer is left once too: the run rests again, and the refusal before it is not said a second time.
    await sendCommand(server, "run", steer("Virginia.", { message_id: "m-2", reopens: false }));
    await rests(9);
    assert.deepEqual(events.filter((event) => event.type === "refused").map(({ commandId, reason }) => [commandId, reason]), [[row.id, NEVER_DELIVERED]]);
    assert.deepEqual(events.filter((event) => event.type === "error"), []);
    seen.shut = false;
    clock.skewMs += PAUSES[0];
    assert.equal((await final()).state, "ended");
    const answer = messagesOf(await journalEntries(server.readJournal("run"), BACKGROUND_CONTEXT)).findLast((message) => message.role === "model").text;
    assert.match(answer, /Virginia\./);
    assert.doesNotMatch(answer, /Oregon/);
  });

  test(`${harness[0]}: an approval no claim can act on is refused, the call still waits, and the next approval runs it once`, { timeout: 60_000 }, async (t) => {
    const { server, seen, ran, rests, final, view, refused, asked } = await askingRun(t, harness, "approval");
    const callId = (await journalEntries(server.readJournal("run"), BACKGROUND_CONTEXT)).find((entry) => entry.kind === "agentrun.ask").data.callId;
    const approve = { kind: "approve", body: { approval: callId } };
    await refused((await sendCommand(server, "run", approve)).id);
    await rests(seen.claims);
    const now = await view();
    assert.deepEqual([now.status, now.pending], ["input_required", asked], "asked, not answered");
    assert.equal(ran.asked, 0);
    seen.shut = false;
    await sendCommand(server, "run", approve);
    assert.equal((await final()).state, "ended");
    assert.equal(ran.asked, 1);
  });
}

test("a stop waits for no pause of an answer's", { timeout: 60_000 }, async (t) => {
  const { server, rests, final } = await askingRun(t, PI, "question");
  await sendCommand(server, "run", steer("Oregon.", { reopens: false }));
  await rests(3);
  const began = Date.now();
  await sendCommand(server, "run", { kind: "stop", body: {} });
  assert.equal((await final()).state, "stopped");
  assert.ok(Date.now() - began < 4_000, "before the pause was over");
});

/** A run waiting on a question, one answer of it refused at a pause. `said`: every refusal its runners reported. */
async function refusedAtPause(t, arrange = () => {}) {
  const run = await askingRun(t, PI, "question");
  arrange(run.store);
  const row = await sendCommand(run.server, "run", steer("Oregon.", { reopens: false }));
  for (const [i, pause] of PAUSES.entries()) {
    await run.rests(i + 3);
    run.clock.skewMs += pause;
  }
  assert.equal(await run.refused(row.id), NEVER_DELIVERED);
  // The store shows the run parked before the runner has reported; "released" comes after the refusals of the same release.
  await until(() => run.events.filter((event) => event.type === "released").length === 7, "the runner to say it released claim 7", 20_000);
  const said = () => run.events.filter((event) => event.type === "refused").map(({ commandId, reason }) => [commandId, reason]);
  assert.deepEqual(said(), [[row.id, NEVER_DELIVERED]]);
  return { ...run, row, said };
}

const releaseUnanswered = (store) => {
  const release = store.release.bind(store);
  store.release = async (claim, options) => {
    const refused = await release(claim, options);
    if (refused.length) throw new Unanswered("its commit", 1);
    return refused;
  };
};

/** The release that refuses (the seventh claim's, at epoch 13) is answered Unanswered, and lands only after the claims are next read. */
const releaseLandsLate = (store) => {
  const release = store.release.bind(store);
  const claimsOf = store.runs.claimsOf.bind(store.runs);
  let unanswered = false, land;
  store.release = async (claim, options) => {
    if (unanswered || claim.epoch !== 13) return release(claim, options);
    unanswered = true;
    land = () => release(claim, options);
    throw new Unanswered("its commit", 1);
  };
  store.runs.claimsOf = async (name) => {
    const held = await claimsOf(name);
    const late = land;
    land = undefined;
    await late?.();
    return held;
  };
};

for (const [title, arrange] of [
  ["a message refused at a pause is not reported again when the run ends"],
  ["a message refused by a release that landed unanswered is still reported once", releaseUnanswered],
  ["a message refused by a release that landed after the claims were read is still reported once", releaseLandsLate],
]) {
  test(title, { timeout: 60_000 }, async (t) => {
    const { server, seen, final, pause, row, said } = await refusedAtPause(t, arrange);
    seen.shut = false;
    await sendCommand(server, "run", steer("Virginia.", { reopens: false }));
    assert.equal((await final()).state, "ended");
    await pause();
    assert.deepEqual(said(), [[row.id, NEVER_DELIVERED]]);
  });
}

for (const [how, name] of [["its loop", "runner-a"], ["a second runner with no loop", "runner-b"]]) {
  test(`a run stopped by ${how} reports each refused message once, and not again when it ends after a reopen`, { timeout: 60_000 }, async (t) => {
    const { server, store, seen, final, pause, start, row, said } = await refusedAtPause(t);
    await pause();
    const waiting = await sendCommand(server, "run", steer("Virginia.", { reopens: false }));
    const stop = await sendCommand(server, "run", { kind: "stop", body: {} });
    if (name === "runner-b") {
      // A stop with a failed try only ends its run: the next claim starts no loop.
      const [claim] = await store.runs.claimMany("runner-c", 1, { leaseMs: 60_000 });
      await store.retry(claim, stop.id);
      await store.release(claim, { state: "parked" });
    }
    const claims = seen.claims;
    start(name);
    assert.equal((await final()).state, "stopped");
    await pause();
    assert.equal(seen.claims, claims + (name === "runner-b" ? 0 : 1));
    const byEnd = (await commandRow(server, "run", waiting.id)).refused;
    assert.notEqual(byEnd, null);
    const once = [[row.id, NEVER_DELIVERED], [waiting.id, byEnd]];
    assert.deepEqual(said(), once);
    seen.shut = false;
    start(name);
    await server.runs.reopen("run", steer("Go on."));
    assert.equal((await final()).state, "ended");
    await pause();
    assert.deepEqual(said(), once);
  });
}

test("a wake's message that is refused is shown on the run", { timeout: 60_000 }, async (t) => {
  const { server, clock, waiting, final } = await endedRun(t, PI, () => true);
  await server.runs.reopen("run", steer("Look again.", { message_id: "m-wake", answers: false, origin: { trigger_id: "t-1" } }));
  for (const [i, pause] of PAUSES.entries()) {
    await waiting(i + 3);
    clock.skewMs += pause;
  }
  await final();
  const read = await viewOverStore(server, "run", VIEW_DEPS);
  assert.deepEqual(refusedMessagesOf(await server.refusedMessages("run"), (text) => text).map(({ message_id, reason }) => [message_id, reason]), [["m-wake", NEVER_DELIVERED]]);
  assert.equal(read.status, "completed");
});
