// A run's listing keeps the digest of the server's secrets it was cut of (store-view.ts listingOverStore), and a list
// serves it as built only while the server holds the same set (builtOfNow, listedItem); under any other set it is built
// or cut again. So two sets that differ must never share a digest: not two values that differ only in a lone UTF-16
// surrogate (one replacement character as UTF-8), and not one value holding a NUL against the two it would join.
import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { builtOfNow, keptFactory, listedItem, listingOverStore } = await import("../dist/store-view.js");
const { runListRoutes } = await import("../dist/routes/run-list.js");
const { ServerSecrets } = await import("../dist/server-secrets.js");

// Values of 24 characters in no secret's shape, made at runtime.
const KEY = ["Zq8V", "bN3x", "LmT6", "pR2w", "Yk9H", "sD4f"].join("");
const LATER = ["Wt5N", "hQ2c", "Jr8M", "vX3e", "Pd6K", "gB7s"].join("");
const ORIGIN = "http://127.0.0.1:7340";

/** A run titled `title` in a fresh store, and its listing built while the server held `held`, `passing` of them short-lived. */
async function listedUnder(t, title, held, passing) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Say it." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: title }, title, place: { mode: "runner" } } });
  return listingOverStore(store, "run-1", { origin: ORIGIN, serverSecrets: () => held, ...(passing ? { passingSecrets: () => passing } : {}) });
}

const cases = [
  // A lone surrogate shows as a box at most and the views drop it, so the first set reads as KEY and already cuts the
  // other's value: its digest still differs, and the listing is still built again under the other set.
  { why: "two values that differ only in a lone surrogate", built: [`${KEY}\ud800`], now: [`${KEY}\ud801`], shown: `${KEY}\ud801`, cutByBoth: true },
  { why: "two reversed pairs (a low surrogate before a high)", built: [`${KEY}\udc00\ud800`], now: [`${KEY}\udfff\udbff`], shown: `${KEY}\udfff\udbff`, cutByBoth: true },
  // The two values sorted and joined by a NUL, as one value: the old digest's own input for the pair.
  { why: "one value holding a NUL against the two it joins", built: [[KEY, LATER].sort().join("\0")], now: [KEY, LATER], shown: KEY },
];

for (const { why, built, now, shown, cutByBoth = false } of cases) {
  test(`a listing cut of one set is cut again under another: ${why}`, async (t) => {
    const listing = await listedUnder(t, `say ${shown} now`, built);
    if (cutByBoth) assert.ok(!String(listing.item.title).includes(KEY), "built under the first set, which reads as the same value, the title is cut");
    else assert.ok(String(listing.item.title).includes(shown), "built under the first set, which does not hold it, the title shows it");
    assert.equal(builtOfNow(listing, built), true, "under the set it was cut of, it is current");
    assert.equal(builtOfNow(listing, [...built, ...built].reverse()), true, "the same set in another order, a value twice: the same digest");
    const item = listedItem(listing, ORIGIN, null, now);
    assert.ok(!JSON.stringify(item).includes(JSON.stringify(shown).slice(1, -1)), `the list never serves ${JSON.stringify(shown)} as cut under the other set: ${JSON.stringify(item.title)}`);
    assert.equal(builtOfNow(listing, now), false, "under the other set it is built again");
  });
}

// A server's short-lived secrets (ServerSecrets.passingValues: the GitHub tokens it mints or is given for its runs) are cut
// like the rest, but are no part of the digest: a listing built before one was made cannot hold it.
const TOKEN = ["Hx3J", "mV7c", "Tn2Z", "wK5r", "Fb8Q", "yL4d"].join("");

test("a short-lived secret made or gone leaves a listing current, and a lasting one saved since does not", async (t) => {
  const before = await listedUnder(t, "say hello", [KEY], []);
  assert.equal(builtOfNow(before, [KEY, TOKEN], [TOKEN]), true, "a token made since: the listing is current");
  const during = await listedUnder(t, "say hello", [KEY, TOKEN], [TOKEN]);
  assert.equal(during.cut, before.cut, "built while the token was held, the digest is the same");
  assert.equal(builtOfNow(during, [KEY], []), true, "the token gone: the listing is current");
  assert.equal(builtOfNow(before, [KEY, LATER, TOKEN], [TOKEN]), false, "a lasting secret saved since: it is built again");
  assert.equal(builtOfNow(before, [TOKEN], [TOKEN]), false, "a lasting secret gone: it is built again");
  assert.equal(before.cut, (await listedUnder(t, "say hello", [KEY])).cut, "with no short-lived secret the digest is what a server without them wrote");
});

