// A wake on a run the run started: what it is told and when, what it is never told, what the wake tool says at once,
// and that a server restart loses none of it.
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { WAKE_WAITS_OVER, wakeInput } from "../dist/run-wakes.js";
import { waitsForOf } from "../dist/store-view.js";
import { teamCall } from "../dist/runner/team-rows.js";
import { endsShown, ensureTeamWake } from "../dist/team-workers.js";
import { wakeCall } from "../dist/runner/wake-rows.js";
import { startRowId } from "../dist/team.js";
import { openStore } from "../dist/store/index.js";
import { isFinalRunState } from "../dist/store/run-states.js";
import { isWaitsLine, newsAsTold, newsAttrs, newsOf, NOT_STARTED, runNewsLine, waitOverLine, wakesLead, workerWaitsLine, workerWaitsNews } from "../dist/wake-run.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, asOwner, follow, scratch, serve, withEnv } from "./support.mjs";
import { mintSecret } from "../dist/standard-webhooks.js";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { armed, fakeClock, hookServer, looked, onlyLooks, until } from "./trigger-support.mjs";

const FAUX_WAKE = new URL("./fixtures/faux-wake.mjs", import.meta.url).pathname;
const FAUX_PRICED = new URL("./fixtures/faux-wake-priced.mjs", import.meta.url).pathname;
const SECRET = "the worker's own words";

/** FAUX_WAKE, but a later message of the person's "Then calls <json>" makes those calls in that turn; then
 *  "Then hold until <file>." waits for the file, and "Then fail." ends the turn as a model error. */
async function fauxLater(t) {
  const file = join(await scratch(t), "faux-later.mjs");
  const from = (path) => JSON.stringify(pathToFileURL(path).href);
  await writeFile(file, `
import { existsSync, writeFileSync } from "node:fs";
import wake from ${from(FAUX_WAKE)};
import { personOf, personText } from ${from(new URL("./fixtures/faux-model.mjs", import.meta.url).pathname)};
export default async function reply(context, faux) {
  const words = personText(personOf(context).at(-1));
  const calls = /^Then calls (\\[.*\\])$/m.exec(words)?.[1];
  if (!calls) return wake(context, faux);
  const list = JSON.parse(calls);
  const done = context.messages.slice(context.messages.findLastIndex((m) => m.role === "user")).filter((m) => m.role === "toolResult").length;
  if (done < list.length) return faux.message(faux.toolCall(...list[done]), { stopReason: "toolUse" });
  const hold = /^Then hold until (\\S+)\\.$/m.exec(words)?.[1];
  if (hold) writeFileSync(hold + ".held", "");
  while (hold && !existsSync(hold)) await new Promise((resolve) => setTimeout(resolve, 20));
  if (/^Then fail\\.$/m.test(words)) return faux.message("", { stopReason: "error", errorMessage: "400 the model refused" });
  return faux.message("Read.");
}
`);
  return file;
}

/** A server with wakes on, a lead asleep on `wake`, and `worker` to start a run it started. `settings`: the workers' tool
 *  settings, on a server with an owner who can answer an ask. */
async function leading(t, { wake = null, faux = FAUX_WAKE, harness, cap = 1, leadCap = 1, settings, awake } = {}) {
  // The lead is the first agent made: the workers are started by its team tool's own call, as no caller may label them.
  const listed = Array.from({ length: 19 }, (_, n) => `agent-${n + 2}`);
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1" });
  await serverStoreOnTarget();
  const clock = fakeClock(new Date().toISOString());
  let held;
  const options = { data: join(await scratch(t), "agents"), triggerClock: clock, faux, childRuns: {}, ...(harness ? { harnessTable: fauxTable(faux) } : {}), openStore: async (given) => (held = await openStore(given)), ...(settings ? { accounts: true, openSetup: true } : {}) };
  let server = await serve(t, options);
  const api = (...args) => server.api(...args);
  let made = 0;
  // The lead lists its workers at its save, so they stand before it; each is given its words as it is used.
  for (const id of listed) assert.equal((await api("POST", "/agents", agent(id, { tools: ["wake", "ask_person"] }))).status, 201);
  const agentOf = async (calls, { hold, awake, tools = ["wake", "ask_person"] } = {}) => {
    const id = `agent-${++made}`;
    const words = `Calls ${JSON.stringify(calls)}${hold ? `\nHold until ${hold}.` : ""}${awake ? `\nHold awake until ${awake}.` : ""}\n${SECRET}`;
    const lead = made === 1;
    const { definition } = agent(id, { instructions: words, ...(harness ? { harness } : {}), tools: lead ? ["team", ...tools] : tools, ...(lead ? { tool_settings: { team: { agents: listed } } } : settings ? { tool_settings: settings } : {}) });
    const saved = lead ? await api("POST", "/agents", { definition }) : await api("PUT", `/agents/${id}/definition`, { definition: { ...definition, version: 2 } });
    assert.ok(saved.status < 300, JSON.stringify(saved.body));
    return { id, words };
  };
  const start = async (calls, more) => {
    const { id, words } = await agentOf(calls, more);
    const run = await api("POST", `/agents/${id}/runs`, { input: { content: words }, ...(leadCap ? { max_cost_usd: leadCap } : {}) });
    assert.ok(run.status < 300, JSON.stringify(run.body));
    return run.body.run_id;
  };
  const done = (run) => follow(api, run, ["completed"], { deadlineMs: 60_000 });
  const lead = await start(wake ? [["wake", wake]] : [], { awake });
  await done(lead);
  const messages = async (n) => (await follow(api, lead, ["completed"], { deadlineMs: 60_000, done: (all) => all.filter(isMessageRow).length >= n })).rows.filter(isMessageRow).map((row) => row.text ?? row.summary);
  const triggers = async (run = lead) => (await api("GET", "/triggers")).body.triggers.filter((one) => one.target.run_id === run);
  const firings = async () => (await Promise.all((await triggers()).map(async (one) => (await api("GET", `/triggers/${one.id}/firings`)).body.firings))).flat();
  return {
    api, clock, lead, start, done, messages, triggers, firings,
    store: () => server.store,
    /** The server's own store, for a read of it that fails. */
    held: () => held,
    owner: (...args) => asOwner(server)(...args),
    /** The team tool, called for the lead. */
    tool: async (args) => {
      const row = await server.store.runs.get(lead);
      const answer = await teamCall({ store: server.store, env: { ...process.env, AGENTRUN_RUN_WAKES: "1" }, data: options.data, sealKey: undefined }, { runId: lead, agentId: row.agentId, money: { rate: 1 } }, args, undefined, Date.now());
      const text = answer.output.map((part) => part.text).join("");
      return answer.isError ? text : JSON.parse(text);
    },
    /** A run the lead started: by the team tool's call, its start fired at once by hand and its row turned off. */
    worker: async (calls = [], more = {}) => {
      const { id, words } = await agentOf(calls, more);
      const row = await server.store.runs.get(lead);
      const name = id;
      const answer = await teamCall({ store: server.store, env: { ...process.env, AGENTRUN_RUN_WAKES: "1" }, data: options.data, sealKey: undefined }, { runId: lead, agentId: row.agentId, money: { rate: 1 } }, { action: "start", agent_id: id, name, content: words, max_cost_usd: more.cap ?? cap }, undefined, Date.now());
      assert.ok(!answer.isError, answer.output[0].text);
      const fired = await api("POST", `/triggers/${startRowId(lead, name)}/fire`, undefined, { "idempotency-key": name });
      assert.ok(fired.status < 300, JSON.stringify(fired.body));
      assert.equal((await api("PATCH", `/triggers/${startRowId(lead, name)}`, { enabled: false })).status, 200);
      return until(async () => (await server.store.runs.list({ labels: { started_by: lead, worker: name } }))[0]?.id, 60_000, `run of ${name}`);
    },
    /** Until the lead's wakes hold `n` firings, each that waits with the time it is told at, or behind the lead's turn: the server writes that after it. */
    heard: (n) => until(async () => (await firings()).length >= n && (await Promise.all((await triggers()).map((one) => server.store.triggers.pending(one.id)))).flat().every((firing) => firing.retryAt !== null || firing.waitsOn !== null), 60_000, `${n} firings`),
    /** The clock moved on by `ms`, once the timer is armed for then or sooner. */
    after: async (ms) => {
      const at = clock.now() + ms;
      await armed(clock, at, 30_000);
      clock.to(new Date(at).toISOString());
    },
    settle: async () => {
      const at = Math.max(clock.now(), Date.now()) + 31_000;
      await armed(clock, at, 30_000);
      clock.to(new Date(at).toISOString());
    },
    restart: async (env = {}) => {
      await server.stop();
      Object.assign(process.env, env);
      server = await serve(t, options);
    },
    read: async (run = lead) => (await api("GET", `/runs/${run}`)).body,
    /** The wake tool, called for the lead as its runner calls it. */
    call: async (args, run = lead) => {
      const row = await server.store.runs.get(run);
      const answer = await wakeCall(server.store, { runId: run, agentId: row.agentId }, args, undefined, Date.now());
      const text = answer.output.map((one) => one.text).join("");
      return answer.isError ? text : JSON.parse(text);
    },
  };
}

