// The check of a synced folder's modes and links for held values (workspace/held-files.ts heldFolderStore): every path and
// link target is read before the list is written, and the event loop is given back while a long one is.
import assert from "node:assert/strict";
import { test } from "node:test";
import { heldRedactorOf } from "../dist/runner/redact.js";
import { heldFolderStore, HELD_PATH_WORDS } from "../dist/workspace/held-files.js";

const FIRST = "not-a-secret-canary-first-0001";
const LATER = "not-a-secret-canary-later-0002";
const LONG = 50_000;
/** `count` paths as a package folder's are, each with a mode, then `more`. */
const modesOf = (count, more = {}) => ({ ...Object.fromEntries(Array.from({ length: count }, (_, n) => [`node_modules/package-${n % 900}/dist/esm/internal/module-${n}.js`, 0o755])), ...more });

/** `asked`: how often the redactor was asked for its values, which each path that is read does. */
function folder() {
  const wrote = [];
  const redact = heldRedactorOf([FIRST], []);
  let asked = 0;
  const counted = Object.assign((text) => redact(text), { heldValues: () => (asked++, redact.heldValues()) });
  return { wrote, redact, asked: () => asked, store: heldFolderStore({ meta: async (meta) => (wrote.push(meta), { ok: true, value: undefined }) }, counted) };
}
const refused = (got) => assert.deepEqual([got.ok, got.error?.code, got.error?.message], [false, "refused", HELD_PATH_WORDS]);

test("a list of 50,000 paths: a timer beside its check keeps its turns, and the list is written whole", { timeout: 120_000 }, async (t) => {
  const { store, wrote, asked } = folder();
  let [last, longest, turns] = [performance.now(), 0, 0];
  const timer = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    turns += 1;
  }, 5);
  const meta = { modes: modesOf(LONG), links: {} };
  last = performance.now();
  const began = last;
  const got = await store.meta(meta);
  const tookMs = performance.now() - began;
  clearInterval(timer);
  t.diagnostic(`${Math.round(tookMs)} ms, ${turns} turns, the longest wait ${Math.round(longest)} ms`);
  assert.equal(got.ok, true);
  assert.deepEqual(wrote, [meta]);
  assert.ok(turns > tookMs / 200, `${turns} turns in ${tookMs} ms`);
  assert.ok(longest < 500 && longest < tookMs / 2, `the longest wait ${longest} ms of ${tookMs}`);
  const first = asked();
  assert.ok(first >= LONG, `each path is read: ${first} asks`);
  assert.equal((await store.meta({ modes: { ...meta.modes, "one-more.txt": 0o644 }, links: {} })).ok, true);
  const next = asked() - first;
  t.diagnostic(`${first} asks for the first list, ${next} for the next`);
  assert.ok(next > 0 && next < 100, `paths read before are not read again: ${next} asks after ${first}`);
});

test("a held value in the last path, a link's path or a link's target of a long list is refused, and nothing is written", { timeout: 120_000 }, async () => {
  const { store, wrote } = folder();
  refused(await store.meta({ modes: modesOf(5_000, { [`z/${FIRST}.txt`]: 0o644 }), links: {} }));
  refused(await store.meta({ modes: modesOf(5_000), links: { [`z/${FIRST}`]: "a" } }));
  refused(await store.meta({ modes: modesOf(5_000), links: { "z/link": `../${FIRST}` } }));
  assert.deepEqual(wrote, []);
});

test("a value held after a list was let through is found in one of its paths; one held while a list is read, in a path read already", { timeout: 120_000 }, async () => {
  const between = folder();
  const meta = { modes: { [`a/${LATER}.txt`]: 0o644, ...modesOf(5_000) }, links: {} };
  assert.equal((await between.store.meta(meta)).ok, true);
  between.redact.hold([LATER]);
  refused(await between.store.meta(meta));
  assert.equal(between.wrote.length, 1);

  const during = folder();
  const got = during.store.meta({ modes: { [`a/${LATER}.txt`]: 0o644, ...modesOf(LONG) }, links: {} });
  // The first turn the loop has back: the first path was read by then.
  await new Promise((resolve) => setImmediate(resolve));
  during.redact.hold([LATER]);
  refused(await got);
  assert.deepEqual(during.wrote, []);
});
