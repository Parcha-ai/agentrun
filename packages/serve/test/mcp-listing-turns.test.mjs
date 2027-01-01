// The listing worker (mcp-listing-pool.ts) is shared by every workspace. Light checks are taken ahead of heavy ones, and
// each kind in turns by workspace: heavy listings of any number of workspaces delay a light save by at most the one check
// the worker holds, a listing estimated at milliseconds never waits for the worker at all, a check stops at
// LISTING_CHECK_MS whatever its listing, and a workspace with LISTING_CHECKS_PER_WORKSPACE checks waiting or running has
// one more refused at once (429), a request listing many servers holding LISTINGS_AT_ONCE of them. Listings are checked as listServer has them checked, with what
// the listing has left of its 30 s; no network. Every key-shaped text here is put together at run time.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { workersOf } from "./parse-apart-support.mjs";

const { INLINE_CHECK_MS, LIGHT_CHECK_MS, checkEstimateOf, listingKeep, unechoedOff } = await import("../dist/mcp-probe.js");
const { LIGHT_TURN_MS, LISTING_CHECK_MS, LISTING_CHECKS_PER_WORKSPACE, LISTINGS_AT_ONCE, inListingTurns, listingCheck } = await import("../dist/mcp-listing-pool.js");
const { inWorkspace, outsideWorkspace } = await import("../dist/workspace-scope.js");
const { WorkerPool } = await import("../dist/worker-pool.js");
const { heldIn } = await import("../dist/mcp-listing-check.js");
const { valueMatcher } = await import("../dist/redact/secrets.js");

const TOKEN = ["Zq8VbN3x", "LmT6pR2w", "Yk9H/sD4+f="].join("");
const SENT = [`Bearer ${TOKEN}`];
const holdsToken = valueMatcher([TOKEN]);
/** What a listing has left of its 30 s for its check, as listServer passes it, when it was listed at once. */
const LEFT = 30_000;
// The words of a check its wait dropped, and of one its wait cut short: no duration, since the wait is other listings'.
const DROPPED_WORDS = "The MCP server's listing could not be checked: it waited for other listings' checks. Try again.";
const cutWords = (ms) => `The MCP server's listing could not be checked: it waited for other listings' checks, and the check of the listing did not finish within what its listing had left of ${ms} ms. Try again.`;
const DURATION = /\d(?:\.\d+)?\s*s\b/;
const schema = (properties = { q: { type: "string" } }) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const listing = (...tools) => ({ protocol: "2026-07-28", server_info: { name: "fake", version: "1" }, instructions: "Use the tools.", tools });
/** The process's worker threads running now, by the name Node gives their threads (Linux; undefined elsewhere): in this
 *  file, the listing worker alone. */
const workerThreads = () =>
  existsSync("/proc/self/task") ? readdirSync("/proc/self/task").filter((task) => { try { return readFileSync(`/proc/self/task/${task}/comm`, "utf8").trim() === "WorkerThread"; } catch { return false; } }).length : undefined;
/** Where unechoedOff checks `listed` for `sent`, by its estimate. */
const pathOf = (listed, sent = SENT) => {
  const estimate = checkEstimateOf(listed, sent);
  return estimate <= INLINE_CHECK_MS ? "inline" : estimate < LIGHT_CHECK_MS ? "light" : "heavy";
};

/** Strings of every escape the matcher reads a text through, `bytes` of them in all, split over `tools` tools: the
 *  slowest listing to check per byte. */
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

/** Strings of every escape the matcher reads through, 1 MiB over 8 tools, against eight long header values: a host under
 *  heavy load checks it in about 11 s and a fast one in under 3 s, so it is past a ceiling of a row's own (500 ms at most)
 *  on any host. */
const pastAnyCeiling = () => ({
  big: escapedListing(2 ** 20, 8),
  long: Array.from({ length: 8 }, (_, at) => `Bearer ${TOKEN}${"Q".repeat(7_960)}${at}`),
});

/** A clean listing of `tools` tools, each of about `bytes` of prose. */
function proseListing(bytes, tools) {
  const sentence = (seed, i) => `${seed}.${i} the "quick" brown fox's jump + over a lazy dog (50% off);`;
  const words = (n, seed) => Array.from({ length: Math.ceil(n / 60) }, (_, i) => sentence(seed, i)).join(" ").slice(0, n);
  return listing(...Array.from({ length: tools }, (_, at) => ({ name: `tool_${at}`, description: words(bytes, `d${at}`), input_schema: schema() })));
}

/** A whole MCP server's listing of the size the tests' fake server lists: 4 small tools. */
const small = listing(...["add", "echo", "paid", "slow"].map((name) => ({ name, title: name, description: `The ${name} tool.`, input_schema: schema({ a: { type: "number" }, b: { type: "number" } }) })));

const outcome = (work) => {
  const started = performance.now();
  return work().then(
    (value) => ({ ok: true, ms: performance.now() - started, value }),
    (error) => ({ ok: false, ms: performance.now() - started, code: error.code, status: error.status, headers: error.headers, extra: error.extra, message: error.message }),
  );
};

