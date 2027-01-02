// A host's pause of a run that waits at its question (host-pause.ts, POST /runs/{id}/stop?pause=question): who may ask for
// it, what it leaves standing, what stops the run for good afterwards, and that its lead reads it as one that asks.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { heldUntil, PAUSES, pausedFor } from "../dist/host-pause.js";
import { liveRows } from "../dist/live-place.js";
import { teamCall } from "../dist/runner/team-rows.js";
import { WAITS_ON_A_PERSON } from "../dist/runs-over-store.js";
import { liveKey } from "../dist/store/live-place-keys.js";
import { stoppedByTeam } from "../dist/team.js";
import { teamWakeId } from "../dist/team-workers.js";
import { RUN_STOPPED, WAKE_CANCELLED, WAKE_KEPT_TOO_LONG, wakeTarget } from "../dist/run-wakes.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, call, cookieOf, follow, scratch, serve, withEnv } from "./support.mjs";
import { armed, fakeClock, hookServer, until } from "./trigger-support.mjs";

const { Webhook } = createRequire(import.meta.url)("standardwebhooks");
const FAUX_TEAM = new URL("./fixtures/faux-team.mjs", import.meta.url).pathname;
const calls = (list, more = "") => `Calls ${JSON.stringify(list)}${more ? `\n${more}` : ""}`;
const ASK = calls([["ask_person", { question: "Which colour?" }]]);
const PAUSED = { kind: "stopped", pause: "question" };
const MIN = 60_000;

