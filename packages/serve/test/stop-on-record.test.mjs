// What stands on a run's record as a person stops a turn at work (runner/adapter-loop.ts): the stop at once, however long the
// turn's command runs on, whether its runner goes on, closes or loses the run, and a message that is on the record as its
// runner closes, taken with its row (runner/loop.ts). On Claude Code, Codex and pi, with the sessions, the model and the runners
// of stop-right-after-a-message.test.mjs (stop-after-message-support.mjs).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Harness } from "@earendil-works/pi-durable";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { dueWake, hasWoken } from "./goes-on-support.mjs";
import { quickClock } from "./trigger-support.mjs";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";
import { launchBody } from "../dist/run-launch.js";
import { HELD_FOR_CLIENTS, KINDS } from "../dist/runner/journal-kinds.js";
import { LoopStop } from "../dist/runner/loop/loop-stop.js";
import { Gate } from "../dist/runner/loop.js";
import { runFolder } from "../dist/workspace/index.js";
// Named so the Postgres job runs this file too (scripts/test-pg-files.mjs).
import {} from "./store-target.mjs";
import { scratch, wholeLines } from "./support.mjs";
import { AS_CODEX, claude, heldIn, HELPED, lost, lostAt, modelFor, onRunners, onWrite, pause, queuedPiTurn, settledOnce, storeOf, SUBJECTS, talking, TURN_OVER, until, wordsIn } from "./stop-after-message-support.mjs";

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
  // The kept message's turn sets a wake, on the next runner. A run pauses soon after its turn there; here it has its time for
  // its terminal's first words.
  const sets = (body) => (wordsIn(body).at(-1) === "say 3" && !/"(tool_result|function_call_output)"/.test(JSON.stringify((body.messages ?? body.input).at(-1))) ? body.tools?.map((tool) => tool.name).find((tool) => /(^|__)wake$/.test(tool ?? "")) : undefined);
  const on = onRunners(t, {
    ...subject,
    agent: { ...subject.agent, tools: ["wake"] },
    model: (t) => modelFor(t, undefined, { call: ({ body }) => (sets(body) ? { name: sets(body), id: "call_wake", input: { action: "set", reason: "Look again.", in_s: 36_000 } } : undefined) }),
    env: async (...given) => {
      const env = await subject.env(...given);
      return { ...env, AGENTRUN_RUN_WAKES: "1", AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, ...JSON.parse(env.AGENTRUN_SERVE_CODEX_STANDIN ?? "{}"), attachGraceMs: 5_000, attachIdleMs: 60_000 }) };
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
  process.env.AGENTRUN_SERVE_CODEX_STANDIN = JSON.stringify({ ...JSON.parse(process.env.AGENTRUN_SERVE_CODEX_STANDIN), attachIdleMs: 500 });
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
    const { talk, command, obeys, posted, stops, onRecord } = await inCommand(t, name, { idleMs: 3_000, wakes: true });
    void talk.stop().catch(() => {});
    await onRecord();
    const became = await dueWake(talk.server, "one", talk.id);
    const { runs } = talk.server.store;
    await pause(4_500);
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

/** A model for pi, in the process: "say 1" sets a wake, and "drop 2" runs a command (\`command\`) or is never answered. */
async function piModel(t, command, finish) {
  const dir = await scratch(t);
  const [model, asked] = [join(dir, "model.mjs"), join(dir, "asked.jsonl")];
  await writeFile(asked, "");
  await writeFile(model, `import { appendFileSync, existsSync } from "node:fs";
const wordsIn = ${wordsIn};
${finish === "cap" ? `export const cost = { input: 0, output: 10, cacheRead: 0, cacheWrite: 0 };
export const usage = () => ({ input: 0, output: existsSync(${JSON.stringify(join(dir, "answers"))}) ? 59_996 : 2, cacheRead: 0, cacheWrite: 0 });` : ""}
export default function reply({ messages }, faux) {
  appendFileSync(${JSON.stringify(asked)}, JSON.stringify({ messages }) + "\\n");
  const words = wordsIn({ messages }).at(-1);
  const call = (name, input) => faux.message(faux.toolCall(name, input), { stopReason: "toolUse" });
  const ran = messages.at(-1)?.role === "toolResult";
  if (words === "say 1" && !ran) return call("wake", { action: "set", reason: "Look again.", in_s: 36_000 });
  if (words === "say 5" || (words === "drop 2" && !ran && ${Boolean(finish)})) return (async () => {
    while (!existsSync(${JSON.stringify(join(dir, "answers"))})) await new Promise((resolve) => setTimeout(resolve, 20));
    if (${finish === "cap"}) return call("bash", { command: "echo done" });
    if (words === "drop 2") return faux.message("", { stopReason: "aborted" });
    return faux.message("On say 5: done.");
  })();
  if (words !== "drop 2" || ran) return faux.message("On " + words + ": done.");
  if (${command}) return call("bash", { command: "echo began >> work.txt; for i in $(seq 1200); do [ -e end.txt ] && break; echo on >> work.txt; sleep 0.1; done" });
  return new Promise((resolve) => {
    const cut = () => resolve(faux.message("", { stopReason: "aborted" }));
    faux.signal?.aborted ? cut() : faux.signal?.addEventListener("abort", cut, { once: true });
  });
}
`);
  return { faux: model, answers: () => writeFile(join(dir, "answers"), ""), bodies: async () => wholeLines(await readFile(asked, "utf8")).map((line) => JSON.parse(line)) };
}

/** pi at work on "drop 2", on runners of the test's own; its first turn set a wake. A command of it ends once it is told to
 *  and `obeys` was called, no sooner. `runner`: more of its runners' own options. */
async function piAtWork(t, command, { joins = true, first, before = false, finish, ...runner } = {}) {
  let data, faux, folder, answers;
  const obeys = Promise.withResolvers();
  t.after(() => obeys.resolve());
  const box = async (launch) => {
    folder = runFolder(data, launch.agentId, launch.runId);
    const one = streamingSandbox(folder);
    const { overrides } = one.computer.computer;
    const { "process.signal": signal } = overrides;
    overrides["process.signal"] = async (args) => (await obeys.promise, signal(args));
    return one;
  };
  const on = onRunners(t, {
    ...SUBJECTS.pi,
    model: async (t) => { const model = await piModel(t, command, finish); ({ faux, answers } = model); return model; },
    options: ({ faux }) => ({ faux, fauxDocker: true, at: (server) => void (data = server.data) }),
    agent: { ...SUBJECTS.pi.agent, tools: ["bash", "wake"] },
    env: (...given) => ({ ...SUBJECTS.pi.env(...given), AGENTRUN_RUN_WAKES: "1", AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ attachIdleMs: 1_500 }) }),
  }, undefined, { get faux() { return faux; }, fauxDocker: true, computerForClaim: box, runnerTiming: { drainMs: 0 }, ...runner });
  // At $10 per million output tokens, the first two requests use two each and the third uses the remaining 59,996.
  const run = finish === "cap" ? { max_cost_usd: 0.6, raises: "never" } : {};
  const talk = await talking(t, on.subject, { runner: false, joins, first, run });
  if (joins) await talk.begins("drop 2");
  else if (!before) {
    if (!first) assert.equal((await talk.api("POST", "/messages", { content: "drop 2" })).status, 202);
    await until(async () => (await talk.asked()).at(-1) === "drop 2", "the model asked");
  }
  if (command) await pause(1_000);
  const work = () => readFile(join(folder, "work.txt"), "utf8");
  return { ...on, talk, answers, work, ends: () => writeFile(join(folder, "end.txt"), ""), obeys: () => obeys.resolve(), posted: await talk.posted(), stops: () => heldIn(talk, HELD_FOR_CLIENTS) };
}

