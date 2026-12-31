// Where a person is while the agent works (livelocation/1): begun by their answer, the newest point alone kept, read by the
// run that asked, over when the agent is done or somebody else writes. Off, none of it is there. Every place here is the Brandenburg Gate's or beside it.
import assert from "node:assert/strict";
import { access, cp, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { servedApiOnly, servedScoped } from "../dist/api-only.js";
import { liveLocationFrom, offeredTo } from "../dist/device-answers.js";
import { ONE_PLACE, SHARED } from "../dist/device-kinds/location.js";
import { holdsPlace } from "../dist/given-place.js";
import { LIVE_ROUTES, ROUTES } from "../dist/http-routes.js";
import { liveByKey, liveFromKey, liveKey, liveOverKey, TERMINAL } from "../dist/store/live-place-keys.js";
import { liveRegistration } from "../dist/live-place-tool.js";
import { asOnePlace, endLive, liveRows, liveWords, putLive, sendLive, startLiveSweep, sweepLive, takesLive, waitLive } from "../dist/live-place.js";
import { openapiDocument } from "../dist/openapi.js";
import { answerText } from "../dist/question-answers.js";
import { callerProof } from "../dist/run-caller.js";
import { attachCheck, attachMessage, attachWrote } from "../dist/runner/codex-run-front.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { timelineOf } from "../dist/timeline/index.js";
import { withoutFaux } from "../dist/model.js";
import { runnerBeside } from "../dist/runner/beside.js";
import { setHeld } from "../dist/runner/held.js";
import { besideRunEnv, ofStore, runnerLoop, startRunnerProcess } from "../dist/runner/main.js";
import { fauxEnvOf } from "../dist/server.js";
import { askPersonWith } from "../dist/tools.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { momentOverStore } from "../dist/store-view.js";
import { CommandRaced, openStore } from "../dist/store/index.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { PROGRAMS } from "./message-programs.mjs";
import { agent, answered, asOwner, call, follow as followFor, serve, startInProcessRunner, withEnv } from "./support.mjs";
import { onFiles } from "./run-on-files.mjs";
import { queued } from "./store-helpers.mjs";
import { onPostgres, serverStoreOnTarget } from "./store-target.mjs";
import * as stored from "./timeline-lib-support.mjs";

const faux = new URL("./fixtures/faux-live-place.mjs", import.meta.url).pathname;
const ON = { faux, deviceAnswers: "location", liveLocation: "1" };
// The tool asks the runner, so its run is a process of its own, as a start's runs are.
const READS = { ...ON, childRuns: true };
const at = (ms = 0) => new Date(Date.now() - 60_000 + ms).toISOString();
const gate = (more = {}) => ({ latitude: 52.52, longitude: 13.38, accuracy_m: 1000, at: at(), ...more });
const live = { question: "Where are you?", wants: "location", live: true };
/** No number of a place stands in `text` (all of them begin so; `numbers`: which ones), the seconds of a time of day aside, as in 21:40:52.517Z. */
const noNumbers = (text, numbers = /(?<!\d)(?:52\.5|13\.3)/) => assert.doesNotMatch(text.replace(/(?:\d{4}-\d\d-\d\dT)?\d\d:\d\d:\d\d\.\d+Z?/g, ""), numbers);

/** The rows an answer begins it with, with no message. */
const begin = async (store, ...answer) => {
  for (const [key, value] of Object.entries(await liveRows(store, ...answer))) await (value === undefined ? store.settings.remove(key) : store.settings.put(key, value));
};

async function setup(t, options = ON) {
  await serverStoreOnTarget();
  const server = await serve(t, options);
  await answered(server.api("POST", "/agents", agent("guide", { tools: ["ask_person", "web_fetch"], tool_settings: { web_fetch: { permission: "ask" } } })), 201);
  const start = async (...questions) => {
    const steps = await mkdtemp(join(tmpdir(), "live-place-"));
    const id = (await answered(server.api("POST", "/agents/guide/runs", { input: { content: JSON.stringify({ steps, questions }) } }), 202)).body.run_id;
    let count = 1;
    const step = (what) => writeFile(`${steps}/${count++}`, what);
    const rows = async () => (await server.api("GET", `/runs/${id}/timeline`)).body;
    const post = async (answers, headers) => {
      await follow(server.api, id, ["input_required", "failed"]);
      const { pending } = (await server.api("GET", `/runs/${id}`)).body;
      return server.api("POST", `/runs/${id}/messages`, { answers, question_asked_at: pending.asked_at }, headers);
    };
    const share = async (more = {}, headers) => answered(post([{ question: 0, given: { ...gate(more), live: true } }], headers), 202);
    const put = (more, headers) => server.api("PUT", `/runs/${id}/location`, gate(more), headers);
    const stop = (headers) => server.api("DELETE", `/runs/${id}/location`, undefined, headers);
    const kept = () => server.store.settings.get(liveKey(id));
    /** As if `ms` had passed since every time the row holds. */
    const pass = async (ms) => {
      const was = await kept();
      const { since, heard, put: last, received } = was;
      await server.store.settings.put(liveKey(id), { ...was, since: since - ms, heard: heard - ms, received: received - ms, ...(last === undefined ? {} : { put: last - ms }) });
    };
    const works = () => until(async () => (await server.api("GET", `/runs/${id}`)).body.status === "working", LONG_MS);
    /** The model was called and waits for the test's first step: a message sent now comes to it only after that one. */
    const called = () => until(() => access(`${steps}/called-1`).then(() => true, () => false), LONG_MS);
    return { id, step, called, rows, post, share, put, stop, kept, pass, works, view: async () => (await server.api("GET", `/runs/${id}`)).body };
  };
  return { ...server, start };
}
// Many runs here are processes of their own, several at once: on a busy machine one can take half a minute to start. What a
// server does by itself each minute is waited for no longer than `until` waits, or that look would hide one that is missing.
const LONG_MS = 90_000;
const follow = (api, id, states, more) => followFor(api, id, states, { deadlineMs: LONG_MS, ...more });
async function until(done, ms = 30_000) {
  for (const end = Date.now() + ms; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const value = await done();
    if (value) return value;
    assert.ok(Date.now() < end, "in time");
  }
}
/** Beside the store no file under `data` has what the agent read once its run is over, nor has what the harness kept of the
 *  talk; the look finds one the agent wrote it to. */
async function keptNowhere(data) {
  const look = async () => {
    const files = (await readdir(data, { recursive: true, withFileTypes: true })).filter((one) => one.isFile() && !one.name.startsWith("store.sqlite")).map((one) => join(one.parentPath, one.name));
    const texts = await Promise.all(files.map((file) => readFile(file, "latin1")));
    return files.filter((_, index) => /52[.]5[12]/.test(texts[index]));
  };
  // What goes while it is looked through ends the look: it is begun anew, or what was not reached would count as empty.
  const left = () => until(() => look().catch((error) => { if (error.code !== "ENOENT") throw error; }));
  await until(async () => !(await left()).length);
  const wrote = join(data, "disk", "agents", "guide", "note.txt");
  await mkdir(dirname(wrote), { recursive: true });
  await writeFile(wrote, "At 52.51.");
  assert.deepEqual(await left(), [wrote]);
}
const over = async (answer, why) => assert.deepEqual([(await answer).status, (await answer).body], [200, { sharing: "over", ended_by: why }]);
/** What putLive or sendLive told, in one word or two. */
const said = async (telling) => Object.values(await telling).join(" ");
const on = async (answer) => assert.deepEqual([(await answer).status, (await answer).body], [200, { sharing: "on" }]);
const refused = (answer, field, reason) => assert.deepEqual([answer.status, answer.body.error?.fields?.[0]?.field, answer.body.error?.fields?.[0]?.reason], [422, field, reason], JSON.stringify(answer.body));

test("the looks for a number of a place find one after a colon, and not a time of day", () => {
  noNumbers('{"at":"2026-12-30T13:44:52.517Z","text":"at 21:40:13.314"}');
  for (const row of ['{"latitude":52.51}', '{"at":"2026-12-30T13:44:52.517Z","longitude":13.38}', "at 13.38"]) assert.throws(() => noNumbers(row), { code: "ERR_ASSERTION" }, row);
});

test("only the person's answer to a question that asked for it begins it", { timeout: 120_000 }, async (t) => {
  const { api, start } = await setup(t);
  assert.deepEqual((({ device_answers, live_location }) => [device_answers, live_location])((await api("GET", "/capabilities")).body.features), [["location"], true]);
  // The question alone shares nothing, and one that did not ask for it takes no yes to it.
  const once = await start({ question: "Where?", wants: "location" });
  refused(await once.post([{ question: 0, given: { ...gate(), live: true } }]), "answers[0].given", "not_allowed");
  assert.equal(await once.kept(), undefined);
  assert.equal((await once.put()).status, 404);
  const run = await start(live);
  await follow(api, run.id, ["input_required"]);
  assert.deepEqual((await run.view()).pending.questions, [{ question: live.question, multiSelect: false, wants: "location", live: true }]);
  assert.deepEqual([await run.kept(), (await run.put()).status], [undefined, 404]);
  refused(await run.post([{ question: 0, given: { ...gate(), live: "yes" } }]), "answers[0].given.live", "wrong_type");
  // One without `live` is one place.
  await answered(run.post([{ question: 0, given: gate() }]), 202);
  assert.deepEqual([await run.kept(), (await run.put()).status, (await run.stop()).status], [undefined, 404, 404]);
});

test("where files outlast the run the question says so, and only an answer that says it back begins it", { timeout: 300_000 }, async (t) => {
  const { api, data, start, store } = await setup(t, READS);
  const run = await start(live);
  await follow(api, run.id, ["input_required"]);
  await onFiles(data, run.id, { device_answers: [], device_answers_told: ["location", "live_location"] });
  const told = "workspace_files";
  assert.deepEqual((await run.view()).pending.questions, [{ question: live.question, multiSelect: false, wants_told: "location", stays: told, live: true }]);
  const answer = { question: 0, given: { ...gate(), live: true } };
  for (const [more, reason] of [[{}, "missing"], [{ told: "elsewhere" }, "not_an_option"]]) refused(await run.post([{ ...answer, ...more }]), "answers[0].told", reason);
  await nothing(store, run);
  assert.equal((await run.put()).status, 404);
  await answered(run.post([{ ...answer, told }]), 202);
  await run.works();
  await on(run.put({ latitude: 52.51, at: at(60_000) }));
  await run.step("look");
  await run.step("told");
  await follow(api, run.id, ["completed"]);
  assert.equal((await run.view()).result.final_answer, "Just now.");
  assert.equal(await run.kept(), undefined);
  await keptNowhere(data);
});

test("the newest point wins, and the agent reads it on its own call alone", { timeout: 300_000 }, async (t) => {
  const { api, start, port, token } = await setup(t, READS);
  const run = await start(live);
  await run.share();
  // The first point comes at once, whether or not a runner has taken the answer yet.
  await on(run.put({ latitude: 52.51, at: at(10) }));
  const early = await call(port, { method: "PUT", path: `/v2/runs/${run.id}/location`, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(gate({ latitude: 52.5, at: at(20) })) });
  assert.deepEqual([early.status, early.json.error?.code], [429, "rate_limited"]);
  assert.ok(Number(early.headers["retry-after"]) >= 1);
  await run.pass(5_000);
  const { heard } = await run.kept();
  await on(run.put({ latitude: 52.5, at: at(-60_000) }));
  assert.equal((await run.kept()).point.latitude, 52.51, "an older one changes nothing");
  assert.equal((await run.put({ latitude: 52.5, at: at(-60_000) })).status, 429, "nor do older ones come faster");
  assert.equal((await run.kept()).heard, heard, "nor do they keep it going");
  await run.works();
  await run.step("look");
  await until(async () => (await run.rows()).rows.some((row) => row.kind === "tool_result" && row.tool_name === "person_location"), LONG_MS);
  await run.step("script");
  await run.step("There.");
  const { rows } = await follow(api, run.id, ["completed"]);
  const results = rows.filter((row) => row.kind === "tool_result" && row.tool_name === "person_location");
  assert.deepEqual(results.map((row) => [row.tool_status, row.tool_result_preview]), [["success", "Shown to the agent alone."]]);
  // No row but the person's own answer has a number of a place, and no point is a row.
  const whole = (await api("GET", `/runs/${run.id}/timeline?calls=whole`)).body;
  for (const page of [rows, whole.rows]) {
    assert.equal(page.filter((row) => row.kind === "user_message").length, 2);
    noNumbers(JSON.stringify(page.filter((row) => row.kind !== "user_message")));
  }
  // The answer gave 52.52; the point that came after it is in no row at all.
  noNumbers(JSON.stringify(rows), /52\.51/);
});

test("the tool's words: fresh, old and over, by the place's own time", async (t) => {
  const { store } = await serve(t, { ...ON, runner: false });
  const now = Date.now();
  const iso = (ms) => new Date(now + ms).toISOString();
  const moment = { id: "run-words", terminal: false, paused: false, waitsOnPerson: false, awaitingAnswer: false };
  const words = (ms) => liveWords(store, moment.id, now + ms);
  const put = (point, ms) => said(putLive(store, moment, "token:a", gate(point), now + ms));
  assert.match(await words(0), /^The person does not share where they are/);
  await begin(store, moment.id, "token:a", { ...gate({ at: iso(0) }), live: true }, now);
  assert.match(await words(4_000), /^The newest, from 4 s ago: where they were at .*: latitude 52\.52, longitude 13\.38, within about 1000 m$/);
  assert.match(await words(120_000), /^The newest, from 2 min ago/);
  assert.match(await words(121_000), /^This is old: it is from 2 min ago and nothing newer has come, so they may be elsewhere now\. where they were/);
  // One that comes late is as old as it says, and one from a clock ahead is no younger than its arrival.
  assert.equal(await put({ latitude: 52.51, at: iso(60_000) }, 600_000), "on");
  assert.match(await words(604_000), /^This is old: it is from 9 min ago .*52\.51/);
  assert.equal(await put({ latitude: 52.51, at: new Date(Date.now() + 100_000).toISOString() }, 610_000), "on");
  assert.match(await words(614_000), /^This is old: it is from 8 min ago/);
  await begin(store, moment.id, "token:a", { ...gate({ at: iso(100_000) }), live: true }, now);
  assert.match(await words(4_000), /^The newest, from 4 s ago/);
  assert.match(await words(15 * 60_000), /^The person no longer shares where they are/);
  // The same place sent again keeps it going and makes it no younger, and after an hour it is over all the same.
  for (let ms = 600_000; ms < 3_600_000; ms += 600_000) assert.equal(await put({ latitude: 52.5, at: iso(100_000) }, ms), "on");
  assert.equal((await store.settings.get(liveKey(moment.id))).point.latitude, 52.52);
  assert.match(await words(3_599_000), /^This is old: it is from 59 min ago/);
  assert.match(await words(3_600_000), /^The person no longer shares/);
  assert.equal(await put({}, 3_600_000), "over hour");
  assert.equal(await store.settings.get(liveKey(moment.id)), undefined);
  assert.equal(await put({}, 3_600_001), "over hour");
  assert.equal(await store.settings.get(liveKey(moment.id)), undefined, "a point after the end is kept nowhere");
});

/** A run whose person shares, and an agent that waits there: one look every 20 ms, on the real clock but for `skew`. */
async function waiting(t, point = {}) {
  const { store } = await serve(t, { ...ON, runner: false });
  const id = `run-waits-${Math.random().toString(36).slice(2)}`;
  const moment = { id, terminal: false, paused: false, waitsOnPerson: false, awaitingAnswer: false };
  const rows = [];
  const state = { skew: 0, looks: 0, off: false };
  const now = () => Date.now() + state.skew;
  const last = {};
  const seen = { settings: store.settings, commands: async (_, after) => (state.looks++, rows.filter((row) => row.id > after)) };
  await begin(store, id, "token:a", { ...gate({ at: new Date().toISOString(), ...point }), live: true }, now());
  return {
    store, id, moment, rows, state, last, now,
    ask: (ask, more = {}) => waitLive(seen, id, ask, last, { now, lookMs: 20, off: () => state.off, ...more }),
    write: (more = {}) => void rows.push({ id: rows.length + 1, kind: "steer", takenAt: null, refused: null, ...more }),
    move: async (to, by = "token:a") => {
      state.skew += 6_000;
      assert.equal(await said(putLive(store, moment, by, gate({ ...point, at: new Date().toISOString(), ...to }), now())), "on");
    },
    /** That `call` still waits after a few more looks. */
    async stands(call) {
      const from = state.looks;
      assert.equal(await Promise.race([call, until(() => state.looks > from + 3).then(() => "waits")]), "waits");
    },
  };
}

test("a wait is over once they have moved that far from the starting place, or as its time is, and says which", { timeout: 60_000 }, async (t) => {
  // The exact spot, within 10 m; 0.001 degrees of latitude are about 111 m.
  const run = await waiting(t, { latitude: 52.51625, longitude: 13.37771, accuracy_m: 10 });
  assert.match(await run.ask({ moved_m: 100 }), /^The newest, from .*52\.51625/, "nothing was read before it: at once");
  const call = run.ask({ moved_m: 200 });
  await run.move({ latitude: 52.51725 });
  await run.stands(call);
  await run.move({ latitude: 52.51825 });
  assert.match(await call, /^They have moved: about 222 m from the starting place, and counting starts again from here\. The newest, from .*52\.51825/);
  // From where that move was told, not from the place before it.
  const next = run.ask({ moved_m: 100 });
  await run.stands(next);
  run.state.skew += 60_000;
  assert.match(await next, /^The time ran out: they are not that far from the starting place yet, as far as can be told\. The newest, from .*52\.51825/);
  // No more than a minute, whatever is asked for; and with no parameter, or none that is a number, at once.
  const long = run.ask({ wait_s: 3_600 });
  await run.stands(long);
  run.state.skew += 60_000;
  assert.match(await long, /^The time is over\. /);
  for (const ask of [{}, { moved_m: "far", wait_s: null }]) assert.match(await run.ask(ask), /^The newest|^This is old/);
  // Not told by less than either place is uncertain by.
  const blurred = run.ask({ moved_m: 100 });
  await run.move({ latitude: 52.52025, accuracy_m: 500 });
  await run.stands(blurred);
  await run.move({ latitude: 52.52025, accuracy_m: 20 });
  assert.match(await blurred, /^They have moved: about 222 m/);
});

test("standing still is no move, though none was asked for and the phone calls its place exact to the metre", { timeout: 60_000 }, async (t) => {
  const run = await waiting(t, { latitude: 52.51625, longitude: 13.37771, accuracy_m: 0 });
  await run.ask({ moved_m: 0 });
  const call = run.ask({ moved_m: 0 });
  await run.move({});
  await run.stands(call);
  run.state.skew += 60_000;
  assert.match(await call, /^The time ran out: /);
});

test("the small steps of somebody slow add up over waits that run out or a message ends, and a read that waits for no move starts anew", { timeout: 60_000 }, async (t) => {
  const run = await waiting(t, { latitude: 52.51625, longitude: 13.37771, accuracy_m: 10 });
  const step = 0.00036; // about 40 m
  let latitude = 52.51625;
  const walks = () => run.move({ latitude: (latitude += step) });
  const runsOut = async () => {
    const call = run.ask({ moved_m: 100 });
    await walks();
    await run.stands(call);
    run.state.skew += 60_000;
    assert.match(await call, /^The time ran out: /);
  };
  await run.ask({ moved_m: 100 });
  await runsOut();
  await runsOut();
  const call = run.ask({ moved_m: 100 });
  await walks();
  assert.match(await call, /^They have moved: about 120 m from the starting place, and counting starts again from here\. /);
  // Counted anew from there; a message in between changes nothing.
  await runsOut();
  run.write();
  assert.match(await run.ask({ moved_m: 100 }), /^A message has come/);
  await runsOut();
  const next = run.ask({ moved_m: 100 });
  await walks();
  assert.match(await next, /^They have moved: about 120 m /);
  for (const anew of [{}, { wait_s: 0 }]) {
    await runsOut();
    await runsOut();
    await run.ask(anew);
    await runsOut();
    await run.ask({});
  }
});

test("a sharing that ends and begins anew within one wait, the same person's or another's, is counted from its own first place", { timeout: 60_000 }, async (t) => {
  const exact = { latitude: 52.51625, longitude: 13.37771, accuracy_m: 10 };
  for (const by of ["token:a", "token:b"]) await t.test(by, async (t) => {
    const run = await waiting(t, exact);
    await run.ask({});
    const call = run.ask({ moved_m: 100 });
    await run.stands(call);
    // The end and the new answer both between two looks: the wait sees no end, only another sharing, 222 m from the old place.
    run.state.skew += 1_000;
    await begin(run.store, run.id, by, { ...gate({ ...exact, latitude: 52.51825, at: new Date().toISOString() }), live: true }, run.now());
    assert.match(await call, /^The newest, from .*52\.51825/, "its first place, and no move");
    const next = run.ask({ moved_m: 100 });
    await run.stands(next);
    await run.move({ latitude: 52.51925 }, by);
    assert.match(await next, /^They have moved: about 111 m /, "from the new sharing's place");
  });
});

test("two calls at once are both answered by the same move or message, and a later one is not told that move again", { timeout: 60_000 }, async (t) => {
  const run = await waiting(t, { latitude: 52.51625, longitude: 13.37771, accuracy_m: 10 });
  const both = (ask) => [run.ask(ask), run.ask(ask)];
  for (const words of await Promise.all(both({ moved_m: 100 }))) assert.match(words, /^The newest, /, "the first reads");
  const calls = both({ moved_m: 100 });
  for (const call of calls) await run.stands(call);
  await run.move({ latitude: 52.51825 });
  for (const words of await Promise.all(calls)) assert.match(words, /^They have moved: about 222 m /);
  const later = both({ moved_m: 100 });
  for (const call of later) await run.stands(call);
  run.write();
  for (const words of await Promise.all(later)) assert.match(words, /^A message has come for you/);
  // One that waits to be read as both begin.
  run.write();
  for (const words of await Promise.all(both({ moved_m: 100 }))) assert.match(words, /^A message has come for you/);
  const last = run.ask({ moved_m: 100 });
  await run.stands(last);
  await endLive(run.store, run.moment, "token:a");
  await last;
});

test("a rough place tells a move from about a kilometre on", { timeout: 60_000 }, async (t) => {
  const run = await waiting(t);
  await run.ask({});
  const call = run.ask({ moved_m: 50 });
  // One step of longitude there is about 680 m, less than the place itself is uncertain by.
  await run.move({ longitude: 13.39 });
  await run.stands(call);
  await run.move({ latitude: 52.51, longitude: 13.38 });
  assert.match(await call, /^They have moved: about 1112 m .*52\.51/);
});

test("a wait is over at once as the sharing ends, as a message comes and as its call is stopped, and gives no old place", { timeout: 60_000 }, async (t) => {
  const over = /^The person no longer shares where they are/;
  const ends = {
    "the person's own end": (run) => endLive(run.store, run.moment, "token:a"),
    "its hour": async (run) => void (run.state.skew += 3_600_000),
    "a server that has it off": async (run) => void (run.state.off = true),
  };
  for (const [what, end] of Object.entries(ends)) await t.test(what, async (t) => {
    const run = await waiting(t);
    await run.ask({});
    const call = run.ask({ moved_m: 100 });
    await run.stands(call);
    await end(run);
    for (const words of [await call, await run.ask({ moved_m: 100 })]) {
      assert.match(words, over, "nor does the next one wait");
      noNumbers(words);
    }
  });
  await t.test("a message", async (t) => {
    const run = await waiting(t);
    const wrote = /^A message has come for you: go by that before you wait again\. The newest, /;
    // Those the agent read long ago and those refused are no news.
    run.write({ takenAt: 1 });
    run.write({ refused: "no" });
    await run.ask({});
    const call = run.ask({ moved_m: 100 });
    await run.stands(call);
    run.write();
    assert.match(await call, wrote);
    const again = run.ask({ moved_m: 100 });
    await run.stands(again);
    // Taken before a look sees it, it is one all the same; and one with the sharing's end is told with that.
    run.write({ takenAt: 1 });
    assert.match(await again, wrote);
    run.write();
    assert.match(await run.ask({ moved_m: 100 }), wrote, "one that waits as the call begins");
    const last = run.ask({ moved_m: 100 });
    await run.stands(last);
    await endLive(run.store, run.moment, "token:a");
    run.write();
    assert.match(await last, /The person no longer shares where they are/);
  });
  await t.test("its call stopped", async (t) => {
    const run = await waiting(t);
    await run.ask({});
    const stop = new AbortController();
    const call = run.ask({ moved_m: 100 }, { signal: stop.signal });
    await run.stands(call);
    stop.abort();
    await assert.rejects(call, { name: "AbortError" });
    await assert.rejects(run.ask({}, { signal: stop.signal }), { name: "AbortError" });
  });
});

test("a call the agent's program stops is stopped at its runner too, which is given the call's own signal", async (t) => {
  const stop = new AbortController(), asked = [];
  setHeld({ personLocation: async (...given) => { asked.push(given); return "a place"; } });
  t.after(() => setHeld(undefined));
  await liveRegistration().execute({ moved_m: 100 }, undefined, { abortSignal: stop.signal });
  assert.deepEqual(asked.map(([ask, signal]) => [ask, signal === stop.signal]), [[{ moved_m: 100 }, true]]);
});

test("an agent that waits for a move is answered through its runner, no row or log line has a place or the metres, and a stop ends the wait", { timeout: 300_000 }, async (t) => {
  const lines = [];
  const log = (line) => void lines.push(String(line));
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    t.mock.method(stream, "write", (chunk, ...rest) => { log(chunk); return write(chunk, ...rest); });
  }
  const { api, start } = await setup(t, { ...ON, log, childRuns: { log } });
  const run = await start({ ...live, exact: true });
  await run.share({ latitude: 52.51673, longitude: 13.37791, accuracy_m: 37 });
  await run.works();
  await run.step("look");
  await run.step("wait");
  const reads = async (kind) => (await run.rows()).rows.filter((row) => row.kind === kind && row.tool_name === "person_location").length;
  await until(async () => (await reads("tool_use")) === 2, LONG_MS);
  assert.equal(await reads("tool_result"), 1, "it waits");
  // About 153 m on.
  await on(run.put({ latitude: 52.51811, longitude: 13.37791, accuracy_m: 37, at: at(10) }));
  await until(async () => (await reads("tool_result")) === 2, 30_000);
  await run.step("wait");
  await until(async () => (await reads("tool_use")) === 3, LONG_MS);
  assert.equal((await api("POST", `/runs/${run.id}/stop`)).status, 200);
  // Within seconds, though the wait has nearly its whole minute to go.
  await until(async () => (await run.view()).status !== "working", 10_000);
  await over(run.put({ at: at(50) }), "stop");
  const { rows } = await run.rows();
  const numbers = /52\.51|13\.37|153 m|have moved/;
  noNumbers(JSON.stringify(rows.filter((row) => row.kind !== "user_message")), numbers);
  assert.ok(lines.some((line) => line.includes(run.id)), "the log is heard");
  noNumbers(lines.join("\n"), numbers);
});

