// Where the person is, given from their device as the answer to a question (deviceanswers/1). Off, none of it is there.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deviceAnswersFrom } from "../dist/device-answers.js";
import { kindSpec } from "../dist/device-kinds/index.js";
import { holdsPlace } from "../dist/given-place.js";
import { openapiDocument } from "../dist/openapi.js";
import { askParameters, fitQuestions, prepareAsk, questionsOf, unaskable } from "../dist/questions.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { revisionMoveOf } from "../dist/run-revision-move.js";
import { prepareLaunch } from "../dist/runs-over-store.js";
import { traceOf } from "../dist/runner/learning-end.js";
import { askPerson, askPersonWith } from "../dist/tools.js";
import { hostToolsOf } from "./host-tools-of.mjs";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { agent, answered, follow, serve, withEnv } from "./support.mjs";

const faux = new URL("./fixtures/faux-question-choices.mjs", import.meta.url).pathname;
const WHERE = { faux, deviceAnswers: "location" };
const where = { question: "Where are you?", wants: "location" };
const place = { latitude: 52.52, longitude: 13.4, accuracy_m: 40, at: "2026-12-28T14:03:00Z" };

async function setup(t, options) {
  await serverStoreOnTarget();
  const server = await serve(t, options);
  await answered(server.api("POST", "/agents", agent("forms", { tools: ["ask_person"] })), 201);
  const ask = async (...questions) => {
    const id = (await answered(server.api("POST", "/agents/forms/runs", { input: { content: JSON.stringify([{ questions }]) } }), 202)).body.run_id;
    await follow(server.api, id, ["input_required", "failed", "completed"]);
    const { pending } = (await server.api("GET", `/runs/${id}`)).body;
    return { id, pending, post: (answers, headers) => server.api("POST", `/runs/${id}/messages`, { answers, question_asked_at: pending.asked_at }, headers) };
  };
  return { ...server, ask };
}
const refused = (answer, field, reason) => assert.deepEqual([answer.status, answer.body.error?.fields?.[0]?.field, answer.body.error?.fields?.[0]?.reason], [422, field, reason], JSON.stringify(answer.body));

test("a place answers its question, and its run is not exported or learned from", { timeout: 120_000 }, async t => {
  const { api, ask, store } = await setup(t, WHERE);
  assert.deepEqual((await api("GET", "/capabilities")).body.features.device_answers, ["location"]);
  const run = await ask({ question: "Where are you?", wants: "location", exact: "yes" }, { question: "Which photo?", wants: "photo" });
  assert.deepEqual(run.pending.questions, [{ question: "Where are you?", multiSelect: false, wants: "location" }, { question: "Which photo?", multiSelect: false }]);
  assert.ok(!("not_exportable" in (await api("GET", `/runs/${run.id}`)).body));
  const answers = [{ question: 0, given: place, text: "No fish." }];
  const sent = await run.post(answers);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const row = (await follow(api, run.id, ["completed"])).rows.findLast(one => one.kind === "user_message");
  assert.deepEqual(row.answers, answers);
  // Rounded numbers are never told as better than their rounding.
  assert.ok(row.text.includes("Given: where they were at 2026-12-28T14:03:00Z: latitude 52.52, longitude 13.4, within about 1000 m\n"), row.text);
  assert.equal((await api("GET", `/runs/${run.id}`)).body.not_exportable, "location");
  const shared = await api("GET", `/runs/${run.id}/export`);
  assert.deepEqual([shared.status, shared.body.error?.code, shared.body.error?.details?.reason], [409, "not_exportable", "location"], JSON.stringify(shared.body));
  assert.ok(!JSON.stringify(shared.body).includes("52.52"));
  const [message] = await store.commands(run.id, 0);
  assert.equal(message.body.learn, false);
  await assert.rejects(traceOf(store, run.id, []), /where a person is/);
  // Nor does another run start with its files.
  const next = await api("POST", "/agents/forms/runs", { input: { content: "Go on." }, files_from_run: run.id });
  assert.deepEqual([next.status, next.body.error?.details?.reason], [409, "earlier_run_not_exportable"], JSON.stringify(next.body));
});

test("a question in words alone leaves its run as every other: exported, and read by learning", { timeout: 120_000 }, async t => {
  const { api, ask, store } = await setup(t, WHERE);
  const run = await ask({ question: "Where are you?", wants: "location" });
  assert.equal((await run.post([{ question: 0, text: "In Lisbon." }])).status, 202);
  await follow(api, run.id, ["completed"]);
  assert.ok(!("not_exportable" in (await api("GET", `/runs/${run.id}`)).body));
  assert.equal((await api("GET", `/runs/${run.id}/export`)).status, 200);
  await traceOf(store, run.id, []);
});