const BEFORE_WORK = "stopped before any work on it began";
for (const [when, words] of [
  ["as the stop is on the record", `%${HELD_FOR_CLIENTS}%`],
  ["as pi's record has the turn over", TURN_OVER],
  ["as the turn's end is on the record", `%"${KINDS.turnEnd}"%`],
  ["as the model's line on it is", `%${BEFORE_WORK}%`],
]) test(`pi: a person's stop while the model is asked, its runner lost ${when}: the model is told of it once`, { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const { talk } = await piAtWork(t, false);
  const { runs } = talk.server.store;
  const lostFrom = await lostAt(talk, words);
  const stopped = talk.stop().catch(() => {});
  await until(async () => (await runs.get(talk.id)).epoch > lostFrom + 1, "the next runner has the run", 90_000);
  await stopped;
  for (const next of ["say 3", "say 4"]) {
    await until(async () => (await runs.get(talk.id)).state === "parked", "the run at rest", 60_000);
    assert.equal((await talk.api("POST", "/messages", { content: next })).status, 202);
    await talk.answered(next);
    assert.equal((await talk.last()).split(BEFORE_WORK).length - 1, 1, `told once, with ${next}`);
  }
});

test("pi: a message right after a person's stop, its runner lost as pi's record has the turn over: it is answered once, and the model is told of the stop once", { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const { talk } = await piAtWork(t, false);
  const lostFrom = await lostAt(talk, TURN_OVER);
  void talk.stop().catch(() => {});
  void talk.say("say 3").catch(() => {});
  await until(async () => (await talk.server.store.runs.get(talk.id)).epoch > lostFrom + 1, "the next runner has the run", 90_000);
  await eachOnce(t, talk, ["say 3"]);
  const last = await talk.last();
  assert.equal(last.split(BEFORE_WORK).length - 1, 1, "told once");
  assert.ok(last.lastIndexOf(BEFORE_WORK) < last.lastIndexOf("say 3"), "the next message is not told as stopped");
});

