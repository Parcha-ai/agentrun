// A start may ask for the workspace's whole disk (RunCreate `one_file_system: "workspace"`). No computer mounts the disk
// itself yet, so a run that has it is written here, on its launch. What holds: who may send the field and what a start
// that sends it gets; a run that has the disk is woken by its clock and its workers alone, on both roads of triggers.ts
// (a launch hook's host, and the server's own delivery); and it shows and hands out its agent's files alone.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readLaunchBody } from "../dist/run-launch.js";
import { WAITS_ON_A_PERSON } from "../dist/runs-over-store.js";
import { RUN_STOPPED, WAKE_WAITS_OVER, wakeTarget } from "../dist/run-wakes.js";
import { wakeCall } from "../dist/runner/wake-rows.js";
import { signatureOf } from "../dist/standard-webhooks.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { teamWakeId } from "../dist/team-workers.js";
import { pullSource } from "../dist/wake-pull-request.js";
import { WAIT_ATTR, workerWaitsLine } from "../dist/wake-run.js";
import { sendPending } from "../dist/workspace/command-watch.js";
import { runFolder } from "../dist/workspace/paths.js";
import { hostedOn, MINUTE } from "./run-wake-host-support.mjs";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { agent, call, client, cookieOf, follow, scratch, serve, withEnv } from "./support.mjs";
import { made, until } from "./trigger-support.mjs";

const hosted = hostedOn(serverStoreOnTarget);
/** What a person reads of a wake from outside that a run with the whole disk is not handed, and what its agent reads
 *  beside the clock's wake that came due with it. */
const WAKE_OUTSIDE = "This run has the whole workspace's disk, so nothing from outside wakes it: only a time of the clock or news of its workers does. This wake is off.";
const WAKE_OUTSIDE_TOO = "A wake on something from outside came due too, and it is not told here: this run has the whole workspace's disk, so only a time of the clock or news of its workers wakes it. That wake is off.";
const input = { content: "Say hello." };
const WHOLE = { one_file_system: "workspace" };
const launchOf = async (store, runId) => readLaunchBody((await store.runs.launch(runId)).body);

/** Run `runId`'s launch written to say it has the whole disk, as a start will write it once a computer mounts it. */
async function giveWholeDisk(server, runId) {
  const db = await raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(server.data, "store.sqlite"));
  try {
    const { body } = await db.get("SELECT body FROM run_launch WHERE run_id = ?", runId);
    const launch = typeof body === "string" ? JSON.parse(body) : body;
    assert.equal((await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify({ ...launch, ...WHOLE }), runId)).changes, 1);
  } finally {
    await db.close();
  }
  assert.equal((await launchOf(server.store, runId)).oneFileSystem, "workspace");
}

/** What was handed to the run itself as a wake's or a trigger's message: its command rows, under their firing's key. Read
 *  there, not in a turn: no computer here mounts the disk, so a turn of such a run ends at its claim. */
const handed = async (at, run = at.run) => (await at.store().commands(run, 0)).filter((row) => row.body?.message_id?.startsWith("fir_")).map((row) => row.body.text);

// ---- The field on a start ----

async function starts(t, env = {}) {
  withEnv(t, env, ["AGENTRUN_ONE_FILE_SYSTEM"]);
  await serverStoreOnTarget();
  const server = await serve(t, { runner: false });
  await made(server.api, "plain");
  await made(server.api, "desk", { computer: { kind: "desktop", provider: "faux-desktop" } });
  await made(server.api, "hooked");
  assert.equal((await server.api("POST", "/triggers", { name: "in", source: { kind: "webhook" }, target: { kind: "start_run", agent_id: "hooked", input } })).status, 201);
  const count = async () => (await server.api("GET", "/runs")).body.runs.length;
  return { ...server, count };
}
const inline = { external: { source: "example", kind: "writer", id: "one", version: "1" }, definition: { name: "Writer", instructions: "Answer.", skills: [], tools: [] } };

