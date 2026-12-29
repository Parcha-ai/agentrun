// An ended run's kept answers (kept-answers.ts) while the server's short-lived tokens come and go: a token made after an
// answer's reads can't be in it, so it stays kept; every other change of the secrets builds it again. These pin that no
// reader can tell a kept answer from one built afresh:
// - a value that becomes a secret late is cut from what was kept before it, wherever it stands;
// - a value split over two strings, or over a turn that was kept and one that came after, reads as in one whole build;
// - what is kept is of one run, is served only after that request's own access check, and is within its bound.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { end, seedRun, served, workOf } from "./read-work.mjs";
import { storeOn } from "./store-helpers.mjs";

const { KeptAnswers, keptBudget } = await import("../dist/kept-answers.js");
const { ServerSecrets } = await import("../dist/server-secrets.js");
const { forgetServed } = await import("../dist/store-view.js");
const { CLOCK_SLACK_MS } = await import("../dist/token-made.js");
const { DECISION_COUNT_DOC } = await import("../dist/workflow/decisions.js");

const READS = ["", "/timeline", "/timeline?calls=whole", "/usage", "/trace"];
// The trace shows no text of a call, so a value in one is looked for in the others.
const TEXTS = READS.slice(0, 3);
const NOTHING = { journals: 0, renders: 0 };
// In no secret's shape, so only the set they are held in cuts them: made here, never a key.
const LETTERS = "bcdfghjkmnpqrstvwxzBCDFGHJKLMNPQRSTVWXZ23456789";
const valueOf = (length = 40) => Array.from(randomBytes(length), (byte) => LETTERS[byte % LETTERS.length]).join("");
const later = () => Date.now() + 60_000;

/** Tokens and lasting values held beside the server's own; a token by when it was made (undefined: not known). */
function holding(t) {
  const held = { lasting: [], tokens: new Map() };
  const { values, passingValues, madeAt } = ServerSecrets.prototype;
  t.mock.method(ServerSecrets.prototype, "values", function () { return [...values.call(this), ...held.lasting, ...held.tokens.keys()]; });
  t.mock.method(ServerSecrets.prototype, "passingValues", function () { return [...passingValues.call(this), ...held.tokens.keys()]; });
  t.mock.method(ServerSecrets.prototype, "madeAt", function (value) { return held.tokens.has(value) ? held.tokens.get(value) : madeAt.call(this, value); });
  return held;
}
const get = async (api, path) => {
  const answer = await api("GET", path);
  assert.equal(answer.status, 200, `GET ${path}: ${answer.status} ${JSON.stringify(answer.body).slice(0, 400)}`);
  return JSON.stringify(answer.body);
};
const all = async (api, id) => {
  const out = [];
  for (const read of READS) out.push(await get(api, `/runs/${id}${read}`));
  return out;
};
// The server's own handle of its store, which what it keeps is kept by.
let handle;
const { read } = KeptAnswers.prototype;
KeptAnswers.prototype.read = function (...args) {
  handle = this.sources.store;
  return read.apply(this, args);
};
/** Each answer as a build with nothing kept of the run gives it. */
const afresh = async (api, store, id) => {
  forgetServed(handle, id);
  let answers;
  const { journals } = await workOf(store, async () => (answers = await all(api, id)));
  assert.ok(journals > 0, "built from the journal");
  return answers;
};
/** The answers, and that not one of them was built. */
async function kept(api, store, id, why) {
  let answers;
  assert.deepEqual(await workOf(store, async () => (answers = await all(api, id))), NOTHING, why);
  return answers;
}

test("tokens made after an ended run was read, and tokens gone since, build none of its answers again", async (t) => {
  const held = holding(t);
  const old = valueOf();
  held.tokens.set(old, Date.now() - 3_600_000);
  const { api, store } = await served(t, { runner: false });
  const id = await seedRun(store, "run-kept", { pairs: 20 });
  const first = await all(api, id);
  for (let n = 0; n < 5; n++) {
    held.tokens.set(valueOf(), later());
    assert.deepEqual(await kept(api, store, id, "a token made"), first);
  }
  held.tokens.delete(old);
  assert.deepEqual(await kept(api, store, id, "a token gone"), first);
  assert.deepEqual(await afresh(api, store, id), first, "byte for byte as built afresh");
});

