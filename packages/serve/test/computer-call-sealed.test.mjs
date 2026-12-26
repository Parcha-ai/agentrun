// A computer call that names `sealed_as` (computer-channel.ts): its params stand sealed in the store, bound to its run, its
// method and that name; what does not open is refused, a server with no key writes nothing, and a row whose runner was
// lost settles with the next claim and holds nothing then. The call through a live run is computer-held.test.mjs's.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { callComputer, callIssues, COMPUTER_CALL, openedCall, SEALED_AS_MAX } from "../dist/computer-channel.js";
import { queued, storeOn } from "./store-helpers.mjs";
import { until } from "./runner-support.mjs";

const KEY = randomBytes(32);
const CALL = { method: "exec.run", params: { argv: ["sh", "-c", "a made-up line"] }, sealed_as: "file-1/3" };
const rowsOf = async (store) => (await store.commands("run-1", 0)).filter((row) => row.kind === COMPUTER_CALL);

/** A run some runner holds, with `call` sent on it and its answer still waited for. */
async function sent(t, call = CALL) {
  const { store, clock } = await storeOn(t);
  await queued(store, "run-1");
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 1_000 });
  const answer = callComputer(store, "run-1", call, { sealKey: KEY, pollMs: 10, takeMs: 20_000 }).then((value) => ({ value }), (error) => ({ error }));
  await until(async () => (await rowsOf(store)).length === 1, "the call's row");
  return { store, clock, claim, answer, row: (await rowsOf(store))[0] };
}

test("a sealed call's row holds none of its params, and opens for its runner as the call it was", async (t) => {
  const { store, claim, answer, row } = await sent(t);
  assert.doesNotMatch(JSON.stringify(row), /made-up|argv/);
  for (const plain of ["made-up", "a made-up line"]) assert.equal(Buffer.from(row.body.params.sealed, "base64").includes(plain), false);
  assert.deepEqual(JSON.parse(openedCall("run-1", row, KEY).body.params), CALL.params);
  await store.take(claim, row.id, "refused", "enough");
  assert.equal((await answer).error.code, "computer_not_live");
});

test("sealed params in the place of another call's, of another run or method, or under another key, are refused", async (t) => {
  const { store, claim, answer, row } = await sent(t);
  const { params } = row.body;
  const as = (body) => ({ ...row, body: { ...row.body, ...body } });
  const refused = { refused: "The call's sealed params did not open, so the call was not run." };
  assert.deepEqual(openedCall("run-1", as({ params: { ...params, sealed_as: "file-1/4" } }), KEY), refused, "another call");
  assert.deepEqual(openedCall("run-1", as({ method: "files.write" }), KEY), refused, "another method");
  assert.deepEqual(openedCall("run-2", row, KEY), refused, "another run");
  assert.deepEqual(openedCall("run-1", row, randomBytes(32)), refused, "another key");
  assert.deepEqual(openedCall("run-1", row, undefined), refused, "no key");
  assert.deepEqual(openedCall("run-1", as({ params: { sealed_as: params.sealed_as } }), KEY), refused, "nothing sealed");
  await store.take(claim, row.id, "refused", "enough");
  await answer;
});

test("a server with no seal key refuses the call and writes no row; a call that names nothing is stored as before", async (t) => {
  const { store } = await storeOn(t);
  await queued(store, "run-1");
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  await assert.rejects(callComputer(store, "run-1", CALL, { pollMs: 10 }), (error) => error.code === "unavailable" && !/made-up/.test(error.message));
  assert.deepEqual(await rowsOf(store), []);
  const answer = callComputer(store, "run-1", { method: "ping", params: {} }, { pollMs: 10 }).catch(() => undefined);
  await until(async () => (await rowsOf(store)).length === 1, "the plain row");
  const [plain] = await rowsOf(store);
  assert.equal(plain.body.params, "{}");
  assert.equal(openedCall("run-1", plain, undefined), plain, "handed on as it is");
  await store.take(claim, plain.id, "refused", "enough");
  await answer;
});

test("a call whose runner was lost before it answered is settled by the run's next claim, and its row holds nothing of it then", async (t) => {
  const { store, clock, answer, row } = await sent(t);
  clock.now += 1_001; // the lost runner's claim lapses
  const next = await store.claim("run-1", "runner-b", { leaseMs: 30_000 });
  assert.ok(next, "another runner has the run");
  assert.doesNotMatch(JSON.stringify(await rowsOf(store)), /made-up/, "while nobody holds it");
  await store.take(next, row.id, "refused", "the runner that had it was lost");
  assert.match((await answer).error.message, /was lost/);
  assert.deepEqual((await rowsOf(store))[0].body, { method: "exec.run", answers: false });
});

test("sealed_as is a text of 1 to its most printable ASCII characters, so that its row can be read as JSON", () => {
  const said = (sealed_as) => callIssues({ method: "ping", sealed_as }).map((one) => one.field);
  assert.deepEqual([said("a"), said("a".repeat(SEALED_AS_MAX))], [[], []]);
  for (const wrong of ["", "a".repeat(SEALED_AS_MAX + 1), "a b", "a\n", "a\u0000b", "a\ud800", "é", 3, null]) assert.deepEqual(said(wrong), ["sealed_as"], JSON.stringify(wrong));
});
