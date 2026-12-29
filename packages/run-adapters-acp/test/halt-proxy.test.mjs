// A halt the adapter's model proxy gives: the agent is ended before the run is halted, while the take of its session is
// still being written. The turn's end stays the halt's reason all the while, never that the agent's process went.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { fakeEvents, fakeRecipe, openSession, scratch, stateOf, transcript, until } from "./helpers.mjs";

const REASON = "model_key_spent: this key's budget is spent";

/** A session on a proxy-billed fake whose proxy hands back its `halt`, on a writer whose appends take `slow.ms`, `then`
 *  told of each append. */
async function proxied(t, fake) {
  const at = {};
  const slow = { ms: 0, then: () => {} };
  const store = memorySessionStore();
  const own = await store.open("s1");
  const writer = { ...own, append: async (records) => {
    slow.then(records);
    if (slow.ms) await new Promise((resolve) => setTimeout(resolve, slow.ms));
    return own.append(records);
  } };
  const recipe = fakeRecipe(scratch(), fake, { billing: { kind: "proxy" } });
  const opened = await openSession(t, recipe, { store, writer, options: { proxy: async (drive) => ((at.halt = drive.halt), { env: {}, close: async () => {} }) } });
  return { ...opened, recipe, slow, halt: () => at.halt(new Error(REASON)) };
}

const ends = (events) => events.filter((event) => event.type === "turn_end");
const turns = async (store) => (await transcript(store)).filter((entry) => entry.type === "turn");

async function haltedAtHang(t, fake) {
  const at = await proxied(t, fake);
  await at.session.send("go");
  const outcome = at.session.turnEnd();
  await until(() => fakeEvents(at.recipe).some((event) => event.type === "hang"), "the agent to hang");
  at.slow.ms = 750;
  at.halt();
  assert.deepEqual(await outcome, { status: "failed", error: REASON }, "the halt's own reason");
  assert.deepEqual(ends(at.events).map((event) => event.status), ["failed"]);
  assert.deepEqual((await turns(at.store)).filter((turn) => /agent|exit/i.test(turn.error ?? "")), [], "no turn says the agent went");
  assert.equal(fakeEvents(at.recipe).filter((event) => event.type === "start").length, 1, "no agent is started again");
  return at;
}

test("a halt with a prompt in flight and a slow write ends the turn in the halt's reason", { timeout: 60_000 }, async (t) => {
  await haltedAtHang(t, { script: [{ hang: true }] });
});

test("a halt while the session is being opened, with a slow write, ends the turn in the halt's reason", { timeout: 60_000 }, async (t) => {
  await haltedAtHang(t, { hangNew: true, script: [] });
});

test("a halt that lands as the turn's end is written still halts the drive before it ends", { timeout: 60_000 }, async (t) => {
  const at = await proxied(t, { script: [{ say: "done" }] });
  let halted = false;
  at.slow.then = (records) => {
    if (halted || !JSON.stringify(records).includes('"type":"turn"')) return;
    halted = true;
    at.slow.ms = 750;
    at.halt();
  };
  await at.session.send("go");
  assert.deepEqual(await at.session.turnEnd(), { status: "failed", error: REASON });
  assert.equal(halted, true);
  assert.deepEqual(ends(at.events).map((event) => event.status), ["failed"]);
});

test("a halt in a later turn of the same process records that turn's session, in the halt's reason", { timeout: 60_000 }, async (t) => {
  const at = await proxied(t, { script: [{ say: "one" }, { hang: true }] });
  await at.session.send("go");
  assert.equal((await at.session.turnEnd()).status, "completed");
  await at.session.send("and on");
  const outcome = at.session.turnEnd();
  await until(() => fakeEvents(at.recipe).some((event) => event.type === "hang"), "the agent to hang");
  const before = (await stateOf(at.store)).effectOrder.length;
  const unwritten = [];
  at.slow.then = (records) => unwritten.push(records);
  at.halt();
  assert.deepEqual(await outcome, { status: "failed", error: REASON }, "the halt's own reason");
  assert.ok((await stateOf(at.store)).effectOrder.length > before, "the halted turn's session is recorded");
  assert.equal(unwritten.length > 0, true);
});
