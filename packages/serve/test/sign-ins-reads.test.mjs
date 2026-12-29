// A run handed its agent's browser sign-in, as the store path serves it (ported from sign-ins.test.mjs's per-run-process
// cases; each names the cases it carries). What a run says is cut of every pointer it was handed, live or forgotten, by
// its row's hashes, or withheld whole when one of them can't be read back here (a row that does not open, the sign-in rows
// gone). Its graph and its review are withheld alike; forget waits for a running run
// handed the sign-in; the agent's home never serves the sign-ins. The runs are real (the faux model repeats its message),
// marked as the runner marks a run it hands a sign-in. A server never starts on another seal key than its store's
// (seal-key.ts), so a sign-in that does not open here is one row whose bytes do not open. No sleeps, no process deaths, no
// lease clocks.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { forgetSignIn, saveSignIn } from "../dist/sign-ins-store.js";
import { WITHHELD_SIGN_IN, WITHHELD_TITLE } from "../dist/run-view.js";
import { SEALED_ELSEWHERE, SealKeyNotTheStores } from "../dist/seal-key.js";
import { openStore, sealColumn, sealedAt } from "../dist/store/index.js";
import { answerFlow, flowAgent, follow } from "./support.mjs";
import { until } from "./runner-support.mjs";
import { forgotten, holdsNone, marked, overStore, pointerOf, reads, reserved, runSaying, saved, server, sha, written } from "./custody-support.mjs";

/** That `view` and `timeline` withhold what the run said (no answer, the title and Timeline rows withheld), and that its
 *  rows in both lists hold no pointer (keptCut). */
function withheld({ view, lists, timeline }, ...needles) {
  assert.equal(view.result?.final_answer ?? null, null, JSON.stringify(view.result));
  assert.equal(view.title, WITHHELD_TITLE);
  assert.deepEqual(timeline.rows, []);
  holdsNone({ view, timeline }, "Hold, then echo", ...needles);
  keptCut(lists, ...needles);
}

/** That a run's row in each of both lists holds none of `needles`, in its title, its error or anywhere else. A list keeps
 *  a run's row as it was built, cut while the pointer could be read, so once the sign-in stops opening a row may go on
 *  showing its title and error cut, or be withheld, and nothing else. */
function keptCut(lists, ...needles) {
  assert.equal(lists.length, 2);
  for (const row of lists) {
    assert.ok(row.title === WITHHELD_TITLE || /^(\[redacted\]|Browse\.) Hold, then echo/.test(row.title), row.title);
    assert.equal(Boolean(row.error), row.status === "failed", JSON.stringify(row));
    if (row.error) assert.ok([WITHHELD_SIGN_IN, DIED_CUT].includes(row.error.message), row.error.message);
    holdsNone({ title: row.title, error: row.error?.message ?? "", row }, ...needles);
  }
}

/** The end of run `runId` as the runner writes one whose browser's last words held `pointer`; and those words cut. */
const died = (s, runId, pointer) => written(s, "UPDATE runs SET state = 'failed', summary = ? WHERE id = ?", `The browser died holding ${pointer}.`, runId);
const DIED_CUT = "The browser died holding [redacted].";