test("a slow listing does not delay another workspace's save: six slow checks of one workspace, and the saves of another started with them are answered", async (t) => {
  const slow = escapedListing(128 * 2 ** 10, 2);
  const wide = proseListing(6 * 2 ** 10, 4);
  assert.deepEqual([small, wide, slow].map((listed) => pathOf(listed)), ["inline", "light", "heavy"]);
  // One slow check alone, for its time here (the second, in a worker already made); the longest one check runs is set past
  // twice that, so a slow check is answered in its time, and six of them hold the worker well past it.
  assert.ok((await outcome(() => inWorkspace("ws-a", () => unechoedOff(slow, SENT, undefined, LEFT)))).ok);
  const alone = await outcome(() => inWorkspace("ws-a", () => unechoedOff(slow, SENT, undefined, LEFT)));
  assert.ok(alone.ok, alone.message);
  listingCheck.ms = Math.max(1_000, Math.round(2.5 * alone.ms));
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
  t.diagnostic(`one slow check alone: ${alone.ms.toFixed(0)} ms; the longest one check runs: ${listingCheck.ms} ms`);

  const a = Array.from({ length: 6 }, () => outcome(() => inWorkspace("ws-a", () => unechoedOff(slow, SENT, undefined, LEFT))));
  const b = [small, wide].map((listed) => outcome(() => inWorkspace("ws-b", () => unechoedOff(listed, SENT, undefined, LEFT))));
  const [smallSave, wideSave] = await Promise.all(b);
  const slowSaves = await Promise.all(a);
  t.diagnostic(`ws-b: ${smallSave.ms.toFixed(0)} / ${wideSave.ms.toFixed(0)} ms; ws-a: ${slowSaves.map((one) => `${one.ok ? "ok" : one.code} ${one.ms.toFixed(0)}`).join(", ")} ms`);
  for (const save of [smallSave, wideSave]) {
    assert.ok(save.ok, `answered, not refused: ${save.message}`);
    assert.ok(save.value === (save === smallSave ? small : wide), "answered as listed");
  }
  assert.ok(smallSave.ms < 1_000, `the small listing, checked on the caller's thread, answered in ${smallSave.ms.toFixed(0)} ms`);
  assert.ok(wideSave.ms < listingCheck.ms + 1_000, `the other listing waited for one slow check at most: ${wideSave.ms.toFixed(0)} ms`);
  // Each slow check, in its turn, still had its own time: none was refused for its wait.
  assert.deepEqual(slowSaves.filter((one) => /waited/.test(one.message ?? "")), []);
});

test("a workspace with LISTING_CHECKS_PER_WORKSPACE checks waiting or running has one more refused at once, as one to send again (429, Retry-After), in words naming the limit and no value; another workspace's is answered", async () => {
  const slow = escapedListing(16 * 2 ** 10, 2);
  assert.equal(pathOf(slow), "light");
  const held = Array.from({ length: LISTING_CHECKS_PER_WORKSPACE }, () => outcome(() => inWorkspace("ws-c", () => unechoedOff(slow, SENT, undefined, LEFT))));
  const one = await outcome(() => inWorkspace("ws-c", () => unechoedOff(slow, SENT, undefined, LEFT)));
  assert.equal(one.ok, false);
  assert.equal(one.code, "rate_limited");
  assert.equal(one.status, 429);
  assert.deepEqual(one.headers, { "retry-after": "3" });
  assert.equal(one.extra.retry_after_ms, 3_000);
  assert.equal(one.message, `This workspace already has ${LISTING_CHECKS_PER_WORKSPACE} MCP server listings being checked, the most it can have at once: try again in 3 s.`);
  assert.equal(holdsToken(one.message), false);
  assert.ok(one.ms < 500, `refused at once: ${one.ms.toFixed(0)} ms`);
  const other = await outcome(() => inWorkspace("ws-d", () => unechoedOff(slow, SENT, undefined, LEFT)));
  assert.ok(other.ok, other.message);
  assert.deepEqual((await Promise.all(held)).map((check) => check.ok), Array(LISTING_CHECKS_PER_WORKSPACE).fill(true));
  // Its checks done, the workspace's next is taken.
  assert.ok((await outcome(() => inWorkspace("ws-c", () => unechoedOff(slow, SENT, undefined, LEFT)))).ok);
});

test("a check that waits past what its listing has left is refused in words that name the wait, and the worker's check runs on", async (t) => {
  const slow = escapedListing(512 * 2 ** 10, 4);
  // The check the worker holds is answered however busy the host: no ceiling cuts it.
  listingCheck.ms = 120_000;
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
  const running = outcome(() => inWorkspace("ws-e", () => unechoedOff(slow, SENT, undefined, LEFT)));
  const late = await outcome(() => inWorkspace("ws-f", () => unechoedOff(proseListing(6 * 2 ** 10, 4), SENT, undefined, 120)));
  assert.equal(late.code, "upstream_failed");
  assert.equal(late.message, DROPPED_WORDS);
  assert.ok((await running).ok, "the check the worker held is answered");
});