test("two runs that end together are one message of ids and fixed words, and the lead waits on", { timeout: 180_000 }, async (t) => {
  const one = await leading(t);
  const hold = join(await scratch(t), "go");
  const [a, b] = [await one.worker([], { hold }), await one.worker([], { hold })];
  await writeFile(hold, "");
  await one.heard(2);
  await one.after(5_000);
  const [, told, ...more] = await one.messages(2);
  assert.equal(more.length, 0);
  assert.ok(told.includes(`Run ${a} ended: completed.`) && told.includes(`Run ${b} ended: completed.`), told);
  assert.ok(told.includes('<trigger-payload source="run" untrusted>'), told);
  assert.ok(!told.includes("pull request") && !told.includes(SECRET) && !told.includes("Asleep."), told);
  assert.deepEqual((await one.triggers()).map((row) => [row.enabled, row.disabled ?? null]), [[false, null]], "off with no reason after the last end");
});

test("a worker's end is gathered for half a minute while others work, one that writes is told within ten seconds with what was gathered, and the last one's end within five", { timeout: 240_000 }, async (t) => {
  const one = await leading(t);
  await until(() => onlyLooks(one.clock), 10_000, "no team: the longest look");
  const hold = join(await scratch(t), "go");
  const last = await one.worker([], { hold });
  await until(() => one.clock.timer?.at === one.clock.now() + 5_000, 10_000, "an open worker: a look every five seconds");
  const ended = [await one.worker(), await one.worker()];
  await one.heard(2);
  await one.after(10_000);
  await sleep(300);
  assert.equal((await one.messages(1)).length, 1, "their ends are gathered still");
  const { agentId, labels } = await one.store().runs.get(last);
  const wrote = await teamCall({ store: one.store(), env: { ...process.env, AGENTRUN_RUN_WAKES: "1" }, data: undefined, sealKey: undefined }, { runId: last, agentId, labels }, { action: "message", to: "lead", content: "Which one first?" }, undefined, one.clock.now());
  assert.ok(!wrote.isError, wrote.output[0].text);
  // No server is told of the letter: its next look finds it.
  for (let n = 0; n < 2; n++) await one.after(5_000);
  const [, told] = await one.messages(2);
  for (const line of [...ended.map((run) => `Run ${run} ended: completed.`), `Run ${last} wrote to you.`]) assert.ok(told.includes(line), told);
  await writeFile(hold, "");
  await one.heard(4);
  const due = await one.store().triggers.pending((await one.triggers())[0].id);
  assert.deepEqual(due.map(({ retryAt }) => retryAt - one.clock.now()), [5_000], "one that ended at the same moment is told with it");
  await one.after(5_000);
  const [, , end, ...more] = await one.messages(3);
  assert.ok(end.includes(`Run ${last} ended: completed.`) && !end.includes(ended[0]), end);
  assert.equal(more.length, 0);
  await until(() => onlyLooks(one.clock), 10_000, "no worker open: the longest look again");
});

for (const busy of [false, true]) test(`ten workers that end six seconds apart are ${busy ? "two turns of a lead at work on the first" : "at most three turns of a lead that rests"}, each told once`, { timeout: 300_000 }, async (t) => {
  const dir = await scratch(t);
  const awake = join(dir, "awake"), hold = join(dir, "go");
  const one = await leading(t, busy ? { awake } : {});
  const ended = [await one.worker([], { hold })];
  for (let n = 1; n <= 9; n++) {
    ended.unshift(await one.worker());
    await one.heard(n);
    await one.after(busy && n === 1 ? 30_000 : 6_000);
    if (busy && n === 1) await until(async () => (await one.read()).status === "working", 60_000, "the lead at work on the first");
  }
  await writeFile(hold, "");
  await one.heard(10);
  await writeFile(awake, "");
  await until(async () => (await one.read()).status === "completed", 60_000, "no turn under way");
  await until(async () => {
    if (one.clock.timer) one.clock.to(new Date(one.clock.timer.at).toISOString());
    return (await one.firings()).every((firing) => firing.status !== "due");
  }, 60_000, "all told");
  const [, ...turns] = await one.messages(2);
  assert.ok(busy ? turns.length === 2 : turns.length <= 3, `${turns.length} turns`);
  for (const run of ended) assert.equal(turns.filter((words) => words.includes(`Run ${run} ended: completed.`)).length, 1, "told once");
});

test("a run that asks its person is told as asking, never with its question", { timeout: 180_000 }, async (t) => {
  const one = await leading(t);
  const asker = await one.worker([["ask_person", { question: "Which colour, the secret one?" }]]);
  await one.heard(1);
  await one.settle();
  const [, told] = await one.messages(2);
  assert.ok(told.includes(`Run ${asker} asks a question.`), told);
  assert.ok(!told.includes("colour"), told);
});

