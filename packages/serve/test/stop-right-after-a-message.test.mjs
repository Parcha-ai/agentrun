// A stop right after a message stops that message (runner/unbegun-messages.ts, loop/turn-messages.ts), on each session that
// takes terminals: Claude Code, Codex and pi. A terminal sends its message and then its stop, and the stop can reach the
// run before the message's turn has begun: while its door still holds it, or before the session has it. The stop is that
// message's: its turn ends before the model is asked, and the person's next message carries its words, once, with the note
// that it was stopped. Real sessions with a model of the test's own, on loopback or in the process; no key, no network.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { WebSocket } from "ws";
import { JournalSessionStore } from "../../run-adapters-claude-agent/dist/store.js";
import { CodexAttachHub } from "../../run-adapters-codex/dist/attach.js";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { verifyCodexBinary } from "../../run-adapters-codex/dist/verify.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { onPostgres } from "./store-target.mjs";
import { scratch } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";
import { wakeTarget } from "../dist/run-wakes.js";
import { attachMessage, startRunFront, STOP_NOT_KEPT, STOP_NOT_SURE } from "../dist/runner/codex-run-front.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { AS_CODEX, claude, heldIn, inJson, KEY, lost, lostAt, modelFor, onRunners, onWrite, pause, recordOf, settledOnce, stopped, storeOf, SUBJECTS, talking, TURN_OVER, until, wordsIn } from "./stop-after-message-support.mjs";

const NOTE = "stopped before any work on it began";
/** The booking of an answer. */
const ANSWERED = '%"rule":"answered"%';
const once1 = (text, words) => text.split(words).length - 1;
/** A request's conversation alone: its tools' own texts say "stopped" too. */
const conversation = (request) => {
  const { messages, input } = JSON.parse(request);
  return JSON.stringify(messages ?? input);
};
/** What stands behind a stopped message: the host's note, or Claude Code's own line once its model was asked with it. */
const TOLD = { Codex: /\(The messages? above (was|were) stopped before any work on (it|them) began\.\)/, "Claude Code": /\(The messages? above (was|were) stopped before any work on (it|them) began\.\)|No response requested\./ };

for (const [name, subject] of Object.entries(SUBJECTS)) {
  for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) test(`${name}, ${where}: a stop right after a message stops it before the model is asked, and the next message says so, once`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject, more);
    let asked = ["say 1"];
    assert.deepEqual(await talk.asked(), asked);
    for (const [n, ms] of [[2, 0], [4, 40], [6, 150]]) {
      const used = await talk.requests();
      const said = talk.say(`drop ${n}`);
      if (ms) await pause(ms);
      assert.equal(await talk.stop(), subject.stopped);
      // A terminal whose message never got a turn hears so, or hears nothing more of it than that it was taken.
      await talk.rested(`drop ${n}`);
      // The stop came at once: the model was never asked. After a moment the turn may have been running already.
      if (ms === 0) assert.deepEqual([await talk.asked(), await talk.requests()], [asked, used], "the model is not asked for the stopped message");
      asked = (await talk.asked()).filter((words) => words !== `drop ${n}`);
      await said;
      assert.equal(await talk.say(`say ${n + 1}`), undefined);
      await talk.answered(`say ${n + 1}`);
      await talk.rested(`say ${n + 1}`);
      assert.deepEqual((await talk.asked()).filter((words) => words !== `drop ${n}`), [...asked, `say ${n + 1}`], "the next message is one request");
      asked = await talk.asked();
      if (ms === 0) assert.deepEqual([once1(await talk.last(), `drop ${n}`), once1(await talk.last(), NOTE)], [1, 1], "it carries the stopped words and the note, once");
      assert.deepEqual((await talk.texts("user_message")).filter((text) => text.includes(`drop ${n}`)).length, 1, "on the timeline once");
    }
    // A stop with nothing running and nothing written changes nothing: the message after it is answered.
    assert.equal(await talk.stop(), subject.stopped);
    assert.equal(await talk.say("say 8"), undefined);
    await talk.answered("say 8");
  });

  // Each message stands on the record once its own check is back: `later` has the first one's come back after the second's.
  for (const later of name === "Codex" ? [0, 500] : [0]) test(`${name}: a stop while the message's check is still out stops that message, and of two messages the first alone${later ? ", its check back last" : ""}`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const secret = mintSecret();
    let slow = 0;
    const hook = await hookServer(t, async (res, sent) => {
      if (sent.kind === "message_check") await pause(slow && JSON.stringify(sent).includes("drop 3") ? slow + later : slow);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(sent.kind === "message_check" ? { verdict: "allow" } : {}));
    });
    const talk = await talking(t, subject, { launchHook: { url: hook.url, secret }, messageCheck: true });
    slow = 1_000;
    const said = talk.say("drop 2");
    await pause(200);
    assert.equal(await talk.stop(), subject.stopped);
    await said;
    await talk.rested("drop 2");
    assert.deepEqual(await talk.asked(), ["say 1"], "the model is not asked for the stopped message");
    const two = [talk.say("drop 3"), talk.say("say 4")];
    await pause(200);
    assert.equal(await talk.stop(), subject.stopped);
    await Promise.all(two);
    await talk.over("say 4");
    await talk.rested("drop 3");
    assert.equal(await talk.say("say 5"), undefined);
    await talk.over("say 5");
    assert.deepEqual(await talk.asked(), ["say 1", "say 4", "say 5"], "one stop stops one message");
    const page = (await talk.texts("user_message")).flatMap((text) => text.match(/\b(?:say|drop) \d/g) ?? []);
    assert.deepEqual([...page].sort(), ["drop 2", "drop 3", "say 1", "say 4", "say 5"], "each message on the timeline once");
    if (later) assert.ok(page.indexOf("say 4") < page.indexOf("drop 3"), "the second message is on the record first");
    // The first request with a stopped message's words is that of the message after it on the record: once, as stopped.
    const carried = (words) => page.slice(page.indexOf(words)).find((one) => one.startsWith("say"));
    for (const words of ["drop 2", "drop 3"]) {
      const [asked, text] = (await talk.requested()).find(([, text]) => text.includes(words)) ?? [];
      assert.deepEqual([asked, once1(text ?? "", words), /stopped before any work on (?:it|them) began/.test(text)], [carried(words), 1, true], `${words} is carried once, as stopped`);
    }
  });
}

for (const name of ["Claude Code", "pi"]) for (const [when, ms, between] of [["at once", 0, 0], ["at once, the message with the session", 1_500, 0], ["a moment apart", 1_500, 30], ["once the message's turn began", 1_500, undefined]]) {
  const subject = SUBJECTS[name];
  test(`${name}: a message waits behind a turn and two stops come ${when}: the first stops the turn, the second the message, which never runs again`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    assert.equal(await talk.say("drop 2"), undefined);
    await until(async () => (await talk.asked()).at(-1) === "drop 2", "the model asked for drop 2");
    assert.equal(await talk.say("drop 3"), undefined);
    await pause(ms);
    const first = talk.stop();
    // The second goes out while the first is not answered yet, but where it is for the message's own turn.
    if (between === undefined) await until(async () => (await talk.asked()).at(-1) === "drop 3", "the message's own turn");
    else if (between > 0) await pause(between);
    assert.deepEqual(await Promise.all([first, talk.stop()]), [subject.stopped, subject.stopped]);
    await talk.rested("drop 3");
    await pause(1_000);
    // A moment later the first may be done: the second stops the message unread, or in a turn of its own that has begun.
    const began = between === undefined || (between > 0 && (await talk.asked()).includes("drop 3"));
    const asked = ["say 1", "drop 2", ...(began ? ["drop 3"] : [])];
    assert.deepEqual(await talk.asked(), asked, "nothing of it runs after its stop");
    assert.equal(await talk.say("say 4"), undefined);
    await talk.answered("say 4");
    await talk.rested("say 4");
    assert.deepEqual(await talk.asked(), [...asked, "say 4"], "the next message is one request");
    assert.equal(once1(await talk.last(), "drop 3"), 1, "it carries the stopped words once");
    assert.equal((await talk.texts("user_message")).filter((text) => text.includes("drop 3")).length, 1, "on the timeline once");
  });
  if (ms === 0) test(`${name}: a message waits behind a turn, two stops come, and the next message is typed at once: it is one request, and each stands on the record once`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    assert.equal(await talk.say("drop 2"), undefined);
    await until(async () => (await talk.asked()).at(-1) === "drop 2", "the model asked for drop 2");
    assert.equal(await talk.say("drop 3"), undefined);
    await pause(1_500);
    // All three go out before the first is answered.
    assert.deepEqual(await Promise.all([talk.stop(), talk.stop(), talk.say("say 4")]), [subject.stopped, subject.stopped, undefined]);
    await talk.answered("say 4");
    await talk.rested("say 4");
    await pause(1_000);
    assert.deepEqual(await talk.asked(), ["say 1", "drop 2", "say 4"], "one request, and none for the stopped message");
    assert.equal(once1(await talk.last(), "drop 3"), 1, "it carries the stopped words once");
    const said = await talk.texts("user_message");
    assert.deepEqual(["drop 3", "say 4"].map((words) => said.filter((text) => text.includes(words)).length), [1, 1], "each on the timeline once");
  });
  if (ms === 0) test(`${name}: one stop with a message waiting behind the turn: the message is the next turn, once`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    assert.equal(await talk.say("drop 2"), undefined);
    await until(async () => (await talk.asked()).at(-1) === "drop 2", "the model asked for drop 2");
    assert.equal(await talk.say("say 3"), undefined);
    assert.equal(await talk.stop(), subject.stopped);
    await talk.answered("say 3");
    await talk.rested("say 3");
    assert.deepEqual(await talk.asked(), ["say 1", "drop 2", "say 3"]);
  });
}

