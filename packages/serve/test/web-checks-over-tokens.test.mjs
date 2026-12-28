// A web call's output is withheld whole when a held value stands split over its strings (timeline/web-calls.ts webHeld),
// a check that reads the output several times over. A server's short-lived tokens come and go while its runs work, so the
// check's answer is kept as a text's cut is (store-reads/journal.ts carryCuts). These pin that no reader can tell:
// - an output nothing was cut of is checked again for no token made after it was read, nor for one that is gone;
// - a value known only after the output was checked withholds it, in one string or split over two;
// - what one run's output was found to be says nothing of another's, and a forgotten run keeps nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { cutPasses, withheldRead, withheldWhole } from "../dist/key-refusal.js";
import { rowCutRead } from "../dist/row-cut.js";
import { cutRowsOffLoop, memoryNow, ROW_CUT_INLINE_CHARS, ROW_CUT_THREAD_CHARS, rowCutMemory, rowCutsSent } from "../dist/row-cut-pool.js";
import { webHeld } from "../dist/timeline/web-calls.js";
import { storeOn, T0 } from "./store-helpers.mjs";

const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const { timelineOverStore } = await import("../dist/store-view.js");
const { cutsKeptOf, forgetServedAnswers } = await import("../dist/store-reads/journal.js");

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
const values = randomOf(23);
const KEY = valueOf(values);
const LATER = valueOf(values);
const TOKEN = valueOf(values);
const half = (value) => [value.slice(0, 20), value.slice(20)];

/** What a search answered: `snippets` on its rows. */
const search = (...snippets) => JSON.stringify({ query: "words", results: snippets.map((snippet, at) => ({ url: `https://site.test/${at}`, title: `Page ${at}`, snippet })) });
/** What a fetch answered: `text` as its page, then the lines the tool adds. */
const page = (text, after = "") => `${JSON.stringify({ url: "https://site.test/a", title: "A page", text })}${after}`;

/** A working run in a store of its own: `say(tool, text)` writes one more call and its answer. */
async function workingRun(t) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Work." }, title: "Work", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 600_000 });
  const journal = store.journal(claim);
  const entry = async (kind, model) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ ...model, timestamp: T0 }] } });
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, await entry("pi.user", { role: "user", content: "Work." })], BACKGROUND_CONTEXT);
  let calls = 0;
  const say = async (tool, text) => {
    calls += 1;
    const args = tool === "web_search" ? { query: "words" } : { url: "https://site.test/a" };
    await commitWrites(journal, [
      await entry("pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: `c${calls}`, name: tool, arguments: args }] }),
      await entry("pi.tool-result", { role: "toolResult", toolCallId: `c${calls}`, toolName: tool, content: [{ type: "text", text }], isError: false }),
    ], BACKGROUND_CONTEXT);
  };
  return { store, say };
}

/** What the server holds: `lasting` values, and `tokens` by when each was made (undefined: not known). */
const holding = () => {
  const held = { lasting: [KEY], tokens: new Map() };
  return { ...held, deps: { serverSecrets: () => [...held.lasting, ...held.tokens.keys()], madeAt: (value) => held.tokens.get(value), sealKey: undefined } };
};

/** The run's view, its rows, and its rows with each call whole, as a page and a grader read them. */
async function read(store, deps) {
  const before = cutPasses.count;
  const view = await timelineOverStore(store, "run-1", { ...deps, origin: "https://run.test" });
  const served = { ...deps, keyEnv: () => ({}) };
  const rows = await servedTimelineRows(served, store, "run-1", BACKGROUND_CONTEXT);
  const cut = cutPasses.count - before;
  const whole = await servedTimelineRows(served, store, "run-1", BACKGROUND_CONTEXT, { calls: true });
  return { bytes: JSON.stringify([view, rows, whole]), cut, rows };
}
const readAfresh = async (store, deps) => {
  forgetServedAnswers(store, "run-1");
  return read(store, deps);
};
const withheldOf = ({ rows }) => rows.filter((row) => row.kind === "tool_result" && row.tool_result_preview === "[redacted]").length;
/** The clock's own step passes, so what is made next is made after every text read before. */
const nextMoment = () => { const now = Date.now(); while (Date.now() === now); return Date.now(); };

test("a web call's output nothing was cut of is not checked again for a token made after it was read, or one that is gone", async (t) => {
  const { store, say } = await workingRun(t);
  const { deps, tokens } = holding();
  for (let i = 0; i < 10; i++) await say(i % 2 ? "web_search" : "web_fetch", i % 2 ? search("plain words", `more words ${i}`) : page(`a page of words ${i}`, "\n\nSaved."));
  const first = await read(store, deps);
  assert.ok(first.cut >= 40, `every view of every output is read: ${first.cut}`);
  tokens.set(TOKEN, nextMoment());
  const made = await read(store, deps);
  assert.equal(made.cut, 0, "nothing is checked again");
  tokens.delete(TOKEN);
  const gone = await read(store, deps);
  assert.equal(gone.cut, 0);
  assert.deepEqual([made.bytes, gone.bytes], [first.bytes, first.bytes]);
  assert.equal((await readAfresh(store, deps)).bytes, first.bytes);
});

