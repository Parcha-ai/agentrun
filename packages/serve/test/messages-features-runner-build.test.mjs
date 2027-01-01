// features.messages.said and .learn (GET /capabilities) say what every live runner's build knows, not this server's alone.
// A message's `said` and `learn: false` are read by the runner that ends its run (runner/learning-end.ts), never by the
// server. A host whose deploy rolls the server before its runners (runners in processes of their own, a server started
// with --no-runner) has, for the roll, a new server beside runners of an earlier build: one that does not know `said`
// keeps the message's whole `content` in the run's learning, silently. So each field is true only while every runner seen
// within RUNNER_STALE_MS (Runners.live, refusing or not: a refusing runner claims again once its words clear) runs a
// build that knows it: a release of its floor or later (SAID_FLOOR 0.1.0-beta.64 for said, LEARN_FLOOR 0.1.0-beta.70
// for learn), or a canary of this server's own build, the rule learn: false's 503 reads (presence.ts knowsLearn). A
// runner whose row went stale (it died without its close) does not count. With no live runner both are true: nothing
// runs until one comes, and learn: false is taken then too (refuseLearnWhileEarlierRunner). The other fields of
// features.messages stay as they were.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { openStore } from "../dist/store/index.js";
import { RUNNER_STALE_MS } from "../dist/store/store.js";
import { sleep } from "./learn-support.mjs";
import { storeOn, T0 } from "./store-helpers.mjs";
import { serve } from "./support.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const OTHERS = { steer: true, answer: true, follow_up: true, steer_workflow_runs: false, time_zone: true };
const OLD = { runner: "runner-old", incarnation: "i-old", refused: null, slots: 4 };
const NEW = { runner: "runner-new", incarnation: "i-new", refused: null, slots: 4 };

/** features.messages as GET /capabilities says it now. */
async function messages(api) {
  const caps = await api("GET", "/capabilities");
  assert.equal(caps.status, 200, JSON.stringify(caps.body).slice(0, 400));
  return caps.body.features.messages;
}

/** features.messages with `said`, `learn`, `expect_mode`, `files` and `revision` as given (expect_mode, messagemode/1, from
 *  EXPECT_MODE_FLOOR, 0.1.0-beta.570; files, messagefiles/1, from MESSAGE_FILES_FLOOR, 0.1.0-beta.1479: false for every
 *  runner below it; revision, revisionmove/1, from REVISION_MOVE_FLOOR; turn_cost, turncost/1, from TURN_COST_FLOOR), the rest
 *  as always. */
const want = (said, learn, expectMode = false, files = false, revision = false, turnCost = false, kept = false) => ({ ...OTHERS, said, learn, expect_mode: expectMode, files, revision, turn_cost: turnCost, turn_cost_kept: kept });

test("a server with runners of their own (--no-runner): said and learn are true with no runner there; false while any live runner's build is below the field's floor (a refusing one too); true once every live runner's build knows it", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false, messageFiles: true });
  assert.deepEqual(await messages(api), want(true, true, true, true, true, true, true), "no runner there yet: nothing runs until one comes");
  // A release before said (0.1.0-beta.63): it knows neither.
  await store.runners.put({ ...OLD, version: "0.1.0-beta.63" });
  assert.deepEqual(await messages(api), want(false, false), "a runner of 0.1.0-beta.63 knows neither");
  // The first release with said, before learn.
  await store.runners.put({ ...OLD, version: "0.1.0-beta.64" });
  assert.deepEqual(await messages(api), want(true, false), "0.1.0-beta.64 knows said, not learn");
  await store.runners.put({ ...OLD, version: "0.1.0-beta.69" });
  assert.deepEqual(await messages(api), want(true, false), "0.1.0-beta.69 knows said, not learn");
  // No build said on its row (a build before runners.version), build metadata, another pre-release tag: none knows either.
  for (const version of [null, "0.1.0-beta.70+local", "0.1.0-rc.1", "dev"]) {
    await store.runners.put({ ...OLD, version });
    assert.deepEqual(await messages(api), want(false, false), `a runner of ${version ?? "no version"} knows neither`);
  }
  // The first release with learn.
  await store.runners.put({ ...OLD, version: "0.1.0-beta.70" });
  assert.deepEqual(await messages(api), want(true, true), "0.1.0-beta.70 knows both");
  // Two runners: one rolled, one not. Every live runner counts, whichever would end the run.
  await store.runners.put({ ...OLD, version: "0.1.0-beta.63" });
  await store.runners.put({ ...NEW, version: "0.1.0-beta.71" });
  assert.deepEqual(await messages(api), want(false, false), "one runner of 0.1.0-beta.63 beside one of 0.1.0-beta.71");
  await store.runners.put({ ...OLD, version: "0.1.0-beta.66" });
  assert.deepEqual(await messages(api), want(true, false), "0.1.0-beta.66 beside 0.1.0-beta.71: said alone");
  // A refusing runner of an earlier build still counts: it claims again once its words clear.
  await store.runners.put({ ...OLD, version: "0.1.0-beta.63", refused: "this runner claims nothing for now." });
  assert.deepEqual(await messages(api), want(false, false), "a refusing runner of 0.1.0-beta.63 counts");
  // It went (its close removed its row): the rolled runner alone.
  await store.runners.remove(OLD.runner, OLD.incarnation);
  assert.deepEqual(await messages(api), want(true, true), "the runner of 0.1.0-beta.71 alone: below expect_mode's floor");
  // The last release before expect_mode: its end reopens a run for any untaken steer, so expect_mode is not offered.
  await store.runners.put({ ...NEW, version: "0.1.0-beta.569" });
  assert.deepEqual(await messages(api), want(true, true, false), "0.1.0-beta.569 knows said and learn, not expect_mode");
  // The first release with expect_mode: its end refuses a steer its host held no turn for.
  await store.runners.put({ ...NEW, version: "0.1.0-beta.570" });
  assert.deepEqual(await messages(api), want(true, true, true), "0.1.0-beta.570 knows those three, not files");
  // The first release whose runner puts a message's files into the run (MESSAGE_FILES_FLOOR).
  await store.runners.put({ ...NEW, version: "0.1.0-beta.1479" });
  assert.deepEqual(await messages(api), want(true, true, true, true), "0.1.0-beta.1479 knows those four, not revision");
  // The first release whose runner goes on with a run on another version of its agent.
  const { REVISION_MOVE_FLOOR } = await import("../dist/runner/presence.js");
  await store.runners.put({ ...NEW, version: REVISION_MOVE_FLOOR });
  assert.deepEqual(await messages(api), want(true, true, true, true, true), "that release knows all five");
  // The first release whose runner holds a turn to what its message says it may cost.
  const { TURN_COST_FLOOR } = await import("../dist/runner/presence.js");
  await store.runners.put({ ...NEW, version: TURN_COST_FLOOR });
  assert.deepEqual(await messages(api), want(true, true, true, true, true, true), "that release knows all six");
  await store.runners.put({ ...NEW, version: "0.1.0-beta.1871" });
  assert.deepEqual(await messages(api), want(true, true, true, true, true, true, false));
  await store.runners.put({ ...NEW, version: "0.1.0-beta.1872" });
  assert.deepEqual(await messages(api), want(true, true, true, true, true, true, true));
  await store.runners.put({ ...OLD, version: "0.1.0-beta.1871" });
  assert.deepEqual(await messages(api), want(true, true, true, true, true, true, false), "one runner at beta.1871 keeps turn_cost_kept false");
});

