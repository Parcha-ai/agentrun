// A machine somebody else made, that runs work on (serve/src/workspace/existing-computer.ts). Two mistakes to catch: two
// runs at work on one machine, and a call to a machine that does not run, which would wake what its owner paused. So the
// holds are taken on the real store, by claims it gave, and the wait runs on a clock and a host of the test's own, which
// count every open. The machine's id is its owner's: no refusal here may hold it, or another run's id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { askHost, besideLearningJudge, computerAskOf, LEARNING_ASK_PREFIX, LEARNING_JUDGE_MS, startLearningRelay, writeLearningJudge } from "../dist/learning-judge.js";
import { mintSecret, verify } from "../dist/standard-webhooks.js";
import { existingComputerKey, holdExisting, openWhenReady, READY_EVERY_MS, READY_FOR_MS } from "../dist/workspace/existing-computer.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { hookServer } from "./trigger-support.mjs";

const MACHINE = { provider: "archil", id: "machine-0a1b2c" };
const KEY = existingComputerKey(MACHINE.provider, MACHINE.id);

/** A store with runs `ids`, nobody's yet. `claim(run)`: a claim of it, by a runner of its own. */
async function world(t, ...ids) {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  for (const id of ids) await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: "Look." } });
  let runners = 0;
  const claim = async (run, leaseMs = 60_000) => (await store.claim(run, `runner-${++runners}`, { leaseMs })) ?? assert.fail(`${run} was not claimed`);
  const hold = (claimed, machine = MACHINE) => holdExisting(store, machine, claimed, () => clock.now);
  return { store, clock, claim, hold, row: () => store.settings.get(KEY) };
}
const end = (store, claim) => store.runs.update(claim, { state: "ended", outcome: "completed", summary: "over" });
const refused = async (work) => {
  const error = await work.then(() => assert.fail("it was given the machine"), (thrown) => thrown);
  assert.equal(error.code, "computer_unavailable", error.stack);
  assert.ok(!error.message.includes(MACHINE.id) && !/run-\d/.test(error.message), error.message);
  return error.message;
};

test("a machine is one run's at a time: another run is refused while it goes and while it waits for a person, and gets it once it has ended", async (t) => {
  const { store, claim, hold, row } = await world(t, "run-1", "run-2");
  const [first, second] = [await claim("run-1"), await claim("run-2")];
  await hold(first);
  const kept = await row();
  assert.match(await refused(hold(second)), /in use by another run/);
  await store.release(first, { state: "parked", wakeAt: T0 });
  await refused(hold(second));
  assert.deepEqual(await row(), kept, "a refused claim leaves the row as it was");
  const back = await claim("run-1");
  await end(store, back);
  const next = await hold(second);
  assert.ok(next.holder > kept.holder, `${next.holder} is higher than ${kept.holder}`);
  assert.equal((await row()).run, "run-2");
});

test("a run whose turn a person stopped keeps its machine, since a message goes on with it; a cancel frees the machine, and so does a purge", async (t) => {
  const { store, claim, hold, row } = await world(t, "run-1", "run-2", "run-3");
  const stop = async (one) => {
    await store.runs.update(one, { state: "stopped", outcome: "stopped", summary: "the turn was interrupted" });
    assert.equal((await store.runs.get(one.runId)).state, "stopped");
  };
  const [first, second] = [await claim("run-1"), await claim("run-2")];
  const held = await hold(first);
  await stop(first);
  assert.match(await refused(hold(second)), /once that one has ended or is cancelled$/);
  const message = await store.runs.reopen("run-1", { kind: "steer", body: { content: "Go on." } });
  const again = await claim("run-1");
  await store.take(again, message.id);
  assert.ok((await hold(again)).holder > held.holder, "the run goes on on its own machine");
  await stop(again);
  await refused(hold(second));
  assert.equal(await store.runs.cancelStopped("run-1"), true);
  await hold(second);
  assert.equal((await row()).run, "run-2");
  await stop(second);
  const third = await claim("run-3");
  await refused(hold(third));
  await store.runs.purge("run-2", { meters: null, spend: { usd: 0 }, learning: null });
  await hold(third);
  assert.equal((await row()).run, "run-3");
});

