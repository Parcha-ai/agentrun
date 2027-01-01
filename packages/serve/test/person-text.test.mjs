// What the scrubber cuts of what a person said is held for the run's reads (person-text.ts): the person's texts are the
// run's input (every string and name in it), its title and every message sent to it after; each value the scrubber cuts
// of them is held, but a personal one (a home path's user name) and one too short to hold; a scrub that fails holds
// nothing in its place (the run's cut is not read), and one whose cut would still hold a find holds its finds and the
// whole text. An imported session's later messages are read from its journal. They are scrubbed once per run and text
// set, and a purge, or a purge a read overlapped, keeps none of them. A title its cap cut holds back the head of
// a held value the cap split; a run list built before this cut is built again. Every value is synthetic, made fresh.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { ROOT_CONVERSATION_ID, UserEntry } from "@earendil-works/pi-durable";
import { clip } from "@parcha/agentrun-web/server";
import { forgetPersonText, importedTexts, PERSON_CUT, personClean, personHeldBudget, personKept, personSaid, personSaidBy, personScrubs, personTexts, saidOf, titleHeadHeld } from "../dist/person-text.js";
import { forgetServedAnswers, servedSince } from "../dist/store-reads/journal.js";
import { runCutValues } from "../dist/run-cut.js";
import { SCRUB_RULES, ScrubOverBudget } from "../dist/secret-cut.js";
import { builtOfNow, listingOverStore, pageCut } from "../dist/store-view.js";
import { storeOn } from "./store-helpers.mjs";

const stripe = () => `sk_live_${randomBytes(12).toString("hex")}`;
const password = () => `pw-${randomBytes(6).toString("hex")}-fake`;
/** A store as the cut keys one: its origin and its runs. */
const storeLike = () => ({ origin: {}, runs: {} });
/** A home path a person may type, made at runtime: the scrubber cuts its user name, a personal cut. */
const HOME_PATH = ["", "home", "someone-else", "notes.txt"].join("/");

test("a person's texts: the input's strings and names, the input whole as JSON, the title, and each later message's text, own words and declined call's reason; none too short to hold a value (a name like `content`)", () => {
  const launch = { input: { content: "the first message here", files: ["a long file name.txt"], [`a long name of a field`]: 3 }, title: "the run's own title" };
  const commands = [
    { body: { text: "a follow-up message", said: "the person's own words" } },
    { body: { approval: "call-1", note: "not on a weekday, please" } },
    { body: { approval: "call-2" } },
    { body: { text: "short" } },
  ];
  assert.deepEqual(personTexts(launch, commands), [
    "the first message here", "a long file name.txt", "a long name of a field", JSON.stringify(launch.input), "the run's own title",
    "a follow-up message", "the person's own words", "not on a weekday, please",
  ]);
});

test("what is held of a person's texts: each value the scrubber cuts, never a personal cut, and the same set again reads none again", async () => {
  const key = stripe();
  const pw = password();
  const store = storeLike();
  const at = personScrubs.count;
  const texts = [`STRIPE_KEY=${key} and then`, `password: ${pw} Hold on.`, `read ${HOME_PATH} now`, "connect with PGPASSWORD=ab12cd psql"];
  const held = await personSaid(store, "run-1", texts, servedSince(store));
  assert.deepEqual([...held].sort(), [key, pw].sort(), "a short value (ab12cd) the scrubber cuts is none held");
  assert.equal(personScrubs.count, at + 4);
  assert.deepEqual(await personSaid(store, "run-1", texts, servedSince(store)), held);
  assert.equal(personScrubs.count, at + 4, "read again: kept");
  await personSaid(store, "run-1", [...texts, `and the next: ${stripe()}`], servedSince(store));
  assert.equal(personScrubs.count, at + 5, "another message: that one read");
  assert.equal(forgetPersonText(store, "run-1"), true);
  assert.equal(forgetPersonText(store, "run-1"), false, "nothing kept once forgotten");
  await personSaid(store, "run-1", texts, servedSince(store));
  assert.equal(personScrubs.count, at + 9, "forgotten: read again");
});

