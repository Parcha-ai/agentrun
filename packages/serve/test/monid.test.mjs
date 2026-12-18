// monid's catalog on one key: the client against the tests' fake monid (fixtures/faux-monid.mjs), what a call is held
// at and what it charged, the cap's check before one, and a pinned endpoint's run on claude-agent on the saved key (the
// save's pin: monid-save.test.mjs; a pinned endpoint through the loop: runner-monid-endpoint.test.mjs). No network, no
// real key.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { FAUX_ENV } from "../dist/model.js";
import { chargeOf, CLIP, FAUX_MONID_ENV, fixedUsd, MONID_KEY_ENV, monidClient, monidPace, monidReads, monidText, pinMonid, PROVIDER_ERROR_MAX, providerWords, rateWaitOf } from "../dist/monid.js";
import { bookedIn } from "../dist/paid-calls.js";
import { monidForClaim, SCRIPT_VALUE_MAX } from "../dist/runner/monid-run.js";
import { scriptValue } from "../dist/runner/meta-tools.js";
import { localWorkspace, WORKSPACE_ERRORS } from "../dist/workspace/index.js";
import fakeMonid, { calls, GATEWAY_PAGE, KEY, LISTING } from "./fixtures/faux-monid.mjs";
import { agent, client, follow, paidBookings, scratch, serve, toolLedger, withEnv } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";

const FAUX_MONID = new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname;
const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const ENRICH = "monid:faux/person/enrich";
const SLOW = "monid:faux/slow";
/** A catalog tool asks by default (tool-gate.ts); these runs are about monid, not the gate. */
const allowed = (...names) => Object.fromEntries(names.map((name) => [name, { permission: "allow" }]));
const sleeps = [];
/** The client on the fake, its waits recorded and skipped. */
const monid = (extra = {}) => monidClient({ key: KEY, fetch: fakeMonid, sleep: async (ms) => void sleeps.push(ms), ...extra });
/** The runs sent to the fake since `from`: a call's inspect (its price, read before it is sent) is no run. */
const sent = (from) => calls.slice(from).filter((call) => call.path !== "/v1/inspect").map((call) => `${call.method} ${call.path}`);

test("the listing is read page by page and an endpoint inspected as monid answers; a short answer is its JSON, whole", async (t) => {
  const work = await scratch(t);
  const first = await monid().endpoints(undefined);
  const second = await monid().endpoints(first.cursor);
  assert.deepEqual([...first.items, ...second.items].map((item) => item.endpoint), LISTING.slice(0, 4).map((item) => item.endpoint));
  const shown = await monid().inspect({ provider: "faux", endpoint: "/person/enrich" });
  assert.deepEqual(shown.input.body.required, ["name"]);
  assert.equal(await monidText(shown, localWorkspace(work), "inspect"), JSON.stringify(shown));
  assert.match((await monid().inspect({ provider: "faux", endpoint: "/nowhere" })).error, /not found for provider 'faux'/);
});

test("a save's read of the listing or an inspect refused for the rate (429) is read again after monid's Retry-After; a run never is", async () => {
  // monid answers each first listing page, first inspect and first run with a 429.
  const limited = new Set();
  const rated = async (url, init) => {
    const path = new URL(url).pathname;
    if (!limited.has(path)) {
      limited.add(path);
      return new Response(JSON.stringify({ message: "Rate limited. Retry after 3s." }), { status: 429, headers: { "retry-after": "3" } });
    }
    return fakeMonid(url, init);
  };
  const waits = [];
  const pinned = await pinMonid(["monid:faux/*"], { key: KEY, fetch: rated, sleep: async (ms) => void waits.push(ms) });
  assert.ok(pinned && "pin" in pinned, JSON.stringify(pinned));
  assert.ok(pinned.pin[ENRICH], "pinned once monid answered");
  assert.deepEqual(waits, [3000, 3000], "the listing's page and the first inspect, each waited out once");
  const ran = await monidClient({ key: KEY, fetch: rated, sleep: async (ms) => void waits.push(ms) }).run({ provider: "faux", endpoint: "/person/enrich", input: { body: { name: "Ada" } } });
  assert.equal(ran.status, 429, "a run, which may charge, is not sent again");
});

test("a save's read monid keeps refusing for its rate is sent again until its waits pass the budget, then refused in monid's words", async () => {
  const sent = [];
  const limited = async (url) => (sent.push(new URL(url).pathname), new Response(JSON.stringify({ message: "Rate limited. Retry after 1s." }), { status: 429, headers: { "retry-after": "1" } }));
  const waits = [];
  const pinned = await pinMonid(["monid:apollo/*"], { key: KEY, fetch: limited, sleep: async (ms) => void waits.push(ms) });
  assert.deepEqual(pinned, { refused: [{ tool: "monid:apollo/*", message: "monid:apollo/* could not be pinned: monid's listing could not be read (monid answered 429: Rate limited. Retry after 1s.).", cause: "unread" }] });
  assert.deepEqual(waits, Array(20).fill(1000), "monid's Retry-After each time, 20 s of waits in all");
  assert.equal(sent.length, 21, "sent once, then once after each wait");
});

test("a save's read refused as sent (403, 404) is its answer at once, never sent again; one not answered or failed by monid (5xx) is", async (t) => {
  const once = (path, res) => {
    const sent = [];
    return { sent, fetch: async (url, init) => (sent.push(new URL(url).pathname), new URL(url).pathname === path ? res() : fakeMonid(url, init)) };
  };
  const forbidden = () => new Response(JSON.stringify({ message: "This key may not use this endpoint." }), { status: 403 });
  await t.test("a 403 on the listing", async () => {
    const { sent, fetch } = once("/v1/endpoints", forbidden);
    const waits = [];
    const pinned = await pinMonid(["monid:apollo/*"], { key: KEY, fetch, sleep: async (ms) => void waits.push(ms) });
    assert.deepEqual(pinned, { refused: [{ tool: "monid:apollo/*", message: "monid:apollo/* could not be pinned: monid refused to list its endpoints (monid answered 403: This key may not use this endpoint.).", cause: "refused" }] });
    assert.deepEqual([sent, waits], [["/v1/endpoints"], []]);
  });
  await t.test("a 403 on an inspect", async () => {
    const { sent, fetch } = once("/v1/inspect", forbidden);
    const waits = [];
    const pinned = await pinMonid([ENRICH], { key: KEY, fetch, sleep: async (ms) => void waits.push(ms) });
    assert.deepEqual(pinned, { refused: [{ tool: ENRICH, message: `${ENRICH} could not be pinned: monid refused to read it (monid answered 403: This key may not use this endpoint.).`, cause: "refused" }] });
    assert.deepEqual([sent, waits], [["/v1/inspect"], []]);
  });
  await t.test("a 404 on an inspect", async () => {
    const sent = [];
    const waits = [];
    const pinned = await pinMonid(["monid:faux/nowhere"], { key: KEY, fetch: async (url, init) => (sent.push(new URL(url).pathname), fakeMonid(url, init)), sleep: async (ms) => void waits.push(ms) });
    assert.deepEqual(pinned, { refused: [{ tool: "monid:faux/nowhere", message: "monid lists no endpoint /nowhere of a provider faux.", cause: "refused" }] });
    assert.deepEqual([sent, waits], [["/v1/inspect"], []]);
  });
  await t.test("monid out of reach", async () => {
    const sent = [];
    const waits = [];
    const down = async (url) => (sent.push(new URL(url).pathname), Promise.reject(new TypeError("fetch failed")));
    const pinned = await pinMonid(["monid:apollo/*"], { key: KEY, fetch: down, sleep: async (ms) => void waits.push(ms) });
    assert.deepEqual(pinned, { refused: [{ tool: "monid:apollo/*", message: "monid:apollo/* could not be pinned: monid's listing could not be read (monid could not be reached: fetch failed).", cause: "unread" }] });
    assert.deepEqual([sent, waits], [["/v1/endpoints"], []]);
  });
  await t.test("no answer in the request's limit on the listing, a 503 on an inspect", async () => {
    const failed = new Set();
    const flaky = async (url, init) => {
      const path = new URL(url).pathname;
      if (failed.has(path)) return fakeMonid(url, init);
      failed.add(path);
      // Held until the request's own limit ends it.
      if (path === "/v1/endpoints") return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
      return new Response(JSON.stringify({ message: "upstream unavailable" }), { status: 503 });
    };
    const waits = [];
    const client = monidClient({ key: KEY, fetch: flaky, requestMs: 50, sleep: async (ms) => void waits.push(ms) });
    const page = await client.endpoints(undefined);
    assert.equal(page.error, undefined, JSON.stringify(page));
    assert.deepEqual(page.items.map((item) => item.endpoint), LISTING.slice(0, 2).map((item) => item.endpoint));
    const shown = await client.inspect({ provider: "faux", endpoint: "/person/enrich" });
    assert.equal(shown.error, undefined, JSON.stringify(shown));
    assert.deepEqual(waits, [2000, 2000], "each sent again after 2 s, monid naming no wait");
  });
});

test("a read monid refuses for its rate with Retry-After 0 is sent again after 250 ms at least, 20 times at most", async () => {
  const sent = [];
  const waits = [];
  const zero = async (url) => (sent.push(new URL(url).pathname), new Response(JSON.stringify({ message: "Rate limited." }), { status: 429, headers: { "retry-after": "0" } }));
  const pinned = await pinMonid(["monid:apollo/*"], { key: KEY, fetch: zero, sleep: async (ms) => void waits.push(ms), budgetMs: 2_000 });
  assert.deepEqual(pinned, { refused: [{ tool: "monid:apollo/*", message: "monid:apollo/* could not be pinned: monid's listing could not be read (monid answered 429: Rate limited.).", cause: "unread" }] });
  assert.deepEqual(waits, Array(20).fill(250), "each wait at least 250 ms");
  assert.equal(sent.length, 21, "sent once, then 20 times again at most");
});

