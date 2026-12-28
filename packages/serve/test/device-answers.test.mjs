// An answer given from the person's device (deviceanswers/1): a question says what it wants, the answer names a file by the
// id its upload gave, and that file goes in with the message's. Off, none of it is there.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deviceAnswersFrom } from "../dist/device-answers.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { openapiDocument } from "../dist/openapi.js";
import { askParameters, questionsOf } from "../dist/questions.js";
import { withoutGiven } from "../dist/run-export.js";
import { askPerson, askPersonWith } from "../dist/tools.js";
import { Uploads } from "../dist/uploads.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { agent, answered, call as ring, client, cookieOf, follow, runDir, serve } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";

const faux = new URL("./fixtures/faux-question-choices.mjs", import.meta.url).pathname;
const ON = { faux, messageFiles: true, deviceAnswers: "photo, file,scan" };
const plan = { question: "Which plan?", wants: "file" };
const photo = { question: "What does it look like?", wants: "photo" };

async function setup(t, options = ON) {
  const server = await serve(t, options);
  await answered(server.api("POST", "/agents", agent("forms", { tools: ["ask_person", "read"] })), 201);
  const call = async (method, path, { caller = "ana", type, body, headers } = {}) => {
    const response = await fetch(server.baseUrl + path, { method, body: type ? body : body && JSON.stringify(body), headers: { authorization: `Bearer ${server.token}`, "agentrun-caller": caller, "content-type": type ?? "application/json", ...headers } });
    return { status: response.status, body: await response.json() };
  };
  const upload = async (path, more) => {
    const { status, body } = await call("POST", `/files?path=${encodeURIComponent(path)}`, { type: path.endsWith(".jpg") ? "image/jpeg" : "text/plain", body: `bytes of ${path}`, ...more });
    assert.equal(status, 201, JSON.stringify(body));
    return body.file.file_id;
  };
  const ask = async (...questions) => {
    const id = (await answered(server.api("POST", "/agents/forms/runs", { input: { content: JSON.stringify([{ questions }]) } }), 202)).body.run_id;
    await follow(server.api, id, ["input_required", "failed"]);
    const { pending } = (await server.api("GET", `/runs/${id}`)).body;
    return { id, pending, post: (answers, more = {}) => call("POST", `/runs/${id}/messages`, { ...more, body: { answers, question_asked_at: pending.asked_at, ...more.body } }) };
  };
  return { ...server, call, upload, ask };
}
const refused = (answer, field, reason) => assert.deepEqual([answer.status, answer.body.error?.fields?.[0]?.field, answer.body.error?.fields?.[0]?.reason], [422, field, reason], JSON.stringify(answer.body));

test("a file and a photo answer their questions: each is where the agent is told, tied to its own question", { timeout: 120_000 }, async t => {
  const { api, data, ask, upload } = await setup(t);
  assert.deepEqual((await api("GET", "/capabilities")).body.features.device_answers, ["file", "photo", "scan"]);
  const run = await ask(plan, { question: "Why?" }, photo);
  assert.deepEqual(run.pending.questions, [{ ...plan, multiSelect: false }, { question: "Why?", multiSelect: false }, { ...photo, multiSelect: false }]);
  const [beside, first, second] = [await upload("notes.txt"), await upload("same.jpg"), await upload("same.jpg", { body: "the other" })];
  // The places are the questions', whatever order the answers and the uploads came in.
  const answers = [{ question: 2, given: { file: second }, text: "Blue." }, { question: 0, given: { file: first } }];
  const sent = await run.post(answers, { body: { file_ids: [beside] } });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const { rows } = await follow(api, run.id, ["completed"]);
  const row = rows.findLast(one => one.kind === "user_message");
  assert.deepEqual(row.answers, answers);
  const dir = `inputs/${sent.body.message_id}`;
  const lines = row.text.split("\n");
  assert.equal(lines[lines.indexOf('Question 1: "Which plan?"') + 1], "Given: a file, number 2 in the list of files below");
  assert.equal(lines[lines.indexOf('Question 2: "Why?"') + 1], "not answered");
  assert.deepEqual(lines.slice(lines.indexOf('Question 3: "What does it look like?"') + 1).slice(0, 2), ["Given: a photo, number 3 in the list of files below", 'Text: "Blue."']);
  const at = [`${dir}/notes.txt`, `${dir}/same.jpg`, `${dir}/same-2.jpg`].map(path => lines.at(-1).indexOf(path));
  assert.ok(at[0] >= 0 && at[0] < at[1] && at[1] < at[2], lines.at(-1));
  const work = join(await runDir(data, run.id), "work", dir);
  assert.equal(await readFile(join(work, "same.jpg"), "utf8"), "bytes of same.jpg");
  assert.equal(await readFile(join(work, "same-2.jpg"), "utf8"), "the other");
  // A share says that something was given, and holds neither the file nor its place.
  const shared = (await api("GET", `/runs/${run.id}/export`)).body;
  const own = shared.rows.find(one => one.id === row.id);
  assert.ok(own.text.includes("Given: something from their device, not shared") && own.text.includes('Text: "Blue."'), JSON.stringify(own));
  assert.ok(!JSON.stringify([own, shared.files]).includes(dir) && !JSON.stringify(own).includes(first), JSON.stringify([own, shared.files]));
});

