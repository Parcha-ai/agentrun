// A server's short-lived tokens come and go while its runs work, and each is a held value of every run's cut. A text read
// before a token was made can't hold it, so what nothing was cut of is kept under the new set (store-reads/journal.ts
// carryCuts) and only the rest is cut again. These pin that no reader can tell:
// - a run read again and again while entries arrive and values come and go reads byte for byte as one read afresh;
// - a token is cut wherever it stands, also where it was made before the text was read;
// - a lasting value saved, or a token of an unknown time, has every text cut again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { cutPasses, redactionWindow } from "../dist/key-refusal.js";
import { storeOn, T0 } from "./store-helpers.mjs";

const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const { timelineOverStore } = await import("../dist/store-view.js");
const { cutsKeptOf, forgetServedAnswers, rowCutsOnce, servedSince } = await import("../dist/store-reads/journal.js");
const { ServerSecrets } = await import("../dist/server-secrets.js");
const { CLOCK_SLACK_MS, tokenMadeAt } = await import("../dist/token-made.js");

/** The same random numbers for one seed. */
const randomOf = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
// Values in no secret's shape, so only the set they are held in cuts them.
const LETTERS = "bcdfghjkmnpqrstvwxzBCDFGHJKLMNPQRSTVWXZ23456789";
const valueOf = (random, length = 40) => Array.from({ length }, () => LETTERS[Math.floor(random() * LETTERS.length)]).join("");
const values = randomOf(11);
const KEY = valueOf(values);
const LATER = valueOf(values);
const TOKEN = valueOf(values);

/** A working run in a store of its own: `say(text)` writes one more call and its answer. */
async function workingRun(t) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Work." }, title: "Work", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 600_000 });
  const journal = store.journal(claim);
  const entry = async (kind, model) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ ...model, timestamp: T0 }] } });
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, await entry("pi.user", { role: "user", content: "Work." })], BACKGROUND_CONTEXT);
  let calls = 0;
  const say = async (text) => {
    calls += 1;
    await commitWrites(journal, [
      await entry("pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: `Step ${calls}: ${text}` }, { type: "toolCall", id: `c${calls}`, name: "bash", arguments: { command: `echo ${calls} ${text}` } }] }),
      await entry("pi.tool-result", { role: "toolResult", toolCallId: `c${calls}`, toolName: "bash", content: [{ type: "text", text: `${calls}: ${text}` }], isError: false }),
    ], BACKGROUND_CONTEXT);
  };
  return { store, say };
}

/** What the server holds: `lasting` values, and `tokens` by when each was made (undefined: not known). */
const holding = () => {
  const held = { lasting: [KEY], tokens: new Map() };
  const madeAt = (value) => held.tokens.get(value);
  return { ...held, deps: { serverSecrets: () => [...held.lasting, ...held.tokens.keys()], madeAt, sealKey: undefined } };
};

/** The run's view and rows as a page reads them, and how many texts that cut. */
async function read(store, deps) {
  const before = cutPasses.count;
  const view = await timelineOverStore(store, "run-1", { ...deps, origin: "https://run.test" });
  const rows = await servedTimelineRows({ ...deps, keyEnv: () => ({}) }, store, "run-1", BACKGROUND_CONTEXT);
  return { bytes: JSON.stringify([view, rows]), cut: cutPasses.count - before };
}
/** The same read with nothing kept from before. */
const readAfresh = async (store, deps) => {
  forgetServedAnswers(store, "run-1");
  return read(store, deps);
};
const CALLS = 12;

test("a token made after a run was read, and one that is gone, cut again only what something was cut of", async (t) => {
  const { store, say } = await workingRun(t);
  const { deps, tokens } = holding();
  for (let i = 0; i < CALLS; i++) await say(i === 3 ? `with ${KEY} in it` : "plain words");
  const first = await read(store, deps);
  assert.ok(first.cut >= 3 * CALLS, `each text is cut once: ${first.cut}`);
  tokens.set(TOKEN, Date.now() + 1);
  const made = await read(store, deps);
  assert.ok(made.cut > 0 && made.cut <= first.cut / CALLS + 1, `only the call that holds the key is cut again: ${made.cut} of ${first.cut}`);
  tokens.delete(TOKEN);
  const gone = await read(store, deps);
  assert.ok(gone.cut <= made.cut, `gone, no more than that: ${gone.cut}`);
  assert.deepEqual([made.bytes, gone.bytes], [first.bytes, first.bytes]);
  assert.equal((await readAfresh(store, deps)).bytes, first.bytes);
  t.diagnostic(`texts cut: ${first.cut} first, ${made.cut} once a token was made, ${gone.cut} once it was gone`);
});

