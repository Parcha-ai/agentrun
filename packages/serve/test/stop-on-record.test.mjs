// What stands on a run's record as a person stops a turn at work (runner/adapter-loop.ts): the stop at once, however long the
// turn's command runs on, whether its runner goes on, closes or loses the run, and a message that is on the record as its
// runner closes, taken with its row (runner/loop.ts). On Claude Code and Codex, with the sessions, the model and the runners
// of stop-right-after-a-message.test.mjs (stop-after-message-support.mjs).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Harness } from "@earendil-works/pi-durable";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { dueWake } from "./goes-on-support.mjs";
import { quickClock } from "./trigger-support.mjs";
import { launchBody } from "../dist/run-launch.js";
import { HELD_FOR_CLIENTS, KINDS } from "../dist/runner/journal-kinds.js";
import { Gate } from "../dist/runner/loop.js";
import { runFolder } from "../dist/workspace/index.js";
// Named so the Postgres job runs this file too (scripts/test-pg-files.mjs).
import {} from "./store-target.mjs";
import { scratch } from "./support.mjs";
import { AS_CODEX, claude, heldIn, lost, lostAt, modelFor, onRunners, pause, settledOnce, storeOf, SUBJECTS, talking, until, wordsIn } from "./stop-after-message-support.mjs";

/** The run's runner closes while the row of `words` is being written; the close ends once the row is in. Fulfilled as the row
 *  waits. */
const heldUntilLetGo = (t, words) => {
  const [waits, letsGo, landed] = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const { open } = Harness;
  t.mock.method(Harness, "open", async function (...args) {
    const harness = await open.apply(this, args);
    const commit = harness.commit.bind(harness);
    t.mock.method(harness, "commit", async (work, ...rest) => {
      let mine = false;
      try {
        return await commit(async (tx, ...more) => {
          const append = tx.appendEntry;
          tx.appendEntry = function (...entry) {
            mine ||= entry.some((one) => one?.kind === KINDS.message && one.data?.role === "person" && one.data.text === words);
            return append.apply(this, entry);
          };
          const done = await work(tx, ...more);
          if (mine) waits.resolve();
          if (mine) await letsGo.promise;
          return done;
        }, ...rest);
      } finally {
        if (mine) landed.resolve();
      }
    });
    return harness;
  });
  const { through } = Gate.prototype;
  t.mock.method(Gate.prototype, "through", function (write, ...rest) {
    return through.call(this, async () => {
      letsGo.resolve();
      const done = await write();
      await landed.promise;
      return done;
    }, ...rest);
  });
  return waits.promise;
};