test("a failed runner read leaves turn_cost and turn_cost_kept false", async (t) => {
  let store;
  const { api } = await serve(t, { runner: false, openStore: async (options) => {
    store = await openStore(options);
    return store;
  } });
  t.mock.method(store.runners, "live", async () => { throw new Error("read failed"); });
  const fields = await messages(api);
  assert.deepEqual([fields.turn_cost, fields.turn_cost_kept], [false, false]);
});

test("a server with its runner beside it (no --no-runner): said and learn are true, that runner's row saying this build", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { messageFiles: true });
  for (let i = 0; !(await store.runners.live(RUNNER_STALE_MS)).length; i++) {
    assert.ok(i < 600, "the runner beside the server says it is there");
    await sleep(50);
  }
  assert.deepEqual((await store.runners.live(RUNNER_STALE_MS)).map((row) => row.version), [VERSION], "the one runner there says this build");
  // Its own build: expect_mode is offered once this build's version reaches expect_mode's floor (or it is a canary of it).
  const { knowsExpectMode } = await import("../dist/runner/presence.js");
  assert.deepEqual(await messages(api), want(true, true, knowsExpectMode(VERSION, VERSION), true, true, true, true));
});

test("messageFieldsKnown: every runner seen within RUNNER_STALE_MS on the store's clock counts, and a row gone stale (a runner that died without its close) does not; a canary knows both only as the server's own build", async (t) => {
  const { messageFieldsKnown, SAID_FLOOR, LEARN_FLOOR } = await import("../dist/runner/presence.js");
  assert.equal(typeof messageFieldsKnown, "function", "presence.js says which message fields every live runner knows");
  assert.equal(SAID_FLOOR, "0.1.0-beta.64", "the first release that carries messagesaid/1");
  assert.equal(LEARN_FLOOR, "0.1.0-beta.70", "the first release that carries messagelearn/1");
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  const server = "0.1.0-beta.83";
  assert.deepEqual(await messageFieldsKnown(store.runners, server), { said: true, learn: true, expect_mode: true }, "no runner");
  await store.runners.put({ ...OLD, version: "0.1.0-beta.63" });
  assert.deepEqual(await messageFieldsKnown(store.runners, server), { said: false, learn: false, expect_mode: false }, "a live runner of 0.1.0-beta.63");
  // Still there at the edge of RUNNER_STALE_MS.
  clock.now = T0 + RUNNER_STALE_MS;
  await store.runners.put({ ...NEW, version: "0.1.0-beta.71" });
  assert.deepEqual(await messageFieldsKnown(store.runners, server), { said: false, learn: false, expect_mode: false }, "the earlier runner at RUNNER_STALE_MS still counts");
  // One past it: the earlier runner died without its close. Its row is kept (a day), and counts no more.
  clock.now = T0 + RUNNER_STALE_MS + 1;
  assert.equal((await store.runners.list()).length, 2, "its row is still in the store");
  assert.deepEqual(await messageFieldsKnown(store.runners, server), { said: true, learn: true, expect_mode: false }, "a stale row does not count (the runner of 0.1.0-beta.71 left is below expect_mode's floor)");
  // A canary: the server's own build knows both; another build's (one before said sorts above every beta) neither.
  await store.runners.put({ ...NEW, version: "0.1.0-canary.7.gabc1234" });
  assert.deepEqual(await messageFieldsKnown(store.runners, "0.1.0-canary.7.gabc1234"), { said: true, learn: true, expect_mode: true }, "a canary of the server's own build");
  assert.deepEqual(await messageFieldsKnown(store.runners, "0.1.0-canary.8.gdef5678"), { said: false, learn: false, expect_mode: false }, "a canary of another build");
});
