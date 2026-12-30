// A run stopped by its person while it has no runner (its runner was lost with a turn open): the next claim opens the turn
// again to end it, and none of the calls that turn left open runs, however late the runner hands the stop to the loop.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { claudeAgentSpec, closeOpenSessions as closeClaude } from "./conformance-claude-agent.mjs";
import { closeOpenSessions as closeCodex, codexSpec } from "./conformance-codex.mjs";
import { closeOpenSessions as closeOpenCode, openCodeSpec } from "./conformance-opencode.mjs";
import { observed, queue, recorder, release, sleep, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { RUN_SELF_CLOSE_RESUMES } = await import("../dist/runner/run-death.js");
const { Harness } = await import("@earendil-works/pi-durable");
const { KINDS } = await import("../dist/runner/journal-kinds.js");

// Side by side: a harness waits out its grace for a call this file left running, and one after the other took two minutes.
after(() => Promise.all([closeOpenSessions, closeClaude, closeCodex, closeOpenCode].map((close) => close())));
const PRICED = { id: "claude-sonnet-5-5", api: "anthropic-messages", price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, outputCeiling: 8_192 };
const STEADY = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };

/** A harness whose first turn stays open with a call that never began; opened again, it makes that call, as the CLIs'
 *  adapters do for a call their log holds open. `child`: the call is a sub-agent's. */
function leavesACall({ child, opened, recovered, settled }) {
  return {
    id: "made-up",
    check: () => [],
    async open(spec, io) {
      const log = await io.writer.read();
      let state = log.some((record) => record.kind === "made-up.sent") ? "open_turn" : "new";
      let turn;
      const closing = new AbortController();
      const cut = () => new Promise((resolve) => closing.signal.addEventListener("abort", () => resolve({ status: "interrupted" }), { once: true }));
      const goesOn = async () => {
        if (child) io.onEvent({ type: "child", id: "child-a", state: "running" });
        const answer = await io.gate({ callId: "call-1", tool: "lookup", args: { q: "x" }, ...(child ? { conversation: "child-a" } : {}) });
        if (answer !== "allow" || closing.signal.aborted) return cut();
        await spec.tools[0].call({ q: "x" }, { callId: "call-1", signal: closing.signal });
        if (closing.signal.aborted) return { status: "interrupted" };
        if (child) io.onEvent({ type: "child", id: "child-a", state: "idle" });
        io.onEvent({ type: "text", delta: "Done." });
        io.onEvent({ type: "turn_end", status: "completed" });
        return { status: "completed" };
      };
      return {
        get state() { return state; },
        async send() {
          if (child) io.onEvent({ type: "child", id: "child-a", callId: "spawn", title: "Task", model: "m-1", state: "running" });
          await io.writer.append([{ kind: "made-up.sent", data: null }]);
          state = "idle";
          if (log.length > 0) {
            // A message after that turn: a turn of its own, answered at once.
            io.onEvent({ type: "text", delta: "Noted." });
            io.onEvent({ type: "turn_end", status: "completed" });
            return void (turn = Promise.resolve({ status: "completed" }));
          }
          turn = cut();
          opened();
        },
        // As the CLIs' adapters do: the turn goes on beside recover(), and an interrupt halts it where it stands.
        async recover() {
          recovered();
          state = "idle";
          turn = Promise.race([goesOn(), cut()]);
        },
        async settleOpenTurn(options) { await settled(options); state = "idle"; },
        turnEnd: () => turn,
        async interrupt() { closing.abort(); },
        async close() { closing.abort(); },
      };
    },
  };
}

const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };

/** Both kinds of harness: each run's spec, where its first turn stays open with one call (`opened` once it is). The CLI's
 *  never began; pi's began, and may run again (replay-safe). */
