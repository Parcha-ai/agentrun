// How a run's runner takes a move of its budgets (adapter-loop.ts landMove, takeRaises): the move and its command row are in
// the journal in one commit, whatever failed or landed between; a stop wins until then; and the run's own model key holds
// what the budgets give it with the move in them.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { cap, quiet, rootEntries, SONNET } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { commandRow, queue, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { allowancesNowOf, capNowOf, keyNowOf, movesTakenIn } = await import("../dist/runner/journal-kinds.js");
const { limitsBody, limitsSumUsd, modelKeyUsdOf } = await import("../dist/run-limits.js");
const { StoreDeadline } = await import("../dist/store/index.js");
after(closeOpenSessions);

const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30, resumeBackoffMs: 50, interruptBackoffMs: 20 };
const allowance = (provider, usd) => ({ provider, usd });
const move = (id, from, usd) => ({ kind: "move", body: { id, from, usd } });
const plain = (value) => JSON.stringify(value, (_key, one) => (typeof one === "bigint" ? String(one) : one));
/** Computer time is billed off the run's own model key; fal's charges are on it. */
const OFF_KEY = new Set(["daytona"]);

/** A run on a cap of `limits` whose shared budget holds no step. `key`: it holds its own model key. `tool`: its first step
 *  calls it. `command(original, row, server)`: how a row the runner hands on reaches the loop. `journal(target, name, args)`:
 *  a hook before each call of the loop's journal. `failing(batches, server)`: whether the store loses a commit, as one that
 *  a retry mends. */
async function world(t, limits, { key = false, tool, command, journal, failing } = {}) {
  const s = await stores();
  const CAP = limitsSumUsd(limits);
  const [sent, asked] = [[], []];
  const script = tool ? [{ call: "act" }, { say: "done" }] : [{ say: "done" }];
  let stopped;
  const spec = (claim, run) => {
    stopped = run.stopped;
    const tools = tool ? { act: { name: "act", replaySafe: true, run: () => tool({ server: s.server, stopped, paid: run.ledger.paid }) } } : {};
    return piAdapterSpec({ script, tools, hooks: quiet }, { fetch: scriptedOrigin(script, sent) })(claim, run);
  };
  const loop = createAdapterLoop(async (claim, run) => ({
    ...(await spec(claim, run)),
    cap: { capUsd: CAP, park: (refusal, capNow = CAP) => cap.parkOf(refusal, capNow), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
    runCap: {
      capUsd: () => CAP, modelOf: () => ({ ...SONNET, chargedBy: "anthropic" }), allowances: () => limits.allowances,
      ...(key ? { modelKeyUsd: () => modelKeyUsdOf(limits, OFF_KEY), offModelKey: (by) => OFF_KEY.has(by), keyOf: (raised) => modelKeyUsdOf(raised, OFF_KEY) } : {}),
      judged: (request, answer) => void asked.push({ request, answer }),
    },
  }), { restartLimit: MAX_RESTARTS });
  const hooked = (inner) => new Proxy(inner, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== "function") return value;
      return async (...args) => {
        await journal?.(name, args, { server: s.server, stopped });
        return value.apply(target, args);
      };
    },
  });
  const createLoop = (deps) => {
    const made = loop({ ...deps, ...(journal ? { journal: (claim) => hooked(deps.journal(claim)) } : {}) });
    return command ? new Proxy(made, { get: (target, name) => (name === "command" ? (row) => command((one) => target.command(one), row, s.server) : typeof target[name] === "function" ? target[name].bind(target) : target[name]) }) : made;
  };
  const bound = (target, name) => (typeof target[name] === "function" ? target[name].bind(target) : target[name]);
  const store = !failing ? s.runners[0] : new Proxy(s.runners[0], {
    get: (target, name) => (name !== "journal" ? bound(target, name) : (claim) => new Proxy(target.journal(claim), {
      get: (inner, key) => (key !== "commit" ? bound(inner, key) : async (batches, ...rest) => {
        if (await failing(batches, s.server)) throw new StoreDeadline(8_000);
        return inner.commit(batches, ...rest);
      }),
    })),
  });
  const runner = startRunner({ store, createLoop, name: "r1", ...TIMING });
  t.after(async () => {
    await runner.close().catch(() => {});
    await release(s);
  });
  await queue(s.server, "run-1");
  // At rest with nothing left to take.
  const at = (states) => until(async () => {
    const row = await s.server.runs.get("run-1");
    if ((await s.server.commands("run-1", 0)).some((one) => one.takenAt === null)) return false;
    return states.includes(row.state) && row.runner === null && row;
  }, `the run is ${states}`, 20_000, async () => plain([await s.server.runs.get("run-1"), await s.server.commands("run-1", 0)]));
  const journaled = async () => (await rootEntries(s.runners[0], "agentrun.raise")).map((data) => ({ kind: "agentrun.raise", data }));
  return { ...s, CAP, sent, asked, at, journaled, send: (row) => sendCommand(s.server, "run-1", row), row: (id) => commandRow(s.server, "run-1", id) };
}