for (const [name, more] of [["Codex", AS_CODEX], ["Claude Code", {}]]) test(`${name}: a message is taken with its row as its runner closes: the next runner asks the model with it once, and it is answered once`, { timeout: 300_000, skip: SUBJECTS["Claude Code"].skip }, async (t) => {
  const waits = heldUntilLetGo(t, "say 3");
  // Codex's model is asked with "say 3" on the next runner alone: a stop takes along a message that its turn was asked with.
  const asks = join(await scratch(t), "asks");
  const [subject, runner] = [SUBJECTS[name], { childRuns: undefined, runnerTiming: { drainMs: 0 } }];
  // The kept message's turn sets a wake, on the next runner. A run here pauses soon after its turn.
  const sets = (body) => (wordsIn(body).at(-1) === "say 3" && !/"(tool_result|function_call_output)"/.test(JSON.stringify((body.messages ?? body.input).at(-1))) ? body.tools?.map((tool) => tool.name).find((tool) => /(^|__)wake$/.test(tool ?? "")) : undefined);
  const on = onRunners(t, {
    ...subject,
    agent: { ...subject.agent, tools: ["wake"] },
    model: (t) => modelFor(t, undefined, { call: ({ body }) => (sets(body) ? { name: sets(body), id: "call_wake", input: { action: "set", reason: "Look again.", in_s: 36_000 } } : undefined) }),
    env: async (...given) => {
      const env = await subject.env(...given);
      return { ...env, AGENTRUN_RUN_WAKES: "1", AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, ...JSON.parse(env.AGENTRUN_SERVE_CODEX_STANDIN ?? "{}"), attachGraceMs: 5_000, attachIdleMs: 500 }) };
    },
  }, { ...more, FAKE_CODEX_ASKS: asks }, runner);
  const talk = await talking(t, on.subject, { runner: false, triggerClock: quickClock });
  await talk.begins("drop 2");
  assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
  const posted = await talk.posted();
  void talk.stop().catch(() => {});
  const done = { row: false, close: false };
  void waits.then(() => { done.row = true; });
  await until(() => done.row, "the row of say 3 being written", 60_000);
  void on.closes().then(() => { done.close = true; });
  await until(() => done.close, "the first runner closed", 60_000);
  t.mock.restoreAll();
  const { takenAt } = (await talk.server.store.commands(talk.id, 0)).find(({ body }) => body?.text === "say 3");
  assert.deepEqual([takenAt !== null, (await talk.texts("user_message")).filter((text) => text.includes("say 3")).length, await talk.posted()], [true, 1, posted], "on the record, taken, and the model not asked");
  delete runner.childRuns;
  await writeFile(asks, "");
  await on.next();
  await talk.over("say 3");
  // Its turn is two requests: the wake it sets, and the answer.
  assert.deepEqual([await talk.asked(), await talk.posted()], [["say 1", "drop 2", "say 3", "say 3"], posted + 2], "asked once");
  await until(async () => (await talk.server.store.runs.get(talk.id)).state === "parked", "the run paused, at rest");
  assert.equal(await talk.posted(), posted + 2, "nothing more is asked at rest");
  // The next message has its turn, and the wake opens the pause after it.
  assert.equal((await talk.api("POST", "/messages", { content: "say 4" })).status, 202);
  await talk.over("say 4");
  await until(async () => (await talk.server.store.runs.get(talk.id)).state === "parked", "paused after the next message");
  const became = await dueWake(talk.server, "one", talk.id);
  await until(async () => (await became())[0] === "sent", "the wake", 60_000);
  await until(async () => (await talk.posted()) === posted + 4, "the wake's turn", 60_000);
  await until(async () => (await talk.server.store.runs.get(talk.id)).state === "parked", "paused after the wake");
  assert.equal(await talk.posted(), posted + 4, "the next message is asked once, and the wake comes once");
  assert.deepEqual([(await talk.texts("user_message")).filter((text) => text.includes("say 3")).length, (await talk.texts("final_answer")).filter((text) => text === "On say 3: done.").length], [1, 1], "there once, and answered once");
  await settledOnce(talk);
});

/** A program at work in a command of "drop 2", on runners of the test's own. The run's computer ends that command once
 *  `obeys` is called, and no sooner. `idleMs`: how long the run waits for its terminal before it pauses. `wakes`: it set a
 *  wake in its first turn, so its pause takes one. */
