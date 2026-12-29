// A call that bounces: the run's process calls the runner inside a tool call, and the runner, serving it, calls back an
// object the process handed it (a computer client given to a Workspace), whose own call goes to the runner again. That
// last call is still the tool call's: it carries the tool call's ledger (so the runner's lost-sandbox rule reads it as
// inside a tool call, and starts a new sandbox) and the process's callback runs in the tool call's own async context (so
// its computer calls are recorded on the tool call's row). Two channels in one process over a socket pair that delivers
// each chunk from one fixed scope outside every store, so no context crosses but what the channel carries.
import assert from "node:assert/strict";
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { Duplex } from "node:stream";
import { test } from "node:test";

const { Channel } = await import("../dist/runner/run-channel.js");
const { bookedIn, callExecution, carriedLedger, inToolCall, paidLedger, withinCarried } = await import("../dist/paid-calls.js");

/** A socket pair whose chunks arrive from `scope`, made here at the module's top, outside any store. */
const scope = new AsyncResource("socket-pair");
function pair() {
  const ends = [];
  const make = (other) =>
    new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        scope.runInAsyncScope(() => setImmediate(() => ends[other].push(chunk)));
        done();
      },
      final(done) {
        scope.runInAsyncScope(() => setImmediate(() => ends[other].push(null)));
        done();
      },
    });
  ends.push(make(1), make(0));
  return ends;
}

/** The runner's and the run's process's channels, as runner and run-child make them. */
function channels(own) {
  const [runnerEnd, childEnd] = pair();
  const runner = new Channel(runnerEnd, { within: (carried, run) => withinCarried(carried, run, own) });
  const child = new Channel(childEnd, { context: carriedLedger, reenters: true });
  return { runner, child, close: () => (runner.close(), child.close()) };
}