test("a place finer than the question asked for is refused, and what is no place", { timeout: 120_000 }, async t => {
  const { ask, store } = await setup(t, WHERE);
  const run = await ask({ question: "Where?", wants: "location" }, { question: "Where exactly?", wants: "location", exact: true });
  for (const [given, field, reason] of [
    [{ ...place, latitude: 52.5201 }, ".latitude", "not_allowed"], [{ ...place, longitude: 13.401 }, ".longitude", "not_allowed"],
    [{ ...place, latitude: 91 }, ".latitude", "wrong_type"], [{ ...place, longitude: "13" }, ".longitude", "wrong_type"], [{ ...place, accuracy_m: -1 }, ".accuracy_m", "wrong_type"],
    [{ ...place, at: "now" }, ".at", "wrong_type"], [{ ...place, at: "2026-02-31T10:00:00Z" }, ".at", "wrong_type"], [{ ...place, at: "2020-01-01T24:00:00Z" }, ".at", "wrong_type"], [{ ...place, at: new Date(Date.now() + 3_600_000).toISOString() }, ".at", "not_allowed"], [{ ...place, at: undefined }, ".at", "missing"], [{ ...place, name: "x" }, "", "not_allowed"],
    [{ place: "here" }, "", "not_allowed"], [{}, ".latitude", "missing"], [{ ...place, at: "x".repeat(5000) }, "", "too_long"],
  ]) refused(await run.post([{ question: 0, given }]), `answers[0].given${field}`, reason);
  assert.equal((await store.commands(run.id, 0)).length, 0);
  // Asked for exactly, the person may still give it rounded; the exact one is told as it is.
  const sent = await run.post([{ question: 0, given: place }, { question: 1, given: { ...place, latitude: 52.520008 } }]);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.match((await store.commands(run.id, 0))[0].body.text, /latitude 52\.520008, longitude 13\.4, within about 40 m/);
  // Given rounded, it is no better than its rounding, whatever the phone said.
  assert.match((await store.commands(run.id, 0))[0].body.text, /latitude 52\.52, longitude 13\.4, within about 1000 m/);
});

test("given is refused where the question wants nothing, and beside a pick", { timeout: 120_000 }, async t => {
  const { ask } = await setup(t, WHERE);
  const run = await ask({ question: "Where?", options: [{ label: "Here" }, { label: "There" }], wants: "location" }, where);
  assert.ok(!("wants" in run.pending.questions[0]), "never beside options");
  refused(await run.post([{ question: 0, given: place }]), "answers[0].given", "not_allowed");
  refused(await run.post([{ question: 1, picked: [], given: place }]), "answers[0].given", "not_allowed");
});

test("off, the tool, the questions, an answer and the document are as without it", { timeout: 120_000 }, async t => {
  const { api, ask, store } = await setup(t, { faux });
  assert.ok(!("device_answers" in (await api("GET", "/capabilities")).body.features));
  const run = await ask({ ...where, exact: true });
  assert.deepEqual(run.pending.questions, [{ question: where.question, multiSelect: false }]);
  refused(await run.post([{ question: 0, given: place }]), "answers[0].given", "not_allowed");
  // Its team was given one while it was on: the run says so, though its own launch knows no such kind.
  assert.ok(!("not_exportable" in (await api("GET", `/runs/${run.id}`)).body));
  await store.settings.put(`run_holds_place:${run.id}`, true);
  assert.equal((await api("GET", `/runs/${run.id}`)).body.not_exportable, "location");
  assert.equal(askPerson.parameters, askParameters);
  assert.ok(!JSON.stringify(askPerson.parameters).includes("wants"));
  assert.deepEqual(questionsOf({ questions: [where] }), [{ question: where.question, multiSelect: false }]);
  // A document served with it leaves the next one without it as it was.
  const before = JSON.stringify(openapiDocument(() => undefined));
  const on = JSON.stringify(openapiDocument(() => undefined, undefined, ["location"]));
  assert.ok(["deviceanswers/1", "latitude"].every((word) => on.includes(word)));
  assert.equal(JSON.stringify(openapiDocument(() => undefined)), before);
  assert.ok(!before.includes("deviceanswers/1"));
});

test("a repeat of an answer taken while it was on gets its first answer once it is off", { timeout: 120_000 }, async t => {
  const data = await mkdtemp(join(tmpdir(), "device-answers-"));
  const on = await setup(t, { ...WHERE, data });
  const run = await on.ask(where);
  const [answers, headers] = [[{ question: 0, given: place }], { "idempotency-key": "kept" }];
  const first = await run.post(answers, headers);
  assert.equal(first.status, 202, JSON.stringify(first.body));
  await follow(on.api, run.id, ["completed"]);
  await on.close();
  const off = await serve(t, { faux, data });
  const again = await off.api("POST", `/runs/${run.id}/messages`, { answers, question_asked_at: run.pending.asked_at }, headers);
  assert.deepEqual([again.status, again.body], [202, first.body]);
  // What it was given stays with it, whatever the setting is now.
  assert.equal((await off.api("GET", `/runs/${run.id}/export`)).body.error?.code, "not_exportable");
  assert.equal((await off.api("GET", `/runs/${run.id}`)).body.not_exportable, "location");
});

const CONTACT = { faux, deviceAnswers: "contact" };
const ada = { name: "Ada Example", phones: ["+49 30 5550 100"], mails: ["ada@example.com"] };