test("a save's time runs from its start: one that joins another save's slow read of the listing waits on it no longer than its own time, and the one that started it stops at its own", async () => {
  const shared = monidReads();
  // monid's listing never answers: each read of it ends at its request's limit or its caller's stop.
  const slow = async (url, init) => (new URL(url).pathname === "/v1/endpoints" ? new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })) : fakeMonid(url, init));
  const first = new AbortController();
  const stop = setTimeout(() => first.abort(), 3_000);
  const started = pinMonid(["monid:apollo/*"], { key: KEY, fetch: slow, shared, signal: first.signal });
  const at = Date.now();
  const joined = await pinMonid(["monid:faux/*"], { key: KEY, fetch: slow, shared, budgetMs: 200 });
  const took = Date.now() - at;
  assert.deepEqual(joined, { refused: [{ tool: "monid:faux/*", message: "monid:faux/* could not be pinned: monid's listing could not be read (no answer within the save's time).", cause: "unread" }] });
  assert.ok(took < 2_000, `the joining save stopped at its own time, not the read's: ${took} ms`);
  first.abort();
  clearTimeout(stop);
  assert.ok("refused" in (await started), "the save that started the read is refused once it is stopped");
  // A save alone on a listing that never answers is refused at its own time too, its request cut to what is left.
  const alone = Date.now();
  const timed = await pinMonid(["monid:apollo/*"], { key: KEY, fetch: slow, budgetMs: 300 });
  assert.match(timed.refused[0].message, /^monid:apollo\/\* could not be pinned: monid's listing could not be read \(monid could not be reached: no answer in 0\.\d+ s\)\.$/);
  assert.ok(Date.now() - alone < 2_000, `refused at its own time: ${Date.now() - alone} ms`);
});

test("saves sharing one server's reads (monidReads) read the listing and each inspect once while they are out together; a read that failed is not kept", async () => {
  const sent = [];
  const counted = async (url, init) => {
    const path = new URL(url).pathname;
    sent.push(path === "/v1/inspect" ? JSON.parse(init.body).endpoint : `${path}${new URL(url).search}`);
    return fakeMonid(url, init);
  };
  const shared = monidReads();
  const pins = await Promise.all(Array.from({ length: 8 }, () => pinMonid(["monid:apollo/*", ENRICH], { key: KEY, fetch: counted, shared })));
  for (const pinned of pins) assert.deepEqual(Object.keys(pinned.pin), ["monid:apollo/news_articles/search", "monid:apollo/organizations/enrich", "monid:apollo/people/match", ENRICH]);
  assert.equal(sent.filter((one) => one === "/v1/endpoints?limit=100").length, 1, "the listing's first page, read once");
  assert.deepEqual(sent.filter((one) => !one.startsWith("/v1/endpoints")).sort(), ["/news_articles/search", "/organizations/enrich", "/people/match", "/person/enrich"], "each endpoint inspected once");
  // A read that failed (here a 400) is dropped once it ends.
  const other = monidReads();
  const refused = await pinMonid(["monid:apollo/*"], { key: KEY, fetch: async () => new Response(JSON.stringify({ message: "down" }), { status: 400 }), shared: other });
  assert.ok("refused" in refused);
  const after = await pinMonid(["monid:apollo/*"], { key: KEY, fetch: fakeMonid, shared: other });
  assert.ok("pin" in after, "a failed read is read again by the next save");
});

/** monid's rate on one key, scaled down: at most `limit` calls in any `windowMs`, a call past them answered 429 with
 *  a Retry-After to when the window has room (as monid answers one, up to the minute's end), and counted. Each
 *  endpoint is listed. */
const rateLimited = ({ limit, windowMs }) => {
  const seen = { inspects: new Map(), limited: 0 };
  const sent = [];
  const fetch = async (url, init) => {
    const now = Date.now();
    while (sent.length && sent[0] <= now - windowMs) sent.shift();
    if (sent.length >= limit) return (seen.limited++, new Response(JSON.stringify({ message: "Rate limited." }), { status: 429, headers: { "retry-after": String((sent[0] + windowMs - now) / 1000) } }));
    sent.push(now);
    const { provider, endpoint } = JSON.parse(init.body);
    seen.inspects.set(endpoint, (seen.inspects.get(endpoint) ?? 0) + 1);
    return new Response(JSON.stringify({ provider, endpoint, description: `${provider} ${endpoint}`, input: { body: { type: "object" } }, price: { type: "PER_CALL", amount: { value: 0.001, currency: "USD" } } }), { status: 200 });
  };
  return { seen, fetch };
};
const bigGrants = (count) => Array.from({ length: count }, (_, n) => `monid:big/e${String(n).padStart(3, "0")}`);

test("an agent granted more monid endpoints of one provider than monid's rate lets one save read is pinned over its next saves, each kept under the rate and reading on from the last", async () => {
  // monid's 60 calls a minute, the server's 55 and a save's 45 s, each fifty times shorter; the agent's saves (its
  // runs) a minute apart. 150 endpoints are more than one save may read.
  const grants = bigGrants(150);
  const { seen, fetch } = rateLimited({ limit: 60, windowMs: 1_200 });
  const shared = monidReads({ windowMs: 1_200, limit: 55 });
  const outcomes = [];
  for (let save = 0; save < 5 && !outcomes.some((one) => "pin" in one); save++) {
    if (save) await new Promise((go) => setTimeout(go, 1_200));
    outcomes.push(await pinMonid(grants, { key: KEY, fetch, shared, budgetMs: 900 }));
  }
  assert.ok("refused" in outcomes[0], "one save's time holds fewer reads than the grants");
  // Not sent, so never "could not be reached": the rate's words, and when a save sent again reads on.
  const paced = (tool) => new RegExp(`^${tool.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} could not be pinned: monid's listing of it could not be read \\(not sent: the key's reads under monid's rate are spent for this save's time; saved again in \\d+ s or later, it reads on from what this save read\\)\\.$`);
  assert.ok(outcomes[0].refused.every((one) => paced(one.tool).test(one.message) && one.cause === "unread"), JSON.stringify(outcomes[0].refused.slice(0, 2)));
  assert.equal(outcomes[0].refused.length, 150 - 55, "the first save read as many as the rate lets it");
  const pinned = outcomes.at(-1);
  assert.ok("pin" in pinned, `pinned by a later save: ${outcomes.length} saves`);
  assert.equal(outcomes.length, 3, "55 a save");
  assert.deepEqual(Object.keys(pinned.pin), grants, "every endpoint pinned");
  assert.equal(seen.limited, 0, "no read monid refused for its rate");
  assert.equal(seen.inspects.size, 150);
  assert.ok([...seen.inspects.values()].every((count) => count === 1), "each endpoint inspected once across the saves");
});

test("a save of fewer reads than the rate's room is not slowed: 50 endpoints inspected at once, nothing waited", async () => {
  const { seen, fetch } = rateLimited({ limit: 60, windowMs: 60_000 });
  const waits = [];
  const pinned = await pinMonid(bigGrants(50), { key: KEY, fetch, shared: monidReads(), sleep: async (ms) => void waits.push(ms) });
  assert.ok("pin" in pinned, JSON.stringify(pinned).slice(0, 300));
  assert.deepEqual([waits, seen.limited, seen.inspects.size], [[], 0, 50]);
});

test("a key's pace: as many at once as the window holds, then each when the window has room; monid's hold on the key holds every read; a read due past the save's time is not sent", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const pace = monidPace({ windowMs: 1_000, limit: 3 });
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); t.mock.timers.tick(ms); };
  const end = 1_000_000 + 10_000;
  for (let n = 0; n < 5; n++) assert.equal(await pace.slot(end, sleep), true);
  assert.deepEqual(waits, [1_000], "three at once, then two together in the next window");
  waits.length = 0;
  t.mock.timers.setTime(1_000_000 + 3_000);
  pace.hold(500);
  for (let n = 0; n < 3; n++) assert.equal(await pace.slot(end, sleep), true);
  assert.deepEqual(waits, [500], "all three slots are due as soon as the hold ends");
  waits.length = 0;
  assert.equal(await pace.slot(1_000_000 + 4_500, sleep), false, "due at the save's end: not sent");
  assert.equal(await pace.slot(end, sleep), true);
  assert.deepEqual(waits, [1_000], "the fourth read waits a full window after the hold");
  for (let n = 0; n < 2; n++) assert.equal(await pace.slot(end, sleep), true);
  assert.deepEqual(waits, [1_000], "the refusal leaves all three slots free in the next window");
  // A read's own wait (a 5xx, an unanswered read) is waited first.
  waits.length = 0;
  t.mock.timers.setTime(1_000_000 + 8_000);
  assert.equal(await pace.slot(end, sleep, undefined, 700), true);
  assert.deepEqual(waits, [700]);
});

test("a clock tick during a slot check does not delay a read when there is room", async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now++);
  const pace = monidPace({ windowMs: 60_000, limit: 55 });
  const waits = [];
  const sleep = async (ms) => void waits.push(ms);
  for (let read = 0; read < 50; read++) assert.equal(await pace.slot(1_045_000, sleep), true);
  assert.deepEqual(waits, []);
});

test("a Monid sleep that leaves the clock unchanged returns after one wait", async (t) => {
  const start = 1_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const pace = monidPace({ windowMs: 1_000, limit: 1 });
  const waits = [];
  const sleep = async (ms) => {
    assert.equal(waits.length, 0, "a sleep that leaves the clock unchanged is called only once");
    waits.push(ms);
  };
  assert.equal(await pace.slot(start + 5_000, sleep, undefined, 700), true);
  assert.deepEqual(waits, [700]);
});