test("pi: a run at rest after a person's stop, its runner lost as a message wakes it: the message is answered once, and the model is told of the stop once", { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const { talk } = await piAtWork(t, false);
  const { runs } = talk.server.store;
  await talk.stop();
  await until(async () => (await runs.get(talk.id)).state === "parked", "the run at rest", 60_000);
  const lostFrom = await lostAt(talk, "%Run isolation%", { next: true });
  assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
  await until(async () => (await runs.get(talk.id)).epoch > lostFrom + 1, "the next runner has the run", 90_000);
  await eachOnce(t, talk, ["say 3"]);
  assert.equal((await talk.last()).split(BEFORE_WORK).length - 1, 1, "told once");
  assert.equal(await heldIn(talk, `"${KINDS.turnEnd}"`), 1, "one end for the stopped turn");
});

for (const [when, words, next] of [["as the hold's row has its line", `%${HELD_FOR_CLIENTS}%${BEFORE_WORK}%`, false], ["as the next message wakes the run", "%Run isolation%", true]]) test(`pi: a message stopped before its turn began, its runner lost ${when}: the model is told of it once`, { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const env = async (...given) => {
    const own = await SUBJECTS.pi.env(...given);
    return { ...own, AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ ...JSON.parse(own.AGENTRUN_SERVE_CODEX_STANDIN ?? "{}"), attachIdleMs: 1_500 }) };
  };
  const talk = await talking(t, { ...SUBJECTS.pi, env });
  const { runs } = talk.server.store;
  let lostFrom = next ? undefined : await lostAt(talk, words);
  void talk.say("drop 2").catch(() => {});
  await talk.stop().catch(() => {});
  await until(async () => (await runs.get(talk.id)).state === "parked", "the run at rest", 90_000);
  assert.equal(await heldIn(talk, `${HELD_FOR_CLIENTS}%${BEFORE_WORK}`), 1, "its line stands in the hold's row");
  lostFrom ??= await lostAt(talk, words, { next });
  for (const one of ["say 3", "say 4"]) {
    assert.equal((await talk.api("POST", "/messages", { content: one })).status, 202);
    await talk.answered(one);
    assert.equal((await talk.last()).split(BEFORE_WORK).length - 1, 1, `told once, with ${one}`);
  }
  assert.ok((await runs.get(talk.id)).epoch > lostFrom + 1, "its runner was lost, and the next one had the run");
  assert.equal((await talk.asked()).filter((one) => one === "drop 2").length, 0, "the stopped message is not asked");
});

test("pi: a turn that nobody stopped, its runner lost as it is over: the model is told of no stop", { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const { talk, ends } = await piAtWork(t, true);
  const { runs } = talk.server.store;
  const lostFrom = await lostAt(talk, TURN_OVER);
  await ends();
  await until(async () => (await runs.get(talk.id)).epoch > lostFrom + 1, "the next runner has the run", 90_000);
  await until(async () => (await runs.get(talk.id)).state === "parked", "the run at rest", 60_000);
  assert.ok((await talk.texts("final_answer")).includes("On drop 2: done."), "the turn is answered");
  assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
  await talk.answered("say 3");
  assert.doesNotMatch(await talk.last(), /stopped before any work|stopped the work above/);
});

for (const [at, command] of [["the model is asked", false], ["a command runs", true]]) {
  for (const from of ["its terminal", "the run's page"]) for (const how of ["is lost", "closes"]) {
    test(`pi: a person's stop from ${from} while ${at}, and its runner ${how}: the run rests, its wake waits, and the next message is answered once in the same run`, { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
      const { talk, obeys, posted, closes, next } = await piAtWork(t, command);
      const { runs } = talk.server.store;
      await hasWoken(talk.server, talk.id);
      const { epoch } = await runs.get(talk.id);
      const lostFrom = from === "its terminal" && how === "is lost" ? await lostAt(talk) : undefined;
      const stopped = (from === "its terminal" ? talk.stop() : talk.api("POST", "/stop", {})).catch(() => {});
      if (how === "closes") {
        await pause(100);
        setTimeout(obeys, 2_000);
        await closes();
        await next();
      } else {
        if (from === "the run's page") await lost(talk);
        setTimeout(obeys, 500);
      }
      await until(async () => (await runs.get(talk.id)).epoch > epoch + 1 || (await runs.get(talk.id)).state !== "running", "the next runner has the run, or it rests", 90_000);
      await stopped;
      const over = async () => ["parked", "stopped", "failed", "ended"].includes((await runs.get(talk.id)).state);
      await until(over, "the run at rest", 60_000);
      // A run that only rests has its claim's epoch and one.
      if (lostFrom !== undefined) assert.ok((await runs.get(talk.id)).epoch > lostFrom + 1, "its runner was lost, and the next one had the run");
      assert.equal((await runs.get(talk.id)).state, from === "its terminal" ? "parked" : "stopped", "the run rests");
      const became = await dueWake(talk.server, "one", talk.id);
      await pause(1_500);
      assert.equal(await talk.posted(), posted, "nothing is asked for the stopped turn, and no wake comes");
      assert.notEqual((await became())[0], "sent");
      assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
      await talk.answered("say 3");
      assert.equal((await talk.asked()).filter((words) => words === "say 3").length, 1, "asked once");
      assert.equal((await talk.texts("user_message")).filter((text) => text.includes("say 3")).length, 1, "on the timeline once");
      assert.equal((await talk.asked()).filter((words) => words === "drop 2").length, 1, "the stopped turn is not taken up");
      if (!command) assert.equal((await talk.last()).split("stopped before any work on it began").length - 1, 1, "the model is told once that it was stopped");
    });
  }
  for (const idle of [false, true]) test(`pi: its runner closes ${idle ? "after a pause " : ""}while ${at}, and nobody stopped it: the turn goes on, and no stop is on the record`, { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
    const { talk, obeys, stops, closes, next } = await piAtWork(t, command);
    const { epoch } = await talk.server.store.runs.get(talk.id);
    if (idle) await pause(2_500);
    obeys();
    await closes();
    await next();
    await until(async () => (await talk.server.store.runs.get(talk.id)).epoch > epoch, "the next runner has the run", 90_000);
    await until(async () => (await talk.asked()).filter((words) => words === "drop 2").length === 2, "the turn goes on", 60_000);
    assert.equal(await stops(), 0);
  });
}

