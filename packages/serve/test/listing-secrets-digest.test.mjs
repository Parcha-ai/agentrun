// A run's listing keeps the digest of the server's secrets it was cut of (store-view.ts listingOverStore), and a list
// serves it as built only while the server holds the same set (builtOfNow, listedItem); under any other set it is built
// or cut again. So two sets that differ must never share a digest: not two values that differ only in a lone UTF-16
// surrogate (one replacement character as UTF-8), and not one value holding a NUL against the two it would join.
import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { builtOfNow, keptFactory, listedItem, listingOverStore, pageCut } = await import("../dist/store-view.js");
const { runListRoutes } = await import("../dist/routes/run-list.js");
const { ServerSecrets } = await import("../dist/server-secrets.js");
const { derivations } = await import("../dist/redact/secrets.js");
const { redactedAnswer, redactedOutput } = await import("../dist/key-refusal.js");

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
    assert.equal(builtOfNow(listing, pageCut(built)), true, "under the set it was cut of, it is current");
    assert.equal(builtOfNow(listing, pageCut([...built, ...built].reverse())), true, "the same set in another order, a value twice: the same digest");
    const item = listedItem(listing, ORIGIN, null, pageCut(now));
    assert.ok(!JSON.stringify(item).includes(JSON.stringify(shown).slice(1, -1)), `the list never serves ${JSON.stringify(shown)} as cut under the other set: ${JSON.stringify(item.title)}`);
    assert.equal(builtOfNow(listing, pageCut(now)), false, "under the other set it is built again");
  });
}

// A server's short-lived secrets (ServerSecrets.passingValues: the GitHub tokens it mints or is given for its runs) are cut
// like the rest, but are no part of the digest: a listing built before one was made cannot hold it.
const TOKEN = ["Hx3J", "mV7c", "Tn2Z", "wK5r", "Fb8Q", "yL4d"].join("");

test("a short-lived secret made or gone leaves a listing current, and a lasting one saved since does not", async (t) => {
  const before = await listedUnder(t, "say hello", [KEY], []);
  assert.equal(builtOfNow(before, pageCut([KEY, TOKEN], [TOKEN])), true, "a token made since: the listing is current");
  const during = await listedUnder(t, "say hello", [KEY, TOKEN], [TOKEN]);
  assert.equal(during.cut, before.cut, "built while the token was held, the digest is the same");
  assert.equal(builtOfNow(during, pageCut([KEY], [])), true, "the token gone: the listing is current");
  assert.equal(builtOfNow(before, pageCut([KEY, LATER, TOKEN], [TOKEN])), false, "a lasting secret saved since: it is built again");
  assert.equal(builtOfNow(before, pageCut([TOKEN], [TOKEN])), false, "a lasting secret gone: it is built again");
  assert.equal(before.cut, (await listedUnder(t, "say hello", [KEY])).cut, "with no short-lived secret the digest is what a server without them wrote");
});

test("a listing built while a short-lived secret is held is cut of it", async (t) => {
  const listing = await listedUnder(t, `say ${TOKEN} now`, [KEY, TOKEN], [TOKEN]);
  assert.ok(!JSON.stringify(listing).includes(TOKEN), "neither its item nor what it keeps for the Agent Factory holds the token");
});

test("a list never serves a short-lived secret a current listing was built without knowing", async (t) => {
  const listing = await listedUnder(t, `say ${TOKEN} now`, [KEY], []);
  assert.ok(String(listing.item.title).includes(TOKEN), "built before the server held it, the title shows it");
  assert.equal(builtOfNow(listing, pageCut([KEY, TOKEN], [TOKEN])), true);
  const item = listedItem(listing, ORIGIN, null, pageCut([KEY, TOKEN], [TOKEN]));
  assert.ok(!JSON.stringify(item).includes(TOKEN), "served, it is cut");
  assert.ok(String(item.title).startsWith("say "), "and only it");
  const marked = { ...listing, factory: { ...listing.factory, activity: { ...listing.factory.activity, note: TOKEN } } };
  assert.ok(!JSON.stringify(keptFactory(marked, pageCut([KEY, TOKEN], [TOKEN]))).includes(TOKEN), "what it keeps for the Agent Factory is cut too");
});

