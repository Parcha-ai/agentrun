// The zone of the person who writes (`time_zone`, person-zone.ts): the agent is told the day they wrote on where it would
// take another one for it, as the words are handed over; nobody else reads of it, and the zone is kept nowhere.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { until } from "./runner-support.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const { dayIn } = await import("../dist/environment.js");
const { dayToSay, withoutPersonDay, withPersonDay } = await import("../dist/person-day.js");
const { dayAtStart, dayWithMessage, takeZone } = await import("../dist/person-zone.js");
const { journalEntries } = await import("../dist/runner/journal-reader.js");
const { commandRequest } = await import("../dist/runner/loop.js");
const { sayPersonDay } = await import("../dist/runner/message-files.js");
const { isUserEntry } = await import("../dist/timeline/index.js");
const { answersOf } = await import("../dist/run-view.js");

// 25 hours apart, so it is another day in the one than in the other at any hour.
const FIRST = "Pacific/Kiritimati", LAST = "Pacific/Pago_Pago";
const SENTENCE = "When this was written";
const line = (day) => `\n\nWhen this was written, it was ${day} for the person who wrote it.`;
const today = (zone) => dayIn(new Date(), zone);
const GOES_ON = new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname;

/** Everything a person said to the run, as its agent read it: pi's own message, or what the harness was handed. */
async function read(store, id) {
  const texts = [];
  for (const entry of await journalEntries(store.readJournal(id), BACKGROUND_CONTEXT)) {
    if (entry.kind === "faux.user") texts.push(entry.data.text);
    if (!isUserEntry(entry)) continue;
    for (const { content } of entry.model ?? []) texts.push(typeof content === "string" ? content : content.map((part) => part.text ?? "").join(""));
  }
  return texts;
}
/** Runs the run to its next end after `send`, and answers what was sent back. */
async function sent(api, id, send) {
  const answer = await send();
  assert.equal(answer.status, 202, JSON.stringify(answer.body));
  await follow(api, id ?? answer.body.run_id, ["completed"], { done: (rows) => rows.filter((row) => row.kind === "user_message").length >= (send.rows ?? 1) });
  return answer.body;
}
const write = (api, id, body, rows, headers) => sent(api, id, Object.assign(() => api("POST", `/runs/${id}/messages`, body, headers), { rows }));

/** No reader of the run has the sentence, the day beside the words or a zone: its rows, those with the calls whole,
 *  itself, its trace, its export (the document a public link shows, its files with it), the list. Answers the rows. */
async function unseen(api, id, ...more) {
  const reads = await Promise.all(["/timeline", "/timeline?calls=whole", "", "/trace", "/export"].map((path) => api("GET", `/runs/${id}${path}`)));
  assert.deepEqual(reads.map((read) => read.status), [200, 200, 200, 200, 200], JSON.stringify(reads.at(-1).body).slice(0, 300));
  const shown = JSON.stringify([...reads, await api("GET", "/runs")].map((read) => read.body));
  for (const not of [SENTENCE, "person_day", ...more]) assert.ok(!shown.includes(not), `${not}: ${shown.slice(Math.max(0, shown.indexOf(not) - 300), shown.indexOf(not) + 100)}`);
  assert.ok(reads.at(-1).body.files.some((file) => file.path === "inputs/message.md"), "the export has the opening message's file");
  return reads[1].body.rows;
}

for (const harness of ["pi", "claude-agent", "codex"]) for (const [server, person, where] of [[FIRST, LAST, "behind"], [LAST, FIRST, "ahead of"]]) {
  test(`${harness}: a person a day ${where} the server's has their day read with their words, and no reader sees it`, { timeout: 120_000 }, async (t) => {
    withEnv(t, { TZ: server });
    const { api, store } = await serve(t, { faux: GOES_ON, harnessTable: fauxTable(GOES_ON) });
    assert.equal((await api("POST", "/agents", agent("day", { harness }))).status, 201);
    const theirs = today(person), ours = today(server);
    const { run_id: id } = await sent(api, undefined, () => api("POST", "/agents/day/runs", { input: { content: "Am I free tomorrow?" }, time_zone: person }));
    await write(api, id, { content: "And the day after?", time_zone: person }, 2);
    // Another person, for whom it is the server's day: said once, it is said again, or theirs would hold for this one too.
    await write(api, id, { content: "And I?", time_zone: server }, 3);
    await write(api, id, { content: "Thanks." }, 4);
    assert.deepEqual(await read(store, id), [`Am I free tomorrow?${line(theirs)}`, `And the day after?${line(theirs)}`, `And I?${line(ours)}`, "Thanks."]);
    const rows = (await follow(api, id, ["completed"])).rows;
    assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text), ["Am I free tomorrow?", "And the day after?", "And I?", "Thanks."]);
    await unseen(api, id, person);
    // Nor a reader of a run that starts with this one's files.
    const { run_id: next } = await sent(api, undefined, () => api("POST", "/agents/day/runs", { input: { content: "Go on." }, files_from_run: id }));
    assert.deepEqual(await read(store, next), ["Go on."]);
    await unseen(api, next, person);
    const kept = JSON.stringify([(await store.runs.launch(id)).body, await store.commands(id, 0), await journalEntries(store.readJournal(id), BACKGROUND_CONTEXT)]);
    assert.ok(kept.includes(theirs) && !kept.includes(person) && !kept.includes("time_zone"));
  });
}