/** Budgets whose shared part and model allowance hold no step, `from` holding $1 beside them. */
const spentShared = (from) => ({ timeUsd: 0, otherUsd: 0.0001, allowances: [allowance("anthropic", 0.0001), allowance(from, 1), allowance("e2b", 1)] });
const isMove = (args) => plain(args).includes('"moves"');

test("a stop that comes as the run's runner reads what an allowance has spent wins: the move is not taken, and nothing of it is written", { timeout: 60_000 }, async (t) => {
  // The tool runs meanwhile, so once the move is written the first read of a conversation beside the run's root (1) is that
  // of what the allowance has spent. The stop reaches the run within it.
  let step = "before the move";
  let moved;
  const stopReached = (stopped) => new Promise((done) => (stopped.aborted ? done() : stopped.addEventListener("abort", done, { once: true })));
  const w = await world(t, spentLess(), {
    tool: async ({ server, stopped }) => {
      step = "sent";
      moved = await sendCommand(server, "run-1", move("m-1", "daytona", 0.5));
      await stopReached(stopped);
      return "stopped";
    },
    journal: async (name, [of], { server, stopped }) => {
      if (step !== "sent" || name !== "scanEntries" || of.conversationId === 1) return;
      step = "stopped in the read";
      await sendCommand(server, "run-1", { kind: "stop", body: {} });
      await stopReached(stopped);
    },
  });
  await w.at(["stopped"]);
  assert.equal(step, "stopped in the read");
  const row = await w.row(moved.id);
  assert.ok(row.takenAt !== null && row.refused !== null, plain(row));
  assert.deepEqual(await w.journaled(), []);
});
function spentLess() { return { timeUsd: 0, otherUsd: 5, allowances: [allowance("daytona", 1)] }; }

for (const [then, second] of [["a raise", { kind: "raise", body: { capUsd: 7.5, limits: { time_usd: 0, other_usd: 5.5, allowances: [allowance("daytona", 1), allowance("e2b", 1)] } } }], ["another move", move("m-2", "e2b", 0.25)]]) {
  test(`a move whose commit fails as ${then} is written: the next claim takes both, each in the journal once, its row taken with it`, { timeout: 60_000 }, async (t) => {
    let failed = 0;
    let first;
    const w = await world(t, { timeUsd: 0, otherUsd: 5, allowances: [allowance("daytona", 1), allowance("e2b", 1)] }, {
      tool: async ({ server }) => {
        first ??= await sendCommand(server, "run-1", move("m-1", "daytona", 0.5));
        await until(async () => failed === 1 && (await server.commands("run-1", 0)).every((row) => row.takenAt !== null), "both rows are taken", 15_000, async () => plain(await server.commands("run-1", 0)));
        return "done";
      },
      // The second is written as the first's commit fails.
      failing: async (batches, server) => {
        if (failed > 0 || !isMove(batches)) return false;
        failed += 1;
        await sendCommand(server, "run-1", second);
        return true;
      },
    });
    await w.at(["ended"]);
    assert.equal(failed, 1);
    assert.equal((await w.row(first.id)).refused, null);
    const rows = await w.server.commands("run-1", 0);
    assert.ok(rows.every((row) => row.takenAt !== null && row.refused === null), plain(rows));
    const entries = await w.journaled();
    assert.deepEqual(entries.flatMap(({ data }) => data.takes).sort(), rows.map((row) => row.id).sort(), `each row taken by one entry: ${plain(entries)}`);
    // What the next claim holds the run to: every move out of the allowances, the cap the sum of them all.
    const both = then === "another move";
    const [moves, capNow] = [movesTakenIn(entries), capNowOf(w.CAP, entries)];
    assert.deepEqual(moves.map((one) => one.id), both ? ["m-1", "m-2"] : ["m-1"]);
    assert.equal(capNow, both ? w.CAP : 7.5);
    assert.deepEqual(allowancesNowOf(entries), [allowance("daytona", 0.5), allowance("e2b", both ? 0.75 : 1)]);
  });
}

for (const every of [false, true]) {
  test(`a move is taken from a paused run and ${every ? "every write after it fails: the run ends failed, with nothing sent" : "the next write fails: the run goes on by itself, told once"}`, { timeout: 60_000 }, async (t) => {
    let taken = false;
    let failed = 0;
    const w = await world(t, spentShared("daytona"), {
      failing: async (batches) => {
        if (taken && (every || failed === 0)) return (failed += 1) > 0;
        taken ||= isMove(batches);
        return false;
      },
    });
    await w.at(["parked"]);
    const { id } = await w.send(move("m-1", "daytona", 1));
    const row = await w.at(["ended", "failed"]);
    assert.equal((await w.row(id)).refused, null, "the move is taken");
    assert.deepEqual([row.state, w.sent.length], every ? ["failed", 0] : ["ended", 1], plain(row));
    assert.ok(every ? row.summary && failed > 1 && failed < 20 : failed === 1, `${failed} writes failed`);
    if (!every) assert.equal(plain(w.sent[0]).split("has room again").length - 1, 1, "told once");
    assert.equal((await w.journaled()).length, 1);
  });
}