test("a Monid slot delegates a wait to the injected sleep once", async (t) => {
  const start = 1_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const pace = monidPace({ windowMs: 1_000, limit: 1 });
  const waits = [];
  const sleep = async (ms) => {
    waits.push(ms);
    t.mock.timers.tick(waits.length === 1 ? 1 : ms);
  };
  assert.equal(await pace.slot(start + 5_000, sleep, undefined, 700), true);
  assert.deepEqual(waits, [700]);
});

test("a ticking clock preserves the retry delay and full-window wait", async (t) => {
  let now = 1_000_000;
  const end = now + 5_000;
  t.mock.method(Date, "now", () => now++);
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); now += ms; };
  const retry = monidPace({ windowMs: 1_000, limit: 1 });
  assert.equal(await retry.slot(end, sleep, undefined, 700), true);
  assert.deepEqual(waits, [700]);

  const windowMs = 1_000;
  const full = monidPace({ windowMs, limit: 1 });
  assert.equal(await full.slot(end, sleep), true);
  const first = Date.now();
  assert.equal(await full.slot(end, sleep), true);
  assert.ok(Date.now() >= first + windowMs, "the second send is at least one window after the first");
});

function pacedInspects(windowMs) {
  const sent = [];
  const client = monidClient({ key: KEY, pace: monidPace({ windowMs, limit: 1 }), fetch: async () => {
    sent.push(Date.now());
    return Response.json({});
  } });
  return { sent, inspect: (signal) => client.inspect({ provider: "faux", endpoint: "/person/enrich" }, signal) };
}

function mockMonidTime(t, now) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const timerNow = Date.now.bind(Date);
  let elapsed = 0;
  let wallOffset = 0;
  // A wall-clock step must not move the pending timers or the elapsed clock.
  const wall = t.mock.method(Date, "now", () => timerNow() + wallOffset);
  const monotonic = t.mock.method(performance, "now", () => elapsed);
  syncBuiltinESMExports();
  t.after(() => {
    wall.mock.restore();
    monotonic.mock.restore();
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  return {
    tick(ms) { elapsed += ms; t.mock.timers.tick(ms); },
    stepWall(ms) { wallOffset += ms; },
  };
}

for (const [name, windowMs, shortfall] of [["a second wake in the same millisecond", 1_000, 1],
  ["a five-millisecond shortfall in a five-second window", 5_000, 5]]) {
  test(`the default Monid sleep waits through ${name}`, async (t) => {
    const start = 1_000_000;
    const due = start + windowMs;
    const clock = mockMonidTime(t, start);
    const { sent, inspect } = pacedInspects(windowMs);
    await inspect();
    const pending = inspect();
    assert.deepEqual(sent, [start]);

    clock.stepWall(-shortfall);
    clock.tick(windowMs);
    await nextTurn();
    if (shortfall === 1) {
      clock.stepWall(-1);
      clock.tick(1);
      await nextTurn();
    }
    clock.tick(shortfall);
    await pending;
    assert.deepEqual(sent, [start, due], "the second read waits until the full window elapses");
  });
}

test("a one-second default Monid sleep ends at its monotonic cap after a ten-second backward step", async (t) => {
  const windowMs = 1_000;
  const step = 10_000;
  const slack = 3;
  const clock = mockMonidTime(t, 1_000_000);
  const { inspect } = pacedInspects(windowMs);
  await inspect();
  let elapsed;
  const pending = inspect().then(() => { elapsed = performance.now(); });
  clock.tick(500);
  clock.stepWall(-step);
  clock.tick(500);
  await nextTurn();
  clock.tick(slack);
  await nextTurn();
  // Let a regressed sleep complete too, so the assertion reports its elapsed time.
  if (elapsed === undefined) clock.tick(step - slack);
  await pending;
  assert.equal(elapsed, windowMs + slack, "the backward step cannot extend the wait past its monotonic cap");
});

test("the default Monid sleep removes its abort listener on a normal wake or abort", async (t) => {
  const clock = mockMonidTime(t, 1_000_000);
  for (const abort of [true, false]) {
    const { sent, inspect } = pacedInspects(1_000);
    const controller = new AbortController();
    const { signal } = controller;
    await inspect();
    const pending = inspect(signal);
    assert.equal(getEventListeners(signal, "abort").length, 1);
    if (abort) controller.abort();
    else clock.tick(1_000);
    await pending;
    assert.equal(sent.length, abort ? 1 : 2);
    assert.equal(getEventListeners(signal, "abort").length, 0);
  }
});

test("monid's hold on a key holds every save's reads on it: a 429's whole Retry-After, and RateLimit-Remaining 0 until RateLimit-Reset", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 2_000_000 });
  for (const headers of [{ status: 429, headers: { "retry-after": "30" } }, { status: 200, headers: { "ratelimit-remaining": "0", "ratelimit-reset": "30" } }]) {
    const shared = monidReads();
    let first = true;
    const once = async (url, init) => {
      if (!first) return fakeMonid(url, init);
      first = false;
      const res = await fakeMonid(url, init);
      return new Response(headers.status === 429 ? JSON.stringify({ message: "Rate limited." }) : await res.text(), headers);
    };
    const waits = [];
    const sleep = async (ms) => { waits.push(ms); t.mock.timers.tick(ms); };
    const pinned = await pinMonid([ENRICH], { key: KEY, fetch: once, shared, sleep, budgetMs: 120_000 });
    assert.ok("pin" in pinned, JSON.stringify(pinned));
    const after = await pinMonid(["monid:apollo/people/match"], { key: KEY, fetch: once, shared, sleep, budgetMs: 120_000 });
    assert.ok("pin" in after);
    assert.deepEqual(waits, [30_000], `hold from ${headers.status}`);
    // A save whose time ends inside the hold is refused at once, unsent.
    const short = await pinMonid(["monid:apollo/organizations/enrich"], { key: KEY, fetch: async () => assert.fail("sent inside monid's hold"), shared: (shared.paces.forEach((pace) => pace.hold(30_000)), shared), sleep, budgetMs: 1_000 });
    assert.deepEqual(short.refused, [{ tool: "monid:apollo/organizations/enrich", message: "monid:apollo/organizations/enrich could not be pinned: monid's listing of it could not be read (not sent: the key's reads under monid's rate are spent for this save's time; saved again in 30 s or later, it reads on from what this save read).", cause: "unread" }]);
  }
});

test("a read waiting its turn that another read's 429 holds waits out the hold too, or is not sent when the hold runs past its save's time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 3_000_000 });
  const pace = monidPace({ windowMs: 1_000, limit: 3 });
  const waits = [];
  // While this read waits its 2 s (a 503's), another read on the key is answered 429 with Retry-After 5.
  const sleep = async (ms) => {
    waits.push(ms);
    if (waits.length === 1) pace.hold(5_000);
    t.mock.timers.tick(ms);
  };
  assert.equal(await pace.slot(3_000_000 + 10_000, sleep, undefined, 2_000), true);
  assert.deepEqual(waits, [2_000, 3_000], "woken inside the hold, it waits for the hold's end");
  waits.length = 0;
  const tooLate = async (ms) => {
    waits.push(ms);
    pace.hold(20_000);
    t.mock.timers.tick(ms);
  };
  assert.equal(await pace.slot(3_000_000 + 10_000, tooLate, undefined, 2_000), false, "the hold runs past the save's time: not sent");
  assert.deepEqual(waits, [2_000]);
});

test("a grant a save could not pin says why as monid's read of it did: `unread` (its words: could not be read) for no answer, 408, 429 or a 5xx; `refused`, never in those words, for 401, 402, 403, another 4xx or one monid does not list", async (t) => {
  const answering = (status) => async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/v1/endpoints" && typeof status === "string") return new Response(JSON.stringify({ message: `answered ${status}` }), { status: Number(status) });
    if (path !== "/v1/inspect" || typeof status !== "number") return fakeMonid(url, init);
    return new Response(JSON.stringify({ message: `answered ${status}` }), { status });
  };
  const unread = (status) => ({ tool: ENRICH, message: `${ENRICH} could not be pinned: monid's listing of it could not be read (monid answered ${status}: answered ${status}).`, cause: "unread" });
  const refused = (said) => ({ tool: ENRICH, message: `${ENRICH} could not be pinned: monid refused to read it (${said}).`, cause: "refused" });
  const cases = [
    [401, refused("monid refused the key (401): answered 401")],
    [402, refused("the monid wallet's balance is too low for this call (402): answered 402")],
    [403, refused("monid answered 403: answered 403")],
    [400, refused("monid answered 400: answered 400")],
    [422, refused("monid answered 422: answered 422")],
    [408, unread(408)],
    [429, unread(429)],
    [500, unread(500)],
    [502, unread(502)],
    [503, unread(503)],
  ];
  for (const [status, expected] of cases) {
    await t.test(String(status), async () => {
      const pinned = await pinMonid([ENRICH], { key: KEY, fetch: answering(status), sleep: async () => {} });
      assert.deepEqual(pinned.refused, [expected]);
      if (expected.cause === "refused") assert.ok(!expected.message.includes("could not be read"), "a refusal is never in the words of a read that may answer otherwise");
    });
  }
  await t.test("monid out of reach", async () => {
    const pinned = await pinMonid([ENRICH], { key: KEY, fetch: async () => Promise.reject(new TypeError("fetch failed")), sleep: async () => {} });
    assert.deepEqual(pinned.refused, [{ tool: ENRICH, message: `${ENRICH} could not be pinned: monid's listing of it could not be read (monid could not be reached: fetch failed).`, cause: "unread" }]);
  });
  await t.test("no time left in the save", async () => {
    const pinned = await pinMonid([ENRICH], { key: KEY, fetch: fakeMonid, budgetMs: 0 });
    assert.deepEqual(pinned.refused, [{ tool: ENRICH, message: `${ENRICH} could not be pinned: monid's listing of it could not be read (no answer within the save's time).`, cause: "unread" }]);
  });
  await t.test("an endpoint monid does not list (404), a provider it lists nothing for", async () => {
    const pinned = await pinMonid(["monid:faux/nowhere", "monid:nobody/*"], { key: KEY, fetch: fakeMonid });
    assert.deepEqual(pinned.refused, [
      { tool: "monid:nobody/*", message: "monid lists no endpoint of a provider nobody.", cause: "refused" },
      { tool: "monid:faux/nowhere", message: "monid lists no endpoint /nowhere of a provider faux.", cause: "refused" },
    ]);
  });
  await t.test("the listing: 503, then 403", async () => {
    assert.deepEqual((await pinMonid(["monid:apollo/*"], { key: KEY, fetch: answering("503"), sleep: async () => {} })).refused, [{ tool: "monid:apollo/*", message: "monid:apollo/* could not be pinned: monid's listing could not be read (monid answered 503: answered 503).", cause: "unread" }]);
    assert.deepEqual((await pinMonid(["monid:apollo/*"], { key: KEY, fetch: answering("403") })).refused, [{ tool: "monid:apollo/*", message: "monid:apollo/* could not be pinned: monid refused to list its endpoints (monid answered 403: answered 403).", cause: "refused" }]);
  });
  await t.test("a rule of this server's: no key", async () => {
    assert.equal((await pinMonid([ENRICH], { key: undefined })).refused[0].cause, undefined);
  });
});