test("of two runs that come for a machine at once, one gets it", async (t) => {
  const { claim, hold, row } = await world(t, "run-1", "run-2");
  const claims = [await claim("run-1"), await claim("run-2")];
  const got = await Promise.allSettled(claims.map((one) => hold(one)));
  assert.deepEqual(got.map((one) => one.status).sort(), ["fulfilled", "rejected"]);
  assert.equal((await row()).run, claims[got.findIndex((one) => one.status === "fulfilled")].runId);
  await refused(Promise.reject(got.find((one) => one.status === "rejected").reason));
});

test("two machines are two rows, and so are two providers' machines under one id", async (t) => {
  const { claim, hold } = await world(t, "run-1", "run-2", "run-3");
  await hold(await claim("run-1"));
  await hold(await claim("run-2"), { ...MACHINE, id: "machine-other" });
  await hold(await claim("run-3"), { ...MACHINE, provider: "e2b" });
});

test("a run's later claim takes the machine over with a higher number, on a clock that went back too; the earlier claim writes nothing after it", async (t) => {
  const { store, clock, claim, hold, row } = await world(t, "run-1");
  const old = await claim("run-1");
  const first = await hold(old);
  assert.equal(await first.using(new Date(T0)), true);
  await store.release(old, { state: "queued" });
  const later = await claim("run-1");
  const second = await holdExisting(store, MACHINE, later, () => clock.now - 3_600_000);
  assert.equal(second.holder, first.holder + 1);
  const kept = await row();
  assert.deepEqual([kept.epoch, kept.in_use, kept.answered_at], [later.epoch, false, undefined], "what the earlier claim said of the machine is not the later one's");
  await assert.rejects(first.using(), { kind: "fenced" });
  await assert.rejects(hold(old), { kind: "fenced" });
  await first.letGo();
  assert.deepEqual(await row(), kept);
});

test("a claim that no longer holds its run gets no machine, one nobody had included; of a claim's two takes the later one counts", async (t) => {
  const { store, claim, hold, row } = await world(t, "run-1");
  const old = await claim("run-1");
  await store.release(old, { state: "queued" });
  const later = await claim("run-1");
  await assert.rejects(hold(old), { kind: "fenced" });
  assert.equal(await row(), undefined);
  const [first, second] = [await hold(later), await hold(later)];
  assert.equal(second.holder, first.holder + 1);
  assert.deepEqual([await first.using(), await second.using()], [false, true]);
  await first.letGo();
  assert.deepEqual([(await row()).holder, (await row()).in_use], [second.holder, true]);
});

test("the next run opens an ended run's machine with a higher number than it knows, on a clock that is behind too", async (t) => {
  const { store, clock, claim, hold, row } = await world(t, "run-1", "run-2");
  const one = await claim("run-1");
  const first = await hold(one);
  await first.using(new Date(T0));
  await first.letGo();
  await end(store, one);
  const second = await holdExisting(store, MACHINE, await claim("run-2"), () => clock.now - 3_600_000);
  assert.equal(second.holder, first.holder + 1);
  await first.letGo();
  assert.deepEqual([(await row()).run, (await row()).in_use, (await row()).answered_at], ["run-2", false, undefined]);
});

test("the row says whether the machine is worked on, and when it last answered; the last word asked for stays", async (t) => {
  const { claim, hold, row } = await world(t, "run-1");
  const held = await hold(await claim("run-1"));
  const said = async () => { const { in_use, answered_at } = await row(); return [in_use, answered_at]; };
  assert.deepEqual(await said(), [false, undefined]);
  await held.using();
  assert.deepEqual(await said(), [true, undefined]);
  await Promise.all([held.using(new Date(T0 + 1_000)), held.using(new Date(T0 + 2_000)), held.letGo()]);
  assert.deepEqual(await said(), [false, new Date(T0 + 2_000).toISOString()], "when it last answered is kept once nobody works on it");
});