test("a server token's start that would get the whole disk is refused in a sentence that names the computer, with and without a caller, and nothing is written", async (t) => {
  const { api, count } = await starts(t);
  for (const headers of [{}, { "AgentRun-Caller": "reader" }]) {
    for (const [path, extra, computer] of [["/agents/plain/runs", {}, "the runner, where this agent's runs work with no computer of their own,"], ["/agents/desk/runs", {}, "its computer (a faux-desktop desktop)"], ["/runs", inline, "the runner, where this agent's runs work with no computer of their own,"]]) {
      const refused = await api("POST", path, { ...extra, input, ...WHOLE }, headers);
      assert.equal(refused.status, 422, `${path}: ${JSON.stringify(refused.body)}`);
      assert.deepEqual(refused.body.error.fields.map(({ field, reason, message }) => [field, reason, message]), [["one_file_system", "not_allowed", `This run can't have the whole workspace's disk: ${computer} can't mount it.`]]);
    }
  }
  for (const value of ["agent", "disk", true, null]) {
    const wrong = await api("POST", "/agents/plain/runs", { input, one_file_system: value });
    assert.equal(wrong.status, 422, `${JSON.stringify(value)}: ${JSON.stringify(wrong.body)}`);
    assert.deepEqual(wrong.body.error.fields.map((one) => [one.field, one.reason]), [["one_file_system", "not_an_option"]]);
  }
  assert.equal(await count(), 0);
  assert.equal((await api("GET", "/capabilities")).body.features.whole_disk, false);
});

test("a run that somebody outside can reach, sent the field, starts with its agent's folder alone and its read says so", async (t) => {
  const { api, store } = await starts(t);
  for (const headers of [{}, { "AgentRun-Caller": "reader" }]) {
    const began = await api("POST", "/agents/hooked/runs", { input, ...WHOLE }, headers);
    assert.equal(began.status, 202, JSON.stringify(began.body));
    assert.equal((await launchOf(store, began.body.run_id)).oneFileSystem, "agent");
    assert.equal((await api("GET", `/runs/${began.body.run_id}`)).body.one_file_system, "agent");
  }
});

test("an agent whose trigger row can't be read, sent the field, starts with its agent's folder alone and its read says so", async (t) => {
  const server = await starts(t);
  const { api, store } = server;
  // A source of a kind a later version wrote, and one that names no kind at all.
  for (const [agentId, source] of [["later", '{"kind":"from-a-later-version"}'], ["damaged", "{}"]]) {
    await made(api, agentId);
    const set = await api("POST", "/triggers", { name: "on", source: { kind: "schedule", every_s: 3_600 }, target: { kind: "start_run", agent_id: agentId, input } });
    assert.equal(set.status, 201, JSON.stringify(set.body));
    const db = await raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(server.data, "store.sqlite"));
    try {
      assert.equal((await db.run("UPDATE triggers SET source = ? WHERE id = ?", source, set.body.id)).changes, 1);
    } finally {
      await db.close();
    }
    const began = await api("POST", `/agents/${agentId}/runs`, { input, ...WHOLE });
    assert.equal(began.status, 202, JSON.stringify(began.body));
    assert.equal((await launchOf(store, began.body.run_id)).oneFileSystem, "agent");
    assert.equal((await api("GET", `/runs/${began.body.run_id}`)).body.one_file_system, "agent");
  }
});

test("a start that does not send the field never has the whole disk: the agent's folder where the server gives it, else the run's own", async (t) => {
  for (const [env, expected] of [[{ AGENTRUN_ONE_FILE_SYSTEM: "1" }, "agent"], [{}, undefined]]) {
    await t.test(`AGENTRUN_ONE_FILE_SYSTEM ${env.AGENTRUN_ONE_FILE_SYSTEM ?? "unset"}`, async (t) => {
      const { api, store } = await starts(t, env);
      const began = await api("POST", "/agents/plain/runs", { input });
      assert.equal(began.status, 202, JSON.stringify(began.body));
      assert.equal((await launchOf(store, began.body.run_id)).oneFileSystem, expected);
      // The switch has nothing to do with "workspace": asking for it is refused all the same.
      assert.equal((await api("POST", "/agents/plain/runs", { input, ...WHOLE })).status, 422);
    });
  }
});