// The stop is written in three steps: the message withdrawn from the session, the message on the record with its row taken,
// the stop. A runner that loses the run between them leaves the next one a message that is stopped all the same.
for (const [when, kind, more] of [
  ["once it is withdrawn", "kernel.submission", (db) => `${inJson(db, "NEW.record", "data", "kind")} = 'withdraw'`],
  ["once it is on the record", "agentrun.message", () => "NEW.record LIKE '%drop 3%'"],
]) test(`Claude Code: the run is lost to its runner ${when}, as a second stop stops a waiting message: the next runner never runs it, and the next message carries it`, { timeout: 300_000, skip: SUBJECTS["Claude Code"].skip }, async (t) => {
  const talk = await talking(t, SUBJECTS["Claude Code"]);
  const { api, store, data } = talk.server;
  assert.equal(await talk.say("drop 2"), undefined);
  await until(async () => (await talk.asked()).at(-1) === "drop 2", "the model asked for drop 2");
  assert.equal(await talk.say("drop 3"), undefined);
  await pause(1_500);
  const { epoch } = await store.runs.get(talk.id);
  const db = await storeOf(data);
  await onWrite(db, "lose_claim", "INSERT ON pi_entries", `NEW.run_id = '${talk.id}' AND ${inJson(db, "NEW.record", "kind")} = '${kind}' AND ${more(db)}`,
    `UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = NEW.run_id AND epoch = ${epoch}`);
  await db.close();
  void talk.stop().catch(() => {});
  void talk.stop().catch(() => {});
  await until(async () => (await store.runs.get(talk.id)).epoch > epoch + 1, "the next runner has the run", 90_000);
  await pause(3_000);
  assert.deepEqual(await talk.asked(), ["say 1", "drop 2"], "nothing of it runs");
  assert.ok((await store.commands(talk.id, 0)).every(({ takenAt, refused }) => takenAt !== null || refused !== null), "no row is owed");
  assert.equal((await api("POST", `/runs/${talk.id}/messages`, { content: "say 4" })).status, 202);
  await talk.answered("say 4");
  assert.deepEqual(await talk.asked(), ["say 1", "drop 2", "say 4"]);
  assert.equal(once1(await talk.last(), "drop 3"), 1, "it carries the stopped words once");
  assert.equal((await talk.texts("user_message")).filter((text) => text.includes("drop 3")).length, 1, "on the timeline once");
});

for (const [name, subject] of Object.entries(SUBJECTS)) {
  test(`${name}: a message, its stop and the next message typed at once: the next message is one request, and the message after the stopped one on the record carries its words`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    const asked = ["say 1"];
    for (const [n, ms] of [[2, 0], [4, 5], [6, 20]]) {
      const said = [talk.say(`drop ${n}`), talk.stop()];
      if (ms) await pause(ms);
      // The stopped message's own answer is its terminal's: Codex' hears that no turn of it was seen.
      assert.deepEqual((await Promise.all([...said, talk.say(`say ${n + 1}`)])).slice(1), [subject.stopped, undefined]);
      await talk.answered(`say ${n + 1}`);
      await talk.rested(`say ${n + 1}`);
      asked.push(`say ${n + 1}`);
      assert.deepEqual(await talk.asked(), asked);
    }
    assert.equal(await talk.say("say 8"), undefined);
    await talk.over("say 8");
    assert.deepEqual(await talk.asked(), [...asked, "say 8"]);
    const page = (await talk.texts("user_message")).flatMap((text) => text.match(/\b(?:say|drop) \d/g) ?? []);
    const sent = ["say 1", "drop 2", "say 3", "drop 4", "say 5", "drop 6", "say 7", "say 8"];
    // Codex' two messages typed at once stand on the record as their checks come back.
    assert.deepEqual(name === "Codex" ? [...page].sort() : page, name === "Codex" ? [...sent].sort() : sent, "each message on the timeline once");
    // The first request with a stopped message's words is that of the message after it on the record. What follows them:
    // earlier messages' notes, where the whole conversation is in the request, stand before them.
    for (const words of ["drop 2", "drop 4", "drop 6"]) {
      const [by, text] = (await talk.requested()).find(([, text]) => text.includes(words)) ?? [];
      const [, ...after] = (text ?? "").split(words);
      const next = page.slice(page.indexOf(words)).find((one) => one.startsWith("say"));
      assert.deepEqual([by, after.length, after.join("").match(/stopped before any work on (?:it|them) began/g)?.length], [next, 1, 1], `${next} carries ${words} and the note, once`);
    }
  });
}

// The stop is on the message's row before its terminal hears that it is done: a runner lost right after that write leaves
// the next one a message that is stopped, on each of the three.
for (const [name, subject] of Object.entries(SUBJECTS)) for (const [where, more] of [["in the runner", {}], ...(name === "Claude Code" ? [["in a run's own process", { childRuns: {} }]] : [])]) {
  test(`${name}, ${where}: the run is lost to its runner between a stop kept for a message and its turn: the next runner never runs it, and runs the message behind it`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const secret = mintSecret();
    let slow = 0;
    const hook = await hookServer(t, async (res, sent) => {
      if (sent.kind === "message_check") await pause(slow);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(sent.kind === "message_check" ? { verdict: "allow" } : {}));
    });
    const talk = await talking(t, subject, { launchHook: { url: hook.url, secret }, messageCheck: true, ...more });
    const { store, data } = talk.server;
    const { epoch } = await store.runs.get(talk.id);
    const db = await storeOf(data);
    await onWrite(db, "lose_claim", "UPDATE OF body ON commands", `NEW.run_id = '${talk.id}' AND ${inJson(db, "NEW.body", "stopped")} = ${db.kind === "postgres" ? "'true'" : 1}`,
      `UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = NEW.run_id AND epoch = ${epoch}`);
    await db.close();
    slow = 1_000;
    void talk.say("drop 2").catch(() => {});
    await pause(200);
    void talk.stop().catch(() => {});
    await until(async () => (await store.runs.get(talk.id)).epoch > epoch + 1, "the next runner has the run", 90_000);
    slow = 0;
    assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
    await talk.answered("say 3");
    assert.deepEqual(await talk.asked(), ["say 1", "say 3"], "the model is never asked for the stopped message");
    assert.equal(once1(await talk.last(), "drop 2"), 1, "the next message carries its words once");
    assert.equal((await talk.texts("user_message")).filter((text) => text.includes("drop 2")).length, 1, "on the timeline once");
    assert.ok((await store.commands(talk.id, 0)).every(({ takenAt, refused }) => takenAt !== null || refused !== null), "no row is owed");
  });
}

test("a stop while a message's check is out ends with the message when the check refuses it: the next message is answered", { timeout: 300_000, skip: SUBJECTS["Claude Code"].skip }, async (t) => {
  const secret = mintSecret();
  const hook = await hookServer(t, async (res, sent) => {
    const refused = sent.kind === "message_check" && sent.text === "refuse 2";
    if (refused) await pause(1_000);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(sent.kind !== "message_check" ? {} : refused ? { verdict: "refuse", message: "Not here." } : { verdict: "allow" }));
  });
  const talk = await talking(t, SUBJECTS["Claude Code"], { launchHook: { url: hook.url, secret }, messageCheck: true });
  const said = talk.say("refuse 2");
  await pause(200);
  assert.equal(await talk.stop(), SUBJECTS["Claude Code"].stopped);
  assert.match((await said)?.message ?? "", /Not here\./, "the message is refused in the host's words");
  for (const words of ["say 3", "say 4"]) {
    assert.equal(await talk.say(words), undefined);
    await talk.answered(words);
    await talk.rested(words);
  }
  assert.deepEqual(await talk.asked(), ["say 1", "say 3", "say 4"], "the next message is asked for, and none is stopped");
  assert.equal(once1(await talk.last(), "refuse 2"), 0, "the refused message is in no later request");
  assert.ok(!(await talk.texts("user_message")).some((text) => text.includes("refuse 2")), "nor on the run's record");
});

test("a stop that names a turn is that turn's alone: pressed twice while a message's check is out, the message is answered", { timeout: 300_000 }, async (t) => {
  const secret = mintSecret();
  let slow = 0;
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind === "message_check") await pause(slow);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(sent.kind === "message_check" ? { verdict: "allow" } : {}));
  });
  const talk = await talking(t, SUBJECTS.Codex, { launchHook: { url: hook.url, secret }, messageCheck: true });
  assert.equal(await talk.say("drop 2"), undefined);
  await until(async () => (await talk.asked()).at(-1) === "drop 2", "the model asked for drop 2");
  const turn = talk.turn();
  slow = 1_000;
  const steered = talk.steer("say 3", turn);
  await pause(200);
  assert.equal((await Promise.all([talk.stop(turn), talk.stop(turn)]))[0], SUBJECTS.Codex.stopped);
  assert.equal(await steered, undefined);
  await talk.answered("say 3");
  await talk.rested("say 3");
  assert.deepEqual(await talk.asked(), ["say 1", "drop 2", "say 3"], "the turn is stopped, and the message behind it is asked for once");
});

/** A front whose turn is on its way out (no turn "running"), a Codex client on it, and a door the test answers for. */
async function frontWith(t, door, options = {}) {
  const hub = new CodexAttachHub();
  hub.link({ init: {}, threadId: "th-1", request: async () => ({}) });
  const session = { turning: false, attach: (client, door) => hub.join(client, door) };
  const front = await startRunFront({ ...options, session, door, listen: { bind: "127.0.0.1" }, redact: (text) => text });
  t.after(() => front.close());
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: { authorization: `Bearer ${front.token}` } });
  t.after(() => ws.terminate());
  const got = [];
  ws.on("message", (data) => got.push(JSON.parse(String(data))));
  await once(ws, "open");
  hub.notify({ method: "turn/started", params: { threadId: "th-1", turn: { id: "tu-1" } } });
  const message = randomUUID();
  ws.send(JSON.stringify({ id: 1, method: "turn/steer", params: { threadId: "th-1", expectedTurnId: "tu-1", clientUserMessageId: message, input: [{ type: "text", text: "say 3" }] } }));
  return {
    front, message,
    answered: (id) => got.some((frame) => frame.id === id),
    stop: async (id, named) => {
      ws.send(JSON.stringify({ id, method: "turn/interrupt", params: { threadId: "th-1", ...named } }));
      await until(() => got.some((frame) => frame.id === id), "the stop answered");
      return got.find((frame) => frame.id === id);
    },
  };
}