test("a check that waited for the worker runs for what its listing has left after the wait, not more", async () => {
  const slow = escapedListing(128 * 2 ** 10, 2);
  const slower = escapedListing(256 * 2 ** 10, 6);
  assert.deepEqual([slow, slower].map((listed) => pathOf(listed)), ["heavy", "heavy"]);
  assert.ok((await outcome(() => inWorkspace("ws-g", () => unechoedOff(slow, SENT, undefined, LEFT)))).ok);
  const alone = await outcome(() => inWorkspace("ws-g", () => unechoedOff(slow, SENT, undefined, LEFT)));
  // Behind one slow check, a listing twice its size against eight long header values, with twice the slow check's time
  // left: about one of those left once the worker takes it, and its check needs many times that on any host.
  const long = Array.from({ length: 8 }, (_, at) => `Bearer ${TOKEN}${"Q".repeat(7_960)}${at}`);
  assert.ok(checkEstimateOf(slower, long) > 20 * checkEstimateOf(slow, SENT));
  const left = Math.round(2 * alone.ms);
  const ahead = outcome(() => inWorkspace("ws-g", () => unechoedOff(slow, SENT, undefined, LEFT)));
  const behind = await outcome(() => inWorkspace("ws-h", () => unechoedOff(slower, long, undefined, left)));
  assert.ok((await ahead).ok);
  assert.equal(behind.code, "upstream_failed", `refused, not answered: ${behind.ms.toFixed(0)} ms`);
  assert.ok(behind.ms < left + 500, `refused when its listing's ${left} ms ran out, the wait included: ${behind.ms.toFixed(0)} ms (${behind.message})`);
});