const harnesses = {
  CLI: ({ child, opened, ran, seen }) => () => ({
    adapter: leavesACall({ child, opened, recovered: () => (seen.recovered += 1), settled: (options) => seen.settling(options) }),
    session: { key: "root", label: "root", system: [], tools: [{ name: "lookup", description: "Look it up.", inputSchema: { type: "object" }, replay: "never", call: async ({ q }) => (ran.push(q), { text: "found" }) }], context: "fresh" },
    input: "Find it.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks,
    gate: () => "allow",
  }),
  // The real CLI adapters, their CLIs the stand-ins: the call is held at the gate, its line in the CLI's record.
  ...Object.fromEntries(["Codex", "OpenCode", "Claude Code"].map((name) => [name, ({ approval, opened, ran, seen }) => {
    const setup = { script: [{ call: "lookup" }, { say: "Done." }], hooks, tools: { lookup: { name: "lookup", replaySafe: false, run: async () => (ran.push("x"), "found") } } };
    // Each claim's own session folder, as on another machine.
    const spec = () => (name !== "Claude Code" ? (name === "Codex" ? codexSpec : openCodeSpec)(setup, { requests: seen.requests, price: () => 0.125 }) : claudeAgentSpec({ ...setup, received: (message) => seen.requests.push(message) }, { fetch: scriptedOrigin([{ say: "Done." }], seen.sent), price: () => 0.125 }))();
    let held = false;
    return async () => ({ ...(await spec()), gate: () => (approval ? (opened(), "ask") : held ? "allow" : ((held = true), opened(), new Promise(() => {}))) });
  }])),
  pi: ({ asking, opened, ran, seen }) => {
    let calls = 0;
    const lookup = { name: "lookup", replaySafe: true, run: async () => {
      if (calls++ === 0) return opened(), new Promise(() => {});
      ran.push("x");
      return "found";
    } };
    // `asking`: its first request is still out when the runner goes, never answered.
    const script = asking ? [{ say: "Done." }] : [{ call: "lookup" }, { say: "Done." }];
    const answers = scriptedOrigin(script, seen.requests);
    let asked = 0;
    const fetch = async (...args) => (asking && asked++ === 0 ? (seen.requests.push({}), opened(), new Promise(() => {})) : answers(...args));
    return piAdapterSpec({ script, tools: { lookup }, hooks }, { requests: seen.requests, price: () => 0.125, fetch });
  },
};

/** The run left with a call open by a lost runner, `between` what is written before the next claim, and that claim, whose
 *  runner's reads of the run's rows go through `reads(n, read)`, the n-th from 0. By default the first, the claim's first
 *  delivery, comes only after the turn would long have gone on. `lost: false`: the first runner stays, and is the one that
 *  reads what `between` writes. `later`: a message written once the run has ended stopped. `lostSettling`: that claim's runner is lost too, as the
 *  stopped turn is settled for the message. `approval`: a real CLI adapter's call waits for a person's approval.
 *  `capped`: the run has a cap, its requests held at their worst case. `onRelease(store, n)`: as that claim lets go of what
 *  it held. `shutDown`: that claim's runner shuts down before the run's session opens ("opening"), or as it lets go of a
 *  claim whose stop it could not read ("releasing"), and a third runner claims the run. Either way that claim reads no stop. As a browser's release does, its
 *  release waits for pi's work, which sets the open turn going. */