test("a value that becomes a secret late is cut from what was kept before, and the cut answers are kept again", async (t) => {
  for (const [what, hold] of [
    ["a token made before the answer was read", (held, value) => held.tokens.set(value, Date.now() - 60_000)],
    ["a token whose time is not known", (held, value) => held.tokens.set(value, undefined)],
    ["a lasting value saved", (held, value) => held.lasting.push(value)],
  ]) {
    await t.test(what, async (t) => {
      const held = holding(t);
      const value = valueOf();
      const { api, store } = await served(t, { runner: false });
      const id = await seedRun(store, "run-kept", { pairs: 20, answer: `It answered as ${value}.` });
      const before = await all(api, id);
      for (const [at, read] of TEXTS.entries()) assert.ok(before[at].includes(value), `${read}: not held yet`);
      hold(held, value);
      const cut = await all(api, id);
      for (const [at, read] of READS.entries()) assert.ok(!cut[at].includes(value), `${read || "the run"}: cut`);
      assert.deepEqual(await kept(api, store, id, "kept once cut"), cut);
      assert.deepEqual(await afresh(api, store, id), cut);
      // A token made in the same moment as such a value saved does not carry the answer past it.
      const next = valueOf();
      held.tokens.set(valueOf(), later());
      held.lasting.push(next);
      const { journals } = await workOf(store, () => get(api, `/runs/${id}`));
      assert.ok(journals > 0, "a lasting value saved builds again whatever token came with it");
    });
  }
});

test("a token gone from an answer something was cut of, and a token longer than every value held, build again", async (t) => {
  const held = holding(t);
  const value = valueOf();
  held.tokens.set(value, Date.now() - 60_000);
  const { api, store } = await served(t, { runner: false });
  const id = await seedRun(store, "run-kept", { answer: `It answered as ${value}.` });
  const cut = await all(api, id);
  assert.ok(cut[0].includes("[redacted]"));
  held.tokens.delete(value);
  const shown = await all(api, id);
  assert.ok(shown[0].includes(value), "as a read with nothing kept shows it");
  assert.deepEqual(await afresh(api, store, id), shown);
  held.tokens.set(valueOf(4_000), later());
  const { journals } = await workOf(store, () => get(api, `/runs/${id}`));
  assert.ok(journals > 0, "a longer value reads longer previews");
});

/** One more turn of the ended run `id`, as a round that says `text` after a web call that answered `found`. */
async function goOn(store, id, text, found) {
  const { summary } = await store.runs.get(id);
  const steer = await store.runs.reopen(id, { kind: "steer", body: { text: "Again.", message_id: `m-${randomBytes(4).toString("hex")}` } });
  const claim = await store.claim(id, "runner-b", { leaseMs: 600_000 });
  const journal = store.journal(claim);
  const at = Date.UTC(2026, 0, 2);
  const entry = async (kind, message) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ ...message, timestamp: at }] } });
  const call = `w-${randomBytes(4).toString("hex")}`;
  await commitWrites(journal, [
    await entry("pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: call, name: "web_search", arguments: { query: "one" } }], usage: { cost: { total: 0 } } }),
    await entry("pi.tool-result", { role: "toolResult", toolCallId: call, toolName: "web_search", content: [{ type: "text", text: JSON.stringify(found) }], isError: false }),
    await entry("pi.assistant", { role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage: { cost: { total: 0 } } }),
  ], BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary, costUsd: 0.01, endedAt: at + 1_000 }, { take: [steer.id] });
}

test("a value split over a seam reads as in one whole build: over two strings of a web answer, and over a kept turn and the next", async (t) => {
  const held = holding(t);
  const [value, web] = [valueOf(), valueOf()];
  const { api, store } = await served(t, { runner: false });
  const id = await seedRun(store, "run-kept", { answer: `The first half is ${value.slice(0, 20)}` });
  await all(api, id);
  held.tokens.set(valueOf(), later());
  await kept(api, store, id, "kept with the first half in it");
  await goOn(store, id, `${value.slice(20)} is the second, and whole it is ${value}.`, { results: [{ title: web.slice(0, 20), text: web.slice(20) }] });
  const before = await all(api, id);
  assert.ok(before[1].includes(value.slice(20)) && before[2].includes(web.slice(20)), "both turns show, nothing held yet");
  held.tokens.set(value, Date.now() - 60_000);
  held.tokens.set(web, Date.now() - 60_000);
  const cut = await all(api, id);
  for (const [at, read] of READS.entries()) {
    assert.ok(!cut[at].includes(value), `${read || "the run"}: cut where it stands whole`);
    assert.ok(!cut[at].includes(web.slice(20)), `${read || "the run"}: a web answer that holds it in two strings is withheld whole`);
  }
  assert.deepEqual(await afresh(api, store, id), cut, "byte for byte as built at once");
});

test("a kept answer is no one's leave to read it: a purged run is 410 after tokens moved, a run at work is built at every read", async (t) => {
  const held = holding(t);
  const { api, store } = await served(t, { runner: false });
  const [id, on] = [await seedRun(store, "run-kept"), await seedRun(store, "run-goes-on")];
  await all(api, id);
  await all(api, on);
  held.tokens.set(valueOf(), later());
  assert.equal((await api("DELETE", `/runs/${id}`)).status, 204);
  for (const read of ["", "/timeline", "/trace"]) {
    const answer = await api("GET", `/runs/${id}${read}`);
    assert.deepEqual([answer.status, answer.body.error?.code], [410, "purged"], read);
  }
  await store.runs.reopen(on, { kind: "steer", body: { text: "Again.", message_id: "m-1" } });
  const { journals } = await workOf(store, () => get(api, `/runs/${on}/trace`));
  assert.ok(journals > 0);
});