test("tokens made one after another, each no surer than a text's first read, end up cutting it no more", (t) => {
  const minute = 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const store = {};
  store.origin = store;
  const tokens = new Map();
  const cut = () => {
    const before = cutPasses.count;
    rowCutsOnce(store, "run-1", { values: [KEY, ...tokens.keys()], madeAt: (value) => tokens.get(value) }, servedSince(store)).redact("plain words");
    return cutPasses.count - before;
  };
  assert.equal(cut(), 1);
  // A token every three minutes, each made up to five minutes before it is held, as far as the clocks can say. The first
  // may be older than the text's first read; the next is not, though it may be older than the read that cut it again.
  const cuts = [100, 101, 102].map((seed) => {
    t.mock.timers.tick(3 * minute);
    tokens.set(valueOf(randomOf(seed)), Date.now() - CLOCK_SLACK_MS);
    return cut();
  });
  assert.deepEqual(cuts, [1, 0, 0], "cut again for the first, and its first read still counts for the others");
});

test("a token that was made before a text was read is cut from it, as is one of an unknown time", async (t) => {
  for (const madeAt of [() => Date.now() - 60_000, () => undefined]) {
    const { store, say } = await workingRun(t);
    const { deps, tokens } = holding();
    for (let i = 0; i < CALLS; i++) await say(i === 5 ? `with ${TOKEN} in it` : "plain words");
    const first = await read(store, deps);
    assert.ok(first.bytes.includes(TOKEN), "not held yet: it shows");
    tokens.set(TOKEN, madeAt());
    const held = await read(store, deps);
    assert.ok(!held.bytes.includes(TOKEN), "held: it is cut");
    assert.equal(held.cut, first.cut, "every text is cut again");
    assert.equal(held.bytes, (await readAfresh(store, deps)).bytes);
  }
});

test("a lasting value saved while the run works is cut in every text on the next read, and one removed cuts all again", async (t) => {
  const { store, say } = await workingRun(t);
  const { deps, lasting, tokens } = holding();
  for (let i = 0; i < CALLS; i++) await say(i === 5 ? `with ${LATER} in it` : "plain words");
  const first = await read(store, deps);
  assert.ok(first.bytes.includes(LATER));
  // A token made in the same moment does not carry what the saved value must be cut from.
  tokens.set(TOKEN, Date.now() + 1);
  lasting.push(LATER);
  const saved = await read(store, deps);
  assert.ok(!saved.bytes.includes(LATER), "saved: cut from what was read before");
  assert.equal(saved.cut, first.cut, "every text is cut again");
  lasting.pop();
  assert.equal((await read(store, deps)).cut, first.cut, "removed: every text is cut again");
});

test("a set that reads longer previews keeps the cuts of the texts both read whole; another census keeps none", () => {
  const store = {};
  store.origin = store;
  const short = Array.from({ length: 6 }, (_, i) => `row ${i} plain words`);
  const longest = "plain words ".repeat(1_000);
  const windowOf = (...held) => redactionWindow(held);
  const double = `${TOKEN}${TOKEN}`;
  // As long as the shorter preview reads, one more (the shorter set clips it, the longer does not), and far longer.
  const edge = [windowOf(KEY), windowOf(KEY) + 1, windowOf(KEY, double) + 1].map((length, i) => `${i} ${longest}`.slice(0, length));
  const later = Date.now() + 60_000;
  const cut = (values, texts, more = {}) => {
    const before = cutPasses.count;
    const options = { values, madeAt: (value) => (value === KEY ? undefined : later), ...more };
    const { redact, holds } = rowCutsOnce(store, "run-1", options, servedSince(store));
    const other = { origin: undefined };
    other.origin = other;
    const afresh = rowCutsOnce(other, "run-1", options, servedSince(other));
    const made = texts.map((text) => [redact(text), holds(text)]);
    const count = cutPasses.count - before;
    assert.deepEqual(made, texts.map((text) => [afresh.redact(text), afresh.holds(text)]));
    return count;
  };
  const all = [...short, ...edge, longest];
  assert.equal(cut([KEY], all), 2 * all.length);
  assert.equal(cut([KEY, TOKEN], all), 0, "a token as long as the key: kept");
  // The whole-text checks and the previews of the short texts and of the first edge are kept: three previews are not.
  assert.equal(cut([KEY, double], all), 3, "a longer one reads more of a long text: its preview is cut again");
  assert.equal(cut([KEY], all), 3, "and so when it is gone");
  assert.equal(cut([KEY], all, { censusDigest: "a".repeat(64) }), 2 * all.length, "another census: cut again");
});