test("a run's person words known by their signature (its messages' count and last id) are neither gathered nor digested again until it moves, a forget or a purge a read overlapped keeps none", async () => {
  const key = stripe();
  const store = storeLike();
  let gathered = 0;
  const texts = [`STRIPE_KEY=${key} and then`];
  const of = (list) => () => {
    gathered++;
    return list;
  };
  const at = personScrubs.count;
  assert.deepEqual(await personSaidBy(store, "run-1", "1 0 0", of(texts), servedSince(store)), [key]);
  assert.equal(gathered, 1);
  assert.deepEqual(await personSaidBy(store, "run-1", "1 0 0", of(texts), servedSince(store)), [key]);
  assert.equal(gathered, 1, "same signature: the texts are not gathered");
  const next = stripe();
  const moved = [...texts, `and the next: ${next}`];
  assert.deepEqual([...(await personSaidBy(store, "run-1", "1 1 7", of(moved), servedSince(store)))].sort(), [key, next].sort());
  assert.equal(gathered, 2, "a message added: gathered again");
  assert.equal(personScrubs.count, at + 2, "only the new message scrubbed");
  assert.equal(forgetPersonText(store, "run-1"), true);
  await personSaidBy(store, "run-1", "1 1 7", of(moved), servedSince(store));
  assert.equal(gathered, 3, "forgotten: gathered again under the same signature");
  const since = servedSince(store);
  forgetServedAnswers(store, "another-run");
  await personSaidBy(store, "run-2", "1 0 0", of(texts), since);
  await personSaidBy(store, "run-2", "1 0 0", of(texts), servedSince(store));
  assert.equal(gathered, 5, "a read a purge overtook keeps nothing under its signature");
});

test("an imported session's later messages are a person's words: each user entry's text, none of the model's, none too short", async () => {
  const user = (content) => ({ kind: "pi.user", model: [{ role: "user", content }] });
  const entries = [
    user([{ type: "text", text: "the first prompt here" }]),
    { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "the model's own answer" }] }] },
    user("a later message, as a string"),
    user([{ type: "text", text: "short" }, { type: "image", data: "" }, { type: "text", text: "and a second part here" }]),
  ];
  assert.deepEqual(importedTexts(entries), ["the first prompt here", "a later message, as a string", "and a second part here"]);
  // Read once per run and text set: an import's journal is written once, so a kept set reads it no more.
  const store = storeLike();
  let reads = 0;
  const key = stripe();
  const imported = async () => (reads++, [`STRIPE_KEY=${key} and then`]);
  assert.deepEqual(await personSaid(store, "imp-1", ["the first prompt here"], servedSince(store), imported), [key]);
  assert.deepEqual(await personSaid(store, "imp-1", ["the first prompt here"], servedSince(store), imported), [key]);
  assert.equal(reads, 1);
});

test("a scrub that throws holds nothing in place of its finds: one past its time budget is thrown on, any other as ScrubFailed in words that never quote the text; a blocked count holds its finds and the whole text", async () => {
  const key = stripe();
  const text = `pay with ${key} now`;
  await assert.rejects(saidOf(text, async () => { throw new ScrubOverBudget(); }), { name: "ScrubOverBudget" });
  await assert.rejects(saidOf(text, async () => { throw new Error(`a rule threw on ${text}`); }), (error) => error.name === "ScrubFailed" && !error.message.includes(key));
  assert.deepEqual(await saidOf(text, async () => ({ cuts: [], blocked: true })), [text], "blocked with nothing found: the whole text");
  const at = text.indexOf(key);
  assert.deepEqual(await saidOf(text, async () => ({ cuts: [{ kind: "stripe", start: at, end: at + key.length }], blocked: true })), [key, text], "blocked: what it found, and the whole text");
  assert.deepEqual(await saidOf(text, async () => ({ cuts: [], blocked: false })), [], "nothing cut, nothing held");
});