test("one begun from an older place is their last known place until a new one comes", async (t) => {
  const { store } = await serve(t, { ...ON, runner: false });
  const now = Date.now();
  const iso = (ms) => new Date(now + ms).toISOString();
  const moment = { id: "run-older", terminal: false, paused: false, waitsOnPerson: false, awaitingAnswer: false };
  const words = (ms) => liveWords(store, moment.id, now + ms);
  const older = { ...gate({ at: iso(-9 * 60_000) }), live: true };
  // What ask_person's answer tells the agent: its own time, and that it is the last known one. A fresh one says no such thing.
  const told = (given) => answerText([live], [{ question: 0, given }]);
  assert.match(told(older), /where they were at .*Z: latitude .*\. It is their last known place, from 9 min ago, so they may be elsewhere now\. They share it while you work/);
  assert.doesNotMatch(told({ ...older, at: iso(-60_000) }), /last known/);
  await begin(store, moment.id, "token:a", older, now);
  const last = /^Their last known place, from 9 min ago; no new one has come since they began to share, so they may be elsewhere now\. where they were at /;
  assert.match(await words(4_000), last);
  assert.equal(await said(putLive(store, moment, "token:a", gate({ at: older.at }), now + 10_000)), "on");
  assert.match(await words(11_000), last, "the same one again is no new one");
  assert.equal(await said(putLive(store, moment, "token:a", gate({ latitude: 52.51, at: iso(20_000) }), now + 20_000)), "on");
  assert.match(await words(24_000), /^The newest, from 4 s ago: .*52\.51/);
  assert.match(await words(20_000 + 180_000), /^This is old: it is from 3 min ago/);
});