test("a run forgotten between two sets carries nothing, and what is carried is counted once", () => {
  const store = {};
  store.origin = store;
  const later = Date.now() + 60_000;
  const cutter = (values, since = servedSince(store)) => rowCutsOnce(store, "run-1", { values, madeAt: (value) => (value === KEY ? undefined : later) }, since);
  for (let i = 0; i < 5; i++) cutter([KEY]).redact(`row ${i} plain words`);
  const one = cutsKeptOf(store);
  cutter([KEY, TOKEN]).redact("row 0 plain words");
  const two = cutsKeptOf(store);
  assert.deepEqual([two.texts, two.sets], [one.texts, 1], "each text is kept once, under the set read last");
  const since = servedSince(store);
  forgetServedAnswers(store, "run-1");
  cutter([KEY], since).redact("row 0 plain words");
  assert.deepEqual([cutsKeptOf(store).texts, cutsKeptOf(store).bytes], [0, 0]);
});

// Each way a held value may stand in what a run writes.
const FORMS = [
  (value) => value,
  (value) => Buffer.from(value).toString("base64"),
  (value) => Buffer.from(value).toString("hex"),
  (value) => value.replace(/(.{7})/g, "$1\n"),
  (value) => [...value].map((unit) => `%${unit.charCodeAt(0).toString(16)}`).join(""),
  (value) => JSON.stringify({ a: value.slice(0, 20), b: value.slice(20) }),
];

for (const seed of [1, 2, 3, 4, 5, 6]) {
  test(`a working run read while entries arrive and values come and go reads as one read afresh (seed ${seed})`, async (t) => {
    const random = randomOf(seed * 7919);
    const pick = (list) => list[Math.floor(random() * list.length)];
    // The same run twice: one read over and over, the other forgotten before each read.
    const { store, say: sayHere } = await workingRun(t);
    const twin = await workingRun(t);
    const say = async (text) => { await sayHere(text); await twin.say(text); };
    const { deps, lasting, tokens } = holding();
    // Every value there is by now: a run can write only what was made.
    const known = [KEY];
    let carried = 0;
    let kept = 0;
    for (let step = 0; step < 30; step++) {
      const turn = random();
      if (turn < 0.5) await say(random() < 0.4 ? `${pick(["plain words", "x".repeat(2_600)])} ${pick(FORMS)(pick(known))} end` : `${pick(["plain words", "a longer line of words ".repeat(150)])}`);
      else if (turn < 0.75) {
        const token = valueOf(random, pick([40, 40, 90]));
        // The clock's own step passes, so the token is made after every text read before.
        const now = Date.now();
        while (Date.now() === now);
        tokens.set(token, Date.now());
        known.push(token);
      } else if (turn < 0.9 && tokens.size) tokens.delete(pick([...tokens.keys()]));
      else if (turn < 0.96) lasting.push(pick(known));
      else if (lasting.length > 1) lasting.pop();
      const warm = await read(store, deps);
      const again = await read(store, deps);
      assert.equal(again.bytes, warm.bytes);
      const afresh = await readAfresh(twin.store, deps);
      assert.equal(warm.bytes, afresh.bytes, `step ${step}`);
      kept += 1;
      carried += warm.cut < afresh.cut ? 1 : 0;
    }
    assert.ok(carried > kept / 2, `most reads cut less than one read afresh: ${carried} of ${kept}`);
  });
}

test("a GitHub token's time is an hour before its expiry, less the clocks' slack, and unknown where that can't be said", () => {
  const now = T0;
  const hour = 60 * 60_000;
  const INSTALLATION = `ghs_${TOKEN}`;
  assert.equal(tokenMadeAt(INSTALLATION, now + hour, now), now - CLOCK_SLACK_MS);
  // A person's token lives longer than an hour, so its last hour says nothing of when it was made.
  for (const other of [`ghu_${TOKEN}`, `gho_${TOKEN}`, `ghp_${TOKEN}`, TOKEN]) assert.equal(tokenMadeAt(other, now + hour, now), undefined);
  assert.equal(tokenMadeAt(INSTALLATION, now + hour / 2, now), now - hour / 2 - CLOCK_SLACK_MS, "one handed on half an hour old");
  assert.equal(tokenMadeAt(INSTALLATION, now + 8 * hour, now), undefined, "one that lasts longer than GitHub's hour");
  assert.equal(tokenMadeAt(INSTALLATION, Number.NaN, now), undefined);
  assert.equal(tokenMadeAt("ghs_short-token", now + hour, now), undefined);
});

test("ServerSecrets says when a value was made only for a source that knows, the earliest where two do", () => {
  const secrets = new ServerSecrets();
  secrets.add("keys", () => [KEY]);
  secrets.add("tokens", () => [TOKEN], { passing: true, madeAt: (value) => (value === TOKEN ? 200 : undefined) });
  assert.deepEqual([secrets.madeAt(KEY), secrets.madeAt(TOKEN)], [undefined, 200]);
  secrets.add("others", () => [TOKEN], { passing: true, madeAt: (value) => (value === TOKEN ? 100 : undefined) });
  assert.equal(secrets.madeAt(TOKEN), 100);
  secrets.add("others", () => [TOKEN], { passing: true });
  assert.equal(secrets.madeAt(TOKEN), 200);
});