test("an input's value under a secret's name is held: the input is read whole as JSON too, names beside values", async () => {
  const value = `Copper9Lumen${randomBytes(4).toString("hex")}`;
  const store = storeLike();
  const texts = personTexts({ input: { question: "Say it back:", password: value } }, []);
  assert.deepEqual(await personSaid(store, "run-1", texts, servedSince(store)), [value]);
});

test("a colon's value of letters alone, a hump in it, that one sentence mark ends is held without its mark: the review's `password: CopperLumen! then log in` and each mark", async () => {
  assert.deepEqual([...(await saidOf("password: CopperLumen! then log in"))], ["CopperLumen"]);
  const word = () => [...randomBytes(6)].map((b, i) => String.fromCharCode((i === 0 ? 65 : 97) + (b % 26))).join("");
  for (const mark of ["!", "?", ".", ","]) {
    const value = `${word()}${word()}`;
    assert.deepEqual([...(await saidOf(`password: ${value}${mark} then log in`))], [value], mark);
  }
  assert.deepEqual([...(await saidOf("password: required! Please try again"))], [], "a word with no hump is prose's");
});

test("a value the scrubber cuts with an escape in it is held as typed and as JSON reads it: an answer that says it decoded is cut too", async () => {
  const value = `Copper9"Lumen${randomBytes(4).toString("hex")}`;
  const typed = JSON.stringify(value).slice(1, -1);
  const held = await saidOf(`My config is ${JSON.stringify({ password: value })} here.`);
  assert.deepEqual([...held].sort(), [typed, value].sort());
});

test("a run's messages are scrubbed once each: n messages, read after each, are n scrubs, never one per message per read", async () => {
  const store = storeLike();
  const at = personScrubs.count;
  const texts = [];
  for (let n = 1; n <= 6; n++) {
    texts.push(`message ${n}: STRIPE_KEY=${stripe()} now`);
    await personSaid(store, "run-1", [...texts], servedSince(store));
  }
  assert.equal(personScrubs.count, at + 6);
});

test("a run with a large input keeps no copy of its text: each text is kept by its SHA-256, and what is kept costs the held values, not the text", async () => {
  const store = storeLike();
  const key = stripe();
  const large = `${"plain words about the task, nothing secret in them. ".repeat(4096)}STRIPE_KEY=${key} and done.`;
  const small = "a short follow-up with nothing secret";
  const held = await personSaid(store, "run-1", [large, small], servedSince(store));
  assert.ok(held.includes(key), JSON.stringify(held));
  const kept = personKept(store, "run-1");
  const digests = [...kept.byText.keys()];
  assert.deepEqual(digests.sort(), [large, small].map((text) => createHash("sha256").update(text).digest("hex")).sort(), "keyed by each text's SHA-256");
  assert.ok(!digests.includes(large) && !digests.includes(small), "no text is a key");
  assert.ok(kept.bytes < large.length / 100, `kept ${kept.bytes} bytes of a ${large.length}-character text`);
});

test("past the byte budget a store keeps the newest runs: the oldest is dropped first, and its next read scrubs again", async (t) => {
  t.after(() => personHeldBudget());
  const store = storeLike();
  const textOf = () => `STRIPE_KEY=${stripe()} and STRIPE_KEY=${stripe()} today`;
  const first = [textOf()];
  await personSaid(store, "run-1", first, servedSince(store));
  const one = personKept(store, "run-1").bytes;
  personHeldBudget(one + one / 2);
  await personSaid(store, "run-2", [textOf()], servedSince(store));
  assert.equal(personKept(store, "run-1"), undefined, "the oldest run is dropped past the budget");
  assert.ok(personKept(store, "run-2"), "the newest is kept");
  const at = personScrubs.count;
  await personSaid(store, "run-1", first, servedSince(store));
  assert.equal(personScrubs.count, at + 1, "the dropped run's text is scrubbed again");
  assert.equal(personKept(store, "run-2"), undefined, "and keeping it again drops the next oldest");
});