/** A server with wakes and teams on, on a clock the test moves, its token the host's; `lead` may start `w1`. */
async function hosting(t, options = {}) {
  const dir = await scratch(t);
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1", AGENTRUN_SEAL_KEY: sealKey.toString("base64") });
  await serverStoreOnTarget();
  const clock = fakeClock(new Date().toISOString());
  const data = join(dir, "agents");
  const server = await serve(t, { data, triggerClock: clock, faux: FAUX_TEAM, childRuns: {}, ...options });
  const { api, store } = server;
  for (const [id, tools, agents] of [["w1", ["wake", "ask_person"]], ["lead", ["team", "wake", "ask_person"], ["w1"]]]) {
    const made = await api("POST", "/agents", agent(id, { tools, ...(agents ? { tool_settings: { team: { agents } } } : {}) }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
  }
  const at = {
    api, clock, data, dir, server, store,
    start: async (id, content) => {
      const run = await api("POST", `/agents/${id}/runs`, { input: { content } });
      assert.ok(run.status < 300, JSON.stringify(run.body));
      return run.body.run_id;
    },
    is: (run, status = "completed") => follow(api, run, [status], { deadlineMs: MIN }),
    read: async (run) => (await api("GET", `/runs/${run}`)).body,
    say: async (run, content) => {
      const sent = await api("POST", `/runs/${run}/messages`, { content });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
      return sent.body;
    },
    told: async (run) => (await api("GET", `/runs/${run}/timeline`)).body.rows.filter(isMessageRow).map((row) => row.text ?? row.summary),
    row: (run) => store.runs.get(run),
    /** Pauses `run` as its host, and waits until no process of it is left: what its read says it waits for then. */
    pause: async (run) => {
      const { kind: _, ...asked } = (await at.read(run)).pending;
      const answer = await api("POST", `/runs/${run}/stop?pause=question`);
      assert.deepEqual([answer.status, answer.body.stopped], [200, true], JSON.stringify(answer.body));
      await until(async () => (await at.row(run)).state === "stopped", MIN, `${run} has ended its turn`);
      return { ...PAUSED, ...asked };
    },
    tick: async (by = 31_000) => {
      const time = Math.max(clock.now(), Date.now()) + by;
      await armed(clock, time, 10_000).catch(() => undefined);
      clock.to(new Date(time).toISOString());
      await sleep(300);
    },
    team: async (lead, args) => {
      const row = await at.row(lead);
      const answer = await teamCall({ store, env: process.env, data, sealKey }, { runId: lead, agentId: row.agentId, labels: row.labels, money: { rate: 1 } }, args, randomBytes(8).toString("hex"), Math.max(clock.now(), Date.now()));
      const text = answer.output.map((part) => part.text).join("");
      return answer.isError ? text : JSON.parse(text);
    },
    worker: async (lead, name, content) => {
      assert.equal((await at.team(lead, { action: "start", agent_id: "w1", name, content })).name, name);
      return until(async () => (await at.tick(), (await store.runs.list({ labels: { started_by: lead } })).find((one) => one.labels.worker === name)?.id), MIN, `worker ${name}`);
    },
    listed: async (lead, name) => (await at.team(lead, { action: "list" })).workers.find((one) => one.name === name),
    /** A wake of `run`'s own, due in `ms`: set beside its question, which one set before would not let it wait at. */
    wake: async (run, id = `trg_${run.slice(-8)}`, ms = 10 * MIN, catchupWindowS = 86_400) => {
      const time = Math.ceil((Math.max(clock.now(), Date.now()) + ms) / 1000) * 1000;
      const { agentId } = await at.row(run);
      await store.triggers.create({ id, agentId, name: id, enabled: true, source: { kind: "schedule", at: new Date(time).toISOString() }, nextAt: time, catchupWindowS, target: wakeTarget(run, { by: "run", reason: "Look again.", until: new Date(time + 86_400_000).toISOString() }) });
      return id;
    },
  };
  return at;
}

const stop = (id, body = {}, refused = null) => ({ id, kind: "stop", refused, body });
const steer = (id) => ({ id, kind: "steer", refused: null, body: { message_id: `m${id}` } });
for (const [what, commands, paused, byTeam] of [
  ["a pause", [stop(1, { pause: "question" })], "question", false],
  ["a pause sent twice, the second too late", [stop(1, { pause: "question" }), stop(2, { pause: "question" }, "late")], "question", false],
  ["a message after a pause", [stop(1, { pause: "question" }), steer(2)], undefined, false],
  ["a person's stop after a pause", [stop(1, { pause: "question" }), stop(2)], undefined, false],
  ["its team's stop after a pause", [stop(1, { pause: "question" }), stop(2, { by_team: true })], undefined, true],
  ["a person's stop and its team's after a pause", [stop(1, { pause: "question" }), stop(2, { by_team: true }), stop(3)], undefined, false],
  ["a pause that reached no turn", [stop(1, { pause: "question" }, "late")], undefined, false],
  ["a pause for something this server doesn't know", [stop(1, { pause: "weather" })], undefined, false],
  ["a stop", [stop(1)], undefined, false],
]) {
  test(`what a stopped run's commands say: ${what}`, () => {
    assert.deepEqual([pausedFor(commands), stoppedByTeam(commands)], [paused, byTeam]);
  });
}

test("a raise leaves a host pause standing until its answer, but still goes past an ordinary stop", () => {
  const pause = { ...stop(1, { pause: "question" }), createdAt: 10 };
  const raise = { id: 2, kind: "raise", body: { capUsd: 5 }, createdAt: 20 };
  const answer = { ...steer(3), createdAt: 30 };
  assert.equal(stoppedByTeam([stop(1, { by_team: true }), raise]), false);
  assert.equal(heldUntil([pause, raise]), Infinity);
  assert.equal(pausedFor([pause, raise]), "question");
  assert.equal(heldUntil([pause, raise, answer]), 30);
  assert.equal(pausedFor([pause, raise, answer]), undefined);
});

test("until when a run was held, of its commands: no time while it is paused, the answer's time after it, none for a stop", () => {
  const at = (row, createdAt) => ({ ...row, createdAt });
  const paused = [at(stop(1, { pause: "question" }), 10)];
  assert.equal(heldUntil(paused), Infinity);
  assert.equal(heldUntil([...paused, at({ ...steer(2), refused: "late" }, 20)]), Infinity, "a refused message");
  assert.equal(heldUntil([...paused, at(steer(2), 20), at(steer(3), 30)]), 20);
  assert.equal(heldUntil([at(stop(1), 10)]), undefined);
});

test("only the host pauses a run: a person's request, an app's key and the owner's session are refused, an unknown word too, and nothing is stopped", { timeout: 180_000 }, async (t) => {
  const at = await hosting(t, { accounts: true, openSetup: true });
  const origin = `http://127.0.0.1:${at.server.port}`;
  const cookie = cookieOf(await call(at.server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: "not-a-secret" } }));
  const page = async (method, path, body) => {
    const answer = await call(at.server.port, { method, path: `/v2${path}`, headers: { cookie, origin, "content-type": "application/json" }, body });
    return { status: answer.status, body: answer.json };
  };
  const key = (await page("POST", "/settings/api-keys", { name: "an app" })).body.api_key;
  assert.ok(key);
  const run = await at.start("w1", ASK);
  await at.is(run, "input_required");
  const untouched = async (who) => {
    assert.deepEqual((await at.store.commands(run, 0)).filter(({ kind }) => kind === "stop"), [], who);
    assert.equal((await at.read(run)).pending.kind, "question", who);
  };
  for (const [who, ask] of [
    ["a person's request", (path) => at.api("POST", path, undefined, { "agentrun-caller": "someone" })],
    ["an app's key", (path) => at.api("POST", path, undefined, { authorization: `Bearer ${key}` })],
    ["the owner's session", (path) => page("POST", path)],
  ]) {
    for (const word of ["question", "weather"]) {
      const answer = await ask(`/runs/${run}/stop?pause=${word}`);
      assert.deepEqual([answer.status, answer.body.error?.code], [403, "forbidden"], `${who}: ${JSON.stringify(answer.body)}`);
    }
    await untouched(who);
  }
  for (const word of ["weather", ""]) {
    const unknown = await at.api("POST", `/runs/${run}/stop?pause=${word}`);
    assert.deepEqual([unknown.status, unknown.body.error?.fields?.[0]?.field], [422, "pause"], JSON.stringify(unknown.body));
    await untouched(`"${word}"`);
  }
  assert.deepEqual((await at.api("GET", "/capabilities")).body.runs, { host_pause: [...PAUSES] });
});

