// keptCapCuts' `rests`: whether the main conversation's last request was refused because the run rests, by the error's
// fields alone, until the next one is admitted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AdmissionClosed, HarnessRunError, TurnParked } from "@parcha/agentrun-kernel";
import { CapRefused } from "@parcha/agentrun-kernel/kernel/cap";
import { keptCapCuts } from "@parcha/agentrun-kernel/process";

const asks = () => {
  let answer = () => undefined;
  const kept = keptCapCuts({ beforeRequest: async () => answer() });
  return { rests: kept.rests, ask: async (error, request = {}) => {
    answer = () => { if (error) throw error; };
    await kept.hooks.beforeRequest({ model: "m", ...request }).catch((thrown) => assert.equal(thrown, error));
    return kept.rests();
  } };
};
test("the words of messages sent into a turn go to what waits for them, never on to the host", async () => {
  const got = [];
  const kept = keptCapCuts({ beforeRequest: async (request) => void got.push(request) }, async (request) => void got.push(request));
  await kept.hooks.beforeRequest({ model: "m", sentInto: ["words"] });
  assert.deepEqual(got, [{ model: "m", sentInto: ["words"] }, { model: "m" }]);
});

const cap = new CapRefused("no room", { forGood: false, spentUsd: 1 });

test("the cap, a park, an end and a stop rest the run; any other refusal does not", async () => {
  for (const error of [cap, new HarnessRunError("refused", 1, 0, { refusal: "spend_cap_reached" }), new AdmissionClosed("parked"), new TurnParked("parked"), new HarnessRunError("aborted", 1, 0)]) {
    assert.equal(await asks().ask(error), true, error.name);
  }
  for (const error of [new Error("spend_cap_reached: ADMISSION_CLOSED"), new HarnessRunError("refused", 1, 0), new HarnessRunError("turn_limit", 1, 0), new HarnessRunError("model_error", 1, 0)]) {
    assert.equal(await asks().ask(error), false, error.message);
  }
});

test("the next request admitted, or refused for a reason of its own, ends it; a side call or another conversation says nothing of it", async () => {
  const { ask, rests } = asks();
  assert.equal(rests(), false);
  assert.equal(await ask(cap, { unanswered: true }), true, "a summary answers no turn, and counts");
  for (const other of [{ side: true }, { host: "h" }, { conversation: "child" }]) assert.equal(await ask(undefined, other), true);
  assert.equal(await ask(undefined), false);
  for (const other of [{ side: true }, { host: "h" }, { conversation: "child" }]) assert.equal(await ask(cap, other), false);
  await ask(cap);
  assert.equal(await ask(new Error("its own")), false);
});