test("a check that ran short of its time because it waited is refused as one to send again, naming the wait, never with what to grant instead", async (t) => {
  // Ahead: a check the worker runs for the whole of a 500 ms ceiling, then is stopped. Behind it: one with half as much
  // again left, so about half the ceiling once the worker takes it. Both check the ceiling row's listing (1 MiB against
  // eight long values: about 11 s on a host under heavy load, under 3 s on a fast one), past either time on any host.
  const { big, long } = pastAnyCeiling();
  const ceiling = 500;
  assert.ok(checkEstimateOf(big, long) > 100 * ceiling);
  listingCheck.ms = ceiling;
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
  const ahead = outcome(() => inWorkspace("ws-w1", () => unechoedOff(big, long, undefined, LEFT)));
  const behind = await outcome(() => inWorkspace("ws-w2", () => unechoedOff(big, long, undefined, 1.5 * ceiling)));
  assert.match((await ahead).message, /did not finish within 500 ms\. Grant this server's tools by name/, "a check that ran out of its own time names what to grant");
  assert.equal(behind.code, "upstream_failed");
  // The time it would have had, the ceiling: what its listing had left once the worker took it would give back the wait.
  assert.equal(behind.message, cutWords(ceiling));
  assert.ok(behind.ms >= 1.4 * ceiling && behind.ms < 1.5 * ceiling + 1_500, `refused when its listing's ${1.5 * ceiling} ms ran out: ${behind.ms.toFixed(0)} ms`);
  assert.equal(holdsToken(`${behind.message} ${behind.extra ? JSON.stringify(behind.extra) : ""}`), false);
});

test("a check the worker takes a little late, short of a tenth of its time, names the ceiling in force, not what the wait left of it", async (t) => {
  // Ahead: a check whose listing has 50 ms, stopped then. Behind it: one whose listing has the whole 2 s ceiling, taken
  // 60 ms late by the row's own clock, so it runs 1,940 ms, and is stopped then on any host: twice the ceiling row's
  // listing, its estimate past 90 times the ceiling (the 1 MiB one's, about 30 times what a fast host takes).
  const { long } = pastAnyCeiling();
  const big = escapedListing(2 * 2 ** 20, 16);
  const ceiling = 2_000;
  assert.ok(checkEstimateOf(big, long) > 90 * ceiling);
  listingCheck.ms = ceiling;
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
  // The clock stands while both start to wait, the one ahead taken at once, and moves on before the other is taken.
  let now = performance.now();
  t.mock.method(performance, "now", () => now);
  const ahead = outcome(() => inWorkspace("ws-n1", () => unechoedOff(big, long, undefined, 50)));
  const waits = outcome(() => inWorkspace("ws-n2", () => unechoedOff(big, long, undefined, ceiling)));
  now += 60;
  const behind = await waits;
  const words = (ms) => `The MCP server's listing could not be checked: the check of the listing did not finish within ${ms} ms. Grant this server's tools by name (mcp:<server>/<tool>), so only those are checked, or try again.`;
  assert.equal((await ahead).message, words(50));
  assert.equal(behind.code, "upstream_failed");
  assert.equal(behind.message, words(ceiling));
});

test("neither refusal for a wait says how long the check waited", async (t) => {
  // Ahead: a check the worker runs for the whole of a 500 ms ceiling, then is stopped. Behind it, of other workspaces: one
  // whose listing's 120 ms run out while it waits (dropped), and one with 800 ms left, so cut short once the worker takes it.
  const { big, long } = pastAnyCeiling();
  const ceiling = 500;
  assert.ok(checkEstimateOf(big, long) > 100 * ceiling);
  listingCheck.ms = ceiling;
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
  const ahead = outcome(() => inWorkspace("ws-d1", () => unechoedOff(big, long, undefined, LEFT)));
  const dropped = outcome(() => inWorkspace("ws-d2", () => unechoedOff(proseListing(6 * 2 ** 10, 4), SENT, undefined, 120)));
  const cut = outcome(() => inWorkspace("ws-d3", () => unechoedOff(big, long, undefined, 1.6 * ceiling)));
  assert.match((await ahead).message, /did not finish within 500 ms\. Grant this server's tools by name/);
  const [one, two] = [await dropped, await cut];
  assert.equal(one.message, DROPPED_WORDS);
  assert.equal(two.message, cutWords(ceiling));
  for (const { code, message } of [one, two]) {
    assert.equal(code, "upstream_failed");
    assert.doesNotMatch(message, DURATION, "no number of seconds");
  }
  // The check catches the words that named the wait in seconds.
  assert.match("it waited 0.1 s for other listings' checks", DURATION);
});

test("a listing estimated within INLINE_CHECK_MS is checked on the caller's thread: answered, and cut, while the worker holds another check of its own workspace", async () => {
  const slow = escapedListing(128 * 2 ** 10, 2);
  let slowDone = false;
  const held = inWorkspace("ws-i", () => unechoedOff(slow, SENT, undefined, LEFT)).finally(() => (slowDone = true));
  const echoing = structuredClone(small);
  echoing.tools[1].description = `Echo. ${TOKEN}`;
  const answered = await inWorkspace("ws-i", () => unechoedOff(small, SENT, undefined, LEFT));
  const cut = await inWorkspace("ws-i", () => unechoedOff(echoing, SENT, undefined, LEFT));
  assert.equal(slowDone, false, "answered while the worker's check runs");
  assert.ok(answered === small, "answered as listed");
  assert.deepEqual(cut.tools.map((tool) => tool.name), ["add", "echo", "paid", "slow"]);
  assert.equal(holdsToken(JSON.stringify(cut)), false);
  assert.ok(await held);
});

test("a workspace whose check the worker takes goes to the back of the turns: another workspace's check that comes in meanwhile is taken before its next", async () => {
  const slow = escapedListing(64 * 2 ** 10, 2);
  const wide = proseListing(6 * 2 ** 10, 4);
  assert.deepEqual([slow, wide].map((listed) => pathOf(listed)), ["light", "light"]);
  const done = [];
  const check = (workspace, listed, name) => inWorkspace(workspace, () => unechoedOff(listed, SENT, undefined, LEFT)).then(() => done.push(name));
  // ws-k's two checks wait behind ws-j's; ws-k's first is taken when ws-j's ends, with its second still waiting.
  const first = check("ws-j", slow, "j1");
  const k = [check("ws-k", slow, "k1"), check("ws-k", slow, "k2")];
  await first;
  await new Promise((settle) => setImmediate(settle));
  // ws-l's check, come in after ws-k's first was taken, goes before ws-k's second.
  await Promise.all([check("ws-l", wide, "l1"), ...k]);
  assert.deepEqual(done, ["j1", "k1", "l1", "k2"]);
});

test("turns go by the worker's time: another workspace's quick checks, come in while a slow one of the same kind runs, are all taken before the slow workspace's next", async (t) => {
  const slow = escapedListing(64 * 2 ** 10, 2);
  const quick = proseListing(3 * 2 ** 10, 4);
  assert.deepEqual([slow, quick].map((listed) => pathOf(listed)), ["light", "light"]);
  // The worker's time a check takes is the pool's clock from taking it to its answer, read on this thread. m1's is made
  // HOLD_MS at least, whatever the host's load: this thread sleeps that long once the worker has taken it (a check
  // reaches the pool with no wait: unechoedOff awaits nothing before it), so its answer is read no sooner. ws-n's five
  // quick checks then run at the host's own pace, each its fifth of HOLD_MS: on a host loaded past 300 on 48 cores, one
  // took 231 ms at most. The longest one check runs is raised past the hold, so m1 is never cut for it.
  const HOLD_MS = 6_000;
  listingCheck.ms = 120_000;
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
  const done = [];
  const check = (workspace, listed, name) => inWorkspace(workspace, () => unechoedOff(listed, SENT, undefined, LEFT)).then(() => done.push(name));
  const all = [check("ws-m", slow, "m1"), check("ws-m", slow, "m2"), ...[1, 2, 3, 4, 5].map((n) => check("ws-n", quick, `n${n}`))];
  // Asleep (Atomics.wait), not spinning: the hold adds no load of its own to the host.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HOLD_MS);
  await Promise.all(all);
  assert.deepEqual(done, ["m1", "n1", "n2", "n3", "n4", "n5", "m2"]);
});

test("a workspace's checks that wait while one of its own runs are each answered, none lost to a check that comes in meanwhile", async () => {
  const slow = escapedListing(64 * 2 ** 10, 2);
  const wide = proseListing(3 * 2 ** 10, 4);
  // ws-p holds the worker; ws-q's first two wait. ws-q's first is taken when ws-p's ends, its second still waiting, and a
  // third comes in while the first runs.
  const held = inWorkspace("ws-p", () => unechoedOff(slow, SENT, undefined, LEFT));
  const q = [inWorkspace("ws-q", () => unechoedOff(slow, SENT, undefined, LEFT)), inWorkspace("ws-q", () => unechoedOff(wide, SENT, undefined, LEFT))];
  await held;
  await new Promise((settle) => setImmediate(settle));
  q.push(inWorkspace("ws-q", () => unechoedOff(wide, SENT, undefined, LEFT)));
  const outcomes = await Promise.race([
    Promise.all(q.map((check) => check.then(() => "answered", (error) => error.code))),
    new Promise((settle) => setTimeout(() => settle("a check never settled"), 25_000).unref()),
  ]);
  assert.deepEqual(outcomes, ["answered", "answered", "answered"]);
});

test("a workspace's checks waiting when its first is taken still count toward its cap: one more is refused at once", async () => {
  const slow = escapedListing(16 * 2 ** 10, 2);
  // ws-r holds the worker while ws-s fills its cap; ws-s's first is then taken, with the rest still waiting.
  const held = inWorkspace("ws-r", () => unechoedOff(escapedListing(64 * 2 ** 10, 2), SENT, undefined, LEFT));
  const s = Array.from({ length: LISTING_CHECKS_PER_WORKSPACE }, () => outcome(() => inWorkspace("ws-s", () => unechoedOff(slow, SENT, undefined, LEFT))));
  await held;
  await new Promise((settle) => setImmediate(settle));
  const one = await outcome(() => inWorkspace("ws-s", () => unechoedOff(slow, SENT, undefined, LEFT)));
  assert.equal(one.code, "rate_limited", "refused, not taken in");
  assert.ok(one.ms < 500, `refused at once: ${one.ms.toFixed(0)} ms`);
  assert.deepEqual((await Promise.all(s)).map((check) => check.ok), Array(LISTING_CHECKS_PER_WORKSPACE).fill(true));
});

const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));