test("a person's console session and a workspace's key are refused the field 403 by name on both routes, and nothing starts", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  await serverStoreOnTarget();
  const server = await serve(t, { accounts: true, openSetup: true, runner: false });
  const origin = `http://127.0.0.1:${server.port}`;
  const setup = await call(server.port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } });
  const person = { origin, cookie: cookieOf(setup) };
  const session = client(server.baseUrl, null);
  const key = await session("POST", "/settings/api-keys", { name: "member" }, person);
  assert.equal(key.status, 201);
  await made(server.api, "plain");
  for (const auth of [person, { authorization: `Bearer ${key.body.api_key}` }]) {
    for (const [path, extra] of [["/agents/plain/runs", {}], ["/runs", inline]]) {
      // A value that is no option is refused the same: who may send the field is checked first.
      for (const value of ["workspace", "agent"]) {
        const refused = await session("POST", path, { ...extra, input, one_file_system: value }, auth);
        assert.equal(refused.status, 403, JSON.stringify(refused.body));
        assert.deepEqual([refused.body.error.code, refused.body.error.details], ["forbidden", { reason: "server_token_only", field: "one_file_system" }]);
        assert.equal(refused.body.error.message, `Only a server token can set one_file_system: "workspace" gives a run the whole workspace's disk, every agent's files on it. Send the start without one_file_system.`);
      }
    }
  }
  assert.equal((await server.api("GET", "/runs")).body.runs.length, 0);
});

// ---- Wakes ----

const pull = { repository: "example/widgets", number: 7 };
const roads = [["a launch hook's host", {}], ["the server's own delivery", { launchHook: undefined }]];

/** A wake on something from outside that is on record for the run, due at `due`. */
async function outsideWake(at, id, due, source = pullSource(pull)) {
  await at.store().triggers.create({ id, agentId: "chat", name: `wake ${id}`, enabled: true, source, nextAt: null, catchupWindowS: 3_600, target: wakeTarget(at.run, { by: "run", reason: "Look at the review." }) });
  const key = `fir_${randomBytes(16).toString("hex")}`;
  await at.store().triggers.record(id, [{ key, by: source.kind, nominalAt: at.clock.now(), status: "due", payload: "OUTSIDE-NEWS" }]);
  await at.store().triggers.settle(id, key, { retryAt: due });
  return key;
}