test("a read a purge overlapped keeps nothing of what it held", async () => {
  const store = storeLike();
  const texts = [`STRIPE_KEY=${stripe()} and then`];
  const at = personScrubs.count;
  const pending = personSaid(store, "run-1", texts, servedSince(store));
  forgetServedAnswers(store, "another-run");
  assert.equal((await pending).length, 1);
  await personSaid(store, "run-1", texts, servedSince(store));
  assert.equal(personScrubs.count, at + 2, "the overlapped read kept nothing");
  assert.equal(forgetPersonText(store, "run-1"), true, "the read after it keeps what it held");
});

test("an input is clean only when the scrubber cuts nothing of it, a personal cut and a property name among it; read once per input", async () => {
  const store = storeLike();
  assert.equal(await personClean(store, "run-1", { content: "plain words", n: 3, list: ["more words"] }, servedSince(store)), true);
  assert.equal(await personClean(store, "run-2", { content: "plain", list: [`pay ${stripe()}`] }, servedSince(store)), false);
  assert.equal(await personClean(store, "run-3", { [`STRIPE_KEY=${stripe()}`]: "x" }, servedSince(store)), false);
  assert.equal(await personClean(store, "run-4", { content: `read ${HOME_PATH} now` }, servedSince(store)), false, "a cut the reads never hold");
  assert.equal(await personClean(store, "run-5", { password: "ab12cd" }, servedSince(store)), false, "a value under a secret's name, read whole");
  const at = personScrubs.count;
  assert.equal(await personClean(store, "run-1", { content: "plain words", n: 3, list: ["more words"] }, servedSince(store)), true);
  assert.equal(personScrubs.count, at, "read again: kept");
});

test("a title its cap cut inside a held value holds back the value's head, its mark kept; an uncut title, or one whose end heads no held value, is as it is", () => {
  const key = stripe();
  const words = "word ".repeat(12);
  const title = clip(`${words}${key} and more after it`, 80);
  assert.ok(title.endsWith("…") && title.includes(key.slice(0, 16)) && !title.includes(key), title);
  assert.equal(titleHeadHeld(title, true, [key]), `${words}…`);
  assert.equal(titleHeadHeld(title, false, [key]), title, "not cut by the cap");
  assert.equal(titleHeadHeld(title, true, [stripe()]), title, "no held value starts there");
  assert.equal(titleHeadHeld(`${words}word-…`, true, ["word-of-a-key-0123"]), `${words}…`, "four characters or more of a head are held back");
  assert.equal(titleHeadHeld(`${words}wo…`, true, ["word-of-a-key-0123"]), `${words}wo…`, "fewer are no value's");
});

test("a run list built before a person's words were held is built again; under this cut its title is cut, a head its cap split held back", async (t) => {
  const { store } = await storeOn(t);
  const key = stripe();
  const title = `pay with ${key} now`;
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Say it." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: title }, title, place: { mode: "runner" } } });
  const deps = { origin: "http://127.0.0.1:7340", serverSecrets: () => [] };
  const listing = await listingOverStore(store, "run-1", deps);
  assert.equal(listing.item.title, "pay with [redacted] now");
  assert.equal(builtOfNow(listing, pageCut([])), true);
  // The digest a listing kept before this cut: the server's secrets' alone.
  const before = createHash("sha256").update(JSON.stringify([])).digest("hex");
  assert.equal(builtOfNow({ ...listing, cut: before }, pageCut([])), false, "built before this cut: built again");
  assert.match(PERSON_CUT, /^[0-9a-f]{64}$/);
  // A listing kept under the person cut before scrub failures failed closed (version 2): its title may hold what that
  // cut's fallback missed, so it is built again.
  const personCut2 = createHash("sha256").update(`2\n${SCRUB_RULES.map((rule) => rule.id).join("\n")}`).digest("hex");
  const underCut2 = createHash("sha256").update(JSON.stringify([])).update(`\0${personCut2}`).digest("hex");
  assert.equal(builtOfNow({ ...listing, cut: underCut2 }, pageCut([])), false, "built under the person cut before: built again");
  const words = "word ".repeat(12);
  const message = `${words}${key} and more after it`;
  await store.runs.create({ id: "run-2", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message }, title: clip(message, 80), place: { mode: "runner" } } });
  assert.equal((await listingOverStore(store, "run-2", deps)).item.title, `${words}…`);
});

