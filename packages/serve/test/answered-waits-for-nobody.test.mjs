// An answer a person has given is no wait any more, from the write of its command row: not once its runner has taken it.
// Each row holds the runner off the answer, and asks every door what it reads: a person's message, a trigger's and a team
// lead's, the run's status and the lead's list of its workers. A call still unanswered, an answer refused or written
// behind a stop, and a run a person stopped wait as before.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { stores } from "./runner-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, asOwner, follow, scratch, serve, withEnv } from "./support.mjs";
import { armed, fakeClock, until } from "./trigger-support.mjs";

const { sendCommand } = await import("../dist/runner/commands.js");
const { launchBody } = await import("../dist/run-launch.js");
const { teamCall } = await import("../dist/runner/team-rows.js");
const { wakeCall } = await import("../dist/runner/wake-rows.js");
const { standing, waitingWorkers } = await import("../dist/team-workers.js");
const { message, raiseCap, WAITS_ON_A_PERSON } = await import("../dist/runs-over-store.js");
const { triggerTargets } = await import("../dist/trigger-targets.js");
const { momentOverStore, statusOverStore } = await import("../dist/store-view.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");

const FAUX_TEAM = new URL("./fixtures/faux-team.mjs", import.meta.url).pathname;
const TOKEN = `not-a-secret-${"answered-waits-0123"}`;
const NOTE = "mcp:fake/note";
const calls = (list) => `Calls ${JSON.stringify(list)}`;

/** A server with teams on, a lead whose worker `a` was told `task` and now waits for its person with no runner on it, on a
 *  clock the test moves. */