test("a run at work, one that ended and one stopped for good are not paused: nothing is stopped", { timeout: 180_000 }, async (t) => {
  const at = await hosting(t);
  const busy = await at.start("lead", calls([["team", { action: "list" }]], `Hold until ${join(at.dir, "never")}.`));
  await follow(at.api, busy, ["working"], { deadlineMs: MIN });
  const over = await at.start("w1", "Hello.");
  await at.is(over);
  const halted = await at.start("w1", ASK);
  await at.is(halted, "input_required");
  await at.api("POST", `/runs/${halted}/stop`);
  await until(async () => (await at.row(halted)).state === "stopped", MIN, "stopped");
  for (const [run, status, pending] of [[busy, "working"], [over, "completed"], [halted, "input_required", { kind: "stopped" }]]) {
    const answer = await at.api("POST", `/runs/${run}/stop?pause=question`);
    assert.deepEqual([answer.status, answer.body.stopped], [200, false], JSON.stringify(answer.body));
    const now = await at.read(run);
    assert.deepEqual([now.status, now.pending ?? undefined], [status, pending]);
  }
  await at.api("POST", `/runs/${busy}/cancel`);
});

test("a paused run waits with no process: its due wake starts nothing and is told after the answer, in the same run; paused again it answers the same", { timeout: 300_000 }, async (t) => {
  const at = await hosting(t);
  const run = await at.start("w1", ASK);
  await at.is(run, "input_required");
  const paused = await at.pause(run);
  assert.deepEqual([paused.question, typeof paused.asked_at], ["Which colour?", "string"]);
  const read = await at.read(run);
  assert.deepEqual([read.status, read.state, read.pending], ["input_required", "idle", paused]);
  const listed = (await at.api("GET", "/runs")).body.runs.find((one) => one.run_id === run);
  assert.deepEqual(listed.pending, paused, "the list says it too");
  const again = await at.api("POST", `/runs/${run}/stop?pause=question`);
  assert.deepEqual([again.status, again.body.stopped], [200, true]);
  const wake = await at.wake(run);
  for (let n = 0; n < 4; n++) await at.tick(4 * MIN);
  assert.equal((await at.told(run)).length, 1, "nothing was started");
  assert.deepEqual((await at.read(run)).pending, paused);
  assert.notEqual((await at.store.triggers.get(wake)).disabled?.reason, WAKE_CANCELLED);
  assert.ok((await at.store.triggers.pending(wake)).some((one) => one.status === "due"), "the wake is kept");
  await at.say(run, "Blue.");
  await until(async () => (await at.tick(), (await at.told(run)).some((text) => text.includes("Look again."))), MIN, "the wake is told");
  await at.is(run);
  assert.deepEqual((await at.told(run)).slice(0, 2), [ASK, "Blue."], "after the answer");
});

test("a pause takes no wake away: the run's wake stands and the answer names none, where a stop for good counts it", { timeout: 180_000 }, async (t) => {
  const at = await hosting(t);
  const run = await at.start("w1", ASK);
  await at.is(run, "input_required");
  const wake = await at.wake(run);
  const paused = await at.api("POST", `/runs/${run}/stop?pause=question`);
  assert.deepEqual([paused.status, paused.body.stopped, "wakes_ended" in paused.body], [200, true, false], JSON.stringify(paused.body));
  await until(async () => (await at.row(run)).state === "stopped", MIN, "the run has ended its turn");
  assert.equal((await at.store.triggers.get(wake)).enabled, true, "its wake stands");
  const ended = await at.api("POST", `/runs/${run}/stop`);
  assert.equal(ended.body.wakes_ended, 1, JSON.stringify(ended.body));
  assert.equal((await at.store.triggers.get(wake)).enabled, false);
});

test("a wake that came due days before the answer to a paused question is kept, and told after it", { timeout: 300_000 }, async (t) => {
  const at = await hosting(t);
  const run = await at.start("w1", ASK);
  await at.is(run, "input_required");
  await at.pause(run);
  // Its last time is two days past: a wake is kept for one.
  const wake = await at.wake(run, "trg_dayspast", -3 * 86_400_000, 30 * 86_400);
  const due = async () => (await at.store.triggers.firings(wake)).map(({ status }) => status);
  await until(async () => (await at.tick(), (await due()).length), MIN, "the wake is due");
  for (let n = 0; n < 3; n++) await at.tick();
  assert.deepEqual(await due(), ["due"]);
  await at.say(run, "Blue.");
  await until(async () => (await at.tick(), (await at.told(run)).some((text) => text.includes("Look again."))), MIN, "the wake is told");
  assert.deepEqual((await at.told(run)).slice(0, 2), [ASK, "Blue."], "after the answer");
});