// sign-ins.test.mjs: "through the API: …" (its home-files and forget-held halves), "a run whose live process the next
// server adopts after a crash never shows its browser sign-in's pointer", "across a restart, a run still going that was
// handed its sign-in keeps the pointer cut from its timeline and its answer".
test("a running run handed the sign-in is served cut while it runs and when it ends, and forget waits for its end; the agent's home never serves the sign-ins", { timeout: 120_000 }, async (t) => {
  let ahead = 0;
  const s = await server(t, { openStore: (options) => openStore({ ...options, now: () => Date.now() + ahead }) });
  const pointer = pointerOf();
  await saved(s, pointer);
  const { runId, release } = await runSaying(s, pointer, { hold: true });
  await marked(s, runId, [sha(pointer)]);
  await follow(s.api, runId, ["working"]);
  const running = await reads(s, runId);
  assert.match(running.view.title, /^\[redacted\] Hold/);
  assert.ok(running.timeline.rows.some((row) => /^\[redacted\] Hold/.test(row.text ?? row.summary ?? "")), JSON.stringify(running.timeline.rows));
  holdsNone(running, pointer);
  // Forget waits for the run: refused, naming it, never the pointer.
  const held = await s.api("DELETE", "/agents/alpha/sign-ins/default");
  assert.deepEqual([held.status, held.body.error?.code, held.body.error?.details?.handed_to], [409, "sign_in_held", runId], JSON.stringify(held.body));
  assert.match(held.body.error.message, new RegExp(`the run ${runId}`));
  holdsNone({ held: held.body }, pointer);
  // The agent's home lists no sign-ins and never reads or writes them.
  const listed = (await s.api("GET", "/agents/alpha/home/files")).body.files;
  assert.deepEqual(listed.filter((file) => file.host_owned).map((file) => file.path), []);
  const file = ["/agents/alpha", "home", "files", "sign-ins", "sign-ins.json"].join("/");
  const read = await s.api("GET", file);
  assert.deepEqual([read.status, read.body.error?.details?.reason], [403, "host_owned"], JSON.stringify(read.body));
  assert.equal((await s.api("PUT", file, { format: "sign-ins/1", sign_ins: [] })).status, 403);
  holdsNone({ listed, read: read.body, agent: (await s.api("GET", "/agents/alpha")).body, agents: (await s.api("GET", "/agents")).body }, pointer);
  // It ends: its answer cut, and the sign-in may be forgotten.
  release();
  await follow(s.api, runId, ["completed"]);
  const ended = await reads(s, runId);
  assert.match(ended.view.result.final_answer, /^On \[redacted\] Hold/);
  holdsNone(ended, pointer);
  ahead = 10_001; // past Browserbase's settle window
  const forgot = await s.api("DELETE", "/agents/alpha/sign-ins/default");
  assert.equal(forgot.status, 200, JSON.stringify(forgot.body));
  assert.deepEqual((await s.api("GET", "/agents/alpha")).body.sign_ins, []);
});

// sign-ins.test.mjs: "a run whose process dies naming its sign-in's pointer in its log fails without showing the pointer",
// "a run's error that holds its browser sign-in's pointer is served cut, in its view and in the run lists alike", "an
// error's details are cut as its message is" (the store path serves an error's message alone: no details to cut).
test("a failed run's error that holds the pointer it was handed is served cut, in its view and both lists", { timeout: 120_000 }, async (t) => {
  const s = await server(t);
  const pointer = pointerOf();
  await saved(s, pointer);
  const { runId } = await runSaying(s, "Browse.");
  await marked(s, runId, [sha(pointer)]);
  // Its end as the runner wrote it: failed, its error the browser's last words.
  await written(s, "UPDATE runs SET state = 'failed', summary = ? WHERE id = ?", `The browser died holding ${pointer}.`, runId);
  const { view, lists, timeline } = await reads(s, runId);
  assert.equal(view.error.message, "The browser died holding [redacted].");
  for (const row of lists) assert.equal(row.error.message, "The browser died holding [redacted].");
  assert.equal(view.error.details, undefined, "the store path serves no details to cut");
  holdsNone({ view, lists, timeline }, pointer);
});