/** How many messages wait with pi for the turn at work to be over. */
const waitWithPi = async ({ server: { data }, id }) => {
  const db = await storeOf(data);
  const { n } = await db.get("SELECT count(*) AS n FROM pi_submissions WHERE run_id = ? AND status = 'queued'", id);
  await db.close();
  return Number(n);
};
/** The next runner has the run, once the claim of `epoch` is lost. */
const lostTo = (talk, epoch) => until(async () => (await talk.server.store.runs.get(talk.id)).epoch > epoch + 1, "the next runner has the run", 60_000);

/** Each of `words` has one request and one answer in the run, and stands on its timeline once. */
const eachOnce = async (t, talk, words) => {
  for (const one of words) await talk.answered(one);
  await pause(1_000);
  const [asked, said, answers] = [await talk.asked(), await talk.texts("user_message"), await talk.texts("final_answer")];
  t.diagnostic(JSON.stringify(asked));
  for (const one of words) assert.deepEqual([asked, said, answers].map((all) => all.filter((text) => text.includes(one)).length), [1, 1, 1], one);
  assert.equal(asked.filter((one) => one === "drop 2").length, 1, "the stopped turn is not taken up");
};

const piTest = { timeout: 300_000, skip: SUBJECTS.pi.skip };
const atRest = async (talk) => {
  const state = async () => (await talk.server.store.runs.get(talk.id)).state;
  await until(async () => ["parked", "stopped", "failed", "ended"].includes(await state()), "the run at rest", 60_000);
  return state();
};