test("an imported run's person message that lands in its journal alone, no message command, is held on the next read of its cut", async (t) => {
  const { store } = await storeOn(t);
  const later = stripe();
  const at = Date.now();
  const n = Number(ROOT_CONVERSATION_ID);
  const user = (id, text) => ({ type: "entry", value: { id, conversationId: ROOT_CONVERSATION_ID, kind: UserEntry.kind, model: [{ role: "user", content: [{ type: "text", text }], timestamp: at }] } });
  const answer = (id, text) => ({ type: "entry", value: { id, conversationId: ROOT_CONVERSATION_ID, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, timestamp: at }] } });
  const first = [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }, user(n + 1, "Look at the notes, please."), answer(n + 2, "Read them.")];
  await store.agents.create({ id: "agent-1", name: "Imported" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  const imported = (id, transcript) => store.importRun({
    id, agentId: "agent-1", revisionId: "rev-1", importedFrom: { source: "claude-code", session: `synthetic-${id}` },
    launch: { body: { input: { content: "Look at the notes, please." }, title: "Look at the notes", place: { mode: "runner" } } },
    state: "ended", summary: "Done.", startedAt: at, endedAt: at, transcript: [transcript],
  });
  await imported("imp-1", first);
  // The same run's journal once a person's message landed in it alone: imp-2's, read as imp-1's. No command was written.
  await imported("imp-2", [...first, user(n + 3, `and then use STRIPE_KEY=${later} for it`), answer(n + 4, "Done.")]);
  const deps = { serverSecrets: () => [], sealKey: undefined };
  const before = await runCutValues(deps, store, "imp-1");
  assert.ok(before !== "unreadable" && !before.values.includes(later));
  const readJournal = (runId, ...rest) => store.readJournal(runId === "imp-1" ? "imp-2" : runId, ...rest);
  const grown = new Proxy(store, { get: (target, name) => (name === "readJournal" ? readJournal : typeof target[name] === "function" ? target[name].bind(target) : target[name]) });
  const after = await runCutValues(deps, grown, "imp-1");
  assert.ok(after !== "unreadable" && after.values.includes(later), "the journal's new message is held on the next read");
});

test("a run's cut read while a purge lands between reading the person's words and scrubbing them keeps nothing of what it held", async (t) => {
  const { store } = await storeOn(t);
  const key = stripe();
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Say it." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: `pay with ${key} now` }, title: "Pay", place: { mode: "runner" } } });
  // The same store, its messages read as another run is purged: the purge overtakes this read.
  const overtaken = Object.create(store, { commands: { value: async (...args) => (forgetServedAnswers(store, "another-run"), store.commands(...args)) } });
  const cut = await runCutValues({ serverSecrets: () => [], sealKey: undefined }, overtaken, "run-1");
  assert.ok(cut.values.includes(key), "the read holds the person's value");
  assert.equal(forgetPersonText(store, "run-1"), false, "and keeps none of it");
  await runCutValues({ serverSecrets: () => [], sealKey: undefined }, store, "run-1");
  assert.equal(forgetPersonText(store, "run-1"), true, "a read no purge overtook keeps it");
});
