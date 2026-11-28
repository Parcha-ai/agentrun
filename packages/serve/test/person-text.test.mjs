// The one cut of a person's words on every read (person-text.ts): the scrubber's cut mode after the run's held-value cut.
// A text a cap cut holds back the word the cap split, which may be a key's head no rule reads as one; each text is cut
// once per held set and reading, and a purge or a purge's overtaken read keeps none of it; a run list built before this
// cut is built again. Every value is synthetic, made fresh.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { clip } from "@parcha/agentrun-web";
import { forgetPersonText, PERSON_CUT, personClean, personRows, personScrubs, personText } from "../dist/person-text.js";
import { CAPS } from "../dist/timeline/index.js";
import { builtOfNow, listingOverStore } from "../dist/store-view.js";
import { storeOn } from "./store-helpers.mjs";

const stripe = () => `sk_live_${randomBytes(12).toString("hex")}`;
/** A store as the cut reads one: its origin alone (the memo's key, servedSince's). */
const storeLike = () => ({ origin: {} });
/** Whether `text` holds any 8 characters of `value` past its first `from`. */
const holdsPiece = (text, value, from = 0) => {
  for (let i = from; i + 8 <= value.length; i++) if (text.includes(value.slice(i, i + 8))) return true;
  return false;
};

test("a title its cap cut inside a key: the split word is held back, its mark kept, the words before it stay", async () => {
  const key = stripe();
  // The cap (80, its last character the ellipsis) ends inside the key: "sk_live_" and some of its hex, too few for its rule.
  const words = "word ".repeat(12);
  const title = clip(`${words}${key} and more after it`, 80);
  assert.ok(title.endsWith("…") && title.includes(key.slice(0, 16)) && !title.includes(key), title);
  const shown = await personText(storeLike(), "run-1", title, { held: [], flattened: true, capped: "…" }, 0);
  assert.equal(shown, `${words}…`);
  assert.ok(!holdsPiece(shown, key, 8), shown);
});

test("a message row its cap cut inside a key: the row's text holds back the split word; an uncapped row's last word stays", async () => {
  const key = stripe();
  const head = `${"a ".repeat(989)} `;
  const capped = `${head}${key.slice(0, 18)}...`;
  assert.equal(capped.length, CAPS.text);
  const rows = [
    { id: "m1", kind: "user_message", summary: "short words", text: capped },
    { id: "m2", kind: "user_message", summary: "ends with a word", text: "ends with a word" },
  ];
  const [cut, whole] = await personRows(storeLike(), "run-1", rows, [], 0);
  assert.equal(cut.text, `${head}...`);
  assert.equal(whole, rows[1], "a row the scrubber cuts nothing of is served as it was");
});

test("only a person's message rows are cut; every other row is served as it was, the same row", async () => {
  const key = stripe();
  const rows = [
    { id: "m1", kind: "user_message", summary: `pay with ${key} now`, text: `pay with ${key} now` },
    { id: "a1", kind: "tool_call", summary: "a call", text: "its words" },
  ];
  const [own, other] = await personRows(storeLike(), "run-1", rows, [], 0);
  assert.ok(!own.text.includes(key) && !own.summary.includes(key), JSON.stringify(own));
  assert.match(own.text, /^pay with \[redacted:[a-z0-9-]+\] now$/);
  assert.equal(other, rows[1]);
});

test("a scrub that fails closed (a held value its cut can't take: split by a zero-width space) shows [redacted] in the text's place", async () => {
  const held = `held${randomBytes(8).toString("hex")}`;
  const split = `${held.slice(0, 10)}\u200b${held.slice(10)}`;
  assert.equal(await personText(storeLike(), "run-1", `say ${split} now`, { held: [held] }, 0), "[redacted]");
});

test("the cut is a person's words' alone: a row of any other kind keeps the rules it was served by (a home path's user name stays), the same row", async () => {
  const rows = [
    { id: "m1", kind: "user_message", summary: "read /home/alice/notes.txt", text: "read /home/alice/notes.txt" },
    { id: "a1", kind: "tool_call", summary: "read /home/alice/notes.txt", text: "read /home/alice/notes.txt" },
  ];
  const [own, other] = await personRows(storeLike(), "run-1", rows, [], 0);
  assert.equal(own.text, "read /home/<user>/notes.txt", "a person's words are cut as the export cuts them");
  assert.equal(other, rows[1]);
});