async function inCommand(t, name, { idleMs = 600_000, wakes = false } = {}) {
  const subject = SUBJECTS[name];
  const id = `run-${randomBytes(4).toString("hex")}`;
  const obeys = Promise.withResolvers();
  let folder;
  let calls = 0;
  const tool = ({ tools = [] }, of) => tools.map(({ name }) => name).find((name) => name === of || name?.endsWith(`__${of}`));
  const ran = ({ messages, input }) => /"(tool_result|function_call_output)"/.test(JSON.stringify((messages ?? input).at(-1)));
  const works = (body) => wordsIn(body).at(-1) === "drop 2" && tool(body, "bash") !== undefined && !ran(body);
  const on = onRunners(t, {
    ...subject,
    env: async (...given) => {
      const env = await subject.env(...given);
      return { ...env, AGENTRUN_RUN_WAKES: "1", AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, ...JSON.parse(env.AGENTRUN_SERVE_CODEX_STANDIN ?? "{}"), attachGraceMs: 2_000, attachIdleMs: idleMs }) };
    },
    model: (t) => modelFor(t, undefined, {
      call: ({ body }) => {
        const id = `call_${(calls += 1)}`;
        if (works(body)) return { name: tool(body, "bash"), id, input: { command: "echo began >> work.txt; for i in $(seq 1200); do echo on >> work.txt; sleep 0.1; done" } };
        if (wakes && wordsIn(body).at(-1) === "say 1" && !ran(body)) return { name: tool(body, "wake"), id, input: { action: "set", reason: "Look again.", in_s: 36_000 } };
        return undefined;
      },
      hang: ({ body }) => wordsIn(body).at(-1)?.startsWith("drop") === true && !works(body),
    }),
    // Kept as the server keeps them: a start's own check asks for a computer of the server's, and this one is the test's.
    started: async ({ data, store }) => {
      folder = runFolder(data, "one", id);
      await store.agents.create({ id: "one", name: "one" }, { id: "rev-one", kind: "agentic", body: { instructions: "Answer.", ...subject.agent, tools: ["bash", ...(wakes ? ["wake"] : [])] } });
      const model = subject.agent.model && { provider: "anthropic", modelId: subject.agent.model.split("/")[1] };
      await store.runs.create({ id, agentId: "one", revisionId: "rev-one" }, { body: launchBody({ input: { content: "" }, title: "t", place: { mode: "runner" }, harness: subject.agent.harness, ...(model ? { model } : {}), caller: "token:default" }) });
      return id;
    },
  }, name === "Codex" ? AS_CODEX : undefined, {
    computerForClaim: async () => {
      const box = streamingSandbox(folder);
      const { overrides } = box.computer.computer;
      const { "process.signal": signal } = overrides;
      overrides["process.signal"] = async (args) => (await obeys.promise, signal(args));
      return box;
    },
  });
  const talk = await talking(t, on.subject, { runner: false });
  const lines = async () => (await readFile(join(folder, "work.txt"), "utf8").catch(() => "")).split("\n");
  const command = {
    /** How many times it was begun. */
    begun: async () => (await lines()).filter((line) => line === "began").length,
    writes: async () => {
      const { length } = await lines();
      await pause(400);
      return (await lines()).length > length;
    },
  };
  const said = talk.say("drop 2");
  await until(command.writes, "the command at work");
  assert.equal(await said, undefined);
  const stops = () => heldIn(talk, HELD_FOR_CLIENTS);
  // `onRecord` waits less long than a program waits for its command (20 s): the stop is there before the turn ends.
  return { ...on, talk, command, obeys: () => obeys.resolve(), posted: await talk.posted(), stops, onRecord: () => until(async () => (await stops()) === 1, "the stop on the record", 10_000) };
}
const reads = async (talk) => { const { status, state } = (await talk.api("GET", "")).body; return [status, state].join(); };

for (const name of ["Claude Code", "Codex"]) {
  const { skip } = claude;
  for (const from of ["the page", "its terminal"]) test(`${name}: a stop is on the run's record at once, however long the turn's command takes to end; a message from ${from} meanwhile waits for that end, and is one request`, { timeout: 300_000, skip }, async (t) => {
    const { talk, command, obeys, posted, stops, onRecord } = await inCommand(t, name);
    const stopped = talk.stop();
    await onRecord();
    assert.equal(await command.writes(), true, "the command is not over");
    const sent = from === "the page" ? talk.api("POST", "/messages", { content: "say 3" }) : talk.say("say 3");
    await pause(1_000);
    assert.deepEqual([await talk.posted(), await reads(talk)], [posted, "working,working"], "nothing starts beside the command");
    obeys();
    assert.equal(await stopped, SUBJECTS[name].stopped);
    assert.equal((await sent)?.status, from === "the page" ? 202 : undefined);
    await talk.over("say 3");
    assert.deepEqual([await talk.posted(), (await talk.asked()).at(-1), await command.writes(), await command.begun(), await stops()], [posted + 1, "say 3", false, 1, 1]);
  });

  test(`${name}: a stopped turn whose command still runs: the run does not pause, and a wake that comes due waits, until the next message has its turn`, { timeout: 300_000, skip }, async (t) => {
    const { talk, command, obeys, posted, stops, onRecord } = await inCommand(t, name, { idleMs: 500, wakes: true });
    void talk.stop().catch(() => {});
    await onRecord();
    const became = await dueWake(talk.server, "one", talk.id);
    const { runs } = talk.server.store;
    await pause(2_000);
    assert.deepEqual([(await became())[0], (await runs.get(talk.id)).state, await talk.posted(), await command.writes()], ["due", "running", posted, true]);
    obeys();
    await until(async () => (await runs.get(talk.id)).state === "parked", "the run paused");
    assert.equal(await command.writes(), false);
    await pause(1_500);
    assert.deepEqual([(await became())[0], await talk.posted(), await stops()], ["due", posted, 1], "a stopped run stays stopped");
    assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
    await talk.answered("say 3");
    await until(async () => (await became())[0] === "sent", "the wake", 60_000);
    await until(async () => (await talk.posted()) === posted + 2, "the wake's turn", 60_000);
    assert.equal(await command.begun(), 1);
  });

  for (const [how, closes] of [["closes", true], ["loses the run", false]]) for (const behind of [true, false]) {
    test(`${name}: a person's stop, and its runner ${how} while the turn's command still runs, ${behind ? "a message waiting" : "nobody writing"}: the turn stays stopped, and the next message is answered once`, { timeout: 300_000, skip }, async (t) => {
      const { talk, command, obeys, posted, stops, onRecord, closes: close, next } = await inCommand(t, name);
      void talk.stop().catch(() => {});
      await onRecord();
      if (behind) assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
      assert.equal(await command.writes(), true, "the command is not over");
      if (closes) {
        await close();
        await next();
      } else await lost(talk);
      obeys();
      if (!behind) {
        await until(async () => (await talk.server.store.runs.get(talk.id)).runner !== null && (await reads(talk)) === "working,idle", "the run between turns", 90_000);
        await pause(1_500);
        assert.deepEqual([await talk.posted(), await command.writes()], [posted, false], "nothing is taken up");
        assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
      }
      await talk.over("say 3");
      assert.deepEqual([await talk.posted(), (await talk.asked()).at(-1), await command.writes(), await command.begun(), await stops()], [posted + 1, "say 3", false, 1, 1]);
      const { messages, input } = JSON.parse(await talk.last());
      const told = (messages ?? input).map((item) => JSON.stringify(item.content ?? item.output ?? ""));
      const from = told.findIndex((text) => text.includes("say 3"));
      assert.deepEqual([told.slice(0, from).some((text) => /stopped/.test(text)), told.slice(from + 1).some((text) => /stopped/.test(text)), /stopped[^"]*say 3|say 3[^"]*stopped/.test(told[from])], [true, false, false], "the command is told as stopped, the message sent after the stop is not");
      await settledOnce(talk);
    });
  }

  test(`${name}: a runner closes on a command at work that nobody stopped: no stop is on the record, and the next runner goes on with the turn`, { timeout: 300_000, skip }, async (t) => {
    const { talk, obeys, posted, stops, closes, next } = await inCommand(t, name);
    await closes();
    obeys();
    await next();
    await until(async () => (await talk.posted()) > posted, "the model asked again", 90_000);
    assert.deepEqual([(await talk.asked()).at(-1), await stops()], ["drop 2", 0]);
  });
}

