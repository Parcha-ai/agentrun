// The listing worker's turns two deep (mcp-listing-pool.ts): by account first, the AgentRun-Account a backend names beside
// a request's workspace, then by workspace within each account. However many workspaces one account has checks waiting
// in, another account's check waits for about one of them; K accounts still take K turns. A workspace that names no
// account has a turn of its own, as before; the cap of checks waiting or running stays each workspace's. Order is read
// from which check the worker answers when, never from how long a check takes, so no row depends on the host's speed.
// Listings are checked as listServer has them checked; no network. Every key-shaped text here is put together at run time.
import assert from "node:assert/strict";
import { test } from "node:test";

const { LIGHT_CHECK_MS, INLINE_CHECK_MS, checkEstimateOf, unechoedOff } = await import("../dist/mcp-probe.js");
const { LISTING_CHECK_MS, LISTING_CHECKS_PER_WORKSPACE, inListingTurns, listingCheck, turnKey } = await import("../dist/mcp-listing-pool.js");
const { inWorkspace, outsideWorkspace } = await import("../dist/workspace-scope.js");

const TOKEN = ["Zq8VbN3x", "LmT6pR2w", "Yk9H/sD4+f="].join("");
const SENT = [`Bearer ${TOKEN}`];
const LEFT = 30_000;
const schema = (properties) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const listing = (...tools) => ({ protocol: "2026-07-28", server_info: { name: "fake", version: "1" }, instructions: "Use the tools.", tools });
const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));

/** Strings of every escape the matcher reads a text through, `bytes` of them in all, split over `tools` tools. */
function escapedListing(bytes, tools) {
  const strings = [];
  for (let i = 0, size = 0; size < bytes; i++) {
    const text = `{"k":"%41+\\x41\\u0041&#65;${i}"} 'a' "b"`;
    strings.push(text);
    size += JSON.stringify(text).length + 1;
  }
  const per = Math.ceil(strings.length / tools);
  return listing(...Array.from({ length: tools }, (_, at) => ({ name: `t${at}`, description: "Add.", input_schema: schema({ q: { type: "string", enum: strings.slice(at * per, (at + 1) * per) } }) })));
}
const pathOf = (listed) => {
  const estimate = checkEstimateOf(listed, SENT);
  return estimate <= INLINE_CHECK_MS ? "inline" : estimate < LIGHT_CHECK_MS ? "light" : "heavy";
};
const light = escapedListing(8 * 2 ** 10, 2);
const heavy = escapedListing(96 * 2 ** 10, 2);

/** One check of `listed` in `workspace` (of `account`, when given), its name put in `done` once answered or refused. */
const checkIn = (done, workspace, account, listed, name) =>
  inWorkspace(workspace, () => unechoedOff(listed, SENT, undefined, LEFT), account).then(() => done.push(name), (error) => done.push(`${name}!${error.code}`));

/** Once the worker has taken the first of `flood`'s checks (`first`: a promise of it being answered is too late; one
 *  check in, the worker holds it), `legit` comes: how many of the flood's checks the worker answers between `legit`
 *  coming and being answered. */
async function answeredBefore(done, flood, legit) {
  const all = flood();
  await sleep(0);
  const before = done.length;
  await legit();
  const at = done.findIndex((name) => name.split("!")[0] === "legit");
  await Promise.all(all);
  return { ahead: at - before, order: done.join(" ") };
}

/** Each of `k` flooding workspaces with `per` checks of `listed`, under one account (`account(at)` the same for all) or
 *  each its own. */
const flooding = (done, k, per, listed, account) => () =>
  Array.from({ length: k * per }, (_, n) => checkIn(done, `ws-f${n % k}`, account(n % k), listed, `f${n % k}.${Math.floor(n / k)}`));

for (const [kind, listed] of [["light", light], ["heavy", heavy]]) {
  test(`${kind}: a check of another account waits for about one check however many workspaces one account floods (K = 2, 8, 20); K accounts take K turns ahead of it`, { timeout: 600_000 }, async (t) => {
    assert.equal(pathOf(listed), kind);
    // Heavy checks stop at 150 ms here: the order is what is read, and a check stopped is answered (refused) as surely.
    listingCheck.ms = kind === "heavy" ? 150 : LISTING_CHECK_MS;
    t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
    for (const k of [2, 8, 20]) {
      const done = [];
      const legit = () => checkIn(done, "ws-legit", "acct-legit", listed, "legit");
      const one = await answeredBefore(done, flooding(done, k, 2, listed, () => "acct-one"), legit);
      t.diagnostic(`K = ${k} workspaces of one account: ${one.ahead} answered ahead of it`);
      assert.ok(one.ahead <= 2, `K = ${k}, one account: ${one.ahead} ahead: ${one.order}`);
    }
    const done = [];
    const legit = () => checkIn(done, "ws-legit", "acct-legit", listed, "legit");
    const many = await answeredBefore(done, flooding(done, 20, 2, listed, (at) => `acct-${at}`), legit);
    t.diagnostic(`K = 20 accounts: ${many.ahead} answered ahead of it`);
    assert.ok(many.ahead >= 19, `20 accounts each take their turn first: ${many.ahead} ahead: ${many.order}`);
    // With no account named, each workspace its own turn, as before accounts.
    const bare = [];
    const before = await answeredBefore(bare, flooding(bare, 20, 2, listed, () => undefined), () => checkIn(bare, "ws-legit", undefined, listed, "legit"));
    assert.ok(before.ahead >= 19, `20 workspaces naming no account each take a turn: ${before.ahead} ahead`);
  });
}