async function afterLoss(t, { lost = true, shutDown, lostSettling = false, asking = false, approval = false, capped = false, onRelease, stopTakes = 0, commandPollMs = STEADY.commandPollMs, harness = "CLI", child = false, between, want, later, reads = async (n, read) => (n === 0 && (await sleep(1_000)), read()) }) {
  const all = await stores({ runners: 3 });
  await queue(all.server, "run-1");
  const [ran, seen, events] = [[], { recovered: 0, requests: [], sent: [], released: 0, settled: [], settling: async (options) => void seen.settled.push(options) }, []];
  let begun;
  const open = new Promise((resolve) => (begun = resolve));
  const specOf = harnesses[harness]({ asking, approval, child, opened: () => begun(), ran, seen });
  let next;
  let closing;
  const shut = () => void (closing ??= next.close());
  let toldShutdown;
  const shuttingDown = new Promise((resolve) => (toldShutdown = resolve));
  const beforeResume = async () => void (shutDown === "opening" && (shut(), await shuttingDown));
  const beforeRelease = async (harness) => {
    if (shutDown === "releasing") shut(), await shuttingDown;
    await Promise.race([harness.waitForIdle(BACKGROUND_CONTEXT).catch(() => {}), sleep(500)]);
  };
  const loops = createAdapterLoop(async (claim, run) => ({
    ...(await specOf(claim, run)),
    ...(shutDown && claim.runner === "runner-b" ? { retry: { baseDelayMs: 1 }, lifecycle: { onConversation: [], beforeResume: [beforeResume], beforeRelease: [beforeRelease] } } : {}),
    ...(capped ? { runCap: { capUsd: () => 10, modelOf: () => PRICED } } : {}),
    release: async () => void (claim.runner === "runner-b" && (await onRelease?.(all.runners[1], seen.released), (seen.released += 1))),
  }));
  const createLoop = (deps) => {
    const loop = loops(deps);
    const stop = loop.stop.bind(loop);
    return Object.assign(loop, { stop: async (reason) => {
      if (stopTakes) await sleep(stopTakes);
      const ending = stop(reason);
      if (reason.kind === "shutdown") toldShutdown();
      return ending;
    } });
  };
  const gone = recorder();
  const first = startRunner({ store: observed(all.runners[0], gone), createLoop, name: "runner-a", ...STEADY });
  await open;
  if (!lost) {
    t.after(async () => { try { await first.close(); } finally { await release(all); } });
    await between(all.server);
  } else {
    first.kill();
    gone.dead = true;
    seen.requests.length = seen.sent.length = 0;
    if (!shutDown) await between?.(all.server);
    all.clock.skewMs += STEADY.leaseMs + 1;
    const store = Object.assign(observed(all.runners[1], recorder()), { computerIntervals: all.runners[1].computerIntervals });
    let count = 0;
    const commands = store.commands;
    store.commands = (...args) => reads(count++, () => commands(...args));
    if (shutDown) {
      // `between` is written right after the claim's own read of the run's rows; no later read answers.
      const claimed = store.commandsOf;
      store.commands = down;
      store.commandsOf = async (...args) => {
        const rows = await claimed(...args);
        store.commandsOf = down;
        await between?.(all.server);
        return rows;
      };
    }
    next = startRunner({ store, createLoop, name: "runner-b", ...STEADY, commandPollMs, onEvent: (event) => events.push(event) });
    let third;
    t.after(async () => { try { await next.close(); await third?.close(); } finally { await release(all); } });
    if (lostSettling) {
      await new Promise((resolve) => (seen.settling = (options) => (seen.settled.push(options), resolve(), new Promise(() => {}))));
      next.kill();
      seen.settling = async (options) => void seen.settled.push(options);
      all.clock.skewMs += STEADY.leaseMs + 1;
      third = startRunner({ store: observed(all.runners[2], recorder()), createLoop, name: "runner-c", ...STEADY });
    }
    if (shutDown) {
      await until(() => closing !== undefined, "runner-b told to shut down", 10_000);
      await closing;
      const now = await all.server.runs.get("run-1");
      assert.deepEqual([now.state, now.runner, seen.requests.length], ["running", null, 0], "handed back, nothing asked of the model");
      third = startRunner({ store: observed(all.runners[2], recorder()), createLoop, name: "runner-c", ...STEADY });
    }
  }
  const over = (state) => until(async () => {
    const now = await all.server.runs.get("run-1");
    return (state ? [state] : ["ended", "stopped", "failed"]).includes(now.state) && now.runner === null && now;
  }, "the run over and released", 30_000);
  let row = await over();
  if (later) {
    assert.equal(row.state, "stopped");
    await all.server.runs.reopen("run-1", { kind: "steer", body: { text: "And this." } });
    row = await over("ended");
  }
  assert.equal(row.state, want, row.summary ?? "");
  const { entries } = await journalRecords(all.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  const owed = await all.runners[1].computerIntervals.owedForRun("run-1");
  return { ran, seen, row, events, entries, owed, commands: await all.server.commands("run-1", 0) };
}

const stopping = (kind) => (server) => sendCommand(server, "run-1", { kind });
const steering = (server) => sendCommand(server, "run-1", { kind: "steer", body: { text: "And this." } });
/** What each of the run's model requests was booked at, in the order they were settled; null: cut, its cost not known. */
const booked = (entries) => entries.filter((entry) => entry.kind === "runner.turn").map((entry) => entry.data.usd);
const down = async () => { throw new Error("the store did not answer"); };

for (const [harness, child, whose] of [["CLI", false, "a CLI run's own"], ["CLI", true, "its sub-agent's"], ["pi", false, "a pi run's"]]) for (const kind of ["stop", "cancel"]) {
  test(`a ${kind} while the run has no runner: ${whose} open call does not run in the next claim`, async (t) => {
    const { ran, seen, row, entries, commands } = await afterLoss(t, { harness, child, want: "stopped", between: stopping(kind) });
    assert.deepEqual([ran, seen.requests.length, seen.recovered], [[], 0, 0], "no call, no model request, no turn opened again");
    assert.equal(row.outcome, kind === "stop" ? "stopped" : "cancelled");
    assert.equal(entries.filter((entry) => entry.kind === KINDS.end).length, 1, "one end");
    assert.deepEqual(commands.map((command) => [command.kind, command.takenAt !== null, command.refused]), [[kind, true, null]], "its row is taken by that end");
    assert.equal(seen.released, 1, "what the claim held is let go");
    if (harness === "pi") assert.deepEqual(booked(entries), [0.125], "the one answered request is booked once");
  });
}

test("a request still out when the runner was lost is booked once, cut, by the stopped end, and none is sent after it", async (t) => {
  const { seen, entries } = await afterLoss(t, { harness: "pi", asking: true, want: "stopped", between: stopping("stop") });
  assert.equal(seen.requests.length, 0);
  assert.deepEqual(booked(entries), [null], "one booking, its cost not known");
});

test("a stop on its way to the run's own process is waited for", async (t) => {
  const { ran, seen } = await afterLoss(t, { want: "stopped", stopTakes: 500, between: stopping("stop") });
  assert.deepEqual([ran, seen.recovered], [[], 0]);
});

// A message no one took before the stop: the run's next turn after a stop, refused by a cancel. The same whether the run
// had its runner or not.
const ends = (entries) => entries.filter((entry) => entry.kind === KINDS.end).map((entry) => entry.data.state);
const messageThen = (kind) => async (server) => (await steering(server), await stopping(kind)(server));
for (const [harness, child, whose, lost] of [["CLI", false, "a CLI run's own", true], ["CLI", true, "its sub-agent's", true], ["pi", false, "a pi run's", true], ["CLI", false, "with its runner still there, a CLI run's own", false]]) {
  test(`a message sent before a stop does not hold it up: ${whose} open call does not run, and that message is the run's next turn`, async (t) => {
    const { ran, seen, entries, commands } = await afterLoss(t, { lost, harness, child, want: "ended", between: messageThen("stop") });
    assert.deepEqual([ran, seen.recovered, ends(entries)], [[], 0, ["stopped", "ended"]]);
    assert.deepEqual(commands.map((command) => [command.kind, command.takenAt !== null, command.refused]), [["steer", true, null], ["stop", true, null]]);
  });

  test(`a message sent before a cancel is refused: ${whose} open call does not run, and nothing starts after it`, async (t) => {
    const { ran, seen, row, entries, commands } = await afterLoss(t, { lost, harness, child, want: "stopped", between: messageThen("cancel") });
    assert.deepEqual([ran, seen.requests.length, seen.recovered, row.outcome, ends(entries)], [[], 0, 0, "cancelled", ["stopped"]]);
    assert.deepEqual(commands.map((command) => [command.kind, command.takenAt !== null, command.refused !== null]), [["steer", true, true], ["cancel", true, false]]);
  });
}

// The stopped turn is over for good, its request or call left open by the lost runner too.
for (const [harness, asking, what] of [["CLI", false, "a CLI run's open call"], ["pi", false, "a pi run's open call"], ["pi", true, "a pi run's open request"]]) for (const later of [false, true]) {
  test(`a message ${later ? "after the run ended stopped" : "sent before the stop"} is a turn of its own: ${what} never goes on in it`, async (t) => {
    const { ran, seen, entries } = await afterLoss(t, { harness, asking, later, want: "ended", between: later ? stopping("stop") : messageThen("stop") });
    assert.deepEqual([ran, seen.recovered, ends(entries)], [[], 0, ["stopped", "ended"]]);
    if (harness !== "pi") return;
    assert.equal(seen.requests.length, 1, "one request, the message's");
    assert.match(JSON.stringify(seen.requests[0].messages.at(-1)), /And this\./);
    assert.deepEqual(booked(entries), asking ? [null, 0.125] : [0.125, 0.125], "each request booked once");
  });
}

// The real CLI adapters: the call the lost runner left held at the gate.
for (const harness of ["Codex", "OpenCode", "Claude Code"]) {
  for (const later of [false, true]) test(`${harness}: a message ${later ? "after the run ended stopped" : "sent before the stop"} is a turn of its own: its held call never runs in it`, async (t) => {
    const { ran, seen, entries } = await afterLoss(t, { harness, later, want: "ended", between: later ? stopping("stop") : messageThen("stop") });
    assert.deepEqual([ran, ends(entries), seen.requests.length], [[], ["stopped", "ended"], 1], "no call, and one request, the message's");
    assert.match(JSON.stringify(seen.requests), /And this\./);
    if (harness !== "Claude Code") assert.match(JSON.stringify(seen.requests), /agentrun: not run: the turn was stopped/);
    else assert.equal(seen.sent.length, 1, "one model request after the stop");
    assert.deepEqual(booked(entries), [0.125, 0.125], "each request booked once");
  });

  test(`${harness}: a call whose approval the stop withdrew is answered once, and a message after it neither asks for it again nor runs it`, async (t) => {
    const parked = async (server) => {
      await until(async () => { const now = await server.runs.get("run-1"); return now.state === "parked" && now.runner === null; }, "the run parked on its approval", 30_000);
      await stopping("stop")(server);
    };
    const { ran, seen, entries } = await afterLoss(t, { harness, approval: true, lost: false, later: true, want: "ended", between: parked });
    const kinds = (kind) => entries.filter((entry) => entry.kind === kind).length;
    assert.deepEqual([ran, ends(entries), kinds(KINDS.ask), kinds(KINDS.answer)], [[], ["stopped", "ended"], 1, 1]);
    if (harness !== "Claude Code") assert.equal(JSON.stringify(seen.requests.at(-1)).split("function_call_output").length - 1, 1, "one output for the call");
  });

  test(`${harness}: with no stop, its held call runs once in the next claim`, async (t) => {
    const { ran, entries } = await afterLoss(t, { harness, want: "ended" });
    assert.deepEqual([ran, ends(entries)], [["x"], ["ended"]]);
  });
}

test("a runner lost as the stopped turn is settled leaves the next claim to settle it the same way, as a person's stop", async (t) => {
  const { ran, seen, entries } = await afterLoss(t, { lostSettling: true, want: "ended", between: messageThen("stop") });
  assert.deepEqual([ran, seen.recovered, seen.settled, ends(entries)], [[], 0, [{ stopped: true }, { stopped: true }], ["stopped", "ended"]]);
});

for (const asking of [false, true]) test(`a stopped pi run whose open ${asking ? "request" : "call"} is never cut ends after a counted number of claims, for good, and nothing of it runs`, async (t) => {
  const open = Harness.open;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open.apply(Harness, args);
    const conversation = harness.conversation;
    harness.conversation = async (...of) => {
      const found = await conversation.apply(harness, of);
      if (found) found.abort = async () => { throw new Error("not cut"); };
      return found;
    };
    return harness;
  });
  // Each claim's computer ran for 100 s at $0.01 a second, not booked by that claim.
  const [T0, OWED] = [Date.UTC(2026, 11, 8), [{ resource: "vcpu", gpuType: null, perSecond: 1, rate: 0.01 }]];
  const onRelease = async ({ computerIntervals }, n) => {
    await computerIntervals.opened({ runId: "run-1", provider: "daytona", providerId: `sb-${n}`, kind: "linux", cpus: 1, memoryMb: 1024, gpuType: null, gpuCount: null, diskGb: null, startedAt: T0 });
    assert.equal(await computerIntervals.owe("daytona", `sb-${n}`, T0, T0 + 100_000, OWED), true);
  };
  const { ran, seen, row, entries, commands, owed } = await afterLoss(t, { harness: "pi", asking, capped: true, onRelease, want: "stopped", between: messageThen("stop") });
  assert.deepEqual([ran, seen.requests.length, seen.released], [[], 0, RUN_SELF_CLOSE_RESUMES + 1]);
  assert.notEqual(row.outcome, "stopped", "never reopened, so its open turn never goes on");
  assert.deepEqual(commands.map((command) => [command.kind, command.refused !== null]), [["steer", true], ["stop", false]], "the message is refused, the stop taken");
  // Its cost: the request, a cut one at the most it was held at, and each claim's computer time, all three claims'.
  const [{ data: held }] = entries.filter((entry) => entry.kind === "runner.request");
  const [first, ...computers] = booked(entries);
  assert.deepEqual([first, computers, owed], [asking ? null : 0.125, [1, 1, 1], []], "the request and each claim's computer booked once, nothing owed any more");
  const cost = 3 + (asking ? held.heldUsd : 0.125);
  assert.ok(Math.abs((asking ? row.costAtMostUsd : row.costUsd) - cost) < 1e-9, JSON.stringify([row.costUsd, row.costAtMostUsd, cost]));
});