// sign-ins.test.mjs: "a sign-in forgotten after its run ended is still cut from what that run said, after a restart",
// "a run that ended repeating its browser sign-in's pointer serves none of what it said while the next server cannot
// read the sign-in, and is shown again, cut, once it can", "an ended run a list reads from its row alone has its error
// withheld while its agent's sign-in does not open here, and served cut once it opens again", "a forgotten sign-in under
// another seal key is read as one that does not open", "a list row of an ended run that was never handed a sign-in serves
// its error as any run's, though its agent's sign-in does not open here". The server refuses to start under another seal
// key (seal-key.ts notTheStoresWhy: the store keeps its key's fingerprint), so the one forgotten row is what is sealed
// under another key here: it reads as one that does not open (sign-ins-store.ts open: "another key, or damaged").
test("a forgotten sign-in still cuts what its runs said; the server refuses another seal key, and while the forgotten row does not open their views are withheld (words, title, Timeline, error) and the rows both lists kept never hold the pointer, a run handed none is shown, and the row back shows them cut", { timeout: 180_000 }, async (t) => {
  const seal = randomBytes(32);
  // Run before the agent has a sign-in, while its vendor makes none (else its launch would make the agent's first one and
  // hand it over: sign-ins-store.ts firstSignIn): it is handed none. Every later run is handed the saved one.
  const first = await server(t, { seal, env: { AGENTRUN_TEST_FAUX_BROWSERBASE_CONTEXTS_DOWN: "1" } });
  const plain = (await runSaying(first, "Browse.")).runId;
  await written(first, "UPDATE runs SET state = 'failed', summary = ? WHERE id = ?", "The browser died.", plain);
  assert.equal((await overStore(first, (store) => store.runs.get(plain))).signInHanded, null);
  const pointer = pointerOf();
  await saved(first, pointer);
  const said = (await runSaying(first, pointer)).runId;
  await marked(first, said, [sha(pointer)]);
  const failed = (await runSaying(first, "Browse.")).runId;
  await marked(first, failed, [sha(pointer)]);
  await died(first, failed, pointer);
  // Forgotten once its runs ended: kept sealed, for cutting alone.
  await forgotten(first);
  const cut = async (s) => {
    const one = await reads(s, said);
    assert.match(one.view.result.final_answer, /^On \[redacted\] Hold/);
    assert.ok(one.timeline.rows.some((row) => /^On \[redacted\] Hold/.test(row.text ?? row.summary ?? "")));
    const two = await reads(s, failed);
    for (const error of [two.view.error, ...two.lists.map((row) => row.error)]) assert.equal(error.message, DIED_CUT);
    holdsNone({ one, two }, pointer);
  };
  await cut(first);
  // Another seal key: no server starts on it, so none serves these runs under it.
  const other = randomBytes(32);
  await assert.rejects(reserved(t, first, other), (error) => error instanceof SealKeyNotTheStores && error.message.includes(SEALED_ELSEWHERE));
  // The forgotten row sealed under that key, the server on its own: the pointer does not open, so neither run's words can
  // be cut anew: both views are withheld. The lists serve the rows they kept.
  const kept = await overStore(first, (store) => store.signIns.tombstones("alpha", "browserbase"));
  assert.equal(kept.length, 1, "the one forgotten sign-in");
  const rowOf = (s, bytes) => written(s, "UPDATE sign_in_tombstones SET pointer_sealed = ? WHERE agent_id = ? AND provider = ?", bytes, "alpha", "browserbase");
  await rowOf(first, sealColumn(other, sealedAt.signIn("alpha", "browserbase"), pointer));
  const shut = await reserved(t, first, seal);
  withheld(await reads(shut, said), pointer);
  const two = await reads(shut, failed);
  assert.equal(two.view.error.message, WITHHELD_SIGN_IN);
  withheld(two, pointer);
  // A run handed none is read as any run's.
  for (const error of [(await reads(shut, plain)).view.error, ...(await reads(shut, plain)).lists.map((row) => row.error)]) assert.equal(error.message, "The browser died.");
  // The row back as it was: shown again, cut, by this server and by the next. A list row built again while its run was
  // withheld is built once more when its retry is due (store-view.ts LISTING_RETRY_MS), so the lists are waited for.
  await rowOf(shut, kept[0].pointerSealed);
  await until(async () => (await reads(shut, failed)).lists.every((row) => row.error.message !== WITHHELD_SIGN_IN), "both lists show the failed run again", 90_000);
  await cut(shut);
  await cut(await reserved(t, shut, seal));
});