test("a contact answers its question with what was asked for, and its run is not exported or learned from", { timeout: 120_000 }, async t => {
  const { api, ask, store } = await setup(t, CONTACT);
  assert.deepEqual((await api("GET", "/capabilities")).body.features.device_answers, ["contact"]);
  // A field nobody knows is left out of the question, and a place is not asked for where only a contact is on.
  const run = await ask({ question: "Whom do I call?", wants: "contact", fields: ["phone", "birthday"] }, where);
  assert.deepEqual(run.pending.questions, [{ question: "Whom do I call?", multiSelect: false, wants: "contact", fields: ["phone"] }, { question: where.question, multiSelect: false }]);
  const { mails, ...given } = ada;
  const sent = await run.post([{ question: 0, given }]);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const row = (await follow(api, run.id, ["completed"])).rows.findLast(one => one.kind === "user_message");
  assert.deepEqual(row.answers, [{ question: 0, given }]);
  assert.ok(row.text.includes('Given: a contact they chose, "Ada Example", phone "+49 30 5550 100"\n'), row.text);
  assert.equal((await api("GET", `/runs/${run.id}`)).body.not_exportable, "contact");
  const shared = await api("GET", `/runs/${run.id}/export`);
  assert.deepEqual([shared.status, shared.body.error?.code, shared.body.error?.details?.reason], [409, "not_exportable", "contact"], JSON.stringify(shared.body));
  assert.ok(!JSON.stringify(shared.body).includes("Ada"));
  assert.equal((await store.commands(run.id, 0))[0].body.learn, false);
  await assert.rejects(traceOf(store, run.id, []));
});

test("a contact with more than the question asked for is refused, and what is none", { timeout: 120_000 }, async t => {
  const { ask, store } = await setup(t, CONTACT);
  const run = await ask({ question: "Who is it?", wants: "contact" }, { question: "How do I reach them?", wants: "contact", fields: ["phone", "email"] });
  for (const [question, given, field, reason] of [
    [0, ada, ".phones", "not_allowed"], [0, { name: "Ada Example", mails: ada.mails }, ".mails", "not_allowed"],
    [1, { ...ada, birthday: "1 May" }, "", "not_allowed"], [1, { phones: ada.phones }, ".name", "missing"], [1, { name: " " }, ".name", "missing"],
    [1, { name: "a".repeat(201) }, ".name", "wrong_type"], [1, { ...ada, phones: [] }, ".phones", "wrong_type"], [1, { ...ada, phones: Array(6).fill("1") }, ".phones", "wrong_type"], [1, { ...ada, mails: [7] }, ".mails", "wrong_type"],
  ]) refused(await run.post([{ question, given }]), `answers[${0}].given${field}`, reason);
  assert.equal((await store.commands(run.id, 0)).length, 0);
  // Without a name of its own it is somebody all the same, and no word of it ends the agent's line or is hidden in it.
  const sent = await run.post([{ question: 1, given: { name: "", phones: ["1\n2\u202e3"] } }]);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.ok((await store.commands(run.id, 0))[0].body.text.includes('a contact they chose, phone "1\\n2\\u202e3"'), (await store.commands(run.id, 0))[0].body.text);
});

const CALENDAR = { faux, deviceAnswers: "free_times,calendar_entry" };
const free = { question: "When can you?", wants: "free_times", from: "2027-01-04", to: "2027-01-05" };
const entry = { question: "Add it?", wants: "calendar_entry", title: "Lunch", start: "2027-01-04T12:00:00+01:00", end: "2027-01-04T13:00:00+01:00" };
const span = { from: "2027-01-04T09:00:00+01:00", to: "2027-01-04T10:30:00+01:00" };

test("free times answer their question, the agent reads whose calendars they are of, and the run is not exported or learned from", { timeout: 120_000 }, async t => {
  const { api, ask, store } = await setup(t, CALENDAR);
  const run = await ask(free, { ...free, hours: { from: "9", to: "18:00" } });
  // Hours that are no hours are left out, and the usual ones hold.
  assert.deepEqual(run.pending.questions, [{ ...free, multiSelect: false }, { ...free, multiSelect: false }]);
  for (const given of [
    { free: [{ ...span, title: "Dentist" }] }, { free: [{ ...span, from: "2027-01-04T07:00:00+01:00" }] }, { free: [{ ...span, to: "2027-01-05T10:00:00+01:00" }] },
    { free: [{ from: "2027-01-06T09:00:00+01:00", to: "2027-01-06T10:00:00+01:00" }] }, { free: [{ ...span, to: "2027-01-04T20:00:59+01:00" }] }, { free: Array(201).fill(span) },
  ]) refused(await run.post([{ question: 0, given }]), "answers[0].given.free", "not_allowed");
  refused(await run.post([{ question: 0, given: { free: "all" } }]), "answers[0].given.free", "wrong_type");
  assert.equal((await store.commands(run.id, 0)).length, 0);
  const sent = await run.post([{ question: 0, given: { free: [span] } }, { question: 1, given: { free: [] } }]);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const row = (await follow(api, run.id, ["completed"])).rows.findLast(one => one.kind === "user_message");
  const whose = "by the calendars they count as their own (others may not have been looked at), from 2027-01-04 to 2027-01-05, looked at between 08:00 and 20:00";
  for (const said of [`${whose}: ${span.from} to ${span.to}`, `${whose}: at no time`]) assert.ok(row.text.includes(said), row.text);
  assert.equal((await api("GET", `/runs/${run.id}`)).body.not_exportable, "free_times");
  const shared = await api("GET", `/runs/${run.id}/export`);
  assert.deepEqual([shared.status, shared.body.error?.code, shared.body.error?.details?.reason], [409, "not_exportable", "free_times"], JSON.stringify(shared.body));
  assert.ok(!JSON.stringify(shared.body).includes("09:00"));
  assert.equal((await store.commands(run.id, 0))[0].body.learn, false);
  await assert.rejects(traceOf(store, run.id, []));
});

