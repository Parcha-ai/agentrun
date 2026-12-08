// Each place a run can fail before or around its harness says its class (runner/failure-cause.ts) on the runner's
// run_ended event and as the run's error's details.reason: a harness that is not installed (harness_install), a sign-in
// its harness needs that will not read back (harness_signin), and a record of the run that cannot cross to its process
// (protocol). Each is driven through the adapter loop and the runner, as a run's own process runs them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { ClaimRefused } = await import("../dist/runner/loop-contract.js");
const { FrameTooLarge } = await import("../dist/runner/run-channel.js");
const { HarnessUnavailable } = await import("../dist/provider.js");
const { viewOverStore } = await import("../dist/store-view.js");

const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };

/** Runs run-1 to its failed end on a runner whose loops are `createLoop`; the runner's ended event and the run's error. */
async function failedWith(t, createLoop) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const events = [];
  const runner = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", onEvent: (event) => events.push(event), ...TIMING });
  t.after(() => runner.close());
  await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === "failed" && now.runner === null && now;
  }, "the run failed and was released", 5_000);
  const ended = await until(async () => events.find((event) => event.type === "ended"), "the runner said the run's end", 5_000);
  const view = await viewOverStore(opened.server, "run-1", { origin: "https://run.test", serverSecrets: () => [] });
  return { ended, error: view.error };
}

/** The adapter loop whose spec build throws `error`, as a harness's setup does. */
const specThrows = (error) => createAdapterLoop(() => {
  throw error;
});

test("a harness that is not installed: the run's end and error say harness_install, and its words", async (t) => {
  const { ended, error } = await failedWith(t, specThrows(new HarnessUnavailable("Codex 0.99 is not installed in /data/harnesses. Install it with: agentrun harness install codex", "install")));
  assert.deepEqual([ended.status, ended.cause], ["failed", "harness_install"], JSON.stringify(ended));
  assert.equal(ended.said, undefined, "the end says no words of the run's");
  assert.match(error.message, /is not installed/, JSON.stringify(error));
  assert.deepEqual(error.details, { reason: "harness_install" }, JSON.stringify(error));
});

test("a harness's setup error coded as not its pinned build: harness_install", async (t) => {
  const { ended } = await failedWith(t, specThrows(Object.assign(new Error("the Claude Agent CLI is not the pinned build"), { code: "CLAUDE_AGENT_PIN_MISMATCH" })));
  assert.equal(ended.cause, "harness_install", JSON.stringify(ended));
});

test("a sign-in the run's harness needs that will not read back: harness_signin", async (t) => {
  const { ended, error } = await failedWith(t, specThrows(new ClaimRefused("The sign-in handed to this run does not read back.", { failure: "harness_signin" })));
  assert.equal(ended.cause, "harness_signin", JSON.stringify(ended));
  assert.deepEqual(error.details, { reason: "harness_signin" }, JSON.stringify(error));
});

test("a record of the run that does not cross the channel to its process: protocol, written by the runner", async (t) => {
  const tooLarge = () => ({ start: async () => { throw new FrameTooLarge("a call of 40000000 bytes is past the channel's 33554432"); }, command: async () => ({ later: "no" }), stop: async () => {} });
  const { ended, error } = await failedWith(t, tooLarge);
  assert.equal(ended.cause, "protocol", JSON.stringify(ended));
  assert.match(error.message, /does not fit the channel/, JSON.stringify(error));
  assert.deepEqual(error.details, { reason: "protocol" }, JSON.stringify(error));
});
