// A run's custody on the store path's reads (run-cut.ts): everything served of a run is cut by ONE set, its view's words,
// its title (GET /runs/{id}, both run lists) and its Timeline's rows alike. The set holds every secret this server never
// shows and every browser sign-in pointer the run was handed; a run whose hand can't be read back here (a hash that opens
// to nothing kept, no vendor browser beside its mark, or a mark no server writes) is withheld, its words, title and
// Timeline rows with it. Each run is real (the faux model answers by repeating its message), and its row is marked as the
// runner marks a run it hands a sign-in (sign_in_handed, the SHA-256 of each pointer). No sleeps, no process deaths.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { WITHHELD_SIGN_IN, WITHHELD_TITLE } from "../dist/run-view.js";
import { REFUSED_WITHHELD } from "../dist/store-view.js";
import { WITHDRAWN_BY_STOP } from "../dist/store/store.js";
import { marked, pointerOf, reads, runSaying as said, saved, server as served, sha, written } from "./custody-support.mjs";

/** The shared server, its agent `alpha` of `tools` (`more` beside them in its definition). */
const server = (t, { tools = ["browser"], more = {}, env = {} } = {}) => served(t, { agentTools: tools, agentMore: more, env });
/** A run of alpha repeating `text`, ended: its id. */
const runSaying = async (s, text) => (await said(s, text)).runId;

test("a run handed its agent's sign-in, on a browser plane, is served cut of the pointer it repeats: its answer, its title in its view and both lists, and every Timeline row", { timeout: 120_000 }, async (t) => {
  const s = await server(t);
  const pointer = pointerOf();
  const runId = await runSaying(s, pointer);
  await saved(s, pointer);
  await marked(s, runId, [sha(pointer)]);
  const { view, lists, timeline } = await reads(s, runId);
  assert.match(view.result.final_answer, /^On \[redacted\] Hold, then echo/, "its answer, cut, not withheld");
  assert.match(view.title, /^\[redacted\] Hold/, "its title, cut");
  for (const row of lists) assert.match(row.title, /^\[redacted\] Hold/, "its title in the lists, cut");
  assert.ok(timeline.rows.some((row) => /On \[redacted\] Hold, then echo/.test(row.text ?? row.summary ?? "")), JSON.stringify(timeline.rows));
  for (const [where, shown] of Object.entries({ view, lists, timeline })) assert.ok(!JSON.stringify(shown).includes(pointer), `${where} holds the pointer`);
});

test("a run whose hand can't be read back here is withheld: its answer, its title in its view and both lists, and its Timeline's rows, in the view's words", { timeout: 120_000 }, async (t) => {
  const s = await server(t);
  const pointer = pointerOf();
  const runId = await runSaying(s, pointer);
  // The agent's sign-in now is another (replaced since): the run's hash opens to nothing kept.
  await saved(s, pointerOf("OTHER"));
  await marked(s, runId, [sha(pointer)]);
  const { view, lists, timeline } = await reads(s, runId);
  assert.equal(view.result?.final_answer ?? null, null);
  // A withheld run's title is the short fixed line that fits the title's length and holds nothing it said: its stored title
  // (which repeats the pointer) is never served. The full withheld sentence is in error and review.
  assert.equal(view.title, WITHHELD_TITLE);
  assert.ok(view.title.length <= 80, `the title fits: ${view.title.length}`);
  for (const row of lists) assert.equal(row.title, WITHHELD_TITLE);
  assert.deepEqual(timeline.rows, [], "no row of what it said");
  assert.equal(timeline.status, view.status, "its status still reads");
  // A completed run has no error or review, so the full withheld sentence is nowhere in its view: only the short title says
  // it is withheld. The sentence shows in error.message or review.reason when the run failed or escalated.
  assert.ok(!JSON.stringify(view).includes(WITHHELD_SIGN_IN), "the full withheld sentence is not served in a completed run's view");
  for (const [where, shown] of Object.entries({ view, lists, timeline })) {
    assert.ok(!JSON.stringify(shown).includes(pointer), `${where} holds the pointer`);
    assert.ok(!JSON.stringify(shown).includes("Hold, then echo"), `${where} holds its words`);
  }
});

/** A steer run `runId` refused after its 202 (message `msg-1`), its reason repeating `pointer`, as a runner's refusal
 *  that quotes its error leaves the row. */
const refusedSaying = (s, runId, pointer) =>
  written(s, "INSERT INTO commands (run_id, kind, body, created_at, taken_at, refused) VALUES (?, 'steer', ?, ?, ?, ?)", runId, JSON.stringify({ text: "And check it.", message_id: "msg-1" }), Date.now(), Date.now(), `the steer was not placed: ${pointer} was refused`);

