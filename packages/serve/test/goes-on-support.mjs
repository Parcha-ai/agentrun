// A server whose runs may set wakes on themselves, and the journal of a run, for the tests of what opens a run again.
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { everWoke } from "../dist/going-on.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { wakeTarget } from "../dist/run-wakes.js";
import { agent, serve, withEnv } from "./support.mjs";
import { until } from "./trigger-support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";

const FAUX = new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname;
export const GOAL = "Keep the price list current.";
export const runEntries = (store, run) => journalEntries(store.readJournal(run), BACKGROUND_CONTEXT);

/** A server with the scripted command line harnesses, whose runs may set wakes. `opening`: told each runner's store as it opens. */
export async function server(t, { opening, ...more } = {}) {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  const lines = [];
  const { api, store, crashRunner, closeRunner } = await serve(t, { faux: FAUX, harnessTable: fauxTable(FAUX), childRuns: { log: (line) => lines.push(line) }, ...(opening ? { watchRunnerStore: opening } : {}), ...more });
  const start = async (id, { harness, more = "", tools = ["wake"] } = {}) => {
    const words = `${GOAL}${more}`;
    const made = await api("POST", "/agents", agent(id, { instructions: `The agent's own secret plan.${more}`, tools, ...(harness ? { harness } : {}) }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const run = await api("POST", `/agents/${id}/runs`, { input: { content: words }, max_cost_usd: 1 });
    assert.ok(run.status < 300, JSON.stringify(run.body));
    return run.body.run_id;
  };
  return { api, store, crashRunner, closeRunner, start, lines };
}

/** That run `run` set a wake on itself with its tool, which works only where a run is a process of its own. */
export const hasWoken = async ({ store }, run) => assert.equal(everWoke(await runEntries(store, run)), true, "the run set its wake");

/** A wake that run `run` set on itself, due now: what became of its newest firing, [status, reason]. */
export async function dueWake({ store }, agentId, run, id = `due-${run}`) {
  const nextAt = Date.now() + 300;
  await store.triggers.create({ id, agentId, name: id, enabled: true, source: { kind: "schedule", at: new Date(nextAt).toISOString() }, target: wakeTarget(run, { by: "run", reason: "Look again." }), nextAt, catchupWindowS: 3600 });
  return async () => { const [fired] = await store.triggers.firings(id); return [fired?.status ?? "due", fired?.status === "sent" ? null : fired?.reason ?? null]; };
}

/** The run's wake at a run paused idle under its open terminal. `asked` counts the model's requests, `paused` waits for the
 *  next pause. One that may open it (`opens`) is one turn, and the run's own read says so before and after. Another leaves
 *  the run as it is and waits: it comes once, after the turn of the person's next message. `back`: what a terminal does that
 *  wakes the run and goes, once or more, the turns it had stopped its answer; each leaves the run as it was. */
export async function wakeAtPause({ api, store }, { run, agentId, asked, paused, opens, back = [] }) {
  const says = async () => (await api("GET", `/runs/${run}`)).body.takes_wakes;
  const again = async (from) => { await until(async () => (await store.runs.get(run)).epoch > from, 90_000, "claimed again"); await paused(); };
  await hasWoken({ store }, run);
  assert.equal(await says(), opens ? true : undefined);
  for (const [n, comes] of back.entries()) {
    const from = [(await store.runs.get(run)).epoch, asked()];
    const turns = (await comes()) ?? 0;
    await again(from[0]);
    assert.deepEqual([asked(), await says()], [from[1] + turns, opens ? true : undefined], `terminal ${n + 1} changed nothing`);
  }
  const listed = (await api("GET", "/runs")).body.runs.find((one) => one.run_id === run);
  assert.deepEqual([listed.idle_paused, "takes_wakes" in listed], [true, false], "a list leaves it out");
  let before = asked(), { epoch } = await store.runs.get(run);
  const became = await dueWake({ store }, agentId, run);
  if (!opens) {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    assert.deepEqual([(await became())[0], asked(), (await store.runs.get(run)).epoch], ["due", before, epoch], "it waits, the run as it was");
    assert.equal((await api("POST", `/runs/${run}/messages`, { content: "And now?", expect_mode: "steer" })).status, 202);
    await until(() => asked() === before + 1, 60_000, "the person's turn");
    before += 1;
  }
  await until(async () => (await became())[0] !== "due", 90_000, "what became of the wake");
  assert.deepEqual(await became(), ["sent", null]);
  await until(() => asked() > before, 60_000, "the wake's turn");
  await again(epoch);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  await paused();
  assert.deepEqual([asked(), await says()], [before + 1, true], "one turn, and the pause after it takes the next");
  if (!opens) return;
  ({ epoch } = await store.runs.get(run));
  await dueWake({ store }, agentId, run, `next-${run}`);
  await again(epoch);
  assert.deepEqual([asked(), await says()], [before + 2, true], "the next one: one turn more");
}