test("a file answers one question for good, and only for who sent it; a refused answer writes nothing", { timeout: 120_000 }, async t => {
  const { ask, upload, store } = await setup(t);
  const [run, other] = [await ask(photo), await ask(plan)];
  const field = "answers[0].given.file";
  const mine = await upload("a.jpg");
  refused(await run.post([{ question: 0, given: { file: await upload("b.jpg", { caller: "ben" }) } }]), field, "not_an_option");
  refused(await run.post([{ question: 0, given: { file: mine } }], { caller: "ben" }), field, "not_an_option");
  refused(await run.post([{ question: 0, given: { file: "01890000-0000-7000-8000-000000000000" } }]), field, "not_an_option");
  refused(await run.post([{ question: 0, given: { file: await upload("a.txt") } }]), field, "invalid");
  assert.equal((await store.commands(run.id, 0)).length, 0);
  const headers = { "idempotency-key": "one" };
  const answers = [{ question: 0, given: { file: mine } }];
  const [once, again] = [await run.post(answers, { headers }), await run.post(answers, { headers })];
  assert.equal(once.status, 202, JSON.stringify(once.body));
  assert.deepEqual(again.body, once.body);
  refused(await other.post(answers), field, "not_allowed");
  assert.deepEqual([(await store.commands(run.id, 0)).length, (await store.commands(other.id, 0)).length], [1, 0]);
});

test("given is refused where the question wants nothing, beside a pick, twice, and in another shape", { timeout: 120_000 }, async t => {
  const { ask, upload } = await setup(t);
  const run = await ask({ question: "Where?", options: [{ label: "Here" }, { label: "There" }], wants: "file" }, plan, plan);
  assert.ok(!("wants" in run.pending.questions[0]), "never beside options");
  const file = await upload("a.txt");
  refused(await run.post([{ question: 0, given: { file } }]), "answers[0].given", "not_allowed");
  refused(await run.post([{ question: 1, picked: [], given: { file } }]), "answers[0].given", "not_allowed");
  refused(await run.post([{ question: 1, given: { file } }, { question: 2, given: { file } }]), "answers[1].given.file", "not_allowed");
  refused(await run.post([{ question: 1, given: { file, latitude: 1 } }]), "answers[0].given", "not_allowed");
  refused(await run.post([{ question: 1, given: {} }]), "answers[0].given.file", "missing");
  // Words answer every question.
  assert.equal((await run.post([{ question: 1, text: "No" }])).status, 202);
});

test("off, the tool, the questions, an answer, the document and a start's record are as without it", { timeout: 120_000 }, async t => {
  const { api, ask, upload } = await setup(t, { faux, messageFiles: true });
  assert.ok(!("device_answers" in (await api("GET", "/capabilities")).body.features));
  const run = await ask(plan);
  assert.deepEqual(run.pending.questions, [{ question: plan.question, multiSelect: false }]);
  refused(await run.post([{ question: 0, given: { file: await upload("a.txt") } }]), "answers[0].given", "not_allowed");
  assert.equal(askPerson.parameters, askParameters);
  assert.ok(!JSON.stringify(askPerson.parameters).includes("wants"));
  assert.deepEqual(questionsOf({ questions: [plan] }), [{ question: plan.question, multiSelect: false }]);
  // A document served with it leaves the next one without it as it was.
  const before = JSON.stringify(openapiDocument(() => undefined));
  assert.ok(JSON.stringify(openapiDocument(() => undefined, undefined, ["file"])).includes("deviceanswers/1"));
  assert.equal(JSON.stringify(openapiDocument(() => undefined)), before);
  assert.ok(!before.includes("deviceanswers/1"));
});

test("where each message is checked, a given file is refused as file_ids are: taken from the server's own backend alone", { timeout: 120_000 }, async t => {
  const hook = await hookServer(t, (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ verdict: "allow" })));
  const { api, baseUrl, port, store, ask, upload } = await setup(t, { ...ON, accounts: true, openSetup: true, launchHook: { url: hook.url, secret: mintSecret() }, messageCheck: true });
  const origin = `http://127.0.0.1:${port}`;
  const cookie = cookieOf(await ring(port, { method: "POST", path: "/v2/setup", headers: { origin, "content-type": "application/json" }, body: { password: "not-a-secret" } }));
  const { api_key } = (await answered(client(baseUrl, null)("POST", "/settings/api-keys", { name: "member" }, { origin, cookie }), 201)).body;
  const run = await ask(plan);
  const answers = [{ question: 0, given: { file: await upload("plan.txt") } }];
  const before = await store.commands(run.id, 0);
  const asked = hook.got.length;
  const sent = await client(baseUrl, api_key)("POST", `/runs/${run.id}/messages`, { answers, question_asked_at: run.pending.asked_at });
  assert.deepEqual([sent.status, sent.body.error?.code, sent.body.error?.capability], [501, "unsupported_here", "messages.files"], JSON.stringify(sent.body));
  assert.deepEqual(await store.commands(run.id, 0), before, "nothing written");
  assert.equal(hook.got.length, asked, "the host is not asked");
  assert.equal((await run.post(answers)).status, 202);
  await follow(api, run.id, ["completed"]);
});