test("a claim whose lease ran out can't say it works on the machine, only that it let go; the machine is still its run's", async (t) => {
  const { clock, claim, hold, row } = await world(t, "run-1", "run-2");
  const held = await hold(await claim("run-1", 1_000));
  await held.using();
  clock.now += 2_000;
  await assert.rejects(held.using(new Date(T0)), { kind: "fenced" });
  assert.deepEqual([(await row()).in_use, (await row()).answered_at], [true, undefined], "the row alone can't say the claim is gone: its reader asks the run");
  await held.letGo();
  assert.equal((await row()).in_use, false);
  await refused(hold(await claim("run-2")));
});

test("a claim lets go of its machine after its run has parked or ended, too", async (t) => {
  const { store, claim, hold, row } = await world(t, "run-1");
  const parked = await claim("run-1");
  const first = await hold(parked);
  await first.using();
  await store.release(parked, { state: "parked", wakeAt: T0 });
  await first.letGo();
  assert.equal((await row()).in_use, false);
  const ended = await claim("run-1");
  const second = await hold(ended);
  await second.using();
  await end(store, ended);
  await second.letGo();
  assert.equal((await row()).in_use, false);
});

test("a write whose answer was lost is known by the next one; one over another run's row is not made", async (t) => {
  const { store, claim, row } = await world(t, "run-1", "run-2");
  const one = await claim("run-1");
  let lose = false;
  const settings = {
    get: (key) => store.settings.get(key), putIfAbsent: (...given) => store.settings.putIfAbsent(...given),
    replaceIf: async (...given) => { const written = await store.settings.replaceIf(...given); if (lose) throw new Error("the connection to the store broke"); return written; },
  };
  const held = await holdExisting({ settings, runs: store.runs }, MACHINE, one, () => T0);
  lose = true;
  await assert.rejects(held.using(new Date(T0)), /connection to the store broke/);
  lose = false;
  await held.letGo();
  assert.deepEqual([(await row()).in_use, (await row()).answered_at], [false, new Date(T0).toISOString()]);
  const taken = { ...(await row()), run: "run-2", holder: T0 + 9 };
  await store.settings.put(KEY, taken);
  assert.equal(await held.using(), false);
  await held.letGo();
  assert.deepEqual(await row(), taken);
});

test("a row that does not read as one keeps nobody off", async (t) => {
  for (const value of [null, "run-1", { v: 2, run: "run-1" }, { v: 1, run: "run-1", epoch: 1 }]) {
    const { store, claim, hold, row } = await world(t, "run-1", "run-2");
    await store.settings.put(KEY, value);
    await hold(await claim("run-2"));
    assert.equal((await row()).run, "run-2", JSON.stringify(value));
  }
});

// ---- the wait -------------------------------------------------------------------------------------------------------

const REFUSED = (standing) => ({ ok: false, error: { code: "refused", standing, message: "it does not run" } });
const FAILED = (code, more = {}) => ({ ok: false, error: { code, message: `the ${code} failure`, ...more } });
const OPEN = { ok: true, value: "the machine" };
/** openWhenReady over what each open and each ask gives in turn (the last again and again), on a clock that only its
 *  waits move. `log`: each open, ask and wait, in order. */
async function waited(opens, answers, options = {}) {
  let now = 0;
  const log = [];
  const next = (list) => (list.length > 1 ? list.shift() : list[0]);
  const result = await openWhenReady(
    async () => (log.push("open"), next(opens)),
    async (state) => (log.push(`ask ${state}`), next(answers)),
    { now: () => now, sleep: async (ms) => { now += ms; log.push(`wait ${ms / 1000}`); }, ...options },
  );
  return { result, log, now };
}

test("a machine that runs is opened, and nobody is asked", async () => {
  assert.deepEqual(await waited([OPEN], []), { result: OPEN, log: ["open"], now: 0 });
});

test("one that does not run is opened once the host says it is ready, and never before", async () => {
  for (const standing of ["paused", "stopped", "starting", "failed"]) {
    const { result, log } = await waited([REFUSED(standing), OPEN], ["waiting", "no_answer", "ready"]);
    assert.deepEqual(result, OPEN);
    assert.deepEqual(log, ["open", `ask ${standing}`, "wait 15", `ask ${standing}`, "wait 15", `ask ${standing}`, "open"]);
  }
  const { log } = await waited([REFUSED("paused"), OPEN], ["ready"]);
  assert.deepEqual(log, ["open", "ask paused", "open"], "at once where the host has it ready within its answer");
});