/** A webhook trigger that messages `run`, set while it may be: `event` delivers it one event, `fired` its firings. */
async function messaging(at, run, name = "in") {
  const set = await at.api("POST", "/triggers", { name, source: { kind: "webhook" }, target: { kind: "message_run", run_id: run, input: { content: "A note came." } } });
  assert.equal(set.status, 201, JSON.stringify(set.body));
  const event = async (id) => {
    const body = JSON.stringify({ note: id });
    // A delivery's stamp is judged by the machine's clock, not the one the rows move.
    const stamp = String(Math.floor(Date.now() / 1000));
    const answer = await fetch(new URL(`/v2/hooks/${set.body.id}`, at.server().baseUrl), { method: "POST", body, headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": stamp, "webhook-signature": signatureOf(set.body.signing_secret, id, stamp, body) } });
    assert.equal(answer.status, 202);
  };
  return { event, fired: async () => (await at.api("GET", `/triggers/${set.body.id}/firings`)).body.firings };
}

/** A new run of `chat` whose turn is held at work: no computer here mounts the disk, so it gets there first. */
async function atWork(t, at) {
  const gate = join(await scratch(t), "gate");
  const began = await at.api("POST", "/agents/chat/runs", { input: { content: `Hold the answer until ${gate}.` }, max_cost_usd: 1 });
  assert.equal(began.status, 202, JSON.stringify(began.body));
  await follow(at.server().api, began.body.run_id, ["working"]);
  return { run: began.body.run_id, release: () => writeFile(gate, "") };
}
const runs = async (at) => (await at.api("GET", "/runs")).body.runs.length;

const fixture = (name) => new URL(`./fixtures/${name}.mjs`, import.meta.url).pathname;
/** A new run of a new agent that has `tools`, once its turn has ended on what it waits for. */
async function waiting(at, content, tools, cap = 1) {
  await made(at.server().api, "waits", { tools });
  const began = await at.api("POST", "/agents/waits/runs", { input: { content }, max_cost_usd: cap });
  assert.equal(began.status, 202, JSON.stringify(began.body));
  await follow(at.server().api, began.body.run_id, ["input_required"]);
  return began.body.run_id;
}
/** Each state a run waits on its person in: what its server needs, and how it gets there. */
const waits = [
  ["on a person's answer", {}, (at) => waiting(at, "Pick a region.", ["ask_person"])],
  ["on an approval", { faux: fixture("faux-gate"), fauxWeb: fixture("faux-gate-web"), accounts: true, openSetup: true }, async (at) => {
    assert.equal((await at.api("PUT", "/settings/tools", { web_fetch: { permission: "ask" } })).status, 200);
    return waiting(at, "Fetch http://public.example/ once.", ["web_fetch"]);
  }],
  // Priced so that the cap cannot pay for one request: the run pauses at once.
  ["at its spending cap", { faux: fixture("faux-output-priced") }, (at) => waiting(at, "Write one.md", [], 0.05)],
  ["paused by its host", {}, async (at) => {
    const run = await waiting(at, "Pick a region.", ["ask_person"]);
    assert.equal((await at.api("POST", `/runs/${run}/stop?pause=question`)).body.stopped, true);
    await until(async () => (await at.store().runs.get(run)).state === "stopped", 10_000, "paused");
    return run;
  }],
];

for (const [road, options] of roads) {
  const byHost = !("launchHook" in options);

  test(`${road}: a wake from outside on record, due with a clock's, is left out, and the clock's says so once`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t, options);
    await giveWholeDisk(at.server(), at.run);
    const due = at.clock.now() + MINUTE;
    await at.wake("clock", { due });
    await outsideWake(at, "pull", due);
    await outsideWake(at, "later", due, { kind: "from-a-later-version" });
    await at.on(due, byHost ? 1 : undefined);
    let text;
    if (byHost) {
      assert.equal(at.hands().length, 1);
      text = at.hands()[0].input.content;
      assert.equal((await at.deliver(at.hands()[0])).status, 202);
    } else {
      await until(async () => (await handed(at)).length > 0, 10_000, "the wake's message");
      [text] = await handed(at);
    }
    assert.match(text, /\(Wake clock, set for /);
    assert.doesNotMatch(text, /OUTSIDE-NEWS|Look at the review|\(Wake pull|\(Wake later/);
    assert.equal(text.split(WAKE_OUTSIDE_TOO).length, 2, text);
    for (const id of ["pull", "later"]) {
      await until(async () => (await at.fired(id))[0].status === "skipped", 10_000, `${id} is put to rest`);
      assert.equal((await at.fired(id))[0].reason, WAKE_OUTSIDE);
      const row = await at.row(id);
      assert.deepEqual([row.enabled, row.disabled.reason, row.disabled.detail], [false, "wake_rests", WAKE_OUTSIDE]);
    }
    await at.on(due + MINUTE);
    assert.equal(byHost ? at.hands().length : (await handed(at)).length, 1);
  });

  test(`${road}: a wake from outside alone hands over nothing, and the run says it`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t, options);
    await giveWholeDisk(at.server(), at.run);
    const due = at.clock.now() + MINUTE;
    await outsideWake(at, "pull", due);
    await at.on(due);
    await until(async () => (await at.fired("pull"))[0].status === "skipped", 10_000, "put to rest");
    if (byHost) assert.deepEqual(at.hands(), []);
    const read = (await at.api("GET", `/runs/${at.run}`)).body;
    assert.deepEqual([read.status, read.wake_missed?.reason, read.wake], ["completed", WAKE_OUTSIDE, undefined]);
    assert.deepEqual(await handed(at), []);
  });

  test(`${road}: a message from outside that comes anyway opens a run of its own with the agent's folder alone`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t, options);
    // On record before the run had the disk, as nothing can be set on it from outside after.
    const { event, fired } = await messaging(at, at.run);
    await giveWholeDisk(at.server(), at.run);
    // Two at once: neither waits on the other's run, nor is skipped for it.
    for (const id of ["evt-1", "evt-2"]) await event(id);
    if (byHost) {
      await until(() => at.hook.got.length >= 2, 10_000, "both handed");
      for (const sent of at.hands()) {
        // A start, not a message: no run is named.
        assert.deepEqual([sent.agent_id, sent.run_id], ["chat", undefined]);
        const began = await at.api("POST", "/agents/chat/runs", { input: sent.input, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id }, ...WHOLE });
        assert.equal(began.status, 202, JSON.stringify(began.body));
      }
    }
    await until(async () => (await fired()).length === 2 && (await fired()).every((one) => one.status === "started"), 30_000, "both started");
    const runs = (await fired()).map((one) => one.run_id);
    assert.equal(new Set([...runs, at.run]).size, 3);
    for (const run of runs) assert.notEqual((await launchOf(at.server().store, run)).oneFileSystem, "workspace");
    if (byHost) for (const run of runs) assert.equal((await launchOf(at.server().store, run)).oneFileSystem, "agent");
    assert.deepEqual(await handed(at), []);
  });

  test(`${road}: a wake from outside due with a team's wake that has nothing left to tell is put to rest in its own words`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t, options);
    await giveWholeDisk(at.server(), at.run);
    const due = at.clock.now() + MINUTE;
    const id = teamWakeId(at.run);
    await at.store().triggers.create({ id, agentId: "chat", name: "wake team", enabled: true, source: { kind: "run", run: "any" }, nextAt: null, catchupWindowS: 3_600, target: wakeTarget(at.run, { by: "run", reason: "Your workers' news." }) });
    // Its news is a wait alone, and no worker waits any more.
    const key = `fir_${randomBytes(16).toString("hex")}`;
    await at.store().triggers.record(id, [{ key, by: "run", nominalAt: at.clock.now(), status: "due", payload: workerWaitsLine("helper", "question"), attrs: { [WAIT_ATTR]: "question:1" } }]);
    await at.store().triggers.settle(id, key, { retryAt: due });
    await outsideWake(at, "pull", due);
    await at.on(due);
    await until(async () => (await at.fired(id))[0].status === "skipped" && (await at.fired("pull"))[0].status === "skipped", 10_000, "both are over");
    assert.equal((await at.fired(id))[0].reason, WAKE_WAITS_OVER);
    assert.equal((await at.fired("pull"))[0].reason, WAKE_OUTSIDE);
    const row = await at.row("pull");
    assert.deepEqual([row.enabled, row.disabled?.reason, row.disabled?.detail], [false, "wake_rests", WAKE_OUTSIDE]);
    if (byHost) assert.deepEqual(at.hands(), []);
    assert.deepEqual(await handed(at), []);
  });

  for (const [state, more, reach] of waits) {
    test(`${road}: an event for a run with the whole disk that waits ${state} is skipped in an ordinary run's words, and opens nothing`, { timeout: 120_000 }, async (t) => {
      const at = await hosted(t, { ...options, ...more });
      const run = await reach(at);
      const { event, fired } = await messaging(at, run);
      const over = async (n) => until(async () => (await fired()).length === n && (await fired()).every((one) => one.status === "skipped"), 30_000, `${n} skipped`);
      // The same run without the disk first. Its host is handed that message, and the delivery is refused.
      await event("evt-ordinary");
      if (byHost) {
        await until(async () => at.hands().length === 1 && (await fired())[0]?.status === "sent", 10_000, "handed and taken");
        await at.deliver(at.hands()[0]);
      }
      await over(1);
      await giveWholeDisk(at.server(), run);
      const [before, hands] = [await runs(at), at.hands().length];
      await event("evt-whole");
      await over(2);
      assert.deepEqual((await fired()).map((one) => [one.status, one.reason]), [["skipped", WAITS_ON_A_PERSON], ["skipped", WAITS_ON_A_PERSON]]);
      assert.equal(await runs(at), before);
      assert.equal(at.hands().length, hands);
      assert.deepEqual(await handed(at, run), []);
    });
  }

  // A deleted run keeps its row and loses its launch, which is what said it had the disk: its events go as any run's do.
  test(`${road}: an event for a deleted run that had the whole disk ends as one for any deleted run does, and opens nothing`, { timeout: 120_000 }, async (t) => {
    const at = await hosted(t, options);
    const other = await at.api("POST", "/agents/chat/runs", { input, max_cost_usd: 1 });
    await follow(at.server().api, other.body.run_id, ["completed"]);
    const both = [await messaging(at, other.body.run_id), await messaging(at, at.run, "also")];
    await giveWholeDisk(at.server(), at.run);
    for (const run of [other.body.run_id, at.run]) assert.equal((await at.api("DELETE", `/runs/${run}`)).status, 204);
    const before = await runs(at);
    const ends = [];
    for (const [n, { event, fired }] of both.entries()) {
      await event(`evt-${n}`);
      await until(async () => (await fired())[0] && (await fired())[0].status !== "due", 30_000, "over");
      const [one] = await fired();
      ends.push([one.status, one.reason, one.error?.code]);
    }
    assert.deepEqual(ends[1], ends[0]);
    assert.equal(await runs(at), before);
    assert.deepEqual(at.hands().map((sent) => sent.kind), byHost ? ["message", "message"] : []);
  });

  for (const [how, what] of [["stop", "a person stopped"], ["cancel", "was cancelled"], ["archive", "is archived"]]) {
    test(`${road}: events for a run with the whole disk that ${what} are skipped, and open nothing`, { timeout: 120_000 }, async (t) => {
      const at = await hosted(t, options);
      // An archive takes a run at rest; a stop and a cancel one at work.
      const held = how === "archive" ? { run: at.run, release: async () => {} } : await atWork(t, at);
      const { event, fired } = await messaging(at, held.run);
      const asked = await at.api("POST", `/runs/${held.run}/${how}`);
      assert.ok(asked.status < 300, JSON.stringify(asked.body));
      await held.release();
      if (how === "stop") await until(async () => (await at.api("GET", `/runs/${held.run}`)).body.state === "idle", 30_000, "the stop's end is written");
      await giveWholeDisk(at.server(), held.run);
      const words = how === "archive" ? `This run is archived, so it takes no message: unarchive it (POST /runs/${held.run}/unarchive) to go on, or start a new run of the agent.` : RUN_STOPPED;
      const before = await runs(at);
      for (const id of ["evt-1", "evt-2"]) await event(id);
      await until(async () => (await fired()).length === 2 && (await fired()).every((one) => one.status === "skipped"), 30_000, "both skipped");
      assert.deepEqual((await fired()).map((one) => [one.status, one.reason, one.run_id]), [["skipped", words, null], ["skipped", words, null]]);
      assert.equal(await runs(at), before);
      if (byHost) assert.deepEqual(at.hands(), []);
      assert.deepEqual(await handed(at, held.run), []);
    });
  }
}