// sign-ins.test.mjs: "a run reopened after its first sign-in was forgotten has the old pointer cut from its follow-up,
// though it was handed a new one", "a run handed several sign-ins is withheld only when one of its own is lost: 33 forgets
// of the agent's others leave it cut", "an ended run handed several sign-ins whose agent's sign-ins file is gone is
// withheld". Every forgotten pointer is kept, so none of a run's own is ever dropped by later forgets.
test("a run handed several pointers is cut of each, live or forgotten, past the agent's other forgets, however many; once the sign-ins are gone its view is withheld and the rows both lists kept never hold a pointer", { timeout: 120_000 }, async (t) => {
  const s = await server(t);
  // 33 of the agent's sign-ins forgotten before (Kernel's): every one kept.
  const churn = (n) => overStore(s, async (store) => {
    for (let i = 0; i < n; i++) {
      await saveSignIn(store, s.seal, { agentId: "alpha", provider: "kernel", pointer: `agentrun-${randomBytes(12).toString("hex")}` });
      await forgetSignIn(store, s.seal, { remove: async () => undefined }, "alpha", "kernel");
    }
  });
  await churn(33);
  const [old, live] = [pointerOf("OLD"), pointerOf("LIVE")];
  await saved(s, old);
  await forgotten(s);
  await saved(s, live);
  const both = (await runSaying(s, `${old} ${live}`)).runId;
  await marked(s, both, [sha(old), sha(live)]);
  const liveOnly = (await runSaying(s, live)).runId;
  await marked(s, liveOnly, [sha(live)]);
  const shown = await reads(s, both);
  assert.match(shown.view.result.final_answer, /^On \[redacted\] \[redacted\] Hold/);
  holdsNone(shown, old, live);
  // 32 more of the agent's forgotten: `old` is still kept, so `both` is still cut of it.
  await churn(32);
  const still = await reads(s, both);
  assert.match(still.view.result.final_answer, /^On \[redacted\] \[redacted\] Hold/);
  holdsNone(still, old, live);
  assert.match((await reads(s, liveOnly)).view.result.final_answer, /^On \[redacted\] Hold/);
  const failed = (await runSaying(s, live)).runId;
  await marked(s, failed, [sha(live)]);
  await died(s, failed, live);
  const end = await reads(s, failed);
  for (const error of [end.view.error, ...end.lists.map((row) => row.error)]) assert.equal(error.message, DIED_CUT);
  // The agent's sign-ins gone (live and forgotten): nothing it was handed can be read back: its view is
  // withheld, and the lists serve the rows they kept.
  await written(s, "DELETE FROM sign_ins WHERE agent_id = ?", "alpha");
  await written(s, "DELETE FROM sign_in_tombstones WHERE agent_id = ?", "alpha");
  withheld(await reads(s, liveOnly), live);
  const lost = await reads(s, failed);
  assert.equal(lost.view.error.message, WITHHELD_SIGN_IN);
  withheld(lost, live);
});

