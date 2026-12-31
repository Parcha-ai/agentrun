// A wake that a run set on itself, once the run's last turn broke off with nobody stopping it (at its model login's plan
// limit: host-model-login.test.mjs): it opens the run, with the scripted command line harnesses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { WAKE_BEHIND_TURN, WAKE_NOT_ITS_OWN, RUN_STOPPED, WAKE_RESTS, wakeTarget } from "../dist/run-wakes.js";
import { openStore } from "../dist/store/index.js";
import { runEntries, server } from "./goes-on-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { quickClock, until } from "./trigger-support.mjs";

const SETS = `Calls ${JSON.stringify([["wake", { action: "set", reason: "Look again.", in_s: 3600 }]])}`;

/** A run whose every turn sets a wake an hour off and ends as `more` says. `up`: told the server before the run starts. */
async function broken(t, harness, more, { up, ...options } = {}) {
  await serverStoreOnTarget();
  const at = await server(t, { triggerClock: quickClock, ...options });
  up?.(at);
  const run = await at.start("keeper", { harness, more: `\n${SETS}\nEvery turn so.\n${more}` });
  const { api, store, lines } = at;
  /** Its end after `n` messages. */
  const over = (n) => until(async () => (await store.commands(run, 0)).filter(({ kind }) => kind === "steer").length >= n && (await store.runs.get(run)).endedAt !== null, 60_000, `end ${n}`).catch((error) => { throw new Error(`${error.message}\n${lines.slice(-12).join("\n")}`); });
  let made = 0;
  /** The firing of a wake of the run's own that is due now, once it is settled; with `waits`, once it is put to wait. */
  const wake = async ({ waits = false } = {}) => {
    const id = `own-${++made}`, nextAt = Date.now() + 300;
    await store.triggers.create({ id, agentId: "keeper", name: id, enabled: true, source: { kind: "schedule", at: new Date(nextAt).toISOString() }, target: wakeTarget(run, { by: "run", reason: "Look again." }), nextAt, catchupWindowS: 3_600 });
    const [{ status, reason }] = await until(async () => { const fired = await store.triggers.firings(id); return fired.length > 0 && (fired[0].status !== "due" || (waits && fired[0].reason !== null)) && fired; }, 60_000, `the firing of ${id}`);
    return [status, reason];
  };
  const view = async () => (await api("GET", `/runs/${run}`)).body;
  const ends = async () => (await runEntries(store, run)).filter(({ kind }) => kind === "agentrun.end").map(({ data }) => data);
  await over(0);
  return { ...at, run, over, wake, view, ends };
}

for (const [harness, what, more, summary] of [
  ["claude-agent", "broke off", "End interrupted.", "the turn was interrupted"],
  ["codex", "broke off", "End interrupted.", "the turn was interrupted"],
]) {
  test(`${harness}: a turn that ${what} is opened by the run's own wake, three times in a row at most; a Stop after the third is kept and takes broke_off away, and it opens again after the person's message`, { timeout: 280_000 }, async (t) => {
    const { api, store, run, over, wake, view, ends } = await broken(t, harness, more);
    const first = await view();
    assert.deepEqual([(await ends())[0].state, typeof first.wake?.at, first.wake_held], ["stopped", "string", undefined], `it reads when its wake comes: ${JSON.stringify([await ends(), first.status, first.error])}`);
    for (let n = 1; n <= 3; n++) {
      assert.deepEqual(await wake(), ["sent", null], `opening ${n}`);
      await over(n);
    }
    assert.deepEqual((await ends()).map(({ brokeOff, byItself, summary }) => [brokeOff, byItself, summary]), [[true, true, summary], [true, true, summary], [true, true, summary], [undefined, true, `${summary}. It woke three times and gave no answer, so it waits for you.`]]);
    assert.deepEqual([(await view()).wake, (await view()).pending, await wake({ waits: true })], [undefined, { kind: "stopped", broke_off: true }, ["due", WAKE_BEHIND_TURN]], "it waits for the person");
    assert.equal((await api("POST", `/runs/${run}/stop`)).body.stopped, true, "a stop is kept though no wake would open it");
    assert.deepEqual((await view()).pending, { kind: "stopped" });
    assert.deepEqual((await store.triggers.firings("own-4")).map(({ status, reason }) => [status, reason]), [["skipped", RUN_STOPPED]], "the stop ends the wake that waited");
    assert.ok((await api("POST", `/runs/${run}/messages`, { content: "Go on." })).status < 300);
    await over(4);
    assert.deepEqual([(await ends()).at(-1).brokeOff, await wake()], [true, ["sent", null]]);
    await over(5);
  });
}