// A terminal that joined a run started with a message, or opened again after its end, at work on that message.
for (const [how, opens] of [["started with a message", { joins: false, first: "drop 2" }], ["opened again after its end", { joins: false }]]) {
  const overIn = async (talk) => {
    await until(async () => ["parked", "stopped", "failed", "ended"].includes((await talk.server.store.runs.get(talk.id)).state), "the run at rest", 60_000);
  };
  /** At rest, its newest turn no stopped one. A run held for its terminal reads as working between turns. */
  const wentOn = async (talk, what) => {
    const { state, pending } = (await talk.server.api("GET", `/runs/${talk.id}`)).body;
    assert.deepEqual([state, pending?.kind], ["idle", undefined], what);
  };
  const told = async (talk) => (await talk.last()).split(BEFORE_WORK).length - 1;
  for (const [from, woken] of [["its terminal", false], ["its terminal after a pause", true], ["the run's page", false]]) {
    test(`pi: a person's stop from ${from} in a run ${how}, also under another runner: the model is told of it once`, piTest, async (t) => {
      const { talk } = await piAtWork(t, false, opens);
      const terminal = await talk.rejoined();
      const lostFrom = await lostAt(talk, from === "the run's page" ? undefined : `%${HELD_FOR_CLIENTS}%`);
      if (woken) {
        // The next claim reads the run as one that a message wakes.
        const db = await storeOf(talk.server.data);
        await onWrite(db, "paused_row", "UPDATE ON runs", `NEW.id = '${talk.id}' AND NEW.runner IS NULL AND NEW.epoch = ${lostFrom + 1} AND OLD.epoch = ${lostFrom}`, `UPDATE runs SET summary = '${IDLE_PAUSED_WORDS}' WHERE id = NEW.id`);
        await db.close();
      }
      void (from === "the run's page" ? talk.api("POST", "/stop", {}) : terminal.stop()).catch(() => {});
      await lostTo(talk, lostFrom);
      await overIn(talk);
      assert.notEqual((await talk.server.api("GET", `/runs/${talk.id}`)).body.status, "completed", "a stopped turn is no completed one");
      for (const next of ["say 3", "say 4"]) {
        assert.equal((await talk.api("POST", "/messages", { content: next })).status, 202);
        await talk.answered(next);
        assert.equal(await told(talk), 1, `told once, with ${next}`);
        await overIn(talk);
      }
      assert.equal((await talk.asked()).filter((words) => words === "drop 2").length, 1, "the stopped turn is not taken up");
      await wentOn(talk, "the turn after it is no stopped one");
    });
  }

  test(`pi: a message sent right after a person's stop from the terminal of a run ${how}, also under another runner: it is answered once, as no stopped one`, piTest, async (t) => {
    const { talk } = await piAtWork(t, false, opens);
    const terminal = await talk.rejoined();
    const lostFrom = await lostAt(talk, `%${HELD_FOR_CLIENTS}%`);
    void terminal.stop().catch(() => {});
    await until(async () => (await talk.server.store.runs.get(talk.id)).epoch > lostFrom, "the runner is lost", 60_000);
    assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
    await lostTo(talk, lostFrom);
    await eachOnce(t, talk, ["say 3"]);
    const last = await talk.last();
    assert.equal(last.split(BEFORE_WORK).length - 1, 1, "told once");
    assert.ok(last.lastIndexOf(BEFORE_WORK) < last.lastIndexOf("say 3"), "the next message is not told as stopped");
    await overIn(talk);
    await wentOn(talk, "its own turn is no stopped one");
    assert.equal((await talk.api("POST", "/messages", { content: "say 4" })).status, 202);
    await talk.answered("say 4");
    assert.equal(await told(talk), 1, "never told again");
  });

  test(`pi: an answer that was finished as a person stopped, in a run ${how}, also under another runner: it stays answered, and the model is told of no stop`, piTest, async (t) => {
    const answered = cutOnceAnswered(t);
    const { talk, ends, answers, stops } = await piAtWork(t, true, { ...opens, childRuns: undefined }); // this process holds its runner's answer
    const terminal = await talk.rejoined();
    assert.equal(await terminal.say("say 5"), undefined);
    await pause(500);
    await ends();
    await until(async () => (await talk.asked()).at(-1) === "say 5", "the model asked with the message");
    const lostFrom = await lostAt(talk, "%On say 5: done%");
    void terminal.stop().catch(() => {});
    await until(async () => (await stops()) === 1, "the stop on the record");
    await answers();
    await talk.answered("say 5");
    answered.resolve();
    await lostTo(talk, lostFrom);
    await overIn(talk);
    assert.equal((await talk.server.api("GET", `/runs/${talk.id}`)).body.status, "completed", "the run completed");
    assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
    await eachOnce(t, talk, ["say 5", "say 3"]);
    assert.doesNotMatch(await talk.last(), /stopped before any work|stopped the work above|stopped your answer/);
  });
}

for (const [at, command] of [["the model is asked", false], ["a command runs", true]]) {
  for (const loses of [true, false]) test(`pi: a terminal stop after a pause while ${at}, ${loses ? "the run taken up by another runner" : "on the same runner"}: parked with one stop, the next message answered once in the same run`, piTest, async (t) => {
    const { talk, obeys, stops } = await piAtWork(t, command);
    await pause(2_500);
    // Counted in the write that ends the turn.
    if (loses) {
      const db = await storeOf(talk.server.data);
      await db.exec("CREATE TABLE stops_at_end (n INTEGER)");
      await onWrite(db, "count_stops", "UPDATE ON pi_submissions", `NEW.run_id = '${talk.id}' AND NEW.status IN ('done', 'unanswered')`,
        `INSERT INTO stops_at_end SELECT count(*) FROM pi_entries WHERE run_id = NEW.run_id AND record LIKE '%${HELD_FOR_CLIENTS}%'`);
      await db.close();
    }
    const epoch = loses && await lostAt(talk, TURN_OVER);
    const stopped = talk.stop();
    setTimeout(obeys, 500);
    if (loses) {
      void stopped.catch(() => {});
      await lostTo(talk, epoch);
      const check = await storeOf(talk.server.data);
      const { n } = await check.get("SELECT min(n) AS n FROM stops_at_end");
      await check.close();
      assert.equal(Number(n), 1, "the stop was on record when pi finished");
    } else assert.equal(await stopped, undefined);
    assert.deepEqual([await atRest(talk), await stops()], ["parked", 1]);
    assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
    await eachOnce(t, talk, ["say 3"]);
  });
}

test("pi: a terminal stop after a pause is on record while the command still runs, before the turn ends", piTest, async (t) => {
  const { talk, work, obeys, stops } = await piAtWork(t, true);
  await pause(2_500);
  const ends = () => heldIn(talk, `"${KINDS.turnEnd}"`);
  const before = await ends();
  const stopped = talk.stop();
  try {
    await until(async () => (await stops()) === 1, "the stop on record", 5_000);
    const written = await work();
    await pause(400);
    assert.ok((await work()).length > written.length);
    assert.equal(await ends(), before);
  } finally {
    obeys();
    await stopped;
  }
});