async function workerWaiting(t, task, { env = {}, faux = FAUX_TEAM, cap = 5, waits = () => true } = {}) {
  const dir = await scratch(t);
  writeFileSync(join(dir, "team-log.ndjson"), "");
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1", AGENTRUN_TEST_TEAM_LOG: join(dir, "team-log.ndjson"), AGENTRUN_SEAL_KEY: sealKey.toString("base64"), ...env });
  await serverStoreOnTarget();
  const clock = fakeClock(new Date().toISOString());
  const options = { data: join(dir, "agents"), triggerClock: clock, faux: faux ?? undefined, childRuns: {}, accounts: true, openSetup: true };
  let server = await serve(t, options);
  const api = (...args) => server.api(...args);
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  fake.tools.note = { description: "Write a note.", input: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false }, run: () => ({ content: [{ type: "text", text: "noted" }] }) };
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } })).status, 200);
  for (const [id, more] of [["w1", { tools: [NOTE, "ask_person"], tool_settings: { [NOTE]: { permission: "ask" } } }], ["lead", { tools: ["team", "wake", NOTE, "ask_person"], tool_settings: { [NOTE]: { permission: "ask" }, team: { agents: ["w1"] } } }]]) {
    const made = await api("POST", "/agents", agent(id, more));
    assert.equal(made.status, 201, JSON.stringify(made.body));
  }
  const started = await api("POST", "/agents/lead/runs", { input: { content: "Hello." }, max_cost_usd: 100 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const lead = started.body.run_id;
  await follow(api, lead, ["completed"], { deadlineMs: 60_000 });
  const tick = async () => {
    await sleep(300);
    const at = Math.max(clock.now(), Date.now()) + 31_000;
    await armed(clock, at, 10_000).catch(() => undefined);
    clock.to(new Date(at).toISOString());
  };
  const call = async (args) => {
    const row = await server.store.runs.get(lead);
    const answer = await teamCall({ store: server.store, env: process.env, data: options.data, sealKey }, { runId: lead, agentId: row.agentId, labels: row.labels, money: { most: 100, rate: 1 } }, args, randomBytes(8).toString("hex"), Math.max(clock.now(), Date.now()));
    const text = answer.output.map((part) => part.text).join("");
    assert.ok(!answer.isError, text);
    return JSON.parse(text);
  };
  await call({ action: "start", agent_id: "w1", name: "a", content: task, max_cost_usd: cap });
  const run = await until(async () => {
    await tick();
    return (await server.store.runs.list({ labels: { started_by: lead } }))[0]?.id;
  }, 60_000, "the worker starts");
  await follow(api, run, ["input_required"], { deadlineMs: 60_000 });
  await until(async () => (await server.store.runs.get(run)).runner === null, 30_000, "no runner holds it");
  await server.closeRunner();
  const view = async () => (await api("GET", `/runs/${run}`)).body;
  assert.ok(waits(await view()), JSON.stringify(await view()));
  return {
    lead, run, api, fake, view, call, tick,
    now: () => clock.now(),
    owner: asOwner(server),
    store: () => server.store,
    listed: async () => (await call({ action: "list" })).workers.find((one) => one.name === "a").state,
    /** A trigger's message to the run, fired: what became of it. */
    trigger: async (content) => {
      const made = await api("POST", "/triggers", { name: "nudge", source: { kind: "schedule", at: new Date(Math.max(clock.now(), Date.now()) + 2_000).toISOString() }, target: { kind: "message_run", run_id: run, input: { content } } });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      return until(async () => {
        await tick();
        const [firing] = await server.store.triggers.firings(made.body.trigger_id ?? made.body.id);
        return firing && (firing.status !== "due" || firing.reason) ? `${firing.status}${firing.reason ? `: ${firing.reason}` : ""}` : undefined;
      }, 60_000, "the trigger's firing");
    },
    /** The lead's message to its worker, fired: what became of it. */
    team: async (content) => {
      await call({ action: "message", name: "a", content });
      return until(async () => {
        await tick();
        const row = (await server.store.triggers.all()).find((one) => one.target.team?.from === "lead" && one.target.input.content === content);
        const [firing] = row ? await server.store.triggers.firings(row.id) : [];
        return firing && (firing.status !== "due" || firing.reason) ? `${firing.status}${firing.reason ? `: ${firing.reason}` : ""}` : undefined;
      }, 60_000, "the team's firing");
    },
    person: async (content) => {
      const sent = await api("POST", `/runs/${run}/messages`, { content });
      return sent.status === 202 ? `202 ${sent.body.mode}` : `${sent.status} ${sent.body.error?.message}`;
    },
    /** The server restarted, its runner with it. */
    back: async () => {
      await server.stop();
      server = await serve(t, options);
    },
    /** The runner back, until the run has read every one of `heard`. */
    async goOn(heard) {
      await this.back();
      await until(async () => {
        await tick();
        const rows = JSON.stringify((await api("GET", `/runs/${run}/timeline`)).body.rows);
        return heard.every((words) => rows.includes(words)) && (await view()).status === "completed";
      }, 90_000, `the run reads ${heard.join(", ")}`);
    },
  };
}

/** A worker parked at a real cap, on a stand-in model gateway that keeps every request it gets. `asked`: the worker's own,
 *  its lead's (the same gateway answers both) left out. */
async function workerAtCap(t) {
  const gateway = await startFauxGateway({ text: "Answered." });
  t.after(() => gateway.close());
  const faux = "not-a-secret-faux";
  const env = { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "1,2", AGENT_MODEL_API_KEY: faux };
  const at = await workerWaiting(t, "Say hello, WORKER-TASK.", { env, faux: null, cap: 0.001, waits: (view) => view.pending?.kind === "budget" });
  return { ...at, asked: () => gateway.requests.map((request) => JSON.stringify(request.body)).filter((body) => body.includes("WORKER-TASK")) };
}

/** What the run's commands and journal hold. */
async function record(store, runId) {
  const row = await store.runs.get(runId);
  const { entries } = await journalRecords(store.journal({ runId, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), context);
  return { commands: await store.commands(runId, 0), entries };
}

test("an allowed call its runner has not taken: nobody is waited on, every sender's message goes in, and the call runs once", { timeout: 300_000 }, async (t) => {
  const at = await workerWaiting(t, calls([["mcp__fake__note", { text: "first" }]]));
  const { pending } = await at.view();
  assert.equal(pending?.kind, "approval", JSON.stringify(pending));
  assert.equal(await at.listed(), "asks");
  const allowed = await at.owner("POST", `/runs/${at.run}/approvals/${encodeURIComponent(pending.id)}`, { decision: "allow" });
  assert.equal(allowed.status, 204, JSON.stringify(allowed.body));
  const read = async () => {
    const view = await at.view();
    return { status: view.status, pending: view.pending ?? null, listed: await at.listed(), waiting: await waitingWorkers(at.store(), at.lead), inList: await inList() };
  };
  const inList = async () => (await at.api("GET", "/runs?agent_id=w1")).body.runs.find((one) => one.run_id === at.run)?.status;
  const before = await read();
  const trigger = await at.trigger("word from the trigger");
  const team = await at.team("word from the lead");
  const person = await at.person("word from the person");
  assert.deepEqual({ ...before, trigger, team, person }, { status: "working", pending: null, listed: "working", waiting: [], inList: "working", trigger: "sent", team: "sent", person: "202 steer" });
  await at.goOn(["word from the trigger", "word from the lead", "word from the person"]);
  assert.equal(at.fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "note").length, 1, "the call ran once");
  const { commands, entries } = await record(at.store(), at.run);
  assert.deepEqual(commands.filter((one) => one.kind === "deny"), [], "no message declined it");
  assert.deepEqual(entries.filter((one) => one.kind === "agentrun.answer").map((one) => [one.data.callId, one.data.decision]), [[pending.id, "allow"]], "the person's Allow stands");
});

test("an answered question its runner has not taken: nobody is waited on, a trigger's and a team's message go in, and the lead's list says it works", { timeout: 300_000 }, async (t) => {
  const at = await workerWaiting(t, calls([["ask_person", { question: "Which colour?" }]]));
  assert.equal((await at.view()).pending?.kind, "question");
  assert.equal(await at.person("teal"), "202 answer");
  const view = await at.view();
  const before = { status: view.status, listed: await at.listed(), waiting: await waitingWorkers(at.store(), at.lead) };
  const trigger = await at.trigger("word from the trigger");
  const team = await at.team("word from the lead");
  assert.deepEqual({ ...before, trigger, team }, { status: "working", listed: "working", waiting: [], trigger: "sent", team: "sent" });
});

test("a raised cap, a real park: the message sent behind the raise is read by the run it resumes", { timeout: 300_000 }, async (t) => {
  const at = await workerAtCap(t);
  assert.match(await at.person("too early"), /^409 The run is paused at its/);
  const raised = await at.api("PATCH", `/runs/${at.run}`, { max_cost_usd: 5 });
  assert.equal(raised.body.resumed, true, JSON.stringify(raised.body));
  const view = await at.view();
  const before = { status: view.status, pending: view.pending ?? null, listed: await at.listed(), waiting: await waitingWorkers(at.store(), at.lead) };
  const trigger = await at.trigger("word from the trigger");
  const team = await at.team("word from the lead");
  const person = await at.person("word from the person");
  assert.deepEqual({ ...before, trigger, team, person }, { status: "working", pending: null, listed: "working", waiting: [], trigger: "sent", team: "sent", person: "202 steer" });
  await at.goOn(["word from the trigger", "word from the lead", "word from the person"]);
});

for (const [first, second, ran] of [["allow", "deny", 1], ["deny", "allow", 0]]) {
  test(`the same call answered twice before the runner takes the first: ${first}, then ${second} from another window, is 409, and the call follows ${first}`, { timeout: 300_000 }, async (t) => {
    const at = await workerWaiting(t, calls([["mcp__fake__note", { text: "once" }]]));
    const { pending } = await at.view();
    const answer = (decision) => at.owner("POST", `/runs/${at.run}/approvals/${encodeURIComponent(pending.id)}`, { decision });
    assert.equal((await answer(first)).status, 204);
    const late = await answer(second);
    assert.deepEqual([late.status, late.body.error?.details], [409, { reason: "already_answered", decision: first }], JSON.stringify(late.body));
    assert.equal((await answer(first)).status, 204, "the first answer again");
    const written = async () => (await at.store().commands(at.run, 0)).filter((one) => one.kind === "approve" || one.kind === "deny").map((one) => [one.kind, one.takenAt]);
    assert.deepEqual(await written(), [[first === "allow" ? "approve" : "deny", null]], "one answer, not taken yet");
    await at.goOn([]);
    assert.equal(at.fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "note").length, ran, "how often the call ran");
    const { entries } = await record(at.store(), at.run);
    assert.deepEqual(entries.filter((one) => one.kind === "agentrun.answer").map((one) => [one.data.callId, one.data.decision]), [[pending.id, first]]);
  });
}