test("an open estimate keeps its receipt and rate on both sides of the channel after a lost claim", async (t) => {
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
  const { runCap, TOOL_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");
  const sessions = memorySessionStore();
  let row;
  const settings = {
    get: async () => row,
    putIfAbsent: async (_, value) => (row ??= value),
    replaceIf: async (_, old, value) => row === old && Boolean(row = value),
  };
  const open = async (epoch) => {
    const own = runnerLedger({ settings, commands: async () => [] }, { runId: "r", epoch }, 5);
    const paid = await runCap({ sessions, capUsd: () => 5, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
    const { runner, child, close } = channels(own);
    t.after(close);
    runner.expose("submit", async () => {
      const ledger = paidLedger();
      await ledger.admit({ id: "job", name: "render", holdUsd: 3, basis: "estimate", pending: true, pendingEstimate: true });
      await ledger.rememberCharge("job", { key: "receipt", unitUsd: 0.3 });
    });
    runner.expose("wait", () => paidLedger().amend("receipt", (rate) => rate * 3));
    const call = (method) => bookedIn({ call: method, paid }, () => child.call(method, "job", []));
    return { own, paid, call };
  };
  const first = await open(1);
  await first.call("submit");
  assert.equal(first.paid.heldUsd(), 3);
  assert.equal(await first.own.spentUsd(), 3);
  for (const epoch of [2, 3]) {
    const next = await open(epoch);
    await next.call("wait");
    assert.equal(await next.own.spentUsd(), 0.9);
    assert.ok(Math.abs(next.paid.spentUsd() - 0.9) < 1e-9);
  }
  assert.equal((await sessions.read(TOOL_SESSION)).filter((r) => r.kind === "runner.charge").length, 1);
});

async function reportedJob(t, price, { loseCleanup = false } = {}) {
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
  const { runCap, TOOL_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 2, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  let row;
  const settings = {
    get: async () => row,
    putIfAbsent: async (_, value) => (row ??= value),
    replaceIf: async (_, old, value) => {
      if (loseCleanup && old.awaiting?.receipt?.reported !== undefined && !value.awaiting?.receipt) {
        loseCleanup = false;
        throw Error("cleanup lost");
      }
      return row === old && Boolean(row = value);
    },
  };
  const logs = [];
  const store = { settings, commands: async () => [] };
  const open = (epoch, budget) => runnerLedger(store, { runId: "run", epoch }, 2, (line) => logs.push(line), undefined, budget);
  const submitted = open(1);
  const both = submitted.over(paid);
  await both.admit({ id: "job", name: "render", holdUsd: 2, basis: "estimate" });
  await both.settle("job", null, { awaitingCharge: { key: "receipt", unitUsd: 0.25 } });
  assert.equal(await submitted.spentUsd(), 2);
  const own = open(2);
  const { runner, child, close } = channels(own);
  t.after(close);
  runner.expose("collect", () => paidLedger().amend("receipt", price));
  const collect = () => bookedIn({ call: "tool", paid }, () => child.call("collect", "job", []));
  return { paid, collect, close, own, open, logs, sessions, saved: () => row, charges: async () => (await sessions.read(TOOL_SESSION)).filter((r) => r.kind === "runner.charge") };
}

test("a disconnect before the runner reports its price leaves the hold available for one later report", { timeout: 10000 }, async (t) => {
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { paid, collect, close } = await reportedJob(t, async (unit) => {
    waiting.resolve();
    await release.promise;
    return unit * 3;
  });
  const caught = assert.rejects(collect());
  await waiting.promise;
  let judged = false;
  const next = paid.admit({ id: "waiting", name: "next", holdUsd: 0.1, basis: "estimate" }).finally(() => { judged = true; });
  const refused = assert.rejects(next, { code: "spend_cap_reached" });
  await new Promise(setImmediate);
  assert.equal(judged, false);
  close();
  release.resolve();
  await Promise.all([caught, refused]);
  assert.equal(paid.capSpentUsd(), 2);
  assert.deepEqual(await Promise.all([paid.amend("receipt", (unit) => unit * 3), paid.amend("receipt", () => 3)]), [0.75, undefined]);
  assert.equal((await paid.admit({ id: "next", name: "next", holdUsd: 1.25, basis: "estimate" })).heldUsd, 1.25);
});

test("a silent price callback releases waiting admissions at the charge deadline and cannot book late", { timeout: 30000 }, async (t) => {
  const started = Promise.withResolvers();
  const price = Promise.withResolvers();
  const { collect, paid, own, charges } = await reportedJob(t, () => { started.resolve(); return price.promise; });
  const timeout = assert.rejects(collect(), /did not arrive in time/);
  await started.promise;
  const next = { id: "next", name: "render", holdUsd: 0.1, basis: "estimate" };
  await Promise.all([timeout, ...[paid, own.over(undefined)].map((p) => assert.rejects(p.admit(next), { code: "spend_cap_reached" }))]);
  price.resolve(0.25);
  await new Promise(setImmediate);
  assert.equal(await own.spentUsd(), 2);
  assert.equal(paid.capSpentUsd(), 2);
  assert.equal((await charges()).length, 0);
});

test("a lost reply after the child commit reconciles the runner once, including on restart", async (t) => {
  for (const [amount, restart] of [[0.75, false], [3, true]]) {
    const { paid, own, open, charges } = await reportedJob(t, () => amount);
    const lost = own.over({ amend: async (...args) => {
      await paid.amend(...args);
      throw new Error("lost reply");
    } });
    await assert.rejects(lost.amend("receipt", () => amount), /lost reply/);
    const runner = restart ? open(3) : own;
    assert.equal(await runner.spentUsd(), amount);
    assert.equal(await runner.over(paid).amend("receipt", () => 0), undefined);
    assert.equal(await runner.spentUsd(), amount);
    assert.equal((await charges()).length, 1);
  }
});

for (const other of [true, false]) test(`a different child ${other ? "receipt" : "amount"} cannot replace the runner's report`, async (t) => {
  const { own, paid, logs, open } = await reportedJob(t, () => 0);
  await paid.admit({ id: "second", name: "render", holdUsd: 0, basis: "estimate" });
  await paid.settle("second", null, { awaitingCharge: { key: "second" } });
  const wrong = own.over({ amend: (key, price) => other ? paid.amend("second", price) : paid.amend(key, () => price(9).then(() => 0.1)) });
  await wrong.amend("receipt", (rate) => rate * 3);
  await assert.rejects(own.over(paid).admit({ id: "next", name: "render", holdUsd: 1.5, basis: "estimate" }), { code: "spend_cap_reached" });
  // Another receipt's report is refused: the job stays at its hold (2) on the runner's ledger, as on the run's cap.
  assert.equal(await open(3).spentUsd(), other ? 2 : 0.75);
  assert.match(logs[0], other ? /charge_mismatch.*step=\w+ receipt=\w+ child_receipt=\w+ runner_usd=0.75 child_usd=refused/ : /charge_mismatch.*step=\w+ receipt=\w+ child_receipt=\w+ runner_usd=0.75 child_usd=/);
});

test("a collected charge reaches the original booking across the channel only once", async (t) => {
  const { collect, paid, own } = await reportedJob(t, (unit) => unit * 3);
  const liar = own.over({ amend: async () => 0 });
  assert.equal(await liar.amend("receipt", () => 0.75), undefined);
  assert.equal(await own.spentUsd(), 2);
  assert.equal(await collect(), 0.75);
  assert.equal(await own.spentUsd(), 0.75);
  assert.equal(await collect(), undefined);
  assert.equal(paid.capSpentUsd(), 0.75);
});

test("a callback the runner makes while it serves a tool call's call runs in that tool call's context, and its call to the runner carries the tool call's ledger", async () => {
  const { runner, child, close } = channels();
  // The runner's computer: what it reads of the call it serves.
  runner.expose("computer", () => ({ inToolCall: inToolCall(), call: carriedLedger()?.call }));
  // The runner's Workspace: it calls back the client the process handed it.
  runner.expose("workspace", async (_method, [client]) => client.call("process.start"));
  const recording = new AsyncLocalStorage();
  const client = {
    async call(method) {
      const read = await child.call("computer", method, []);
      return { ...read, recording: recording.getStore() };
    },
  };
  const answer = await bookedIn({ call: "toolu_7" }, () => recording.run("toolu_7's row", () => child.call("workspace", "attach", [client])));
  assert.deepEqual(answer, { inToolCall: true, call: "toolu_7", recording: "toolu_7's row" });
  close();
});

test("the runner knows the steps of one tool call from those of another that has the same id", async () => {
  const { runner, child, close } = channels();
  runner.expose("step", async () => callExecution());
  const one = () => bookedIn({ call: "call_0" }, async () => [await child.call("step", "take", []), await child.call("step", "take", [])]);
  const [first, second] = [await one(), await one()];
  assert.equal(typeof first[0], "string");
  assert.equal(first[0], first[1]);
  assert.equal(second[0], second[1]);
  assert.notEqual(first[0], second[0]);
  close();
});

test("outside a tool call nothing is carried on the bounce, and a callback the runner makes once the call it served answered runs in no tool call's context", async () => {
  const { runner, child, close } = channels();
  runner.expose("computer", () => ({ inToolCall: inToolCall() }));
  let later;
  runner.expose("workspace", async (_method, [client]) => {
    later = client;
    return client.call("files.stat");
  });
  const recording = new AsyncLocalStorage();
  const client = { call: async () => ({ ...(await child.call("computer", "probe", [])), recording: recording.getStore() }) };
  assert.deepEqual(await child.call("workspace", "attach", [client]), { inToolCall: false, recording: undefined }, "no tool call: none");
  await bookedIn({ call: "toolu_8" }, () => recording.run("toolu_8's row", () => child.call("workspace", "attach", [client])));
  assert.deepEqual(await later.call("files.stat"), { inToolCall: false, recording: undefined }, "the call it served answered: no tool call's context");
  close();
});

test("the runner never re-enters a context the run's process names: a call naming one of the runner's calls runs as any other", async () => {
  const { runner, child, close } = channels();
  const runnerSide = new AsyncLocalStorage();
  // The process, serving the runner's call, calls back the function the runner handed it: that call names the runner's.
  child.expose("echo", async (_method, [back]) => back());
  const seen = await runnerSide.run("runner's own", () => runner.call("echo", "", [() => runnerSide.getStore() ?? "none"]));
  assert.equal(seen, "none", "the runner's call's context stays the runner's");
  close();
});

test("two reports carried to the runner before the seal both reach the child, a duplicate never reprices", { timeout: 30_000 }, async t => {
  const { EndReports, runCap, TOOL_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");
  const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
  const { queuedReport } = await import("../dist/runner/end-reports.js");
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const sessions = memorySessionStore();
  const reports = new EndReports(new AbortController().signal);
  const paid = await runCap({ sessions, capUsd: () => 5, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const amend = paid.amend.bind(paid);
  const registered = Promise.withResolvers();
  const queue = queuedReport(reports, amend);
  let accepted = 0;
  paid.queuedAmend = (key, ready) => {
    const done = queue(key, ready);
    if (++accepted === 3) registered.resolve();
    return done;
  };
  paid.amend = (key, price) => reports.collect(() => amend(key, price));
  let row;
  const settings = { get: async () => row, putIfAbsent: async (_, value) => (row ??= value),
    replaceIf: async (_, old, value) => row === old && Boolean(row = value) };
  const own = runnerLedger({ settings, commands: async () => [] }, { runId: "run", epoch: 1 }, 5);
  const { runner, child, close } = channels(own);
  t.after(close);
  const price = Promise.withResolvers();
  runner.expose("report", async () => {
    const ledger = paidLedger();
    for (const id of ["first", "second"]) {
      await ledger.admit({ id, name: "job", holdUsd: 1, basis: "estimate" });
      await ledger.settle(id, null, { awaitingCharge: { key: id } });
    }
    return Promise.all([ledger.amend("first", () => price.promise), ledger.amend("second", () => 0.25),
      ledger.amend("second", () => assert.fail("duplicate report"))]);
  });
  const answers = bookedIn({ call: "tools", paid }, () => child.call("report", "job", []));
  await Promise.race([registered.promise, answers.then(() => assert.fail("reports missing"))]);
  const done = reports.finish();
  price.resolve(0.5);
  await done;
  assert.equal(paid.spentUsd(), 0.75);
  assert.deepEqual(await answers, [0.5, 0.25, undefined]);
  assert.equal(await own.spentUsd(), 0.75);
});

for (const queued of [false, true]) for (const amount of [0, 4]) {
  test(`a committed charge survives a lost reply and clears only on a verified replay (${amount}, queued=${queued})`, async t => {
    const { EndReports, runCap, TOOL_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");
    const { queuedReport } = await import("../dist/runner/end-reports.js");
    const { paid, own, open, logs, sessions, saved, charges } = await reportedJob(t, () => amount);
    const lost = own.over({ amend: async (...args) => {
      await paid.amend(...args);
      throw Error("lost reply");
    } });
    await assert.rejects(lost.amend("receipt", () => amount), /lost reply/);
    const before = structuredClone(saved().awaiting);
    assert.equal(before.receipt.reported, amount);
    const restarted = open(3, () => assert.fail("no new work"));
    const { runner, child, close } = channels(restarted);
    t.after(close);
    runner.expose("retry", () => paidLedger().amend("receipt", () => assert.fail("repriced")));
    const reports = new EndReports(new AbortController().signal);
    const writer = await sessions.open(TOOL_SESSION);
    const cap = runCap({ sessions, reportSignal: reports.signal, capUsd: () => 5, modelOf: () => undefined });
    const tools = await cap.tools(writer);
    const deliver = async amend => {
      const peer = { ...tools, amend, ...(queued && { queuedAmend: queuedReport(reports, amend) }) };
      return bookedIn({ call: "replay", paid: peer }, () => child.call("retry", "job", []));
    };
    for (const bad of [
      async () => amount,
      async (key, price) => tools.amend(key, price),
      async (key, price, options) => { await options?.acknowledge?.("other", amount); return amount; },
      async (key, price, options) => { await options?.acknowledge?.(key, 4 - amount); return amount; },
      async (...args) => { await tools.amend(...args); return 4 - amount; },
    ]) {
      await deliver(bad);
      assert.deepEqual(saved().awaiting, before);
      assert.equal(saved().mismatches, undefined);
    }
    const broken = await cap.tools({ ...writer, sync: async () => { throw Error("sync refused"); } });
    await assert.rejects(deliver(broken.amend), /sync refused/);
    assert.deepEqual(saved().awaiting, before);
    const withoutProof = await cap.tools({ ...writer, read: async () => (await writer.read())
      .filter(r => r.kind !== "runner.charge")
      .map(r => r.kind === "runner.turn" ? { ...r, data: { ...r.data, usd: amount } } : r) });
    await deliver(withoutProof.amend);
    assert.deepEqual(saved().awaiting, before);
    await deliver(tools.amend);
    await reports.finish();
    assert.deepEqual(saved().awaiting, {});
    assert.equal(await restarted.spentUsd(), amount);
    assert.equal((await charges()).length, 1);
    assert.deepEqual(logs, []);
  });
}

for (const amount of [0, 4]) for (const cut of ["owner", "drain", "delivery", "stop"]) for (const after of [false, true]) {
  test(`a saved receipt acknowledgement dies with its delivery (${cut}, after=${after}, usd=${amount})`, async t => {
    const { EndReports, END_MARK_WAIT_MS, runCap, TOOL_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");
    const { queuedReport } = await import("../dist/runner/end-reports.js");
    const { paid, own, open, sessions, saved, charges, logs } = await reportedJob(t, () => amount);
    await assert.rejects(own.over({ amend: async (...args) => {
      await paid.amend(...args);
      throw Error("lost reply");
    } }).amend("receipt", () => amount), /lost reply/);
    const ledger = open(3, () => assert.fail("unexpected admission"));
    const { runner, child, close } = channels(ledger);
    t.after(close);
    runner.expose("retry", () => paidLedger().amend("receipt", () => assert.fail("repriced")));
    const stopped = new AbortController(), owner = new AbortController();
    const reports = new EndReports(owner.signal);
    const tools = async reportSignal => runCap({ sessions, reportSignal, stopped: stopped.signal,
      capUsd: () => 2, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
    const submit = peer => bookedIn({ call: "retry", paid: peer }, () => child.call("retry", "job", []));
    const original = await tools(reports.signal);
    const paused = Promise.withResolvers(), resume = Promise.withResolvers(), finished = Promise.withResolvers();
    let stale;
    const amend = async (key, price, options) => {
      stale = options.acknowledge;
      const result = after ? await original.amend(key, price, options) : undefined;
      paused.resolve();
      await resume.promise;
      try { return after ? result : await original.amend(key, price, options); }
      finally { finished.resolve(); }
    };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const queued = cut === "stop" || cut === "drain";
    const reply = submit({ ...original, amend, ...(queued && { queuedAmend: queuedReport(reports, amend) }) });
    const timed = cut === "delivery" || cut === "drain" ? assert.rejects(reply, /did not arrive in time/) : undefined;
    await Promise.race([paused.promise, reply.then(() => assert.fail("report was skipped"))]);
    const drained = reports.finish();
    if (cut === "stop") stopped.abort();
    if (cut === "owner") owner.abort();
    if (timed) {
      t.mock.timers.tick(END_MARK_WAIT_MS);
      await timed;
      assert.equal(reports.signal.aborted, cut === "drain");
    }
    resume.resolve();
    await finished.promise;
    if (!timed) await reply;
    await drained;
    t.mock.timers.reset();
    if (cut !== "stop") {
      assert.equal(saved().awaiting.receipt?.reported, amount);
      assert.equal(saved().mismatches, undefined);
      const fresh = await tools(new AbortController().signal);
      await submit({ ...fresh, amend: async (...args) => {
        assert.equal(await stale("receipt", amount), false);
        return fresh.amend(...args);
      } });
    }
    assert.deepEqual(saved().awaiting, {});
    assert.equal(await ledger.spentUsd(), amount);
    assert.equal((await charges()).length, 1);
    assert.deepEqual(logs, []);
  });
}

for (const amount of [0, 4]) test(`a failed cleanup retries the confirmed amount after restart (usd=${amount})`, async t => {
  const { open, paid, saved, logs, charges } = await reportedJob(t, () => amount, { loseCleanup: true });
  const budget = () => assert.fail("unexpected admission");
  await assert.rejects(open(3, budget).over(paid).amend("receipt", () => amount), /cleanup lost/);
  assert.equal(saved().awaiting.receipt?.reported, amount);
  const restarted = open(4, budget);
  await restarted.over(paid).amend("receipt", () => assert.fail("repriced"));
  assert.deepEqual(saved().awaiting, {});
  assert.equal(await restarted.spentUsd(), amount);
  assert.equal((await charges()).length, 1);
  assert.deepEqual(logs, []);
});
