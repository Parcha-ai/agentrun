// POST /runs/{id}/messages with `expect_mode`: the message is written only as that mode, read again in the message's
// write turn; otherwise 412 precondition_failed (reason mode_not_expected, the mode it would take now) and nothing is
// written. A host that bills each turn sends `steer` with a message it holds no turn for, so a run that ended meanwhile
// is never opened again outside a turn it admitted. On the faux model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { serve } from "./support.mjs";

async function until(api, runId, check, what) {
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const read = (await api("GET", `/runs/${runId}`)).body;
    if (check(read)) return read;
  }
  assert.fail(`run ${runId} never ${what}`);
}

test("a message expecting a steer to a run that ended is 412 and writes nothing; one expecting the follow-up it is takes it", { timeout: 120_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", { definition: { id: "answerer", name: "answerer", instructions: "Answer.", tools: [] } })).status, 201);
  const runId = (await api("POST", "/agents/answerer/runs", { input: { content: "Say hi." } })).body.run_id;
  await until(api, runId, (read) => read.status === "completed", "completed");

  const wrong = await api("POST", `/runs/${runId}/messages`, { content: "And again.", expect_mode: "both" });
  assert.deepEqual([wrong.status, wrong.body.error.fields[0].field], [422, "expect_mode"]);

  const steer = await api("POST", `/runs/${runId}/messages`, { content: "And again.", expect_mode: "steer" });
  assert.deepEqual([steer.status, steer.body.error.code, steer.body.error.details], [412, "precondition_failed", { reason: "mode_not_expected", mode: "follow_up" }]);
  assert.match(steer.body.error.message, /^Not sent: the run would take this message as a follow-up now/);
  const read = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(read.status, "completed", "not opened again");
  assert.deepEqual(read.refused_messages, [], "a 412 wrote nothing, so nothing was refused");

  const followUp = await api("POST", `/runs/${runId}/messages`, { content: "And again.", expect_mode: "follow_up" });
  assert.deepEqual([followUp.status, followUp.body.mode], [202, "follow_up"], JSON.stringify(followUp.body));
  await until(api, runId, (read) => read.status === "completed", "completed its follow-up");
});