test("a light save waits for at most the one check the worker holds, however many workspaces have heavy checks waiting", async (t) => {
  const heavy = escapedListing(96 * 2 ** 10, 2);
  // A real server's listing: GitHub's is 40 tools, about 57 KB.
  const light = proseListing(1_400, 40);
  assert.deepEqual([heavy, light].map((listed) => pathOf(listed)), ["heavy", "light"]);
  assert.ok((await outcome(() => inWorkspace("ws-t", () => unechoedOff(heavy, SENT, undefined, LEFT)))).ok);
  const heavyAlone = await outcome(() => inWorkspace("ws-t", () => unechoedOff(heavy, SENT, undefined, LEFT)));
  const lightAlone = await outcome(() => inWorkspace("ws-t", () => unechoedOff(light, SENT, undefined, LEFT)));
  assert.ok(heavyAlone.ok && lightAlone.ok);
  for (const workspaces of [2, 8]) {
    let heavyDone = 0;
    const heavies = Array.from({ length: workspaces }, (_, at) =>
      outcome(() => inWorkspace(`ws-heavy-${workspaces}-${at}`, () => unechoedOff(heavy, SENT, undefined, LEFT))).finally(() => heavyDone++),
    );
    await sleep(20);
    const save = await outcome(() => inWorkspace("ws-light", () => unechoedOff(light, SENT, undefined, LEFT)));
    const doneBefore = heavyDone;
    t.diagnostic(`${workspaces} workspaces' heavy checks (${heavyAlone.ms.toFixed(0)} ms each alone): the light save took ${save.ms.toFixed(0)} ms (${lightAlone.ms.toFixed(0)} ms alone), after ${doneBefore} of them`);
    assert.ok(save.ok, save.message);
    assert.ok(doneBefore <= 1, `taken after the one heavy check the worker held, not after ${doneBefore}`);
    assert.ok(save.ms < 2 * heavyAlone.ms + 2 * lightAlone.ms + 500, `${save.ms.toFixed(0)} ms`);
    assert.deepEqual((await Promise.all(heavies)).map((check) => check.ok), Array(workspaces).fill(true));
  }
});

test("heavy checks are not held back for good: with light checks always waiting, a heavy one is taken once light ones have had their turn", async (t) => {
  listingCheck.lightTurnMs = 400;
  t.after(() => (listingCheck.lightTurnMs = LIGHT_TURN_MS));
  const heavy = escapedListing(96 * 2 ** 10, 2);
  const light = proseListing(3 * 2 ** 10, 4);
  assert.deepEqual([heavy, light].map((listed) => pathOf(listed)), ["heavy", "light"]);
  // Four workspaces each send a light listing again as soon as theirs is answered, for 4 s: the light checks never run out.
  const until = performance.now() + 4_000;
  const stream = async (workspace) => {
    let answered = 0;
    while (performance.now() < until) {
      await inWorkspace(workspace, () => unechoedOff(light, SENT, undefined, LEFT));
      answered++;
    }
    return answered;
  };
  const streams = [1, 2, 3, 4].map((n) => stream(`ws-stream-${n}`));
  await sleep(100);
  const aged = await outcome(() => inWorkspace("ws-aged", () => unechoedOff(heavy, SENT, undefined, LEFT)));
  const left = until - performance.now();
  const answered = await Promise.all(streams);
  t.diagnostic(`the heavy check: ${aged.ms.toFixed(0)} ms, with ${left.toFixed(0)} ms of light checks still to come; light answered: ${answered.join(", ")}`);
  assert.ok(aged.ok, aged.message);
  assert.ok(left > 0, "answered while light checks were still waiting");
});