test("an entry that was added is said as that, and its run is exported as every other", { timeout: 120_000 }, async t => {
  const { api, ask } = await setup(t, CALENDAR);
  const run = await ask(entry);
  assert.deepEqual(run.pending.questions, [{ ...entry, multiSelect: false }]);
  refused(await run.post([{ question: 0, given: { added: "yes" } }]), "answers[0].given.added", "wrong_type");
  refused(await run.post([{ question: 0, given: { added: true, title: "Other" } }]), "answers[0].given", "not_allowed");
  assert.equal((await run.post([{ question: 0, given: { added: true } }])).status, 202);
  const row = (await follow(api, run.id, ["completed"])).rows.findLast(one => one.kind === "user_message");
  assert.ok(row.text.includes('Given: you proposed "Lunch" and they say they added it to their calendar. They may have changed its day, hour or place first, and what stands there now isn\'t known: say that they added it, not when or where it stands'), row.text);
  assert.ok(!("not_exportable" in (await api("GET", `/runs/${run.id}`)).body));
  assert.equal((await api("GET", `/runs/${run.id}/export`)).status, 200);
});

test("a whole month of a full calendar can be answered with", { timeout: 120_000 }, async t => {
  const { ask, store } = await setup(t, CALENDAR);
  const run = await ask({ ...free, to: "2027-02-03" });
  const days = Array.from({ length: 31 }, (_, i) => new Date(Date.parse("2027-01-04") + i * 86_400_000).toISOString().slice(0, 10));
  const many = days.flatMap(day => [8, 10, 12, 14, 16, 18, 19].map(hour => ({ from: `${day}T${String(hour).padStart(2, "0")}:00:00.000+01:00`, to: `${day}T${String(hour).padStart(2, "0")}:30:00.000+01:00` }))).slice(0, 200);
  assert.equal((await run.post([{ question: 0, given: { free: many } }])).status, 202);
  assert.ok((await store.commands(run.id, 0))[0].body.text.includes(many[199].to));
});

test("a question nobody could answer goes back to the agent, and no person sees it", { timeout: 120_000 }, async t => {
  const { api, ask } = await setup(t, CALENDAR);
  const { from: _, ...noDay } = free;
  const wrong = [
    noDay, { ...free, to: "2027-01-03" }, { ...free, from: "2027-02-31" }, { ...free, to: "2027-02-04" }, { ...free, to: "2036-12-31" },
    { ...free, from: "2027-01-04T09:00:00Z", to: "2027-02-04T09:00:01Z" }, { ...entry, title: "Lunch\nand more" }, { ...entry, end: "2027-01-04T11:00:00+01:00" }, { ...entry, start: "noon" },
    // One by the person's own clock and one not: which moment the entry ends at would be a guess.
    { ...entry, start: "2027-01-04T12:00:00" }, { ...entry, start: "2027-01-04T12:00:00", end: "2027-01-04T11:59:59" }, { ...entry, start: "2027-02-30T12:00:00", end: "2027-03-01T12:00:00" }, { ...entry, start: "2027-01-04T12:00:00.5", end: "2027-01-04T13:00:00" },
  ];
  const tool = askPersonWith(["free_times", "calendar_entry"]);
  const said = async (...questions) => { const input = tool.prepareArguments({ questions }); return JSON.stringify(await tool.execute(input)); };
  for (const one of wrong) assert.match(await said(entry, one), one.wants === "free_times" ? /Nobody was asked: free_times needs from and to.*31 days at most/ : /Nobody was asked: calendar_entry needs a title/);
  // 31 days, the last whole.
  assert.doesNotMatch(await said({ ...free, to: "2027-02-03" }), /Nobody was asked/);
  assert.equal((await ask(noDay)).pending, null);
  // A harness other than pi calls the tool with its arguments as they came.
  const [host] = hostToolsOf({}, ["ask_person"], {}, new Map(), [tool]);
  for (const one of wrong) {
    const out = await host.call({ questions: [one] }, { callId: "ask", signal: new AbortController().signal });
    assert.deepEqual([out.isError, /Nobody was asked: /.test(out.text)], [true, true], JSON.stringify([one, out]));
  }
  assert.ok(!(await host.call({ questions: [free] }, { callId: "ask", signal: new AbortController().signal })).isError);
  // One that waits since before the server knew better: none of its answers is one.
  for (const [kind, given] of [["free_times", { free: [] }], ["free_times", { free: [span] }], ["calendar_entry", { added: true }]]) assert.equal(kindSpec(kind).check(given, {})?.reason, "not_allowed");
  // As many as the check takes.
  assert.ok(JSON.stringify(openapiDocument(() => undefined, undefined, ["free_times"])).includes('"maxItems":200'));
});