test("an inspect one save read is kept for the server's saves for a day: a save after the listing's minute reads on, not again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 2_000_000 });
  const sent = [];
  const counted = async (url, init) => {
    const path = new URL(url).pathname;
    sent.push(path === "/v1/inspect" ? JSON.parse(init.body).endpoint : path);
    return fakeMonid(url, init);
  };
  const shared = monidReads();
  assert.ok("pin" in (await pinMonid([ENRICH, "monid:apollo/*"], { key: KEY, fetch: counted, shared })));
  const first = sent.length;
  t.mock.timers.setTime(2_000_000 + 2 * 60_000);
  assert.ok("pin" in (await pinMonid([ENRICH, "monid:apollo/*"], { key: KEY, fetch: counted, shared })));
  assert.deepEqual(sent.slice(first).filter((one) => one !== "/v1/endpoints"), [], "two minutes on: the listing is read again, no endpoint inspected again");
  assert.ok(sent.slice(first).includes("/v1/endpoints"), "the listing, kept a minute, is read again");
  t.mock.timers.setTime(2_000_000 + 25 * 3_600_000);
  assert.ok("pin" in (await pinMonid([ENRICH], { key: KEY, fetch: counted, shared })));
  assert.equal(sent.at(-1), "/person/enrich", "a day on, read again");
});

test("an endpoint's input keeps its local references: each part's $ref rebased to where the part sits in the tool's input", async () => {
  const person = { type: "object", properties: { name: { type: "string" } } };
  const body = { $schema: "https://json-schema.org/draft/2020-12/schema", $defs: { Person: person }, type: "object", properties: { who: { $ref: "#/$defs/Person" }, nested: { $ref: "#" }, named: { $ref: "#person" }, remote: { $ref: "https://example.test/s.json#/x" } } };
  const withRefs = async (url, init) => {
    const res = await fakeMonid(url, init);
    if (new URL(url).pathname !== "/v1/inspect") return res;
    return new Response(JSON.stringify({ ...(await res.json()), input: { body } }), { status: 200 });
  };
  const pinned = await pinMonid([ENRICH], { key: KEY, fetch: withRefs });
  assert.deepEqual(pinned.pin[ENRICH].input.properties.body, { $defs: { Person: person }, type: "object", properties: { who: { $ref: "#/properties/body/$defs/Person" }, nested: { $ref: "#/properties/body" }, named: { $ref: "#person" }, remote: { $ref: "https://example.test/s.json#/x" } } });
  // A schema with its own $id is a resource of its own: its local references resolve inside it, and stay as they are.
  const own = { $id: "https://example.test/body", $defs: { Person: person }, type: "object", properties: { who: { $ref: "#/$defs/Person" } } };
  const inner = { type: "object", properties: { card: { $id: "https://example.test/card", $defs: { Person: person }, $ref: "#/$defs/Person" }, who: { $ref: "#/$defs/Person" } }, $defs: { Person: person } };
  for (const [given, expected] of [[own, own], [inner, { ...inner, properties: { ...inner.properties, who: { $ref: "#/properties/body/$defs/Person" } } }]]) {
    const named = async (url, init) => {
      const res = await fakeMonid(url, init);
      if (new URL(url).pathname !== "/v1/inspect") return res;
      return new Response(JSON.stringify({ ...(await res.json()), input: { body: given } }), { status: 200 });
    };
    assert.deepEqual((await pinMonid([ENRICH], { key: KEY, fetch: named })).pin[ENRICH].input.properties.body, expected);
  }
});

test("an endpoint's input values are data, not schema: a $ref inside const, enum, default or examples is left as monid gave it", async () => {
  const literal = { $ref: "#/x" };
  const body = { type: "object", properties: { kind: { const: literal }, pick: { enum: [literal, "plain"] }, filter: { type: "object", default: literal, examples: [literal] }, who: { $ref: "#/$defs/P" } }, $defs: { P: { type: "string" } } };
  const withValues = async (url, init) => {
    const res = await fakeMonid(url, init);
    if (new URL(url).pathname !== "/v1/inspect") return res;
    return new Response(JSON.stringify({ ...(await res.json()), input: { body } }), { status: 200 });
  };
  const pinned = await pinMonid([ENRICH], { key: KEY, fetch: withValues });
  assert.deepEqual(pinned.pin[ENRICH].input.properties.body, { ...body, properties: { ...body.properties, who: { $ref: "#/properties/body/$defs/P" } } }, "only the schema's own reference is rebased");
  // A property named as a value keyword is a property: its schema's reference is rebased.
  const named = { type: "object", properties: { default: { $ref: "#/$defs/P" }, enum: { type: "string", enum: [literal] } }, $defs: { P: { type: "string" } } };
  const withNames = async (url, init) => {
    const res = await fakeMonid(url, init);
    if (new URL(url).pathname !== "/v1/inspect") return res;
    return new Response(JSON.stringify({ ...(await res.json()), input: { body: named } }), { status: 200 });
  };
  const byName = await pinMonid([ENRICH], { key: KEY, fetch: withNames });
  assert.deepEqual(byName.pin[ENRICH].input.properties.body, { ...named, properties: { default: { $ref: "#/properties/body/$defs/P" }, enum: named.properties.enum } });
});

test("a run: a sync provider's output with its cost in dollars; an async one read until COMPLETED; each sent once", async () => {
  const now = await monid().run({ provider: "faux", endpoint: "/person/enrich", input: { body: { name: "Ada" } } });
  assert.deepEqual([now.status, now.output, now.cost], ["COMPLETED", { full_name: "Ada" }, { value: 0.003, currency: "USD" }]);
  sleeps.length = 0;
  const from = calls.length;
  const later = await monid({ pollMs: 1500 }).run({ provider: "faux", endpoint: "/tweets" });
  assert.deepEqual([later.status, later.output, later.cost], ["COMPLETED", [{ text: "a tweet" }], { value: 0.012, currency: "USD" }]);
  assert.deepEqual(sent(from), ["POST /v1/run", `GET /v1/runs/${later.runId}`, `GET /v1/runs/${later.runId}`]);
  assert.deepEqual(sleeps, [1500, 1500]);
});