test("another workspace is told there is no such run, its trace too, before and after tokens moved", async (t) => {
  const held = holding(t);
  const { serve } = await import("./support.mjs");
  const token = randomBytes(24).toString("hex");
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token }], workspaceTokens: ["v2"] });
  const send = async (workspace, method, path, body) => {
    const res = await fetch(`${server.url}/v2${path}`, { method, headers: { authorization: `Bearer ${token}`, "agentrun-workspace": workspace, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
  const made = await send("org:one", "POST", "/agents", { definition: { version: 1, name: "One", instructions: "Answer.", skills: [], tools: [] } });
  const run = await send("org:one", "POST", `/agents/${made.body.agent_id}/runs`, { input: { content: "Hello." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = await end(server.store, run.body.run_id);
  for (let n = 0; n < 2; n++) {
    for (const read of READS) {
      assert.equal((await send("org:one", "GET", `/runs/${id}${read}`)).status, 200, read);
      const other = await send("org:two", "GET", `/runs/${id}${read}`);
      assert.deepEqual([other.status, other.body.error?.code], [404, "not_found"], read);
    }
    held.tokens.set(valueOf(), later());
  }
});

test("a trace whose decision receipts could not be read is answered, and not kept", async (t) => {
  const { api, store } = await served(t, { runner: false });
  const id = await seedRun(store, "run-kept");
  const path = `/runs/${id}/trace`;
  const proto = Object.getPrototypeOf(store);
  const { readJournal } = proto;
  let failed = 0;
  // Known by what it asks for: a trace's reads overlap, so none of them has a number of its own.
  proto.readJournal = function (...args) {
    const reads = readJournal.apply(this, args);
    if (args[0] !== id) return reads;
    const { findDocument } = reads;
    reads.findDocument = async function (address, ...rest) {
      if (address.kind === DECISION_COUNT_DOC) {
        failed++;
        throw new Error("the store went away");
      }
      return findDocument.call(this, address, ...rest);
    };
    return reads;
  };
  try {
    await get(api, path);
  } finally {
    proto.readJournal = readJournal;
  }
  assert.ok(failed > 0, "the receipts were asked for");
  assert.ok((await workOf(store, () => get(api, path))).journals > 0, "built again");
  assert.deepEqual(await workOf(store, () => get(api, path)), NOTHING, "and kept once whole");
});

/** Kept answers over a store of one run, its secrets as `held` has them. */
async function alone(t) {
  const { store } = await storeOn(t);
  await seedRun(store, "run-0", { pairs: 0 });
  const held = { lasting: [valueOf()], tokens: new Map() };
  const answers = new KeptAnswers({ store, serverSecrets: () => [...held.lasting, ...held.tokens.keys()], madeAt: (value) => held.tokens.get(value) }, (sources) => sources);
  const built = async (during = () => {}) => {
    let made = false;
    await answers.read("run-0", "run", async () => {
      made = true;
      during();
      return { body: "plain words", final: true };
    });
    return made;
  };
  return { held, answers, built };
}

test("tokens made one after another, each no surer than an answer's first read, end up building it no more", async (t) => {
  const { held, built } = await alone(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  assert.equal(await built(), true);
  const again = [];
  for (let n = 0; n < 4; n++) {
    t.mock.timers.tick(3 * 60_000);
    held.tokens.set(valueOf(), Date.now() - CLOCK_SLACK_MS);
    again.push(await built());
  }
  assert.deepEqual(again, [true, false, false, false], "built again for the first; what it was read from still counts for the others");
});

test("an answer built while the secrets changed is not kept, and the tokens beside one count toward its bound", async (t) => {
  const { held, answers, built } = await alone(t);
  await built(() => held.tokens.set(valueOf(), Date.now() + 1));
  assert.equal(answers.bytes, 0);
  await built();
  const one = answers.bytes;
  assert.ok(one > 0);
  answers.forget("run-0");
  assert.equal(answers.bytes, 0);
  const most = keptBudget.bytes;
  t.after(() => (keptBudget.bytes = most));
  for (let n = 0; n < 100; n++) held.tokens.set(valueOf(), Date.now() - 60_000);
  await built();
  assert.ok(answers.bytes >= one + 100 * 32, `${answers.bytes} against ${one}: each token's digest counts`);
  answers.forget("run-0");
  keptBudget.bytes = 4 * one;
  assert.deepEqual([await built(), await built(), answers.bytes], [true, true, 0], "past a run's share: not kept");
});