test("a pause at the cap, a hold between turns and the run's end are ends too", async (t) => {
  const { store } = await serve(t, { ...ON, runner: false });
  const now = Date.now();
  for (const [state, why] of [[{ paused: true, waitsOnPerson: true }, "other"], [{ heldIdle: true }, "done"], [{ terminal: true }, "done"]]) {
    const moment = { id: "run-ends", terminal: false, paused: false, waitsOnPerson: false, awaitingAnswer: false };
    await begin(store, moment.id, "token:a", { ...gate(), live: true }, now);
    assert.equal(await said(putLive(store, { ...moment, ...state }, "token:a", gate(), now + 1_000)), `over ${why}`);
    assert.equal(await store.settings.get(liveKey(moment.id)), undefined);
    assert.equal(await said(putLive(store, moment, "token:a", gate(), now + 2_000)), `over ${why}`, "for good");
  }
});

/** Two servers on one store, by their stores: `asked` gives a run at its question with no runner on it, whose release moves
 *  the mark the answers are written against; `reads` does what a server does before the one write of an answer that shares. */
async function twoServers(t, body) {
  const server = await setup(t);
  const second = await openStore({ dataDir: server.data, role: "runner" });
  const { api, store } = server;
  const parked = async (run) => {
    await follow(api, run.id, ["input_required"]);
    await until(async () => (await store.runs.get(run.id)).runner === null, LONG_MS);
    return run;
  };
  const reads = async (on, run, by, latitude) => {
    const given = { ...gate({ latitude }), live: true };
    const questionMark = await on.runs.listMark(run.id);
    const settings = await liveRows(on, run.id, by, given, Date.now());
    const message = { kind: "steer", body: { text: "Here.", message_id: `m-${by}-${latitude}`, answers: [{ question: 0, given }] } };
    return (more = {}) => on.command(run.id, message, { questionMark, settings: { ...settings, ...more } });
  };
  const point = async (on, run, by, more) => said(putLive(on, await momentOverStore(on, run.id), by, gate(more), Date.now()));
  try {
    await body({ ...server, second, parked, reads, point, asked: async () => parked(await server.start(live)) });
  } finally {
    await second.close();
  }
}
const nothing = async (store, run) => {
  assert.deepEqual([await run.kept(), await store.settings.get(liveByKey(run.id))], [undefined, undefined]);
  assert.match(await liveWords(store, run.id, Date.now()), /^The person does not share/);
};

test("two servers, two answers at once: the one that is taken shares, and with neither taken nobody does", { timeout: 120_000 }, (t) => twoServers(t, async ({ store, second, asked, reads, point }) => {
  const people = [["ada", 52.51], ["bob", 52.53]];
  const both = (run) => Promise.all(people.map(([by, latitude], n) => reads([store, second][n], run, by, latitude)));
  for (let round = 0; round < 5; round += 1) {
    const run = await asked();
    const writes = await both(run);
    await nothing(second, run);
    const done = await Promise.allSettled(writes.map((write) => write()));
    assert.deepEqual(done.map((one) => one.status).sort(), ["fulfilled", "rejected"]);
    assert.ok(done.find((one) => one.status === "rejected").reason instanceof CommandRaced);
    const won = done.findIndex((one) => one.status === "fulfilled");
    const [[by, latitude], [other, not]] = [people[won], people[1 - won]];
    const row = await run.kept();
    assert.deepEqual([row.by, row.point.latitude, await second.settings.get(liveByKey(run.id))], [by, latitude, [by]]);
    const words = await liveWords([second, store][won], run.id, Date.now());
    assert.ok(words.includes(`latitude ${latitude}`) && !words.includes(`latitude ${not}`), words);
    await assert.rejects(point(second, run, other, { at: at(10) }), /no run/);
    assert.deepEqual(await run.kept(), row);
    await run.step("Bye.");
  }
  // Ada's begins, Bob's begins, Ada's is refused, Bob's is refused: the question was answered in words before both.
  const run = await asked();
  const [ada, bob] = await both(run);
  await store.command(run.id, { kind: "steer", body: { text: "In the park.", message_id: "m-words" } });
  await assert.rejects(ada(), CommandRaced);
  await nothing(second, run);
  await assert.rejects(bob(), CommandRaced);
  await nothing(store, run);
  await run.step("Bye.");
}));

test("two servers: a refused answer touches nothing, whatever the device or the person does meanwhile", { timeout: 120_000 }, (t) => twoServers(t, async ({ store, second, asked, parked, reads, point }) => {
  const words = (run) => store.command(run.id, { kind: "steer", body: { text: "In the park.", message_id: "m-words" } }, { by: "ada" });
  // The first answer, a point in between.
  const first = await asked();
  const refusedFirst = await reads(store, first, "ada", 52.51);
  await assert.rejects(point(second, first, "ada", { latitude: 52.53, at: at(10) }), /no run/);
  await words(first);
  await assert.rejects(refusedFirst(), CommandRaced);
  await nothing(second, first);
  await assert.rejects(point(second, first, "ada", { latitude: 52.53, at: at(10) }), /no run/);
  await nothing(second, first);
  await first.step("Bye.");
  // The second one while the first share runs: a point in between, and the person's end in between.
  for (const end of [false, true]) {
    const run = await asked();
    await (await reads(store, run, "ada", 52.52))();
    await run.pass(50 * 60_000);
    await store.settings.put(liveKey(run.id), { ...(await run.kept()), heard: Date.now() });
    assert.equal(await point(second, run, "ada", { latitude: 52.53, at: at(5) }), "on");
    await run.pass(5_000);
    const { since } = await run.kept();
    await run.step("ask");
    await until(async () => (await run.view()).pending?.question === "Which way?", LONG_MS);
    await parked(run);
    const refused = await reads(store, run, "ada", 52.51);
    if (end) await endLive(second, await momentOverStore(second, run.id), "ada");
    else assert.equal(await point(second, run, "ada", { latitude: 52.54, at: at(10) }), "held");
    const stands = await run.kept();
    await words(run);
    await assert.rejects(refused(), CommandRaced);
    assert.deepEqual(await run.kept(), stands);
    if (end) assert.equal(stands, undefined);
    else assert.deepEqual([stands.by, stands.since, stands.point.latitude], ["ada", since, 52.53], "the hour stays the taken answer's, and so does the place");
    assert.match(await liveWords(second, run.id, Date.now()), end ? /^The person no longer shares/ : /latitude 52\.53/);
    await run.step("Bye.");
  }
}));

test("the row and the message are one commit: a server that dies in it leaves neither", { timeout: 120_000 }, (t) => twoServers(t, async ({ store, second, asked, reads }) => {
  const run = await asked();
  const write = await reads(store, run, "ada", 52.51);
  const before = await second.commands(run.id, 0);
  // Its last row can't be written: by then the message and the place are, in the commit that now goes back.
  await assert.rejects(write({ later: { toJSON() { throw new Error("gone"); } } }), /gone/);
  assert.deepEqual(await second.commands(run.id, 0), before);
  await nothing(second, run);
  await write();
  assert.equal((await second.commands(run.id, 0)).length, before.length + 1);
  assert.equal((await run.kept()).point.latitude, 52.51);
  await run.step("Bye.");
}));

test("two servers: a turn that ends while a point is on its way ends that too", { timeout: 120_000 }, (t) => twoServers(t, async ({ api, start, second }) => {
  const run = await start(live);
  await run.share();
  await run.works();
  const { by } = await run.kept();
  const moment = await momentOverStore(second, run.id);
  assert.equal(moment.terminal, false);
  let ended = false;
  // The other server has read the run at work and the row, and the turn ends before it writes.
  const get = async (key) => {
    const value = await second.settings.get(key);
    if (key === liveKey(run.id) && !ended) {
      assert.ok(value);
      ended = true;
      await run.step("Done.");
      await follow(api, run.id, ["completed"]);
    }
    return value;
  };
  assert.equal(await said(putLive({ settings: { ...second.settings, get } }, moment, by, gate({ latitude: 52.51, at: at(10) }), Date.now())), "over done");
  assert.ok(ended);
  assert.equal(await run.kept(), undefined);
}));

test("a refused answer begins nothing", { timeout: 120_000 }, async (t) => {
  let door;
  const { api, start, store } = await setup(t, { ...ON, beforeSubmit: () => door?.() });
  const run = await start(live);
  await follow(api, run.id, ["input_required"]);
  // Once: a second try would be refused for the question that is gone, never for a race lost again.
  door = () => (door = undefined, store.command(run.id, { kind: "cancel" }));
  const answer = await run.post([{ question: 0, given: { ...gate(), live: true } }]);
  assert.deepEqual([answer.status, answer.body.error?.details?.reason], [412, "question_not_pending"], JSON.stringify(answer.body));
  assert.equal(door, undefined);
  assert.deepEqual([await run.kept(), await store.settings.get(liveByKey(run.id))], [undefined, undefined]);
});

test("an answer that shares names the question it answers, or it is refused; sent again by its key it begins nothing", { timeout: 120_000 }, async (t) => {
  const { api, start, store } = await setup(t);
  const run = await start(live);
  await follow(api, run.id, ["input_required"]);
  const { pending } = await run.view();
  const answers = [{ question: 0, given: { ...gate(), live: true } }];
  const send = (more, headers) => api("POST", `/runs/${run.id}/messages`, { answers, question_asked_at: pending.asked_at, ...more }, headers);
  for (const [more, reason = "not_allowed"] of [[{ question_asked_at: undefined }, "missing"], [{ expect_mode: "steer" }], [{ expect_mode: "follow_up" }], [{ max_cost_usd: 1 }], [{ follow_up_after: "1.1" }]]) {
    refused(await send(more), Object.keys(more)[0], reason);
  }
  await nothing(store, run);
  const key = { "idempotency-key": "where-i-am" };
  const { body } = await answered(send({}, key), 202);
  await run.works();
  assert.ok(await run.kept());
  assert.equal((await run.stop()).status, 204);
  assert.deepEqual((await answered(send({}, key), 202)).body, body);
  assert.equal(await run.kept(), undefined);
  await over(run.put({ at: at(10) }), "stop");
  await run.step("Bye.");
  await follow(api, run.id, ["completed"]);
  // Nor does it open the run again.
  const late = await send({});
  assert.deepEqual([late.status, late.body.error?.details?.reason], [412, "question_not_pending"], JSON.stringify(late.body));
  assert.equal(await run.kept(), undefined);
});

test("a device that has a new place only every 16 minutes and sends the last one again in between: it goes on, and the agent is told how old the place is", { timeout: 120_000 }, async (t) => {
  const { start, store } = await setup(t);
  const run = await start(live);
  const first = at();
  await run.share({ at: first });
  await run.works();
  let last = { at: first };
  const words = () => liveWords(store, run.id, Date.now());
  const later = async (minutes) => {
    await run.pass(minutes * 60_000);
    await sweepLive(store, Date.now());
    assert.ok(await run.kept(), "not swept");
  };
  // Three times within the hour that a sharing has.
  for (const latitude of [52.51, 52.5, 52.49]) {
    for (const minutes of [5, 5, 4]) {
      await later(minutes);
      if (minutes === 4) assert.match(await words(), /^This is old: it is from 14 min ago and nothing newer has come, so they may be elsewhere now\. /);
      await on(run.put(last));
    }
    assert.match(await words(), /^This is old: it is from 14 min ago/, "the same place again is no newer");
    await later(2);
    last = { latitude, at: new Date(Date.parse(last.at) + 1_000).toISOString() };
    await on(run.put(last));
    const now = await words();
    assert.match(now, /^The newest, from \d+ s ago: /);
    assert.ok(now.includes(`latitude ${latitude},`), now);
  }
});

test("each end is for good: the answer done, failed, stopped, cancelled, silence, the person's own, and the run deleted", { timeout: 240_000 }, async (t) => {
  const { api, start, store } = await setup(t);
  const begun = async () => {
    const run = await start(live);
    await run.share();
    await run.works();
    assert.ok(await run.kept());
    return run;
  };
  const ended = async (run, why) => {
    assert.equal(await run.kept(), undefined);
    await over(run.put({ at: at(50) }), why);
    assert.equal(await run.kept(), undefined);
    assert.equal((await run.stop()).status, 204);
    assert.match(await liveWords(store, run.id, Date.now()), /^The person no longer shares/);
    // Its end opens nothing: export, learning, a check and a comparison ask this of a run.
    assert.equal(await holdsPlace(store, run.id), "location");
  };
  const [done, failed, stopped, cancelled, silent, own, gone] = await Promise.all(Array.from({ length: 7 }, begun));
  await done.step("Done.");
  await follow(api, done.id, ["completed"]);
  await ended(done, "done");
  await failed.step("fail");
  await follow(api, failed.id, ["failed"]);
  await ended(failed, "done");
  // A turn opened after it has to ask again.
  await answered(api("POST", `/runs/${done.id}/messages`, { content: "And now?" }), 202);
  await done.works();
  await ended(done, "done");
  await done.step("Nothing.");
  assert.equal((await api("POST", `/runs/${stopped.id}/stop`)).status, 200);
  // At once, whatever its runner still does.
  await ended(stopped, "stop");
  assert.ok((await api("POST", `/runs/${cancelled.id}/cancel`)).status < 300);
  await ended(cancelled, "stop");
  // Swept by the server, no point and no tool asking.
  await silent.pass(14 * 60_000);
  await sweepLive(store, Date.now());
  assert.ok(await silent.kept());
  await silent.pass(60_000);
  await sweepLive(store, Date.now());
  await ended(silent, "other");
  assert.equal((await own.stop()).status, 204);
  await ended(own, "stop");
  await gone.stop();
  await gone.step("Bye.");
  await follow(api, gone.id, ["completed"]);
  assert.equal((await api("DELETE", `/runs/${gone.id}`)).status, 204);
  for (const key of [liveKey, liveByKey, liveOverKey]) assert.equal(await store.settings.get(key(gone.id)), undefined);
  assert.ok([404, 410].includes((await gone.put()).status));
  for (const run of [silent, own]) await run.step("Bye.");
});