/** A raise, a person's message behind it and a wake of the run's own come due, all before a runner is there to take any;
 *  then the runner is back, and takes or refuses the raise. The run ends at its cap again, having asked the model nothing:
 *  the message and the wake each stand once, unread, and both are answered after a raise that is enough. */
async function raiseThatComesToNothing(t, raise, refused) {
  const at = await workerAtCap(t);
  const row = await at.store().runs.get(at.run);
  const now = () => Math.max(Date.now(), at.now());
  await wakeCall(at.store(), { runId: at.run, agentId: row.agentId, labels: row.labels }, { action: "set", reason: "WAKE-WORDS", in_s: 120 }, "call-wake", now());
  const wake = (await at.store().triggers.list(row.agentId)).find((one) => one.target.wake && one.target.run_id === at.run);
  assert.ok(wake, "its wake");
  await raise(at);
  assert.equal(await at.person("MESSAGE-WORDS"), "202 steer");
  // The wake's time passes: it is put off, the run's turn not over.
  await until(async () => {
    await at.tick();
    const [firing] = await at.store().triggers.firings(wake.id);
    return firing?.reason;
  }, 60_000, "the wake comes due");
  const firings = async () => (await at.store().triggers.firings(wake.id)).map((one) => one.status);
  const messages = async () => (await at.store().commands(at.run, 0)).filter((one) => one.kind === "steer" && one.body.text === "MESSAGE-WORDS").map((one) => [one.takenAt !== null, one.refused]);
  assert.equal(at.asked().length, 0);
  await at.back();
  const paused = async () => {
    await at.tick();
    const run = await at.store().runs.get(at.run);
    const raised = (await at.store().commands(at.run, 0)).findLast((one) => one.kind === "raise");
    return raised.takenAt !== null && run.state === "parked" && run.runner === null;
  };
  await until(paused, 60_000, "the runner is done with the raise");
  for (let n = 0; n < 3; n += 1) await at.tick();
  const raised = (await at.store().commands(at.run, 0)).findLast((one) => one.kind === "raise");
  assert.equal(raised.refused !== null, refused, String(raised.refused));
  const view = await at.view();
  assert.deepEqual([view.status, view.pending?.kind, await at.listed()], ["input_required", "budget", "asks"]);
  assert.equal(at.asked().length, 0, "no request went to the model");
  assert.deepEqual(await messages(), [[false, null]], "the message stands once, unread");
  assert.deepEqual(await firings(), ["due"], "the wake stands once, not sent");
  // A raise that is enough: the message is answered, then the wake opens its turn, each once.
  assert.equal((await at.api("PATCH", `/runs/${at.run}`, { max_cost_usd: 5 })).body.resumed, true);
  const said = (words) => at.asked().map((body) => body.split(words).length - 1);
  await until(async () => {
    await at.tick();
    return said("WAKE-WORDS").at(-1) > 0 && (await at.view()).status === "completed";
  }, 90_000, "the message and the wake are answered");
  assert.equal(said("MESSAGE-WORDS").at(-1), 1, "the message, once");
  assert.equal(said("WAKE-WORDS").at(-1), 1, "the wake, once");
  assert.deepEqual(await messages(), [[true, null]]);
  assert.deepEqual(await firings(), ["sent"]);
}