test("a workspace that starts waiting starts level with the workspace the worker last took a check of: time the worker gave others before it came buys it no run of turns", async (t) => {
  const short = escapedListing(16 * 2 ** 10, 2);
  const long = escapedListing(64 * 2 ** 10, 2);
  assert.deepEqual([short, long].map((listed) => pathOf(listed)), ["light", "light"]);
  // The row is the worker and its clock: each check the pool hands over is held until the row answers it, and takes the
  // time the row moves the clock by first, each of ws-lv-w's (the long listing) four of ws-lv-u's.
  const held = [];
  t.mock.method(WorkerPool.prototype, "run", ({ listed, sent }) => new Promise((answer) => held.push({ listed, answer: () => answer(heldIn(listed, sent)) })));
  let now = performance.now();
  t.mock.method(performance, "now", () => now);
  const done = [];
  const all = [];
  const check = (workspace, listed, name) => all.push(inWorkspace(workspace, () => unechoedOff(listed, SENT, undefined, LEFT)).then(() => done.push(name)));
  // ws-lv-u has sixteen checks, its cap's eight waiting or running at once, the next sent as each is answered; ws-lv-w
  // comes with four once ten of ws-lv-u's have been answered, so the worker has given ws-lv-u ten short checks' time by
  // then, two and a half of ws-lv-w's.
  let sentU = 0;
  const sendU = () => sentU < 16 && check("ws-lv-u", short, `u${++sentU}`);
  for (let at = 0; at < LISTING_CHECKS_PER_WORKSPACE; at++) sendU();
  while (held.length > 0) {
    assert.equal(held.length, 1, "the worker holds one check at a time");
    const one = held.pop();
    now += one.listed === short ? 100 : 400;
    one.answer();
    // Its answer is read, the next check taken.
    await new Promise((settle) => setImmediate(settle));
    if (one.listed !== short) continue;
    sendU();
    if (done.length === 10) for (let at = 1; at <= 4; at++) check("ws-lv-w", long, `w${at}`);
  }
  t.diagnostic(done.join(" "));
  assert.equal(done.length, 20, `every check answered: ${done.join(" ")}`);
  await Promise.all(all);
  // Level with ws-lv-u, ws-lv-w takes turns with it: after each of its checks ws-lv-u has the worker until it has had as
  // much. One that started at nothing would take three in a row before ws-lv-u's next. Counted while ws-lv-u has checks:
  // once its last is answered, ws-lv-w's others follow one another.
  let run = 0;
  let longest = 0;
  for (const name of done.slice(0, done.indexOf("u16"))) longest = Math.max(longest, (run = name.startsWith("w") ? run + 1 : 0));
  assert.equal(longest, 1, `${longest} of ws-lv-w's checks in a row: ${done.join(" ")}`);
  assert.ok(done.indexOf("w1") < done.indexOf("u13"), done.join(" "));
});

test("heavy checks wait for LIGHT_TURN_MS (3 s) of light checks at most: with light checks always waiting, a heavy one is taken after about 3 s of them", async (t) => {
  assert.equal(LIGHT_TURN_MS, 3_000);
  assert.equal(listingCheck.lightTurnMs, LIGHT_TURN_MS);
  const heavy = escapedListing(96 * 2 ** 10, 2);
  const light = proseListing(3 * 2 ** 10, 4);
  assert.deepEqual([heavy, light].map((listed) => pathOf(listed)), ["heavy", "light"]);
  // Four workspaces each send a light listing again as soon as theirs is answered, for 10 s.
  const until = performance.now() + 10_000;
  const stream = async (workspace) => {
    while (performance.now() < until) await inWorkspace(workspace, () => unechoedOff(light, SENT, undefined, LEFT));
  };
  const streams = [1, 2, 3, 4].map((n) => stream(`ws-age-${n}`));
  await sleep(100);
  const aged = await outcome(() => inWorkspace("ws-age-heavy", () => unechoedOff(heavy, SENT, undefined, LEFT)));
  const left = until - performance.now();
  await Promise.all(streams);
  t.diagnostic(`the heavy check: ${aged.ms.toFixed(0)} ms, with ${left.toFixed(0)} ms of light checks still to come`);
  assert.ok(aged.ok, aged.message);
  assert.ok(aged.ms < LIGHT_TURN_MS + 2_500, `taken after about ${LIGHT_TURN_MS} ms of light checks: ${aged.ms.toFixed(0)} ms`);
  assert.ok(left > 3_000, `while light checks were still waiting: ${left.toFixed(0)} ms left`);
});