// Behind a launch hook a trigger's message opens no completed run again: the server's own delivery does.
test("an idle run, which an ordinary run's event opens again, opens a run of its own for an event once it has the whole disk", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t, { launchHook: undefined });
  const { event, fired } = await messaging(at, at.run);
  await event("evt-ordinary");
  await until(async () => (await fired())[0]?.status === "sent", 10_000, "sent to the run");
  await follow(at.server().api, at.run, ["completed"], { done: (rows) => rows.filter(isMessageRow).length >= 2 });
  await giveWholeDisk(at.server(), at.run);
  const before = await runs(at);
  await event("evt-whole");
  await until(async () => (await fired()).some((one) => one.status === "started"), 30_000, "started");
  assert.notEqual((await fired()).find((one) => one.status === "started").run_id, at.run);
  assert.equal(await runs(at), before + 1);
  assert.equal((await handed(at)).length, 1);
});

test("a run with the whole disk takes a clock's wake and refuses one from outside as its tool sets it; a run without takes both", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await at.store().triggerSettings.put({ adapter: "github", scope: "server", field: "webhook_secret", sealed: "not-read-here" });
  const set = async (args, call) => {
    const answer = await wakeCall(at.store(), { runId: at.run, agentId: "chat", labels: {} }, { action: "set", reason: "Look again.", ...args }, call, at.clock.now());
    return { refused: answer.isError === true, words: answer.output.map((one) => one.text).join("") };
  };
  assert.equal((await set({ pull_request: pull }, "before")).refused, false);
  await giveWholeDisk(at.server(), at.run);
  const refused = await set({ pull_request: { ...pull, number: 8 } }, "outside");
  assert.deepEqual(refused, { refused: true, words: "wake: this run has the whole workspace's disk, so nothing from outside may wake it. Set a time instead (in_s, at, every_s or cron), and look then." });
  assert.equal((await set({ in_s: 3_600 }, "clock")).refused, false);
  assert.equal((await at.store().triggers.list("chat")).length, 2);
});