test("one account named for every workspace is turns by workspace within it: never fewer turns for a workspace than with no account named", { timeout: 300_000 }, async () => {
  for (const account of [undefined, "acct-all"]) {
    const done = [];
    // Two workspaces, one with eight checks waiting, the other coming with one: it is answered after about one of them.
    const flood = () => Array.from({ length: 8 }, (_, at) => checkIn(done, "ws-big", account, light, `b${at}`));
    const ahead = (await answeredBefore(done, flood, () => checkIn(done, "ws-small", account, light, "legit"))).ahead;
    assert.ok(ahead <= 2, `${account ?? "no account"}: ${ahead} of the other workspace's answered ahead: ${done.join(" ")}`);
  }
});

/** The N9 shape (mcp-listing-turns.test.mjs), here between two workspaces of one account and between two accounts: a
 *  newcomer starts level with the one the worker last took, never at nothing. */
for (const within of [true, false]) {
  test(`${within ? "within an account, a workspace" : "an account"} that starts waiting starts level with the ${within ? "workspace" : "account"} the worker last took a check of`, { timeout: 300_000 }, async (t) => {
    const short = escapedListing(16 * 2 ** 10, 2);
    const long = escapedListing(64 * 2 ** 10, 2);
    assert.deepEqual([short, long].map(pathOf), ["light", "light"]);
    const done = [];
    const [uAccount, wAccount] = within ? ["acct-lv", "acct-lv"] : ["acct-lv-u", "acct-lv-w"];
    let tenth;
    const came = new Promise((settle) => (tenth = settle));
    const u = [];
    const sendU = () => {
      const at = u.length;
      if (at === 16) return;
      u.push(checkIn(done, "ws-lv-u", uAccount, short, `u${at + 1}`).then(() => (at === 9 && tenth(), sendU())));
    };
    for (let at = 0; at < LISTING_CHECKS_PER_WORKSPACE; at++) sendU();
    await came;
    await Promise.all(Array.from({ length: 4 }, (_, at) => checkIn(done, "ws-lv-w", wAccount, long, `w${at + 1}`)));
    while (done.filter((name) => name.startsWith("u")).length < 16) await Promise.all(u);
    t.diagnostic(done.join(" "));
    let run = 0;
    let longest = 0;
    for (const name of done.slice(0, done.indexOf("u16"))) longest = Math.max(longest, (run = name.startsWith("w") ? run + 1 : 0));
    assert.equal(longest, 1, `${longest} of ws-lv-w's checks in a row: ${done.join(" ")}`);
  });
}

test("the cap stays each workspace's: one of an account's workspaces at LISTING_CHECKS_PER_WORKSPACE has one more refused (429), and another workspace of the account is taken", async () => {
  const done = [];
  const held = Array.from({ length: LISTING_CHECKS_PER_WORKSPACE }, (_, at) => checkIn(done, "ws-cap-1", "acct-cap", light, `c${at}`));
  // A check takes its place as it is called, so in this same turn none of the eight can have been answered yet.
  const more = [];
  await Promise.all(["ws-cap-1", "ws-cap-2"].map((workspace, at) => checkIn(more, workspace, "acct-cap", light, ["ninth", "sibling"][at])));
  assert.deepEqual(more, ["ninth!rate_limited", "sibling"]);
  await Promise.all(held);
  assert.equal(done.filter((name) => name.includes("!")).length, 0, done.join(" "));
});

/** The mcp_listing_turns lines said while `work` runs, as their fields. */
async function turnsLines(t, work) {
  const lines = [];
  t.mock.method(console, "warn", (line) => { if (String(line).includes("event=mcp_listing_turns")) lines.push(Object.fromEntries(String(line).split(" ").map((pair) => pair.split("=")))); });
  try {
    await work();
    await sleep(50);
  } finally {
    t.mock.restoreAll();
  }
  return lines;
}

