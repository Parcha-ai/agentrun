// A stop or a cancel reaches a run's loop while the loop still has an earlier message: that message is handed on once, what
// comes after the stop is not, and a message the loop answers at once keeps its place before the stop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startRunner } from "../dist/runner/runner.js";
import { sendCommand } from "../dist/runner/commands.js";
import { observed, queue, recorder, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 40 };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A run whose loop has each message for `answer(row)`: what it saw, in order. `keeps`: its stop keeps the run's computer. */
async function open(t, answer, keeps = false) {
  const opened = await stores({ runners: 1, t });
  await queue(opened.server, "run-1");
  const seen = [];
  let end;
  const createLoop = () => ({
    start: () => new Promise((resolve) => (end = resolve)),
    command: async (row) => {
      seen.push(`${row.kind} ${row.body?.text ?? ""}`.trim());
      return await answer(row);
    },
    stop: async (reason) => {
      if (reason.kind !== "command") return void end({ state: "interrupted" });
      seen.push(`${reason.cancel ? "cancel" : "stop"} ${reason.commandId}`);
      if (!keeps) await wait(300).then(() => end({ state: "interrupted" }));
    },
    ...(keeps ? { keepsComputer: (reason) => reason.kind === "command" } : {}),
  });
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...TIMING });
  t.after(async () => {
    end?.({ state: "interrupted" });
    await runner.close();
  });
  await until(() => end !== undefined, "the loop runs");
  const send = (kind, body = {}) => sendCommand(opened.server, "run-1", { kind, body });
  return { seen, send };
}

for (const kind of ["stop", "cancel"]) test(`a ${kind} behind a message the loop still has: the loop is told, once, and nothing after it is handed on`, async (t) => {
  let answered;
  const run = await open(t, () => new Promise((resolve) => (answered = resolve)));
  await run.send("steer", { text: "first" });
  await until(() => run.seen.length === 1, "the message handed on");
  await run.send("steer", { text: "second" });
  const row = await run.send(kind);
  await run.send(kind);
  await until(() => run.seen.length >= 2, `the ${kind} handed on`, 8_000);
  answered({ refused: "too late" });
  await wait(1_000);
  assert.deepEqual(run.seen, ["steer first", `${kind} ${row.id}`]);
});

test("a stop behind messages the loop answers soon: each message first, then the stop", async (t) => {
  const run = await open(t, () => wait(700).then(() => ({ taken: true })));
  await run.send("steer", { text: "first" });
  await run.send("steer", { text: "second" });
  const row = await run.send("stop");
  await until(() => run.seen.length >= 3, "all handed on", 8_000);
  await wait(500);
  assert.deepEqual(run.seen, ["steer first", "steer second", `stop ${row.id}`]);
});

test("a stop that keeps the run's computer, behind a message the loop still has: told once, also when that message is answered", async (t) => {
  let answered;
  const run = await open(t, () => new Promise((resolve) => (answered = resolve)), true);
  await run.send("steer", { text: "first" });
  await until(() => run.seen.length === 1, "the message handed on");
  const row = await run.send("stop");
  await until(() => run.seen.length >= 2, "the stop handed on", 8_000);
  answered({ taken: true });
  await wait(1_000);
  assert.deepEqual(run.seen, ["steer first", `stop ${row.id}`]);
});

test("a stop that keeps the run's computer, behind a message the loop never answers: the owner's release still reaches the loop, once, and no message does", async (t) => {
  const run = await open(t, (row) => (row.kind === "steer" ? new Promise(() => {}) : { taken: true }), true);
  await run.send("steer", { text: "first" });
  await until(() => run.seen.length === 1, "the message handed on");
  const row = await run.send("stop");
  await until(() => run.seen.length >= 2, "the stop handed on", 8_000);
  await run.send("steer", { text: "second" });
  await run.send("computer_release");
  await until(() => run.seen.length >= 3, "the release handed on", 8_000);
  await wait(1_000);
  assert.deepEqual(run.seen, ["steer first", `stop ${row.id}`, "computer_release"]);
});

test("a stop that keeps the run's computer, behind the owner's release, which the loop still has: the release reaches the loop once", async (t) => {
  const run = await open(t, () => new Promise(() => {}), true);
  await run.send("computer_release");
  await until(() => run.seen.length === 1, "the release handed on");
  const row = await run.send("stop");
  await until(() => run.seen.length >= 2, "the stop handed on", 8_000);
  await wait(1_000);
  assert.deepEqual(run.seen, ["computer_release", `stop ${row.id}`]);
});

test("a stop behind the owner's release, which the loop still has and which went past a message it can't take: the loop is told, once", async (t) => {
  const run = await open(t, (row) => (row.kind === "steer" ? Promise.reject(new Error("not now")) : new Promise(() => {})));
  await run.send("steer", { text: "first" });
  await run.send("computer_release");
  await until(() => run.seen.includes("computer_release"), "the release handed on", 8_000);
  const row = await run.send("stop");
  await until(() => run.seen.includes(`stop ${row.id}`), "the stop handed on", 8_000);
  await wait(1_000);
  assert.deepEqual(run.seen.filter((one) => one !== "steer first"), ["computer_release", `stop ${row.id}`]);
});