test("served under other lasting secrets, a listing is cut of those and of the short-lived ones", async (t) => {
  const listing = await listedUnder(t, `say ${LATER} and ${TOKEN}`, [KEY], []);
  const shown = JSON.stringify(listedItem(listing, ORIGIN, null, pageCut([KEY, LATER, TOKEN], [TOKEN])));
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

// A runs list looks at each text once per page.

/** A value of 24 characters for the number `n`, made at runtime. */
const valueOf = (n) => `${TOKEN.slice(0, 16)}${String(n).padStart(8, "Q")}`;
const OTHER = ["Nk7D", "rG2y", "Ls9F", "cU4j", "Ve6A", "tP3m"].join("");
const DIGITS = "907311842265";

/** A store holding `titles.length` queued runs, and the runs routes over it as a server with `held` would answer:
 *  `held.lasting` and `held.passing` are read at each request. `change` alters a row's listing as the page reads it. */
async function pagesOf(t, { titles, labels = [], name = "Agent", change = (id, read) => read, building }) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name }, { id: "rev-1", kind: "agentic", body: { instructions: "Say it." } });
  const ids = titles.map((_, at) => `run-${String(at).padStart(3, "0")}`);
  for (const [at, id] of ids.entries()) await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", ...(labels[at] ? { labels: labels[at] } : {}) }, { body: { input: { message: "Hi." }, title: titles[at], place: { mode: "runner" } } });
  const held = { lasting: [KEY], passing: [] };
  const deps = { origin: ORIGIN, serverSecrets: () => [...held.lasting, ...held.passing], passingSecrets: () => [...held.passing] };
  for (const id of ids) {
    const listing = await listingOverStore(store, id, deps);
    assert.equal(await store.runs.putListing(id, await store.runs.listMark(id), listing), true);
  }
  const changed = (read) => (read.listing ? change(read.row?.id ?? read.id, read) : read);
  const runs = Object.create(store.runs, {
    listed: { value: async (filter) => { const page = await store.runs.listed(filter); return { ...page, rows: page.rows.map(changed) }; } },
    listings: { value: async (of) => (await store.runs.listings(of)).map(changed) },
  });
  const built = [];
  const lister = {
    recent: async () => undefined,
    build: async (id) => { built.push(id); return { listing: await building(id, { store, held, deps }), written: true }; },
  };
  const routes = runListRoutes({
    store: Object.create(store, { runs: { value: runs } }), ctx: undefined, viewDepsFor: () => deps, serverSecrets: deps.serverSecrets, lister,
    scopeOf: () => ({}), needAgent: async () => {}, linkOrigin: () => ORIGIN, runCut: async () => ({ values: [] }),
  });
  const page = async (query = "limit=100") => {
    let text;
    await routes.listAllRuns({}, { writeHead() {}, end(json) { text = json; } }, new URL(`${ORIGIN}/v2/runs?${query}`));
    return text;
  };
  return { store, runs, ids, held, deps, page, built, routes };
}

/** A listing as one row by itself is covered: of the short-lived values while it was cut of the lasting ones held now,
 *  else of all of them; the agent's name of all of them. */
function rowByRow(value, listing, held) {
  const all = [...held.lasting, ...held.passing];
  const values = listing.cut === pageCut(all, held.passing).digest ? [...held.passing] : all;
  return values.length ? redactedOutput(value, values) : value;
}
const itemByItself = ({ row, listing, agentName }, held) => ({
  ...rowByRow({ ...listing.item, console_url: `${ORIGIN}/#/runs/${row.id}`, archived_at: null }, listing, held),
  agent_name: redactedAnswer(agentName, [...held.lasting, ...held.passing]),
});

test("A runs list looks at each text once per page: 100 current rows", async (t) => {
  const { held, page, built } = await pagesOf(t, { titles: Array.from({ length: 100 }, (_, at) => `say ${at}`) });
  held.passing = Array.from({ length: 80 }, (_, at) => valueOf(at));
  const before = derivations.count;
  assert.equal(JSON.parse(await page()).runs.length, 100);
  assert.ok(derivations.count - before <= 2, `derived ${derivations.count - before} times for one page`);
  assert.deepEqual(built, [], "every row was current");
});

/** Rows that show every way a value can stand in a listing, and the values held once they are built. The last row was cut
 *  under other lasting values than the server holds now. */
const SHAPES = {
  titles: [`say ${TOKEN} now`, `say ${Buffer.from(TOKEN).toString("base64")} now`, "labelled", "two names", "numbered", `say ${TOKEN} now`, `say ${LATER} stays`, `say ${LATER} and ${TOKEN}`],
  labels: [undefined, undefined, { [TOKEN]: "a name" }, { [TOKEN]: "one", [OTHER]: "two" }],
  name: `Agent ${TOKEN}`,
};
const NUMBERED = "run-004";
const STALE = "run-007";
const shapes = (id, read) => {
  // The last row keeps the digest it was built with, of [KEY] alone. The others stand as built under the values held now.
  if (id === STALE) return read;
  const { listing } = read;
  const item = id === NUMBERED ? { ...listing.item, cost: { ...listing.item.cost, usd: Number(`1${DIGITS}`) } } : listing.item;
  return { ...read, listing: { ...listing, item, cut: pageCut([KEY, LATER]).digest } };
};
async function shapedPages(t) {
  const pages = await pagesOf(t, { ...SHAPES, change: shapes, building: async (id) => (await pages.runs.listings([id]))[0].listing });
  Object.assign(pages.held, { lasting: [KEY, LATER], passing: [TOKEN, OTHER, DIGITS] });
  return pages;
}