// The other half of the rule keptCut holds: a kept row may show words cut earlier, a row built anew can't cut them. What
// builds it again here is a saved model key: it moves the row of every failed run, whose error reads the server's keys
// (store/schema.ts LISTING_KEYED; run-listing.ts keysChanged), through the settings route as a person saves one.
test("a list row built again while the run's sign-in does not open is withheld in both lists, title and error, and never holds the pointer; the row kept until then shows them cut", { timeout: 120_000 }, async (t) => {
  const s = await server(t);
  const pointer = pointerOf();
  await saved(s, pointer);
  const { runId } = await runSaying(s, pointer);
  await marked(s, runId, [sha(pointer)]);
  await died(s, runId, pointer);
  const kept = () => overStore(s, async (store) => (await store.runs.listings([runId]))[0]);
  const built = async (what) => {
    let row;
    await until(async () => !(row = await kept()).behind && row.listing !== null, what);
    return row;
  };
  const cut = (lists) => {
    for (const row of lists) {
      assert.match(row.title, /^\[redacted\] Hold, then echo/);
      assert.equal(row.error.message, DIED_CUT);
    }
    holdsNone({ lists }, pointer);
  };
  cut((await reads(s, runId)).lists);
  const before = await built("the run's list row is kept");
  // The sign-in stops opening: its row sealed under another key. The run's row did not move, so the lists serve the kept one.
  await written(s, "UPDATE sign_ins SET pointer_sealed = ? WHERE agent_id = ? AND provider = ?", sealColumn(randomBytes(32), sealedAt.signIn("alpha", "browserbase"), pointer), "alpha", "browserbase");
  const shut = await reads(s, runId);
  assert.deepEqual([shut.view.title, shut.view.error.message], [WITHHELD_TITLE, WITHHELD_SIGN_IN]);
  cut(shut.lists);
  assert.deepEqual(await kept(), before, "the kept row, not built again");
  // A model key saved (a stand-in; a server with the faux model asks no provider of it): the run's row moves.
  const key = await s.api("PUT", "/settings/tool-keys/openai", { values: { OPENAI_API_KEY: "fake-test-key" } });
  assert.equal(key.status, 204, JSON.stringify(key.body));
  const again = await reads(s, runId);
  const after = await built("the run's list row is built again");
  assert.ok(after.listMark > before.listMark, `built again at a later mark: ${before.listMark}, then ${after.listMark}`);
  for (const row of again.lists) assert.deepEqual([row.title, row.error.message], [WITHHELD_TITLE, WITHHELD_SIGN_IN]);
  assert.deepEqual([after.listing.item.title, after.listing.item.error.message], [WITHHELD_TITLE, WITHHELD_SIGN_IN], "the row kept from now on");
  holdsNone({ lists: again.lists, listing: after.listing }, pointer, "Hold, then echo", "The browser died");
});

// sign-ins.test.mjs: "a workflow run of an agent with a browser sign-in serves no graph while the next server cannot read
// the sign-in", "an escalated run handed a sign-in that can't be read back has its review's reason withheld alike in its
// view and in both lists".
test("a workflow run whose hand can't be read back serves no graph (403, in the view's words) and its review's reason withheld in its view and both lists; unmarked, both are served", { timeout: 120_000 }, async (t) => {
  const s = await server(t, { agentTools: false });
  const gated = answerFlow();
  gated.schemas.In.properties.amount = { type: "number" };
  gated.root.steps.unshift({ node: "escalate", label: "too big", when: { predicate: "gte", path: "amount", n: 500 }, kind: "review", stage: "gate", summary: "needs a person" });
  assert.equal((await s.api("POST", "/agents", flowAgent("gated", gated))).status, 201);
  const runId = (await s.api("POST", "/agents/gated/runs", { input: { question: "What is six times seven?", amount: 600 } })).body.run_id;
  await follow(s.api, runId, ["completed"]);
  const reason = async () => [(await s.api("GET", `/runs/${runId}`)).body, ...(await Promise.all(["/runs", "/agents/gated/runs"].map(async (path) => (await s.api("GET", path)).body.runs.find((run) => run.run_id === runId))))].map((run) => run.review?.reason);
  const served = await reason();
  assert.ok(served.every((text) => typeof text === "string" && text !== WITHHELD_SIGN_IN), JSON.stringify(served));
  assert.equal((await s.api("GET", `/runs/${runId}/graph`)).status, 200);
  // Marked as handed a sign-in this server keeps nothing of: it can't be read back.
  await marked(s, runId, [sha("a pointer this server never kept")]);
  assert.deepEqual(await reason(), [WITHHELD_SIGN_IN, WITHHELD_SIGN_IN, WITHHELD_SIGN_IN]);
  const graph = await s.api("GET", `/runs/${runId}/graph`);
  assert.deepEqual([graph.status, graph.body.error?.code, graph.body.error?.message], [403, "forbidden", WITHHELD_SIGN_IN]);
});