for (const harness of ["CLI", "pi"]) {
  test(`with no stop, a ${harness} run's open call runs once in the next claim, a message waiting or not`, async (t) => {
    const plain = await afterLoss(t, { harness, want: "ended" });
    assert.deepEqual(plain.ran, ["x"]);
    if (harness === "pi") assert.deepEqual(booked(plain.entries), [0.125, 0.125], "each request booked once");
    const messaged = await afterLoss(t, { harness, want: "ended", between: steering });
    assert.deepEqual(messaged.ran, ["x"]);
    assert.equal(messaged.commands[0].refused, null, "the message is taken");
  });
}

// Whether a stop waits is not known until the store answers: nothing of the turn goes on meanwhile.
for (const [failing, what] of [[3, "in time"], [9, "only in a later claim"]]) for (const kind of ["stop", undefined]) {
  test(`a store that answers ${what}: ${kind ? "the stop still comes before the open call" : "with no stop, the call runs once"}`, async (t) => {
    const { ran, events } = await afterLoss(t, { want: kind ? "stopped" : "ended", between: kind && stopping(kind), commandPollMs: 60_000, reads: (n, read) => (n < failing ? down() : read()) });
    assert.deepEqual(ran, kind ? [] : ["x"]);
    assert.equal(events.some((event) => event.type === "handed-back"), failing === 9, "handed back only when no try was answered");
  });
}