test("a repeat of an answer taken while it was on gets its first answer once it is off", { timeout: 120_000 }, async t => {
  const data = await mkdtemp(join(tmpdir(), "device-answers-"));
  const on = await setup(t, { ...ON, data });
  const run = await on.ask(plan);
  const [body, headers] = [[{ question: 0, given: { file: await on.upload("a.txt") } }], { "idempotency-key": "kept" }];
  const first = await run.post(body, { headers });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  await follow(on.api, run.id, ["completed"]);
  await on.close();
  const off = await serve(t, { faux, messageFiles: true, data });
  const answer = await fetch(`${off.baseUrl}/runs/${run.id}/messages`, { method: "POST", headers: { authorization: `Bearer ${off.token}`, "agentrun-caller": "ana", "content-type": "application/json", ...headers }, body: JSON.stringify({ answers: body, question_asked_at: run.pending.asked_at }) });
  assert.deepEqual([answer.status, await answer.json()], [202, first.body]);
});

test("the tool names the kinds that are on, and the setting only kinds there are", async () => {
  const { wants } = askPersonWith(["photo"]).parameters.properties.questions.items.properties;
  assert.deepEqual(wants.enum, ["photo"]);
  const { details } = await askPersonWith(["photo"]).execute({ questions: [photo, plan] });
  assert.deepEqual(details.questions, [{ ...photo, multiSelect: false }, { question: plan.question, multiSelect: false }]);
  assert.deepEqual(deviceAnswersFrom(undefined, false), []);
  assert.throws(() => deviceAnswersFrom("photo,mood", true), /AGENTRUN_DEVICE_ANSWERS names "mood"/);
  assert.throws(() => deviceAnswersFrom("photo", false), /AGENTRUN_MESSAGE_FILES=1/);
  const place = { mode: "runner" };
  const kept = body => readLaunchBody({ ...body, device_answers: ["photo", "mood"] })?.deviceAnswers;
  const launch = readLaunchBody(launchBody({ input: { content: "x" }, title: "x", place }));
  assert.ok(launch && !("deviceAnswers" in launch));
  assert.deepEqual(kept(launchBody(launch)), ["photo"]);
});

test("a file's record names its sender only when told, and no answer shows them", async () => {
  const root = await mkdtemp(join(tmpdir(), "device-answers-"));
  const uploads = new Uploads(root);
  const bytes = async function* () { yield Buffer.from("x"); };
  const { file } = await (await uploads.take(new URLSearchParams({ path: "a.txt" }), undefined, bytes(), "ana")).commit();
  const plainly = await (await uploads.take(new URLSearchParams({ path: "a.txt" }), undefined, bytes())).commit();
  assert.ok(!("by" in file) && !("by" in (await uploads.get(file.file_id))));
  assert.deepEqual([await uploads.sentBy(file.file_id), await uploads.sentBy(plainly.file.file_id)], ["ana", undefined]);
  assert.ok(!(await readFile(join(root, plainly.file.file_id, "file.json"), "utf8")).includes('"by"'));
  // Who sends the bytes of a reserved file is its sender.
  const { file: reserved } = await uploads.reserve({ path: "b.txt", size_bytes: 1, content_type: "text/plain" });
  await uploads.receive(reserved.file_id, bytes(), "ben");
  assert.equal(await uploads.sentBy(reserved.file_id), "ben");
});

test("a share leaves a given file, its folder and the line that names it out", () => {
  const text = ["The person answered the agent's questions:", 'Question 1: "Which?"', "Given: a file, number 1 in the list of files below", 'Text: "Files for this message"', "", 'Files for this message: "inputs/m1/a.txt" (1 B).'].join("\n");
  const files = ["inputs/m1/a.txt", "inputs/m10/b.txt", "out.md"].map(path => ({ path, size: 1 }));
  const plain = { kind: "user_message", text: 'Given: mine\nFiles for this message: "inputs/m10/b.txt" (1 B).' };
  const shared = withoutGiven([{ kind: "user_message", text, answers: [{ question: 0, given: { file: "f" }, text: "Files for this message" }] }, plain, null], files);
  assert.deepEqual(shared.files.map(one => one.path), ["inputs/m10/b.txt", "out.md"]);
  assert.deepEqual(shared.rows[0].answers, [{ question: 0, text: "Files for this message" }]);
  assert.equal(shared.rows[0].text, [...text.split("\n").slice(0, 2), "Given: something from their device, not shared", 'Text: "Files for this message"'].join("\n"));
  assert.deepEqual(shared.rows.slice(1), [plain, null]);
});