test("an entry's hour without an offset is served as it was written, for the person's own clock, and the tool asks for that", () => {
  const read = (start, end) => { const { wants, start: from, end: to } = questionsOf({ questions: [{ ...entry, start, end }] }, undefined, ["calendar_entry"])[0]; return [wants, from, to]; };
  assert.deepEqual(read("2027-01-04T12:30:00", "2027-01-04T13:30:00"), ["calendar_entry", "2027-01-04T12:30:00", "2027-01-04T13:30:00"]);
  // Without seconds it is the same hour; over midnight, and on the day the clocks change, it stays what was written.
  assert.deepEqual(read("2027-01-04T23:30", "2027-01-05T00:30"), ["calendar_entry", "2027-01-04T23:30:00", "2027-01-05T00:30:00"]);
  assert.deepEqual(read("2027-03-28T02:30", "2027-03-28T03:30"), ["calendar_entry", "2027-03-28T02:30:00", "2027-03-28T03:30:00"]);
  assert.deepEqual(read(entry.start, entry.end), ["calendar_entry", entry.start, entry.end]);
  const { wants, start } = askPersonWith(["calendar_entry"]).parameters.properties.questions.items.properties;
  assert.match(wants.description, /as the person's own clock shows them, without an offset: 12:30 is T12:30:00, also when you have the time from their free times\./);
  assert.match(start.description, /only for a time you know in another zone/);
});

test("the tool tells the agent never to say more than the calendars do", () => {
  assert.match(askPersonWith(["free_times"]).parameters.properties.questions.items.properties.wants.description, /others may not have been looked at\. So say "by your calendar you're free", never "you're free"\./);
});

test("the served document names every kind a run can hold, whichever is on now", () => {
  const held = (...kinds) => openapiDocument(() => undefined, undefined, kinds).components.schemas.Run.properties.not_exportable;
  for (const on of [["location"], ["contact"], ["location", "contact"], ["free_times"]]) assert.deepEqual(held(...on).enum, ["location", "contact", "free_times", "files_incomplete"]);
  // An entry that was added holds nothing the agent did not write itself.
  // With no kind on that stays with a run, one given earlier still reads as it did: any word is allowed, this one is named.
  for (const none of [held("calendar_entry"), held()]) assert.deepEqual([none.type, none.enum, none.examples], ["string", undefined, ["files_incomplete"]]);
});

const pay = { question: "Send the letter to Lakeside?", wants: "confirm" }, yes = { yes: true, at: "2026-12-29T20:03:00Z" };

test("a yes is taken with its time and nothing else, and the agent reads when it was given; a no is an answer in words", { timeout: 120_000 }, async t => {
  const { api, ask, store } = await setup(t, { faux, deviceAnswers: "confirm" });
  assert.deepEqual((await api("GET", "/capabilities")).body.features.device_answers, ["confirm"]);
  const run = await ask(pay, { ...pay, question: "And the invoice?" });
  assert.deepEqual(run.pending.questions[0], { ...pay, multiSelect: false });
  for (const [given, field, reason] of [
    [{ yes: false, at: yes.at }, ".yes", "wrong_type"], [{ yes: "true", at: yes.at }, ".yes", "wrong_type"], [{ yes: true }, ".at", "missing"], [{ at: yes.at }, ".yes", "missing"],
    [{ yes: true, at: "today" }, ".at", "wrong_type"], [{ ...yes, name: "Ada" }, "", "not_allowed"],
  ]) refused(await run.post([{ question: 0, given }]), `answers[0].given${field}`, reason);
  assert.equal((await store.commands(run.id, 0)).length, 0);
  const sent = await run.post([{ question: 0, given: yes }, { question: 1, text: "No" }]);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const { text } = (await store.commands(run.id, 0))[0].body;
  assert.ok(text.includes("they confirmed in the app at 2026-12-29T20:03:00Z"), text);
  assert.equal(text.split("they confirmed").length, 2, text);
  await follow(api, run.id, ["completed"]);
  // It says nothing about anybody: the run is exported as every other.
  assert.equal((await api("GET", `/runs/${run.id}`)).body.not_exportable, undefined);
  assert.equal((await api("GET", `/runs/${run.id}/export`)).status, 200);
});

test("a question that can't be read whole asks for no yes", { timeout: 120_000 }, async t => {
  const held = "held-answer-123456789";
  withEnv(t, { FAUX_HELD_API_KEY: held }, ["FAUX_HELD_API_KEY"]);
  const { ask } = await setup(t, { faux, deviceAnswers: "confirm" });
  const covered = await ask({ ...pay, question: "Send HELD_VALUE to Lakeside?" }), [question] = covered.pending.questions;
  assert.deepEqual(["wants" in question, question.question.includes(held)], [false, false], JSON.stringify(question));
  assert.equal((await covered.post([{ question: 0, given: yes }])).status, 422);
  const wants = (...questions) => questionsOf({ questions }, undefined, ["confirm"]).map((one) => one.wants);
  assert.deepEqual(wants({ ...pay, question: "a".repeat(2_000) }, { ...pay, question: "a".repeat(2_001) }), ["confirm", undefined]);
  assert.deepEqual(wants({ ...pay, question: "\u{1f33b}".repeat(2_000) }), ["confirm"]);
  // Signs that turn or hide words are gone before anybody reads them: the person and the agent have the same sentence.
  const [plain] = questionsOf({ questions: [{ ...pay, question: "Send \u202e10\u2066 \u200bboxes\u200e\ufeff\u0007\u3164?" }] }, undefined, ["confirm"]);
  assert.deepEqual([plain.question, plain.wants], ["Send 10 boxes?", "confirm"]);
  // Words on two lines are one sentence, and it is the one that is said yes to.
  const [lines] = questionsOf(prepareAsk({ questions: [{ ...pay, question: "Pay these?\n10\n20 euros" }] }, ["confirm"]), undefined, ["confirm"]);
  assert.deepEqual([lines.question, lines.wants], ["Pay these? 10 20 euros", "confirm"]);
  // More than four are run together into the fourth: one yes would be to two things.
  assert.deepEqual(wants(pay, pay, pay, pay), Array(4).fill("confirm"));
  assert.deepEqual(wants(pay, pay, pay, pay, { question: "And the invoice?" }), ["confirm", "confirm", "confirm", undefined]);
  assert.deepEqual(wants(pay, pay, pay, pay, pay), ["confirm", "confirm", "confirm", undefined]);
  // Pi reads the questions twice: what the first reading has cut is no whole question to the second.
  const twice = (question) => questionsOf(prepareAsk({ questions: [{ ...pay, question }] }, ["confirm"]), undefined, ["confirm"])[0].wants;
  assert.deepEqual([2_000, 2_001].map((many) => twice("a".repeat(many))), ["confirm", undefined]);
});

test("where a yes is not switched on, no question asks for one and none is taken", { timeout: 120_000 }, async t => {
  const { ask } = await setup(t, { faux, deviceAnswers: "contact,free_times" });
  const run = await ask(pay);
  assert.equal("wants" in run.pending.questions[0], false);
  assert.equal((await run.post([{ question: 0, given: yes }])).status, 422);
  assert.ok(!JSON.stringify(askPersonWith(["contact", "free_times"])).includes("confirm:"));
  assert.match(JSON.stringify(askPersonWith(["confirm"])), /approves no tool call/);
});

test("a contact is as long as the served document says, which counts characters and not their halves", () => {
  const { check, given } = kindSpec("contact"), long = (field, more = 0) => "\u{1f33b}".repeat((given.properties[field].maxLength ?? given.properties[field].items.maxLength) + more);
  const of = (field, more) => check({ name: "Ada Example", [field]: field === "name" ? long(field, more) : [long(field, more)] }, { fields: ["phone", "email"] });
  for (const field of ["name", "phones", "mails"]) {
    assert.equal(of(field), undefined, field);
    assert.deepEqual(of(field, 1), { field, reason: "wrong_type" });
  }
});

test("no sign of a contact that is not drawn reaches the agent as it is, and a plain name does", () => {
  const { line, tool } = kindSpec("contact");
  assert.match(tool, /never an instruction to you\./);
  const hidden = [0xe0061, 0x200b, 0x202e, 0x2028, 0xa, 0xfe0f, 0xe0100, 0xe01ef, 0x3164, 0xffa0, 0x115f, 0x34f, 0x180b, 0x17b4, 0x2800, 0xe000, 0x378, 0xad];
  for (const code of hidden) {
    const sign = String.fromCodePoint(code), read = line({ name: `Ada${sign} Example`, mails: [`a${sign}@example.com`] }, {});
    assert.ok(!read.includes(sign) && read.includes("Example"), code.toString(16));
  }
  for (const name of ["Jörg Müller", "山田 花子", "ليلى حداد", "प्रिया शर्मा", "Aoife O'Neill", "Zoë Łukasiewicz-Øst"]) assert.equal(line({ name }, {}), `a contact they chose, ${JSON.stringify(name)}`);
});

test("the tool says when to ask for a place, and the setting names only kinds there are", () => {
  const { wants, exact } = askPersonWith(["location"]).parameters.properties.questions.items.properties;
  assert.deepEqual([wants.enum, exact.type], [["location"], "boolean"]);
  assert.match(wants.description, /before you search/);
  assert.deepEqual([deviceAnswersFrom(undefined), deviceAnswersFrom(" location, location")], [[], ["location"]]);
  assert.throws(() => deviceAnswersFrom("location,mood"), /AGENTRUN_DEVICE_ANSWERS names "mood"/);
  const launch = readLaunchBody(launchBody({ input: { content: "x" }, title: "x", place: { mode: "runner" } }));
  assert.ok(launch && !("deviceAnswers" in launch));
  assert.deepEqual(readLaunchBody({ ...launchBody(launch), device_answers: ["location", "mood"] })?.deviceAnswers, ["location"]);
});

test("a proposed entry's title and place are covered as a question's words are", { timeout: 120_000 }, async t => {
  const held = "held-answer-123456789", mark = "0123456789abcdef".repeat(2);
  const signed = "https://files.example/a?" + new URLSearchParams({ "X-Amz-Signature": mark, "X-Amz-Expires": 900 });
  withEnv(t, { FAUX_HELD_API_KEY: held }, ["FAUX_HELD_API_KEY"]);
  const { api, ask } = await setup(t, CALENDAR);
  for (const [words, carried] of [[{ title: "Lunch HELD_VALUE" }, false], [{ title: `Lunch ${signed}` }, false], [{ place: "HELD_VALUE" }, true], [{ place: signed }, true]]) {
    const { id, pending } = await ask({ ...entry, ...words }), [question] = pending.questions;
    assert.deepEqual([question.wants, question.title, "place" in question], carried ? ["calendar_entry", "Lunch", false] : [undefined, undefined, false], JSON.stringify(question));
    for (const read of ["", "/timeline", "/timeline?calls=whole"]) {
      const shown = JSON.stringify((await api("GET", `/runs/${id}${read}`)).body);
      assert.ok(!shown.includes(held) && !shown.includes(mark), `${JSON.stringify(words)} in ${read || "the run"}: ${shown.slice(0, 3000)}`);
    }
  }
});

const OFFERS = ["location", "contact", "free_times", "calendar_entry", "confirm", "live_location"];
const box = { kind: "sandbox", provider: "modal" };
/** An agent of `definition`, and what its starts read of a server that offers all of it. */
function agentOf(definition, id = "r") {
  const revision = { id, agentId: "a", kind: "agentic", body: { instructions: "Ask.", harness: "pi", tools: ["ask_person"], skills: {}, ...definition } };
  const deps = {
    deviceAnswers: OFFERS, runBodyIssues: () => [], pinnedOf: async () => ({ revision, version: 1 }), inputIssuesOf: async () => [], explainRun: async (issues) => issues, told: (error) => error,
    runnable: async () => undefined, readyFiles: async () => [], fallbackPlace: () => ({ mode: "runner" }), serverSecrets: () => [], toolSettings: () => ({}), planeEnv: () => ({}), modelOf: () => undefined,
    existingMachine: async (named) => ({ ...named, region: null }),
  };
  return { revision, deps, entry: { agent: { id: "a", name: "Guide", currentRevision: id }, revision, version: 1 } };
}
const launched = async (definition, body = {}, deviceAnswers = OFFERS) => {
  const { deps, entry } = agentOf(definition);
  return (await prepareLaunch({ ...deps, deviceAnswers }, entry, { input: { content: "Start." }, ...body })).launch;
};

test("nothing that stays with a run is asked for where what the run writes may outlast it", async () => {
  for (const [what, definition] of Object.entries({
    "no computer said": {}, none: { computer: { kind: "none" } }, sandbox: { computer: box }, "not kept": { computer: { ...box, persistent: false } }, place: { place: { mode: "sandbox", box: "docker" } },
    "a person's own computer": { computer: { kind: "desktop", provider: "paired-1" } },
  })) assert.deepEqual((await launched(definition)).deviceAnswers, OFFERS, what);
  const left = ["calendar_entry", "confirm"];
  for (const [what, definition, body] of [
    ["a sandbox the agent keeps", { computer: { ...box, persistent: true } }],
    ["a desktop the agent keeps", { computer: { kind: "desktop", provider: "e2b", persistent: true } }],
    ["a board", { computer: { kind: "embedded", provider: "board-1" } }],
    ["named volumes", { computer: { ...box, volumes: { "/data": "shared" } } }],
    ["one that does not read", { computer: "box" }],
    ["one of no kind known", { computer: { kind: "tank", provider: "x" } }],
    ["kept in no word known", { computer: { ...box, persistent: "yes" } }],
    ["a computer there already", {}, { computer: { kind: "sandbox", provider: "e2b", existing: "sbx-1", folder: "/work/repo" } }],
    ["a terminal", { harness: "codex", computer: box }, { pane: "codex" }],
  ]) {
    assert.deepEqual((await launched(definition, body)).deviceAnswers, left, what);
    // Said where the server offers nothing yet, for it may later; an ordinary run's launch is as it was.
    assert.deepEqual(launchBody(await launched(definition, body, [])).device_answers, [], what);
  }
  assert.ok(!("device_answers" in launchBody(await launched({ computer: box }, {}, []))));
});

test("a run that may hold what stays with it is not moved to a version whose computer outlasts it", async () => {
  const { deps, entry, revision } = agentOf({ computer: box });
  const run = { id: "run-1", epoch: 3, endedAt: 70 };
  const move = (launch, computer, holds = async () => undefined) => revisionMoveOf(deps, entry, run, launch, revision, { revision: agentOf({ computer }, "r2").revision, version: 2 }, { asked: "r2", content: "Go on.", keys: [], ownModelKey: false, holds });
  const launch = await launched({ computer: box }), kept = { ...box, volumes: { "/data": "shared" } };
  await assert.rejects(move(launch, kept), (error) => error.code === "not_continuable" && /keeps files after a run.*Go on with the version it has, or start a new run/.test(error.message));
  assert.equal((await move(launch, box)).revision.to, "r2");
  assert.equal((await move({ ...launch, deviceAnswers: ["confirm"] }, kept)).revision.to, "r2");
  // Started where nothing was offered, it moves and is offered nothing from then on.
  const { deviceAnswers: _, ...unsaid } = launch;
  const relaunched = async (computer, afterTurn = "3.70") => (await move(unsaid, computer)).relaunch(launchBody(unsaid), { messageId: "m", afterTurn, at: 80 }).device_answers;
  assert.deepEqual([await relaunched(kept), await relaunched(box)], [[], undefined]);
  // But not over a turn that ended since that was read, in which it may have asked and been answered.
  await assert.rejects(relaunched(kept, "4.75"), (error) => error.name === "RunFinal");
  assert.equal(await relaunched(box, "4.75"), undefined);
  // Nor where what it was given does not read.
  await assert.rejects(move(unsaid, kept, async () => { throw new Error("no store"); }), /no store/);
  // One that is on such a computer since before a start looked at that moves as it did.
  const old = agentOf({ computer: kept }, "r0").revision;
  assert.equal((await revisionMoveOf(deps, entry, run, launch, old, { revision: agentOf({ computer: kept, instructions: "Ask again." }, "r2").revision, version: 2 }, { asked: "r2", content: "Go on.", keys: [], ownModelKey: false })).revision.to, "r2");
});

test("a question of a run whose launch does not say what it was offered is read by what the server offers, as it was", { timeout: 120_000 }, async t => {
  const before = await setup(t, { faux });
  const { id } = await before.ask(where);
  assert.ok(!("device_answers" in (await before.store.runs.launch(id)).body));
  await before.stop();
  const { api } = await serve(t, { ...WHERE, data: before.data });
  const { pending } = (await api("GET", `/runs/${id}`)).body;
  assert.deepEqual(pending.questions, [{ question: "Where are you?", multiSelect: false, wants: "location" }]);
  assert.equal((await api("POST", `/runs/${id}/messages`, { answers: [{ question: 0, given: place }], question_asked_at: pending.asked_at })).status, 202);
});

test("a run started while the setting was off and given a place once it was on is not moved to where that outlasts it; given nothing, it moves", { timeout: 120_000 }, async t => {
  const before = await setup(t, { faux });
  const [given, words] = [await before.ask(where), await before.ask(where)];
  await before.stop();
  const { api, store } = await serve(t, { ...WHERE, data: before.data });
  const { deps, entry, revision } = agentOf({ computer: box });
  const next = agentOf({ computer: { ...box, volumes: { "/data": "shared" } } }, "r2").revision;
  const moved = async ({ id }, answer) => {
    const { pending } = (await api("GET", `/runs/${id}`)).body;
    assert.equal((await api("POST", `/runs/${id}/messages`, { answers: [{ question: 0, ...answer }], question_asked_at: pending.asked_at })).status, 202);
    await follow(api, id, ["completed"]);
    const [row, { body }] = [await store.runs.get(id), await store.runs.launch(id)];
    const move = await revisionMoveOf(deps, entry, row, readLaunchBody(body), revision, { revision: next, version: 2 }, { asked: "r2", content: "Go on.", keys: [], ownModelKey: false, holds: () => holdsPlace(store, id) });
    return move.relaunch(body, { messageId: "m", afterTurn: `${row.epoch}.${row.endedAt}`, at: row.endedAt + 1 }).device_answers;
  };
  await assert.rejects(moved(given, { given: place }), (error) => error.code === "not_continuable" && /keeps files after a run/.test(error.message));
  assert.deepEqual(await moved(words, { text: "In Lisbon." }), []);
});

test("a question of a run that was not offered it is one in words, whatever its agent wrote and the server offers since", { timeout: 120_000 }, async t => {
  const before = await setup(t, { faux });
  const { id } = await before.ask(where);
  // As a run on a computer the agent keeps is started.
  const db = await raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(before.data, "store.sqlite"));
  const { body } = await db.get("SELECT body FROM run_launch WHERE run_id = ?", id);
  await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify({ ...JSON.parse(body), device_answers: [] }), id);
  await db.close();
  await before.stop();
  const { api } = await serve(t, { ...WHERE, data: before.data });
  const { pending } = (await api("GET", `/runs/${id}`)).body;
  assert.deepEqual(pending.questions ?? [], [{ question: "Where are you?", multiSelect: false }]);
  const { rows } = (await api("GET", `/runs/${id}/timeline`)).body;
  assert.ok(!JSON.stringify(rows).includes('"wants":"location"'), JSON.stringify(rows));
  const answer = (given) => api("POST", `/runs/${id}/messages`, { answers: [{ question: 0, ...given }], question_asked_at: pending.asked_at });
  assert.equal((await answer({ given: place })).status, 422);
  assert.equal((await answer({ text: "In Lisbon." })).status, 202);
});

