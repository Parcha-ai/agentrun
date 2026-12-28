// Shared helpers for the wake tool's test files.
import assert from "node:assert/strict";
import { isMessageRow } from "../dist/timeline/index.js";
import { agent, follow, serve, withEnv } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { armed, fakeClock, LOOK_MS } from "./trigger-support.mjs";

export const FAUX_WAKE = new URL("./fixtures/faux-wake.mjs", import.meta.url).pathname;
export const PRICED = new URL("./fixtures/faux-wake-priced.mjs", import.meta.url).pathname;
export const ON = { AGENTRUN_RUN_WAKES: "1" };
export const SENTENCE = "You are awake again because of a wake you set yourself. The server wrote this message; no person did.";
export const NOTE = "See whether the build has ended.";
export const setIn = (in_s = 60, reason = NOTE) => ["wake", { action: "set", reason, in_s }];

/** A server with wakes on, each run in a process of its own as the CLI's are (its runner sets the wake), its triggers' clock at now, its model making the calls a run's message lists. */
export function serverOn(storeOnTarget) {
  return async function server(t, options = {}) {
    withEnv(t, ON);
    await storeOnTarget();
    const clock = fakeClock(new Date().toISOString());
    const { api, store } = await serve(t, { triggerClock: clock, faux: FAUX_WAKE, harnessTable: fauxTable(FAUX_WAKE), childRuns: {}, ...options });
    // A run's wake is set by its runner, on the machine's clock: time goes on from there, however long the run took to start,
    // and only once the timer is armed, since a look under way would miss it.
    // When checking for no second message, only the next periodic look may be armed.
    const on = async (seconds, { idle = false } = {}) => {
      const at = Math.max(clock.now(), Date.now()) + seconds * 1000;
      await armed(clock, idle ? clock.now() + LOOK_MS : at, 30_000);
      clock.to(new Date(at).toISOString());
    };
    return { api, store, clock, on };
  };
}
/** A run of a new agent `id` that made `calls` and went to sleep, by its id. */
export async function asleep(api, id, calls, { harness, hold, cap = 1, say = "", computer } = {}) {
  const words = `Calls ${JSON.stringify(calls)}${hold ? `\nHold until ${hold}.` : ""}${say}`;
  const made = await api("POST", "/agents", agent(id, { instructions: words, tools: ["wake"], ...(harness ? { harness } : {}), ...(computer ? { computer } : {}) }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await api("POST", `/agents/${id}/runs`, { input: { content: words }, ...(cap ? { max_cost_usd: cap } : {}) });
  assert.ok(run.status < 300, JSON.stringify(run.body));
  if (!hold) await follow(api, run.body.run_id, ["completed"], { deadlineMs: 60_000 });
  return run.body.run_id;
}
export const read = async (api, run) => (await api("GET", `/runs/${run}`)).body;
export const wakesOf = async (api, run) => (await api("GET", "/triggers")).body.triggers.filter((one) => one.target.run_id === run);
/** The messages run `id` was given, once it has completed holding `n` of them. */
export async function messages(api, id, n) {
  const { rows } = await follow(api, id, ["completed"], { deadlineMs: 60_000, done: (all) => all.filter(isMessageRow).length >= n });
  return rows.filter(isMessageRow).map((row) => row.text ?? row.summary);
}