test("a raise the runner refuses, a message and a wake behind it: the run waits at its cap again, and both are answered after a raise it takes", { timeout: 300_000 }, async (t) => {
  // Below the run's cap, so the runner refuses it: written past the door, as one that lost to another raise is.
  await raiseThatComesToNothing(t, (at) => sendCommand(at.store(), at.run, { kind: "raise", body: { capUsd: 0.0005 } }), true);
});

test("a raise too small for the next step, a message and a wake behind it: the run pauses again with the message unread, and both are answered after a raise that is enough", { timeout: 300_000 }, async (t) => {
  await raiseThatComesToNothing(t, async (at) => {
    const raised = await at.api("PATCH", `/runs/${at.run}`, { max_cost_usd: 0.0011 });
    assert.equal(raised.body.resumed, true, JSON.stringify(raised.body));
  }, false);
});

// The rows below write the park into the journal as the runner does, so that no runner can take what is written after.

const ROOT = 1;
const DEPS = { origin: "", serverSecrets: () => [], sealKey: undefined };
/** A run parked on `asks` (calls waiting for approval) or at its cap (`capped`), with no runner on it. */
async function parked({ asks = [], capped = false, refusedTurn = false, kind = "agentic", wakeAt } = {}) {
  const { server, runners: [runner] } = await stores();
  if (kind === "workflow") await server.agents.create({ id: "agent-2", name: "Flow" }, { id: "rev-2", kind, body: { workflow: { root: { node: "chain", steps: [] } } } });
  await server.runs.create({ id: "run-1", agentId: kind === "workflow" ? "agent-2" : "agent-1", revisionId: kind === "workflow" ? "rev-2" : "rev-1" }, { body: launchBody({ input: { content: "Write it." }, title: "t", place: { mode: "runner" }, harness: "pi", maxCostUsd: 1 }) });
  const claim = await runner.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = runner.journal(claim);
  const writes = [{ type: "conversation", value: { id: ROOT } }];
  const add = async (kind, more) => writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind, ...more } });
  await add("pi.user", { model: [{ role: "user", content: "Write it.", timestamp: 1 }] });
  // The turn is still open, as a park leaves it: a runner that claims the run reads working.
  if (!refusedTurn) writes.push({ type: "submission", value: { type: "input", id: await journal.mintId(), conversationId: ROOT, status: "placed", entry: writes.at(-1).value.id } });
  if (asks.length) await add("pi.assistant", { model: [{ role: "assistant", stopReason: "tool_use", content: asks.map((id) => ({ type: "toolCall", id, name: "note", arguments: {} })), timestamp: 2 }] });
  for (const callId of asks) await add("agentrun.ask", { data: { callId, tool: "note", args: {}, requestedAt: "2026-11-09T00:00:00.000Z" } });
  // A CLI harness's turn ends on the refusal before the run parks, where pi's stays open.
  if (refusedTurn) {
    await add("agentrun.turn.start", { data: { at: 3 } });
    await add("agentrun.turn.end", { data: { status: "failed", stop: { kind: "spend_cap_reached", limit: "usd", forGood: false, needsUsd: 0.5 } } });
  }
  if (capped) await add("agentrun.budget", { data: { pending: { kind: "budget", cap_usd: 1 }, words: "Paused at the run's cap." } });
  await commitWrites(journal, writes, context);
  await runner.runs.update(claim, { state: "parked" });
  await runner.release(claim, { state: "parked", ...(wakeAt === undefined ? {} : { wakeAt, sharesOn: true }) });
  const moment = () => momentOverStore(server, "run-1");
  const targets = triggerTargets(server, { env: {}, momentOf: () => moment(), getAgent: async () => undefined, runWrite: (_agent, _run, work) => work(), cutHeld: async (_run, text) => text });
  const listed = async () => (await standing(server, { run: await server.runs.get("run-1") }, Date.now())).state;
  return {
    server,
    runner,
    moment,
    targets,
    listed,
    /** What each door reads: the status, the lead's list, and whether a trigger's and a team's message are skipped. */
    doors: async () => {
      const skipped = async (more) => (await targets.message({ kind: "message_run", run_id: "run-1", input: { content: "x" }, ...more }, { content: "x" }, "key-1", { trigger_id: "trg_none" }, { max: 5, reason: "bound" }))?.skipped ?? "goes in";
      const state = await listed();
      return { status: await statusOverStore(server, "run-1", DEPS), listed: state, trigger: await skipped({}), team: await skipped({ team: { lead: "lead", name: "a" } }), waiting: (await moment()).waitingApprovalId ?? null };
    },
    say: async (content) => {
      const said = await message(server, await moment(), content);
      const row = (await server.commands("run-1", 0)).at(-1);
      return { mode: said.mode, row: row.kind, approval: row.body.approval ?? null };
    },
  };
}
const WAITS = { status: "input_required", listed: "asks", trigger: WAITS_ON_A_PERSON, team: WAITS_ON_A_PERSON };
const WORKS = { status: "working", listed: "working", trigger: "goes in", team: "goes in", waiting: null };
const allow = (server, approval) => sendCommand(server, "run-1", { kind: "approve", body: { approval } });

