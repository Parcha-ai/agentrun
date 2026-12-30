// A wake on a run the run started: what it is told and when, what it is never told, what the wake tool says at once,
// and that a server restart loses none of it.
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { wakeInput } from "../dist/run-wakes.js";
import { teamCall } from "../dist/runner/team-rows.js";
import { ensureTeamWake } from "../dist/team-workers.js";
import { wakeCall } from "../dist/runner/wake-rows.js";
import { startRowId } from "../dist/team.js";
import { newsAttrs, newsOf, NOT_STARTED, runNewsLine, wakesLead } from "../dist/wake-run.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, asOwner, follow, scratch, serve, withEnv } from "./support.mjs";
import { mintSecret } from "../dist/standard-webhooks.js";
import { armed, fakeClock, hookServer, onlyLooks, until } from "./trigger-support.mjs";

const FAUX_WAKE = new URL("./fixtures/faux-wake.mjs", import.meta.url).pathname;
const FAUX_PRICED = new URL("./fixtures/faux-wake-priced.mjs", import.meta.url).pathname;
const SECRET = "the worker's own words";

/** A server with wakes on, a lead asleep on `wake`, and `worker` to start a run it started. `settings`: the workers' tool
 *  settings, on a server with an owner who can answer an ask. */
async function leading(t, { wake = null, faux = FAUX_WAKE, cap = 1, leadCap = 1, settings, awake } = {}) {
  // The lead is the first agent made: the workers are started by its team tool's own call, as no caller may label them.
  const listed = Array.from({ length: 19 }, (_, n) => `agent-${n + 2}`);
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1" });
  await serverStoreOnTarget();
  const clock = fakeClock(new Date().toISOString());
  const options = { data: join(await scratch(t), "agents"), triggerClock: clock, faux, childRuns: {}, ...(settings ? { accounts: true, openSetup: true } : {}) };
  let server = await serve(t, options);
  const api = (...args) => server.api(...args);
  let made = 0;
  // The lead lists its workers at its save, so they stand before it; each is given its words as it is used.
  for (const id of listed) assert.equal((await api("POST", "/agents", agent(id, { tools: ["wake", "ask_person"] }))).status, 201);
  const agentOf = async (calls, { hold, awake, tools = ["wake", "ask_person"] } = {}) => {
    const id = `agent-${++made}`;
    const words = `Calls ${JSON.stringify(calls)}${hold ? `\nHold until ${hold}.` : ""}${awake ? `\nHold awake until ${awake}.` : ""}\n${SECRET}`;
    const lead = made === 1;
    const { definition } = agent(id, { instructions: words, tools: lead ? ["team", ...tools] : tools, ...(lead ? { tool_settings: { team: { agents: listed } } } : settings ? { tool_settings: settings } : {}) });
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
      const answer = await teamCall({ store: server.store, env: { ...process.env, AGENTRUN_RUN_WAKES: "1" }, data: options.data, sealKey: undefined }, { runId: lead, agentId: row.agentId, money: { rate: 1 } }, { action: "start", agent_id: id, name, content: words, max_cost_usd: cap }, undefined, Date.now());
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
  await sleep(1_500);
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
});

test("the news of a lead's wakes as fields: one for each firing, in order, or none when a firing of an earlier version is among them", () => {
  const [capped, asks, gone] = [{ run_id: "r", ended: "failed", capped: true }, { run_id: "s", waits: "question" }, { team: "not_started" }];
  assert.deepEqual(newsOf([capped, gone, asks, gone].map(newsAttrs)), [capped, gone, asks, gone], "two starts refused are two");
  // A firing written before they were kept holds its line alone.
  for (const earlier of [null, undefined, {}, { closed: "true" }]) assert.equal(newsOf([newsAttrs(capped), earlier]), undefined);
  assert.equal(newsOf([]), undefined);
});

test("a worker at its spend cap wakes nobody: the next news says that it waits, while it does", { timeout: 240_000 }, async (t) => {
  // The lead has no cap: the priced model would pause it too.
  const one = await leading(t, { faux: FAUX_PRICED, leadCap: 0, cap: 0.05 });
  const capped = await one.worker();
  await follow(one.api, capped, ["input_required"], { deadlineMs: 60_000 });
  await sleep(1_500);
  assert.deepEqual(await one.firings(), [], "no turn of the lead's");
  await one.restart();
  await sleep(1_500);
  assert.deepEqual(await one.firings(), [], "nor after a restart");
  assert.ok((await one.triggers()).every((row) => row.enabled), "its wake stands");
  assert.equal((await one.api("POST", `/runs/${capped}/cancel`)).status, 202);
  await one.heard(1);
  await one.settle();
  const [, told] = await one.messages(2);
  assert.ok(told.includes(`Run ${capped} ended: `) && !told.includes("waits for its person"), told);
});

test("a worker's three approvals in a row take no turn of the lead; the news of another names it while it waits, its own end does not", { timeout: 300_000 }, async (t) => {
  const one = await leading(t, { settings: { wake: { permission: "ask" } } });
  const asks = await one.worker(Array(3).fill(["wake", { action: "list" }]), { tools: ["wake"] });
  const pending = async (not) => until(async () => { const { pending: card } = await one.read(asks); return card?.kind === "approval" && card.id !== not ? card.id : undefined; }, 60_000, "an approval");
  let id = await pending();
  await sleep(1_500);
  assert.deepEqual(await one.firings(), [], "the first wakes nobody");
  // Another worker ends meanwhile.
  const other = await one.worker([], { tools: ["ask_person"] });
  await one.heard(1);
  await one.settle();
  const [, told] = await one.messages(2);
  assert.ok(told.includes(`Run ${other} ended: completed.`) && told.includes(`Run ${asks} waits for its person.`), told);
  for (let n = 0; n < 3; n++) {
    assert.equal((await one.owner("POST", `/runs/${asks}/approvals/${encodeURIComponent(id)}`, { decision: "allow" })).status, 204);
    if (n < 2) id = await pending(id);
  }
  await one.done(asks);
  await one.heard(2);
  await one.settle();
  const [, , last] = await one.messages(3);
  assert.ok(last.includes(`Run ${asks} ended: completed.`) && !last.includes("waits for its person"), last);
  assert.equal((await one.firings()).length, 2, "one for each end, none for an approval");
});

test("a label a caller wrote wakes nobody, in this workspace and in another", { timeout: 180_000 }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "" });
  await serverStoreOnTarget();
  const hook = await hookServer(t);
  const token = "server-token-of-the-host-0123456789";
  const server = await serve(t, { faux: FAUX_WAKE, childRuns: {}, apiOnly: true, launchHook: { url: hook.url, secret: mintSecret() }, tokens: [{ id: "host", token }], workspaceTokens: ["host"] });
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
  await sleep(1_500);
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
  await one.worker([], { hold });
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
  await sleep(2_000);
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
  await sleep(1_000);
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