test("a run that sleeps on a wake of its own has not ended, until that wake is taken from it", { timeout: 180_000 }, async (t) => {
  const one = await leading(t);
  const sleeper = await one.worker([["wake", { action: "set", reason: "Look again.", in_s: 3600 }]]);
  await one.done(sleeper);
  const gone = await one.worker();
  await one.done(gone);
  await one.heard(1);
  await looked.atRunChanges(one.held());
  assert.equal((await one.firings()).length, 1, "the sleeper's end is not told");
  await one.settle();
  const [, told] = await one.messages(2);
  assert.ok(told.includes(`Run ${gone} ended`) && !told.includes(sleeper), told);
  assert.equal((await one.api("POST", `/runs/${sleeper}/cancel`)).status, 202);
  await one.heard(2);
  await one.settle();
  const [, , last] = await one.messages(3);
  assert.ok(last.includes(`Run ${sleeper} ended: completed.`), last);
});

test("which waits of a worker wake its lead: its question and a turn that broke off, never what its person alone can settle", () => {
  const wakes = [["question"], ["stopped"]], silent = [["approval"], ["budget"], ["browser"], ["computer"], ["model_key_spent"], ["stopped", "usage_limit"], [""], ["a kind of a later version"]];
  for (const [kind, reason] of wakes) assert.equal(wakesLead(kind, reason), true, kind);
  for (const [kind, reason] of silent) assert.equal(wakesLead(kind, reason), false, `${kind} ${reason ?? ""}`);
  assert.equal(runNewsLine("r", "failed", undefined, true), "Run r ended: failed, at its spend cap.");
  assert.equal(workerWaitsLine("mend 1", "budget"), "mend 1 waits for its person: its spend cap is reached.");
  assert.equal(workerWaitsLine("mend 1"), "mend 1 waits for its person.");
  for (const kind of ["approval", "budget", "browser", "computer", "question", "model_key_spent", "model_login"]) assert.match(workerWaitsLine("w", kind), /^w waits for its person: [a-z ]+\.$/, kind);
  assert.equal(waitOverLine(workerWaitsLine("a waits for its person 2", "budget")), "a waits for its person 2 no longer waits for its person.");
  assert.ok(isWaitsLine(workerWaitsLine("w")) && !isWaitsLine(runNewsLine("r", "input_required", "question")) && !isWaitsLine(runNewsLine("r", "completed")));
});

test("the news of a lead's wakes as fields: one for each firing, in order, or none when a firing of an earlier version is among them", () => {
  const [capped, asks, gone] = [{ run_id: "r", ended: "failed", capped: true }, { run_id: "s", waits: "question" }, { team: "not_started" }];
  assert.deepEqual(newsOf([capped, gone, asks, gone].map(newsAttrs)), [capped, gone, asks, gone], "two starts refused are two");
  // A firing written before they were kept holds its line alone.
  for (const earlier of [null, undefined, {}, { closed: "true" }]) assert.equal(newsOf([newsAttrs(capped), earlier]), undefined);
  assert.equal(newsOf([]), undefined);
});

test("a lead's news as fields says what its text says: each worker that waits for its person as it stands now, one that was heard and waits no more left out", () => {
  const ended = { run_id: "r", ended: "completed" }, asks = { run_id: "s", waits: "question" }, broke = { run_id: "t", waits: "stopped" };
  const heard = [ended, workerWaitsNews("a", "budget"), asks, broke].map(newsAttrs);
  assert.deepEqual(newsAsTold(heard, [{ run: "b", kind: "approval" }, { run: "c" }]), [ended, asks, broke, { run_id: "b", waits: "approval" }, { run_id: "c", waits: "person" }]);
  assert.deepEqual(newsAsTold(heard, []), [ended, asks, broke]);
  assert.deepEqual(newsAsTold(heard), newsOf(heard), "as it was heard");
  assert.equal(newsAsTold([...heard, {}], [{ run: "b", kind: "approval" }]), undefined, "a list that is there names every line");
});

test("the last open worker at its spend cap wakes its lead once, by its name and why; after a raise its end does", { timeout: 240_000 }, async (t) => {
  // The lead has no cap: the priced model would pause it too.
  const one = await leading(t, { faux: FAUX_PRICED, leadCap: 0, cap: 0.05 });
  const capped = await one.worker();
  await follow(one.api, capped, ["input_required"], { deadlineMs: 60_000 });
  await one.heard(1);
  await one.settle();
  const [, told] = await one.messages(2);
  assert.ok(told.includes("agent-2 waits for its person: its spend cap is reached.") && !told.includes(SECRET), told);
  assert.ok((await one.triggers()).every((row) => row.enabled), "its wake stands");
  await one.restart();
  await looked.atRunChanges(one.held());
  assert.equal((await one.firings()).length, 1, "not told again after a restart");
  assert.equal((await one.api("POST", `/runs/${capped}/cancel`)).status, 202);
  await one.heard(2);
  await one.settle();
  const [, , last] = await one.messages(3);
  assert.ok(last.includes(`Run ${capped} ended: `) && !last.includes("waits for its person"), last);
});

const asking = { settings: { wake: { permission: "ask" } } };
/** Until run `run` waits for an approval that is not `not`: its id. */
const pendingOf = (one, run, not) => until(async () => { const { pending: card } = await one.read(run); return card?.kind === "approval" && card.id !== not ? card.id : undefined; }, 60_000, "an approval");
const allow = async (one, run, id) => assert.equal((await one.owner("POST", `/runs/${run}/approvals/${encodeURIComponent(id)}`, { decision: "allow" })).status, 204);
const list = ["wake", { action: "list" }];
const letGo = (row) => row.state === "parked" || (row.state === "running" && row.runner === null);
const over = (row) => isFinalRunState(row.state);
/** Until the store holds run `run` as `is` says, and the server has handled that change. */
const handled = async (one, run, is) => {
  await until(async () => is(await one.store().runs.get(run)), 60_000, `the run change of ${run}`);
  await looked.atRunChanges(one.held());
};

test("a worker's wait takes no turn of the lead while another is at work; the news of that one names it, and each later wait is told once", { timeout: 300_000 }, async (t) => {
  const one = await leading(t, asking);
  const gate = join(await scratch(t), "go");
  const busy = await one.worker([], { tools: ["ask_person"], hold: gate });
  const asks = await one.worker([list, list], { tools: ["wake"] });
  const first = await pendingOf(one, asks);
  await handled(one, asks, letGo);
  assert.deepEqual(await one.firings(), [], "nobody is woken while one works");
  await writeFile(gate, "");
  await one.done(busy);
  await one.heard(2);
  await one.settle();
  const [, told] = await one.messages(2);
  assert.ok(told.includes(`Run ${busy} ended: completed.`) && told.split("agent-3 waits for its person: a tool call waits for approval.").length === 2, told);
  await one.restart();
  await looked.atRunChanges(one.held());
  assert.equal((await one.firings()).length, 2, "what was told beside other news is not told again");
  await allow(one, asks, first);
  await allow(one, asks, await pendingOf(one, asks, first).then(async (second) => {
    await one.heard(3);
    await one.settle();
    const [, , again] = await one.messages(3);
    assert.ok(again.includes("agent-3 waits for its person: a tool call waits for approval.") && !again.includes(busy), again);
    return second;
  }));
  await one.done(asks);
  await one.heard(4);
  await one.settle();
  const [, , , last] = await one.messages(4);
  assert.ok(last.includes(`Run ${asks} ended: completed.`) && !last.includes("waits for its person"), last);
  assert.equal((await one.firings()).length, 4);
});