test("while a stopped turn is ending, a stop that names it is not kept for the message behind it; one that names none is, and is answered once it is on the message's row", { timeout: 60_000 }, async (t) => {
  let stops = 0;
  let passed;
  const wrote = [];
  const { front, message, stop, answered } = await frontWith(t, {
    submit: () => new Promise((resolve) => (passed = resolve)),
    interrupt: async () => void stops++,
    stopWaiting: async (id) => (wrote.push(id), true),
  });
  assert.deepEqual((await stop(2, { turnId: "tu-1" })).result, {});
  assert.deepEqual([stops, front.stopped(message)], [1, false], "the turn's own stop");
  const kept = stop(3, {});
  await until(() => front.stopped(message), "the message's stop kept");
  await pause(200);
  assert.deepEqual([answered(3), wrote], [false, []], "the message's check is out: nothing is said to be done");
  passed();
  assert.deepEqual((await kept).result, {});
  assert.deepEqual([stops, wrote, front.stopped(message)], [1, [message], true]);
});

test("a stop kept for a message whose row cannot be written is not said to be done, stays kept in this runner, and the next stop is that message's again", { timeout: 60_000 }, async (t) => {
  let answers = async () => { throw new Error("the store took no write"); };
  const { front, message, stop } = await frontWith(t, { submit: async () => {}, interrupt: assert.fail, stopWaiting: (id) => answers(id) });
  const { result, error } = await stop(2, {});
  assert.deepEqual([result, error?.message], [undefined, STOP_NOT_KEPT]);
  assert.equal(front.stopped(message), true);
  answers = async (id) => (assert.equal(id, message), true);
  assert.deepEqual((await stop(3, {})).result, {});
  assert.equal(front.stopped(message), true);
});

test("a stop kept for a message this runner has taken, its turn not begun, is done and stays kept; the next stop is not spent on it", { timeout: 60_000 }, async (t) => {
  let stops = 0;
  const { front, message, stop } = await frontWith(t, { submit: async () => {}, interrupt: async () => void (stops += 1), stopWaiting: async () => false });
  assert.deepEqual((await stop(2, {})).result, {});
  assert.deepEqual([front.stopped(message), stops], [true, 0]);
  assert.deepEqual((await stop(3, {})).result, {});
  assert.deepEqual([front.stopped(message), stops], [true, 1]);
});

test("a stop kept for a message whose check stays out is answered in time with no error, and written once the check is back; the next stop is not spent on that message", { timeout: 60_000 }, async (t) => {
  let passed;
  let stops = 0;
  const wrote = [];
  const { front, message, stop } = await frontWith(t, { submit: () => new Promise((resolve) => (passed ??= resolve)), interrupt: async () => void (stops += 1), stopWaiting: async (id) => (wrote.push(id), true) }, { stopWaitMs: 300 });
  assert.deepEqual((await stop(2, {})).result, {});
  assert.deepEqual((await stop(3, {})).result, {});
  assert.deepEqual([front.stopped(message), wrote, stops], [true, [], 1]);
  passed();
  await until(() => wrote.length === 1, "the stop written all the same");
  assert.deepEqual([front.stopped(message), wrote], [true, [message]]);
});

test("a stop of the turn cuts it first, and is answered once it is on the run's record; where it is not there in time, or not taken, it is not said to be done, and the next one is", { timeout: 60_000 }, async (t) => {
  const seen = [];
  let keep;
  const { stop, answered } = await frontWith(t, { submit: async () => {}, interrupt: async () => void seen.push("cut") }, { stopWaitMs: 300, pressed: async () => () => (seen.push("kept"), keep()) });
  const turn = { turnId: "tu-1" };
  const there = Promise.withResolvers();
  keep = () => there.promise;
  const first = stop(2, turn);
  await until(() => seen.length === 2, "the stop goes to the record");
  assert.deepEqual([seen, answered(2)], [["cut", "kept"], false]);
  there.resolve();
  assert.deepEqual((await first).result, {});
  for (const [id, late] of [[3, () => new Promise(() => {})], [4, async () => { throw new Error("the store took no write"); }]]) {
    keep = late;
    const { result, error } = await stop(id, turn);
    assert.deepEqual([result, error?.message], [undefined, STOP_NOT_SURE]);
  }
  keep = async () => {};
  assert.deepEqual((await stop(5, turn)).result, {});
  assert.deepEqual(seen, ["cut", "kept", "cut", "kept", "cut", "kept", "cut", "kept"]);
});

test("a message stopped while it waits and sent again under its id is one message, still stopped; a caller's own `stopped` reaches no message's row", { timeout: 300_000, skip: SUBJECTS["Claude Code"].skip }, async (t) => {
  const talk = await talking(t, SUBJECTS["Claude Code"]);
  const { store, sealKey, data } = talk.server;
  assert.equal(await talk.say("drop 2"), undefined);
  await until(async () => (await talk.asked()).at(-1) === "drop 2", "the model asked for drop 2");
  const said = await talk.api("POST", "/messages", { content: "say 3", stopped: true });
  assert.deepEqual([said.status, said.body.error.fields[0].field], [422, "stopped"]);
  const id = randomUUID();
  const send = (again) => attachMessage(store, sealKey, talk.id, "drop 3", id, async () => {}, undefined, data, undefined, again);
  await send(false);
  const run = await store.runs.get(talk.id);
  assert.equal(await store.stopWaiting({ runId: talk.id, runner: run.runner, epoch: run.epoch }, id), true);
  await send(true);
  const rows = (await store.commands(talk.id, 0)).filter(({ body }) => body?.message_id === id);
  assert.deepEqual(rows.map(({ body }) => [body.text, body.stopped]), [["drop 3", true]]);
  assert.ok((await store.commands(talk.id, 0)).every(({ body }) => body?.message_id === id || body?.stopped === undefined));
  await talk.stop();
});

test("a stop kept for a message whose turn begins as the stop is written stopped that turn: it is done", { timeout: 60_000 }, async (t) => {
  let began;
  const { front, message, stop } = await frontWith(t, { submit: async () => {}, interrupt: assert.fail, stopWaiting: async (id) => ((began = front.begun(id)), false) });
  assert.deepEqual((await stop(2, {})).result, {});
  assert.deepEqual([began, front.stopped(message)], [true, false]);
});

for (const [name, subject] of Object.entries(SUBJECTS)) {
  test(`${name}: a message sent as another turn's end reaches its terminal has a turn of its own, and a stop right after it stops it`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    // `after`: how long after the end the message is sent, the session done with that turn by then or not yet. `ms`: its stop.
    for (const [n, after, ms] of [[2, 0, 0], [5, 0, 60], [8, 0, 120], [11, 90, 130]]) {
      const ends = talk.ends();
      assert.equal(await talk.say(`say ${n}`), undefined);
      for (const end = Date.now() + 30_000; talk.ends() === ends; await pause(1)) assert.ok(Date.now() < end, `the end of say ${n} is sent`);
      if (after) await pause(after);
      const said = talk.say(`drop ${n + 1}`);
      if (ms) await pause(ms);
      assert.equal(await talk.stop(), subject.stopped);
      const asked = (await talk.asked()).length;
      await talk.rested(`drop ${n + 1}`);
      if (ms === 0) assert.equal((await talk.asked()).at(-1), `say ${n}`, "the model is not asked for the stopped message");
      assert.equal((await talk.asked()).length, asked, `nothing is asked after the stop, sent ${after} and ${ms} ms on`);
      await said;
      const before = (await talk.asked()).length;
      assert.equal(await talk.say(`say ${n + 2}`), undefined);
      await talk.answered(`say ${n + 2}`);
      await talk.rested(`say ${n + 2}`);
      assert.deepEqual((await talk.asked()).slice(before), [`say ${n + 2}`], "the next message is one request, and the stopped one none after its stop");
      assert.equal((await talk.texts("user_message")).filter((text) => text.includes(`drop ${n + 1}`)).length, 1, "on the timeline once");
    }
  });
}

/** The sessions with sub-agents of their own, on their real programs: how the model starts one, given `task`. Codex's
 *  terminal stops its main thread alone while they work, as Codex's own does (docs/codex-attach.md): there the stop is the
 *  run's own, `byRun`, which ends them all. */
const pinned = verifyCodexBinary(findCodex());
/** A shared server runs Codex's own code mode in a jail alone, and this suite's on Postgres has none: there, a model without it. */
const HELPED_MODEL = onPostgres ? "gpt-6-classic-test" : "gpt-6.1-sol";
const HELPED = {
  "Claude Code": {
    ...SUBJECTS["Claude Code"], id: "claude-agent",
    spawn: (task) => ({ name: "Agent", input: { description: "helper", prompt: task, subagent_type: "general-purpose" } }),
  },
  Codex: {
    ...SUBJECTS.Codex, id: "codex", byRun: true, skip: pinned instanceof Error && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" && pinned.message,
    env: ({ url }) => ({ AGENT_MODEL_BASE_URL: url, AGENT_MODEL: HELPED_MODEL, AGENT_MODEL_API_KEY: KEY, AGENT_MODEL_PRICE: "1,2,0.5" }),
    spawn: (task) => ({ namespace: "collaboration", name: "spawn_agent", input: { task_name: "helper", message: task, fork_turns: "none" } }),
  },
};
for (const [name, subject] of Object.entries(HELPED)) for (const act of ["a message", "a stop", "a message, then a stop"]) {
  test(`${name}: ${act} while the main conversation rests and its sub-agent works is that turn's`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const TASK = "look after the garden";
    let finish, spawned = false, working = 0;
    const work = new Promise((resolve) => (finish = resolve));
    t.after(() => finish());
    const helpers = ({ body }) => wordsIn(body).length === 0 && JSON.stringify(body).includes(TASK);
    const model = async () => {
      const gateway = await startFauxGateway({
        text: (request) => (helpers(request) ? "the garden is done" : `On ${wordsIn(request.body).at(-1)}: done.`),
        call: ({ body }) => (wordsIn(body).at(-1) === "say 2" && !spawned ? ((spawned = true), subject.spawn(TASK)) : undefined),
        wait: async (request) => void (helpers(request) && ((working += 1), await work)),
      });
      t.after(() => gateway.close());
      return { url: gateway.url, bodies: async () => gateway.requests.filter(({ method }) => method === "POST").map(({ body }) => body) };
    };
    const talk = await talking(t, { ...subject, model, env: async (at) => ({ ...(await subject.env(at, t)), AGENTRUN_SUBAGENTS_HARNESSES: subject.id }) });
    const ends = talk.ends();
    assert.equal(await talk.say("say 2"), undefined);
    await until(() => talk.ends() > ends && working === 1, "the main conversation at rest, its sub-agent at work", 60_000);
    if (act === "a message") {
      assert.equal(await talk.say("say 3"), undefined);
      await until(async () => (await talk.asked()).includes("say 3"), "the model asked for say 3 while the sub-agent works");
      await until(() => talk.ends() > ends + 1, "say 3 answered in the terminal");
      finish();
      await talk.rested("say 3");
      assert.ok((await talk.last()).includes("the garden is done"), "the sub-agent's answer is read");
    } else {
      const said = act === "a stop" ? undefined : talk.say("say 3");
      // The run's stop lets its terminals go: the message is answered before it. And it is on the run's record before it: one
      // that still waits for its runner at a stop is the run's next turn (run-patch.ts refuseLeftovers).
      if (subject.byRun) {
        assert.equal(await said, undefined);
        if (said) await until(async () => (await talk.texts("user_message")).some((text) => text.includes("say 3")), "say 3 on the run's record");
        assert.equal((await talk.api("POST", "/stop", {})).status, 200);
      }
      else assert.equal(await talk.stop(), subject.stopped);
      await said;
      // Its sub-agent never answers: a run between turns is one whose sub-agent was stopped.
      const now = async () => (await talk.api("GET", "")).body;
      await until(async () => (subject.byRun ? (await now()).pending?.kind === "stopped" : (await now()).state === "idle"), "the run between turns")
        .catch(async ({ message }) => { const { state, status, pending } = await now(); assert.fail(`${message}: ${JSON.stringify({ state, status, pending })}`); });
      const asked = await talk.asked();
      finish();
      await pause(1_000);
      assert.deepEqual(await talk.asked(), asked, "nothing is asked after the stop");
    }
    if (subject.byRun && act !== "a message") assert.equal((await talk.api("POST", "/messages", { content: "say 4" })).status, 202);
    else assert.equal(await talk.say("say 4"), undefined);
    await talk.answered("say 4");
    await talk.rested("say 4");
    t.diagnostic(JSON.stringify({ asked: await talk.asked(), said: await talk.texts("user_message") }));
    assert.equal(working, 1);
  });
}