for (const before of [false, true]) test(`pi: API stop ${before ? "before the message begins" : "while the model is asked"} with no terminal ever joined: stopped without a hold`, piTest, async (t) => {
  const { talk, stops, closes, next } = await piAtWork(t, false, { joins: false, before });
  if (before) {
    await until(async () => (await talk.server.store.runs.get(talk.id)).state === "ended", "the first turn's end on the record");
    await closes();
    assert.equal((await talk.api("POST", "/messages", { content: "drop 2" })).status, 202);
  }
  assert.equal((await talk.api("POST", "/stop", {})).status, 200);
  if (before) await next();
  assert.deepEqual([await atRest(talk), await stops()], ["stopped", 0]);
  assert.equal((await talk.asked()).includes("drop 2"), !before);
});

for (const finish of ["abort", "cap"]) test(`pi: after a pause ${finish === "abort" ? "the model breaks off" : "the run reaches its cap"} without a terminal stop: no hold`, piTest, async (t) => {
  const { talk, answers, stops } = await piAtWork(t, false, { finish });
  await pause(2_500);
  await answers();
  const state = await atRest(talk);
  const { pending, error } = (await talk.api("GET", "")).body;
  if (finish === "cap") assert.deepEqual([state, pending?.kind], ["parked", "budget"]);
  else assert.deepEqual([state, error?.details?.reason, error?.message], ["failed", "model_error", "aborted"]);
  assert.equal(await stops(), 0);
});

for (const [at, command] of [["the model is asked", false], ["a command runs", true]]) {
  for (const waiting of [["say 3"], ["say 3", "say 4"]]) test(`pi: ${waiting.length === 1 ? "a message waits" : "two messages wait"} while ${at}, and a person's stop, its runner lost: each is answered once in the same run`, { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
    const { talk, obeys } = await piAtWork(t, command);
    for (const words of waiting) assert.equal(await talk.say(words), undefined);
    await until(async () => (await waitWithPi(talk)) === waiting.length, "the messages with pi");
    const epoch = await lostAt(talk);
    void talk.stop().catch(() => {});
    setTimeout(obeys, 500);
    await lostTo(talk, epoch);
    await eachOnce(t, talk, waiting);
  });
  test(`pi: a message right after a person's stop while ${at}, its runner lost as it has the message: it is answered once in the same run`, { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
    const { talk, obeys } = await piAtWork(t, command);
    const { epoch } = await talk.server.store.runs.get(talk.id);
    const db = await storeOf(talk.server.data);
    await onWrite(db, "lose_claim", "INSERT ON pi_submissions", `NEW.run_id = '${talk.id}'`, `UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = NEW.run_id AND epoch = ${epoch}`);
    await db.close();
    void talk.stop().catch(() => {});
    void talk.say("say 3").catch(() => {});
    setTimeout(obeys, 500);
    await until(async () => (await talk.server.store.runs.get(talk.id)).epoch > epoch, "the runner is lost", 60_000);
    await eachOnce(t, talk, ["say 3"]);
    // What is said of the stopped message stands before the next one, never on it.
    const [last, line] = [await talk.last(), "stopped before any work on it began"];
    assert.equal(last.split(line).length - 1, command ? 0 : 1);
    assert.ok(last.lastIndexOf(line) < last.lastIndexOf("say 3"), "the next message is not told as stopped");
  });
}
/** A stop's cut comes once `resolve` is called: the answer is on the record by then. */
function cutOnceAnswered(t) {
  const answered = Promise.withResolvers();
  t.after(() => answered.resolve());
  const { open } = Harness;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open.apply(Harness, args);
    const { root } = harness;
    harness.root = async (...asked) => {
      const conversation = await root.apply(harness, asked);
      if (!Object.hasOwn(conversation, "abort")) {
        const { abort } = conversation;
        conversation.abort = async (...given) => (await answered.promise, abort.apply(conversation, given));
      }
      return conversation;
    };
    return harness;
  });
  return answered;
}

test("pi: a person's stop as a turn's answer ends, a message in that turn, its runner lost: the message is not asked again, and the next one is answered", { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const answered = cutOnceAnswered(t);
  const { talk, ends, answers, stops } = await piAtWork(t, true, { childRuns: undefined }); // this process holds its runner's answer
  assert.equal(await talk.say("say 5"), undefined);
  await pause(500);
  await ends();
  await until(async () => (await talk.asked()).at(-1) === "say 5", "the model asked with the message");
  const epoch = await lostAt(talk, "%On say 5: done%");
  void talk.stop().catch(() => {});
  await until(async () => (await stops()) === 1, "the stop on the record");
  await answers();
  await talk.answered("say 5");
  answered.resolve();
  await lostTo(talk, epoch);
  assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
  await eachOnce(t, talk, ["say 5", "say 3"]);
});

test("pi: the message after a person's stop at work, its runner lost: that turn goes on, and is answered in the same run", { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const { talk, answers, stops } = await piAtWork(t, false);
  await talk.stop();
  await until(async () => (await stops()) === 1, "the stop on the record");
  await talk.begins("say 5");
  const epoch = await lost(talk);
  await lostTo(talk, epoch);
  await until(async () => (await talk.asked()).filter((words) => words === "say 5").length === 2, "the turn goes on", 60_000);
  await answers();
  await talk.answered("say 5");
  assert.deepEqual([(await talk.asked()).filter((words) => words === "drop 2").length, await stops()], [1, 1]);
});