test("a worker its host paused at its question keeps no other worker's wait from the lead, and is told as asking once", { timeout: 300_000 }, async (t) => {
  const one = await leading(t, asking);
  const asks = await one.worker([["ask_person", { question: "Which colour?" }]], { tools: ["ask_person"] });
  await follow(one.api, asks, ["input_required"], { deadlineMs: 60_000 });
  await one.heard(1);
  await one.settle();
  assert.ok((await one.messages(2))[1].includes(`Run ${asks} asks a question.`));
  const paused = await one.api("POST", `/runs/${asks}/stop?pause=question`);
  assert.deepEqual([paused.status, paused.body.stopped], [200, true], JSON.stringify(paused.body));
  await until(async () => (await one.store().runs.get(asks)).state === "stopped", 60_000, "its turn is over");
  const waits = await one.worker([list], { tools: ["wake"] });
  await pendingOf(one, waits);
  await one.heard(2);
  await one.settle();
  const [, , told] = await one.messages(3);
  assert.ok(told.includes("agent-3 waits for its person: a tool call waits for approval.") && !told.includes(`Run ${asks} `) && !told.includes("stopped"), told);
  assert.equal((await one.firings()).length, 2, "the pause itself is no news");
});

test("two workers that wait one after the other are one turn of the lead and two lines; one that goes on and ends is told beside the other", { timeout: 300_000 }, async (t) => {
  const one = await leading(t, asking);
  const gate = join(await scratch(t), "go");
  const a = await one.worker([list], { tools: ["wake"] });
  const first = await pendingOf(one, a);
  // The second comes to its wait inside the same gathering.
  const b = await one.worker([list], { tools: ["wake"] });
  await pendingOf(one, b);
  await one.heard(2);
  await one.settle();
  const [, told, ...more] = await one.messages(2);
  assert.equal(more.length, 0);
  for (const name of ["agent-2", "agent-3"]) assert.equal(told.split(`${name} waits for its person: a tool call waits for approval.`).length, 2, told);
  assert.ok(!told.includes(gate));
  await allow(one, a, first);
  await one.done(a);
  await one.heard(3);
  await one.settle();
  const [, , last] = await one.messages(3);
  assert.ok(last.includes(`Run ${a} ended: completed.`) && last.includes("agent-3 waits for its person"), last);
  assert.equal((await one.firings()).length, 3, "the other's wait was told");
});

test("a worker that ends and the last other one, come to its wait within the same seconds, are one turn of the lead", { timeout: 240_000 }, async (t) => {
  const one = await leading(t, asking);
  const dir = await scratch(t);
  const [end, wait] = [join(dir, "end"), join(dir, "wait")];
  const ends = await one.worker([], { tools: ["ask_person"], hold: end });
  const asks = await one.worker([list], { tools: ["wake"], hold: wait });
  await writeFile(end, "");
  await one.done(ends);
  await one.heard(1);
  // Its end is gathered still, as the other one was at work.
  await writeFile(wait, "");
  await pendingOf(one, asks);
  await one.heard(2);
  await one.settle();
  const [, told, ...more] = await one.messages(2);
  assert.equal(more.length, 0);
  assert.ok(told.includes(`Run ${ends} ended: completed.`) && told.split("agent-3 waits for its person: a tool call waits for approval.").length === 2, told);
  await one.restart();
  await looked.atRunChanges(one.held());
  assert.ok((await one.firings()).every((firing) => firing.status !== "due"), "nothing is left to tell");
  assert.equal((await one.messages(2)).length, 2, "no second turn");
});

test("a lead that stops its last worker at work reads in the answer which others wait, and one that was stopped itself is not woken by a wait", { timeout: 300_000 }, async (t) => {
  const one = await leading(t, asking);
  const gate = join(await scratch(t), "go");
  await one.worker([], { tools: ["ask_person"], hold: gate });
  const asks = await one.worker([list, list], { tools: ["wake"] });
  const first = await pendingOf(one, asks);
  assert.deepEqual(await one.tool({ action: "stop", name: "agent-2" }), { stopped: "agent-2", waiting: ["agent-3 waits for its person: a tool call waits for approval."] });
  await writeFile(gate, "");
  const wake = (await one.triggers()).find((row) => row.source.kind === "run");
  assert.equal((await one.api("PATCH", `/triggers/${wake.id}`, { enabled: false })).status, 200);
  const before = (await one.firings()).length;
  await allow(one, asks, first);
  await pendingOf(one, asks, first);
  await handled(one, asks, letGo);
  assert.equal((await one.firings()).length, before);
});

test("two workers at their spend caps one after the other wake their lead once, over a restart before it was told; a raise is no news, that worker's end is", { timeout: 300_000 }, async (t) => {
  const one = await leading(t, { faux: FAUX_PRICED, leadCap: 0, cap: 0.05 });
  const gate = join(await scratch(t), "go");
  const works = await one.worker([], { hold: gate, cap: 5 });
  const capped = await one.worker();
  await follow(one.api, capped, ["input_required"], { deadlineMs: 60_000 });
  const second = await one.worker();
  await follow(one.api, second, ["input_required"], { deadlineMs: 60_000 });
  await handled(one, capped, letGo);
  await handled(one, second, letGo);
  assert.deepEqual(await one.firings(), [], "one still works");
  await writeFile(gate, "");
  await one.done(works);
  // The server goes at once: whether it had told the end and the waits or not, each is told once.
  await one.restart();
  await one.heard(3);
  await one.settle();
  const [, told, ...more] = await one.messages(2);
  assert.equal(more.length, 0);
  assert.ok(told.includes(`Run ${works} ended: completed.`), told);
  for (const name of ["agent-3", "agent-4"]) assert.equal(told.split(`${name} waits for its person: its spend cap is reached.`).length, 2, told);
  assert.equal((await one.api("PATCH", `/runs/${capped}`, { max_cost_usd: 5 })).status, 200);
  await one.done(capped);
  await one.heard(4);
  await one.settle();
  const [, , last] = await one.messages(3);
  assert.ok(last.includes(`Run ${capped} ended: completed.`) && last.includes("agent-4 waits for its person"), last);
  await looked.atRunChanges(one.held());
  assert.equal((await one.firings()).length, 4, "the raise told nothing, and each wait and the end were told once");
});

test("a worker that goes on and waits again is told each time, never twice without its person's act, and not once its lead is stopped", { timeout: 300_000 }, async (t) => {
  const one = await leading(t, asking);
  const asks = await one.worker([list, list, list, list], { tools: ["wake"] });
  let card;
  for (let n = 1; n <= 3; n++) {
    card = await pendingOf(one, asks, card);
    await one.heard(n);
    await one.settle();
    const words = await one.messages(n + 1);
    assert.equal(words.length, n + 1);
    assert.ok(words[n].includes("agent-2 waits for its person: a tool call waits for approval."), words[n]);
    if (n === 2) await one.restart();
    await handled(one, asks, letGo);
    assert.equal((await one.firings()).length, n, "one turn for one wait");
    if (n < 3) await allow(one, asks, card);
  }
  assert.ok((await one.api("POST", `/runs/${one.lead}/cancel`)).status < 300);
  await handled(one, asks, over);
  assert.equal((await one.firings()).length, 3, "no news after the person's stop");
  assert.ok((await one.triggers()).every((row) => !row.enabled), "its wake is at rest");
});