// The end of a turn is on the terminal before the run has counted what the turn cost.
for (const [name, subject] of Object.entries(HELPED)) {
  test(`${name}: a message sent as the end of the turn that took the run to its cap reaches its terminal waits for the raise, and is asked for once`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const usage = { input: 10, output: 2 };
    const env = async (at) => ({ ...(await subject.env(at, t)), ...(name === "Codex" ? { AGENT_MODEL_PRICE: "1,10,0.5" } : {}) });
    const talk = await talking(t, { ...subject, env, model: (test) => modelFor(test, usage) }, { run: { max_cost_usd: 0.6, raises: "never" } });
    usage.output = 59_500; // all but half a cent, at $10 a million
    const ends = talk.ends();
    assert.equal(await talk.say("say 2"), undefined);
    for (const end = Date.now() + 30_000; talk.ends() === ends; await pause(1)) assert.ok(Date.now() < end, "the end of say 2 is sent");
    const refused = await talk.say("say 3");
    usage.output = 2;
    assert.equal(refused, undefined);
    await until(async () => (await talk.api("GET", "")).body.pending?.kind === "budget", "parked for a raise", 60_000);
    assert.deepEqual(await talk.asked(), ["say 1", "say 2"], "the model is not asked past the cap");
    assert.equal((await talk.api("PATCH", "", { max_cost_usd: 5 })).status, 200);
    await talk.answered("say 3");
    await pause(1_000);
    t.diagnostic(JSON.stringify({ asked: await talk.asked(), said: await talk.texts("user_message"), answers: await talk.texts("final_answer") }));
    assert.equal((await talk.texts("user_message")).filter((text) => text.includes("say 3")).length, 1, "on the timeline once");
  });
}

/** The run lost to its runner as its turn works, the next one held with its session open and nothing driving it: `go`. */
async function takenOver(t, { server: { store, data }, id }) {
  const { epoch } = await store.runs.get(id);
  const [held, go] = [Promise.withResolvers(), Promise.withResolvers()];
  t.after(() => go.resolve());
  const { open } = Harness;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open.apply(Harness, args);
    const { root } = harness;
    harness.root = async (...asked) => {
      // The front this answers with is the present claim's alone (agentAttaches.of).
      if ((await store.runs.get(id)).epoch > epoch + 1 && (await store.agentAttaches.of(id)).length > 0) {
        held.resolve();
        await go.promise;
      }
      return root.apply(harness, asked);
    };
    return harness;
  });
  const db = await storeOf(data);
  await db.exec(`UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = '${id}' AND epoch = ${epoch}`);
  await db.close();
  await Promise.race([held.promise, pause(90_000).then(() => assert.fail("the next runner never opened the session"))]);
  return () => go.resolve();
}

for (const [name, subject] of Object.entries(SUBJECTS)) {
  for (const says of name === "pi" ? [undefined] : [undefined, "say 7"]) test(`${name}: a turn that works as its run is lost goes on with the next runner when nobody stops it${says ? ", with a message sent meanwhile" : ""}`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    await talk.begins("drop 2");
    const posted = await talk.posted();
    const go = await takenOver(t, talk);
    if (says) assert.equal((await talk.api("POST", "/messages", { content: says }).finally(() => pause(1_500))).status, 202);
    go();
    await until(async () => (await talk.posted()) > posted, "the model asked again", 60_000);
    if (says) await talk.answered(says).then(() => once2(talk, says)); // pi asks its step again first, left open here
  });

  test(`${name}: a stop from the run's page while the next runner takes its turn up ends that turn, and the message after it is answered`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    await talk.begins("drop 2");
    const posted = await talk.posted();
    const go = await takenOver(t, talk);
    const stopped = talk.api("POST", "/stop", {});
    await pause(1_000);
    go();
    assert.equal((await stopped).status, 200);
    await talk.rested("drop 2");
    assert.equal((await talk.api("GET", "")).body.pending?.kind, "stopped");
    assert.equal(await talk.posted(), posted, "the model is not asked for it again");
    assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
    await talk.over("say 3");
    assert.deepEqual([(await talk.asked()).at(-1), await talk.posted()], ["say 3", posted + 1], "the message has its turn, and the stopped one no other");
  });

  // The same from its terminal.
  if (name === "pi") for (const waits of [undefined, "behind it", "sent right after the stop"]) test(`${name}: a stop pressed while the next runner takes the run's turn up ends that turn, and the message ${waits ?? "after its end"} is answered`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    await talk.begins("drop 2");
    const next = async () => assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
    if (waits === "behind it") await next();
    const posted = await talk.posted();
    const go = await takenOver(t, talk);
    const terminal = await talk.rejoined();
    const stopped = terminal.stop();
    // The next runner goes on only once the stop is with its front.
    await pause(1_000);
    if (waits === "sent right after the stop") await next();
    go();
    assert.equal(await stopped, subject.stopped);
    if (!waits) {
      await until(() => terminal.ends() > 0, "its terminal hears that the turn ended", 60_000);
      await talk.rested("drop 2");
      assert.equal(await talk.posted(), posted, "the model is not asked for it again");
      assert.equal(await terminal.say("say 3"), undefined);
    }
    await talk.over("say 3");
    assert.deepEqual([(await talk.asked()).at(-1), await talk.posted()], ["say 3", posted + 1], "the message has its turn, and the stopped one no other");
    const rows = await talk.texts("user_message");
    assert.deepEqual(["drop 2", "say 3"].map((words) => rows.filter((text) => text.includes(words)).length), [1, 1], "each on the timeline once");
  });
}