test("an answer is for its own call: a second call still waiting keeps the run waiting, and a message declines that one alone", async () => {
  const at = await parked({ asks: ["c1", "c2"] });
  assert.deepEqual(await at.doors(), { ...WAITS, waiting: "c1" });
  await allow(at.server, "c1");
  assert.deepEqual(await at.doors(), { ...WAITS, waiting: "c2" });
  assert.deepEqual(await at.say("not that one"), { mode: "answer", row: "deny", approval: "c2" });
  assert.deepEqual(await at.doors(), WORKS);
});

test("a refused answer counts as none: the run waits again", async () => {
  const at = await parked({ asks: ["c1"] });
  const sent = await allow(at.server, "c1");
  assert.deepEqual(await at.doors(), WORKS);
  const claim = await at.runner.claim("run-1", "runner-b", { leaseMs: 60_000 });
  assert.deepEqual(await at.doors(), WORKS, "claimed, the answer not taken yet");
  await at.runner.take(claim, sent.id, "refused", "could not resume");
  await at.runner.release(claim, { state: "parked" });
  assert.deepEqual(await at.doors(), { ...WAITS, waiting: "c1" });
});

test("an answer taken back by a stop counts as none, and a run a person stopped is as before", async () => {
  const at = await parked({ asks: ["c1"] });
  await allow(at.server, "c1");
  await sendCommand(at.server, "run-1", { kind: "stop", body: {} });
  const moment = await at.moment();
  assert.deepEqual([await statusOverStore(at.server, "run-1", DEPS), moment.working, moment.waitsOnPerson, moment.waitingApprovalId], ["input_required", false, false, undefined]);
  const capped = await parked({ capped: true });
  await raiseCap(capped.server, await capped.moment(), 3);
  await sendCommand(capped.server, "run-1", { kind: "stop", body: {} });
  await assert.rejects(capped.say("go on"), { code: "budget_reached" });
});