for (const [what, paused, later] of [["is brought once, after the answer to its paused question", true, 0], ["is refused a day after that answer, and said as missed", true, 25 * 60 * MIN], ["is refused where the run was not paused", false, 0]]) {
  test(`a wake due days ago that its host brings ${what}`, { timeout: 300_000 }, async (t) => {
    const hook = await hookServer(t, (res) => (later ? res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ code: "wake_not_yet", wake: "keep", retry_after_s: 60 })) : res.writeHead(202).end()));
    const at = await hosting(t, { launchHook: { url: hook.url, secret: mintSecret() } });
    const run = await at.start("w1", paused ? ASK : "Say hello.");
    await at.is(run, paused ? "input_required" : "completed");
    if (paused) await at.pause(run);
    const wake = await at.wake(run, "trg_dayspast", -3 * 86_400_000, 30 * 86_400);
    const fired = async () => (await at.store.triggers.firings(wake))[0];
    await until(async () => (await at.tick(), await fired()), MIN, "the wake is due");
    if (paused) {
      await at.say(run, "Blue.");
      await at.is(run);
      await until(async () => (await at.tick(), hook.got.length), MIN, "its host is asked");
    }
    if (later) await at.tick(later);
    if (later || !paused) await until(async () => (await at.tick(), (await fired()).status === "skipped"), MIN, "its time is over");
    const { key } = await fired();
    const bring = () => at.api("POST", `/runs/${run}/messages`, { content: "Look again.", trigger_firing: { trigger_id: wake, firing_id: key } });
    if (later || !paused) {
      assert.equal((await bring()).status, 422);
      assert.equal((await at.read(run)).wake_missed?.reason, WAKE_KEPT_TOO_LONG);
      return assert.ok(!(await at.told(run)).includes("Look again."));
    }
    await until(async () => (await fired()).state.kind === "awaiting_host_delivery", MIN, "its host has it");
    for (const replayed of [null, "true"]) {
      const { status, body, headers } = await bring();
      assert.deepEqual([status, headers.get("idempotent-replayed")], [202, replayed], JSON.stringify(body));
    }
    await until(async () => (await at.told(run)).length === 3, MIN, "it is the run's next turn");
    assert.equal((await at.told(run)).filter((text) => text.includes("Look again.")).length, 1);
  });
}

for (const [who, query] of [["its host", "?by_host=true"], ["a person", ""]]) {
  test(`a stop by ${who} of a run paused at its question ${query ? "leaves its wake to that host, which is asked of it" : "ends its wake, and its host is not asked"}`, { timeout: 240_000 }, async (t) => {
    const hook = await hookServer(t, (res) => res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ code: "wake_not_yet", wake: "keep", retry_after_s: 900 })));
    const at = await hosting(t, { launchHook: { url: hook.url, secret: mintSecret() } });
    const run = await at.start("lead", ASK);
    await at.is(run, "input_required");
    await at.pause(run);
    const wake = await at.wake(run);
    assert.equal((await at.api("POST", `/runs/${run}/stop${query}`)).status, 200);
    const row = async () => (await at.store.triggers.get(wake)).disabled?.detail;
    assert.equal(await row(), query ? undefined : RUN_STOPPED);
    await at.tick(11 * MIN);
    if (query) await until(async () => (await at.tick(), hook.got.length > 0), MIN, "its host is asked");
    else for (let i = 0; i < 3; ++i) await at.tick();
    assert.equal(hook.got.length, query ? 1 : 0);
    assert.equal(await row(), query ? undefined : RUN_STOPPED);
  });
}