for (const [name, subject] of Object.entries(SUBJECTS)) for (const [when, ms, claimed, next, at] of [["right behind it", 0], ...(name === "pi" ? [["300 ms after a runner has the run", 300, true], ["a second after a runner has the run", 1_000, true]] : [["300 ms behind it", 300], ["a second behind it", 1_000]]), ["once a runner has the run", 0, true], ["a moment after a runner has the run", 30, true], ["once a runner has the run, the next message right behind it,", 0, true, "message"], ["once a runner has the run, a trigger's event next,", 0, true, "event"],
  ["once a runner has the run, a wake of the run's own right behind it,", 0, true, "wake"], ["once a runner has the run, that runner then lost,", 0, true, "lost"], ["once a runner has the run, the runner after it lost,", 0, true, "lost after", "%Run isolation%"],
  ...(name === "pi" ? [["once a runner has the run, a second runner after it,", 0, true, "lost after", TURN_OVER], ["once a runner has the run, a third runner after it,", 0, true, "lost after", ANSWERED]] : [])]) {
  test(`${name}: a message wakes a run paused with nothing to do, and a stop ${when} stops that message: the model is not asked with it, and the next message is answered once`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const env = async (model, t) => {
      const given = await subject.env(model, t);
      return { ...given, AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ ...JSON.parse(given.AGENTRUN_SERVE_CODEX_STANDIN ?? "{}"), attachIdleMs: 3_000 }) };
    };
    const talk = await talking(t, { ...subject, env }, next === "event" ? { run: { max_cost_usd: 5 } } : {});
    await until(async () => (await talk.server.store.runs.get(talk.id)).state === "parked", "the run paused", 60_000);
    const posted = await talk.posted();
    assert.equal((await talk.api("POST", "/messages", { content: "drop 2" })).status, 202);
    if (claimed) await until(async () => { const { runner, state } = await talk.server.store.runs.get(talk.id); return runner !== null && state !== "parked"; }, "a runner has the run", 60_000);
    await pause(ms);
    const stopping = talk.api("POST", "/stop", {});
    const { store } = talk.server;
    if (next) await until(async () => (await store.commands(talk.id, 0)).some(({ kind }) => kind === "stop"), "the stop on the run's rows");
    if (next === "lost") await lost(talk);
    if (next === "wake") {
      await store.triggers.create({ id: "own-1", agentId: "one", name: "own-1", enabled: true, source: { kind: "schedule", at: new Date(Date.now() + 3_600_000).toISOString() }, target: wakeTarget(talk.id, { by: "run", reason: "Look again." }), nextAt: Date.now() + 3_600_000, catchupWindowS: 3_600 });
      await store.command(talk.id, { kind: "steer", body: { text: "look again", answers: false, origin: { kind: "trigger", trigger_id: "own-1", source: "schedule" } } }).catch(() => undefined);
    }
    const behind = next === "message" ? talk.api("POST", "/messages", { content: "say 3" }) : undefined;
    const stop = await stopping;
    assert.deepEqual([stop.status, stop.body.stopped], [200, true]);
    // The later the stop, the further the run woke: a request that had left by then is the stopped turn's.
    const out = (await talk.posted()) - posted;
    t.diagnostic(`${out} requests out as the stop was answered`);
    if (when === "right behind it") assert.equal(out, 0);
    if (next === "event") {
      // A trigger's event opens no run a person stopped, and the stopped message is not asked for it either.
      const made = await talk.server.api("POST", "/triggers", { name: "later", source: { kind: "schedule", at: new Date(Date.now() + 2_000).toISOString() }, target: { kind: "message_run", run_id: talk.id, input: { content: "look again" } } });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      await until(async () => (await store.triggers.firings(made.body.id)).some(({ status }) => status !== "due"), "the event settled", 60_000);
      assert.equal((await talk.posted()) - posted - out, 0);
    }
    if (next === "wake") {
      // The stop ended the run's wakes: one that comes right behind it opens nothing.
      await until(async () => (await store.runs.get(talk.id)).state === "stopped", "the run stopped");
      assert.deepEqual((await store.commands(talk.id, 0)).filter(({ body, takenAt, refused }) => body?.text === "look again" && (takenAt === null || refused === null)), []);
      assert.equal((await talk.posted()) - posted - out, 0);
    }
    const lostFrom = at && (await lostAt(talk, at, { next: true }));
    assert.equal((await (behind ?? talk.api("POST", "/messages", { content: "say 3" }))).status, 202);
    await talk.over("say 3");
    // Lost as the message's own turn ended, the run has its answer before another runner has the run.
    if (at) await until(async () => (await store.runs.get(talk.id)).epoch > lostFrom + 1, `another runner has the run once claim ${lostFrom} is lost`);
    // One that left as the stop was on its way to the runner is that turn's too. The next message's answer lost with its
    // runner is asked for again.
    const asked = (await talk.asked()).filter((one) => one !== "say 1");
    const more = (await talk.posted()) - posted - out;
    const told = `asked ${JSON.stringify(asked)}, ${out} of them as the stop was answered; the run's record: ${await recordOf(talk)}`;
    assert.ok(asked.filter((one) => one === "drop 2").length <= 1, `the stopped message is not asked again: ${told}`);
    assert.ok(when === "right behind it" ? more === 1 : more + out <= (at === ANSWERED ? 3 : 2), `${more} requests after the stop: ${told}`);
    assert.equal(asked.at(-1), "say 3", told);
    await once2(talk, "say 3", at === ANSWERED ? 2 : 1);
    // Stopped before a runner had it, it is refused with words that say so; after, it stands on the timeline once. A CLI
    // that was being handed the message, or a runner lost as it sent it, leaves words that say that.
    const words = name !== "pi" || next?.startsWith("lost") ? /stopped (?:before|as) this message/ : /stopped before this message/;
    const refused = (await talk.server.store.commands(talk.id, 0)).filter(({ body, refused }) => body?.text === "drop 2" && words.test(refused ?? "")).length;
    const shown = (await talk.texts("user_message")).filter((text) => text.includes("drop 2")).length;
    assert.equal(refused + shown, 1, "the stopped message is told of once");
    // One that pi's conversation holds is said to be stopped right behind it, once, whichever runner ended its turn.
    if (name === "pi" && shown) assert.equal((await talk.last()).split(NOTE).length - 1, 1, `the model is told that a person stopped it: ${told}`);
  });
}

for (const after of ["and that runner is lost", "and that runner writes its end"]) test(`pi: the run's host stops it right after a runner has it for a message, ${after}: the model is not told that a person stopped the message`, { timeout: 300_000 }, async (t) => {
  const env = async (model, t) => ({ ...(await SUBJECTS.pi.env(model, t)), AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ attachIdleMs: 3_000 }) });
  const talk = await talking(t, { ...SUBJECTS.pi, env });
  const { store } = talk.server;
  await until(async () => (await store.runs.get(talk.id)).state === "parked", "the run paused", 60_000);
  assert.equal((await talk.api("POST", "/messages", { content: "drop 2" })).status, 202);
  await until(async () => { const { runner, state } = await store.runs.get(talk.id); return runner !== null && state !== "parked"; }, "a runner has the run", 60_000);
  // As the server writes a stop that its launch hook's host sends.
  await store.command(talk.id, { kind: "stop", body: { by_host: true } });
  if (after === "and that runner is lost") await lost(talk);
  await until(async () => (await store.runs.get(talk.id)).state === "stopped", "the run stopped", 90_000);
  assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
  await talk.over("say 3");
  assert.equal((await talk.last()).split(NOTE).length - 1, 0);
  assert.ok((await talk.asked()).filter((one) => one === "drop 2").length <= 1, "never asked twice");
});

for (const by of ["its terminal", "the run's page"]) for (const waiting of [["say 3"], ["say 3", "say 4"]]) {
  test(`pi: ${waiting.length === 1 ? "a message that waits" : "two messages that wait"} as a person stops the turn from ${by}: the next runner answers each once`, { timeout: 300_000 }, async (t) => {
    const talk = await talking(t, SUBJECTS.pi);
    const { store, data } = talk.server;
    await talk.begins("drop 2");
    for (const content of waiting) assert.equal((await talk.api("POST", "/messages", { content })).status, 202);
    const posted = await talk.posted();
    const { epoch } = await store.runs.get(talk.id);
    const db = await storeOf(data);
    const [table, stop] = by === "its terminal" ? ["pi_entries", `${inJson(db, "NEW.record", "kind")} = 'agentrun.phase' AND NEW.record LIKE '%the turn was stopped%'`] : ["commands", "NEW.kind = 'stop'"];
    await onWrite(db, "lose_claim", `INSERT ON ${table}`, `NEW.run_id = '${talk.id}' AND ${stop}`,
      `UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = NEW.run_id AND epoch = ${epoch}`);
    await db.close();
    if (by === "its terminal") void talk.stop().catch(() => {});
    else await talk.api("POST", "/stop", {});
    await until(async () => (await store.runs.get(talk.id)).epoch > epoch + 1, "the next runner has the run", 90_000);
    await talk.over(waiting.at(-1));
    for (const words of waiting) {
      await once2(talk, words);
      assert.equal((await talk.texts("final_answer")).filter((text) => text.includes(words)).length, 1, `${words} has one answer`);
    }
    assert.equal((await talk.asked()).filter((one) => one === "drop 2").length, 1, "the stopped one is not asked again");
    assert.equal((await talk.posted()) - posted, waiting.length, "one request for each message");
    const turns = (await journalRecords(store.readJournal(talk.id), BACKGROUND_CONTEXT)).entries.filter(({ kind }) => kind === "runner.turn").map((one) => one.data.turn);
    assert.equal(new Set(turns).size, turns.length, "no request is booked twice");
    t.diagnostic(`${turns.length} bookings, ${await talk.posted()} requests`);
  });
}

test("pi: a message to a run paused with nothing to do, stopped before the model is asked with it, is not asked again by the next runner, and the message after it is asked once", { timeout: 300_000 }, async (t) => {
  const { pi } = SUBJECTS;
  const env = async (model, t) => {
    const given = await pi.env(model, t);
    return { ...given, AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ ...JSON.parse(given.AGENTRUN_SERVE_CODEX_STANDIN ?? "{}"), attachIdleMs: 3_000 }) };
  };
  const talk = await talking(t, { ...pi, env });
  const { store, data } = talk.server;
  await until(async () => (await store.runs.get(talk.id)).state === "parked", "the run paused", 60_000);
  const posted = await talk.posted();
  const db = await storeOf(data);
  await onWrite(db, "lose_claim", "INSERT ON pi_entries", `NEW.run_id = '${talk.id}' AND ${inJson(db, "NEW.record", "kind")} = 'runner.request' AND ${inJson(db, "NEW.record", "data", "turn")} = ${db.kind === "postgres" ? "'2'" : 2}`,
    `INSERT INTO commands (run_id, kind, body, created_at) VALUES (NEW.run_id, 'stop', '{}', ${Date.now()});
    UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = NEW.run_id`);
  await db.close();
  assert.equal((await talk.api("POST", "/messages", { content: "drop 2" })).status, 202);
  await until(async () => (await store.runs.get(talk.id)).state === "stopped", "the run stopped", 60_000);
  assert.equal(await talk.posted(), posted, "the model is not asked");
  assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
  await talk.over("say 3");
  await once2(talk, "say 3");
  assert.deepEqual([(await talk.asked()).filter((one) => one === "drop 2").length, await talk.posted()], [0, posted + 1], "one request, the next message's");
  assert.equal((await talk.last()).split(NOTE).length - 1, 1, "the model is told that a person stopped it");
});

test("pi: a message's turn that began after a person stopped the run goes on with the next runner", { timeout: 300_000 }, async (t) => {
  const talk = await talking(t, SUBJECTS.pi);
  await talk.begins("drop 2");
  assert.equal((await talk.api("POST", "/stop", {})).status, 200);
  await talk.rested("drop 2");
  assert.equal((await talk.api("POST", "/messages", { content: "drop 3" })).status, 202);
  await until(async () => (await talk.asked()).at(-1) === "drop 3", "the model asked for drop 3", 60_000);
  const posted = await talk.posted();
  await lost(talk);
  await until(async () => (await talk.posted()) > posted, "the model asked again", 90_000);
  assert.equal((await talk.asked()).at(-1), "drop 3");
});

/** A turn at work with `waiting` behind it, taken up by the next runner, whose session has the messages in its
 *  conversation while its model was not asked again. How often the model had been asked before. */