test("a wake from outside set through the API is refused by the same rule, as it is made, aimed and turned on", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const message = { kind: "message_run", run_id: at.run, input: { content: "Wake." } };
  const webhook = { name: "hook", source: { kind: "webhook" }, target: message };
  const onRecord = await at.api("POST", "/triggers", { ...webhook, name: "before" });
  assert.equal(onRecord.status, 201, JSON.stringify(onRecord.body));
  assert.equal((await at.api("PATCH", `/triggers/${onRecord.body.id}`, { enabled: false })).status, 200);
  const elsewhere = await at.api("POST", "/triggers", { name: "starts", source: { kind: "webhook" }, target: { kind: "start_run", agent_id: "chat", input: { content: "Go." } } });
  assert.equal(elsewhere.status, 201);
  await giveWholeDisk(at.server(), at.run);
  const words = `Run ${at.run} has the whole workspace's disk, so nothing from outside may wake or message it: only a clock's trigger (source.kind "schedule") can. Use a schedule, or have this trigger start a run of the agent (target.kind "start_run").`;
  const refused = async (answer) => {
    assert.equal(answer.status, 422, JSON.stringify(answer.body));
    assert.deepEqual(answer.body.error.fields.map(({ field, reason, message }) => [field, reason, message]), [["target.run_id", "not_allowed", words]]);
  };
  await refused(await at.api("POST", "/triggers", webhook));
  await refused(await at.api("POST", "/triggers", { ...webhook, enabled: false }));
  await refused(await at.api("PATCH", `/triggers/${elsewhere.body.id}`, { target: message }));
  await refused(await at.api("PATCH", `/triggers/${onRecord.body.id}`, { enabled: true }));
  // Renaming or turning off sets nothing.
  assert.equal((await at.api("PATCH", `/triggers/${onRecord.body.id}`, { name: "kept", enabled: false })).status, 200);
  const clock = await at.api("POST", "/triggers", { name: "clock", source: { kind: "schedule", every_s: 3_600 }, target: message });
  assert.equal(clock.status, 201, JSON.stringify(clock.body));
});