test("the same day is told to nobody, and a zone nobody knows is passed over", { timeout: 120_000 }, async (t) => {
  withEnv(t, { TZ: FIRST });
  const { api, store } = await serve(t, { faux: GOES_ON });
  assert.equal((await api("GET", "/capabilities")).body.features.messages.time_zone, true);
  assert.equal((await api("POST", "/agents", agent("same"))).status, 201);
  for (const more of [{}, { time_zone: FIRST }, { time_zone: "Mars/Base" }, { time_zone: 7 }]) {
    const { run_id: id } = await sent(api, undefined, () => api("POST", "/agents/same/runs", { input: { content: "Am I free?" }, ...more }));
    const answer = await write(api, id, { content: "Tomorrow?", ...more }, 2);
    assert.ok(!JSON.stringify(answer).includes("Mars"));
    assert.deepEqual(await read(store, id), ["Am I free?", "Tomorrow?"]);
    // A zone nobody knows leaves nothing behind either.
    const kept = JSON.stringify([(await store.runs.launch(id)).body, await store.commands(id, 0)]);
    assert.equal(kept.includes("person_day"), more.time_zone === FIRST);
  }
});

test("an answer to the agent's question has the day read with it, in words and with a choice", { timeout: 120_000 }, async (t) => {
  withEnv(t, { TZ: FIRST });
  const { api, store } = await serve(t, { faux: new URL("./fixtures/faux-asks-choices.mjs", import.meta.url).pathname });
  assert.equal((await api("POST", "/agents", agent("asks", { tools: ["ask_person"] }))).status, 201);
  for (const body of [{ content: "Tomorrow." }, { answers: [{ question: 0, picked: ["eu"], note: "Tomorrow." }] }]) {
    const { body: { run_id: id } } = await api("POST", "/agents/asks/runs", { input: { content: "Go." } });
    await follow(api, id, ["input_required"]);
    const { pending } = (await api("GET", `/runs/${id}`)).body;
    await write(api, id, { ...body, question_asked_at: pending.asked_at, time_zone: LAST }, 2);
    const [{ body: stored }] = await store.commands(id, 0);
    assert.ok(stored.text.includes("Tomorrow.") && !stored.text.includes(SENTENCE));
    assert.equal((await read(store, id)).at(-1), stored.text + line(today(LAST)));
    const row = (await follow(api, id, ["completed"])).rows.findLast((one) => one.kind === "user_message");
    assert.ok(row.text.includes("Tomorrow.") && !row.text.includes(SENTENCE), row.text);
  }
});