const [HEAD, TAIL] = half(LATER);
const STANDING = {
  "in one string": ["web_search", search(`with ${LATER} in it`)],
  "over two strings": ["web_search", search(TAIL).replace("Page 0", HEAD)],
  "over a name and its value": ["web_fetch", JSON.stringify({ url: "https://site.test/a", [HEAD]: TAIL })],
  "over the page and the line after it": ["web_fetch", `${JSON.stringify({ url: "https://site.test/a", text: HEAD })}\n${TAIL}`],
  // Seen in no reading of the output as it came, only in its strings joined.
  "over two strings with a number between": ["web_fetch", `{"title":"${HEAD}","status":200,"text":"${TAIL}"}`],
  "over two strings read back in another order": ["web_fetch", `{"text":"${TAIL}","1":"${HEAD}"}`],
};
for (const [where, [tool, text]] of Object.entries(STANDING)) {
  test(`a value known only after an output was checked is cut from it: ${where}`, async (t) => {
    // The control: under these values the check afresh answers as webHeld itself does.
    const afresh = webHeld(tool, text, (joined) => withheldWhole(joined, [KEY, LATER]));
    for (const how of ["lasting", "made before the read", "of an unknown time"]) {
      const { store, say } = await workingRun(t);
      const { deps, lasting, tokens } = holding();
      await say("web_fetch", page("plain words"));
      await say(tool, text);
      const first = await read(store, deps);
      assert.ok(first.bytes.includes(HEAD), "not held yet: it shows");
      if (how === "lasting") lasting.push(LATER);
      else tokens.set(LATER, how === "of an unknown time" ? undefined : Date.now() - 60_000);
      const held = await read(store, deps);
      assert.ok(!held.bytes.includes(LATER), `${how}: whole, it is cut`);
      if (afresh) assert.ok(!held.bytes.includes(HEAD) && !held.bytes.includes(TAIL), `${how}: neither half shows`);
      else assert.equal(where, "in one string");
      assert.equal(held.bytes, (await readAfresh(store, deps)).bytes, how);
    }
  });
}

test("an output withheld for a value split over it is checked again at every token, and shows once the value is gone", async (t) => {
  const { store, say } = await workingRun(t);
  const { deps, lasting, tokens } = holding();
  lasting.push(LATER);
  await say(...STANDING["over the page and the line after it"]);
  await say("web_fetch", page("plain words"));
  const first = await read(store, deps);
  assert.equal(withheldOf(first), 1);
  tokens.set(TOKEN, nextMoment());
  const made = await read(store, deps);
  assert.ok(made.cut > 0 && made.cut < first.cut, `that output alone is checked again: ${made.cut} of ${first.cut}`);
  assert.equal(made.bytes, first.bytes);
  lasting.pop();
  const shown = await read(store, deps);
  assert.equal(withheldOf(shown), 0);
  assert.equal(shown.bytes, (await readAfresh(store, deps)).bytes);
});

test("an output withheld for a token split over it, seen in its joined strings alone, shows once the token is gone", async (t) => {
  for (const where of ["over two strings with a number between", "over two strings read back in another order"]) {
    const { store, say } = await workingRun(t);
    const { deps, tokens } = holding();
    tokens.set(LATER, Date.now() - 60_000);
    await say(...STANDING[where]);
    assert.equal(withheldOf(await read(store, deps)), 1, where);
    tokens.delete(LATER);
    const gone = await read(store, deps);
    assert.equal(withheldOf(gone), 0, where);
    assert.equal(gone.bytes, (await readAfresh(store, deps)).bytes);
  }
});

test("an output is uncut only when every view of it is: one view that is cut has it checked again", () => {
  const plain = page("plain words");
  assert.deepEqual(rowCutRead({ how: "web", tool: "web_fetch", text: plain }, [KEY]), { made: false, whole: true });
  // In one string the value is cut in place, so nothing is withheld, and still the output is not uncut.
  assert.deepEqual(rowCutRead({ how: "web", tool: "web_fetch", text: page(`with ${KEY} in it`) }, [KEY]), { made: false, whole: false });
  const [head, tail] = half(KEY);
  assert.deepEqual(rowCutRead({ how: "web", tool: "web_fetch", text: `${JSON.stringify({ text: head })}\n${tail}` }, [KEY]), { made: true, whole: false });
  // The output as it came shows nothing of this one: a joined view alone does.
  const apart = `{"title":"${head}","status":200,"text":"${tail}"}`;
  assert.equal(withheldRead(apart, [KEY]).whole, true);
  assert.deepEqual(rowCutRead({ how: "web", tool: "web_fetch", text: apart }, [KEY]), { made: true, whole: false });
});