test("a wait that is over before the lead is woken takes no turn of it, though another worker waits still: the lead heard of that one", { timeout: 300_000 }, async (t) => {
  const one = await leading(t, asking);
  const gate = join(await scratch(t), "go");
  const asks = await one.worker([list, list], { tools: ["wake"], hold: gate });
  const first = await pendingOf(one, asks);
  const other = await one.worker([list], { tools: ["wake"] });
  await pendingOf(one, other);
  await one.heard(2);
  await one.settle();
  assert.equal((await one.messages(2)).length, 2, "both waits are one turn");
  await allow(one, asks, first);
  await allow(one, asks, await pendingOf(one, asks, first).then(async (second) => (await one.heard(3), second)));
  await until(async () => !(await one.read(asks)).pending, 60_000, "it goes on");
  await one.settle();
  const settled = await until(async () => { const all = await one.firings(); return all.some(({ status }) => status === "due") ? undefined : all; }, 60_000, "the wake is settled");
  assert.deepEqual(settled.filter(({ reason }) => reason === WAKE_WAITS_OVER).map(({ status }) => status), ["skipped"]);
  assert.equal((await one.messages(2)).length, 2, "no turn");
  await writeFile(gate, "");
  await one.done(asks);
  await one.heard(4);
  await one.settle();
  const [, , last, ...more] = await one.messages(3);
  assert.ok(more.length === 0 && last.includes(`Run ${asks} ended: completed.`) && last.includes("agent-3 waits for its person"), last);
});

test("a lead woken by a wait alone is told what the one read that found it says: a wait settled a moment later changes no word of it", { timeout: 240_000 }, async (t) => {
  const one = await leading(t, asking);
  const asks = await one.worker([list], { tools: ["wake"] });
  await pendingOf(one, asks);
  await one.heard(1);
  const { runs } = one.held();
  const { list: read } = runs;
  t.after(() => (runs.list = read));
  let looked = 0;
  // Every look at the lead's waiting workers after the one that finds this one finds none.
  runs.list = function (...query) {
    return new Error().stack.includes("waitingWorkers") && looked++ > 0 ? Promise.resolve([]) : read.apply(this, query);
  };
  await one.settle();
  const [, told, ...more] = await one.messages(2);
  assert.ok(more.length === 0 && told.split("agent-2 waits for its person: a tool call waits for approval.").length === 2, told);
  assert.equal(looked, 1, "looked at once");
});

test("a worker's end told in one message with a wait of it that is over: the lead's turn opens, and tells the end alone", { timeout: 240_000 }, async (t) => {
  const one = await leading(t, asking);
  const asks = await one.worker([list], { tools: ["wake"] });
  const card = await pendingOf(one, asks);
  await one.heard(1);
  await allow(one, asks, card);
  await one.done(asks);
  await one.heard(2);
  await one.settle();
  const [, told, ...more] = await one.messages(2);
  assert.ok(more.length === 0 && told.includes(`Run ${asks} ended: completed.`) && !told.includes("for its person"), told);
  assert.ok((await one.firings()).every(({ status }) => status !== "due"), "the wait went with it");
});

test("every wait of a run for its person has a mark of its own, one whose card can't be read too", () => {
  const run = { budget: undefined, browserAsk: undefined, computerAsk: undefined, keySpent: undefined, afterMessageId: "msg_1", runRow: { endedAt: 5 } };
  const waits = { awaitingAnswer: true, waitsOnPerson: true, working: false };
  const of = (more, moment = {}, login = false) => waitsForOf({ ...run, ...more }, { ...waits, ...moment }, login);
  assert.deepEqual([
    of({}, { waitingApprovalId: "tool_1" }), of({ budget: { kind: "budget", cap_usd: 2 } }), of({ browserAsk: { id: "ask_1" } }), of({ computerAsk: { asked_at: "t" } }), of({}, { asksSince: "q" }),
    of({ keySpent: { at: "k" } }, { awaitingAnswer: false, waitsOnPerson: false }), of({}, { awaitingAnswer: false, waitsOnPerson: false }, true),
  ].map(({ kind, mark }) => [kind, mark]), [["approval", "tool_1"], ["budget", "2"], ["browser", "ask_1"], ["computer", "t"], ["question", "q"], ["model_key_spent", "k"], ["model_login", "5"]]);
  assert.deepEqual(of({ stoppedAtCap: { cap_usd: 2 } }, { awaitingAnswer: false, waitsOnPerson: false }), of({ budget: { kind: "budget", cap_usd: 2 } }), "stopped at its cap, it is the same wait");
  assert.deepEqual([of({}), of({}, { awaitingAnswer: false })], [{ mark: "5 msg_1" }, { mark: "5 msg_1" }], "a pause whose row was lost");
  assert.notEqual(of({ afterMessageId: "msg_2" }).mark, of({}).mark, "another message, another wait");
  assert.equal(of({}, { awaitingAnswer: false, waitsOnPerson: false }), undefined, "it waits for nobody");
  assert.equal(of({}, { awaitingAnswer: false, working: true, waitingApprovalId: "tool_1" }), undefined, "its approval is answered: it works");
  assert.equal(workerWaitsLine("w"), "w waits for its person.");
});

test("a worker its person stopped is told as that, once; the wait of the last one at work then wakes the lead", { timeout: 300_000 }, async (t) => {
  const one = await leading(t, asking);
  const never = join(await scratch(t), "never");
  const stopped = await one.worker([], { tools: ["ask_person"], hold: never });
  await until(async () => (await one.read(stopped)).status === "working", 60_000, "it works");
  assert.ok((await one.owner("POST", `/runs/${stopped}/stop`)).status < 300);
  await until(async () => (await one.read(stopped)).pending?.kind === "stopped", 60_000, "it waits, stopped");
  await one.heard(1);
  await one.settle();
  const [, first] = await one.messages(2);
  assert.ok(first.includes(`Run ${stopped} waits: stopped.`) && !first.includes("for its person"), first);
  await pendingOf(one, await one.worker([list], { tools: ["wake"] }));
  await one.heard(2);
  await one.settle();
  const [, , second, ...more] = await one.messages(3);
  assert.ok(more.length === 0 && second.includes("agent-3 waits for its person: a tool call waits for approval.") && !second.includes("agent-2"), second);
  assert.equal((await one.firings()).length, 2, "each once");
});