// The runner that claims the run next shuts down before the run's session is open again: the open turn is the next
// claim's, whole, never ended as failed by a release that finds no model yet, and a stop no claim has read yet still counts.
const [OPENING, RELEASING] = [["opening", "before its session opens"], ["releasing", "as it lets go of a claim whose stop it could not read"]];
for (const [harness, [shutDown, when], kind] of [
  ["pi", OPENING, undefined], ...[undefined, "stop", "cancel"].map((kind) => ["pi", RELEASING, kind]),
  ...["CLI", "Codex"].flatMap((harness) => [OPENING, RELEASING].flatMap((at) => ["stop", "cancel"].map((kind) => [harness, at, kind]))),
]) {
  test(`${harness}: a runner that shuts down ${when}: ${kind ? `a ${kind} still counts in the next claim, and nothing of the open turn runs` : "the next claim goes on with the open turn"}`, async (t) => {
    const pi = harness === "pi";
    const { ran, seen, row, entries, commands } = await afterLoss(t, { harness, asking: pi, capped: true, shutDown, between: kind && stopping(kind), want: kind ? "stopped" : "ended" });
    assert.deepEqual([ran, seen.requests.length, seen.sent.length, seen.recovered, ends(entries)], kind ? [[], 0, 0, 0, ["stopped"]] : [[], 1, 0, 0, ["ended"]]);
    if (kind) {
      assert.equal(row.outcome, kind === "stop" ? "stopped" : "cancelled");
      assert.deepEqual(commands.map((command) => [command.kind, command.takenAt !== null, command.refused]), [[kind, true, null]], "its row is taken once, by that end");
    }
    // The lost runner's request: pi's still out, booked as cut; Codex's answered; the made-up CLI makes none.
    assert.deepEqual(booked(entries), [...(pi ? [null] : harness === "Codex" ? [0.125] : []), ...(kind ? [] : [0.125])], "each request booked once");
    if (harness !== "CLI") assert.ok(entries.some((entry) => entry.kind === "runner.request"), "held at its worst case");
    const settled = entries.filter((entry) => entry.kind === "runner.turn").map((entry) => entry.data.turn);
    assert.deepEqual(entries.filter((entry) => entry.kind === "runner.request" && !settled.includes(entry.data.turn)), [], "no hold left open");
  });
}