async function takenUpWith(t, talk, waiting, codex) {
  await talk.begins("drop 2");
  const send = async () => {
    for (const content of waiting) assert.equal((await talk.api("POST", "/messages", { content })).status, 202);
    await pause(1_500);
  };
  const posted = await talk.posted();
  if (codex) {
    // Codex stops an answer for a message and asks again with it, so the next runner is the one that hands it over.
    const go = await takenOver(t, talk);
    await send();
    go();
  } else {
    await send();
    await lost(talk);
  }
  for (const words of waiting) await until(async () => (await heldIn(talk, words)) > 0, `${words} in the session's conversation`, 90_000);
  return posted;
}

/** Codex's stand-in, slow to ask its model: a stop sent as the session has a message comes before the request with it. */
const slowToAsk = (name, subject) => (name === "Codex" ? { ...subject, env: (model, t) => subject.env(model, t, { FAKE_CODEX_THINK_MS: "4000" }) } : subject);

const once2 = async (talk, words, times = 1) => {
  assert.equal((await talk.asked()).filter((one) => one === words).length, times, `the model is asked for ${words} ${times === 1 ? "once" : `${times} times`}`);
  assert.equal((await talk.texts("user_message")).filter((text) => text.includes(words)).length, 1, `${words} on the timeline once`);
};

for (const [name, subject] of Object.entries(SUBJECTS)) {
  test(`${name}: a stop once the next runner has a waiting message in the turn it takes up, and before the model is asked with it, ends that turn, and the message is the next`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, slowToAsk(name, subject));
    let posted;
    if (name === "pi") {
      // Its queue holds the message until the turn is over.
      await talk.begins("drop 2");
      assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
      await pause(1_500);
      posted = await talk.posted();
      const epoch = await lost(talk);
      await until(async () => (await talk.server.store.runs.get(talk.id)).epoch > epoch + 1, "the next runner has the run", 90_000);
    } else posted = await takenUpWith(t, talk, ["say 3"], name === "Codex");
    if (await stopped(t, talk, name, posted)) return assert.ok((await talk.asked()).filter((one) => one === "say 3").length <= 1, "never asked twice");
    await talk.over("say 3");
    await once2(talk, "say 3");
  });
}
/** How many turns' ends the run's journal holds. */
const turnsEnded = async (talk) => {
  const db = await storeOf(talk.server.data);
  const { n } = await db.get("SELECT count(*) AS n FROM pi_entries WHERE run_id = ? AND CAST(record AS TEXT) LIKE '%agentrun.turn.end%'", talk.id);
  await db.close();
  return Number(n);
};
/** What the run's journal says of each turn Codex stopped: whether a person did. */
const stopsKept = async (talk) => {
  const db = await storeOf(talk.server.data);
  const rows = await db.all("SELECT record FROM pi_entries WHERE run_id = ? AND CAST(record AS TEXT) LIKE '%codex.question%'", talk.id);
  await db.close();
  return rows.flatMap(({ record }) => (typeof record === "string" ? JSON.parse(record) : record).data?.input?.streams?.["codex.question"]?.entries ?? []).map(({ data }) => data.byPerson === true);
};

test("Codex: a stopped turn of a run with a limit: each request is held once and settled once, and the next message has the room that is left", { timeout: 300_000 }, async (t) => {
  const cap = 0.3;
  const subject = { ...SUBJECTS.Codex, env: (model, t) => SUBJECTS.Codex.env(model, t, AS_CODEX) };
  const talk = await talking(t, subject, { run: { max_cost_usd: cap, raises: "never" } });
  await talk.begins("drop 2");
  const epoch = await lostAt(talk, '%codex.question%"stopped"%true%');
  void talk.stop().catch(() => {});
  assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
  await until(async () => (await talk.server.store.runs.get(talk.id)).epoch > epoch + 1, "the next runner has the run", 90_000);
  await talk.over("say 3");
  const db = await storeOf(talk.server.data);
  const rows = await db.all("SELECT record FROM pi_entries WHERE run_id = ? AND CAST(record AS TEXT) LIKE '%runner.%' ORDER BY id", talk.id);
  await db.close();
  const entries = rows.map(({ record }) => (typeof record === "string" ? JSON.parse(record) : record)).filter(({ kind }) => kind === "runner.request" || kind === "runner.turn");
  t.diagnostic(JSON.stringify(entries.map(({ kind, data }) => [kind, data.turn, data.heldUsd ?? data.usd])));
  let spent = 0;
  for (const { kind, data } of entries) {
    // One that was cut has what it is counted at in place of what its answer said.
    if (kind === "runner.turn") spent += data.usd ?? data.heldUsd;
    else assert.ok(spent + data.heldUsd <= cap + 1e-9, `turn ${data.turn} holds $${data.heldUsd} beside $${spent} spent`);
  }
  const turns = (of) => entries.filter(({ kind }) => kind === of).map(({ data }) => data.turn).sort();
  assert.deepEqual(turns("runner.turn"), turns("runner.request"), "each request is settled once");
  assert.equal(turns("runner.request").length, await talk.posted(), "each request is held once");
  const { cost } = (await talk.api("GET", "")).body;
  assert.ok(Math.abs(cost.usd - spent) < 1e-9 && cost.usd <= cap, `the run's cost is its requests': $${cost.usd}, $${spent}`);
});

for (const [client, here] of [["its terminal there", true], ["no terminal ever there", false]]) for (const behind of [false, true]) {
  test(`Codex: a runner closes on a turn at work, ${client}${behind ? ", a message waiting" : ""}: the next one goes on with that turn`, { timeout: 300_000, skip: SUBJECTS["Claude Code"].skip }, async (t) => {
    const on = onRunners(t, SUBJECTS.Codex, AS_CODEX);
    const talk = await talking(t, on.subject, { runner: false, joins: here });
    on.quiet = here;
    assert.equal((await talk.api("POST", "/messages", { content: "drop 2" })).status, 202);
    await until(async () => (await talk.asked()).at(-1) === "drop 2", "the model asked for drop 2");
    // Held open by the model too: the turn is at work whether or not the message has joined it.
    if (behind) assert.equal((await talk.api("POST", "/messages", { content: "drop 3" })).status, 202);
    const ended = await turnsEnded(talk);
    await on.closes();
    const posted = await talk.posted();
    assert.equal((await stopsKept(talk)).includes(true), false, "no person's stop is on the record");
    if (here) assert.deepEqual(await stopsKept(talk), [false], "the runner's own is");
    on.quiet = false;
    await on.next();
    await until(async () => (await talk.posted()) > posted, "the model asked again", 90_000);
    if (behind) await until(async () => (await talk.asked()).at(-1) === "drop 3", "the model asked with the message", 90_000);
    assert.deepEqual([(await talk.asked()).at(-1), await turnsEnded(talk)], [behind ? "drop 3" : "drop 2", ended], "the turn goes on");
  });
}

for (const behind of [false, true]) test(`Codex: a person's stop, and its runner closes right after${behind ? ", a message waiting" : ""}: the turn stays stopped, and the message is answered once`, { timeout: 300_000, skip: SUBJECTS["Claude Code"].skip }, async (t) => {
  const on = onRunners(t, SUBJECTS.Codex, AS_CODEX);
  const talk = await talking(t, on.subject, { runner: false });
  on.quiet = true;
  await talk.begins("drop 2");
  if (behind) assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
  const posted = await talk.posted();
  void talk.stop().catch(() => {});
  await until(async () => (await stopsKept(talk)).includes(true), "the stop on the record");
  await on.closes();
  on.quiet = false;
  await on.next();
  if (!behind) assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
  await talk.over("say 3");
  const asked = await talk.asked();
  // The message's own turn may be at work as the runner closes: the next runner then goes on with it, and asks for it again.
  const again = behind && asked.length > 3 ? 1 : 0;
  assert.deepEqual([asked, await talk.posted()], [["say 1", "drop 2", ...Array(1 + again).fill("say 3")], posted + 1 + again], "each request more is the message's");
  const [answers, messages] = [await talk.texts("final_answer"), await talk.texts("user_message")];
  assert.deepEqual([answers.filter((text) => text === "On say 3: done.").length, messages.filter((text) => text.includes("say 3")).length], [1, 1], "answered once, and on the record once");
  await settledOnce(talk);
});

/** The words of each message in the turn that Codex has on its thread, as the run's journal keeps it. */
const onThread = async (talk) => {
  const db = await storeOf(talk.server.data);
  const rows = await db.all("SELECT record FROM pi_entries WHERE run_id = ? AND CAST(record AS TEXT) LIKE '%rollout:%' ORDER BY id", talk.id);
  await db.close();
  return new Set(rows.flatMap(({ record }) => [...(typeof record === "string" ? record : JSON.stringify(record)).matchAll(/\b(?:say|drop) \d+/g)].map(([words]) => words)));
};

/** A turn from the page or a terminal that has `waiting` on its thread, its model not asked with them yet. */
const notAskedWith = async (t, from, waiting) => {
  // The model is asked with them once the next runner is there.
  const asks = join(await scratch(t), "asks");
  const on = onRunners(t, SUBJECTS.Codex, { ...AS_CODEX, FAKE_CODEX_ASKS: asks });
  const { next } = on;
  on.next = async () => { await writeFile(asks, ""); await next(); };
  const talk = await talking(t, on.subject, { runner: false });
  if (from === "the page") {
    assert.equal((await talk.api("POST", "/messages", { content: "drop 2" })).status, 202);
    await until(async () => (await talk.asked()).at(-1) === "drop 2", "the model asked for drop 2");
  } else await talk.begins("drop 2");
  for (const content of waiting) assert.equal((await talk.api("POST", "/messages", { content })).status, 202);
  await until(async () => { const has = await onThread(talk); return waiting.every((words) => has.has(words)); }, "Codex has them on its thread");
  assert.equal((await talk.asked()).at(-1), "drop 2", "the model was not asked with them yet");
  return { on, talk };
};