test("one the host says is ready and that does not run is asked for again with the state it has by then, after a wait", async () => {
  const { result, log } = await waited([REFUSED("paused"), REFUSED("starting"), REFUSED("starting"), OPEN], ["ready"]);
  assert.deepEqual(result, OPEN);
  assert.deepEqual(log, ["open", "ask paused", "open", "wait 15", "ask starting", "open", "wait 15", "ask starting", "open"]);
});

test("one its vendor does not have, or deletes, is asked for as gone; a connection that broke is not, and is opened again after a wait", async () => {
  for (const failed of [FAILED("not_found"), FAILED("gone", { goneReason: "provider_deleted" })]) {
    const { result, log } = await waited([failed], ["gone"]);
    assert.deepEqual(log, ["open", "ask gone"]);
    assert.equal(result.error.code, "gone");
  }
  for (const code of ["gone", "timeout", "unreachable", "vendor", "not_ready"]) {
    const { result, log } = await waited([FAILED(code), OPEN], []);
    assert.deepEqual([result, log], [OPEN, ["open", "wait 15", "open"]]);
  }
});

test("a failure for good ends it at once, and nobody is asked", async () => {
  for (const failed of [FAILED("invalid"), FAILED("unsupported"), FAILED("unauthorized"), FAILED("no_daemon"), FAILED("daemon_mismatch"), FAILED("refused"), FAILED("denied"), REFUSED("other")]) {
    assert.deepEqual(await waited([failed], []), { result: failed, log: ["open"], now: 0 });
  }
});