test("a run a person stops between a hand and its host's start: the start is refused, the event skipped, and nothing opens", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  const held = await atWork(t, at);
  const { event, fired } = await messaging(at, held.run);
  await giveWholeDisk(at.server(), held.run);
  await event("evt-1");
  await until(async () => at.hands().length === 1 && (await fired())[0]?.status === "sent", 10_000, "handed and taken");
  assert.equal((await at.api("POST", `/runs/${held.run}/stop`)).body.stopped, true);
  await held.release();
  const before = await runs(at);
  const [sent] = at.hands();
  const answer = await at.api("POST", "/agents/chat/runs", { input: sent.input, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.error.fields.map(({ reason, message }) => [reason, message]), [["not_due", `Firing ${sent.firing_id} starts no run. ${RUN_STOPPED}`]]);
  assert.deepEqual((await fired()).map((one) => [one.status, one.reason]), [["skipped", RUN_STOPPED]]);
  assert.equal(await runs(at), before);
});

test("its host can't deliver a wake from outside to a run with the whole disk", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await giveWholeDisk(at.server(), at.run);
  const key = await outsideWake(at, "pull", at.clock.now() + 60 * MINUTE);
  const answer = await at.api("POST", `/runs/${at.run}/messages`, { content: "OUTSIDE-NEWS", trigger_firing: { trigger_id: "pull", firing_id: key } });
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.match(answer.body.error.fields[0].message, new RegExp(WAKE_OUTSIDE.replace(/[.]/g, "\\.")));
  assert.deepEqual(await handed(at), []);
});

test("a background command's news still wakes a run with the whole disk", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await giveWholeDisk(at.server(), at.run);
  const run = await at.store().runs.get(at.run);
  await sendPending(at.store(), at.run, { started: run.startedAt, commands: { pending: { keys: ["1@100"], reason: "COMMAND-ENDED" } } }, at.clock.now());
  await at.on(at.clock.now() + MINUTE, 1);
  assert.equal(at.hands().length, 1);
  assert.match(at.hands()[0].input.content, /COMMAND-ENDED/);
});