test("a run its own wake opened goes on from that message on: it reads as working before a runner has it, and as waiting once it parked for what no message answers", { timeout: 150_000 }, async (t) => {
  const { store, run, wake, view, closeRunner } = await broken(t, "claude-agent", "End interrupted.");
  assert.deepEqual([(await view()).status, (await view()).pending?.kind], ["input_required", "stopped"]);
  await closeRunner();
  assert.deepEqual(await wake(), ["sent", null]);
  assert.equal((await store.runs.get(run)).runner, null, "nobody has it yet");
  const { status, state, pending } = await view();
  assert.deepEqual([status, state, pending], ["working", "working", null]);
  // A subagent's entries stand after the root's own, its end among them: they begin no turn of the run.
  const reads = async () => { const now = await view(); return [now.status, now.state]; };
  const claim = await store.claim(run, "another", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const subagent = await journal.mintId();
  await commitWrites(journal, [{ type: "conversation", value: { id: subagent } }, { type: "entry", value: { id: await journal.mintId(), conversationId: subagent, kind: "pi.user", model: [{ role: "user", content: "Look it up." }] } }], BACKGROUND_CONTEXT);
  await store.release(claim);
  assert.deepEqual([(await store.runs.get(run)).state, ...(await reads())], ["running", "working", "working"]);
  // A runner takes it and parks it before any turn begins: the wake's message waits there untaken, so the run is not going on.
  await store.release(await store.claim(run, "a third", { leaseMs: 60_000 }), { state: "parked", messagesWait: true });
  assert.deepEqual(await reads(), ["input_required", "idle"]);
  // Nor is it by a trigger's message that comes after that park.
  await store.command(run, { kind: "steer", body: { message_id: "later", text: "Look again.", answers: false } });
  assert.deepEqual([(await store.runs.get(run)).state, ...(await reads())], ["parked", "input_required", "idle"]);
});

for (const [what, more, act] of [
  ["a Stop at rest", "End interrupted.", "stop"],
  ["a cancel at rest", "End interrupted.", "cancel"],
]) {
  test(`${what}: the run's own wake opens nothing`, { timeout: 150_000 }, async (t) => {
    const { api, store, run, wake, view } = await broken(t, "claude-agent", more);
    const atRest = (await view()).pending;
    assert.ok((await api("POST", `/runs/${run}/${act}`)).status < 300);
    const before = (await store.commands(run, 0)).filter(({ kind }) => kind === "steer").length;
    assert.equal((await view()).wake, undefined);
    assert.deepEqual([atRest, (await view()).pending], [{ kind: "stopped", broke_off: true }, act === "stop" ? { kind: "stopped" } : null], "it broke off, until somebody stops it");
    assert.equal((await wake())[0], "skipped");
    assert.equal((await store.commands(run, 0)).filter(({ kind }) => kind === "steer").length, before);
  });
}

for (const [what, more, state] of [["is over", "", "ended"], ["broke off", "End interrupted.", "stopped"], ["failed", "Fail with The model is away.", "failed"]]) {
  test(`a wake that an earlier version's server set at a turn that ${what} comes to rest once: it opens nothing and is not tried again`, { timeout: 150_000 }, async (t) => {
    const { api, store, run, over, view } = await broken(t, "claude-agent", more);
    const { epoch } = await store.runs.get(run), id = "an-earlier-server's", nextAt = Date.now() + 1_500, own = (await view()).wake;
    const target = wakeTarget(run, { by: "run", goal: true, reason: "The report is not written yet." });
    await store.triggers.create({ id, agentId: "keeper", name: "goal", enabled: true, source: { kind: "schedule", at: new Date(nextAt).toISOString() }, target: { ...target, wake: { ...target.wake, opens: epoch } }, nextAt, catchupWindowS: 3_600 });
    assert.deepEqual((await view()).wake, own, "the run's read names no such wake");
    await until(async () => { const [fired] = await store.triggers.firings(id); return fired !== undefined && fired.status !== "due"; }, 60_000, "the wake's firing");
    const stands = async () => {
      const [fired, row, now] = [await store.triggers.firings(id), await store.triggers.get(id), await store.runs.get(run)];
      return [fired.map(({ status, reason, retryAt }) => [status, reason, retryAt]), row.enabled, row.nextAt, row.disabled?.reason, now.state, now.epoch, (await store.commands(run, 0)).filter(({ kind }) => kind === "steer").length];
    };
    const rested = [[["skipped", WAKE_NOT_ITS_OWN, null]], false, null, WAKE_RESTS, state, epoch, 0];
    assert.deepEqual(await stands(), rested);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    assert.deepEqual(await stands(), rested, "no second try");
    if (state === "failed") return;
    assert.ok((await api("POST", `/runs/${run}/messages`, { content: "Go on." })).status < 300);
    await over(1);
  });
}

test("a turn that broke off, its run ended by the runner that took it up: nobody there saw who ended it, so no wake opens it until a person writes, and the run, its list and the wake's row say that it is held", { timeout: 150_000 }, async (t) => {
  // The first runner is lost as it writes the run's end: the turn's own end is on the record by then.
  let at, lost = 0;
  const { api, store, run, over, wake, view, ends } = await broken(t, "claude-agent", "End interrupted.", {
    up: (made) => (at = made),
    runnerTiming: { leaseMs: 5_000, renewEveryMs: 1_000, stopMarginMs: 1_000, pollMs: 20, commandPollMs: 30 },
    failJournalCommit: (_n, batches) => {
      if (lost > 0 || !JSON.stringify(batches).includes('"agentrun.end"')) return undefined;
      lost += 1;
      void at.crashRunner();
      return new Error("the runner is lost");
    },
  });
  assert.equal(lost, 1);
  assert.deepEqual((await ends()).map(({ state, brokeOff }) => [state, brokeOff]), [["stopped", undefined]]);
  const says = async () => {
    const listed = (await api("GET", "/runs")).body.runs.find((one) => one.run_id === run);
    const row = (await api("GET", "/triggers")).body.triggers.find((one) => one.target.run_id === run && one.enabled);
    return [(await view()).wake_held, listed.wake_held, row.wake_held, typeof row.next_at];
  };
  assert.deepEqual(await says(), [true, true, true, "string"], "its own wake, an hour off, is held");
  assert.deepEqual([(await view()).wake, await wake()], [undefined, ["skipped", RUN_STOPPED]]);
  assert.deepEqual((await store.commands(run, 0)).filter(({ kind }) => kind === "steer"), []);
  assert.deepEqual(await says(), [true, true, true, "string"], "held on");
  assert.ok((await api("POST", `/runs/${run}/messages`, { content: "Go on." })).status < 300);
  await over(1);
  assert.deepEqual([await says(), typeof (await view()).wake?.at], [[undefined, undefined, undefined, "string"], "string"], "free again after a person's message, though that turn broke off too");
});

test("a person who writes just as a wake looks at the run stops nothing: the wake comes after that turn", { timeout: 150_000 }, async (t) => {
  // The server's own store: `between` runs once the run was read for the wake that came due, before the store is asked
  // whether that wake opens it. Reads of the run ask too, about any of its wakes: not those.
  let between;
  const { api, store, run, over, wake } = await broken(t, "claude-agent", "End interrupted.", { openStore: async (options) => {
    const opened = await openStore(options);
    const { opensEnd } = opened.triggers;
    opened.triggers.opensEnd = async (id, ...asked) => {
      const first = id.startsWith("own-") && (await opened.triggers.pending(id)).length > 0 ? between : undefined;
      if (first) between = undefined;
      await first?.();
      return opensEnd.call(opened.triggers, id, ...asked);
    };
    return opened;
  } });
  let written;
  between = async () => { written = (await api("POST", `/runs/${run}/messages`, { content: "Go on." })).status; };
  assert.deepEqual([await wake(), written], [["sent", null], 202]);
  await over(2);
  assert.deepEqual((await store.commands(run, 0)).filter(({ kind }) => kind === "steer").map(({ body }) => body.origin?.kind), [undefined, "trigger"]);
});