test("a kind's busy spell with more than one turn key says how many, how many checks and the longest wait, in counts alone; one key says nothing", async (t) => {
  const done = [];
  const lines = await turnsLines(t, () => Promise.all(Array.from({ length: 6 }, (_, at) => checkIn(done, `ws-log-${at}`, `acct-log-${at % 3}`, light, `l${at}`))));
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.equal(lines[0].kind, "light");
  assert.equal(lines[0].keys, "3");
  assert.equal(lines[0].checks, "6");
  assert.ok(Number(lines[0].worst_wait_ms) > 0);
  assert.deepEqual(Object.keys(lines[0]).sort(), ["at", "checks", "event", "keys", "kind", "worst_wait_ms"], "no name of an account or workspace");
  const alone = await turnsLines(t, () => Promise.all(Array.from({ length: 4 }, (_, at) => checkIn(done, `ws-one-${at}`, "acct-one", light, `o${at}`))));
  assert.deepEqual(alone, [], "four workspaces of one account are one key");
});

test("checks that all ran out of time waiting still end their kind's busy spell: their wait is the longest said, and their keys count toward no later spell", async (t) => {
  // Ahead: a heavy check the worker runs until a 600 ms ceiling stops it. Behind it, light checks of two accounts whose
  // listings have 120 ms: each is dropped, none taken.
  listingCheck.ms = 600;
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
  const big = escapedListing(512 * 2 ** 10, 4);
  assert.equal(pathOf(big), "heavy");
  const lines = await turnsLines(t, async () => {
    const ahead = inWorkspace("ws-x0", () => unechoedOff(big, SENT, undefined, LEFT), "acct-x0").catch((error) => error);
    const late = ["acct-x1", "acct-x2"].map((account, at) => inWorkspace(`ws-x${at + 1}`, () => unechoedOff(light, SENT, undefined, 120), account).catch((error) => error));
    for (const refused of await Promise.all(late)) assert.equal(refused?.code, "upstream_failed");
    await ahead;
  });
  const said = lines.filter((line) => line.kind === "light");
  assert.equal(said.length, 1, JSON.stringify(lines));
  assert.equal(said[0].keys, "2");
  assert.equal(said[0].checks, "0", "none taken");
  assert.ok(Number(said[0].worst_wait_ms) >= 100, `the dropped checks' wait: ${said[0].worst_wait_ms} ms`);
  // A later spell of one account says nothing: the dropped checks' keys were cleared with their spell.
  listingCheck.ms = LISTING_CHECK_MS;
  const done = [];
  const alone = await turnsLines(t, () => Promise.all(Array.from({ length: 3 }, (_, at) => checkIn(done, `ws-y${at}`, "acct-y", light, `y${at}`))));
  assert.deepEqual(alone, []);
});

test("a request listing many servers keeps its account through each listing read in no workspace (a shared server's); one listing for another workspace than the request's takes that workspace's turns alone", async (t) => {
  const done = [];
  const shared = await turnsLines(t, () => inWorkspace("ws-sh-a", () => Promise.all([
    inListingTurns([1, 2, 3, 4], async () => { await outsideWorkspace(() => unechoedOff(light, SENT, undefined, LEFT)); }),
    checkIn(done, "ws-sh-b", "acct-sh", light, "sibling"),
  ]), "acct-sh"));
  assert.deepEqual(shared, [], "one key: the batch's checks are the account's");
  // A first pin a trigger fired (no request) names its agent's workspace: that workspace's turns, not the account the
  // code around it runs in.
  const other = await turnsLines(t, () => inWorkspace("ws-req", () => Promise.all([
    inListingTurns([1, 2], async () => { await unechoedOff(light, SENT, undefined, LEFT); }, "ws-trigger"),
    checkIn(done, "ws-req", "acct-req", light, "request"),
  ]), "acct-req"));
  assert.equal(other.length, 1, JSON.stringify(other));
  assert.equal(other[0].keys, "2");
  assert.equal(turnKey("acct-req", "ws-req"), "a|acct-req");
  assert.equal(turnKey(undefined, "ws-trigger"), "w|ws-trigger");
  assert.equal(turnKey(undefined, ""), "");
});

test("a check another account's check holds past what its listing has left is refused in the exact words, which say how long it waited nowhere", async (t) => {
  // The check the worker holds is answered however busy the host: no ceiling cuts it.
  listingCheck.ms = 120_000;
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
  assert.equal(pathOf(light), "light", "a check that waits for the worker, not one on the caller's thread");
  const running = inWorkspace("ws-r", () => unechoedOff(escapedListing(512 * 2 ** 10, 4), SENT, undefined, LEFT), "acct-r");
  const late = await inWorkspace("ws-l", () => unechoedOff(light, SENT, undefined, 120), "acct-l").then(
    () => assert.fail("answered, not refused"),
    (error) => error,
  );
  assert.equal(late.code, "upstream_failed");
  assert.equal(late.message, "The MCP server's listing could not be checked: it waited for other listings' checks. Try again.");
  const duration = /\d(?:\.\d+)?\s*s\b/;
  assert.doesNotMatch(late.message, duration, "no number of seconds");
  assert.match("it waited 0.1 s for other listings' checks", duration, "the check catches the words that named the wait in seconds");
  assert.ok(await running, "the check the worker held is answered");
});