test("a message the run refused reads its reason cut by the run's one cut, fixed words when the run is withheld, and on the run read alone", { timeout: 120_000 }, async (t) => {
  const s = await server(t);
  const pointer = pointerOf();
  const cutRun = await runSaying(s, pointer);
  await saved(s, pointer);
  await marked(s, cutRun, [sha(pointer)]);
  await refusedSaying(s, cutRun, pointer);
  const cut = await reads(s, cutRun);
  assert.deepEqual(cut.view.refused_messages.map(({ message_id, reason }) => [message_id, reason]), [["msg-1", "the steer was not placed: [redacted] was refused"]]);
  for (const row of cut.lists) assert.equal("refused_messages" in row, false, "a list's item carries none");

  // The agent's sign-in is now another: this run's hash opens to nothing kept, so the run is withheld, its refusals' words too.
  const lost = pointerOf("LOST");
  const withheldRun = await runSaying(s, lost);
  await marked(s, withheldRun, [sha(lost)]);
  await refusedSaying(s, withheldRun, lost);
  const withheld = await reads(s, withheldRun);
  assert.equal(withheld.view.title, WITHHELD_TITLE);
  assert.deepEqual(withheld.view.refused_messages.map(({ message_id, reason }) => [message_id, reason]), [["msg-1", REFUSED_WITHHELD]]);
  // The code holds no text of the person or the model, so a withheld run still serves it.
  await written(s, "UPDATE commands SET refused = ? WHERE run_id = ?", WITHDRAWN_BY_STOP, withheldRun);
  assert.deepEqual((await reads(s, withheldRun)).view.refused_messages.map(({ reason, code }) => [reason, code]), [[REFUSED_WITHHELD, "withdrawn_by_stop"]]);
  for (const [where, shown] of Object.entries({ cut, withheld })) {
    assert.ok(!JSON.stringify(shown).includes(pointer) && !JSON.stringify(shown).includes(lost), `${where} holds a pointer`);
  }
});

test("a run marked handed with no vendor browser on its launch is withheld alike: its words, title and Timeline", { timeout: 120_000 }, async (t) => {
  // The browser is on by default on this keyed server, so an agent with no vendor browser on its launch denies it.
  const s = await server(t, { tools: [], more: { tool_settings: { browser: { permission: "deny" } } } });
  const pointer = pointerOf();
  const runId = await runSaying(s, pointer);
  await saved(s, pointer);
  await marked(s, runId, [sha(pointer)]);
  const { view, lists, timeline } = await reads(s, runId);
  assert.equal(view.result?.final_answer ?? null, null);
  assert.equal(view.title, WITHHELD_TITLE);
  assert.ok(view.title.length <= 80);
  for (const row of lists) assert.equal(row.title, WITHHELD_TITLE);
  assert.deepEqual(timeline.rows, []);
  for (const shown of [view, lists, timeline]) assert.ok(!JSON.stringify(shown).includes(pointer));
});

test("a mark no server writes (a legacy true, one hash alone, an object, an empty array, a hash beside a number) fails closed: the run is withheld, never served uncut", { timeout: 120_000 }, async (t) => {
  const s = await server(t);
  const pointer = pointerOf();
  const runId = await runSaying(s, pointer);
  await saved(s, pointer);
  for (const mark of [true, sha(pointer), { hash: sha(pointer) }, [], [sha(pointer), 5]]) {
    await marked(s, runId, mark);
    const { view, lists, timeline } = await reads(s, runId);
    const what = JSON.stringify(mark);
    assert.equal(view.result?.final_answer ?? null, null, what);
    assert.equal(view.title, WITHHELD_TITLE, what);
    assert.ok(view.title.length <= 80, what);
    assert.deepEqual(timeline.rows, [], what);
    for (const shown of [view, lists, timeline]) assert.ok(!JSON.stringify(shown).includes(pointer), `${what}: ${JSON.stringify(shown)}`);
  }
  // No mark at all (a run handed none) is served as any run's, cut of the server's secrets alone: the pointer, never
  // handed, is its words as said.
  await marked(s, runId, null);
  assert.match((await reads(s, runId)).view.result.final_answer, new RegExp(`^On ${pointer}`));
});

test("a tool key this server holds, repeated by a run handed nothing, is cut from its answer, its title and every Timeline row", { timeout: 120_000 }, async (t) => {
  const key = ["not-a-secret", "custody-tool-key", randomBytes(8).toString("hex")].join("-");
  const s = await server(t, { tools: [], env: { PARALLEL_API_KEY: key } });
  const runId = await runSaying(s, key);
  const { view, lists, timeline } = await reads(s, runId);
  assert.match(view.result.final_answer, /^On \[redacted\] Hold/);
  assert.ok(timeline.rows.some((row) => /On \[redacted\] Hold/.test(row.text ?? row.summary ?? "")), JSON.stringify(timeline.rows));
  for (const [where, shown] of Object.entries({ view, lists, timeline })) assert.ok(!JSON.stringify(shown).includes(key), `${where} holds the key`);
});