test("Claude Code: a message the model has is stopped, and its runner loses the run: it stays stopped, and the next message is answered once", { timeout: 200_000, skip: SUBJECTS["Claude Code"].skip }, async (t) => {
  const write = Promise.withResolvers();
  const talk = await talking(t, { ...SUBJECTS["Claude Code"], model: (t) => modelFor(t, undefined, { wait: ({ body }) => (wordsIn(body).at(-1) === "say 2" ? write.promise : undefined) }) });
  const has = async (...words) => {
    const db = await storeOf(talk.server.data);
    const rows = await db.all("SELECT record FROM pi_entries WHERE run_id = ?", talk.id);
    await db.close();
    return rows.some(({ record }) => words.every((one) => (typeof record === "string" ? record : JSON.stringify(record)).includes(one)));
  };
  assert.equal((await talk.api("POST", "/messages", { content: "say 2" })).status, 202);
  await until(async () => (await talk.asked()).at(-1) === "say 2", "the model asked for say 2");
  assert.equal((await talk.api("POST", "/messages", { content: "drop 3" })).status, 202);
  await until(() => has("kernel.submission", "drop 3"), "drop 3 handed over");
  write.resolve();
  await until(async () => (await talk.asked()).at(-1) === "drop 3", "drop 3 asked");
  await until(() => has('"role":"steer"', "drop 3"), "drop 3 on the record");
  const posted = await talk.posted();
  const epoch = await lostAt(talk, `%${HELD_FOR_CLIENTS}%`);
  void talk.stop().catch(() => {});
  await until(async () => (await talk.server.store.runs.get(talk.id)).epoch > epoch + 1, "the next runner has the run", 90_000);
  await pause(3_000);
  assert.equal((await talk.posted()) - posted, 0, "the next runner asks for nothing");
  assert.equal((await talk.api("POST", "/messages", { content: "say 4" })).status, 202);
  await talk.over("say 4");
  await pause(1_500);
  assert.deepEqual([(await talk.posted()) - posted, (await talk.asked()).at(-1)], [1, "say 4"]);
  assert.equal(await heldIn(talk, HELD_FOR_CLIENTS), 1, "one row for the stop");
  await settledOnce(talk);
});