test("a raised cap its runner has not taken: the run is at work, a message goes in, and a retry of the raise still resumes it", async () => {
  const at = await parked({ capped: true });
  assert.deepEqual(await at.doors(), { ...WAITS, waiting: null });
  await assert.rejects(at.say("go on"), { code: "budget_reached" });
  assert.equal((await raiseCap(at.server, await at.moment(), 3)).resumed, true);
  assert.deepEqual(await at.doors(), WORKS);
  assert.equal((await raiseCap(at.server, await at.moment(), 3)).resumed, true, "the same raise again");
  assert.deepEqual(await at.say("go on"), { mode: "steer", row: "steer", approval: null });
});

test("a raised cap whose turn ended on the refusal: nobody is waited on either", async () => {
  const at = await parked({ capped: true, refusedTurn: true });
  assert.deepEqual(await at.doors(), { ...WAITS, waiting: null });
  await raiseCap(at.server, await at.moment(), 3);
  assert.deepEqual(await at.doors(), WORKS);
});

test("a raised workflow run its runner has not taken reads at work, not waiting for a raise", async () => {
  const at = await parked({ capped: true, kind: "workflow" });
  assert.equal(await statusOverStore(at.server, "run-1", DEPS), "input_required");
  await raiseCap(at.server, await at.moment(), 3);
  assert.equal(await statusOverStore(at.server, "run-1", DEPS), "queued");
});