test("a map label not cut by the held values yet (heldFirst): the held value reads [redacted] first, then the scrubber cuts a key", async () => {
  const held = `held-${randomBytes(10).toString("hex")}`;
  const key = stripe();
  const shown = await personText(storeLike(), "run-1", `use ${held} and ${key}`, { held: [held], heldFirst: true }, 0);
  assert.match(shown, /^use \[redacted\] and \[redacted:[a-z0-9-]+\]$/, shown);
});

test("a text is cut once per held set and reading: read again it is not scrubbed again; another held set, a purge's forget, or a read a purge overtook scrubs it again", async () => {
  const store = storeLike();
  const text = `pay with ${stripe()} now`;
  const at = personScrubs.count;
  const first = await personText(store, "run-1", text, { held: [] }, 0);
  assert.equal(personScrubs.count, at + 1);
  assert.equal(await personText(store, "run-1", text, { held: [] }, 0), first);
  assert.equal(personScrubs.count, at + 1, "read again: kept");
  await personText(store, "run-1", text, { held: ["another-held-value-0123"] }, 0);
  assert.equal(personScrubs.count, at + 2, "another held set: cut again");
  await personText(store, "run-1", text, { held: [], flattened: true }, 0);
  assert.equal(personScrubs.count, at + 3, "read as one line: cut again");
  assert.equal(forgetPersonText(store, "run-1"), true);
  assert.equal(forgetPersonText(store, "run-1"), false, "nothing kept once forgotten");
  await personText(store, "run-1", text, { held: [] }, 0);
  assert.equal(personScrubs.count, at + 4, "forgotten: cut again");
  // A read begun before a purge (its `since` behind the store's count) keeps nothing.
  const other = storeLike();
  await personText(other, "run-2", text, { held: [] }, -1);
  await personText(other, "run-2", text, { held: [] }, -1);
  assert.equal(personScrubs.count, at + 6, "a read a purge overtook keeps nothing");
  assert.equal(forgetPersonText(other, "run-2"), false);
});

test("an input is served only when the scrubber cuts nothing of it: a key in a value or in a property name is caught", async () => {
  const key = stripe();
  const store = storeLike();
  assert.equal(await personClean(store, "run-1", { content: "plain words", n: 3, list: ["more words"] }, [], 0), true);
  assert.equal(await personClean(store, "run-1", { content: "plain", list: [`pay ${key}`] }, [], 0), false);
  assert.equal(await personClean(store, "run-1", { [`STRIPE_KEY=${key}`]: "x" }, [], 0), false);
  const held = `held-${randomBytes(10).toString("hex")}`;
  assert.equal(await personClean(store, "run-1", { content: `see ${held}` }, [held], 0), false, "a held value the run's cut missed");
});

test("a run list built under another cut (before a person's words were scrubbed) is built again; one built under this cut is current", async (t) => {
  const { store } = await storeOn(t);
  const key = stripe();
  const title = `pay with ${key} now`;
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Say it." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: title }, title, place: { mode: "runner" } } });
  const listing = await listingOverStore(store, "run-1", { origin: "http://127.0.0.1:7340", serverSecrets: () => [] });
  assert.ok(!String(listing.item.title).includes(key), listing.item.title);
  assert.match(String(listing.item.title), /^pay with \[redacted:[a-z0-9-]+\] now$/);
  assert.equal(builtOfNow(listing, []), true);
  // The digest a listing kept before this cut: the held set's alone.
  const before = createHash("sha256").update(JSON.stringify([])).digest("hex");
  assert.equal(builtOfNow({ ...listing, cut: before }, []), false, "built before this cut: built again");
  assert.match(PERSON_CUT, /^[0-9a-f]{64}$/);
  // A title its cap cut inside a key (runs-over-store.ts clip at RUN_TITLE_CHARS) holds back the split word.
  const words = "word ".repeat(12);
  const clipped = clip(`${words}${key} and more after it`, 80);
  await store.runs.create({ id: "run-2", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "m" }, title: clipped, place: { mode: "runner" } } });
  const capped = await listingOverStore(store, "run-2", { origin: "http://127.0.0.1:7340", serverSecrets: () => [] });
  assert.equal(capped.item.title, `${words}…`);
});