for (const [from, waiting, when] of [["the page", ["say 3"], "right after"], ["the page", ["say 3", "say 4"], "right after"], ["a terminal", ["say 3"], "right after"], ["a terminal", ["say 3", "say 4"], "right after"], ["the page", ["say 3", "say 4"], "once that turn has ended"]]) {
  test(`Codex: ${waiting.length === 1 ? "a message" : "two messages"} in a turn from ${from}, a stop before the model is asked with them, its runner lost ${when}: each has a turn of its own`, { timeout: 300_000, skip: SUBJECTS["Claude Code"].skip }, async (t) => {
    const { on, talk } = await notAskedWith(t, from, waiting);
    const epoch = await lostAt(talk, when === "right after" ? "%codex.question%" : "%agentrun.turn.end%");
    void talk.stop().catch(() => {});
    await until(async () => (await talk.server.store.runs.get(talk.id)).epoch > epoch, "the runner has lost the run");
    await on.closes();
    await on.next();
    for (const words of waiting) await talk.answered(words);
    await talk.rested(waiting.at(-1));
    assert.deepEqual(await talk.asked(), ["say 1", "drop 2", ...waiting], "each once, in their order, and the stopped one no more");
    for (const words of waiting) await once2(talk, words);
    await settledOnce(talk);
  });
}

for (const from of ["the page", "a terminal"]) for (const waiting of [["say 3"], ["say 3", "say 4"]]) {
  test(`Codex: ${waiting.length === 1 ? "a message" : "two messages"} waiting, a stop from ${from}, its runner lost: the model is asked with each once`, { timeout: 300_000, skip: SUBJECTS["Claude Code"].skip }, async (t) => {
    const { on, talk } = await notAskedWith(t, from, waiting);
    await lost(talk);
    if (from === "the page") assert.equal((await talk.api("POST", "/stop", {})).status, 200);
    else await Promise.race([talk.stop().catch(String), pause(3_000)]);
    await on.closes();
    assert.equal((await stopsKept(talk)).includes(true), false, "no person's stop is on the record");
    await on.next();
    // One request takes all that waits where the turn goes on; the model's answer names the newest.
    for (const words of from === "the page" ? waiting : waiting.slice(-1)) {
      await talk.answered(words);
      await once2(talk, words);
    }
    await talk.rested(waiting.at(-1));
    for (const words of waiting) assert.equal((await talk.texts("user_message")).filter((text) => text.includes(words)).length, 1, `${words} on the timeline once`);
    await settledOnce(talk);
    if (from === "the page") assert.equal((await talk.asked()).filter((one) => one === "drop 2").length, 1, "the stopped one no more");
  });
}

for (const name of ["Claude Code", "Codex"]) {
  const subject = SUBJECTS[name];
  test(`${name}: two messages in a turn that is taken up, and a stop before the model is asked with them: each is answered, once, in their order`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, slowToAsk(name, subject));
    const posted = await takenUpWith(t, talk, ["say 3", "say 4"], name === "Codex");
    if (await stopped(t, talk, name, posted)) return assert.ok((await talk.asked()).filter((one) => one === "say 4").length <= 1, "never asked twice");
    for (const words of ["say 3", "say 4"]) await talk.answered(words);
    await talk.rested("say 4");
    for (const words of ["say 3", "say 4"]) await once2(talk, words);
    assert.deepEqual((await talk.texts("user_message")).filter((text) => /say [34]/.test(text)).map((text) => /say [34]/.exec(text)[0]), ["say 3", "say 4"]);
  });

  test(`${name}: the runner is lost again once a stop gave two messages back: each is answered once`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, slowToAsk(name, subject));
    const posted = await takenUpWith(t, talk, ["say 3", "say 4"], name === "Codex");
    if (await stopped(t, talk, name, posted, "/stop?by_host=true")) return assert.ok((await talk.asked()).filter((one) => one === "say 4").length <= 1, "never asked twice");
    await lost(talk);
    for (const words of ["say 3", "say 4"]) await talk.answered(words);
    await talk.rested("say 4");
    for (const words of ["say 3", "say 4"]) {
      assert.equal((await talk.texts("user_message")).filter((text) => text.includes(words)).length, 1, "on the timeline once");
      assert.equal((await talk.texts("final_answer")).filter((text) => text.includes(words)).length, 1, "answered once");
    }
  });

  test(`${name}: a cancel before the model is asked with a message of the turn: nothing runs`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, slowToAsk(name, subject));
    const posted = await takenUpWith(t, talk, ["say 3"], name === "Codex");
    const out = await stopped(t, talk, name, posted, "/cancel");
    await pause(5_000);
    assert.equal(await talk.posted(), posted + out, "the model is not asked again");
  });

  test(`${name}: a message right behind another, and one stop: the first is stopped, and the second is answered once, or stopped with it where the model had both`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const env = (model, t) => subject.env(model, t, AS_CODEX);
    const talk = await talking(t, { ...subject, env });
    for (const [n, ms] of [[2, 50], [5, 200], [8, 350], [11, 500], [14, 1_500]]) {
      assert.equal(await talk.say(`drop ${n}`), undefined);
      await pause(100);
      // A Codex terminal starts no second turn beside one: its message goes in as any other does.
      if (name === "Codex") assert.equal((await talk.api("POST", "/messages", { content: `say ${n + 1}` })).status, 202);
      else assert.equal(await talk.say(`say ${n + 1}`), undefined);
      await pause(ms);
      const asked = (await talk.asked()).slice(-1);
      assert.equal(await talk.stop(), subject.stopped);
      const had = (await talk.asked()).includes(`say ${n + 1}`);
      t.diagnostic(`the stop ${ms} ms after the second; the model asked last for ${asked}`);
      // The model may have had the second one as the stop came, its answer not there yet: then the stop is its too.
      if (had) await talk.rested(`say ${n + 1}`);
      if (had && !(await talk.texts("final_answer")).includes(`On say ${n + 1}: done.`)) await pause(1_000);
      else await talk.over(`say ${n + 1}`);
      await once2(talk, `say ${n + 1}`);
    }
  });

  // The stop is on the record in steps: Codex's own note of it, the hold for its terminals, the turn's end. The session settles after all.
  for (const [when, words] of [...(name === "Codex" ? [["Codex's note", '%codex.question%"stopped"%true%']] : []), ["its hold", "%agentrun.phase%the turn was stopped%"], ["the turn's end", "%agentrun.turn.end%"]]) for (const behind of [false, true]) {
    test(`${name}: the runner is lost once ${when} is on the record after a stop${behind ? ", a message waiting" : ""}: the next one does none of the stopped work, and the message is answered once`, { timeout: 300_000, skip: subject.skip }, async (t) => {
      const talk = await talking(t, { ...subject, env: (model, t) => subject.env(model, t, AS_CODEX) });
      const { store } = talk.server;
      await talk.begins("drop 2");
      const posted = await talk.posted();
      const epoch = await lostAt(talk, words);
      void talk.stop().catch(() => {});
      if (behind) assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
      await until(async () => (await store.runs.get(talk.id)).epoch > epoch + 1, "the next runner has the run", 90_000);
      if (!behind) {
        await pause(4_000);
        assert.equal(await talk.posted(), posted, "nothing of the stopped turn is asked for again");
        assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
      }
      await talk.over("say 3");
      await once2(talk, "say 3");
      assert.deepEqual([(await talk.asked()).filter((one) => one !== "drop 2"), await talk.posted()], [["say 1", "say 3"], posted + 1], "one request more, the message's");
      assert.equal(once1(await talk.last(), "drop 2"), 1, "the stopped words stand before it once");
      assert.equal(await turnsEnded(talk), 3, "the stopped turn ends once");
      assert.equal(await talk.requests(), await talk.posted(), "each request is booked once");
    });
  }

  test(`${name}: a turn nobody stopped, after one a person did, goes on with the next runner`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, { ...subject, env: (model, t) => subject.env(model, t, AS_CODEX) });
    await talk.begins("drop 2");
    assert.equal(await talk.stop(), subject.stopped);
    await talk.rested("drop 2");
    await talk.begins("drop 3");
    const posted = await talk.posted();
    await lost(talk);
    await until(async () => (await talk.posted()) > posted, "the model asked again", 90_000);
  });

  test(`${name}: two messages at once, and a stop before the session has either: the first is not taken up again with the second`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    // Codex makes no second request in a turn here, so the stop always comes before the model is asked with the second message.
    const env = (model, t) => subject.env(model, t, { ...AS_CODEX, FAKE_CODEX_ASKS: "/nonexistent/never" });
    const talk = await talking(t, { ...subject, env });
    for (const [n, ms] of [[2, 0], [5, 0], [8, 350], [11, 350]]) {
      const posted = await talk.posted();
      const said = talk.say(`drop ${n}`);
      if (name === "Codex") { await said; assert.equal((await talk.api("POST", "/messages", { content: `say ${n + 1}` })).status, 202); }
      else await Promise.all([said, talk.say(`say ${n + 1}`)]);
      await pause(ms);
      const before = await talk.posted();
      assert.equal(await talk.stop(), subject.stopped);
      await talk.over(`say ${n + 1}`);
      t.diagnostic(`${ms} ms: ${before - posted} requests before the stop, ${(await talk.posted()) - before} after`);
      await once2(talk, `say ${n + 1}`);
      const after = conversation(await talk.last());
      assert.equal(once1(after, `drop ${n}`), 1, "the stopped words stand once");
      assert.match(after.slice(after.indexOf(`drop ${n}`)), TOLD[name], "and are told as stopped");
      t.diagnostic(after.slice(after.indexOf(`drop ${n}`)).slice(0, 1_500));
    }
  });

  for (const then of ["", ", its runner lost right after"]) test(`${name}: a message sent as a stop cuts the turn${then}, is one request and has one answer`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    // Taken up by the next runner, the message is behind what that runner says: only a request with the whole thread shows it.
    const talk = await talking(t, then ? { ...subject, env: (model, t) => subject.env(model, t, { FAKE_CODEX_MODEL: "responses" }) } : subject);
    for (const [n, ms] of [[2, 0], [4, 60], [6, 120], [8, 250]]) {
      await talk.begins(`drop ${n}`);
      const [posted, held] = [await talk.posted(), await heldIn(talk, "Held for its terminal: the turn was stopped")];
      const stopped = talk.stop();
      await pause(ms);
      assert.equal((await talk.api("POST", "/messages", { content: `say ${n + 1}` })).status, 202);
      assert.equal(await stopped, subject.stopped);
      if (then && n === 8) {
        await until(async () => (await heldIn(talk, "Held for its terminal: the turn was stopped")) > held, "this stop on the record");
        await lost(talk);
      }
      await talk.over(`say ${n + 1}`);
      await pause(1_000);
      // A request under way as its runner is lost is made again by the next one.
      const requests = (await talk.posted()) - posted;
      assert.ok(requests === 1 || (then && n === 8 && requests === 2), `${requests} requests`);
      await once2(talk, `say ${n + 1}`, requests);
      assert.equal((await talk.texts("final_answer")).filter((text) => text === `On say ${n + 1}: done.`).length, 1, "one answer");
      assert.equal((await talk.asked()).filter((one) => one === `drop ${n}`).length, 1, "the stopped one is not asked again");
    }
  });

  for (const [slow, ms] of name === "Claude Code" ? [[], ["flush", 1_000], ["append", 1_500], ["append", 12_000]] : [[]]) test(`${name}: a stop once the model was asked with a message ends the turn with it${slow ? `, its log slow to be written (${slow}, ${ms} ms)` : ""}: it is not asked again`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    // Codex's stand-in asks with its whole conversation only as "responses".
    const talk = await talking(t, name === "Codex" ? { ...subject, env: (model, t) => subject.env(model, t, { FAKE_CODEX_MODEL: "responses" }) } : subject);
    if (slow) {
      const write = JournalSessionStore.prototype[slow];
      t.mock.method(JournalSessionStore.prototype, slow, async function (...args) {
        if (slow === "append" && JSON.stringify(args[1]).includes("drop 3")) await pause(ms);
        await write.apply(this, args);
        if (slow === "flush") await pause(ms);
      });
    }
    await takenUpWith(t, talk, ["drop 3"], name === "Codex");
    await until(async () => (await talk.asked()).at(-1) === "drop 3", "the model asked with drop 3", 60_000);
    // A request waits ten seconds for the line, no longer: one that comes later is still that request's.
    if (ms > 10_000) await until(async () => (await talk.texts("user_message")).some((text) => text.includes("drop 3")), "drop 3 on the record");
    const posted = await talk.posted();
    assert.equal((await talk.api("POST", "/stop", {})).status, 200);
    await talk.rested("drop 3");
    await pause(3_000);
    assert.equal(await talk.posted(), posted);
    assert.equal((await talk.api("POST", "/messages", { content: "say 4" })).status, 202);
    await talk.answered("say 4");
    assert.equal(await talk.posted(), posted + 1);
    const after = conversation(await talk.last());
    assert.equal(once1(after, "drop 3"), 1, "the stopped words stand once");
    assert.match(after.slice(after.indexOf("drop 3")), TOLD[name], "and are told as stopped");
  });

  test(`${name}: a stop while the request with a message waits in the run's line, and never leaves, makes the message the next turn, asked once`, { timeout: 300_000, skip: (HELPED[name] ?? subject).skip }, async (t) => {
    const talk = await talking(t, HELPED[name] ?? subject);
    const { set } = WeakMap.prototype;
    let waited = false;
    // The next runner's first request is behind one that waits to be asked again (askLineOf).
    t.mock.method(WeakMap.prototype, "set", function (key, line) {
      const turn = line?.again && line.turn;
      if (turn) line.turn = async (signal) => {
        if (waited || (await talk.asked()).at(-1) !== "drop 2") return turn(signal);
        waited = true;
        await once(signal, "abort");
      };
      return set.call(this, key, line);
    });
    await takenUpWith(t, talk, ["say 3"], name === "Codex");
    await until(async () => waited, "a request waits", 60_000);
    const posted = await talk.posted();
    assert.equal((await talk.api("POST", "/stop", {})).status, 200);
    await talk.over("say 3");
    await pause(1_000);
    assert.equal(await talk.posted(), posted + 1);
    await once2(talk, "say 3");
    // The next runner hands over a message the lost one had no record of yet as one with the message behind it.
    if (name === "Codex") assert.match(await talk.last(), /"drop 2".*"say 3".*\(The messages above were stopped before any work on them began\.\).*"say 3"|"drop 2\\n\\nsay 3".*\(The message above was stopped before any work on it began\.\).*"say 3"/);
  });
}