test("two servers: once the run's work is done, the very next point hears that it is over, never that it came too soon, also where the end left the place's row", { timeout: 120_000 }, (t) => twoServers(t, async ({ api, start, store, second }) => {
  // The server's own look of each minute would end a row left here first, with a word of its own.
  const all = store.settings.all.bind(store.settings);
  t.mock.method(store.settings, "all", async (of) => (of?.prefix === liveKey("") ? [] : all(of)));
  const state = async (run) => (await store.runs.get(run.id)).state;
  for (const [end, final, why] of [
    [(run) => run.step("Done."), "ended", "done"],
    [(run) => run.step("fail"), "failed", "done"],
    [(run) => api("POST", `/runs/${run.id}/stop`), "stopped", "stop"],
    [(run) => api("POST", `/runs/${run.id}/cancel`), "stopped", "stop"],
  ]) {
    const run = await start(live);
    await run.share();
    await run.works();
    await on(run.put({ at: at(10) }));
    // Too soon while it works, however often it is asked.
    assert.equal((await run.put({ at: at(20) })).status, 429);
    const row = await run.kept();
    await end(run);
    await until(async () => (await state(run)) === final);
    const there = (now) => said(sendLive(second, run.id, { sees: async () => true, whole: () => assert.fail("read whole"), ended: true }, row.by, gate({ at: at(30) }), () => now));
    const here = async () => Object.values((await answered(run.put({ at: at(30) }), 200)).body).join(" ");
    const soon = row.put + 1_000;
    assert.deepEqual([await here(), await there(soon)], [`over ${why}`, `over ${why}`], final);
    // As an end that says nothing of the place leaves it, the last point just taken.
    for (const point of [here, () => there(soon)]) {
      await store.settings.put(liveKey(run.id), { ...row, put: Date.now() });
      await store.settings.remove(liveOverKey(run.id));
      assert.deepEqual([await point(), await run.kept(), await point()], ["over done", undefined, "over done"], final);
    }
  }
}));

test("a run's row read as done before it was opened and shared with again ends nothing: the place is on, and a point too soon is told so", async (t) => {
  const { store } = await serve(t, { ...ON, runner: false });
  const now = Date.now();
  await queued(store, "run-again");
  await begin(store, "run-again", "token:a", { ...gate(), live: true }, now);
  const send = (ms) => said(sendLive(store, "run-again", { sees: async () => true, whole: async () => ({ id: "run-again", ...WORKING }), ended: true }, "token:a", gate({ at: at(ms) }), () => now + ms)).catch((error) => error.code);
  assert.deepEqual([await send(10), await send(20)], ["on", "rate_limited"]);
  assert.ok(await store.settings.get(liveKey("run-again")));
});

const [ADA, BOB] = ["ada", "bob"].map((name) => ({ "agentrun-caller": name }));
/** A run at work with ada's place, sent anew: `says` writes to it, `reads` has the agent look once more and tells whether
 *  it read a place of just now, at the end of the turn it is in (`turns`) or in the middle of it. */
async function shared(server) {
  const run = await server.start(live);
  await run.share({}, ADA);
  await run.works();
  await on(run.put({ latitude: 52.51, at: at(60_000) }, ADA));
  const says = (content, headers) => answered(server.api("POST", `/runs/${run.id}/messages`, { content }, headers), 202);
  const reads = async (turns) => {
    // A message waiting in the turn is read once the first look is done, so the second is the answer to it.
    for (const what of [turns ? "First." : "look", "look", "told", "Bye.", "Bye."]) await run.step(what);
    const { rows } = await follow(server.api, run.id, ["completed"]);
    return /Just now\.|Not shared\.|Not known\./.exec(JSON.stringify(rows))?.[0];
  };
  return { ...run, says, reads };
}

for (const turns of [true, false]) {
  const when = turns ? "waiting as the turn ends" : "in the middle of the turn";
  test(`the person's own message, ${when}: the sharing goes on, and its hour is the same`, { timeout: 300_000 }, async (t) => {
    const run = await shared(await setup(t, READS));
    const { since } = await run.kept();
    await run.says("Go on.", ADA);
    assert.equal((await run.kept()).since, since);
    assert.equal(await run.reads(turns), "Just now.");
    await over(run.put({}, ADA), "done");
  });
  // One with the same key that names nobody is not known to be the person who shares.
  for (const [who, senders] of [["another person's", [BOB]], ["the person's own and another's", [ADA, BOB]], ["another's and then the person's own", [BOB, ADA]], ["one that names nobody", [undefined]]]) {
    test(`a message, ${when}, ${who}: the sharing is over before the agent reads it`, { timeout: 300_000 }, async (t) => {
      const server = await setup(t, READS);
      const run = await shared(server);
      for (const sender of senders) await run.says("Where are they?", sender);
      assert.equal(await run.kept(), undefined);
      assert.match(await liveWords(server.store, run.id, Date.now()), /^The person no longer shares where they are.* Don't tell anybody else a place you read before\.$/);
      await over(run.put({ latitude: 52.53, at: at(90_000) }, ADA), "message");
      assert.equal(await run.kept(), undefined);
      assert.equal(await run.reads(turns), "Not shared.");
      await over(run.put({}, ADA), "message");
      assert.equal((await run.put({}, BOB)).status, 404);
    });
  }
}

test("an answer to another question goes on with it; ended by somebody else's message, only a new answer begins one, with a new hour", { timeout: 120_000 }, async (t) => {
  const server = await setup(t);
  const run = await shared(server);
  const { since } = await run.kept();
  await run.step("ask");
  await answered(run.post([{ question: 0, text: "Left." }], ADA), 202);
  assert.equal((await run.kept()).since, since);
  await run.works();
  await run.says("Where are they?", BOB);
  await over(run.put({ at: at(70_000) }, ADA), "message");
  await run.step("First.");
  await run.step("ask live");
  await run.share({}, ADA);
  assert.ok((await run.kept()).since > since);
  assert.equal(await server.store.settings.get(liveOverKey(run.id)), undefined);
  await on(run.put({ latitude: 52.51, at: at(80_000) }, ADA));
  await run.works();
  // Another person's own answer to a question that asks for a place is theirs alone.
  await run.step("ask live");
  await run.share({}, BOB);
  assert.ok((await run.kept()).by.endsWith("/bob"));
  await over(run.put({ at: at(90_000) }, ADA), "message");
  await on(run.put({ at: at(90_000) }, BOB));
  await run.step("Bye.");
  await follow(server.api, run.id, ["completed"]);
});

test("words sent after the run's end open it with no place shared, whoever sent them and by whichever road, and those refused there open nothing", { timeout: 300_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: Buffer.alloc(32, 7).toString("base64") });
  const server = await setup(t, READS);
  const { api, store, data } = server;
  const typed = (run, ownKey) => (text, { "agentrun-caller": name }) => attachMessage(store, Buffer.alloc(32, 7), run.id, text, "tui-1", async () => {}, { caller: `token:t/${name}`, proof: callerProof(Buffer.alloc(32, 7), run.id, `token:t/${name}`) }, data, undefined, false, ownKey);
  await Promise.all([ADA, BOB].flatMap((who) => ["message", "terminal"].map(async (road) => {
    const run = await shared(server);
    await run.step("Here.");
    await follow(api, run.id, ["completed"]);
    assert.deepEqual([await run.kept(), await store.settings.get(liveOverKey(run.id))], [undefined, "done"]);
    // On a run whose caller hands its model key the terminal's words are refused, and nothing of them is written.
    await assert.rejects(typed(run, true)("Where are they?", who), /the run ended before it took this message/);
    assert.equal((await run.view()).status, "completed");
    const before = (await store.commands(run.id, 0)).length;
    await (road === "message" ? run.says : typed(run))("Where are they?", who);
    assert.equal((await store.commands(run.id, 0)).length, before + 1);
    await run.works();
    await over(run.put({ at: at(70_000) }, ADA), "done");
    for (const what of ["look", "told"]) await run.step(what);
    const { rows } = await follow(api, run.id, ["completed"]);
    assert.match(JSON.stringify(rows), /Not shared\./);
    assert.equal(await run.kept(), undefined);
  })));
});

test("a stop while messages wait ends it, and of two ends the first is told", { timeout: 120_000 }, async (t) => {
  const server = await setup(t);
  for (const [senders, why] of [[[ADA], "stop"], [[ADA, BOB], "message"]]) {
    const run = await shared(server);
    for (const sender of senders) await run.says("Go on.", sender);
    assert.equal((await server.api("POST", `/runs/${run.id}/stop`, undefined, ADA)).status, 200);
    assert.equal(await run.kept(), undefined);
    await over(run.put({}, ADA), why);
  }
});

test("a call declined with words is over with it unless they are the person's own; one declined without is no message", { timeout: 120_000 }, async (t) => {
  const { store } = await serve(t, { ...ON, runner: false });
  await store.agents.create({ id: "one", name: "One" }, { id: "rev-one", kind: "agentic", body: {} });
  for (const [n, [body, by, why]] of [[{}, "bob"], [{ note: "No." }, "ada"], [{ note: "No." }, "bob", "message"], [{ note: "No." }, undefined, "other"]].entries()) {
    const id = `run-declined-${n}`;
    await store.runs.create({ id, agentId: "one", revisionId: "rev-one" });
    await begin(store, id, "ada", { ...gate(), live: true }, Date.now());
    await store.command(id, { kind: "deny", body: { approval: "a-1", ...body } }, { by });
    assert.deepEqual([(await store.settings.get(liveKey(id))) === undefined, await store.settings.get(liveOverKey(id))], [why !== undefined, why]);
  }
});

test("two servers: another person's message in the moment a point comes in, and no point is on or kept after it", { timeout: 120_000 }, (t) => twoServers(t, async ({ start, second, api }) => {
  const run = await shared({ start, api });
  const { by } = await run.kept();
  let wrote = false;
  const get = async (key) => {
    const value = await second.settings.get(key);
    if (key === liveKey(run.id) && !wrote) {
      wrote = true;
      await run.says("Where are they?", BOB);
    }
    return value;
  };
  await run.pass(5_000);
  assert.equal(await said(putLive({ settings: { ...second.settings, get } }, await momentOverStore(second, run.id), by, gate({ latitude: 52.53, at: at(90_000) }), Date.now())), "over message");
  assert.ok(wrote);
  assert.equal(await run.kept(), undefined);
  await run.step("Bye.");
}));