test("A runs list looks at each text once per page: byte for byte as row by row", async (t) => {
  const { runs, held, page, built } = await shapedPages(t);
  const { rows } = await runs.listed({ archived: false, limit: 100, offset: 0 });
  const expected = rows.map((read) => itemByItself(read, held));
  assert.equal(await page(), JSON.stringify({ runs: expected, next_cursor: null }));
  assert.deepEqual(built, [STALE]);
  const by = Object.fromEntries(expected.map((run) => [run.run_id, run]));
  assert.equal(by["run-000"].title, "say [redacted] now");
  assert.ok(!by["run-001"].title.includes(Buffer.from(TOKEN).toString("base64")), "in base64");
  assert.deepEqual(by["run-002"].labels, { "[redacted]": "a name" }, "as a property name");
  assert.equal(by["run-003"].labels, "[redacted]", "two names that come out the same");
  assert.equal(by[NUMBERED].cost.usd, "[redacted]", "a number that holds a value");
  assert.equal(by["run-000"].agent_name, "Agent [redacted]");
  assert.equal(by["run-006"].title, `say ${LATER} stays`, "a current row is covered of the short-lived values alone");
  assert.equal(by[STALE].title, "say [redacted] and [redacted]", "a row cut under other lasting values, of all of them");
});

test("A runs list looks at each text once per page: the Agent Factory's page and standingOf", async (t) => {
  const { store, runs, ids, held, page, routes } = await shapedPages(t);
  const reads = await runs.listings(ids);
  const agentName = SHAPES.name;
  const expected = new Map(reads.map((read) => [read.id, itemByItself({ row: { id: read.id }, listing: read.listing, agentName }, held)]));
  const factory = JSON.parse(await page("scope=active&limit=100")).runs;
  assert.deepEqual(factory.map((run) => run.run_id).sort(), ids);
  for (const run of factory) {
    const { factory: activity, computer, ...item } = run;
    assert.equal(JSON.stringify(item), JSON.stringify(expected.get(run.run_id)), run.run_id);
    const { listing } = reads.find((read) => read.id === run.run_id);
    const { observation, ...kept } = activity;
    assert.deepEqual(kept, rowByRow(listing.factory.activity, listing, held), run.run_id);
  }
  const { top } = (await store.runs.standing(["agent-1"], {})).get("agent-1");
  const { run_id, title, status, pending } = expected.get(top);
  const standing = await routes.standingOf(["agent-1"], ORIGIN);
  assert.equal(JSON.stringify(standing.get("agent-1").top), JSON.stringify({ run_id, title, status, pending }));
});

test("A runs list looks at each text once per page: a value made between two lists", async (t) => {
  const { held, page } = await pagesOf(t, { titles: [`say ${TOKEN} now`] });
  const title = async () => JSON.parse(await page()).runs[0].title;
  assert.equal(await title(), `say ${TOKEN} now`);
  held.passing = [TOKEN];
  assert.equal(await title(), "say [redacted] now");
  held.passing = [];
  assert.equal(await title(), `say ${TOKEN} now`);
});

test("A runs list looks at each text once per page: a row built anew, a value made after the page began", async (t) => {
  const { held, page, built } = await pagesOf(t, {
    titles: [`say ${TOKEN} now`, "first"],
    change: (id, read) => (id === "run-000" ? { ...read, listing: { ...read.listing, cut: "cut of other values" } } : read),
    building: async (id, { store, held, deps }) => {
      held.passing = [TOKEN];
      return listingOverStore(store, id, deps);
    },
  });
  const { runs } = JSON.parse(await page());
  assert.deepEqual(built, ["run-000"]);
  assert.equal(runs.find((run) => run.run_id === "run-000").title, "say [redacted] now");
});

test("A runs list looks at each text once per page: the page's own value lists", () => {
  const lasting = [KEY];
  const passing = [TOKEN];
  const page = pageCut(lasting, passing);
  lasting.push(LATER);
  passing.push(OTHER);
  assert.deepEqual([page.all.values, page.passing.values], [[KEY], [TOKEN]]);
});