for (const harness of ["pi", "claude-agent", "codex"]) for (const [what, tool, args, waits] of [["an answer in words", "ask_person", { question: "Which day?" }, "question"], ["a message that declines a call", "read", { path: "plan.md" }, "approval"]]) {
  test(`${harness}: ${what} has the day read with it, and no reader sees it`, { timeout: 120_000 }, async (t) => {
    withEnv(t, { TZ: FIRST });
    const { api, store } = await serve(t, { faux: GOES_ON, harnessTable: fauxTable(GOES_ON), accounts: true, openSetup: true });
    const calls = `Calls ${JSON.stringify([[tool, args]])}`;
    const made = await api("POST", "/agents", agent("asks", { harness, instructions: calls, tools: [tool], ...(waits === "approval" ? { tool_settings: { read: { permission: "ask" } } } : {}) }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const started = await api("POST", "/agents/asks/runs", { input: { content: `Go.\n${calls}` } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const id = started.body.run_id;
    await follow(api, id, ["input_required"], { deadlineMs: 60_000 });
    assert.equal((await api("GET", `/runs/${id}`)).body.pending.kind, waits);
    await write(api, id, { content: "No, tomorrow.", time_zone: LAST }, 2);
    assert.ok(JSON.stringify(await journalEntries(store.readJournal(id), BACKGROUND_CONTEXT)).includes(JSON.stringify(`No, tomorrow.${line(today(LAST))}`).slice(1, -1)), "the agent read it");
    const rows = await unseen(api, id, today(LAST), LAST);
    assert.equal(rows.filter((row) => row.kind === "user_message" && row.text === "No, tomorrow.").length, 1);
    if (waits === "approval") assert.match(JSON.stringify(rows.filter((row) => row.kind === "tool_result")), /denied this read call.*Reason: No, tomorrow\./);
  });
}

test("a repeat under its key is the same start and the same message, whatever zone the person is in by then", { timeout: 120_000 }, async (t) => {
  withEnv(t, { TZ: FIRST });
  const { api, store } = await serve(t, { faux: GOES_ON });
  assert.equal((await api("POST", "/agents", agent("again"))).status, 201);
  const start = (time_zone) => api("POST", "/agents/again/runs", { input: { content: "Go." }, time_zone }, { "idempotency-key": "start" });
  const { run_id: id } = await sent(api, undefined, () => start(LAST));
  assert.equal((await start(FIRST)).body.run_id, id);
  const message = (time_zone) => api("POST", `/runs/${id}/messages`, { content: "And now?", time_zone }, { "idempotency-key": "message" });
  const first = await message(LAST), second = await message(FIRST);
  assert.deepEqual([first.status, second.status, second.body.message_id], [202, 202, first.body.message_id], JSON.stringify(second.body));
  assert.equal((await store.commands(id, 0)).length, 1);
});

/** The machine's clock goes on from `at`. */
function clock(t) {
  const { Date: Real } = globalThis;
  let ahead = 0;
  globalThis.Date = class extends Real {
    constructor(...of) { super(...(of.length ? of : [Real.now() + ahead])); }
    static now() { return Real.now() + ahead; }
  };
  t.after(() => void (globalThis.Date = Real));
  return (at) => void (ahead = at - Real.now());
}
const NIGHT = Math.ceil(Date.now() / 86_400_000) * 86_400_000;

for (const harness of ["pi", "codex"]) test(`${harness}: words written before midnight and read after it have the day they were written on`, { timeout: 120_000 }, async (t) => {
  withEnv(t, { TZ: "UTC" });
  const set = clock(t), folder = mkdtempSync(join(tmpdir(), "person-day-")), wait = join(folder, "over");
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const { api, store } = await serve(t, { faux: GOES_ON, harnessTable: fauxTable(GOES_ON) });
  // For codex, which takes no message while its turn runs, the turn itself waits.
  const long = `Wait for ${wait}`;
  assert.equal((await api("POST", "/agents", agent("late", { harness, instructions: long }))).status, 201);
  set(NIGHT - 8_000);
  const day = today("UTC");
  const { body: { run_id: id } } = await api("POST", "/agents/late/runs", { input: { content: `Go.\n${long}` }, time_zone: "UTC" });
  await follow(api, id, ["working"]);
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "And tomorrow?", time_zone: "UTC" })).status, 202);
  assert.equal((await store.commands(id, 0)).length, 1);
  // pi queues the words behind its turn before midnight, with the day settled; codex leaves them until its turn is over.
  const [{ id: command }] = await store.commands(id, 0);
  if (harness === "pi") await until(() => store.readJournal(id).submissionByRequest(ROOT_CONVERSATION_ID, commandRequest(command), BACKGROUND_CONTEXT), "pi has the words", 30_000);
  set(NIGHT + 1_000);
  writeFileSync(wait, "");
  await follow(api, id, ["completed"], { done: (rows) => rows.filter((row) => row.kind === "user_message").length >= 2 });
  const texts = await read(store, id);
  // pi is told the day as the claim opens and took the words then: its "today" is the day they were written on.
  assert.deepEqual(texts, [`Go.\n${long}`, harness === "pi" ? "And tomorrow?" : `And tomorrow?${line(day)}`]);
  // The next morning the same person says when it is, once: the day before would be the last the agent knows.
  await write(api, id, { content: "And now?", time_zone: "UTC" }, 3);
  await write(api, id, { content: "And then?", time_zone: "UTC" }, 4);
  assert.deepEqual((await read(store, id)).slice(2), [`And now?${line(today("UTC"))}`, "And then?"]);
});