for (const next of ["", ", and the next runner has the run"]) test(`Codex: a message a person stopped is told as stopped: its request never left${next}`, { timeout: 300_000, skip: HELPED.Codex.skip }, async (t) => {
  let talk;
  let waited = false;
  const { set } = WeakMap.prototype;
  // The request after the answer to "say 1" is behind one that waits to be asked again (askLineOf).
  t.mock.method(WeakMap.prototype, "set", function (key, line) {
    const turn = line?.again && line.turn;
    if (turn) line.turn = async (signal) => {
      if (!talk || waited || (await talk.asked()).at(-1) !== "say 1") return turn(signal);
      waited = true;
      await once(signal, "abort");
    };
    return set.call(this, key, line);
  });
  talk = await talking(t, HELPED.Codex);
  const said = talk.say("drop 2");
  await until(async () => waited, "a request waits", 60_000);
  await said;
  await talk.stop();
  await talk.rested("drop 2");
  if (next) await lost(talk);
  assert.equal((await talk.api("POST", "/messages", { content: "say 3" })).status, 202);
  await talk.over("say 3");
  assert.deepEqual(await talk.asked(), ["say 1", "say 3"]);
  assert.match(await talk.last(), /drop 2[^{}]*}\]},{[^{}]*{[^{}]*\(The message above was stopped before any work on it began\.\)[^{}]*}\]},{[^{}]*{[^{}]*say 3/);
});
/** `write` in place of each write of the log once the CLI's own line of `words` is there; what it returns is waited for. */
function onceWritten(t, words, write) {
  const { append, flush } = JournalSessionStore.prototype;
  let line = false;
  t.mock.method(JournalSessionStore.prototype, "append", async function (key, entries) {
    line ||= JSON.stringify(entries).includes(words);
    return append.call(this, key, entries);
  });
  t.mock.method(JournalSessionStore.prototype, "flush", async function () {
    await flush.call(this);
    if (line) await write();
  });
}
test("Claude Code: a request does not leave with a message whose write failed: the turn is taken up again, and the message asked once", { timeout: 300_000, skip: claude.skip }, async (t) => {
  const talk = await talking(t, claude);
  let failed = 0;
  onceWritten(t, "say 3", () => {
    if (failed++ === 0) throw new Error("the log took no more");
  });
  await takenUpWith(t, talk, ["say 3"], false);
  await talk.over("say 3");
  assert.ok(failed > 1);
  assert.equal((await talk.asked()).filter((one) => one === "say 3").length, 1, "the model is asked for say 3 once");
});

/** A turn of Claude Code whose model calls a tool once `words` were sent into it: the turn's next request holds them.
 *  `held`: those requests, one whose words are "drop N" left open for good. `write`: before their line is taken into the log; "lost": it never is. */
async function sentInto(t, words, write) {
  const go = Promise.withResolvers();
  t.after(() => go.resolve());
  let called = false;
  const held = [];
  // The CLI may hand the model a message sent into a turn as a system item.
  const newest = ({ body }) => [...JSON.stringify(body?.messages ?? "").replaceAll("\\n", " ").matchAll(/\b(?:say|drop) \d/g)].at(-1)?.[0];
  const model = async () => {
    const gateway = await startFauxGateway({
      text: (request) => `On ${newest(request)}: done.`,
      call: (request) => (newest(request) === "say 2" && !called ? ((called = true), { name: "Glance", input: {} }) : undefined),
      wait: async (request) => void (newest(request) === "say 2" && (await go.promise)),
      hang: (request) => newest(request) === words && held.push(request) > 0 && words.startsWith("drop"),
    });
    t.after(() => gateway.close());
    return { url: gateway.url, bodies: async () => gateway.requests.filter(({ method }) => method === "POST").map(({ body }) => body) };
  };
  const talk = await talking(t, { ...claude, model });
  const { append } = JournalSessionStore.prototype;
  t.mock.method(JournalSessionStore.prototype, "append", async function (key, entries) {
    if (JSON.stringify(entries).includes(words) && (await write()) === "lost") entries = entries.filter((entry) => !JSON.stringify(entry).includes(words));
    return append.call(this, key, entries);
  });
  await talk.begins("say 2");
  assert.equal(await talk.say(words), undefined);
  await pause(1_000);
  go.resolve();
  return { talk, held };
}

for (const slow of [false, true]) test(`Claude Code: a stop once a request of the turn left with a message sent into it ends the turn with it${slow ? ", its log slow to come" : ""}: it is not asked again`, { timeout: 300_000, skip: claude.skip }, async (t) => {
  const { talk, held } = await sentInto(t, "drop 3", () => slow && pause(2_000));
  await until(() => held.length === 1, "the model asked with drop 3");
  const posted = await talk.posted();
  assert.equal((await talk.api("POST", "/stop", {})).status, 200);
  await talk.rested("drop 3");
  await pause(3_000);
  assert.equal(await talk.posted(), posted, "it is not asked again");
  assert.equal((await talk.api("POST", "/messages", { content: "say 4" })).status, 202);
  await talk.answered("say 4");
  assert.equal(await talk.posted(), posted + 1);
});

test("Claude Code: a request whose message's line never reaches the log leaves all the same, and its turn is answered", { timeout: 300_000, skip: claude.skip }, async (t) => {
  const { talk } = await sentInto(t, "say 3", () => "lost");
  await talk.answered("say 3");
  await until(async () => (await talk.api("GET", "")).body.state === "idle", "the run between turns");
  assert.equal(await talk.say("say 4"), undefined);
  await talk.answered("say 4");
});

test("Claude Code: a stop while a request waits for the log to have the message it holds: that request never leaves, and the message is the next turn, asked once", { timeout: 300_000, skip: claude.skip }, async (t) => {
  const there = Promise.withResolvers();
  t.after(() => there.resolve());
  let waits = 0;
  const { talk, held } = await sentInto(t, "say 3", () => ((waits += 1), there.promise));
  await until(() => waits > 0, "the CLI's line of say 3");
  await pause(2_000);
  assert.equal(held.length, 0, "the request waits");
  assert.equal((await talk.api("POST", "/stop", {})).status, 200);
  await pause(1_000);
  assert.equal(held.length, 0, "nor does it leave once stopped");
  there.resolve();
  await talk.over("say 3");
  assert.equal(held.length, 1);
  assert.equal((await talk.texts("user_message")).filter((text) => text.includes("say 3")).length, 1, "say 3 on the timeline once");
});