test("a team's news still wakes a lead with the whole disk", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t);
  await giveWholeDisk(at.server(), at.run);
  const id = teamWakeId(at.run);
  const due = at.clock.now() + MINUTE;
  await at.store().triggers.create({ id, agentId: "chat", name: "wake team", enabled: true, source: { kind: "run", run: "any" }, nextAt: null, catchupWindowS: 3_600, target: wakeTarget(at.run, { by: "run", reason: "Your workers' news." }) });
  const key = `fir_${randomBytes(16).toString("hex")}`;
  await at.store().triggers.record(id, [{ key, by: "run", nominalAt: at.clock.now(), status: "due", payload: "Run r-worker completed." }]);
  await at.store().triggers.settle(id, key, { retryAt: due });
  await at.on(due, 1);
  assert.equal(at.hands().length, 1);
  assert.match(at.hands()[0].input.content, /Run r-worker completed\./);
});

// ---- What it shows and hands out ----

test("a run with the whole disk shows and hands out its agent's files alone, in its page, a file read and a download, shared or not, and refuses a path beside the folder", { timeout: 120_000 }, async (t) => {
  await serverStoreOnTarget();
  const server = await serve(t, {});
  await made(server.api, "one");
  await made(server.api, "two");
  const begin = async (id) => {
    const began = await server.api("POST", `/agents/${id}/runs`, { input });
    assert.equal(began.status, 202, JSON.stringify(began.body));
    await follow(server.api, began.body.run_id, ["completed"]);
    return began.body.run_id;
  };
  const [mine, other] = [await begin("one"), await begin("two")];
  await giveWholeDisk(server, mine);
  const folder = runFolder(server.data, "one", mine), theirs = runFolder(server.data, "two", other);
  const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  put(join(folder, "report.md"), "MINE");
  put(join(theirs, "secret.md"), "THEIRS");
  put(join(server.data, "desk", "shared.md"), "THEIRS-DESK");
  symlinkSync(join(theirs, "secret.md"), join(folder, "link.md"));
  symlinkSync(theirs, join(folder, "linked"));

  assert.deepEqual((await server.api("GET", `/runs/${mine}/files`)).body.files.map((file) => file.path), ["inputs/message.md", "report.md"]);
  const page = await server.api("GET", `/runs/${mine}`);
  assert.equal(page.body.one_file_system, "workspace");
  const get = async (path) => {
    const answer = await fetch(new URL(`/v2/runs/${mine}/files/${path}`, server.baseUrl), { headers: { authorization: `Bearer ${server.token}` } });
    return { status: answer.status, text: await answer.text(), disposition: answer.headers.get("content-disposition") };
  };
  assert.deepEqual([(await get("report.md")).status, (await get("report.md")).text], [200, "MINE"]);
  const download = await get("report.md?download=1");
  assert.deepEqual([download.status, download.text, /^attachment/.test(download.disposition)], [200, "MINE", true]);
  const beside = ["link.md", "linked/secret.md", "..%2F..%2F..%2F..%2Ftwo%2Fruns%2F" + other + "%2Fwork%2Fsecret.md", "%2E%2E/%2E%2E/%2E%2E/%2E%2E/two/runs/" + other + "/work/secret.md", "%2Fworkspace%2Fdesk%2Fshared.md", "../../../../desk/shared.md"];
  for (const path of beside.flatMap((path) => [path, `${path}?download=1`, `${path}?cut=run`])) {
    const answer = await get(path);
    assert.ok(answer.status >= 400, `${path}: ${answer.status} ${answer.text}`);
    assert.doesNotMatch(answer.text, /THEIRS/, path);
  }
  // Shared: the run's export is what a share posts.
  const shared = await server.api("GET", `/runs/${mine}/export`);
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  const bundle = JSON.stringify(shared.body);
  assert.match(bundle, /report\.md/);
  assert.doesNotMatch(bundle, /THEIRS|secret\.md|shared\.md|link\.md/);
});