test("a raise sent again and a move taken together tell the run of room, never of a raise, also by the claim after a lost write", { timeout: 60_000 }, async (t) => {
  const limits = spentShared("daytona");
  // Too little for the step: the run pauses again, at this cap.
  const small = { ...limits, otherUsd: 0.0002 };
  const raise = { kind: "raise", body: { capUsd: limitsSumUsd(small), limits: limitsBody(small) } };
  let again;
  let taken = false;
  let failed = 0;
  const w = await world(t, limits, {
    command: async (original, row, server) => {
      if (row.kind !== "move") return row.id === again?.id ? { taken: true } : original(row);
      again ??= await sendCommand(server, "run-1", raise);
      const [first] = await Promise.all([original(row), original(await commandRow(server, "run-1", again.id))]);
      return first;
    },
    failing: async (batches) => {
      if (taken && failed === 0) return (failed += 1) > 0;
      taken ||= isMove(batches);
      return false;
    },
  });
  await w.at(["parked"]);
  await w.send(raise);
  await w.at(["parked"]);
  await w.send(move("m-1", "daytona", 1));
  await w.at(["ended"]);
  const [, entry] = await w.journaled();
  assert.deepEqual([entry.data.takes.length, entry.data.moves.length, failed], [2, 1, 1], "both in one entry, and the write after it lost");
  const told = plain(w.sent.at(-1));
  assert.deepEqual([w.sent.length, told.split("cap was raised").length - 1, told.split("has room again").length - 1], [1, 1, 1], told);
});

test("a run on its own model key: what a move takes from an allowance billed off the key, the key holds, and the step it paused at is sent", { timeout: 60_000 }, async (t) => {
  const limits = spentShared("daytona");
  const w = await world(t, limits, { key: true });
  await w.at(["parked"]);
  assert.equal(w.sent.length, 0);
  await w.send(move("m-1", "daytona", 1));
  await w.at(["ended", "parked"]);
  const entries = await w.journaled();
  assert.equal(keyNowOf(entries), modelKeyUsdOf({ ...limits, otherUsd: limits.otherUsd + 1, allowances: [allowance("anthropic", 0.0001), allowance("e2b", 1)] }, OFF_KEY));
  assert.deepEqual([(await w.server.runs.get("run-1")).state, w.sent.length, entries.length], ["ended", 1, 1], plain(await w.server.runs.get("run-1")));
});

test("a run on its own model key: a move from an allowance billed on the key leaves the key as it was", { timeout: 60_000 }, async (t) => {
  const w = await world(t, spentShared("fal"), { key: true });
  await w.at(["parked"]);
  await w.send(move("m-1", "fal", 1));
  await w.at(["ended"]);
  const entries = await w.journaled();
  assert.deepEqual([keyNowOf(entries), entries.length, w.sent.length], [undefined, 1, 1]);
});

for (const order of ["the raise first", "the move first"]) {
  test(`a raise that names a ceiling and a move in one take, ${order}: the run's own model key holds what the final budgets give it`, { timeout: 60_000 }, async (t) => {
    const limits = spentShared("daytona");
    const raised = { ...limits, otherUsd: 0.5001, allowances: [allowance("anthropic", 0.0001), allowance("daytona", 1.25), allowance("e2b", 1)] };
    const rows = [{ kind: "raise", body: { capUsd: limitsSumUsd(raised), limits: limitsBody(raised), ceilingUsd: 5 } }, move("m-1", "daytona", 0.75)];
    if (order === "the move first") rows.reverse();
    let paired;
    const w = await world(t, limits, {
      key: true,
      command: async (original, row, server) => {
        // The runner hands the second on as well: taken already, by the entry of the first.
        if (paired) return row.id === paired.id ? { taken: true } : original(row);
        paired = await sendCommand(server, "run-1", rows[1]);
        const [first] = await Promise.all([original(row), original(await commandRow(server, "run-1", paired.id))]);
        return first;
      },
    });
    await w.at(["parked"]);
    await w.send(rows[0]);
    await w.at(["ended"]);
    const entries = await w.journaled();
    assert.equal(entries.length, 1, `one take: ${plain(entries)}`);
    const final = { timeUsd: 0, otherUsd: 1.2501, allowances: [allowance("anthropic", 0.0001), allowance("daytona", 0.5), allowance("e2b", 1)] };
    assert.equal(keyNowOf(entries).toFixed(9), modelKeyUsdOf(final, OFF_KEY).toFixed(9));
    assert.deepEqual([entries[0].data.capUsd, entries[0].data.allowances], [limitsSumUsd(raised), final.allowances]);
    assert.equal(w.sent.length, 1);
  });
}