for (const [name, subject] of Object.entries(HELPED)) for (const [when, sent] of [["in a turn at work", true], ["as a turn of its own", false]]) {
  test(`${name}: a message sent ${when} whose first request the cap refuses, then a stop, then a raise: the model has it, once`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const usage = { input: 10, output: 2 };
    const env = async (at) => ({ ...(await subject.env(at, t)), ...(name === "Codex" ? { AGENT_MODEL_PRICE: "1,10,0.5" } : {}) });
    const talk = await talking(t, { ...subject, env, model: (test) => modelFor(test, usage) }, { run: { max_cost_usd: 0.6, raises: "never" } });
    usage.output = 59_500;
    const [ends, before] = [talk.ends(), talk.turn?.()];
    assert.equal(await talk.say("say 2"), undefined);
    if (sent && talk.steer) await until(() => talk.turn() !== before, "its terminal knows the turn");
    if (!sent) for (const end = Date.now() + 30_000; talk.ends() === ends; await pause(1)) assert.ok(Date.now() < end, "the end of say 2 is sent");
    // Codex's terminal steers the turn at work, by its name, and begins one where that is over.
    if (!sent || !talk.steer || (await talk.steer("say 3", talk.turn())) !== undefined) assert.equal(await talk.say("say 3"), undefined);
    await until(async () => (await talk.api("GET", "")).body.pending?.kind === "budget", "parked for a raise", 60_000);
    usage.output = 2;
    await talk.api("POST", "/stop", {});
    await until(async () => (await talk.api("GET", "")).body.pending?.kind === "stopped", "the run stopped", 60_000);
    // Until the stop's end is written the run is still at its cap, and refuses the message.
    await until(async () => (await talk.api("POST", "/messages", { content: "say 4" })).status === 202, "the message after the stop is taken");
    assert.equal((await talk.api("PATCH", "", { max_cost_usd: 5 })).status, 200);
    await talk.answered("say 4");
    await talk.rested("say 4");
    assert.equal((await talk.last()).split("say 3").length - 1, 1, "the model has it, once");
    assert.equal((await talk.texts("user_message")).filter((text) => text.includes("say 3")).length, 1, "on the timeline once");
  });
}

for (const [kind, name] of [
  ["stop", "pi: a stop from the run's page ends a turn that a queued message began"],
  ["cancel", "pi: a cancel ends a turn that a queued message began"],
]) test(name, { timeout: 90_000 }, async (t) => {
  const pi = await queuedPiTurn(t);
  assert.equal((await pi.api(`/${kind}`)).status, kind === "stop" ? 200 : 202);
  await until(async () => (await pi.row()).state === "stopped", `the ${kind} ends the run while the second answer is held`, 10_000);
  const { submissions, entries, tasks } = await pi.journal();
  assert.deepEqual(tasks.filter(({ kind }) => kind === "pi.generation").map(({ state }) => state.outcome.status), ["completed", "aborted"]);
  assert.equal(entries.find(({ id }) => id === submissions[0].answer).model[0].content[0].text, "On say 1: done.");
  const notes = entries.filter(({ kind, data }) => kind === "agentrun.computer_note" && data.answer !== undefined);
  assert.deepEqual(notes.map(({ data }) => data.answer), kind === "stop" ? [submissions[1].entry] : []);
  const requests = entries.filter(({ kind }) => kind === "runner.request").map(({ data }) => data);
  assert.deepEqual(requests.map(({ turn }) => turn), [1, 2]);
  assert.deepEqual(pi.asked(), ["say 1", "say 2"]);
  assert.equal((await pi.row()).summary, kind === "stop" ? "stopped by a person" : "cancelled");
  const commands = (await pi.server.store.commands(pi.id, 0)).filter((row) => row.kind === kind);
  assert.deepEqual(commands.map(({ takenAt, refused }) => [takenAt !== null, refused]), [[true, null]]);
  assert.deepEqual(submissions.map(({ status, reason }) => [status, reason]), [["done", undefined], ["unanswered", "aborted"]]);
  assert.deepEqual(answers(entries), ["On say 1: done."]);
  const spent = entries.filter(({ kind }) => kind === "runner.turn").map(({ data }) => data);
  assert.deepEqual(spent.map(({ turn, rule }) => [turn, rule]), [[1, "answered"], [2, "stopped"]]);
  assert.equal(spent[0].bookedUsd, 0.002);
  // The model prices input at $1 and output at $10 per million. Only the stop allowance counts as output.
  assert.ok(Math.abs(spent[1].bookedUsd - (requests[1].inputTokensMax + 1_024 * 10) / 1e6) < 1e-9);
  const cost = (await pi.row()).costUsd;
  assert.ok(Math.abs(cost - spent[0].bookedUsd - spent[1].bookedUsd) < 1e-9);
  await pi.release();
  await until(async () => (await pi.row()).runner === null, "the stopped run released");
  assert.equal((await pi.row()).costUsd, cost);
  assert.deepEqual(pi.asked(), ["say 1", "say 2"]);
  const next = await pi.api("/messages", { content: "say 3" });
  assert.equal(next.status, kind === "stop" ? 202 : 409);
  const run = kind === "stop" ? pi.id : await pi.start("say 3");
  await pi.done(run);
  assert.deepEqual(pi.asked(), ["say 1", "say 2", "say 3"]);
  if (kind === "stop") assert.equal(JSON.stringify(pi.last()).split(BEFORE_WORK).length - 1, 1);
  assert.equal(answers((await pi.journal(run)).entries).at(-1), "On say 3: done.");
  assert.deepEqual((await pi.journal()).entries.filter(({ kind, data }) => kind === "runner.turn" && data.turn <= 2).map(({ data }) => data), spent);
});