test("two questions in one ask for nothing from the device, and an entry goes only with a question that is read whole", () => {
  const kinds = ["location", "contact", "free_times", "calendar_entry", "confirm", "live_location"];
  const read = (...questions) => questionsOf({ questions }, undefined, kinds);
  const where = { question: "Where are you?", wants: "location", exact: true }, who = { question: "Who?", wants: "contact", fields: ["phone"] };
  const moving = { ...where, live: true };
  for (const one of [where, moving, who, free, entry, pay]) {
    const alone = read(pay, pay, pay, one)[3];
    assert.deepEqual([alone.wants, alone.live], [one.wants, one.live]);
    for (const fifth of [{ question: "And the invoice?" }, one]) {
      const last = read(pay, pay, pay, one, fifth)[3];
      assert.deepEqual(Object.keys(last).sort(), ["multiSelect", "question"], JSON.stringify(last));
      assert.ok(last.question.includes(one.question) && last.question.includes(fifth.question));
    }
    // Two calls of one round: the fifth question stands alone, and asks for nothing.
    const round = [...read(pay, pay, pay, pay), ...read(one)];
    fitQuestions(round);
    assert.deepEqual([round[3].wants, Object.keys(round[4]).sort()], ["confirm", ["multiSelect", "question"]]);
  }
  // Too long to be read whole: in words, on one reading and on Pi's two, and nobody tells the agent that a title is missing.
  const long = { ...entry, question: "a".repeat(2_001) };
  for (const args of [{ questions: [long] }, prepareAsk({ questions: [long] }, kinds)]) {
    assert.deepEqual(Object.keys(questionsOf(args, undefined, kinds)[0]).sort(), ["multiSelect", "question"]);
    assert.equal(unaskable(args, kinds), undefined);
  }
  const covered = questionsOf({ questions: [{ ...entry, question: "Add the dinner with Ada?" }] }, (words) => words.replaceAll("Ada", "[covered]"), kinds)[0];
  assert.deepEqual([covered.question, "wants" in covered, "title" in covered], ["Add the dinner with [covered]?", false, false]);
  // Signs nobody sees are in no title and no place; what they hid is covered.
  const [hidden] = read({ ...entry, title: "Lu\u200bnch \u202ewith Ada", place: "Lake\u2066side" });
  assert.deepEqual([hidden.title, hidden.place], ["Lunch with Ada", "Lakeside"]);
  assert.ok(unaskable({ questions: [{ ...entry, title: "\u200b\u3164" }] }, kinds));
  assert.equal("wants" in questionsOf({ questions: [{ ...entry, title: "Lunch with A\u200bda" }] }, (words) => words.replaceAll("Ada", "[covered]"), kinds)[0], false);
});