test("a refusal is an error in words: the wallet (402), the workspace's budget (BLOCKED), FAILED, TIMED_OUT, the provider's 404, a wrong key", async () => {
  const run = (endpoint, key = KEY) => monid({ key }).run({ provider: "faux", endpoint });
  const wallet = await run("/wallet");
  assert.deepEqual([wallet.status, /wallet's balance is too low/.test(wallet.error)], [402, true], wallet.error);
  const budget = await run("/budget");
  assert.match(budget.error, /\(BLOCKED\): The workspace's monthly budget is spent\./);
  assert.deepEqual(budget.controls, [{ type: "BUDGET" }]);
  assert.match((await run("/broken")).error, /failed inside monid \(FAILED\)/);
  const late = await run("/late");
  assert.deepEqual([late.status, /TIMED_OUT/.test(late.error)], [408, true]);
  const missing = await run("/missing");
  assert.deepEqual([missing.status, missing.cost], [404, { value: 0, currency: "USD" }]);
  assert.match(missing.error, /No match found for the given query \(monid charges nothing/);
  assert.match((await run("/person/enrich", "not-a-secret")).error, /refused the key \(401\)/);
});

test("a gateway's web page in place of an answer never reaches the model: monid's own 504 says the run may have gone ahead and is not sent again; a provider's 504 page says retry later, uncharged", async () => {
  const from = calls.length;
  const gateway = await monid().run({ provider: "faux", endpoint: "/gateway", input: { body: { name: "Ada" } } });
  assert.equal(gateway.error, "monid answered 504: monid's gateway timed out (504): the run may have gone ahead at monid, and is not sent again");
  assert.equal(gateway.status, 504);
  assert.equal(chargeOf(gateway), null, "it may have run: its charge is unknown, never $0");
  assert.deepEqual(sent(from), ["POST /v1/run"], "sent once, never again");
  const provider = await monid().run({ provider: "picky", endpoint: "/search", input: { body: { shape: "gateway" } } });
  assert.equal(provider.error, "the provider answered 504: the provider's gateway timed out (504); retry later (monid charges nothing for a provider's error)");
  assert.equal(chargeOf(provider), 0);
  for (const answer of [gateway, provider]) assert.doesNotMatch(JSON.stringify(answer), /<|html|center/i);
  // A page in another status, and one that is not a page, said as words.
  assert.equal(providerWords(GATEWAY_PAGE, KEY, 500), "the provider answered with a web page, not JSON (500)");
  assert.equal(providerWords("upstream says 1 < 2", KEY, 400), "upstream says 1 < 2");
});

test("an async run monid's reads keep failing for (a gateway's 504 pages) is stopped early, not waited on to the deadline; a stop monid won't take (409) reads the run once more and answers as it ended, else says it may still bill", async () => {
  const reads = (from) => calls.slice(from).filter((call) => /^\/v1\/runs\//.test(call.path)).map((call) => `${call.method} ${call.path.replace(/run\d+/, "<run>")}`);
  // The reads fail for longer than unreadMs, well before the wait's end: stopped then, the stop refused, the run read.
  const from = calls.length;
  const ended = await monid({ pollMs: 1, unreadMs: 30, waitMs: 60_000 }).run({ provider: "faux", endpoint: "/stuck" });
  assert.deepEqual([ended.status, ended.output, ended.cost], ["COMPLETED", { rows: 1 }, { value: 0.002, currency: "USD" }], JSON.stringify(ended));
  assert.deepEqual(reads(from).slice(-2), ["POST /v1/runs/<run>/stop", "GET /v1/runs/<run>"]);
  assert.equal(chargeOf(ended), 0.002, "settled at what it cost");
  const gone = await monid({ pollMs: 1, unreadMs: 30, waitMs: 60_000 }).run({ provider: "faux", endpoint: "/stuck-gone" });
  assert.match(gone.error, /^the run could not be read for 0 s \(monid's last read: 504\); monid would not stop it \(409: it may not be stoppable\), and it may still run and bill what it uses$/);
  assert.equal(chargeOf(gone), null, "unknown, never $0");
  assert.doesNotMatch(JSON.stringify(gone), /<|html/i);
});

test("an async run whose reads hang unanswered is stopped once the first hanging read has been out unreadMs: a read is held to what is left of it, never a request's whole limit", { timeout: 10_000 }, async () => {
  const from = calls.length;
  // A request's own limit (requestMs) is 20 s: were a hanging read given all of it, this test would time out.
  const ended = await monid({ pollMs: 1, unreadMs: 200, requestMs: 20_000, waitMs: 60_000 }).run({ provider: "faux", endpoint: "/stuck-hang" });
  assert.deepEqual([ended.status, ended.cost], ["COMPLETED", { value: 0.002, currency: "USD" }], JSON.stringify(ended));
  const reads = calls.slice(from).filter((call) => /^\/v1\/runs\//.test(call.path)).map((call) => `${call.method} ${call.path.replace(/run\d+/, "<run>")}`);
  assert.deepEqual(reads, ["GET /v1/runs/<run>", "POST /v1/runs/<run>/stop", "GET /v1/runs/<run>"], "one hanging read, then the stop and the read after it");
});

for (const { name, wallAtAbort, elapsedAtAbort, waits } of [
  { name: "the wall clock is one millisecond behind the read timer", wallAtAbort: 199, elapsedAtAbort: 200, waits: [1] },
  { name: "less than a minimum read remains", wallAtAbort: 198, elapsedAtAbort: 198.5, waits: [1, 1.5] },
]) {
  test(`a hanging poll uses the unread window when ${name}`, async (t) => {
    let wall = 1_000_000;
    let elapsed = 0;
    let firstRead;
    let timers = 0;
    const delay = AbortSignal.timeout.bind(AbortSignal);
    const slept = [];
    const reads = [];
    t.mock.method(Date, "now", () => Math.floor(wall));
    t.mock.method(performance, "now", () => elapsed);
    t.mock.method(AbortSignal, "timeout", (ms) => {
      if (ms > 200) return delay(ms);
      const timer = new AbortController();
      const first = timers++ === 0;
      queueMicrotask(() => {
        wall += first ? wallAtAbort : ms;
        elapsed += first ? elapsedAtAbort : ms;
        timer.abort(new DOMException("the read timed out", "TimeoutError"));
      });
      return timer.signal;
    });
    const ended = await monid({
      pollMs: 1, unreadMs: 200, requestMs: 20_000, waitMs: 60_000,
      sleep: async (ms) => {
        slept.push(ms);
        assert.ok(slept.length <= 3, "the poll should have reached its unread deadline");
        wall += ms;
        elapsed += ms;
      },
      fetch: (url, init) => {
        const path = new URL(url).pathname.replace(/run\d+/, "<run>");
        if (path.startsWith("/v1/runs/")) {
          firstRead ??= elapsed;
          reads.push([`${init.method} ${path}`, elapsed - firstRead]);
        }
        return fakeMonid(url, init);
      },
    }).run({ provider: "faux", endpoint: "/stuck-hang" });
    assert.deepEqual(reads, [["GET /v1/runs/<run>", 0], ["POST /v1/runs/<run>/stop", 200], ["GET /v1/runs/<run>", 200]]);
    assert.deepEqual(slept, waits);
    assert.deepEqual([ended.status, ended.cost], ["COMPLETED", { value: 0.002, currency: "USD" }], JSON.stringify(ended));
  });
}

test("what a run charged: its cost; nothing when monid charged nothing; unknown, never $0, when it may have charged", async () => {
  const charged = async (endpoint, extra = {}, signal) => chargeOf(await monid(extra).run({ provider: "faux", endpoint, input: { body: { name: "Ada" } } }, signal));
  assert.deepEqual(await Promise.all(["/person/enrich", "/tweets", "/missing"].map((endpoint) => charged(endpoint))), [0.003, 0.012, 0], "reported: a micro-dollar charge in dollars, a provider's error at $0");
  assert.deepEqual(await Promise.all(["/wallet", "/budget"].map((endpoint) => charged(endpoint))), [undefined, undefined], "refused as sent, or blocked: never ran");
  assert.equal(await charged("/person/enrich", { key: "not-a-secret" }), undefined, "a wrong key runs nothing");
  assert.deepEqual(await Promise.all(["/broken", "/late"].map((endpoint) => charged(endpoint))), [null, null], "FAILED and TIMED_OUT say no cost");
  assert.equal(await charged("/slow", {}, AbortSignal.abort()), undefined, "stopped by its caller and read to its end: monid's record says STOPPED with no cost, which it bills nothing for");
  assert.equal(await charged("/slow", { stopReadMs: 0 }, AbortSignal.abort()), null, "stopped by its caller and not read after: it may have used some");
  assert.equal(await charged("/person/enrich", { fetch: async () => { throw new Error("offline"); } }), null, "it may have gone ahead");
});

test("what one call is held at: a per-call price and its flat fee; nothing for every other price, a per-unit matrix and a tiered one included, which are priced by usage", () => {
  const usd = (value) => ({ value, currency: "USD" });
  assert.equal(fixedUsd({ type: "PER_CALL", amount: usd(0.026) }), 0.026);
  assert.equal(fixedUsd({ type: "PER_CALL", amount: usd(0.002), flatFee: usd(0.001) }), 0.003, "a flat fee is part of every call");
  for (const price of [
    { type: "PER_RESULT", amount: usd(0.001) },
    { type: "PER_RESULT", amount: usd(0.00012), flatFee: usd(0.012) },
    { type: "PER_UNIT", amount: usd(0.5), per: 1, unit: "credit" },
    { type: "METERED", amount: usd(0.1), per: { unit: "MINUTE", count: 1 } },
    { type: "PER_CALL", amount: { value: 1, currency: "EUR" } },
    { type: "PER_CALL", amount: usd(0.01), flatFee: { value: 1, currency: "EUR" } },
    { type: "PER_UNIT_MATRIX", unit: "result", per: 20, variants: [{ when: { route: "a" }, price: { type: "PER_CALL", amount: usd(0.0006) } }, { when: { route: "b" }, price: { type: "PER_CALL", amount: usd(0.0012) } }] },
    { type: "TIERED", default: { type: "PER_CALL", amount: usd(0.01) }, tiers: [{ label: "Pages", selector: { label: "Pages", key: "pages", in: "output" }, price: { type: "PER_CALL", amount: usd(0.02) } }] },
    { type: "TIERED", default: { type: "PER_RESULT", amount: usd(0.1) }, tiers: [] },
    undefined,
  ]) {
    assert.equal(fixedUsd(price), undefined, JSON.stringify(price));
  }
});

test("monid's own anyapi searches (inspect answers read from monid, cut short): each a per-unit matrix, pinned priced by usage with a warning, whatever its dearest variant; its input the body monid gives", async () => {
  const inspected = JSON.parse(await readFile(new URL("./fixtures/monid-anyapi-inspect.json", import.meta.url), "utf8"));
  const answer = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const asked = JSON.parse(init.body);
    return path === "/v1/inspect" && inspected[asked.endpoint] ? new Response(JSON.stringify(inspected[asked.endpoint]), { status: 200 }) : new Response("{}", { status: 404 });
  };
  for (const endpoint of ["/twitter.search", "/reddit.search"]) {
    const { price } = inspected[endpoint];
    assert.equal(price.type, "PER_UNIT_MATRIX");
    // The route picks the variant, and with no route monid's source charges what it charges: its dearest variant
    // (reddit's $0.0012) bounds nothing.
    assert.ok(price.variants.some((variant) => variant.when.route === false), endpoint);
    assert.equal(fixedUsd(price), undefined, endpoint);
  }
  const grants = ["monid:anyapi/twitter.search", "monid:anyapi/reddit.search"];
  const pinned = await pinMonid(grants, { key: KEY, fetch: answer });
  assert.deepEqual(Object.values(pinned.pin).map((one) => one.usd), [null, null]);
  assert.deepEqual(pinned.warnings.map((warning) => [warning.tool, warning.reason]), [["monid:anyapi/reddit.search", "priced_by_usage"], ["monid:anyapi/twitter.search", "priced_by_usage"]]);
  // The tool's input is the body monid gives, its required field kept; `bodyType` is no part of it.
  const twitter = pinned.pin["monid:anyapi/twitter.search"].input;
  assert.deepEqual([Object.keys(twitter.properties), twitter.required, twitter.properties.body.required], [["body"], ["body"], ["query"]]);
  assert.ok(twitter.properties.body.properties.route.enum.includes("axolotl"));
});

test("a provider's error reaches the model in its own words, whatever its shape: a string, a detail beside an error, a nested object; cut of secret-shaped text and the key, and at its length", async () => {
  const words = async (shape) => (await monid().run({ provider: "picky", endpoint: "/search", input: { body: { shape } } })).error;
  assert.equal(await words("string"), "the provider answered 400: queryType must be one of Latest, Top (monid charges nothing for a provider's error)");
  assert.equal(await words("detail"), `the provider answered 400: {"error":"Bad Request","detail":"missing required field: route"} (monid charges nothing for a provider's error)`);
  assert.equal(await words("nested"), `the provider answered 400: {"error":{"code":"INVALID_ARGUMENT","message":"query is empty","field":"query"}} (monid charges nothing for a provider's error)`);
  assert.equal(await words("none"), "the provider answered 400: no message (monid charges nothing for a provider's error)");
  const secret = await words("secret");
  assert.match(secret, /^the provider answered 400: upstream rejected token \[redacted\] for this query \(monid charges/);
  assert.doesNotMatch(secret, /Wc3MhT8q/);
  const long = await words("long");
  assert.ok(long.length < PROVIDER_ERROR_MAX + 120, `${long.length} characters`);
  assert.match(long, /^the provider answered 400: x+\.\.\. \(monid charges nothing/);
  // A lone message is said as it is; the key the call went on never is, in any shape.
  assert.equal(providerWords({ message: "No match found", status: 404 }, KEY), "No match found");
  for (const error of [`bad key ${KEY}`, { error: `bad key ${KEY}` }, { message: `bad key ${KEY}`, request: { auth: KEY } }]) {
    assert.doesNotMatch(providerWords(error, KEY), new RegExp(KEY), JSON.stringify(error));
  }
});

test("a 429, monid's or a provider's, is marked with the wait it names: a Retry-After header, else a number its error gives, else its words; any other answer, or a 429 naming none, is not", async () => {
  const run = (endpoint, body, fetch = fakeMonid) => monidClient({ key: KEY, fetch }).run({ provider: endpoint === "/search" ? "picky" : "faux", endpoint, input: { body } });
  // AnyAPI's, as prod met it: the wait in its words, and no charge.
  const words = await run("/limited", {});
  assert.equal(rateWaitOf(words), 80881);
  assert.equal(chargeOf(words), 0);
  assert.equal(rateWaitOf(await run("/limited-header", { wait: 3600 })), 3600, "its Retry-After header");
  const answering = (status, record, headers = {}) => async () => new Response(JSON.stringify(record), { status, headers: { "content-type": "application/json", ...headers } });
  const provider = (error, httpStatus = 429) => ({ runId: "r1", status: "COMPLETED", output: null, providerResponse: { httpStatus, error }, billing: { reportedCost: { value: 0, unit: "MICRO_DOLLAR", currency: "USD" } } });
  assert.equal(rateWaitOf(await run("/x", {}, answering(429, provider({ message: "slow down", retry_after: 7200 })))), 7200, "a number its error gives");
  assert.equal(rateWaitOf(await run("/x", {}, answering(429, provider("slow down")))), undefined, "a 429 naming no wait");
  // monid's own limit on the key, refused as sent: its Retry-After.
  const own = await run("/x", {}, answering(429, { message: "Rate limited." }, { "retry-after": "3" }));
  assert.equal(rateWaitOf(own), 3);
  assert.equal(chargeOf(own), undefined, "refused as sent: no charge");
  // A Retry-After written as an HTTP date: the seconds until it.
  const dated = rateWaitOf(await run("/x", {}, answering(429, provider("slow down"), { "retry-after": new Date(Date.now() + 7_200_000).toUTCString() })));
  assert.ok(dated >= 7_195 && dated <= 7_200, String(dated));
  // A provider's other refusal, even one whose words name a time, is no rate limit.
  assert.equal(rateWaitOf(await run("/x", {}, answering(400, provider("retry in 60 seconds", 400)))), undefined);
  assert.equal(rateWaitOf(await run("/search", { shape: "string" })), undefined);
});

test("a call is sent with maxCost in whole micro-dollars, rounded down; monid's refusal for it is no charge", async () => {
  const from = calls.length;
  const refused = await monid().run({ provider: "faux", endpoint: "/person/enrich", input: { body: { name: "Ada" } }, maxCost: 0.0029999 });
  assert.equal(calls[from].body.maxCost, 0.002999, "never more than it was given");
  assert.match(refused.error, /monid answered 400: Run not started: estimated cost ~\$0\.003 is above maxCost \$0\.002999/);
  assert.equal(chargeOf(refused), undefined, "refused as sent: charged nothing");
  const ran = await monid().run({ provider: "faux", endpoint: "/person/enrich", input: { body: { name: "Ada" } }, maxCost: 0.01 + 0.02 });
  assert.equal(calls.at(-1).body.maxCost, 0.03, "a sum's float noise is not a micro-dollar less");
  assert.equal(chargeOf(ran), 0.003);
});

test("under a cap, a pinned endpoint is refused before it is sent unless the run's spend plus what it holds and what the call is held at fits, as a model request is; one held counts against the next; with no cap it runs", async (t) => {
  const work = await scratch(t);
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, [MONID_KEY_ENV]: KEY };
  // A dear endpoint, held at its $1 price.
  const LOOKUP = "monid:faux/person/lookup";
  const pin = { [LOOKUP]: { description: "Look a person up.", input: { type: "object" }, usd: 1 } };
  const { tools: [tool] } = monidForClaim(pin, env, () => localWorkspace(work));
  const from = calls.length;
  let ids = 0;
  const run = (paid) => {
    const callId = `c${(ids += 1)}`;
    return bookedIn({ call: callId, paid }, () => tool.call({ body: { name: "Ada" } }, { callId, signal: new AbortController().signal, attempt: 0 }));
  };
  const said = (result) => JSON.parse(result.text);
  const full = await toolLedger(2);
  await full.spend(1.5);
  const refused = await run(full);
  assert.equal(refused.isError, true);
  assert.match(said(refused).error, /^spend_cap_reached: Not sent: this run has spent \$1\.50 of its \$2 cap, and the next step, monid:faux\/person\/lookup, could cost up to \$1 \(the price monid listed for it when the agent was saved\)\. Raise the cap to at least \$2\.50 to continue\.$/);
  assert.deepEqual(sent(from), [], "refused, not sent");
  // $0.50 spent: its price fits, it runs, and is booked at what monid charged ($1, its price).
  const room = await toolLedger(2);
  await room.spend(0.5);
  assert.equal(said(await run(room)).status, "COMPLETED", "0.5 + 1 fits: it runs");
  assert.deepEqual([sent(from), Math.round((room.spentUsd() - 0.5) * 1e6) / 1e6, room.heldUsd()], [["POST /v1/run"], 1, 0]);
  // Two at once: the first is held ($1), so the second is checked against it (0.5 + 1 + 1 > 2) and refused unsent.
  const both = await toolLedger(2);
  await both.spend(0.5);
  const [first, second] = await Promise.all([run(both), run(both)]);
  assert.deepEqual([[first, second].filter((r) => !r.isError).length, [first, second].filter((r) => r.isError && /spend_cap_reached/.test(said(r).error)).length, sent(from).length], [1, 1, 2]);
  assert.equal(said(await run(await toolLedger(undefined))).status, "COMPLETED", "with no cap, it runs");
});

test("each pricing type's hold and maxCost: a fixed price held at its pin, its flat fee in it, and sent at monid's price now; every price by usage, a matrix or tiered price an older save pinned as fixed included, held at monid's estimate for the call's input and sent with it", async (t) => {
  const work = await scratch(t);
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, [MONID_KEY_ENV]: KEY };
  const one = (usd) => ({ description: "An endpoint.", input: { type: "object" }, usd });
  const pin = {
    // A per-call price with a flat fee, pinned as a save pins it now ($0.002 + $0.001).
    "monid:priced/fee": one(0.003),
    // A fixed price monid has lowered since the save: held at its $1.50 pin, sent at $1, its price now.
    "monid:faux/person/lookup": one(1.5),
    // Priced by usage at the save: per result, per unit, metered.
    "monid:faux/person/search": one(null),
    "monid:metered/rows": one(null),
    "monid:priced/metered": one(null),
    // A per-unit matrix and a tiered price an older save pinned as fixed, at $0.0012: monid estimates each call higher.
    "monid:priced/matrix": one(0.0012),
    "monid:priced/tiered": one(0.0012),
  };
  const monidTools = monidForClaim(pin, env, () => localWorkspace(work), "run-holds", () => true);
  const ledger = await toolLedger(5);
  const held = {};
  for (const [i, [name, input]] of [
    ["monid:priced/fee", {}],
    ["monid:faux/person/lookup", { body: { name: "Ada" } }],
    ["monid:faux/person/search", { body: { name: "Ada", limit: 3 } }],
    ["monid:metered/rows", { body: { limit: 2 } }],
    ["monid:priced/metered", {}],
    ["monid:priced/matrix", { body: { route: "b" } }],
    ["monid:priced/tiered", {}],
  ].entries()) {
    const tool = monidTools.tools.find((one) => monidTools.catalogOf(one.name) === name);
    const callId = `h${i}`;
    const from = calls.length;
    const answer = await bookedIn({ call: callId, paid: ledger }, () => tool.call(input, { callId, signal: new AbortController().signal, attempt: 0 }));
    assert.equal(answer.isError, undefined, `${name}: ${answer.text}`);
    const run = calls.slice(from).filter((call) => call.path === "/v1/run").at(-1);
    const booked = paidBookings(await ledger.records()).filter((row) => row.call === callId && row.kind === "agentrun.tool_started");
    held[name] = { heldUsd: booked.at(-1).heldUsd, maxCost: run.body.maxCost };
  }
  assert.deepEqual(held, {
    "monid:priced/fee": { heldUsd: 0.003, maxCost: 0.003 },
    "monid:faux/person/lookup": { heldUsd: 1.5, maxCost: 1 },
    "monid:faux/person/search": { heldUsd: 0.003, maxCost: 0.003 },
    "monid:metered/rows": { heldUsd: 0.004, maxCost: 0.004 },
    "monid:priced/metered": { heldUsd: 0.01, maxCost: 0.01 },
    "monid:priced/matrix": { heldUsd: 0.002, maxCost: 0.002 },
    "monid:priced/tiered": { heldUsd: 0.0045, maxCost: 0.0045 },
  });
});

test("a usage-priced call monid estimates above an older save's pin runs at that estimate: held at it, sent with it as maxCost, settled at its charge, never refused for the stale pin", async (t) => {
  const work = await scratch(t);
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, [MONID_KEY_ENV]: KEY };
  const MATRIX = "monid:priced/matrix";
  const { tools: [tool] } = monidForClaim({ [MATRIX]: { description: "Search.", input: { type: "object" }, usd: 0.0012 } }, env, () => localWorkspace(work), "run-matrix", () => true);
  const ledger = await toolLedger(1);
  const from = calls.length;
  const answer = await bookedIn({ call: "m1", paid: ledger }, () => tool.call({ body: { route: "b" } }, { callId: "m1", signal: new AbortController().signal, attempt: 0 }));
  assert.equal(JSON.parse(answer.text).status, "COMPLETED", answer.text);
  // Its price read (an inspect: priced by usage now), its estimate read (maxCost 0, refused unrun), then the call at it.
  assert.deepEqual(calls.slice(from).map((call) => [call.path, call.body?.maxCost]), [["/v1/inspect", undefined], ["/v1/run", 0], ["/v1/run", 0.002]]);
  // The pin's hold given back unsent (no charge row), the estimate's read marked at $0 and given back, the call held at
  // the estimate and settled at its charge.
  const booked = paidBookings(await ledger.records()).filter((row) => row.call === "m1");
  assert.deepEqual(booked.map((row) => [row.kind, row.heldUsd ?? row.usd]), [["agentrun.tool_started", 0.0012], ["agentrun.tool_started", 0], ["agentrun.tool_started", 0.002], ["agentrun.tool_cost", 0.002]]);
  assert.equal(ledger.heldUsd(), 0);
  assert.equal(Math.round(ledger.spentUsd() * 1e6) / 1e6, 0.002);
});

test("a fixed price monid has raised past the agent's pin is refused unsent, in words that say to save the agent again: nothing is charged or run", async (t) => {
  const work = await scratch(t);
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, [MONID_KEY_ENV]: KEY };
  const LOOKUP = "monid:faux/person/lookup";
  const { tools: [tool] } = monidForClaim({ [LOOKUP]: { description: "Look a person up.", input: { type: "object" }, usd: 0.5 } }, env, () => localWorkspace(work));
  const ledger = await toolLedger(5);
  const from = calls.length;
  const answer = await bookedIn({ call: "p1", paid: ledger }, () => tool.call({ body: { name: "Ada" } }, { callId: "p1", signal: new AbortController().signal, attempt: 0 }));
  assert.deepEqual([answer.isError, JSON.parse(answer.text)], [true, { error: `${LOOKUP} was not sent: monid now prices it at $1 a call, above the $0.50 it was pinned at when the agent was saved. A call is never sent above its pin.` }]);
  assert.deepEqual(sent(from), [], "only its price was read");
  assert.deepEqual([ledger.spentUsd(), ledger.heldUsd()], [0, 0]);
  assert.deepEqual(paidBookings(await ledger.records()).map((row) => [row.kind, row.heldUsd ?? row.usd]), [["agentrun.tool_started", 0.5], ["agentrun.tool_cost", 0]], "held at its pin, settled at nothing");
});

test("a template eval's monid unavailable: every endpoint, fixed-price or priced by usage, answers as monid unreachable does, sends nothing, and holds or books nothing", async (t) => {
  const work = await scratch(t);
  // The faux and its key are there: the fake must answer in their place, never reach them.
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, [MONID_KEY_ENV]: KEY };
  const pin = {
    "monid:faux/person/lookup": { description: "Look a person up.", input: { type: "object" }, usd: 1 },
    "monid:faux/person/search": { description: "Search people.", input: { type: "object" }, usd: null },
  };
  const tools = monidForClaim(pin, env, () => localWorkspace(work), "run-1", () => true, "unavailable").tools;
  const from = calls.length;
  const ledger = await toolLedger(5);
  for (const [i, tool] of tools.entries()) {
    const callId = `c${i}`;
    const answer = await bookedIn({ call: callId, paid: ledger }, () => tool.call({ body: { name: "Ada" } }, { callId, signal: new AbortController().signal, attempt: 0 }));
    const name = Object.keys(pin)[i];
    assert.deepEqual([answer.isError, JSON.parse(answer.text)], [true, { error: `${name} was not sent: monid's price for it could not be read before the call (monid could not be reached: fetch failed).` }]);
  }
  assert.deepEqual(calls.slice(from), [], "nothing reached monid");
  assert.deepEqual([ledger.spentUsd(), ledger.heldUsd()], [0, 0], "nothing held or booked");
});

test("/usage by meter during a monid run in flight: tokens are the run's model cost, and no tool charge is reported until the call settles", { timeout: 90_000 }, async (t) => {
  const log = join(await scratch(t), "monid-calls.jsonl");
  withEnv(t, { MONID_API_KEY: KEY, AGENTRUN_TEST_FAUX_MONID_CALLS: log });
  const { api } = await serve(t, { faux: new URL("./fixtures/faux-priced.mjs", import.meta.url).pathname, fauxMonid: FAUX_MONID });
  assert.equal((await api("POST", "/agents", agent("slow", { tools: [SLOW], tool_settings: allowed(SLOW) }))).status, 201);
  const run = await api("POST", "/agents/slow/runs", { input: { content: "Run monid's /slow." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  // Sent (its mark is written before), and the request that called it priced on the run's timeline.
  const sent = async () => (await readFile(log, "utf8").catch(() => "")).includes('"path":"/v1/run"');
  for (let i = 0; !(await sent()) || !((await api("GET", `/runs/${id}`)).body.cost.usd > 0); i++) {
    assert.ok(i < 400, "the monid call is in flight after a priced request");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const cost = (await api("GET", `/runs/${id}`)).body.cost.usd;
  const meters = (await api("GET", "/usage?group_by=meter")).body.lines.map((line) => [line.meter, line.usd, line.unpriced_runs]);
  assert.deepEqual(meters, [["tokens", cost, 0]], "the model cost alone: never what the call is held at, never a negative token meter");
  assert.ok((await api("POST", `/runs/${id}/cancel`, {})).status < 300);
});

// The read after a stop monid took is bounded (STOP_READ_MS, 15 s), and so is each read in it (what is left of the 15 s,
// at most a stop's own limit): the caller is gone, so nothing else ends it. Each row runs on a clock the test moves, from
// monid's default bound (no stopReadMs given), and asserts the answer lands within 16 s of the stop.
for (const { row, after } of [
  { row: "its every read RUNNING", after: "running" },
  { row: "its every read hanging unanswered", after: "hang" },
]) {
  test(`a run its caller stopped, its stop taken and then ${row}, is answered within 16 s of the stop, its run's id kept`, async (t) => {
    let wall = 1_000_000;
    let stoppedAt;
    const limits = new Map();
    const reads = [];
    t.mock.method(Date, "now", () => wall);
    // A request's own limit, kept with its signal: a read left hanging ends at it, the clock moved by it.
    t.mock.method(AbortSignal, "timeout", (ms) => {
      const limit = new AbortController();
      limits.set(limit.signal, { limit, ms });
      return limit.signal;
    });
    const fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (/^\/v1\/runs\/[^/]+\/stop$/.test(path)) stoppedAt ??= wall;
      if (stoppedAt === undefined || init.method !== "GET" || !/^\/v1\/runs\//.test(path)) return fakeMonid(url, init);
      reads.push(wall - stoppedAt);
      assert.ok(reads.length < 50, `read past its bound: ${reads.join(", ")}`);
      if (after === "running") return Response.json({ runId: path.split("/")[3], status: "RUNNING" });
      const held = limits.get(init.signal);
      assert.ok(held, "a read after the stop has its own limit");
      wall += held.ms;
      held.limit.abort(new DOMException("the read timed out", "TimeoutError"));
      throw init.signal.reason;
    };
    const answered = await monidClient({ key: KEY, fetch, sleep: async (ms) => void (wall += ms) }).run({ provider: "faux", endpoint: "/slow" }, AbortSignal.abort());
    const took = wall - stoppedAt;
    assert.ok(took <= 16_000, `answered ${took} ms after the stop (reads at ${reads.join(", ")})`);
    assert.ok(took >= 14_000, `read for its bound, not cut short: ${took} ms`);
    assert.match(answered.error ?? "", /monid was asked to stop it/, JSON.stringify(answered));
    assert.match(String(answered.runId ?? ""), /^run\d+$/, "its run's id kept, to read it back by");
  });
}

test("a run its caller stops is asked to stop at monid and answers so; one that outlasts the wait is stopped too", async () => {
  const controller = new AbortController();
  const from = calls.length;
  const stopped = await monid({ sleep: async () => controller.abort() }).run({ provider: "faux", endpoint: "/slow" }, controller.signal);
  assert.match(stopped.error, /was stopped by the caller; monid was asked to stop it, and then: the run was stopped before it completed \(STOPPED\)/);
  // Read once more after the stop monid took, for how it ended and what it charged; never sent again.
  assert.deepEqual(sent(from), ["POST /v1/run", `POST /v1/runs/${stopped.runId}/stop`, `GET /v1/runs/${stopped.runId}`], "read to its end, never sent again");
  const outlasted = await monid({ waitMs: 50, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }).run({ provider: "faux", endpoint: "/slow" });
  assert.match(outlasted.error, /did not end in 0\.05 s; monid was asked to stop it/);
  assert.deepEqual(calls.slice(-2).map((call) => `${call.method} ${call.path}`), [`POST /v1/runs/${outlasted.runId}/stop`, `GET /v1/runs/${outlasted.runId}`]);
});

test("at the deadline the stop goes at once: after a sleep that spent the whole wait nothing is read, and a slow read is cut at the deadline", async () => {
  const waitMs = 300;
  let from = calls.length;
  let start = Date.now();
  // The deadline's own timing: the read after a stop monid took (stopReadMs) is left out here.
  const spent = await monid({ waitMs, stopReadMs: 0, sleep: () => new Promise((resolve) => setTimeout(resolve, waitMs + 20)) }).run({ provider: "faux", endpoint: "/slow" });
  assert.match(spent.error, /did not end in 0\.3 s; monid was asked to stop it/);
  assert.deepEqual(sent(from), ["POST /v1/run", `POST /v1/runs/${spent.runId}/stop`], "no read past the deadline");
  assert.ok(Date.now() - start < waitMs + 200, `stopped ${Date.now() - start} ms after the start`);
  // Each read hangs until its limit: the one the deadline leaves, never the 30 s a read gets on its own.
  const reads = [];
  const slowReads = (url, init = {}) => {
    if ((init.method ?? "GET") !== "GET") return fakeMonid(url, init);
    const read = { at: Date.now() };
    reads.push(read);
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject((read.cut = Date.now(), init.signal.reason)), { once: true }));
  };
  from = calls.length;
  start = Date.now();
  // A read's limit is an unref'd timer, as a socket would hold the loop: this holds it in the socket's place.
  const held = setInterval(() => {}, 1_000);
  const slow = await monid({ waitMs, stopReadMs: 0, fetch: slowReads }).run({ provider: "faux", endpoint: "/slow" }).finally(() => clearInterval(held));
  assert.match(slow.error, /did not end in 0\.3 s; monid was asked to stop it/);
  assert.deepEqual(sent(from), ["POST /v1/run", `POST /v1/runs/${slow.runId}/stop`]);
  assert.ok(reads.length >= 1 && reads.every((read) => read.cut !== undefined && read.cut - start <= waitMs + 150), JSON.stringify(reads.map((read) => [read.at - start, read.cut - start])));
  assert.ok(Date.now() - start < waitMs + 250, `stopped ${Date.now() - start} ms after the start`);
});

test("a cut answer whose whole copy cannot be filed still answers, cut and saying so", async (t) => {
  const work = await scratch(t);
  await mkdir(join(work, "evidence"), { recursive: true });
  await writeFile(join(work, "evidence", "monid"), "a file where the directory would go");
  const huge = await monid().run({ provider: "faux", endpoint: "/huge" });
  const text = await monidText(huge, localWorkspace(work), "run");
  assert.equal(text.indexOf("\n[cut at"), CLIP);
  // The Workspace's code and the port's own line for it, never the error's message (which names paths).
  const said = /the whole answer could not be saved \(([A-Z_]+): ([^)]+)\)\]$/.exec(text);
  assert.ok(said, text.slice(-200));
  assert.equal(said[2], WORKSPACE_ERRORS[said[1]], "the port's line for its code");
  assert.ok(!said[2].includes(work), "no path of the server's");
});

test("a run's answer over 60,000 characters is cut, the whole of it filed as evidence/monid/<run id>.json", async (t) => {
  const work = await scratch(t);
  const huge = await monid().run({ provider: "faux", endpoint: "/huge" });
  const text = await monidText(huge, localWorkspace(work), "run");
  assert.ok(text.endsWith(`the whole answer is in the run's files at evidence/monid/${huge.runId}.json]`), text.slice(-200));
  assert.equal(text.indexOf("\n[cut at"), CLIP);
  assert.deepEqual(JSON.parse(await readFile(join(work, "evidence", "monid", `${huge.runId}.json`), "utf8")), huge);
});

test("a pinned endpoint's answer reaches a script whole as its value, an object at any length up to SCRIPT_VALUE_MAX; the model's text is cut as before", async (t) => {
  const work = await scratch(t);
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: FAUX_MONID, [MONID_KEY_ENV]: KEY };
  const HUGE = "monid:faux/huge";
  const pin = { [ENRICH]: { description: "Enrich a person.", input: { type: "object" }, usd: 0.003 }, [HUGE]: { description: "A long answer.", input: { type: "object" }, usd: 0.003 } };
  const tools = monidForClaim(pin, env, () => localWorkspace(work)).tools;
  const byName = (wire) => tools.find((tool) => tool.name === wire);
  let ids = 0;
  const run = async (tool, args = {}) => {
    const callId = `c${(ids += 1)}`;
    return bookedIn({ call: callId, paid: await toolLedger(undefined) }, () => tool.call(args, { callId, signal: new AbortController().signal, attempt: 0 }));
  };
  // Short: the text is the JSON, and the value is the object it parses as.
  const short = await run(byName("monid__faux__person__enrich"), { body: { name: "Ada" } });
  assert.deepEqual(scriptValue(short), JSON.parse(short.text));
  // Past CLIP: the model's text is cut and filed, as before; the script reads the whole answer, an object, not that text.
  const long = await run(byName("monid__faux__huge"));
  assert.equal(long.text.indexOf("\n[cut at"), CLIP);
  const value = scriptValue(long);
  assert.equal(typeof value, "object", "an object, as a short answer is");
  assert.deepEqual(value, JSON.parse(await readFile(join(work, "evidence", "monid", `${value.runId}.json`), "utf8")), "the whole answer, as filed");
  // Past SCRIPT_VALUE_MAX: no value is recorded, so the script reads the cut text.
  withEnv(t, { AGENTRUN_TEST_FAUX_MONID_HUGE_CHARS: String(SCRIPT_VALUE_MAX + 1) });
  const past = await run(byName("monid__faux__huge"));
  assert.equal(past.structured, undefined);
  assert.equal(scriptValue(past), past.text);
});

test("capabilities list no monid tool: an endpoint is granted by name, monid:<provider>/<endpoint>, and pinned at the save", async (t) => {
  withEnv(t, { MONID_API_KEY: KEY });
  const tools = (await client((await serve(t)).baseUrl)("GET", "/capabilities")).body.tools.map((tool) => tool.name);
  assert.deepEqual(tools.filter((name) => /monid/.test(name)), []);
});

test("a pinned endpoint's run on claude-agent starts without it while the saved monid key is gone, saying why, and runs on it once the key is back", { timeout: 60_000 }, async (t) => {
  withEnv(t, {}, ["MONID_API_KEY"]);
  const { api, store } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS), fauxMonid: FAUX_MONID });
  assert.equal((await api("PUT", "/settings/tool-keys/monid", { values: { MONID_API_KEY: KEY } })).status, 204);
  const saved = await api("POST", "/agents", agent("finder-claude", { harness: "claude-agent", instructions: "Run monid's /person/enrich on Ada.", tools: ["read", ENRICH], tool_settings: allowed(ENRICH) }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.warnings, [], "the key, read at the save, pinned it");
  assert.equal((await api("DELETE", "/settings/tool-keys/monid")).status, 204);
  const without = await api("POST", "/agents/finder-claude/runs", { input: { content: "hi" } });
  assert.equal(without.status, 202, JSON.stringify(without.body));
  const { body: launch } = await store.runs.launch(without.body.run_id);
  assert.deepEqual((launch.tools_left_out ?? []).filter((one) => one.tool !== "browser"), [{ tool: ENRICH, why: `${ENRICH} is one of this agent's tools, and this run has none: it needs a Monid key: save one in Settings → API Keys (or set MONID_API_KEY where the server starts)` }]);
  const { rows: unkeyed } = await follow(api, without.body.run_id, ["completed", "failed"], { deadlineMs: 55_000 });
  assert.deepEqual(unkeyed.filter((row) => row.tool_name === ENRICH).map((row) => row.summary), [], "the run has no endpoint of the pin to call: nothing is sent to monid");
  assert.equal((await api("PUT", "/settings/tool-keys/monid", { values: { MONID_API_KEY: KEY } })).status, 204);
  const ran = await api("POST", "/agents/finder-claude/runs", { input: { content: "hi" } });
  assert.equal(ran.status, 202, JSON.stringify(ran.body));
  const { rows } = await follow(api, ran.body.run_id, ["completed"], { deadlineMs: 55_000 });
  assert.deepEqual(rows.filter((row) => row.kind === "tool_result").map((row) => row.tool_status), ["success"], "monid:faux/person/enrich ran on claude-agent");
});