test("a lead at rest says how many workers wait for their person, once none is at work, on its own read and in the lists alike", { timeout: 200_000 }, async (t) => {
  const one = await leading(t, asking);
  const gate = join(await scratch(t), "go");
  await one.worker([], { tools: ["ask_person"], hold: gate });
  const asks = await one.worker([list], { tools: ["wake"] });
  const card = await pendingOf(one, asks);
  /** `team` of a run, the same on its own read and in both lists. */
  const shown = async (run = one.lead) => {
    const { team, agent_id } = await one.read(run);
    for (const path of ["/runs", `/agents/${agent_id}/runs`]) assert.deepEqual((await one.api("GET", path)).body.runs.find((row) => row.run_id === run).team, team, path);
    return team;
  };
  assert.deepEqual(await shown(), { workers: 2 }, "one is at work: the team goes on by itself");
  await writeFile(gate, "");
  await until(async () => (await one.read()).team.waiting !== undefined, 60_000, "the other's end leaves one that waits");
  assert.deepEqual(await shown(), { workers: 2, waiting: 1 });
  assert.deepEqual(await shown(asks), { lead: one.lead, name: "agent-3" }, "a worker says whose it is, no more");
  await allow(one, asks, card);
  await until(async () => (await one.read()).team.waiting === undefined, 60_000, "its person settled it");
  await until(async () => (await one.read(asks)).status === "completed", 60_000, "it ended");
  assert.deepEqual(await shown(), { workers: 2 });
});

test("a worker stopped as it stands at its spend cap is told as that wait, once, and its list says it waits", { timeout: 300_000 }, async (t) => {
  const one = await leading(t, { faux: FAUX_PRICED, leadCap: 0, cap: 0.05 });
  const gate = join(await scratch(t), "go");
  const works = await one.worker([], { hold: gate, cap: 5 });
  const capped = await one.worker();
  await follow(one.api, capped, ["input_required"], { deadlineMs: 60_000 });
  assert.ok((await one.owner("POST", `/runs/${capped}/stop`)).status < 300);
  await until(async () => (await one.store().runs.get(capped))?.state === "stopped", 60_000, "its paused turn is over");
  await handled(one, capped, over);
  assert.deepEqual(await one.firings(), [], "one still works");
  assert.equal((await one.tool({ action: "list" })).workers.find((worker) => worker.run_id === capped).state, "waits");
  await writeFile(gate, "");
  await one.done(works);
  await one.heard(2);
  await one.settle();
  const [, told, ...more] = await one.messages(2);
  assert.ok(more.length === 0 && told.includes(`Run ${works} ended: completed.`) && !told.includes("stopped"), told);
  assert.equal(told.split("agent-3 waits for its person: its spend cap is reached.").length, 2, told);
  await one.restart();
  await looked.atRunChanges(one.held());
  assert.equal((await one.firings()).length, 2, "each once, over a restart too");
});

test("while one worker can't be read, another's wait is not told; once it can, it is told, once", { timeout: 300_000 }, async (t) => {
  const one = await leading(t, asking);
  const unread = await one.worker([list], { tools: ["wake"] });
  await pendingOf(one, unread);
  const asks = await one.worker([list, list], { tools: ["wake"] });
  const card = await pendingOf(one, asks);
  await one.heard(2);
  await one.settle();
  await one.messages(2);
  const { runs } = one.held();
  const read = runs.get;
  let failed = 0;
  t.after(() => (runs.get = read));
  runs.get = function (id, ...rest) { return id === unread ? (failed++, Promise.reject(new Error("the store is slow"))) : read.call(this, id, ...rest); };
  await allow(one, asks, card);
  await pendingOf(one, asks, card);
  await until(async () => failed > 0, 60_000, "its wait is looked at");
  await handled(one, asks, letGo);
  assert.equal((await one.firings()).length, 2, "the unread one may be at work");
  runs.get = read;
  await one.heard(3);
  await one.settle();
  const [, , told, ...more] = await one.messages(3);
  assert.equal(more.length, 0);
  for (const name of ["agent-2", "agent-3"]) assert.equal(told.split(`${name} waits for its person: a tool call waits for approval.`).length, 2, told);
  await looked.atRunChanges(one.held());
  assert.equal((await one.firings()).length, 3, "once");
});

test("a wait its person settles before the lead is woken takes no turn of the lead; that worker's end does", { timeout: 240_000 }, async (t) => {
  const one = await leading(t, asking);
  const gate = join(await scratch(t), "go");
  const asks = await one.worker([list], { tools: ["wake"], hold: gate });
  const card = await pendingOf(one, asks);
  await one.heard(1);
  await allow(one, asks, card);
  await until(async () => !(await one.read(asks)).pending, 60_000, "it goes on");
  await one.settle();
  const [over] = await until(async () => { const all = await one.firings(); return all[0].status === "due" ? undefined : all; }, 60_000, "the wake is settled");
  assert.deepEqual([over.status, over.reason], ["skipped", WAKE_WAITS_OVER]);
  assert.equal((await one.messages(1)).length, 1, "no turn");
  assert.ok((await one.triggers()).every((row) => row.enabled), "its wake stands");
  assert.equal((await one.read()).wake_missed, undefined, "nothing was missed");
  await writeFile(gate, "");
  await one.done(asks);
  await one.heard(2);
  await one.settle();
  const [, told, ...more] = await one.messages(2);
  assert.ok(more.length === 0 && told.includes(`Run ${asks} ended: completed.`) && !told.includes("for its person"), told);
});

const LISTS = ["team", { action: "list" }];
/** The `read` of the first worker a test starts. */
const READS = ["team", { action: "read", name: "agent-2" }];
/** A lead whose later turns make the calls its person asks for (fauxLater), with what those tests wait for. */
async function reading(t, more = {}) {
  const one = await leading(t, { faux: more.faux ?? await fauxLater(t), ...more });
  const row = () => one.store().runs.get(one.lead);
  /** The person writes to the lead, which makes `calls` in that turn. `over`: until that turn is over. */
  const say = async (calls, { hold, fail } = {}) => {
    const before = (await row()).endedAt;
    const content = [`Then calls ${JSON.stringify(calls)}`, ...(hold ? [`Then hold until ${hold}.`] : []), ...(fail ? ["Then fail."] : [])].join("\n");
    const sent = await one.api("POST", `/runs/${one.lead}/messages`, { content });
    assert.ok(sent.status < 300, JSON.stringify(sent.body));
    return { over: (state = "ended") => until(async () => { const run = await row(); return run.state === state && run.endedAt > before; }, 60_000, "the lead's turn is over") };
  };
  const reads = (hold) => until(async () => existsSync(`${hold}.held`), 60_000, "the lead has read and holds its turn");
  /** Until the clock has brought or dropped every firing: the lead's messages then. */
  const brought = async (n) => {
    await one.settle();
    await until(async () => (await one.firings()).every((firing) => firing.status !== "due"), 60_000, "every firing is settled");
    return one.messages(n);
  };
  const left = async () => (await one.firings()).filter(({ reason }) => reason === WAKE_WAITS_OVER).length;
  return { ...one, say, reads, brought, left };
}
const endOf = (run) => `Run ${run} ended: completed.`;

test("a lead that read its worker's end is not woken for it, and hears its next news once without it", { timeout: 240_000 }, async (t) => {
  const one = await reading(t);
  const read = await one.worker();
  await one.heard(1);
  await (await one.say([READS])).over();
  assert.equal((await one.brought(2)).length, 2, "no second turn");
  assert.equal(await one.left(), 1);
  assert.equal((await one.read()).wake_missed, undefined);
  assert.deepEqual((await one.call({ action: "list" })).wakes, [], "no worker is open: no wake stands");
  const next = await one.worker();
  await one.heard(2);
  const [, , told, ...more] = await one.brought(3);
  assert.ok(more.length === 0 && told.includes(endOf(next)) && !told.includes(read), told);
});