test("a refused raise counts as none: the run waits at its cap again", async () => {
  const at = await parked({ capped: true });
  await raiseCap(at.server, await at.moment(), 3);
  const claim = await at.runner.claim("run-1", "runner-b", { leaseMs: 60_000 });
  assert.deepEqual(await at.doors(), WORKS, "claimed, the raise not taken yet");
  await at.runner.take(claim, (await at.server.commands("run-1", 0)).at(-1).id, "refused", "could not resume");
  await at.runner.release(claim, { state: "parked" });
  assert.deepEqual(await at.doors(), { ...WAITS, waiting: null });
  await assert.rejects(at.say("go on"), { code: "budget_reached" });
});

test("a run that waits and has no answer refuses as before: at its approval and at its cap", async () => {
  const asked = await parked({ asks: ["c1"] });
  assert.deepEqual(await asked.doors(), { ...WAITS, waiting: "c1" });
  await assert.rejects(message(asked.server, await asked.moment(), "x", { answers: false }), { message: WAITS_ON_A_PERSON });
  const capped = await parked({ capped: true });
  await assert.rejects(message(capped.server, await capped.moment(), "x", { answers: false }), { message: WAITS_ON_A_PERSON });
  // A message written before the cap refused the turn still counts, so the run reads working, and it waits all the same.
  const counted = await parked({ refusedTurn: true });
  await sendCommand(counted.server, "run-1", { kind: "steer", body: { text: "x" } });
  assert.deepEqual(await counted.doors(), { status: "working", listed: "waits", trigger: WAITS_ON_A_PERSON, team: WAITS_ON_A_PERSON, waiting: null });
});

test("a worker asleep until its wake, no runner on it: it waits while nothing is written to it, and works once a message is", async () => {
  // The write a trigger's and a lead's message end in: a steer that answers no person (a lead's read mid-turn).
  const unasked = (more) => async (at) => message(at.server, await at.moment(), "x", { answers: false, ...more });
  for (const [sender, write] of [["its person", (at) => at.say("x")], ["a trigger", unasked({})], ["its lead", unasked({ midTurn: true })]]) {
    const at = await parked({ wakeAt: Date.now() + 3_600_000 });
    assert.equal(await at.listed(), "waits", sender);
    await write(at);
    assert.equal(await at.listed(), "working", sender);
  }
  // One that reads at work and waits on its person (a cap refused its turn, a message still counted) waits all the same.
  const capped = await parked({ refusedTurn: true, wakeAt: Date.now() + 3_600_000 });
  await sendCommand(capped.server, "run-1", { kind: "steer", body: { text: "x" } });
  assert.equal(await capped.listed(), "waits");
});