test("a listing built while a short-lived secret is held is cut of it", async (t) => {
  const listing = await listedUnder(t, `say ${TOKEN} now`, [KEY, TOKEN], [TOKEN]);
  assert.ok(!JSON.stringify(listing).includes(TOKEN), "neither its item nor what it keeps for the Agent Factory holds the token");
});

test("a list never serves a short-lived secret a current listing was built without knowing", async (t) => {
  const listing = await listedUnder(t, `say ${TOKEN} now`, [KEY], []);
  assert.ok(String(listing.item.title).includes(TOKEN), "built before the server held it, the title shows it");
  assert.equal(builtOfNow(listing, [KEY, TOKEN], [TOKEN]), true);
  const item = listedItem(listing, ORIGIN, null, [KEY, TOKEN], [TOKEN]);
  assert.ok(!JSON.stringify(item).includes(TOKEN), "served, it is cut");
  assert.ok(String(item.title).startsWith("say "), "and only it");
  const marked = { ...listing, factory: { ...listing.factory, activity: { ...listing.factory.activity, note: TOKEN } } };
  assert.ok(!JSON.stringify(keptFactory(marked, [KEY, TOKEN], [TOKEN])).includes(TOKEN), "what it keeps for the Agent Factory is cut too");
});

test("served under other lasting secrets, a listing is cut of those and of the short-lived ones", async (t) => {
  const listing = await listedUnder(t, `say ${LATER} and ${TOKEN}`, [KEY], []);
  const shown = JSON.stringify(listedItem(listing, ORIGIN, null, [KEY, LATER, TOKEN], [TOKEN]));
  assert.ok(!shown.includes(LATER) && !shown.includes(TOKEN), shown);
});

test("ServerSecrets says which of its values are short-lived, by their source", () => {
  const secrets = new ServerSecrets();
  let tokens = [];
  secrets.add("keys", () => [KEY]);
  secrets.add("tokens", () => tokens, { passing: true });
  assert.deepEqual([secrets.values(), secrets.passingValues()], [[KEY], []]);
  tokens = [TOKEN];
  assert.deepEqual([secrets.values(), secrets.passingValues()], [[KEY, TOKEN], [TOKEN]]);
  secrets.add("tokens", () => tokens);
  assert.deepEqual([secrets.values(), secrets.passingValues()], [[KEY, TOKEN], []], "added again without it, the source lasts");
});

test("a token made between two lists builds no run again, in the plain, status-filtered and scoped lists; a lasting secret builds each once", async (t) => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Say it." } });
  const ids = ["run-1", "run-2", "run-3"];
  for (const id of ids) await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Hi." }, title: `say ${TOKEN}`, place: { mode: "runner" } } });
  const lasting = [KEY];
  const tokens = [];
  const deps = { origin: ORIGIN, serverSecrets: () => [...lasting, ...tokens], passingSecrets: () => [...tokens] };
  const { createLister } = await import("../dist/run-listing.js");
  const lister = createLister(store, () => deps, { idleMs: Infinity, log: () => {} });
  t.after(() => lister.stop());
  const built = [];
  const routes = runListRoutes({
    store, ctx: undefined, viewDepsFor: () => deps, serverSecrets: deps.serverSecrets,
    lister: { recent: lister.recent, build: (id, ...rest) => { built.push(id); return lister.build(id, ...rest); } },
    scopeOf: () => ({}), needAgent: async () => {}, linkOrigin: () => ORIGIN, runCut: async () => ({ values: [] }),
  });
  const list = async (query) => {
    let body;
    await routes.listAllRuns({}, { writeHead() {}, end(text) { body = JSON.parse(text); } }, new URL(`${ORIGIN}/v2/runs?${query}`));
    assert.deepEqual(body.runs.map((run) => run.run_id).sort(), ids, `${query} lists every run`);
    assert.equal(JSON.stringify(body).includes(TOKEN), tokens.length === 0, `${query}: a token is shown only by a server that never held it`);
    return built.splice(0).sort();
  };
  const queries = ["limit=20", "status=queued", "scope=active"];
  await list("limit=20");
  for (const query of queries) assert.deepEqual(await list(query), [], `${query}: every listing is current`);
  tokens.push(TOKEN);
  for (const query of queries) assert.deepEqual(await list(query), [], `${query}: a token made builds nothing again`);
  tokens.pop();
  for (const query of queries) assert.deepEqual(await list(query), [], `${query}: a token gone builds nothing again`);
  for (const [i, query] of queries.entries()) {
    lasting.push(`${LATER}${i}`);
    assert.deepEqual(await list(query), ids, `${query}: a lasting secret builds each run again`);
    assert.deepEqual(await list(query), [], `${query}: once`);
  }
});