test("the keys a launch handed a run are gone after the pause, as after a stop, and the message that goes on hands them again", { timeout: 300_000 }, async (t) => {
  withEnv(t, {}, ["PARALLEL_API_KEY"]);
  const at = await hosting(t, { runKeys: true });
  const made = await at.api("POST", "/agents", agent("w2", { tools: ["ask_person", "web_search"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const keys = { PARALLEL_API_KEY: `key-${randomBytes(12).toString("hex")}` };
  const held = async (run) => Boolean((await at.store.runs.launch(run)).sealed);
  const stopped = async (run) => {
    assert.equal((await at.api("POST", `/runs/${run}/stop`)).body.stopped, true);
    await until(async () => (await at.row(run)).state === "stopped", MIN, `${run} has stopped`);
  };
  for (const [how, end] of [["pause", at.pause], ["stop", stopped]]) {
    const started = await at.api("POST", "/agents/w2/runs", { input: { content: ASK }, keys });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const run = started.body.run_id;
    await at.is(run, "input_required");
    assert.equal(await held(run), true, "kept while its question is open");
    await end(run);
    assert.equal(await held(run), false, `gone after the ${how}`);
    const sent = await at.api("POST", `/runs/${run}/messages`, { content: ASK, keys });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await until(async () => (await at.told(run)).length === 2 && (await at.read(run)).pending?.kind === "question", MIN, "it asks again");
    assert.equal(await held(run), true, `handed again after the ${how}`);
    await end(run);
    await at.say(run, "Blue.");
    await at.is(run);
    assert.equal(await held(run), false, `a message without them brings none back after the ${how}`);
  }
});

test("a paused run's question is answered as an open one: by its time and from its choices; an older question's answer is refused", { timeout: 300_000 }, async (t) => {
  const at = await hosting(t);
  const choose = calls([["ask_person", { questions: [{ question: "Which size?", options: [{ label: "Small" }, { label: "Large" }] }] }]]);
  const run = await at.start("w1", ASK);
  const send = (body) => at.api("POST", `/runs/${run}/messages`, body);
  const next = async (asked) => {
    await until(async () => { const { pending } = await at.read(run); return pending?.kind === "question" && pending.asked_at !== asked; }, MIN, "the next question");
    return at.pause(run);
  };
  let paused = await next();
  const first = paused.asked_at;
  const timed = await send({ content: choose, question_asked_at: first });
  assert.deepEqual([timed.status, timed.body.mode], [202, "answer"], JSON.stringify(timed.body));
  paused = await next(first);
  assert.deepEqual([paused.question, paused.questions?.length], ["Which size? [Small, Large]", 1]);
  const picked = [{ question: 0, picked: ["Large"] }];
  for (const older of [{ content: "Blue.", question_asked_at: first }, { answers: picked, question_asked_at: first }]) {
    const refused = await send(older);
    assert.deepEqual([refused.status, refused.body.error?.details?.reason, refused.body.error?.details?.question_asked_at], [412, "question_not_pending", paused.asked_at], JSON.stringify(refused.body));
  }
  const wrong = await send({ answers: [{ question: 0, picked: ["Huge"] }], question_asked_at: paused.asked_at });
  assert.equal(wrong.status, 422, JSON.stringify(wrong.body));
  assert.deepEqual((await at.read(run)).pending, paused, "still paused");
  const sent = await send({ answers: picked, question_asked_at: paused.asked_at });
  assert.deepEqual([sent.status, sent.body.mode], [202, "answer"], JSON.stringify(sent.body));
  await at.is(run);
  const told = await at.told(run);
  assert.ok(told.length === 3 && told[2].includes('Picked: "Large"'), JSON.stringify(told));
  assert.equal((await send({ answers: picked, question_asked_at: paused.asked_at })).status, 412, "answered once");
});

for (const [what, body] of [["with its question's time", (asked_at) => ({ content: "Blue.", question_asked_at: asked_at })], ["as an answer", () => ({ content: "Blue.", expect_mode: "answer" })], ["as it is", () => ({ content: "Blue." })]]) {
  test(`an answer sent ${what} to a paused run is its next turn, while the pause ends the turn too, and a pause after an answer stops nothing`, { timeout: 240_000 }, async (t) => {
    const at = await hosting(t);
    const runs = [await at.start("w1", ASK), await at.start("w1", ASK), await at.start("w1", ASK)];
    for (const run of runs) await at.is(run, "input_required");
    await at.pause(runs[2]);
    await at.server.stop();
    // No runner: a stop asked now stays untaken, and so does a message.
    const { api, store, stop: close } = await serve(t, { data: at.data, runner: false });
    const read = async (run) => (await api("GET", `/runs/${run}`)).body;
    const pause = async (run) => (await api("POST", `/runs/${run}/stop?pause=question`)).body.stopped;
    const [ending, answered, over] = runs;
    const { asked_at } = (await read(ending)).pending;
    assert.equal(await pause(ending), true);
    // Its runner has it, to end its turn.
    const claim = await store.claim(ending, "ends-it", { leaseMs: MIN });
    assert.deepEqual((await read(ending)).pending, { ...PAUSED, question: "Which colour?", asked_at });
    for (const [run, at_] of [[ending, asked_at], [answered, (await read(answered)).pending.asked_at], [over, (await read(over)).pending.asked_at]]) {
      const sent = await api("POST", `/runs/${run}/messages`, body(at_));
      assert.deepEqual([sent.status, sent.body.mode], [202, "answer"], JSON.stringify(sent.body));
      assert.equal(await pause(run), false, "a pause after the answer");
      assert.equal((await read(run)).status, "working");
    }
    await store.release(claim, { state: "parked" });
    await close();
    const again = await serve(t, { data: at.data, faux: FAUX_TEAM, childRuns: {} });
    for (const run of runs) {
      await follow(again.api, run, ["completed"], { deadlineMs: MIN });
      const told = (await again.api("GET", `/runs/${run}/timeline`)).body.rows.filter(isMessageRow).map((row) => row.text ?? row.summary);
      assert.deepEqual(told, [ASK, "Blue."]);
    }
  });
}

test("a pause sent again under its key answers as the first did, the run at work again since, and stops nothing", { timeout: 180_000 }, async (t) => {
  const at = await hosting(t);
  const run = await at.start("w1", ASK);
  await at.is(run, "input_required");
  const pause = async ({ api } = at) => {
    const { status, body } = await api("POST", `/runs/${run}/stop?pause=question`, undefined, { "idempotency-key": "pause-1" });
    return [status, body.stopped];
  };
  assert.deepEqual(await pause(), [200, true]);
  await until(async () => (await at.row(run)).state === "stopped", MIN, "paused");
  await at.say(run, calls([["wake", { action: "list" }]], `Hold until ${join(at.dir, "never")}.`));
  await follow(at.api, run, ["working"], { deadlineMs: MIN });
  assert.deepEqual(await pause(), [200, true]);
  assert.equal((await at.read(run)).status, "working");
  // The same after a restart that lost the kept answer: the stop's own row holds the key.
  const again = async (server) => {
    await server.stop();
    await rm(join(at.data, ".idempotency.json"), { force: true });
    const next = await serve(t, { data: at.data, runner: false });
    await next.store.replays?.forget(`run:${run}`);
    return next;
  };
  const next = await again(at.server);
  const stops = async ({ store }) => (await store.commands(run, 0)).filter(({ kind }) => kind === "stop").length;
  assert.deepEqual([await pause(next), await stops(next)], [[200, true], 1]);
  // Two days later the key asks anew, and a run at work is no run to pause.
  const later = await again(next);
  const real = Date.now;
  const days = t.mock.method(Date, "now", () => real() + 2 * 86_400_000);
  const asked = await pause(later);
  days.mock.restore();
  assert.deepEqual([asked, await stops(later)], [[200, false], 1]);
});

test("a message meant for a newer state is refused: a pause that names an older message than the run's newest stops nothing", { timeout: 180_000 }, async (t) => {
  const at = await hosting(t);
  const run = await at.start("w1", "Hello.");
  await at.is(run);
  await at.say(run, ASK);
  await at.is(run, "input_required");
  const late = await at.api("POST", `/runs/${run}/stop?pause=question&last_message_id=none`);
  assert.deepEqual([late.status, late.body.error?.details?.reason], [412, "newer_message"], JSON.stringify(late.body));
  assert.equal((await at.read(run)).pending.kind, "question");
});

/** A trigger on `server` that starts `w1` for each conversation and brings its next events to that run. */
async function threadOn({ api }) {
  const thread = await api("POST", "/triggers", { name: "thread", source: { kind: "webhook", conversation: true }, target: { kind: "start_run", agent_id: "w1", input: { content: ASK }, max_cost_usd: 0.5 } });
  assert.equal(thread.status, 201, JSON.stringify(thread.body));
  return thread.body;
}
/** An event of trigger `id`, sent to `server` as its sender signs it: its firing, once it is settled. */
async function event({ api, baseUrl }, { id, signing_secret: secret }, body) {
  const [text, now, message] = [JSON.stringify(body), Math.floor(Date.now() / 1000), `msg_${randomBytes(8).toString("hex")}`];
  const sent = await fetch(`${baseUrl}/hooks/${id}`, { method: "POST", body: text, headers: { "content-type": "application/json", "webhook-id": message, "webhook-timestamp": String(now), "webhook-signature": new Webhook(secret).sign(message, new Date(now * 1000), text) } });
  const { key } = await sent.json();
  return until(async () => {
    const { body: firing } = await api("GET", `/triggers/${id}/firings/${key}`);
    return firing.status !== "due" && { ...firing, key };
  }, MIN, "the event is settled");
}

test("an event of the conversation that is the run's person answers a paused question; another trigger's message does not", { timeout: 240_000 }, async (t) => {
  const at = await hosting(t);
  const thread = await threadOn(at);
  const { run_id: run } = await event(at.server, thread, { conversation: "C1", text: ASK });
  await at.is(run, "input_required");
  const pending = await at.pause(run);
  const other = await at.api("POST", "/triggers", { name: "other", source: { kind: "webhook" }, target: { kind: "message_run", run_id: run, input: { content: "From another." } } });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  const { status, reason } = await event(at.server, other.body, { text: "Green." });
  assert.deepEqual([status, reason], ["skipped", WAITS_ON_A_PERSON]);
  assert.deepEqual((await at.read(run)).pending, pending);
  assert.equal((await event(at.server, thread, { conversation: "C1", text: "Blue." })).status, "sent");
  await at.is(run);
  const told = await at.told(run);
  assert.ok(told.length === 2 && told[1].includes("Blue."), JSON.stringify(told));
});

for (const [verb, words] of [["stop", RUN_STOPPED], ["cancel", "This run was cancelled. Start a new run of the agent."]]) test(`a ${verb} that lands under a conversation's event to a paused run stands: the event opens nothing`, { timeout: 240_000 }, async (t) => {
  let between;
  const at = await hosting(t, { beforeSubmit: async () => {
    const run = between;
    between = undefined;
    await run?.();
  } });
  const thread = await threadOn(at);
  const { run_id: run } = await event(at.server, thread, { conversation: "C1", text: ASK });
  await at.is(run, "input_required");
  await at.pause(run);
  let ended;
  between = async () => { ended = await at.api("POST", `/runs/${run}/${verb}`); };
  const { status, reason } = await event(at.server, thread, { conversation: "C1", text: "Blue." });
  assert.ok(ended?.status < 300, JSON.stringify(ended?.body));
  assert.deepEqual([status, reason], ["skipped", words]);
  assert.deepEqual([(await at.row(run)).state, (await at.told(run)).filter((text) => text.includes("Blue."))], ["stopped", []]);
  assert.deepEqual((await at.store.commands(run, 0)).filter(({ kind }) => kind === "steer"), [], "its message is not kept either");
  const { status: now, pending } = await at.read(run);
  assert.deepEqual([now, pending ?? undefined], verb === "stop" ? ["input_required", { kind: "stopped" }] : ["cancelled", undefined]);
});

test("an event its host delivers as the answer to a paused run is that run's next turn once, its firing sent in the same write", { timeout: 240_000 }, async (t) => {
  const at = await hosting(t);
  const thread = await threadOn(at);
  const { run_id: run } = await event(at.server, thread, { conversation: "C1", text: ASK });
  await at.is(run, "input_required");
  await at.pause(run);
  await at.server.stop();
  const hook = await hookServer(t);
  const { api, baseUrl, store } = await serve(t, { data: at.data, runner: false, launchHook: { url: hook.url, secret: `whsec_${randomBytes(24).toString("base64")}` } });
  const { key } = await event({ api, baseUrl }, thread, { conversation: "C1", text: "Blue." });
  const { sent } = hook.got.at(-1);
  assert.deepEqual([sent.kind, sent.run_id, sent.firing_id], ["message", run, key]);
  const deliver = () => api("POST", `/runs/${run}/messages`, { content: sent.input.content, expect_mode: "answer", trigger_firing: { trigger_id: thread.id, firing_id: key } });
  for (const replayed of [null, "true"]) {
    const answer = await deliver();
    assert.deepEqual([answer.status, answer.body.message_id, answer.headers.get("idempotent-replayed")], [202, key, replayed], JSON.stringify(answer.body));
  }
  assert.equal((await store.commands(run, 0)).filter(({ kind }) => kind === "steer").length, 1);
});

test("a place one person shares is over with the pause: another's answer does not go on with it", { timeout: 240_000 }, async (t) => {
  const at = await hosting(t);
  const run = await at.start("w1", ASK);
  await at.is(run, "input_required");
  const time = Date.now();
  const given = { latitude: 52.52, longitude: 13.38, accuracy_m: 1000, at: new Date(time).toISOString(), live: true };
  for (const [key, value] of Object.entries(await liveRows(at.store, run, "ada", given, time))) if (value) await at.store.settings.put(key, value);
  assert.ok(await at.store.settings.get(liveKey(run)));
  await at.pause(run);
  assert.equal(await at.store.settings.get(liveKey(run)), undefined);
  await at.say(run, "Blue.");
  assert.equal(await at.store.settings.get(liveKey(run)), undefined);
  await at.is(run);
});

for (const [verb, end] of [["stop", (at, run) => at.api("POST", `/runs/${run}/stop`)], ["cancel", (at, run) => at.api("POST", `/runs/${run}/cancel`)]]) {
  test(`a ${verb} of a paused run ends it for good: its wakes rest, its workers end, and it says so`, { timeout: 300_000 }, async (t) => {
    const at = await hosting(t);
    const lead = await at.start("lead", "Hello.");
    await at.is(lead);
    const worker = await at.worker(lead, "a", "Hello.");
    await at.is(worker);
    await until(async () => (await at.tick(), (await at.told(lead)).some((text) => text.includes(worker))), MIN, "the lead heard of its end");
    await at.is(lead);
    await at.say(lead, ASK);
    await at.is(lead, "input_required");
    const paused = await at.pause(lead);
    // Its person writes to the worker, which goes to work again while its lead is paused.
    await at.say(worker, calls([["wake", { action: "list" }]], `Hold until ${join(at.dir, "never")}.`));
    await follow(at.api, worker, ["working"], { deadlineMs: MIN });
    const wake = await at.wake(lead);
    assert.deepEqual([(await at.read(worker)).status, (await at.read(lead)).pending], ["working", paused], "the pause ended no worker");
    const answer = await end(at, lead);
    assert.ok(answer.status < 300, JSON.stringify(answer.body));
    if (verb === "stop") assert.equal(answer.body.stopped, true, "a stop of a paused run stops something");
    await until(async () => (await at.row(worker)).state === "stopped", MIN, "its worker ended");
    const { enabled, nextAt } = await at.store.triggers.get(wake);
    assert.deepEqual([enabled, nextAt], [false, null], "its wake rests");
    const now = await at.read(lead);
    assert.deepEqual([now.status, now.pending ?? undefined], verb === "stop" ? ["input_required", { kind: "stopped" }] : ["cancelled", undefined]);
    assert.deepEqual((await at.read(worker)).pending, { kind: "stopped", by_team: true });
    // Paused again it stays as the person left it.
    assert.equal((await at.api("POST", `/runs/${lead}/stop?pause=question`)).body.stopped, false);
    assert.deepEqual((await at.read(lead)).pending ?? undefined, verb === "stop" ? { kind: "stopped" } : undefined);
  });
}

test("a worker its host paused at its question reads the same to its lead as one still awake: it asks, its lead's message waits, and it ends once it was answered", { timeout: 300_000 }, async (t) => {
  const at = await hosting(t);
  const lead = await at.start("lead", "Hello.");
  await at.is(lead);
  const [awake, asleep] = [await at.worker(lead, "awake", ASK), await at.worker(lead, "asleep", ASK)];
  for (const run of [awake, asleep]) await at.is(run, "input_required");
  // What it was told of `run` as that run's own news: that it waits for its person is said again beside another's.
  const news = async (run) => ((await at.told(lead)).join("\n").match(new RegExp(`Run ${run} [^.\n]*\\.`, "g")) ?? []).filter((line) => line !== `Run ${run} waits for its person.`);
  await until(async () => (await at.tick(), (await Promise.all([awake, asleep].map(news))).every((said) => said.length > 0)), MIN, "its lead hears that both ask");
  await at.pause(asleep);
  const seen = async (name) => {
    const { state } = await at.listed(lead, name);
    const read = await at.team(lead, { action: "read", name });
    return { state, read: read.state, sent: await at.team(lead, { action: "message", name, content: "A note." }) };
  };
  const [one, other] = [await seen("awake"), await seen("asleep")];
  assert.deepEqual(one, { state: "asks", read: "asks", sent: { sent: "awake" } });
  assert.deepEqual(other, { state: "asks", read: "asks", sent: { sent: "asleep" } });
  for (let n = 0; n < 3; n++) await at.tick();
  for (const run of [awake, asleep]) assert.equal((await at.told(run)).length, 1, "a lead's message answers no question");
  for (const run of [awake, asleep]) assert.deepEqual(await news(run), [`Run ${run} asks a question.`], "its lead heard that it asks, once, and of no stop");
  assert.equal((await at.store.triggers.get(teamWakeId(lead))).disabled, null, "its lead still waits for it");
  // Cancelled at its pause it has ended, and its lead waits for it no more.
  const gone = await at.worker(lead, "gone", ASK);
  await at.is(gone, "input_required");
  await at.pause(gone);
  assert.equal((await at.listed(lead, "gone")).state, "asks");
  assert.ok((await at.api("POST", `/runs/${gone}/cancel`)).status < 300);
  assert.equal((await at.listed(lead, "gone")).state, "ended: cancelled");
  assert.equal((await at.api("POST", `/runs/${gone}/stop?pause=question`)).body.stopped, false);
  // Stopped by its person it is no longer one that asks: its lead can't write to it, and hears that it ended.
  await at.pause(awake);
  assert.equal((await at.api("POST", `/runs/${awake}/stop`)).body.stopped, true);
  assert.match((await seen("awake")).sent, /This worker takes no messages from its team until its person writes to it\./);
  assert.notEqual((await at.listed(lead, "awake")).state, "asks");
  await until(async () => (await at.tick(), (await news(awake)).length > 1), MIN, "its lead hears of the stop");
  assert.deepEqual(await news(awake), [`Run ${awake} asks a question.`, `Run ${awake} waits: stopped.`]);
  await at.say(asleep, "Blue.");
  await until(async () => (await at.tick(), (await at.told(asleep)).some((text) => text.includes("A note."))), MIN, "then it reads the message");
  await until(async () => (await at.tick(), (await at.told(lead)).some((text) => text.includes(`Run ${asleep} ended: completed.`))), MIN, "and its lead hears of its end");
});

test("a worker of a paused lead works on, and its end is told after the answer, once", { timeout: 300_000 }, async (t) => {
  const at = await hosting(t);
  const lead = await at.start("lead", "Hello.");
  await at.is(lead);
  const worker = await at.worker(lead, "a", "Hello.");
  await at.is(worker);
  const ends = async () => (await at.told(lead)).join("\n").split(`Run ${worker} ended: completed.`).length - 1;
  await until(async () => (await at.tick(), (await ends()) === 1), MIN, "its lead heard of its first end");
  await at.is(lead);
  await at.say(lead, ASK);
  await at.is(lead, "input_required");
  const paused = await at.pause(lead);
  const before = (await at.told(lead)).length;
  await at.say(worker, "Once more.");
  await follow(at.api, worker, ["completed"], { deadlineMs: MIN, done: (rows) => rows.filter(isMessageRow).length === 2 });
  for (let n = 0; n < 4; n++) await at.tick();
  assert.deepEqual([(await at.told(lead)).length, (await at.read(lead)).pending], [before, paused], "nothing was started");
  await at.say(lead, "Blue.");
  await until(async () => (await at.tick(), (await ends()) === 2), MIN, "told after the answer");
  assert.equal((await at.told(lead))[before], "Blue.");
  for (let n = 0; n < 3; n++) await at.tick();
  assert.equal(await ends(), 2, "once");
});