test("it ends when the host says the machine is gone, when there is no host to ask, and after ten minutes, in words that name no machine", async () => {
  const gone = await waited([REFUSED("stopped")], ["waiting", "gone"]);
  assert.deepEqual([gone.result.error.code, gone.log.at(-1)], ["gone", "ask stopped"]);
  const nobody = await waited([REFUSED("paused")], ["no_host"]);
  assert.deepEqual([nobody.result.error.code, nobody.log], ["unsupported", ["open", "ask paused"]]);
  assert.match(nobody.result.error.message, /is paused, and this server has no host/);
  const late = await waited([REFUSED("paused")], ["no_answer"]);
  assert.equal(late.now, READY_FOR_MS);
  assert.deepEqual([late.log.filter((one) => one === "ask paused").length, late.log.filter((one) => one === "open").length], [READY_FOR_MS / READY_EVERY_MS + 1, 1]);
  assert.match(late.result.error.message, /is paused, and this server's host did not have it ready within 10 minutes/);
  // A host that says ready of a machine that never runs, and a vendor that never answers, end too.
  const lying = await waited([REFUSED("paused")], ["ready"]);
  assert.deepEqual([lying.now, lying.result.error.code], [READY_FOR_MS, "timeout"]);
  const failing = await waited([FAILED("vendor")], []);
  assert.deepEqual([failing.now, failing.result], [READY_FOR_MS, FAILED("vendor")]);
});

test("nothing is asked or opened past the end, a ready that came late included; an open or an ask still going then is cut", async () => {
  // Each step takes its time on the test's clock: `slow` names the one that runs past the end.
  for (const [slow, want] of [["ask", ["open", "ask"]], ["open", ["open"]]]) {
    let now = 0;
    const log = [];
    const step = (name) => { log.push(name); now += name === slow ? 1_001 : 0; };
    const { ok, error } = await openWhenReady(async () => (step("open"), REFUSED("paused")), async () => (step("ask"), "ready"), { now: () => now, forMs: 1_000, sleep: async () => assert.fail("no wait") });
    assert.deepEqual([ok, error.code, log], [false, "timeout", want]);
  }
  const cut = (signal) => new Promise((done) => signal.addEventListener("abort", done, { once: true }));
  const hung = await openWhenReady(async (signal) => (await cut(signal), FAILED("aborted")), async () => assert.fail("not asked"), { forMs: 30 });
  assert.deepEqual([hung.error.code, /could not be opened/.test(hung.error.message)], ["timeout", true]);
  let opens = 0;
  const broke = await openWhenReady(async (signal) => (++opens === 1 ? FAILED("vendor") : (await cut(signal), FAILED("aborted"))), async () => assert.fail("not asked"), { everyMs: 5, forMs: 60 });
  assert.deepEqual([broke.error.code, opens], ["vendor", 2], "the last failure its provider gave is the reason");
  const unanswered = await openWhenReady(async () => REFUSED("paused"), async (_state, signal) => (await cut(signal), "no_answer"), { forMs: 30 });
  assert.deepEqual([unanswered.error.code, /is paused/.test(unanswered.error.message)], ["timeout", true]);
  const claim = new AbortController();
  const why = new Error("the claim was let go");
  setTimeout(() => claim.abort(why), 20);
  await assert.rejects(openWhenReady(async (signal) => (await cut(signal), FAILED("aborted")), async () => "ready", { signal: claim.signal }), why, "an open is cut with its claim too");
});

test("a claim that is let go ends the wait with its reason, in a wait, an ask or an open, and nothing is opened after it; a machine opened by then is given back, to be closed", async () => {
  const why = new Error("the claim was let go");
  const opened = new AbortController();
  assert.deepEqual(await openWhenReady(async () => (opened.abort(why), OPEN), async () => "ready", { signal: opened.signal }), OPEN);
  for (const at of ["wait", "ask", "open"]) {
    const claim = new AbortController();
    const log = [];
    const step = (name) => (log.push(name), name === at && claim.abort(why));
    const run = openWhenReady(async () => (step("open"), at === "open" ? FAILED("aborted") : REFUSED("paused")), async () => (step("ask"), at === "ask" ? "ready" : "waiting"), { signal: claim.signal, everyMs: 5, ...(at === "wait" ? { sleep: async () => step("wait") } : {}) });
    await assert.rejects(run, why);
    assert.deepEqual(log, { open: ["open"], ask: ["open", "ask"], wait: ["open", "ask", "wait"] }[at]);
  }
  const claim = new AbortController();
  const run = openWhenReady(async () => REFUSED("paused"), async () => "waiting", { signal: claim.signal });
  setTimeout(() => claim.abort(why), 20);
  await assert.rejects(run, why, "a wait of 15 seconds is cut short");
});

// ---- the question to the host ---------------------------------------------------------------------------------------

const QUESTION = { kind: "computer_needed", agent_id: "agent-1", run_id: "run-1", labels: { team: "red" }, provider: MACHINE.provider, computer_id: MACHINE.id, state: "paused" };
const answering = (status, body) => (res) => { res.writeHead(status, { "content-type": "application/json" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };

test("the host is asked for the machine in a signed request that holds the question's fields alone, and its answer is one of three words; any other is none", async (t) => {
  await agentless(t, async (settings, dir) => {
    for (const [status, body, want] of [
      [200, { verdict: "ready" }, "ready"],
      [200, { verdict: "waiting" }, "waiting"],
      [200, { verdict: "gone" }, "gone"],
      [422, { code: "unknown_kind" }, "no_host"],
      [422, { code: "other" }, "no_answer"],
      [200, { verdict: "keep" }, "no_answer"],
      [200, { verdict: "refuse", category: "gone" }, "no_answer"],
      [200, "ready", "no_answer"],
      [202, "", "no_answer"],
      [503, { verdict: "ready" }, "no_answer"],
    ]) {
      const secret = mintSecret();
      const hook = await hookServer(t, answering(status, body));
      const unset = besideLearningJudge(dir, { url: hook.url, secret });
      // What its caller has beside the question stays here: the host reads the machine and the run, never what the run holds.
      assert.equal(await computerAskOf(settings, dir)({ ...QUESTION, input: "Look.", key: "sk-made-up" }), want, `${status} ${JSON.stringify(body)}`);
      unset();
      const [{ headers, body: raw, sent }] = hook.got;
      assert.equal(verify(secret, headers, raw, Date.now()), undefined, "signed");
      assert.deepEqual(sent, { ...QUESTION, event_id: headers["webhook-id"] });
    }
  });
});

test("each ask is an event of its own; a host that does not answer in time gave none", async (t) => {
  await agentless(t, async (settings, dir) => {
    const hook = await hookServer(t, answering(200, { verdict: "waiting" }));
    const unset = besideLearningJudge(dir, { url: hook.url, secret: mintSecret() });
    await computerAskOf(settings, dir)(QUESTION);
    await computerAskOf(settings, dir)(QUESTION);
    unset();
    assert.notEqual(hook.got[0].sent.event_id, hook.got[1].sent.event_id);
  });
  const slow = await hookServer(t, () => new Promise(() => {}));
  const verdict = await askHost({ url: slow.url, secret: mintSecret(), bound: () => AbortSignal.timeout(50) }, { ...QUESTION, event_id: "computer_1" }, Date.now() + LEARNING_JUDGE_MS);
  assert.ok("unjudged" in verdict, JSON.stringify(verdict));
});

test("a runner apart asks through the store, and leaves no row; a server with no launch hook has nobody to ask", async (t) => {
  const { store } = await storeOn(t);
  const ask = computerAskOf(store.settings, undefined, { pollMs: 10 });
  assert.equal(await ask(QUESTION), "no_host", "no row: a server from before it");
  await writeLearningJudge(store.settings, { judged: false, relay: false });
  assert.equal(await ask(QUESTION), "no_host");
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  const hook = await hookServer(t, (res, _sent, nth) => answering(nth === 4 ? 422 : 200, nth === 4 ? { code: "unknown_kind" } : { verdict: ["ready", "waiting", "gone"][nth - 1] })(res));
  const relay = startLearningRelay({ settings: store.settings, hook: { url: hook.url, secret: mintSecret() }, pollMs: 10 });
  t.after(() => relay.close());
  for (const want of ["ready", "waiting", "gone", "no_host"]) assert.equal(await ask(QUESTION), want);
  assert.deepEqual(await store.settings.all({ prefix: LEARNING_ASK_PREFIX }), []);
  assert.equal(await computerAskOf({ get: async () => { throw new Error("the store is away"); } }, undefined)(QUESTION), "no_answer");
});

test("an ask through the store ends with its claim: none is written once it is let go, and one waiting or already with the host is taken back", { timeout: 15_000 }, async (t) => {
  const { store } = await storeOn(t);
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  const rows = () => store.settings.all({ prefix: LEARNING_ASK_PREFIX });
  const until = async (seen) => { while (!(await seen())) await new Promise((done) => setTimeout(done, 5)); };
  const written = [];
  const settings = { get: (key) => store.settings.get(key), removeIf: (...given) => store.settings.removeIf(...given), replaceIf: (...given) => store.settings.replaceIf(...given), putIfAbsent: (...given) => (written.push(given[0]), store.settings.putIfAbsent(...given)) };
  // Its next look at the row is a minute away, so only the signal can end it in time.
  const ask = computerAskOf(settings, undefined, { pollMs: 60_000, sleep: (ms) => new Promise((done) => setTimeout(done, ms).unref()) });
  assert.equal(await ask(QUESTION, AbortSignal.abort()), "no_answer");
  assert.deepEqual(written, []);
  const waiting = new AbortController();
  const first = ask(QUESTION, waiting.signal);
  await until(async () => (await rows()).length === 1);
  waiting.abort();
  assert.equal(await first, "no_answer");
  assert.deepEqual(await rows(), []);
  let answer;
  const hook = await hookServer(t, (res) => { answer = () => answering(200, { verdict: "ready" })(res); });
  const answers = [];
  const relay = startLearningRelay({ settings: store.settings, hook: { url: hook.url, secret: mintSecret() }, pollMs: 10, answered: (_ask, verdict) => answers.push(verdict) });
  t.after(() => relay.close());
  const asked = new AbortController();
  const second = ask(QUESTION, asked.signal);
  await until(() => answer !== undefined);
  asked.abort();
  assert.equal(await second, "no_answer");
  assert.deepEqual(await rows(), []);
  answer();
  await until(() => answers.length === 1);
  assert.deepEqual(await rows(), [], "the host's late answer is written nowhere");
});

/** `work` with the settings of a store whose server has a launch hook, and the directory its runner beside it asks by. */
async function agentless(t, work) {
  const { store, dir } = await storeOn(t);
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  await work(store.settings, dir);
}