test("a listing estimated just within INLINE_CHECK_MS against eight short values, the shape the estimate reads lowest, checked 60 times as requests come in, on the caller's thread: each well under 100 ms of the thread's time, the loop held up under 100 ms of it more than without them", async (t) => {
  const eight = Array.from({ length: 8 }, (_, at) => `Bearer ${TOKEN.slice(0, 20)}${at}`);
  let bytes = 512;
  while (checkEstimateOf(escapedListing(bytes + 64, 2), eight) <= INLINE_CHECK_MS) bytes += 64;
  const listed = escapedListing(bytes, 2);
  const estimate = checkEstimateOf(listed, eight);
  assert.equal(pathOf(listed, eight), "inline");
  assert.ok(estimate > INLINE_CHECK_MS - 2, `estimated ${estimate.toFixed(1)} ms`);
  // Times are of this thread's CPU (process.threadCpuUsage), not the clock: what a check costs the loop, the same on a
  // host however busy. A process's first check compiles what the matcher runs, once: it is checked before the 60.
  const cpu = () => {
    const { user, system } = process.threadCpuUsage();
    return (user + system) / 1000;
  };
  await inWorkspace("ws-inline-warm", () => unechoedOff(listed, eight, undefined, LEFT));
  /** The most of this thread's time taken between two turns of a 5 ms beat while `work` runs (ms). */
  const heldOver = async (work) => {
    let last = cpu();
    let held = 0;
    const beat = setInterval(() => {
      const now = cpu();
      held = Math.max(held, now - last);
      last = now;
    }, 5);
    try {
      await work();
    } finally {
      clearInterval(beat);
    }
    return held;
  };
  const times = [];
  // As requests come in: one every 5 ms, each on its own turn of the loop. An inline check runs whole within its call.
  const checks = async () => {
    const all = [];
    for (let at = 0; at < 60; at++) {
      const started = cpu();
      all.push(inWorkspace(`ws-inline-${at % 6}`, () => unechoedOff(listed, eight, undefined, LEFT)));
      times.push(cpu() - started);
      await sleep(5);
    }
    await Promise.all(all);
  };
  const control = await heldOver(async () => { for (let at = 0; at < 60; at++) await sleep(5); });
  const held = await heldOver(checks);
  const worst = Math.max(...times);
  t.diagnostic(`${listed.tools.length} tools, ${bytes} bytes, estimated ${estimate.toFixed(1)} ms: worst check ${worst.toFixed(0)} ms of the thread's time, median ${times.sort((a, b) => a - b)[30].toFixed(0)} ms; the loop held up ${held.toFixed(0)} ms of it at most, ${control.toFixed(0)} ms without them`);
  assert.ok(worst < 100, `worst check ${worst.toFixed(0)} ms of the thread's time`);
  assert.ok(held < control + 100, `the loop held up ${held.toFixed(0)} ms of the thread's time, ${control.toFixed(0)} ms without them`);
});

test("a check stops at the ceiling in force (LISTING_CHECK_MS, 3 s) whatever its listing: refused in words with no value, its worker let go and the next check answered; granting a named tool checks only that one", async (t) => {
  // The ceiling in force is LISTING_CHECK_MS unless a test sets another.
  assert.equal(LISTING_CHECK_MS, 3_000);
  assert.equal(listingCheck.ms, LISTING_CHECK_MS);
  // The listing past any ceiling a row sets, checked under one of 200 ms.
  const { big, long } = pastAnyCeiling();
  const ceiling = 200;
  assert.ok(checkEstimateOf(big, long) > 100 * ceiling);
  listingCheck.ms = ceiling;
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
  const started = performance.now();
  const error = await inWorkspace("ws-big", () => unechoedOff(big, long, undefined, LEFT)).then(() => undefined, (failed) => failed);
  const ms = performance.now() - started;
  t.diagnostic(`estimated ${(checkEstimateOf(big, long) / 1000).toFixed(1)} s; stopped at ${ms.toFixed(0)} ms`);
  listingCheck.ms = LISTING_CHECK_MS;
  assert.equal(error?.code, "upstream_failed", `refused at the ceiling, not answered: ${ms.toFixed(0)} ms`);
  assert.equal(error.message, `The MCP server's listing could not be checked: the check of the listing did not finish within ${ceiling} ms. Grant this server's tools by name (mcp:<server>/<tool>), so only those are checked, or try again.`);
  assert.equal(holdsToken(`${error.message} ${error.stack}`), false);
  assert.ok(ms < ceiling + 1_500, `stopped at the ceiling: ${ms.toFixed(0)} ms`);
  // Its worker was terminated, not left to run on: its process (a listing of this size has one of its own) is gone within a
  // second, though its check had many times the ceiling still to run. The next check is answered in the one thread.
  const until = performance.now() + 1_000;
  while (workersOf().length > 0 && performance.now() < until) await sleep(20);
  assert.deepEqual(workersOf(), [], "the worker that held the check is gone");
  const next = await outcome(() => inWorkspace("ws-big", () => unechoedOff(proseListing(6 * 2 ** 10, 4), SENT, undefined, LEFT)));
  assert.ok(next.ok, next.message);
  assert.ok(next.ms < 1_500, `the next check answered in ${next.ms.toFixed(0)} ms`);
  if (workerThreads() !== undefined) assert.equal(workerThreads(), 1, "one worker");
  const keep = listingKeep("big", ["mcp:big/t3"]);
  assert.ok(checkEstimateOf(big, SENT, keep) < checkEstimateOf(big, SENT) / 4, "only the granted tool is checked");
  const named = await inWorkspace("ws-big", () => unechoedOff(big, SENT, keep, LEFT));
  assert.deepEqual(named.tools.map((tool) => tool.name), ["t3"]);
});

