import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { RUN_TOOL_DENIES_FLOOR } from "../dist/runner/presence.js";
import { RUNNER_STALE_MS } from "../dist/store/store.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { NOTE, read, serverOn, setIn } from "./run-wake-tool-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, withEnv, wholeLines } from "./support.mjs";
import { until } from "./trigger-support.mjs";

const FAUX = new URL("./fixtures/faux-wake-ask.mjs", import.meta.url).pathname;
const server = serverOn(serverStoreOnTarget);
const refusal = "<harness>\n[error] Tool wake is not available\n</harness>";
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
  const records = async () => wholeLines(await readFile(file, "utf8")).map((line) => JSON.parse(line));
  return { api, run, stored, records, store };
}

async function turn(api, run, n) {
  const end = `Turn ${n} over.`;
  const { rows } = await follow(api, run, ["completed"], {
    deadlineMs: 60_000,
    done: (all) => all.some((row) => row.text === end || row.summary === end),
  });
  return rows.filter((row) => row.kind === "tool_result" && row.tool_name === "wake");
}

function checkTools(records, offered) {
  const lists = records.filter((row) => row.tools).map((row) => row.tools);
  assert.ok(lists.length > 0 && lists.every((tools) => tools.includes("wake") === offered), JSON.stringify(lists));
}

for (const harness of [undefined, "codex", "claude-agent"]) {
  test(`on ${harness ?? "pi"} wake stays unavailable after a message to a run that denied it`, { timeout: 180_000 }, async (t) => {
    const { api, run, stored, records, store } = await start(t, harness, true);
    for (const n of [1, 2]) {
      if (n === 2) {
        const sent = await api("POST", `/runs/${run}/messages`, { content: "Check again." });
        assert.deepEqual([sent.status, sent.body.mode], [202, "follow_up"], JSON.stringify(sent.body));
      }
      const results = await turn(api, run, n);
      const seen = await records();
      if (harness) {
        checkTools(seen, false);
        // A call by name to a missing tool appears in the harness journal, outside the host's tool gate.
        const { entries } = await journalRecords(store.readJournal(run), BACKGROUND_CONTEXT);
        const calls = entries.filter((entry) => entry.kind === "faux.call" && entry.data.name === "wake");
        assert.equal(calls.length, n);
        for (const call of calls) {
          const result = entries.find((entry) => entry.kind === "faux.result" && entry.data.callId === call.data.callId);
          assert.equal(result?.data.isError, true);
        }
        assert.deepEqual(seen.filter((row) => row.answer?.tool === "wake"), []);
      } else {
        assert.deepEqual(results.map((row) => row.tool_status), Array(n).fill("failed"));
        assert.deepEqual(seen.map((row) => row.answer), Array(n).fill({ tool: "wake", text: refusal }));
      }
      // wake-denied covers Pi's first call. Here the second call follows a message to the same run.
      if (harness || n === 2) assert.deepEqual(await stored(), []);
      const now = await read(api, run);
      assert.deepEqual([now.status, now.state, now.wake], ["completed", "idle", undefined]);
    }
  });

  if (!harness) continue;
  test(`on ${harness} the same call without a deny stores the run's wake`, { timeout: 120_000 }, async (t) => {
    const { api, run, stored, records } = await start(t, harness, false);
    const results = await turn(api, run, 1);
    assert.deepEqual(results.map((row) => row.tool_status), ["success"]);
    checkTools(await records(), true);
    const wakes = await stored();
    assert.equal(wakes.length, 1);
    const [wake] = wakes;
    assert.deepEqual([wake.enabled, wake.target.wake.by, wake.target.wake.reason], [true, "run", NOTE]);
    assert.deepEqual((await read(api, run)).wake, { trigger_id: wake.id, why: NOTE, at: new Date(wake.nextAt).toISOString() });
  });
}