test("a terminal's turn and its command end it too, unless the server names the one who shares", { timeout: 120_000 }, async (t) => {
  const { store, data } = await serve(t, { ...ON, runner: false });
  const key = Buffer.alloc(32, 7);
  await store.agents.create({ id: "one", name: "One" }, { id: "rev-one", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  const roads = {
    turn: (id, caller) => attachMessage(store, key, id, "Go on.", "tui-1", async () => {}, caller, data),
    command: (id, caller) => attachCheck(store, key, id, "ls", async () => {}, caller, data),
  };
  for (const [road, go] of Object.entries(roads)) for (const [name, why] of [["token:t/ada"], ["token:t/bob", "message"], [undefined, "other"]]) {
    const id = `run-${road}-${why}`;
    await store.runs.create({ id, agentId: "one", revisionId: "rev-one" }, { body: { input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "codex", device_answers: ["location", "live_location"] } });
    await begin(store, id, "token:t/ada", { ...gate(), live: true }, Date.now());
    await go(id, name && { caller: name, proof: callerProof(key, id, name) });
    assert.deepEqual([(await store.settings.get(liveKey(id))) === undefined, await store.settings.get(liveOverKey(id))], [why !== undefined, why], id);
  }
});

/** Whom the store names for words the agent has not read yet. */
const senders = async (store, id) => (await store.settings.all({ prefix: liveFromKey(id, "") })).map((row) => row.value);
test("a terminal's command that began before the sharing ends it as it ends, unless it is the sharer's own; one begins again once the agent has read its next message", { timeout: 120_000 }, async (t) => {
  const { store, data } = await serve(t, { ...ON, runner: false });
  const key = Buffer.alloc(32, 7);
  await store.agents.create({ id: "one", name: "One" }, { id: "rev-one", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  const ada = "token:t/ada";
  for (const [name, why] of [[ada], ["token:t/bob", "message"], [undefined, "other"]]) {
    const id = `run-long-${why}`;
    const launch = { input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "codex", device_answers: ["location", "live_location"] };
    await store.runs.create({ id, agentId: "one", revisionId: "rev-one" }, { body: launch });
    assert.equal(await takesLive(store, id), true);
    const moment = { id, terminal: false, paused: false, waitsOnPerson: false, awaitingAnswer: false };
    const sender = name && { caller: name, proof: callerProof(key, id, name) };
    await attachCheck(store, key, id, "sleep 60", async () => {}, sender, data);
    await begin(store, id, ada, { ...gate(), live: true }, Date.now());
    await attachWrote(store, key, id, sender);
    assert.equal(await said(putLive(store, moment, ada, gate({ at: at(10) }), Date.now())), why ? `over ${why}` : "on");
    assert.match(await liveWords(store, id, Date.now()), why ? /^The person no longer shares/ : /latitude 52\.52/);
    // Nor does one begin while the record is still to be read.
    await store.command(id, { kind: "steer", body: { text: "Here." } }, { by: ada, settings: await liveRows(store, id, ada, { ...gate(), live: true }, Date.now()), unshared: { text: "Here, once." } });
    assert.equal(await said(putLive(store, moment, ada, gate({ at: at(20) }), Date.now())), why ? `over ${why}` : "on");
    assert.deepEqual((await store.commands(id, 0)).map((one) => one.body.text), [why ? "Here, once." : "Here."]);
    // Once the model has read its next message one can, and not for a command that brings it none.
    const claim = await store.claim(id, "runner-a", { leaseMs: 30_000 });
    const other = await store.command(id, { kind: "allow", body: {} });
    await store.take(claim, other.id);
    assert.deepEqual(await senders(store, id), [name ?? null]);
    await store.take(claim, (await store.commands(id, 0))[0].id);
    assert.deepEqual(await senders(store, id), []);
    await store.command(id, { kind: "steer", body: { text: "Again." } }, { by: ada, settings: await liveRows(store, id, ada, { ...gate(), live: true }, Date.now()), unshared: { text: "Again, once." } });
    assert.equal((await store.commands(id, 0)).at(-1).body.text, "Again.");
    assert.ok(await store.settings.get(liveKey(id)));
  }
});

test("whose terminal command the agent has still to read about is in no read, list, share or log line, and is gone once it is read, with the run's end and with the run", { timeout: 120_000 }, async (t) => {
  const lines = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    t.mock.method(stream, "write", (chunk, ...rest) => { lines.push(String(chunk)); return write(chunk, ...rest); });
  }
  const { api, start, store } = await setup(t);
  const run = await start();
  await run.called();
  const write = (content) => answered(api("POST", `/runs/${run.id}/messages`, { content }, ADA), 202);
  const reads = async () => [await run.view(), (await api("GET", "/runs")).body, await run.rows(), (await api("GET", `/runs/${run.id}/timeline?calls=whole`)).body];
  await store.wroteBeside(run.id, "token:t/bob", true);
  await write("Come to me.");
  assert.deepEqual(await senders(store, run.id), ["token:t/bob"]);
  const seen = await reads();
  await run.step("First.");
  await until(async () => (await senders(store, run.id)).length === 0);
  await run.step("Second.");
  await follow(api, run.id, ["completed"]);
  seen.push(...await reads(), (await answered(api("GET", `/runs/${run.id}/export`), 200)).body);
  for (const body of seen) assert.doesNotMatch(JSON.stringify(body), /t\/bob|run_live/);
  assert.doesNotMatch(lines.join(""), /t\/bob|run_live/);
  // One that nothing took goes with the run's end, and any left with the run.
  const stopped = await start();
  await stopped.called();
  await store.wroteBeside(stopped.id, "token:t/bob", true);
  assert.equal((await senders(store, stopped.id)).length, 1);
  assert.equal((await api("POST", `/runs/${stopped.id}/stop`)).status, 200);
  await until(async () => (await senders(store, stopped.id)).length === 0);
  await store.settings.put(liveFromKey(run.id, TERMINAL), "token:t/bob");
  assert.equal((await api("DELETE", `/runs/${run.id}`)).status, 204);
  assert.deepEqual(await senders(store, run.id), []);
});

test("a person's message closes the question, their own too: an answer that shares comes too late then, and shares nothing", { timeout: 120_000 }, async (t) => {
  const server = await setup(t);
  const { api, start } = server;
  for (const sender of [ADA, BOB]) {
    const run = await start(live);
    await follow(api, run.id, ["input_required"]);
    const { pending } = await run.view();
    await answered(api("POST", `/runs/${run.id}/messages`, { content: "Come to me." }, sender), 202);
    const late = await api("POST", `/runs/${run.id}/messages`, { answers: [{ question: 0, given: { ...gate(), live: true } }], question_asked_at: pending.asked_at }, ADA);
    assert.deepEqual([late.status, late.body.error?.details?.reason], [412, "question_not_pending"], JSON.stringify(late.body));
    assert.equal(await run.kept(), undefined);
    assert.equal((await run.put({ at: at(10) }, ADA)).status, 404);
  }
});

test("a message that answers no question (a trigger's) waits as the person shares: nothing is shared, both sides are told, and the same answer sent again is the same", { timeout: 120_000 }, async (t) => {
  const server = await setup(t);
  const { api, store, start } = server;
  const run = await start(live);
  await follow(api, run.id, ["input_required"]);
  const { pending } = await run.view();
  await server.closeRunner();
  await store.command(run.id, { kind: "steer", body: { text: "The hour is over.", message_id: "m-none", answers: false } });
  const given = { ...gate(), live: true };
  const send = (key) => api("POST", `/runs/${run.id}/messages`, { answers: [{ question: 0, given }], question_asked_at: pending.asked_at }, { ...ADA, "idempotency-key": key });
  const first = await answered(send("here"), 202);
  const [again, anew] = [await send("here"), await send("here-anew")];
  assert.deepEqual([again.status, again.body], [202, first.body]);
  assert.deepEqual([anew.status, anew.body.error?.details?.reason], [412, "question_not_pending"], JSON.stringify(anew.body));
  const kept = (await store.commands(run.id, 0)).filter((one) => one.body.answers?.length);
  assert.equal(kept.length, 1);
  assert.match(kept[0].body.text, /It is this one place: they do not share where they go from there$/);
  assert.equal(kept[0].body.answers[0].given.live, undefined);
  await over(run.put({ at: at(10) }, ADA), "other");
  assert.match(await liveWords(store, run.id, Date.now()), /^The person no longer shares/);
});

test("a stored result with no name shows no text until its call comes, to who follows the stream and to a GET in between; then a place's says so, and any other's shows its own", { timeout: 60_000 }, async (t) => {
  const { store, api, baseUrl, token } = await serve(t, { ...ON, runner: false });
  await store.agents.create({ id: "one", name: "One" }, { id: "rev-one", kind: "agentic", body: { instructions: "Answer." } });
  const read = "The newest, from 12 seconds ago: where they were at 2026-12-30T12:00:00.000Z: latitude 52.52, longitude 13.38, within about 39 m";
  for (const [tool, text, shows] of [["person_location", read, "Shown to the agent alone."], ["read_notes", "Three notes.", "Three notes."]]) {
    const id = `run-nameless-${tool}`;
    await store.runs.create({ id, agentId: "one", revisionId: "rev-one" }, { body: { input: { content: "Where am I?" }, title: "t", place: { mode: "runner" }, device_answers: ["location", "live_location"] } });
    const journal = store.journal(await store.claim(id, "runner-a", { leaseMs: 30_000 }));
    const write = async (...entries) => commitWrites(journal, await Promise.all(entries.map(async ({ kind, model }) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model } }))), BACKGROUND_CONTEXT);
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
    await write(stored.user("Where am I?", 0));
    const ended = new AbortController();
    t.after(() => ended.abort());
    const stream = await fetch(`${baseUrl}/runs/${id}/timeline`, { headers: { accept: "text/event-stream", authorization: `Bearer ${token}` }, signal: ended.signal });
    assert.match(stream.headers.get("content-type"), /event-stream/);
    let followed = "";
    void (async () => { for await (const chunk of stream.body) followed += Buffer.from(chunk).toString("utf8"); })().catch(() => {});
    const result = async () => (await api("GET", `/runs/${id}/timeline?calls=whole`)).body.rows.find((row) => row.kind === "tool_result");
    await write(stored.result("p1", undefined, text, 1));
    await until(() => followed.includes("tool_result"));
    const [between, sent] = [await result(), followed];
    assert.deepEqual([between.tool_result_preview, between.tool_result_text ?? null], [null, null]);
    noNumbers(JSON.stringify(between) + sent);
    assert.doesNotMatch(JSON.stringify(between) + sent, /Three notes/);
    await write(stored.assistant([stored.call("p1", tool)], 2));
    await until(() => followed.slice(sent.length).includes(shows));
    assert.deepEqual([(await result()).tool_name, (await result()).tool_result_preview], [tool, shows]);
    noNumbers(followed);
    ended.abort();
  }
});

test("no row of person_location's result has a number of a place in its preview or its text: after its call, before it, and before it with no name", () => {
  const read = "The newest, from 12 seconds ago: where they were at 2026-12-30T12:00:00.000Z: latitude 52.52, longitude 13.38, within about 39 m";
  const [result, call] = [(name) => stored.result("p1", name, read, 1), () => stored.assistant([stored.call("p1", "person_location")], 2)];
  for (const [entries, options] of [
    [[call(), result("person_location")]],
    [[result("person_location"), call()]],
    [[result(undefined), call()]],
    [[result(undefined), call()], { calls: { result: 1_000 } }],
  ]) {
    const rows = timelineOf([stored.user("Where am I?", 0), ...entries], options);
    const [row, ...more] = rows.filter((one) => one.kind === "tool_result");
    assert.deepEqual([more.length, row.tool_name, row.tool_status, row.tool_result_preview], [0, "person_location", "success", "Shown to the agent alone."]);
    noNumbers(JSON.stringify(rows));
  }
});

test("while the run waits for an answer a point is thrown away, and it goes on after", { timeout: 120_000 }, async (t) => {
  const { api, start } = await setup(t);
  const run = await start(live);
  await run.share();
  await run.works();
  await run.step("ask");
  await follow(api, run.id, ["input_required"]);
  const held = await run.put({ latitude: 52.51, at: at(10) });
  assert.deepEqual([held.status, held.body], [200, { sharing: "held" }]);
  assert.equal((await run.kept()).point.latitude, 52.52);
  await answered(run.post([{ question: 0, text: "Left." }]), 202);
  await run.pass(5_000);
  await on(run.put({ latitude: 52.51, at: at(20) }));
  assert.equal((await run.kept()).point.latitude, 52.51);
  await run.step("Bye.");
  await follow(api, run.id, ["completed"]);
});

test("nor does an approval end it, and a run ended at its open question keeps none", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: Buffer.alloc(32, 7).toString("base64") });
  const { start, ...server } = await setup(t, { ...ON, accounts: true, openSetup: true });
  const { api } = server;
  const [asked, stopped, cancelled] = await Promise.all(Array.from({ length: 3 }, async () => {
    const run = await start(live);
    await run.share();
    await run.works();
    return run;
  }));
  await asked.step("fetch");
  await follow(api, asked.id, ["input_required"]);
  const { pending } = await asked.view();
  assert.equal(pending.kind, "approval");
  assert.deepEqual((await asked.put({ at: at(10) })).body, { sharing: "held" });
  assert.equal((await asOwner(server)("POST", `/runs/${asked.id}/approvals/${encodeURIComponent(pending.id)}`, { decision: "deny" })).status, 204);
  // Held until its runner has taken the decision, never over.
  await until(async () => {
    await asked.pass(5_000);
    const { sharing } = (await asked.put({ latitude: 52.51, at: at(20) })).body;
    assert.ok(["held", "on"].includes(sharing), sharing);
    return sharing === "on";
  });
  await asked.step("Bye.");
  await follow(api, asked.id, ["completed"]);
  await over(asked.put(), "done");
  for (const [run, how] of [[stopped, "stop"], [cancelled, "cancel"]]) {
    await run.step("ask");
    await follow(api, run.id, ["input_required"]);
    assert.ok(await run.kept());
    assert.ok((await api("POST", `/runs/${run.id}/${how}`)).status < 300);
    assert.equal(await run.kept(), undefined);
    await over(run.put(), "stop");
  }
});