const answers = (entries) => entries.filter(({ kind, model }) => kind === "pi.assistant" && model[0].stopReason === "stop").map(({ model }) => model[0].content[0].text);

test("pi: two messages in a row are each answered once", { timeout: 90_000 }, async (t) => {
  const pi = await queuedPiTurn(t);
  await pi.release();
  await pi.done();
  const { submissions, entries, tasks } = await pi.journal();
  assert.deepEqual(tasks.filter(({ kind }) => kind === "pi.generation").map(({ state }) => state.outcome.status), ["completed", "completed"]);
  assert.deepEqual(pi.asked(), ["say 1", "say 2"]);
  assert.deepEqual(submissions.map(({ status }) => status), ["done", "done"]);
  assert.deepEqual(answers(entries), ["On say 1: done.", "On say 2: done."]);
});

const stopAtIdle = async (t, pi) => {
  const { move } = LoopStop.prototype;
  t.mock.method(LoopStop.prototype, "move", function (event) {
    move.call(this, event);
    if (event.type === "stop" && event.reason.kind === "command") pi.letGo();
  });
  assert.equal((await pi.api("/stop")).status, 200);
  await until(async () => (await pi.row()).state === "stopped", "the run stopped");
};

test("pi: a stop leaves a message queued behind a failed turn unanswered", { timeout: 90_000 }, async (t) => {
  const pi = await queuedPiTurn(t, { failed: true });
  assert.deepEqual((await pi.journal()).submissions.map(({ status, reason }) => [status, reason]), [["unanswered", "model_error"], ["queued", undefined]]);
  await stopAtIdle(t, pi);
  assert.equal((await pi.row()).summary, "stopped by a person");
  assert.deepEqual(pi.asked(), ["say 1"]);
  const view = (await pi.server.api("GET", `/runs/${pi.id}`)).body;
  assert.deepEqual(view.refused_messages.map(({ message_id, reason }) => [message_id, reason]), [
    [pi.queued, "the run was stopped before this message was taken, so it did not run: send it again"],
  ]);
  assert.deepEqual((await pi.journal()).submissions.map(({ status, reason }) => [status, reason]), [["unanswered", "model_error"], ["unanswered", "aborted"]]);
  assert.equal((await pi.api("/messages", { content: "say 3" })).status, 202);
  await pi.done();
  assert.deepEqual(pi.asked(), ["say 1", "say 3"]);
  assert.deepEqual(pi.last().filter(({ role }) => role !== "system").map(({ role, content }) => [role, content]), [
    ["user", [{ type: "text", text: "say 1" }]],
    ["user", [{ type: "text", text: "(The message above was stopped before any work on it began.)" }]],
    ["user", [{ type: "text", text: "say 3" }]],
  ]);
});

test("pi: a stop keeps an answer that is already given", { timeout: 90_000 }, async (t) => {
  const pi = await queuedPiTurn(t, { idle: true });
  await stopAtIdle(t, pi);
  assert.deepEqual(pi.asked(), ["say 1"]);
  assert.equal(pi.waits(), 1, "there was no turn to interrupt and settle");
  const { entries, submissions } = await pi.journal();
  assert.deepEqual(submissions.map(({ status }) => status), ["done"]);
  assert.deepEqual(answers(entries), ["On say 1: done."]);
  assert.equal((await pi.row()).costUsd, 0.002);
});

test("pi: a turn that a queued message began goes on under the next runner", { timeout: 90_000 }, async (t) => {
  const pi = await queuedPiTurn(t);
  await pi.server.closeRunner();
  await pi.next();
  await until(() => pi.asked().length === 3, "the second request under the next runner");
  await pi.release();
  await pi.done();
  assert.deepEqual(pi.asked(), ["say 1", "say 2", "say 2"]);
  const { submissions, entries } = await pi.journal();
  assert.equal(entries.filter(({ kind, data }) => kind === KINDS.end && data.state === "stopped").length, 0);
  assert.deepEqual(submissions.map(({ status }) => status), ["done", "done"]);
  assert.deepEqual(answers(entries), ["On say 1: done.", "On say 2: done."]);
});