test("a day is said where the agent would take another one for it", async (t) => {
  withEnv(t, { TZ: "UTC" });
  const saturday = "Saturday 2 January 2027", sunday = "Sunday 3 January 2027";
  assert.equal(dayToSay(undefined, undefined), undefined);
  assert.equal(dayToSay(saturday, undefined), saturday);
  assert.equal(dayToSay(saturday, [saturday, saturday]), undefined);
  // Told as the claim opened, or since; and after words of another day.
  for (const runs of [[sunday, sunday], [saturday, sunday], [sunday, saturday]]) assert.equal(dayToSay(saturday, runs), saturday);
  assert.equal(dayToSay(saturday, [saturday], true), saturday);

  const commands = [], launch = { input: { content: "Go on" }, place: { mode: "runner" } };
  let began = new Date("2027-01-02T20:00:00Z");
  const store = {
    runs: { launch: async () => ({ body: launch }), get: async () => ({ startedAt: began.getTime() }) }, commands: async () => commands,
    triggers: { get: async () => ({ source: { kind: "schedule", cron: "0 20 * * *", timezone: "America/New_York" } }) },
  };
  const at = (iso) => dayWithMessage(store, "run", "America/New_York", new Date(iso));
  const evening = await at("2027-01-03T04:30:00Z");
  assert.deepEqual(evening, { day: saturday, changed: false });
  // The first to name a zone in a run that began the day before: its agent may still go by that day.
  assert.deepEqual(await at("2027-01-03T13:00:00Z"), { day: sunday, changed: true });
  // It is the day the agent was told, not the one it was for the person then: begun on Sunday by the server's clock.
  began = new Date("2027-01-03T01:00:00Z");
  assert.deepEqual(await at("2027-01-03T15:00:00Z"), { day: sunday, changed: false });
  assert.deepEqual(await at("2027-01-03T04:30:00Z"), { day: saturday, changed: true });
  // Nor the other way round: told Saturday while it was Sunday already in Berlin, its agent may still go by Saturday.
  began = new Date("2027-01-02T23:30:00Z");
  assert.deepEqual(await dayWithMessage(store, "run", "Europe/Berlin", new Date("2027-01-03T10:00:00Z")), { day: sunday, changed: true });
  began = new Date("2027-01-03T01:00:00Z");
  // A schedule's run was told the day of the schedule's zone.
  Object.assign(launch, { trigger: { id: "tr-1", firing_key: "one" }, input_origin: { kind: "trigger", trigger_id: "tr-1", source: "schedule", owner: true } });
  assert.deepEqual(await at("2027-01-03T15:00:00Z"), { day: sunday, changed: true });
  assert.deepEqual(await at("2027-01-03T04:30:00Z"), { day: saturday, changed: false });
  delete launch.trigger;
  delete launch.input_origin;
  began = new Date("2027-01-02T20:00:00Z");
  commands.push({ body: { text: "And tomorrow?", person_day: evening.day } }, { body: { text: "Said without a zone" } });
  assert.deepEqual(await at("2027-01-03T04:50:00Z"), { day: saturday, changed: false });
  assert.deepEqual(await at("2027-01-03T13:00:00Z"), { day: sunday, changed: true });
  const person = { zone: "America/New_York", at: new Date("2027-01-03T04:30:00Z") };
  assert.deepEqual(dayAtStart({}, "agentic", person), { personDay: saturday });
  for (const [launch, kind] of [[{}, "workflow"], [{ trigger: {} }, "agentic"], [{ pane: "codex" }, "agentic"]]) assert.deepEqual(dayAtStart(launch, kind, person), {});
});

test("the sentence is put after the words once, and comes off alone", () => {
  const day = "Saturday 2 January 2027";
  assert.deepEqual(takeZone({ content: "Hi", time_zone: "Europe/Berlin" }), { body: { content: "Hi" }, zone: "Europe/Berlin" });
  for (const text of ["Hi", "Two\n\nparts", "Ends so. \n"]) assert.equal(withoutPersonDay(withPersonDay(text, day)), text);
  assert.equal(withPersonDay(" ", day), " ");
  const own = "When this was written, it was late.";
  assert.equal(withoutPersonDay(own), own);
  const files = "\n\nFiles for this run: a.txt";
  assert.equal(withoutPersonDay(withPersonDay("Hi", day) + files), `Hi${files}`);
  assert.equal(withoutPersonDay(`<reply>${withPersonDay("Hi", day)}</reply>`), "<reply>Hi</reply>");
  // A message that declines a call: the day goes with the words its agent is told, and no reader has it.
  const command = { id: 1, kind: "deny", body: { approval: "c", note: "No, tomorrow.", person_day: day } };
  assert.deepEqual(sayPersonDay(command, [day]).body, { approval: "c", note: "No, tomorrow." });
  const once = sayPersonDay(command, ["another"]);
  assert.deepEqual(once.body, { approval: "c", note: `No, tomorrow.${line(day)}` });
  assert.equal(sayPersonDay(once, ["another"]), once);
  assert.equal(answersOf([{ kind: "agentrun.answer", data: { callId: "c", approved: false, note: once.body.note } }]).c?.note, "No, tomorrow.");
});