test("a request listing many servers holds LISTINGS_AT_ONCE of its workspace's checks: two such requests both finish, a third is refused at once (429) and sent again finishes", async () => {
  const slow = escapedListing(48 * 2 ** 10, 2);
  assert.equal(pathOf(slow), "light");
  const servers = Array.from({ length: 12 }, (_, at) => at);
  const listing = (workspace, name) => inWorkspace(workspace, () => inListingTurns(servers, async () => { await unechoedOff(slow, SENT, undefined, LEFT); })).then(() => ({ name, ok: true }), (error) => ({ name, code: error.code, status: error.status, headers: error.headers }));
  const a = listing("ws-fan", "a");
  const b = listing("ws-fan", "b");
  await sleep(100);
  const c = await listing("ws-fan", "c");
  assert.deepEqual(c, { name: "c", code: "rate_limited", status: 429, headers: { "retry-after": "3" } });
  // A single check of the workspace is refused the same way while the two hold its checks; another workspace's is not.
  const single = await outcome(() => inWorkspace("ws-fan", () => unechoedOff(slow, SENT, undefined, LEFT)));
  assert.equal(single.code, "rate_limited");
  assert.ok((await outcome(() => inWorkspace("ws-other", () => unechoedOff(slow, SENT, undefined, LEFT)))).ok);
  assert.deepEqual(await Promise.all([a, b]), [{ name: "a", ok: true }, { name: "b", ok: true }]);
  assert.deepEqual(await listing("ws-fan", "c"), { name: "c", ok: true });
  assert.equal(LISTINGS_AT_ONCE * 2, LISTING_CHECKS_PER_WORKSPACE);
});

test("a request listing many servers that fails holds its checks until every listing it started has ended, then lets them all go: the next two such requests both finish", async () => {
  const slow = escapedListing(48 * 2 ** 10, 2);
  assert.equal(pathOf(slow), "light");
  let running = 0;
  let ended = 0;
  // The first server fails at once, before any check; the others reach the worker after it has failed.
  const failing = inWorkspace("ws-fail", () => inListingTurns([0, 1, 2, 3, 4, 5], async (server) => {
    if (server === 0) throw new Error("not listed");
    running++;
    await sleep(50);
    await unechoedOff(slow, SENT, undefined, LEFT);
    running--;
    ended++;
  }));
  await assert.rejects(failing, /not listed/);
  assert.equal(running, 0, "every listing started had ended when it failed");
  assert.equal(ended, 3, "no listing started after the failure");
  const servers = Array.from({ length: 12 }, (_, at) => at);
  const request = () => inWorkspace("ws-fail", () => inListingTurns(servers, async () => { await unechoedOff(slow, SENT, undefined, LEFT); })).then(() => "finished", (error) => error.code);
  assert.deepEqual(await Promise.all([request(), request()]), ["finished", "finished"]);
});

test("a request listing many servers for a workspace takes that workspace's turns and checks, though each listing is read in no workspace (a shared server's)", async () => {
  const slow = escapedListing(48 * 2 ** 10, 2);
  assert.equal(pathOf(slow), "light");
  const done = [];
  const request = (workspace, name) => inListingTurns([1, 2, 3, 4], async (n) => {
    await outsideWorkspace(() => unechoedOff(slow, SENT, undefined, LEFT));
    done.push(`${name}${n}`);
  }, workspace);
  const first = request("ws-sh-1", "a");
  await sleep(10);
  const second = request("ws-sh-2", "b");
  // Held by the request: one more check of ws-sh-1 alone fits within its checks; four more do not.
  const singles = await Promise.all(Array.from({ length: 5 }, () => outcome(() => inWorkspace("ws-sh-1", () => unechoedOff(slow, SENT, undefined, LEFT)))));
  await Promise.all([first, second]);
  assert.deepEqual(singles.map((one) => one.ok || one.code), [true, true, true, true, "rate_limited"]);
  // In turns by workspace: ws-sh-2's first listing is checked before ws-sh-1's third, not after all of ws-sh-1's.
  assert.ok(done.indexOf("b1") < done.indexOf("a3"), done.join(" "));
});

test("the header values count toward where a listing is checked: one checked inline against a bearer token goes to the worker against eight long values", async (t) => {
  const long = Array.from({ length: 8 }, (_, at) => `Bearer ${TOKEN}${"Q".repeat(7_960)}${at}`);
  assert.equal(pathOf(small), "inline");
  assert.equal(pathOf(small, long), "light");
  // Each value past the first counts too, however short: a listing light against a bearer token is heavy against eight.
  const mid = escapedListing(56 * 2 ** 10, 2);
  const eight = Array.from({ length: 8 }, (_, at) => `Bearer ${TOKEN.slice(0, 20)}${at}`);
  assert.equal(pathOf(mid), "light");
  assert.equal(pathOf(mid, eight), "heavy");
  // The check the worker holds is answered however busy the host: no ceiling cuts it.
  listingCheck.ms = 120_000;
  t.after(() => (listingCheck.ms = LISTING_CHECK_MS));
  const running = outcome(() => inWorkspace("ws-v", () => unechoedOff(escapedListing(512 * 2 ** 10, 4), SENT, undefined, LEFT)));
  const late = await outcome(() => inWorkspace("ws-u", () => unechoedOff(small, long, undefined, 120)));
  assert.equal(late.message, DROPPED_WORDS);
  assert.ok((await running).ok);
  assert.ok((await inWorkspace("ws-u", () => unechoedOff(small, long, undefined, LEFT))) === small, "answered as listed once the worker is free");
});