// A question ends the program's turn, not the agent's: shared, asked, held, answered, on, read, over.
for (const harness of Object.keys(PROGRAMS)) test(`${harness}: a question in between ends nothing, and the agent reads the place that came after it`, { timeout: 300_000 }, async (t) => {
  const steps = [["ask_person", { questions: [live] }], ["person_location", {}], ["ask_person", { questions: [{ question: "Which way?" }] }], ["person_location", {}]];
  const seen = [];
  let letGo;
  const wentOn = new Promise((resolve) => (letGo = resolve));
  const toolOf = (body, name) => (body?.tools ?? []).flatMap((tool) => [tool, ...(tool.tools ?? [])]).map((tool) => tool.name).find((one) => one?.endsWith(name));
  const gateway = await startFauxGateway({
    text: "Done.",
    wait: (request) => {
      if (!toolOf(request.body, "ask_person")) return;
      request.step = seen.push(JSON.stringify(request.body));
      if (request.step === 4) return wentOn;
    },
    call: ({ body, step }) => {
      const [name, input] = steps[step - 1] ?? [];
      return name && { name: toolOf(body, name), input, id: `call_${step}` };
    },
  });
  t.after(() => (letGo(), gateway.close()));
  withEnv(t, {
    AGENTRUN_SERVE_HARNESSES: Object.keys(PROGRAMS).join(), AGENT_MODEL_BASE_URL: gateway.url,
    AGENT_MODEL: harness === "claude-agent" ? "claude-sonnet-5-5" : "gpt-5.4-mini", AGENT_MODEL_PRICE: "1,2", AGENT_MODEL_API_KEY: "fake-test-key",
    ...(harness === "opencode" ? PROGRAMS.opencode.env(gateway.url) : {}),
  }, ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "AGENT_MODEL_STRONG", "AGENT_MODEL_FAST"]);
  const { api, store, data } = await serve(t, { ...READS, faux: undefined });
  await answered(api("POST", "/agents", agent("guide", { harness, tools: ["ask_person"] })), 201);
  const { run_id: id } = (await answered(api("POST", "/agents/guide/runs", { input: { content: "Guide me." } }), 202)).body;
  const kept = () => store.settings.get(liveKey(id));
  const put = (more) => api("PUT", `/runs/${id}/location`, gate(more));
  const answer = async (more) => {
    const { pending } = (await api("GET", `/runs/${id}`)).body;
    return answered(api("POST", `/runs/${id}/messages`, { answers: [{ question: 0, ...more }], question_asked_at: pending.asked_at }), 202);
  };
  await follow(api, id, ["input_required", "completed", "failed"]);
  await answer({ given: { ...gate(), live: true } });
  await until(async () => (await api("GET", `/runs/${id}`)).body.pending?.question === "Which way?", LONG_MS);
  assert.match(seen[2], /The newest, from \d+ s ago: [^"]*52\.52/);
  assert.deepEqual((await put({ at: at(10) })).body, { sharing: "held" });
  assert.equal((await kept()).point.latitude, 52.52);
  await answer({ text: "Left." });
  // From the answer until the agent is at work again, at every look.
  for (let more = 0; more < 20 || seen.length < 4; more += 1) {
    const { put: _, ...was } = await kept();
    await store.settings.put(liveKey(id), was);
    await on(put({ latitude: 52.51, at: at(20 + more) }));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  letGo();
  await follow(api, id, ["completed", "failed"]);
  assert.equal(seen.length, 5);
  assert.match(seen[4], /The newest, from \d+ s ago: [^"]*52\.51/);
  assert.equal(await kept(), undefined);
  await over(put({ at: at(5_000) }), "done");
  assert.equal(await kept(), undefined);
  await keptNowhere(data);
});

/** A runner started apart, each of its runs a process of its own, as runner/main.ts makes one: all it is told of its server
 *  is `told`, in its own environment. `watch`: its store, before it takes a run. */
async function apart(t, { data, store }, told, watch = () => {}) {
  const { AGENTRUN_DEVICE_ANSWERS: _kinds, AGENTRUN_LIVE_LOCATION: _live, ...given } = withoutFaux(process.env);
  const env = { ...given, ...fauxEnvOf({ faux }), ...told };
  const runner = await startRunnerProcess({ dataDir: data, name: "runner-apart", env, createLoop: ofStore((store, sealKey) => (watch(store), runnerLoop(store, data, env, sealKey, { kind: "process", why: "a test's runner" }))), warn: () => {} });
  t.after(() => runner.close());
  // A checkout's own version may be older than what a server asks of a runner apart before it takes an answer.
  // Its row is written as it starts, and nobody waits for that.
  const { seenAt: _, ...row } = await until(async () => (await store.runners.list()).find((one) => one.runner === "runner-apart"));
  await store.runners.put({ ...row, version: "1.0.0" });
}
/** A runner's store that fails at the first `times` ends of a sharing. */
const failing = (times) => ({ settings }) => {
  const removeIf = settings.removeIf.bind(settings);
  settings.removeIf = async (key, ...rest) => {
    if (key.startsWith(liveKey("")) && times-- > 0) throw new Error("the store is not there");
    return removeIf(key, ...rest);
  };
};
const TOLD = { AGENTRUN_DEVICE_ANSWERS: "location", AGENTRUN_LIVE_LOCATION: "1" };

test("a runner started apart asks for a place as it changes, and reads one, only where its own environment says that its server offers it", { timeout: 300_000 }, async (t) => {
  await t.test("told", async (t) => {
    const { api, data, start, store } = await setup(t, { ...ON, runner: false });
    await apart(t, { data, store }, TOLD);
    const run = await start(live);
    await run.share();
    await run.works();
    await on(run.put({ latitude: 52.51, at: at(60_000) }));
    await run.step("look");
    await run.step("told");
    await follow(api, run.id, ["completed"]);
    assert.equal((await run.view()).result.final_answer, "Just now.");
  });
  await t.test("not told", async (t) => {
    const { api, data, start, store } = await setup(t, { ...ON, runner: false });
    await apart(t, { data, store }, {});
    const run = await start(live);
    await run.step("look");
    await run.step("Bye.");
    await follow(api, run.id, ["completed", "input_required", "failed"]);
    assert.equal((await run.view()).status, "completed");
    const { rows } = (await api("GET", `/runs/${run.id}/timeline?calls=whole`)).body;
    assert.ok(!rows.some((row) => row.kind === "waiting"));
    const results = rows.filter((row) => row.kind === "tool_result");
    assert.deepEqual(results.map((row) => [row.tool_name, row.tool_status]), [["ask_person", "failed"], ["person_location", "failed"]]);
    assert.match(JSON.stringify(results[0]), /Nobody was asked: .* Ask again without live, for one place\./);
    await nothing(store, run);
  });
  assert.throws(() => runnerLoop({}, "/nowhere", { AGENTRUN_LIVE_LOCATION: "1" }, Buffer.alloc(32)), /AGENTRUN_LIVE_LOCATION=1 needs location in AGENTRUN_DEVICE_ANSWERS/);
});

for (const times of [0, 4]) test(`an answer that shares, taken by a runner not told that its server offers that, gives its one place and ends the sharing${times ? ", a store that fails meanwhile too" : ""}`, { timeout: 120_000 }, async (t) => {
  const { api, data, start, store, closeRunner } = await setup(t);
  const run = await start(live);
  await follow(api, run.id, ["input_required"]);
  await closeRunner();
  await run.share();
  assert.ok(await run.kept());
  await apart(t, { data, store }, {}, failing(times));
  await until(async () => (await store.runs.get(run.id)).runner === "runner-apart", LONG_MS);
  await until(async () => !(await run.kept()));
  await over(run.put({ latitude: 52.51, at: at(10) }), "other");
  await run.step("heard");
  await follow(api, run.id, ["completed"]);
  assert.equal((await run.view()).result.final_answer, "One place.");
});

test("an answer that shares has its words changed for a runner not told so, and none put in where it has none", async (t) => {
  const { store } = await serve(t, { ...ON, runner: false });
  const answers = [{ question: 0, given: { ...gate(), live: true } }];
  assert.deepEqual((await asOnePlace(store, "run-words", { kind: "steer", body: { answers } })).body, { answers });
  const { text } = (await asOnePlace(store, "run-words", { kind: "steer", body: { answers, text: `Here${SHARED}` } })).body;
  assert.equal(text, `Here${ONE_PLACE}`);
});

test("a read of the place that a runner's end cut off is no read at the next one, which is not told that its server offers it", { timeout: 300_000 }, async (t) => {
  const { api, beside, data, own, serverFacts, start, store } = await setup(t, { ...ON, runner: false });
  let reading;
  const cut = new Promise((resolve) => (reading = resolve));
  // The place's read never comes back, and the runner dies in it.
  const watchRunnerStore = ({ settings }) => {
    const get = settings.get.bind(settings);
    settings.get = (key) => (key.startsWith(liveKey("")) ? new Promise(() => reading()) : get(key));
  };
  const first = await startInProcessRunner(data, { faux, mcpOwn: own, serverFacts, childRuns: {}, watchRunnerStore, runnerTiming: { name: beside.runner, incarnation: beside.incarnation, leaseMs: 1_500, renewEveryMs: 300, stopMarginMs: 300, pollMs: 20, commandPollMs: 30 } });
  t.after(() => first());
  const run = await start(live);
  await run.share();
  await run.step("look");
  await cut;
  first.kill();
  await apart(t, { data, store }, {});
  await run.step("Bye.");
  await follow(api, run.id, ["completed", "failed"]);
  assert.equal((await run.view()).result?.final_answer, "Bye.");
  const { rows } = (await api("GET", `/runs/${run.id}/timeline?calls=whole`)).body;
  noNumbers(JSON.stringify(rows.filter((row) => row.kind === "tool_result")));
  assert.equal(await run.kept(), undefined);
});

test("a sharing begun under a runner told that its server offers it ends as one that is not told claims the run", { timeout: 300_000 }, async (t) => {
  const { api, data, start, store, closeRunner } = await setup(t, READS);
  const run = await start(live);
  await run.share();
  await on(run.put({ latitude: 52.51, at: at(10) }));
  // Once the agent has looked, the answer is taken: no message comes with the next claim.
  await run.step("look");
  await until(async () => (await run.rows()).rows.some((row) => row.kind === "tool_result" && row.tool_name === "person_location"), LONG_MS);
  await closeRunner();
  assert.ok(await run.kept());
  // Its store fails as it claims the run, and it tries again.
  await apart(t, { data, store }, {}, failing(2));
  await until(async () => (await store.runs.get(run.id)).runner === "runner-apart", LONG_MS);
  await until(async () => !(await run.kept()));
  await over(run.put({ latitude: 52.5, at: at(60_000) }), "other");
  await run.step("Bye.");
  await follow(api, run.id, ["completed"]);
});

test("a runner beside its server that can't read that server's facts as it claims the run ends the sharing, and the person's client is told", { timeout: 300_000 }, async (t) => {
  const { api, beside, data, serverFacts, start } = await setup(t, { ...ON, runner: false });
  let gone = false;
  const facts = () => {
    if (gone) throw new Error("the facts are not there");
    return serverFacts();
  };
  const runner = await runnerBeside(data, { env: besideRunEnv(withoutFaux(process.env), fauxEnvOf({ faux })), ownProcesses: true, beside, serverFacts: facts });
  t.after(() => runner.close());
  const run = await start(live);
  await run.share();
  await run.works();
  await run.step("ask");
  await follow(api, run.id, ["input_required"]);
  assert.ok(await run.kept(), "a claim with facts, and the question after it, end nothing");
  gone = true;
  await answered(run.post([{ question: 0, text: "Left." }]), 202);
  // Its loop reads the facts too, so no claim gets further till they are there again.
  await until(async () => !(await run.kept()));
  await over(run.put({ latitude: 52.51, at: at(60_000) }), "other");
  gone = false;
  await run.step("look");
  await run.step("told");
  await follow(api, run.id, ["completed", "failed"]);
  assert.equal((await run.view()).result?.final_answer, "Not shared.");
});

test("a runner still told so, beside a server that has it off: the question reaches the person as one for a single place, and nothing begins", { timeout: 120_000 }, async (t) => {
  // Started while the server had it on, and taken by no runner until it is off.
  const { data, start, stop } = await setup(t, { ...ON, runner: false });
  const run = await start(live);
  await stop();
  const { api, store } = await serve(t, { ...ON, liveLocation: undefined, data, runner: false });
  await apart(t, { data, store }, TOLD);
  await follow(api, run.id, ["input_required", "failed"]);
  const { pending } = (await api("GET", `/runs/${run.id}`)).body;
  assert.deepEqual(pending.questions, [{ question: live.question, multiSelect: false, wants: "location" }]);
  const send = (given) => api("POST", `/runs/${run.id}/messages`, { answers: [{ question: 0, given }], question_asked_at: pending.asked_at });
  refused(await send({ ...gate(), live: true }), "answers[0].given", "not_allowed");
  await answered(send(gate()), 202);
  await run.step("look");
  await run.step("told");
  await follow(api, run.id, ["completed"]);
  assert.equal((await api("GET", `/runs/${run.id}`)).body.result.final_answer, "Not known.");
  for (const name of [liveKey, liveByKey, liveOverKey]) assert.equal(await store.settings.get(name(run.id)), undefined);
});

test("a server that does not offer it looks each minute for good: a place shared through another one after a look that found none goes too", async (t) => {
  const { store } = await serve(t, { ...ON, runner: false });
  let foundNone = 0;
  const all = async (of) => {
    const rows = await store.settings.all(of);
    if (rows.length === 0) foundNone += 1;
    return rows;
  };
  const settings = { all, get: (key) => store.settings.get(key), removeIf: (...args) => store.settings.removeIf(...args) };
  t.mock.timers.enable({ apis: ["setInterval"] });
  const stop = startLiveSweep({ settings, runs: store.runs }, false);
  for (const [n, run] of ["run-beside", "run-later"].entries()) {
    await until(() => foundNone === n + 1);
    await begin(store, run, "token:a", { ...gate(), live: true }, Date.now());
    t.mock.timers.tick(60_000);
    await until(async () => !(await store.settings.get(liveKey(run))));
    t.mock.timers.tick(60_000);
  }
  await stop();
});

/** Server A, which offers it, and B beside it on the same store, which does not, both up at once: on Postgres as servers that
 *  share a store open it, on SQLite, where one server has the file, B by another process's way in. `look`: B's look of each
 *  minute, now. */
async function besideOff(t) {
  const beside = (options, b) => openStore({ ...options, ...(onPostgres ? { shared: true } : b ? { role: "runner" } : {}) });
  const a = await setup(t, { ...READS, openStore: (options) => beside(options) });
  // A server holds its data folder alone: B has one of its own, with A's keys, and on SQLite A's store by a link.
  const data = await mkdtemp(join(tmpdir(), "live-place-b-"));
  await cp(a.data, data, { recursive: true, filter: (from) => !/(store\.sqlite|server\.lock)[^/]*$/.test(from) });
  if (!onPostgres) await symlink(join(a.data, "store.sqlite"), join(data, "store.sqlite"));
  const looks = [];
  const { setInterval } = globalThis;
  globalThis.setInterval = (run, ms, ...rest) => {
    if (ms === 60_000 && /sweep/.test(run.name)) looks.push(run);
    return setInterval(run, ms, ...rest);
  };
  const b = await serve(t, { ...ON, liveLocation: undefined, data, runner: false, openStore: (options) => beside(options, true) }).finally(() => (globalThis.setInterval = setInterval));
  assert.equal(looks.length, 1);
  // A checkout's own version may be older than what a server asks of a runner apart, as A's is to B.
  for (const { seenAt: _, ...row } of await until(async () => { const all = await a.store.runners.list(); return all.length > 0 && all; })) await a.store.runners.put({ ...row, version: "1.0.0" });
  const at = (server) => (run) => {
    const path = `/runs/${run.id}`;
    return { view: async () => (await server.api("GET", path)).body, put: (more) => server.api("PUT", `${path}/location`, gate(more)), send: (body) => server.api("POST", `${path}/messages`, body) };
  };
  return { ...a, b, atB: at(b), look: () => looks[0]() };
}

test("two servers at once, one with it off: that one's look ends what the other began, and the agent reads none", { timeout: 300_000 }, async (t) => {
  const { start, look, store, api } = await besideOff(t);
  const run = await start(live);
  await run.share();
  await on(run.put({ latitude: 52.51, at: at(10) }));
  await run.works();
  look();
  await until(async () => !(await run.kept()));
  await over(run.put({ latitude: 52.5, at: at(60_000) }), "other");
  await run.step("look");
  await run.step("told");
  await follow(api, run.id, ["completed"]);
  assert.equal((await run.view()).result.final_answer, "Not shared.");
  assert.deepEqual([await run.kept(), await store.settings.get(liveOverKey(run.id))], [undefined, "other"]);
});

test("two servers at once, one with it off: an answer there that shares is refused and the question stands, and its one place shares nothing at the other", { timeout: 300_000 }, async (t) => {
  const { start, atB, store, api } = await besideOff(t);
  const run = await start(live);
  await follow(api, run.id, ["input_required"]);
  const { pending } = await run.view();
  assert.equal(pending.questions[0].live, true);
  assert.deepEqual((await atB(run).view()).pending.questions, [{ question: live.question, multiSelect: false, wants: "location" }]);
  const send = (given) => atB(run).send({ answers: [{ question: 0, given }], question_asked_at: pending.asked_at });
  refused(await send({ ...gate(), live: true }), "answers[0].given", "not_allowed");
  assert.deepEqual((await run.view()).pending, pending);
  await nothing(store, run);
  await answered(send(gate()), 202);
  await run.works();
  assert.equal((await run.put({ at: at(10) })).status, 404);
  await nothing(store, run);
  await run.step("Bye.");
  await follow(api, run.id, ["completed"]);
});

test("two servers at once, one with it off: a point in the moment of that one's look is not kept once it has looked again", { timeout: 300_000 }, async (t) => {
  const { start, look, store, api } = await besideOff(t);
  const run = await start(live);
  await run.share();
  await run.works();
  const { by } = await run.kept();
  const said = { on: 0, over: 0 };
  for (let round = 0; round < 30; round += 1) {
    await begin(store, run.id, by, { ...gate({ at: at(round * 10) }), live: true }, Date.now());
    const point = () => run.put({ latitude: 52.51, at: at(round * 10 + 5) });
    const gone = () => until(async () => !(await run.kept()), 20_000);
    // The first five come after the look's end, the last five are answered before it; between them the two meet, the look a
    // little later each time.
    let answer;
    if (round < 5) answer = await (look(), gone().then(point));
    else if (round >= 25) answer = await point();
    else [answer] = await Promise.all([point(), new Promise((resolve) => setTimeout(resolve, 3 * round)).then(look)]);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    said[answer.body.sharing] += 1;
    look();
    // Asked for well within the minute after which it looks by itself.
    await gone();
    assert.equal(await store.settings.get(liveOverKey(run.id)), "other");
  }
  assert.ok(said.on >= 5 && said.over >= 5, JSON.stringify(said));
  t.diagnostic(`of ${said.on + said.over} points in the moment of a look ${said.on} were on and ${said.over} over`);
  await run.step("Bye.");
  await follow(api, run.id, ["completed"]);
});

test("two servers at once, one with it off: once that one is gone a new question begins it anew, and it is kept", { timeout: 300_000 }, async (t) => {
  const { start, look, b, api } = await besideOff(t);
  const run = await start(live);
  await run.share();
  look();
  await until(async () => !(await run.kept()));
  await b.stop();
  await run.works();
  await run.step("ask live");
  await run.share();
  await on(run.put({ latitude: 52.51, at: at(60_000) }));
  // Its look would still run here if its stop had left it.
  look();
  await run.works();
  await run.step("look");
  await run.step("told");
  await follow(api, run.id, ["completed"]);
  assert.equal((await run.view()).result.final_answer, "Just now.");
});

test("a question asked while it was on, answered at a server on the same store that has it off, is one for a single place", { timeout: 120_000 }, async (t) => {
  const { data, api, start, stop } = await setup(t);
  const [run, sharing] = [await start(live), await start(live)];
  for (const { id } of [run, sharing]) await follow(api, id, ["input_required"]);
  const key = { "idempotency-key": "where-i-am" };
  const share = { answers: [{ question: 0, given: { ...gate(), live: true } }], question_asked_at: (await sharing.view()).pending.asked_at };
  const { body: taken } = await answered(api("POST", `/runs/${sharing.id}/messages`, share, key), 202);
  await sharing.works();
  assert.ok(await sharing.kept());
  // On SQLite one server at a time holds the store.
  await stop();
  const off = await serve(t, { ...ON, liveLocation: undefined, data, runner: false });
  const rows = async (id) => Promise.all([liveKey, liveByKey, liveOverKey].map((name) => off.store.settings.get(name(id))));
  // A repeat of the answer the other one took is answered as before and begins nothing.
  await until(async () => !(await rows(sharing.id))[0]);
  const before = await rows(sharing.id);
  assert.deepEqual((await answered(off.api("POST", `/runs/${sharing.id}/messages`, share, key), 202)).body, taken);
  assert.deepEqual(await rows(sharing.id), before);
  const { pending } = (await off.api("GET", `/runs/${run.id}`)).body;
  assert.deepEqual(pending.questions, [{ question: live.question, multiSelect: false, wants: "location" }]);
  const page = (await off.api("GET", `/runs/${run.id}/timeline`)).body.rows;
  assert.deepEqual([page.some((row) => row.questions), page.some((row) => row.questions?.[0].live)], [true, false]);
  const send = (given) => off.api("POST", `/runs/${run.id}/messages`, { answers: [{ question: 0, given }], question_asked_at: pending.asked_at });
  const place = gate();
  refused(await send({ ...place, live: true }), "answers[0].given", "not_allowed");
  assert.deepEqual(await rows(run.id), [undefined, undefined, undefined]);
  assert.equal((await off.api("GET", `/runs/${run.id}`)).body.pending.asked_at, pending.asked_at);
  await answered(send(place), 202);
  assert.deepEqual(await rows(run.id), [undefined, undefined, undefined]);
});

test("a server that does not offer it removes what is left: after a store that failed, and a point that came meanwhile", async (t) => {
  const { store } = await serve(t, { ...ON, runner: false });
  await begin(store, "run-left", "token:a", { ...gate(), live: true }, Date.now());
  let looks = 0;
  const all = async (of) => {
    if ((looks += 1) === 1) throw new Error("the store is not there");
    const rows = await store.settings.all(of);
    // Beside the first pass that reads, a point changes the row it is about to remove.
    if (looks === 2) await store.settings.put(liveKey("run-left"), { ...rows[0].value, put: 1 });
    return rows;
  };
  const settings = { all, get: (key) => store.settings.get(key), removeIf: (...args) => store.settings.removeIf(...args) };
  t.mock.timers.enable({ apis: ["setInterval"] });
  const stop = startLiveSweep({ settings, runs: store.runs }, false);
  const passed = (n) => until(() => looks >= n);
  await passed(1);
  assert.ok(await store.settings.get(liveKey("run-left")), "the first pass failed");
  t.mock.timers.tick(60_000);
  await passed(2);
  assert.ok(await store.settings.get(liveKey("run-left")), "the second one met a new point");
  t.mock.timers.tick(60_000);
  await until(async () => !(await store.settings.get(liveKey("run-left"))));
  await stop();
});

test("a server that closes waits out a look for shared places that is under way, and looks no more", { timeout: 60_000 }, async (t) => {
  const said = [];
  let looking, letGo, closed;
  const [looked, held, over] = [new Promise((resolve) => (looking = resolve)), new Promise((resolve) => (letGo = resolve)), new Promise((resolve) => (closed = resolve))];
  const opened = async (options) => {
    const store = await openStore(options);
    const [all, close] = [store.settings.all.bind(store.settings), store.close.bind(store)];
    store.settings.all = async (of) => {
      if (of?.prefix !== liveKey("")) return all(of);
      said.push("look");
      const rows = await all(of);
      looking();
      await held;
      said.push("looked");
      return rows;
    };
    store.close = async () => {
      said.push("closed");
      closed();
      return close();
    };
    return store;
  };
  t.mock.timers.enable({ apis: ["setInterval"] });
  const server = await serve(t, { ...ON, runner: false, openStore: opened });
  await looked;
  const stopped = server.stop();
  // A close that does not wait is there well before this.
  await Promise.race([over, new Promise((resolve) => setTimeout(resolve, 2_000))]);
  letGo();
  await stopped;
  t.mock.timers.tick(180_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(said, ["look", "looked", "closed"]);
});

test("another caller is told what one is told of a run there is none of", { timeout: 120_000 }, async (t) => {
  const { start, api } = await setup(t);
  const run = await start(live);
  const [mine, theirs] = [{ "agentrun-caller": "ada" }, { "agentrun-caller": "bob" }];
  await run.share({}, mine);
  const none = await api("PUT", "/runs/no-such-run/location", gate(), theirs);
  const words = (answer, id) => [answer.status, answer.body.error.code, answer.body.error.message.replace(id, "ID")];
  for (const answer of [await run.put({ at: at(10) }, theirs), await run.stop(theirs), await run.put({ latitude: "x" }, theirs)]) assert.deepEqual(words(answer, run.id), words(none, "no-such-run"));
  assert.equal((await run.kept()).by.endsWith("/ada"), true);
  await on(run.put({ at: at(10) }, mine));
  // Nor by how often they ask, or how soon after the one who shares.
  for (const answer of await Promise.all(Array.from({ length: 12 }, () => run.put({ at: at(20) }, theirs)))) assert.deepEqual(words(answer, run.id), words(none, "no-such-run"));
  assert.equal((await run.put({ at: at(20) }, mine)).status, 429);
  await run.step("Bye.");
  await follow(api, run.id, ["completed"]);
  assert.deepEqual(words(await run.put({}, theirs), run.id), words(none, "no-such-run"));
  await over(run.put({}, mine), "done");
});

const WORKING = { terminal: false, paused: false, waitsOnPerson: false, awaitingAnswer: false };
/** One server's way to the shared place of run `id` in `store`, as its routes take it: `send` a point, and what that cost,
 *  the run read whole (`wholes`) and the place's row written (`writes`). `whole`: what such a read waits for. */
function counted(store, id, whole = async () => {}) {
  const cost = { wholes: 0, writes: 0 };
  const settings = { ...store.settings, replaceIf: (...args) => (cost.writes++, store.settings.replaceIf(...args)) };
  const one = { settings, runs: store.runs };
  const run = { sees: async () => true, whole: async () => (cost.wholes++, await whole(), { id, ...WORKING }) };
  const send = (by, point, now, seen = true) => said(sendLive(one, id, { ...run, sees: async () => seen }, by, point, () => now)).catch((error) => error.code ?? error.message);
  return { cost, send, one };
}
const tally = (words) => words.reduce((sum, word) => ({ ...sum, [word]: (sum[word] ?? 0) + 1 }), {});
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the run is read whole only for a point that may be taken: not for one refused, one of no sharer's, or one after the end", async (t) => {
  const { store } = await serve(t, { ...ON, runner: false });
  const now = Date.now();
  await begin(store, "run-reads", "token:a", { ...gate(), live: true }, now);
  const { cost, send } = counted(store, "run-reads");
  const costs = async (...asked) => {
    const before = cost.wholes;
    return [await send(...asked), cost.wholes - before];
  };
  assert.deepEqual(await costs("token:a", gate({ at: at(10) }), now + 1_000), ["on", 1]);
  for (let n = 0; n < 5; n += 1) assert.deepEqual(await costs("token:a", gate({ at: at(20) }), now + 1_500 + n), ["rate_limited", 0]);
  assert.deepEqual(await costs("token:a", gate({ latitude: 52.516272 }), now + 9_000), ["input_invalid", 0]);
  // The last: whose credential no longer reaches the run, whatever they shared.
  for (const [by, seen] of [["token:b", true], [undefined, true], ["token:b", false], ["token:a", false]]) assert.deepEqual(await costs(by, gate(), now + 1_500, seen), ["not_found", 0]);
  assert.deepEqual(await costs("token:a", gate({ at: at(30) }), now + 7_000), ["on", 1]);
  // Its hour over, the row still there; then gone.
  assert.deepEqual([await costs("token:a", gate(), now + 60 * 60_000), await costs("token:a", gate(), now + 60 * 60_000)], [["over hour", 0], ["over hour", 0]]);
  assert.deepEqual(await costs("token:b", gate(), now), ["not_found", 0]);
});

for (const [when, last, answers, wholes] of [
  ["before the first is taken", undefined, { on: 1, rate_limited: 99 }, 1],
  ["a second after the last", 1_000, { rate_limited: 100 }, 0],
  ["six seconds after the last", 6_000, { on: 1, rate_limited: 99 }, 1],
  ["after the end", null, { "over stop": 100 }, 0],
]) {
  test(`a hundred points at once, ${when}: the run is read whole ${wholes ? "once" : "never"}`, { timeout: 60_000 }, async (t) => {
    const { store } = await serve(t, { ...ON, runner: false });
    const now = Date.now();
    await begin(store, "run-flood", "token:a", { ...gate(), live: true }, now - 20_000);
    if (last) await store.settings.put(liveKey("run-flood"), { ...(await store.settings.get(liveKey("run-flood"))), put: now - last });
    if (last === null) await endLive(store, { id: "run-flood" }, "token:a");
    const { cost, send } = counted(store, "run-flood", () => pause(200));
    const told = await Promise.all(Array.from({ length: 100 }, (_, n) => send("token:a", gate({ at: at(n) }), now)));
    assert.deepEqual([tally(told), cost], [answers, { wholes, writes: wholes }]);
  });
}

test("two servers, points at both at once: the store takes one, and each server reads the run whole once at most", { timeout: 60_000 }, async (t) => {
  await serverStoreOnTarget();
  const server = await serve(t, { ...ON, runner: false });
  const second = await openStore({ dataDir: server.data, role: "runner" });
  t.after(() => second.close());
  const now = Date.now();
  await begin(server.store, "run-two", "token:a", { ...gate(), live: true }, now);
  const sides = [server.store, second].map((store) => counted(store, "run-two", () => pause(200)));
  const told = await Promise.all(Array.from({ length: 40 }, (_, n) => sides[n % 2].send("token:a", gate({ at: at(n) }), now + 1_000)));
  assert.deepEqual(tally(told), { on: 1, rate_limited: 39 });
  for (const { cost } of sides) assert.ok(cost.wholes <= 1, JSON.stringify(cost));
});

test("the person's end, the hour's and another person's words do not wait for a point being taken, which is over then", { timeout: 20_000 }, async (t) => {
  const { store } = await serve(t, { ...ON, runner: false });
  const now = Date.now();
  for (const [why, ends] of [
    ["stop", (one, id) => endLive(one, { id }, "token:a")],
    ["hour", (_, id, send) => send("token:a", gate(), now + 60 * 60_000)],
    // As the write that keeps another person's words ends it (endsLive).
    ["message", async (_, id) => store.settings.removeIf(liveKey(id), await store.settings.get(liveKey(id)), { key: liveOverKey(id), value: "message" })],
  ]) {
    const id = `run-ends-${why}`;
    await begin(store, id, "token:a", { ...gate(), live: true }, now);
    let read, go;
    const reading = new Promise((resolve) => (read = resolve));
    const { send, one } = counted(store, id, () => (read(), new Promise((resolve) => (go = resolve))));
    const point = send("token:a", gate({ at: at(10) }), now + 1_000);
    await reading;
    await ends(one, id, send);
    assert.equal(await store.settings.get(liveKey(id)), undefined, why);
    go();
    assert.equal(await point, `over ${why}`);
  }
});

test("a point whose read of the run fails holds back no other, and one whose read hangs does for fifteen seconds at most", { timeout: 20_000 }, async (t) => {
  const { store } = await serve(t, { ...ON, runner: false });
  const now = Date.now();
  await begin(store, "run-hangs", "token:a", { ...gate(), live: true }, now);
  let how = async () => { throw new Error("no store"); };
  let begun;
  const { cost, send } = counted(store, "run-hangs", () => (begun?.(), how()));
  const point = (n) => send("token:a", gate({ at: at(n) }), now + 1_000);
  assert.deepEqual([await point(1), await point(2), cost.wholes], ["no store", "no store", 2]);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  how = () => new Promise(() => {});
  const reading = new Promise((resolve) => (begun = resolve));
  void point(3);
  await reading;
  t.mock.timers.tick(14_999);
  assert.deepEqual([await point(4), cost.wholes], ["rate_limited", 3]);
  t.mock.timers.tick(1);
  how = async () => {};
  assert.deepEqual([await point(5), cost.wholes], ["on", 4]);
});

test("who may not share is told the same by PUT and DELETE, whoever they are: of another workspace, one who reads the run, and of a run there is none of; a deleted one says so", { timeout: 60_000 }, async (t) => {
  const [SCOPED, OPERATOR] = ["s".repeat(48), "o".repeat(48)];
  const server = await serve(t, { ...ON, runner: false, apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"] });
  const as = (workspace, caller) => ({ authorization: `Bearer ${SCOPED}`, "agentrun-workspace": workspace, "agentrun-caller": caller });
  const ask = async (method, path, headers, body) => {
    const answer = await call(server.port, { method, path: `/v2${path}`, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: answer.status, body: answer.json };
  };
  const ada = as("one", "ada");
  await answered(ask("POST", "/agents", ada, agent("guide", { tools: ["ask_person"] })), 201);
  const { run_id: id } = (await answered(ask("POST", "/agents/guide/runs", ada, { input: { content: "Hello." } }), 202)).body;
  await begin(server.store, id, "token:v2/ada", { ...gate(), live: true }, Date.now());
  const both = (run, headers) => Promise.all([ask("PUT", `/runs/${run}/location`, headers, gate({ at: at(10) })), ask("DELETE", `/runs/${run}/location`, headers)]);
  const words = (answers, run) => answers.map(({ status, body }) => [status, body.error.code, body.error.message.replace(run, "ID"), Object.keys(body.error).sort()]);
  const none = words(await both("no-such-run", ada), "no-such-run");
  assert.deepEqual(none.map(([status, code, message]) => [status, code, message]), Array(2).fill([404, "not_found", "no run ID"]));
  assert.deepEqual([(await ask("GET", `/runs/${id}`, as("one", "bob"))).status, (await ask("GET", `/runs/${id}`, as("two", "ada"))).status], [200, 404]);
  for (const other of [as("one", "bob"), as("two", "ada"), as("two", "bob")]) assert.deepEqual(words(await both(id, other), id), none);
  assert.equal((await server.store.settings.get(liveKey(id))).by, "token:v2/ada", "and ends nothing");
  await on(ask("PUT", `/runs/${id}/location`, ada, gate({ at: at(10) })));
  assert.equal((await ask("DELETE", `/runs/${id}/location`, ada)).status, 204);
  await over(ask("PUT", `/runs/${id}/location`, ada, gate({ at: at(20) })), "stop");
  for (const other of [as("one", "bob"), as("two", "ada")]) assert.deepEqual(words(await both(id, other), id), none);
  // Deleted: one of its workspace is told so, as by every read of it; one of another still is not.
  const journal = server.store.journal(await server.store.claim(id, "runner-a", { leaseMs: 30_000 }));
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  const last = await journal.mintId();
  journal.stage({ run: { state: "ended", summary: "done" }, effect: last });
  await commitWrites(journal, [{ type: "entry", value: { id: last, conversationId: 1, kind: KINDS.end, data: {} } }], BACKGROUND_CONTEXT);
  await server.store.runs.purge(id, { meters: null, spend: { usd: 0, basis: "list" }, learning: null });
  for (const one of [ada, as("one", "bob")]) assert.deepEqual((await both(id, one)).map(({ status, body }) => [status, body.error.code]), [[410, "purged"], [410, "purged"]]);
  assert.deepEqual(words(await both(id, as("two", "ada")), id), none);
});

test("a message through another of the server's tokens is the person's own by their name and workspace alone, and sends or ends no sharing for that", { timeout: 60_000 }, async (t) => {
  const tokens = ["one", "two", "free"].map((id) => ({ id, token: id.padEnd(48, "x") }));
  const server = await serve(t, { ...ON, runner: false, apiOnly: true, tokens, workspaceTokens: ["one", "two"] });
  const ask = async (method, path, [token, workspace, caller], body) => {
    const headers = { authorization: `Bearer ${tokens.find(({ id }) => id === token).token}`, "content-type": "application/json", ...(workspace ? { "agentrun-workspace": workspace } : {}), ...(caller ? { "agentrun-caller": caller } : {}) };
    const answer = await call(server.port, { method, path: `/v2${path}`, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: answer.status, body: answer.json };
  };
  const ada = ["one", "w1", "user:ada"];
  await answered(ask("POST", "/agents", ada, agent("guide", { tools: ["ask_person"] })), 201);
  for (const [writer, status, ended] of [
    [ada, 202],
    [["two", "w1", "user:ada"], 202],
    // A token that names no workspace stands for the run's own.
    [["free", undefined, "user:ada"], 202],
    [["one", "w1", "user:bob"], 202, "message"],
    [["two", "w1", "user:bob"], 202, "message"],
    [["free", undefined, "user:bob"], 202, "message"],
    [["two", "w1", "ada"], 202, "message"],
    [["two", "w1"], 202, "message"],
    [["free"], 202, "message"],
    // In another workspace, or with a token that must name one and does not, nothing is written at all.
    [["two", "w2", "user:ada"], 404],
    [["free", "w2", "user:ada"], 404],
    [["two", undefined, "user:ada"], 403],
  ]) {
    const what = JSON.stringify(writer);
    const { run_id: id } = (await answered(ask("POST", "/agents/guide/runs", ada, { input: { content: "Hello." } }), 202)).body;
    await begin(server.store, id, "token:one/user:ada", { ...gate(), live: true }, Date.now());
    if (writer !== ada) for (const [method, body] of [["PUT", gate({ at: at(10) })], ["DELETE"]]) assert.equal((await ask(method, `/runs/${id}/location`, writer, body)).status, status === 403 ? 403 : 404, `${what}: ${method}`);
    assert.equal((await ask("POST", `/runs/${id}/messages`, writer, { content: "Go on." })).status, status, what);
    assert.deepEqual([(await server.store.settings.get(liveKey(id)))?.by, await server.store.settings.get(liveOverKey(id))], [ended ? undefined : "token:one/user:ada", ended], what);
  }
});

test("a message refused for its workspace reaches the agent neither then nor later, and the sharing goes on to its own end", { timeout: 300_000 }, async (t) => {
  const tokens = ["one", "two", "free"].map((id) => ({ id, token: id.padEnd(48, "x") }));
  const server = await serve(t, { ...ON, apiOnly: true, tokens, workspaceTokens: ["one", "two"] });
  const ask = async (method, path, [token, workspace, caller], body) => {
    const headers = { authorization: `Bearer ${tokens.find(({ id }) => id === token).token}`, "content-type": "application/json", ...(workspace === undefined ? {} : { "agentrun-workspace": workspace }), "agentrun-caller": caller };
    const answer = await call(server.port, { method, path: `/v2${path}`, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: answer.status, body: answer.json };
  };
  const ada = ["one", "w1", "user:ada"];
  const api = (method, path, body) => ask(method, path, ada, body);
  await answered(api("POST", "/agents", agent("guide", { tools: ["ask_person"] })), 201);
  const steps = await mkdtemp(join(tmpdir(), "live-place-"));
  const id = (await answered(api("POST", "/agents/guide/runs", { input: { content: JSON.stringify({ steps, questions: [live] }) } }), 202)).body.run_id;
  await follow(api, id, ["input_required", "failed"]);
  const { pending } = (await api("GET", `/runs/${id}`)).body;
  await answered(api("POST", `/runs/${id}/messages`, { answers: [{ question: 0, given: { ...gate(), live: true } }], question_asked_at: pending.asked_at }), 202);
  await until(() => access(`${steps}/called-1`).then(() => true, () => false), LONG_MS);
  const kept = await server.store.settings.get(liveKey(id));
  assert.equal(kept.by, "token:one/user:ada");
  const refusedHere = [
    [["two", "w2", "user:ada"], 404], [["free", "w2", "user:bob"], 404],
    [["two", undefined, "user:ada"], 403],
    [["one", "w 1", "user:ada"], 400], [["free", "w/1", "user:bob"], 400], [["two", "", "user:bob"], 400],
  ];
  for (const [index, [writer, status]] of refusedHere.entries()) {
    assert.equal((await ask("POST", `/runs/${id}/messages`, writer, { content: `Word ${index}` })).status, status, JSON.stringify(writer));
    // The whole row, so its hour and its quarter of an hour run on as they did.
    assert.deepEqual(await server.store.settings.get(liveKey(id)), kept, JSON.stringify(writer));
  }
  const answer = async () => (await follow(api, id, ["completed", "failed"]), (await api("GET", `/runs/${id}`)).body.result?.final_answer);
  await writeFile(`${steps}/1`, "words");
  assert.equal(await answer(), "No word.");
  await answered(ask("POST", `/runs/${id}/messages`, ["two", "w1", "user:ada"], { content: "Word 99" }), 202);
  await until(() => access(`${steps}/called-2`).then(() => true, () => false), LONG_MS);
  await writeFile(`${steps}/2`, "words");
  assert.equal(await answer(), "Word 99");
});

test("a point is as fine as the question asked and the person gave, and no refusal repeats it", { timeout: 120_000 }, async (t) => {
  const { start, api } = await setup(t);
  const fine = { latitude: 52.516272, longitude: 13.377722 };
  const [rough, chose, exact] = await Promise.all([start(live), start({ ...live, exact: true }), start({ ...live, exact: true })]);
  await rough.share();
  await chose.share();
  await exact.share({ ...fine, accuracy_m: 8 });
  for (const run of [rough, chose]) {
    const answer = await run.put({ ...fine, at: at(10) });
    refused(answer, "latitude", "not_allowed");
    noNumbers(JSON.stringify(answer.body));
  }
  await on(exact.put({ ...fine, accuracy_m: 9, at: at(10) }));
  for (const [body, field] of [[{ longitude: 200 }, "longitude"], [{ at: "now" }, "at"], [{ live: true }, "body"], [{ accuracy_m: undefined }, "accuracy_m"]]) {
    const answer = await rough.put(body);
    assert.deepEqual([answer.status, answer.body.error.fields[0].field], [422, field]);
    noNumbers(JSON.stringify(answer.body));
  }
  for (const run of [rough, chose, exact]) await run.step("Bye.");
  await follow(api, exact.id, ["completed"]);
});

test("no point in the run, its lists, the export's refusal or the log", { timeout: 300_000 }, async (t) => {
  const lines = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    t.mock.method(stream, "write", (chunk, ...rest) => { lines.push(String(chunk)); return write(chunk, ...rest); });
  }
  const { api, start, store } = await setup(t, READS);
  const run = await start(live);
  await run.share();
  await on(run.put({ latitude: 52.51, at: at(10) }));
  await run.works();
  await run.step("look");
  await run.step("told");
  assert.equal((await follow(api, run.id, ["completed"])).rows.findLast((row) => row.kind === "final_answer" || row.kind === "assistant_text")?.text, "Just now.");
  assert.equal((await run.view()).not_exportable, "location");
  const refusal = await api("GET", `/runs/${run.id}/export`);
  assert.deepEqual([refusal.status, refusal.body.error.code], [409, "not_exportable"]);
  for (const body of [refusal.body, await run.view(), (await api("GET", "/runs")).body, (await run.rows()).rows.filter((row) => row.kind !== "user_message")]) noNumbers(JSON.stringify(body));
  noNumbers(lines.join(""), /52\.51|13\.38/);
  noNumbers(JSON.stringify((await store.settings.all()).map(({ value }) => value)));
});

test("off, the tools, the routes, the capabilities and the document are as without it", { timeout: 120_000 }, async (t) => {
  const { api, start, store } = await setup(t, { faux, deviceAnswers: "location" });
  const features = (await api("GET", "/capabilities")).body.features;
  assert.ok(!("live_location" in features) && !JSON.stringify(features).includes("RunLocation"));
  const run = await start(live);
  refused(await run.post([{ question: 0, given: { ...gate(), live: true } }]), "answers[0].given", "not_allowed");
  assert.deepEqual((await run.view()).pending.questions, [{ question: live.question, multiSelect: false, wants: "location" }]);
  await attachWrote(store, Buffer.alloc(32, 7), run.id, undefined);
  assert.deepEqual(await senders(store, run.id), [], "nor is it kept who ran a command in a terminal");
  for (const method of ["PUT", "DELETE"]) assert.equal((await api(method, `/runs/${run.id}/location`, method === "PUT" ? gate() : undefined)).body.error.message, `no route /runs/${run.id}/location`);
  const all = [...ROUTES, ...LIVE_ROUTES];
  const served = (routes) => [servedApiOnly(routes, "PUT", "/v2/runs/r1/location"), servedScoped(routes, "DELETE", "/v2/runs/r1/location")];
  assert.deepEqual([served(ROUTES), served(all)], [[false, "none"], [true, "served"]]);
  const document = (offers) => JSON.stringify(openapiDocument(() => undefined, undefined, offers));
  const [none, before] = [document([]), document(["location"])];
  const with_ = document(["location", "live_location"]);
  assert.ok(["livelocation/1", "putRunLocation", "deleteRunLocation"].every((word) => with_.includes(word) && !before.includes(word)));
  assert.ok(!JSON.parse(with_).components.schemas.Features.properties.device_answers.items.enum.includes("live_location"));
  assert.deepEqual([document([]), document(["location"])], [none, before]);
  const fields = (offers) => askPersonWith(offers).parameters.properties.questions.items.properties;
  assert.ok(!("live" in fields(["location"])) && fields(["location", "live_location"]).live.type === "boolean");
  assert.deepEqual(fields(["location", "live_location"]).wants, fields(["location"]).wants);
});

test("a fifth question run into a fourth that asks to follow the person: it is asked in words, and nothing is shared", { timeout: 60_000 }, async (t) => {
  const { api, start, store } = await setup(t);
  const plain = ["Which day?", "Which hour?", "How many?"].map((question) => ({ question }));
  const alone = await start(...plain, live);
  await follow(api, alone.id, ["input_required"]);
  assert.deepEqual((await alone.view()).pending.questions[3], { question: live.question, multiSelect: false, wants: "location", live: true });
  const run = await start(...plain, live, { question: "And with whom?" });
  await follow(api, run.id, ["input_required"]);
  const { questions } = (await run.view()).pending;
  assert.deepEqual([questions.length, questions[3]], [4, { question: `${live.question}\nAnd with whom?`, multiSelect: false }]);
  const words = [0, 1, 2].map((question) => ({ question, text: "Any." }));
  refused(await run.post([...words, { question: 3, given: { ...gate(), live: true } }]), "answers[3].given", "not_allowed");
  await nothing(store, run);
  assert.equal((await run.put({ at: at(10) })).status, 404);
});

test("a question that names the live place as what it wants is asked in words", async () => {
  const tool = askPersonWith(["location", "live_location"]);
  const input = tool.prepareArguments({ questions: [{ ...live, wants: "live_location" }, live] });
  assert.deepEqual(input, { questions: [{ question: live.question, multiSelect: false }, { ...live, multiSelect: false }] });
  for (const wants of ["live_location", "location"]) assert.ok(!(await tool.execute({ questions: [{ ...live, wants }] })).isError);
});

test("the setting is 1 or 0, and only with location; a launch keeps it beside location alone", () => {
  assert.deepEqual([undefined, "", "0", " 1 "].map((text) => liveLocationFrom(text, ["location"])), [false, false, false, true]);
  assert.throws(() => liveLocationFrom("1", []), /AGENTRUN_LIVE_LOCATION=1 needs location in AGENTRUN_DEVICE_ANSWERS/);
  assert.throws(() => liveLocationFrom("yes", ["location"]), /AGENTRUN_LIVE_LOCATION is "yes": it is 1 \(on\) or 0 \(off\)/);
  const launch = { input: { content: "x" }, title: "x", place: { mode: "runner" } };
  assert.deepEqual(readLaunchBody({ ...launchBody(launch), device_answers: ["live_location", "location"] })?.deviceAnswers, ["location", "live_location"]);
  // One that names something of which nothing is left was offered nothing; so was one that does not say, of all that stays with it.
  const none = readLaunchBody({ ...launchBody(launch), device_answers: ["live_location"] });
  assert.deepEqual([none.deviceAnswers, offeredTo(["location", "live_location"], none)], [[], []]);
  assert.ok(!("deviceAnswers" in readLaunchBody(launchBody(launch))));
});