test("the only worker's end, which a list alone showed the lead, wakes it once and is told", { timeout: 240_000 }, async (t) => {
  const one = await reading(t);
  const worker = await one.worker();
  await one.heard(1);
  await (await one.say([LISTS])).over();
  const [, , told, ...more] = await one.brought(3);
  assert.ok(more.length === 0 && told.includes(endOf(worker)), told);
  await sleep(1_500);
  assert.deepEqual([(await one.messages(3)).length, (await one.firings()).length, await one.left()], [3, 1, 0], "once");
});

test("the only worker's wait is over and its end was shown by a list alone, neither told yet: the lead is woken once, with the end", { timeout: 240_000 }, async (t) => {
  const one = await reading(t, asking);
  const worker = await one.worker([list], { tools: ["wake"] });
  const card = await pendingOf(one, worker);
  await one.heard(1);
  await allow(one, worker, card);
  await one.done(worker);
  await one.heard(2);
  await (await one.say([LISTS])).over();
  const [, , told, ...more] = await one.brought(3);
  assert.ok(more.length === 0 && told.includes(endOf(worker)) && !told.includes("for its person"), told);
  await sleep(1_500);
  assert.equal((await one.messages(3)).length, 3, "once");
});

for (const action of ["list", "read"]) test(`of two workers, one read as ended by ${action}: one turn of the lead, which names only the one that ends later`, { timeout: 240_000 }, async (t) => {
  const one = await reading(t);
  const hold = join(await scratch(t), "go");
  t.after(() => writeFile(hold, ""));
  const later = await one.worker([], { hold });
  const read = await one.worker();
  await one.heard(1);
  await (await one.say([action === "list" ? LISTS : ["team", { action: "read", name: "agent-3" }]])).over();
  await writeFile(hold, "");
  await one.heard(2);
  const [, , told, ...more] = await one.brought(3);
  assert.ok(more.length === 0 && told.includes(endOf(later)) && !told.includes(read), told);
});

// Every harness but pi has its record written by the server: one of them stands for all.
test("a lead on a harness with the server's record is not woken for an end it read", { timeout: 240_000 }, async (t) => {
  const file = join(await scratch(t), "faux-reads.mjs");
  await writeFile(file, `export { default } from ${JSON.stringify(pathToFileURL(FAUX_WAKE).href)};
// Its steps run on from turn to turn: the first turn answers, the second reads.
export const script = () => [{ say: "Asleep." }, { end: true }, { call: "team", args: { action: "read", name: "agent-2" } }, { say: "Read." }];
`);
  const one = await reading(t, { faux: file, harness: "claude-agent" });
  const worker = await one.worker();
  await one.heard(1);
  await (await one.say([])).over();
  assert.equal((await one.brought(2)).length, 2, "no second turn");
  assert.equal(await one.left(), 1);
  const { endedAt } = await one.store().runs.get(worker);
  assert.deepEqual([...(await endsShown(one.store(), one.lead, new Map([[worker, endedAt]])))], [worker]);
});

test("an end read by a lead whose journal can't be read at the time of telling is told", { timeout: 240_000 }, async (t) => {
  const one = await reading(t);
  const worker = await one.worker();
  await one.heard(1);
  await (await one.say([READS])).over();
  const held = one.held();
  const read = held.readJournal;
  let failed = 0;
  t.after(() => (held.readJournal = read));
  held.readJournal = function (...query) {
    if (!new Error().stack.includes("endsShown")) return read.apply(this, query);
    failed++;
    throw new Error("the store is slow");
  };
  const [, , told] = await one.brought(3);
  assert.ok(failed > 0 && told.includes(endOf(worker)), told);
});

test("a read of a worker before it ended leaves its end to be told", { timeout: 240_000 }, async (t) => {
  const one = await reading(t);
  const dir = await scratch(t);
  const [end, turn] = [join(dir, "end"), join(dir, "turn")];
  t.after(() => Promise.all([end, turn].map((file) => writeFile(file, ""))));
  const worker = await one.worker([], { hold: end });
  const said = await one.say([READS], { hold: turn });
  await one.reads(turn);
  await writeFile(end, "");
  await one.heard(1);
  await writeFile(turn, "");
  await said.over();
  const [, , told] = await one.brought(3);
  assert.ok(told.includes(endOf(worker)), told);
});

for (const how of ["is whole", "fails", "is stopped"]) test(`an end read in a turn that ${how} after the read counts as ${how === "is whole" ? "shown" : "not shown"}`, { timeout: 240_000 }, async (t) => {
  const one = await reading(t);
  const turn = join(await scratch(t), "turn");
  t.after(() => writeFile(turn, ""));
  const worker = await one.worker();
  await one.heard(1);
  const said = await one.say([LISTS], how === "is stopped" ? { hold: turn } : { fail: how === "fails" });
  if (how === "is stopped") {
    await one.reads(turn);
    assert.ok((await one.owner("POST", `/runs/${one.lead}/stop`)).status < 300);
  }
  await said.over({ "is whole": "ended", fails: "failed", "is stopped": "stopped" }[how]);
  const { endedAt } = await one.store().runs.get(worker);
  assert.deepEqual([...(await endsShown(one.store(), one.lead, new Map([[worker, endedAt]])))], how === "is whole" ? [worker] : []);
  // The same end a moment later than the read was asked is another one.
  assert.deepEqual([...(await endsShown(one.store(), one.lead, new Map([[worker, Date.now()]])))], []);
});

test("a worker written to after the lead read its end ends again, and that end is told", { timeout: 240_000 }, async (t) => {
  const one = await reading(t);
  const worker = await one.worker();
  await one.heard(1);
  await (await one.say([READS])).over();
  const turns = (await one.brought(2)).length;
  const before = (await one.store().runs.get(worker)).endedAt;
  assert.ok((await one.api("POST", `/runs/${worker}/messages`, { content: "Once more." })).status < 300);
  await until(async () => { const run = await one.store().runs.get(worker); return run.state === "ended" && run.endedAt > before; }, 60_000, "it ended again");
  await one.heard(2);
  const told = (await one.brought(turns + 1)).at(-1);
  assert.ok(told.includes(endOf(worker)), told);
});

test("an end read in a turn the server started anew in is told", { timeout: 240_000 }, async (t) => {
  const one = await reading(t);
  const turn = join(await scratch(t), "turn");
  t.after(() => writeFile(turn, ""));
  const worker = await one.worker();
  await one.heard(1);
  const said = await one.say([READS], { hold: turn });
  await one.reads(turn);
  await one.restart();
  await writeFile(turn, "");
  await said.over();
  const [, , told] = await one.brought(3);
  assert.ok(told.includes(endOf(worker)), told);
});

test("a question the lead read in its list is still told", { timeout: 240_000 }, async (t) => {
  const one = await reading(t);
  const asks = await one.worker([["ask_person", { question: "Which colour?" }]]);
  await one.heard(1);
  await (await one.say([LISTS])).over();
  const [, , told] = await one.brought(3);
  assert.ok(told.includes(`Run ${asks} asks a question.`), told);
});

