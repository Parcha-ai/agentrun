// The zone of the person who writes (`time_zone`, person-zone.ts): the agent is told their day where it is another one
// than the run's, and from then on with each of their messages; nobody else reads of it, and the zone is kept nowhere.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const { dayIn } = await import("../dist/environment.js");
const { withoutPersonDay, withPersonDay } = await import("../dist/person-day.js");
const { dayAtStart, dayWithMessage, takeZone } = await import("../dist/person-zone.js");
const { journalEntries } = await import("../dist/runner/journal-reader.js");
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
    const exported = await api("GET", `/runs/${id}/export`);
    assert.equal(exported.status, 200, JSON.stringify(exported.body).slice(0, 300));
    const shown = JSON.stringify([rows, (await api("GET", `/runs/${id}`)).body, (await api("GET", "/runs")).body, exported.body]);
    for (const not of [SENTENCE, "person_day", person]) assert.ok(!shown.includes(not), not);
    const kept = JSON.stringify([(await store.runs.launch(id)).body, await store.commands(id, 0), await journalEntries(store.readJournal(id), BACKGROUND_CONTEXT)]);
    assert.ok(kept.includes(theirs) && !kept.includes(person) && !kept.includes("time_zone"));
  });
}

test("the same day is told to nobody, and a zone nobody knows is passed over", { timeout: 120_000 }, async (t) => {
  withEnv(t, { TZ: FIRST });
  const { api, store } = await serve(t, { faux: GOES_ON });
  assert.equal((await api("GET", "/capabilities")).body.features.messages.time_zone, true);
  assert.equal((await api("POST", "/agents", agent("same"))).status, 201);
  const launches = [];
  for (const more of [{}, { time_zone: FIRST }, { time_zone: "Mars/Base" }, { time_zone: 7 }]) {
    const { run_id: id } = await sent(api, undefined, () => api("POST", "/agents/same/runs", { input: { content: "Am I free?" }, ...more }));
    const answer = await write(api, id, { content: "Tomorrow?", ...more }, 2);
    assert.ok(!JSON.stringify(answer).includes("Mars"));
    assert.deepEqual(await read(store, id), ["Am I free?", "Tomorrow?"]);
    launches.push([(await store.runs.launch(id)).body, (await store.commands(id, 0)).map(({ body: { message_id: _, ...body } }) => body)]);
  }
  for (const one of launches) assert.deepEqual(one, launches[0]);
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

test("from the evening to the next morning the day goes on with the person", async () => {
  const commands = [];
  const store = { runs: { launch: async () => ({ body: { input: {} } }) }, commands: async () => commands, triggers: { get: async () => undefined } };
  const was = process.env.TZ;
  process.env.TZ = "UTC";
  try {
    const at = (iso) => dayWithMessage(store, "run", "America/New_York", new Date(iso));
    assert.equal(await at("2027-01-02T15:00:00Z"), undefined);
    const evening = await at("2027-01-03T04:30:00Z");
    assert.equal(evening, "Saturday 2 January 2027");
    commands.push({ body: { text: "And tomorrow?", person_day: evening } });
    assert.equal(await at("2027-01-03T13:00:00Z"), "Sunday 3 January 2027");
    const person = { zone: "America/New_York", at: new Date("2027-01-03T04:30:00Z") };
    assert.deepEqual(dayAtStart({}, "agentic", person), { personDay: evening });
    for (const [launch, kind] of [[{}, "workflow"], [{ trigger: {} }, "agentic"], [{ pane: "codex" }, "agentic"]]) assert.deepEqual(dayAtStart(launch, kind, person), {});
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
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
  // A message that declines a call: the day goes with the words its agent is told, and no reader has it.
  const command = { id: 1, kind: "deny", body: { approval: "c", note: "No, tomorrow.", person_day: day } };
  const once = sayPersonDay(command);
  assert.deepEqual(once.body, { approval: "c", note: `No, tomorrow.${line(day)}` });
  assert.equal(sayPersonDay(once), once);
  assert.equal(answersOf([{ kind: "agentrun.answer", data: { callId: "c", approved: false, note: once.body.note } }]).c?.note, "No, tomorrow.");
});