test("a long output is checked in the worker once, and its answer kept over a token as one made here is", async (t) => {
  const { store, say } = await workingRun(t);
  const { deps, tokens } = holding();
  const words = "a longer line of words ".repeat(Math.ceil(ROW_CUT_INLINE_CHARS / 20));
  await say("web_fetch", page(words));
  await say("web_fetch", `${JSON.stringify({ text: `${words}${half(KEY)[0]}` })}\n${half(KEY)[1]}`);
  const sent = rowCutsSent.texts;
  const first = await read(store, deps);
  assert.ok(rowCutsSent.texts > sent, "sent to the worker");
  assert.equal(withheldOf(first), 1);
  const after = rowCutsSent.texts;
  tokens.set(TOKEN, nextMoment());
  const made = await read(store, deps);
  assert.ok(rowCutsSent.texts - after < after - sent, "only the withheld one is sent again");
  assert.equal(made.bytes, first.bytes);
  assert.equal((await readAfresh(store, deps)).bytes, first.bytes);
});

test("an output longer than the thread takes is checked in a process of its own, with room for its strings beside its text", { timeout: 120_000 }, async (t) => {
  const words = "a longer line of words ".repeat(Math.ceil((2 * ROW_CUT_THREAD_CHARS) / 23));
  const [head, tail] = half(KEY);
  const asked = async (ask) => {
    let made;
    await cutRowsOffLoop([ask], [KEY], (_, cut, whole) => { made = { cut, whole }; });
    return made;
  };
  assert.deepEqual(await asked({ how: "web", tool: "web_fetch", text: page(words) }), { cut: false, whole: true });
  assert.deepEqual(await asked({ how: "web", tool: "web_fetch", text: `${JSON.stringify({ text: `${words}${head}` })}\n${tail}` }), { cut: true, whole: false });
  // Room for the text read once, and none for a web call's strings beside it: refused, to be read again.
  t.after(() => { rowCutMemory.now = memoryNow; });
  const MIB = 1024 * 1024;
  let free = 640;
  rowCutMemory.now = () => ({ limitBytes: 8192 * MIB, usedBytes: (8192 - free) * MIB });
  while (free > 0) {
    free -= 64;
    if (await asked({ how: "holds", text: words }).then(() => false, () => true)) break;
  }
  free += 64;
  await assert.rejects(asked({ how: "web", tool: "web_fetch", text: page(words) }), (error) => error.status === 503);
});

test("what is kept of a run's outputs is under that run alone, and gone once the run is forgotten", async (t) => {
  const { store, say } = await workingRun(t);
  const { deps } = holding();
  await say("web_fetch", page("plain words"));
  await read(store, deps);
  const kept = cutsKeptOf(store).kept;
  assert.ok(kept.some(({ slot }) => slot.startsWith("web\0")), "the output's check is kept");
  assert.ok(kept.every(({ set }) => set.startsWith("run-1\0")));
  forgetServedAnswers(store, "run-1");
  assert.equal(cutsKeptOf(store).texts, 0);
});

for (const seed of [1, 2, 3, 4]) {
  test(`a working run's web calls read while values come and go read as they do afresh (seed ${seed})`, { timeout: 120_000 }, async (t) => {
    const random = randomOf(seed * 6151);
    const pick = (list) => list[Math.floor(random() * list.length)];
    const { store, say: sayHere } = await workingRun(t);
    const twin = await workingRun(t);
    const say = async (...call) => { await sayHere(...call); await twin.say(...call); };
    const { deps, lasting, tokens } = holding();
    const known = [KEY];
    const shapes = [
      (v) => ["web_search", search(`with ${v} in it`, "plain")],
      (v) => ["web_search", search(half(v)[1]).replace("Page 0", half(v)[0])],
      (v) => ["web_fetch", `${JSON.stringify({ text: half(v)[0] })}\n${half(v)[1]}`],
      (v) => ["web_fetch", JSON.stringify({ [half(v)[0]]: half(v)[1] })],
      (v) => ["web_fetch", `{"title":"${half(v)[0]}","status":200,"text":"${half(v)[1]}"}`],
      (v) => ["web_fetch", `no page: ${v}`],
    ];
    let fewer = 0;
    const steps = 24;
    for (let step = 0; step < steps; step++) {
      const turn = random();
      if (turn < 0.5) await say(...(random() < 0.5 ? pick(shapes)(pick(known)) : ["web_fetch", page("a line of words ".repeat(pick([1, 40, 300])), "\n\nSaved.")]));
      else if (turn < 0.75) {
        const token = valueOf(random, pick([40, 40, 90]));
        tokens.set(token, nextMoment());
        known.push(token);
      } else if (turn < 0.88 && tokens.size) tokens.delete(pick([...tokens.keys()]));
      else if (turn < 0.96) lasting.push(pick(known));
      else if (lasting.length > 1) lasting.pop();
      const warm = await read(store, deps);
      const afresh = await readAfresh(twin.store, deps);
      assert.equal(warm.bytes, afresh.bytes, `step ${step}`);
      fewer += warm.cut < afresh.cut ? 1 : 0;
    }
    assert.ok(fewer > steps / 2, `most reads check less than one read afresh: ${fewer} of ${steps}`);
  });
}
