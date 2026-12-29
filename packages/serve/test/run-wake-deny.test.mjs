import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { RUN_TOOL_DENIES_FLOOR } from "../dist/runner/presence.js";
import { RUNNER_STALE_MS } from "../dist/store/store.js";
import { deniedText } from "../dist/refusal-words.js";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { NOTE, read, serverOn, setIn } from "./run-wake-tool-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, withEnv } from "./support.mjs";
import { until } from "./trigger-support.mjs";

const FAUX = new URL("./fixtures/faux-wake-ask.mjs", import.meta.url).pathname;
const server = serverOn(serverStoreOnTarget);
const refusal = deniedText("wake", undefined, "agent");
const words = `Turns ${JSON.stringify([[setIn()], [setIn()]])}`;

async function start(t, harness, deny) {
  const file = join(await scratch(t), "answers.jsonl");
  withEnv(t, { AGENTRUN_TEST_FAUX_HARNESS_OPENED: file });
  const { api, store } = await server(t, { faux: FAUX, harnessTable: fauxTable(FAUX) });
  // As in run-tool-deny, the checkout's version can predate support for run settings.
  const runner = await until(async () => (await store.runners.live(RUNNER_STALE_MS))[0], 30_000, "runner present");
  await store.runners.put({ ...runner, version: RUN_TOOL_DENIES_FLOOR });
  const made = await api("POST", "/agents", agent("sleeper", { instructions: words, tools: ["wake"], ...(harness ? { harness } : {}) }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await api("POST", "/agents/sleeper/runs", {
    input: { content: words }, max_cost_usd: 1,
    ...(deny ? { tool_settings: { wake: { permission: "deny" } } } : {}),
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const run = started.body.run_id;
  const stored = async () => (await store.triggers.list("sleeper")).filter((row) => row.target.run_id === run);
  return { api, run, stored, file };
}

async function turn(api, run, n) {
  const end = `Turn ${n} over.`;
  const { rows } = await follow(api, run, ["completed"], {
    deadlineMs: 60_000,
    done: (all) => all.some((row) => row.text === end || row.summary === end),
  });
  const results = rows.filter((row) => row.kind === "tool_result" && row.tool_name === "wake");
  assert.equal(results.length, n, JSON.stringify(results));
  return results.at(-1);
}

for (const harness of [undefined, "codex", "claude-agent"]) {
  test(`on ${harness ?? "pi"} a run's wake deny reaches the model and leaves no wake, even after a message`, { timeout: 180_000 }, async (t) => {
    const { api, run, stored, file } = await start(t, harness, true);
    for (const n of [1, 2]) {
      if (n === 2) {
        const sent = await api("POST", `/runs/${run}/messages`, { content: "Check again." });
        assert.deepEqual([sent.status, sent.body.mode], [202, "follow_up"], JSON.stringify(sent.body));
      }
      const result = await turn(api, run, n);
      assert.deepEqual([result.tool_status, result.tool_result_preview], ["failed", refusal], JSON.stringify(result));
      const records = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      if (harness) assert.deepEqual(records.filter((row) => row.answer?.tool === "wake"), [], "the gate stopped wake before it ran");
      const answers = records.map((row) => harness ? row.refused : row.answer);
      assert.deepEqual(answers.filter((a) => a?.tool === "wake").map((a) => a.text), Array(n).fill(refusal), `turn ${n}`);
      assert.deepEqual(await stored(), []);
      const now = await read(api, run);
      assert.deepEqual([now.status, now.state, now.wake], ["completed", "idle", undefined]);
    }
  });

  test(`on ${harness ?? "pi"} the same call without a deny stores the run's wake`, { timeout: 120_000 }, async (t) => {
    const { api, run, stored } = await start(t, harness, false);
    assert.equal((await turn(api, run, 1)).tool_status, "success");
    const wakes = await stored();
    assert.equal(wakes.length, 1);
    const [wake] = wakes;
    assert.deepEqual([wake.enabled, wake.target.wake.by, wake.target.wake.reason], [true, "run", NOTE]);
    assert.deepEqual((await read(api, run)).wake, { trigger_id: wake.id, why: NOTE, at: new Date(wake.nextAt).toISOString() });
  });
}