test("a label a caller wrote wakes nobody, in this workspace and in another", { timeout: 180_000 }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "" });
  await serverStoreOnTarget();
  const hook = await hookServer(t);
  const token = "server-token-of-the-host-0123456789";
  let theirs;
  const server = await serve(t, { openStore: async (given) => (theirs = await openStore(given)), faux: FAUX_WAKE, childRuns: {}, apiOnly: true, launchHook: { url: hook.url, secret: mintSecret() }, tokens: [{ id: "host", token }], workspaceTokens: ["host"] });
  const as = (workspace) => ({ authorization: `Bearer ${token}`, "agentrun-workspace": workspace });
  const run = async (workspace, id, words, more = {}) => {
    assert.equal((await server.api("POST", "/agents", agent(id, { instructions: words, tools: ["wake"] }), as(workspace))).status, 201);
    const started = await server.api("POST", `/agents/${id}/runs`, { input: { content: words }, ...more }, as(workspace));
    assert.ok(started.status < 300, JSON.stringify(started.body));
    await until(async () => (await server.store.runs.get(started.body.run_id)).state === "ended", 60_000, "ended");
    return started.body.run_id;
  };
  const lead = await run("org:one", "asleep", "Calls []");
  await ensureTeamWake(server.store, { runId: lead, agentId: "asleep" });
  const wake = async () => (await server.store.triggers.all()).filter((row) => row.target.kind === "message_run" && row.target.run_id === lead);
  const [near, far] = [await run("org:one", "near", "Calls []", { labels: { started_by: lead, worker: "a" } }), await run("org:two", "far", "Calls []", { labels: { started_by: lead, worker: "b" } })];
  await looked.atRunChanges(theirs);
  const firings = await Promise.all((await wake()).map((row) => server.store.triggers.firings(row.id)));
  assert.deepEqual(firings.flat(), [], "nobody is woken");
});

test("the lead's wake comes with its first start, stands while a worker is open and is off with no reason after the last", { timeout: 240_000 }, async (t) => {
  const one = await leading(t);
  const own = async () => (await one.triggers()).map((row) => ({ enabled: row.enabled, disabled: row.disabled ?? null }));
  assert.deepEqual(await own(), []);
  assert.match(await one.call({ action: "set", reason: "x", run: "any" }), /"run" does not go with set|give exactly one/);
  const hold = join(await scratch(t), "go");
  const first = await one.worker([], { hold });
  assert.deepEqual((await one.call({ action: "list" })).wakes.map((wake) => wake.reason), ["Your workers' news."]);
  await writeFile(hold, "");
  await one.done(first);
  await one.heard(1);
  await one.settle();
  const [, told] = await one.messages(2);
  assert.ok(told.includes(`Run ${first} ended: completed.`), told);
  await until(async () => (await one.call({ action: "list" })).wakes.length === 0, 60_000, "no worker open");
  assert.deepEqual(await own(), [{ enabled: false, disabled: null }]);
  const next = join(await scratch(t), "go");
  await one.worker([], { hold: next });
  assert.deepEqual(await own(), [{ enabled: true, disabled: null }]);
  await writeFile(next, "");
});

test("a start no run came of is told in fixed words, the list says why, and a stopped lead hears nothing", { timeout: 240_000 }, async (t) => {
  const one = await leading(t);
  const hold = join(await scratch(t), "never");
  const silent = await one.worker([], { hold });
  const started = await one.tool({ action: "start", agent_id: "agent-19", name: "gone", content: "c", max_cost_usd: 1 });
  assert.equal(started.name, "gone", JSON.stringify(started));
  // Its start fails: the row names an agent that is not there.
  const row = await one.store().triggers.get(startRowId(one.lead, "gone"));
  await one.store().triggers.update(row.id, { target: { ...row.target, agent_id: "agent-none" } });
  await one.settle();
  await one.heard(1);
  await one.settle();
  const [, told] = await one.messages(2);
  assert.ok(told.includes(NOT_STARTED), told);
  assert.match((await one.tool({ action: "list" })).workers.find((worker) => worker.name === "gone").state, /^ended: did not start: ./);
  assert.equal((await one.api("POST", `/runs/${one.lead}/cancel`)).status, 202);
  await writeFile(hold, "");
  await handled(one, silent, over);
  await one.settle();
  assert.equal((await one.firings()).length, 1, "no news after the person's stop");
});

test("a second firing of a start row that skips, its worker open, is no start that failed", { timeout: 240_000 }, async (t) => {
  const one = await leading(t);
  const hold = join(await scratch(t), "go");
  const words = `Calls []\nHold until ${hold}.`;
  assert.equal((await one.api("PUT", "/agents/agent-19/definition", { definition: { ...agent("agent-19", { instructions: words, tools: [] }).definition, version: 2 } })).status, 200);
  const started = await one.tool({ action: "start", agent_id: "agent-19", name: "twice", content: words, max_cost_usd: 1 });
  assert.equal(started.name, "twice", JSON.stringify(started));
  const row = startRowId(one.lead, "twice");
  assert.ok((await one.api("POST", `/triggers/${row}/fire`, undefined, { "idempotency-key": "twice" })).status < 300);
  await until(async () => (await one.store().runs.list({ labels: { started_by: one.lead, worker: "twice" } }))[0]?.id, 60_000, "the run");
  await one.settle();
  await until(async () => (await one.store().triggers.firings(row)).some((firing) => firing.status === "skipped"), 60_000, "the row's own firing skips");
  await sleep(1_500);
  assert.deepEqual(await one.firings(), [], "nobody is told it did not start");
  await writeFile(hold, "");
});

test("a restart loses neither an end told and not yet brought, nor one no server has told", { timeout: 240_000 }, async (t) => {
  const one = await leading(t);
  const first = await one.worker();
  await one.heard(1);
  await one.restart();
  await one.settle();
  const [, told] = await one.messages(2);
  assert.ok(told.includes(`Run ${first} ended: completed.`), told);
  // A server that wakes no run tells no starter either: the end is written and passes, as one while no server was up.
  await one.restart({ AGENTRUN_RUN_WAKES: "" });
  const second = await one.worker();
  await one.done(second);
  await looked.atRunChanges(one.held());
  assert.equal((await one.firings()).length, 1);
  await one.restart({ AGENTRUN_RUN_WAKES: "1" });
  await one.heard(2);
  await one.settle();
  const messages = await one.messages(3);
  assert.equal(messages.length, 3, "the first end is not told again");
  assert.ok(messages[2].includes(`Run ${second} ended: completed.`) && !messages[2].includes(first), messages[2]);
});

test("the lines of a run's runs stand apart from those of its pull request", () => {
  const { content } = wakeInput([
    { id: "trg_a", source: "run", reason: "r", times: ["t"], news: ["Run x ended: completed."] },
    { id: "trg_b", source: "github", reason: "p", times: ["t"], news: ["A review: ada approved it: link"] },
  ]);
  assert.match(content, /<trigger-payload source="run" untrusted>\nRun x ended: completed\.\n<\/trigger-payload>/);
  assert.match(content, /<trigger-payload source="github" untrusted>\nA review: ada approved it: link\n<\/trigger-payload>/);
});
