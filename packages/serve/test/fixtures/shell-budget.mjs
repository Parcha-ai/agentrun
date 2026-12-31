import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";

const refusal = "The command was not run: this run's spending limit is used up. Raise the limit, then send it again.\nagentrun runs raise-cap run-1 --max-cost-usd N";

// Exercise the same admission cases over each wire. The computer books a step on the same ledger the front reads.
export function shellBudgetTests(name, connect, door = true) {
  const row = (title, scenario) => test(name + " " + title, { timeout: 15000 }, async t => {
    const sessions = memorySessionStore();
    const state = { capUsd: 1, waitingAt: undefined, ready: Promise.resolve(), allowed: true };
    const cap = runCap({ sessions, capUsd: () => state.capUsd, modelOf: () => undefined });
    const writer = await sessions.open(TOOL_SESSION);
    const paid = await cap.tools(writer);
    let steps = 0;
    const book = async (usd, hold = false) => {
      const id = String(++steps);
      await paid.admit({ id, name: "computer", tool: "compute", holdUsd: usd, basis: "time", ...(hold ? { hold } : { owed: true }) });
      if (!hold) await paid.settle(id, usd);
    };
    const calls = [];
    const send = await connect(t, {
      shellBudget: {
        runId: "run-1",
        judged: () => state.ready,
        read: async () => {
          calls.push("read");
          return { capUsd: state.capUsd, spentUsd: paid.capSpentUsd(), waitingAt: state.waitingAt };
        },
      },
      check: async text => {
        if (!state.allowed) throw new Error("write access withdrawn");
        return text;
      },
      admit: async () => (calls.push("gate"), { release() {} }),
      run: async () => {
        calls.push("computer");
        await state.working;
        await book(0.125);
        return { exitCode: 0, output: "ran", stdout: "ran", stderr: "", timedOut: false };
      },
    });
    const refused = async (count = 1) => {
      const before = await writer.read();
      const outputs = await Promise.all(Array.from({ length: count }, () => send().done));
      assert.deepEqual(outputs, Array(count).fill(refusal));
      assert.deepEqual(calls.splice(0), Array(count).fill("read"));
      assert.deepEqual(await writer.read(), before);
    };
    const runs = async () => {
      const before = paid.capSpentUsd();
      assert.equal(await send().done, "ran");
      assert.equal(paid.capSpentUsd(), before + 0.125);
      assert.deepEqual(calls.filter(c => c !== "read"), door ? ["gate", "computer"] : ["computer"]);
    };
    await scenario({ state, calls, send, book, refused, runs, paid });
  });
  row("refuses at booked spend and runs once after a raise", async ({ state, book, refused, runs }) => {
    await book(1);
    await refused();
    state.capUsd = 2;
    await runs();
  });
  row("respects a budget pause with room left only until the raise", async ({ state, book, refused, runs }) => {
    await book(0.75);
    state.waitingAt = 1;
    await refused();
    state.capUsd = 2;
    await runs();
  });
  row("refuses two concurrent commands within cap tolerance and keeps no slot", async ({ state, book, refused, runs }) => {
    await book(1 - 5e-10);
    await refused(2);
    state.capUsd = 2;
    await runs();
  });
  row("Esc interrupts the wait for the ledger before admission", async ({ state, send, calls, paid }) => {
    const ready = Promise.withResolvers();
    state.ready = ready.promise;
    const one = send();
    await one.stop();
    assert.equal(await one.done, "[interrupted: the command was stopped before it began]");
    ready.resolve();
    assert.deepEqual(calls, []);
    assert.equal(paid.capSpentUsd(), 0);
  });
  row("a ledger that fails to open leaves no command behind", async ({ state, send, calls, paid }) => {
    state.ready = Promise.reject(new Error("unavailable"));
    state.ready.catch(() => {});
    assert.match(await send().done, /spending limit could not be checked/);
    assert.deepEqual(calls, []);
    assert.equal(paid.capSpentUsd(), 0);
  });
  if (door) row("checks access before looking at the spent limit", async ({ state, book, send, calls }) => {
    await book(1);
    state.allowed = false;
    const words = await send().done;
    assert.match(words, /withdrawn/);
    assert.doesNotMatch(words, /limit/);
    assert.deepEqual(calls, []);
  });
  row("a computer hold leaves room for a command", async ({ book, runs, paid }) => {
    await book(0.5);
    await book(0.5, true);
    assert.equal(paid.capHeldUsd(), 0.5);
    await runs();
  });
  row("a run without a cap admits the command", async ({ state, book, runs }) => {
    state.capUsd = undefined;
    await book(2);
    await runs();
  });
  row("one already running finishes and books once at the limit", async ({ state, calls, send, book, paid }) => {
    const finish = Promise.withResolvers();
    state.working = finish.promise;
    const one = send();
    for (let i = 0; !calls.includes("computer"); i++) {
      assert.ok(i < 300, "the command started");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await book(1);
    finish.resolve();
    assert.equal(await one.done, "ran");
    assert.equal(paid.capSpentUsd(), 1.125);
  });
}

export function codexCommands({ send, got, until }, records) {
  let next = 0;
  return () => {
    const n = next++;
    send("thread/shellCommand", { threadId: "th-1", command: "pwd" });
    const frame = method => got.filter(m => m.method === method)[n]?.params;
    const done = (async () => {
      await until(() => frame("turn/completed"), "the command ended");
      assert.equal(got.some(m => m.error), false);
      assert.ok(got.filter(m => m.method === "thread/status/changed" && m.params.status.type === "idle").length >= n + 1);
      const item = frame("item/completed").item;
      assert.equal(item.id, frame("item/started").item.id);
      if (item.exitCode === 0) await until(() => records().every(count => count > 0), "a record");
      else {
        assert.equal(frame("turn/completed").turn.status, /interrupted/.test(item.aggregatedOutput) ? "interrupted" : "completed");
        assert.ok(records().every(count => count === 0));
      }
      return item.aggregatedOutput.trim();
    })();
    return { done, stop: async () => {
      await until(() => frame("item/started"), "the command began");
      send("turn/interrupt", { threadId: "th-1", turnId: frame("item/started").turnId });
    } };
  };
}
