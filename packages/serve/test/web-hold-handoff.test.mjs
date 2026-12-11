// Serve's handoff with Web: incoming hold data, the run's live report, and what the next run sees.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FAUX_PARALLEL_ENV } from "../dist/decisions.js";
import { bookedIn } from "../dist/paid-calls.js";
import { TOOL_PLANE_ENV } from "../dist/tool-plane.js";
import {
  activeHolds, forgetHolds, heldViewOf, holdsEnv, holdsFromEnv, noteHold, reportHoldsTo, WEB_HOLDS_ENV,
} from "../dist/web-holds.js";
import { FAUX_FIRECRAWL_ENV, FAUX_WEB_ENV, fetchOptions, webOf } from "../dist/web-run.js";
import { dailyLimit, firecrawlServer, refusal } from "./fixtures/fake-firecrawl.mjs";
import { CANARY as PARALLEL_KEY } from "./fixtures/faux-parallel.mjs";
import { toolLedger } from "./support.mjs";

const NOW = Date.parse("2026-11-24T12:00:00Z");
const MIDNIGHT = Date.parse("2026-11-25T00:00:00Z");
const HOUR = 3_600_000;
const ID = "firecrawl-keyless";
const PAGE = "http://public.example/notes.txt";
const iso = (at) => new Date(at).toISOString();
const hold = (tool, kind, until, provider = ID) => ({ provider, tool, kind, until });
const envWith = (holds) => ({ [WEB_HOLDS_ENV]: JSON.stringify(holds) });
const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const step = (receipt) => receipt.tries.map(({ provider, outcome }) => [provider, outcome]);
const trace = (t, name, value) => {
  if (process.env.WEB_HOLD_HANDOFF_TRACE) t.diagnostic(`hold-handoff ${name} ${JSON.stringify(value)}`);
};

function cleanHolds(t) {
  forgetHolds();
  t.after(() => {
    forgetHolds();
    reportHoldsTo((value) => void noteHold(value));
  });
}

// The log and the runner's reported value share one sequence, so the order is observable.
function captureReports(t) {
  const observed = [];
  t.mock.method(process.stderr, "write", (chunk, ...args) => {
    const line = String(chunk).trimEnd();
    if (line.startsWith("agentrun-serve: ")) observed.push(["log", line.slice("agentrun-serve: ".length)]);
    const done = args.at(-1);
    if (typeof done === "function") done();
    return true;
  });
  return observed;
}

const reportLine = (tool, kind, until, provider = ID) =>
  `at=${iso(NOW)} event=web_provider_held provider=${provider} tool=${tool} kind=${kind} until=${until}`;
const reports = (observed) => observed.filter(([kind, value]) => kind !== "log" || value.includes("event=web_provider_held"));
const plane = (search, fetch = "direct") => ({
  AGENTRUN_SERVE_FAUX: "1",
  [TOOL_PLANE_ENV]: JSON.stringify({ web_search: search, web_fetch: fetch }),
  [FAUX_WEB_ENV]: fixture("faux-web.mjs"),
});

const readSnapshot = (env) => [...holdsFromEnv(env), ...activeHolds()];

test("the host hold module supplies both Web inputs", () => {
  const source = readFileSync(new URL("../src/web-run.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\b(?:holdsFromEnv|activeHolds|reportHold)\(|web_provider_held/,
    "the Web constructor's caller still assembles the hold snapshot or handles its reports");
  assert.match(source, /\.\.\.webHoldOptions\(env, serverLog\)/);
});

test("spawn holds precede process holds, with a clock sample at each read", (t) => {
  cleanHolds(t);
  const envSearch = hold("search", "quota", NOW + 4_000);
  const processSearch = hold("search", "rate", NOW + 4_000);
  const processFetch = hold("fetch", "rate", NOW + 8_000);
  noteHold(hold("key", "rate", NOW + 1), NOW);
  noteHold(processSearch, NOW);
  noteHold(processFetch, NOW);
  let reads = 0;
  const clock = t.mock.method(Date, "now", () => NOW + reads++);
  const snapshot = readSnapshot(envWith([hold("key", "quota", null), envSearch]));
  assert.deepEqual(snapshot, [
    hold("key", "quota", NOW + HOUR),
    envSearch,
    processSearch,
    processFetch,
  ]);
  assert.equal(clock.mock.callCount(), 2);
  trace(t, "snapshot", { snapshot, clockReads: reads });
});

test("the host keeps exact scopes, replaces only with a later hold, and drops an expired hold at its end", (t) => {
  cleanHolds(t);
  const original = hold("key", "quota", NOW + 4_000);
  const search = hold("search", "quota", NOW + 6_000);
  const fetch = hold("fetch", "rate", NOW + 8_000);
  const later = hold("key", "rate", NOW + 5_000);
  assert.deepEqual(noteHold(original, NOW), original);
  assert.deepEqual(noteHold(search, NOW), search);
  assert.deepEqual(noteHold(fetch, NOW), fetch);
  assert.equal(noteHold(hold("key", "rate", original.until), NOW), undefined);
  assert.equal(noteHold(hold("key", "quota", NOW + 1_000), NOW), undefined);
  assert.deepEqual(noteHold(later, NOW), later);

  const fn = (scope, at) => heldViewOf(scope, new Set([ID]), at);
  const searchView = fn("search", NOW);
  const fetchView = fn("fetch", NOW);
  assert.deepEqual(searchView.map(({ tool, until }) => [tool, until]), [["key", iso(later.until)], ["search", iso(search.until)]]);
  assert.deepEqual(fetchView.map(({ tool, until }) => [tool, until]), [["key", iso(later.until)], ["fetch", iso(fetch.until)]]);
  const edges = [-1, 0, 1].map((delta) => activeHolds(later.until + delta));
  assert.deepEqual(edges, [[later, search, fetch], [search, fetch], [search, fetch]]);
  const spawn = holdsEnv(NOW);
  assert.equal(spawn[WEB_HOLDS_ENV], JSON.stringify([later, search, fetch]));
  forgetHolds();
  assert.deepEqual(holdsEnv(NOW), {});
  assert.deepEqual(holdsFromEnv(spawn, later.until), [search, fetch]);
  assert.deepEqual(holdsFromEnv({}, NOW), []);
  trace(t, "host-views", { searchView, fetchView, edges, spawn, replay: holdsFromEnv(spawn, later.until) });
});

test("spawn and runner reports accept the same bounded, keyless rows", (t) => {
  cleanHolds(t);
  const unlimited = hold("key", "quota", null);
  const tooFar = hold("search", "rate", NOW + 30 * HOUR);
  const wrong = [
    hold("search", "quota", NOW),
    hold("fetch", "rate", NOW - 1),
    hold("key", "quota", NOW + HOUR, "parallel"),
    hold("key", "quota", NOW + HOUR, "unknown"),
    hold("all", "rate", NOW + HOUR),
    hold("fetch", "open", NOW + HOUR),
    hold("fetch", "rate", "tomorrow"),
    { ...hold("fetch", "rate", NOW + HOUR), extra: "field" },
    ["not a hold"],
  ];
  const received = [unlimited, tooFar, ...wrong];
  const kept = [hold("key", "quota", NOW + HOUR), hold("search", "rate", NOW + 25 * HOUR)];
  assert.deepEqual(holdsFromEnv(envWith(received), NOW), kept);
  assert.deepEqual(holdsFromEnv({ [WEB_HOLDS_ENV]: "{" }, NOW), []);
  assert.deepEqual(holdsFromEnv({ [WEB_HOLDS_ENV]: "{}" }, NOW), []);
  assert.deepEqual(received.map((value) => noteHold(value, NOW)), [...kept, ...wrong.map(() => undefined)]);
  assert.deepEqual(activeHolds(NOW), kept);
  trace(t, "ingress", { received, kept: activeHolds(NOW), env: holdsEnv(NOW) });
});

test("a new Web takes both sources once and preserves their different tool expiries", (t) => {
  cleanHolds(t);
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const observed = captureReports(t);
  const key = hold("key", "quota", NOW + 4_000);
  const fetch = hold("fetch", "rate", NOW + 6_000);
  const env = { ...plane(ID, ID), [FAUX_FIRECRAWL_ENV]: "http://unused.example/", ...envWith([key]) };
  noteHold(fetch, NOW);
  const w = webOf(env);
  const start = w.destinations();
  assert.deepEqual(start.search[0].held, { kind: key.kind, until: key.until });
  assert.deepEqual(start.fetch[0].held, { kind: fetch.kind, until: fetch.until });

  const later = hold("search", "rate", NOW + 8_000);
  noteHold(later, NOW);
  assert.equal(webOf(env), w);
  assert.deepEqual(w.destinations(), start, "the existing Web keeps its construction snapshot");
  const next = webOf({ ...env }).destinations();
  assert.deepEqual(next.search[0].held, { kind: later.kind, until: later.until });
  assert.deepEqual(next.fetch[0].held, { kind: fetch.kind, until: fetch.until });
  assert.deepEqual(reports(observed), [], "initial seeds are silent at both constructions");
  trace(t, "construction", { start, next, observed });
});

test("a live tool limit and key-wide limit log first and reach the current keyless reporter", async (t) => {
  cleanHolds(t);
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const fc = await firecrawlServer(t, (name) => name === "firecrawl_scrape"
    ? refusal("KEYLESS_LIMIT_REACHED", { retryAfter: 30 })
    : dailyLimit());
  const env = { ...plane(ID, ID), [FAUX_FIRECRAWL_ENV]: fc.url };
  const observed = captureReports(t);
  const posted = [];
  reportHoldsTo(() => observed.push(["obsolete"]));
  const first = webOf(env);
  const sibling = webOf({ ...env });
  assert.deepEqual(reports(observed), [], "construction reports no holds");
  reportHoldsTo((value) => {
    observed.push(["forward", value]);
    posted.push({ ...value, until: Number.isFinite(value.until) ? value.until : null });
  });

  const guard = await fetchOptions(env, "AGENTRUN_SERVE_FAUX");
  const fetched = await first.fetch(PAGE, guard);
  assert.equal(fetched.answer.via, "direct");
  assert.equal(first.destinations().search[0].held, undefined);
  assert.deepEqual(first.destinations().fetch[0].held, { kind: "rate", until: NOW + 30_000 });
  const found = await first.search({ objective: "widgets", n: 2 });
  const toolLimit = hold("fetch", "rate", NOW + 30_000);
  const keyLimit = hold("key", "quota", MIDNIGHT);
  const searchLimit = hold("search", "quota", MIDNIGHT);
  assert.deepEqual(reports(observed), [
    ["log", reportLine("fetch", "rate", iso(toolLimit.until))],
    ["forward", toolLimit],
    ["log", reportLine("key", "quota", iso(MIDNIGHT))],
    ["forward", keyLimit],
    ["log", reportLine("search", "quota", iso(MIDNIGHT))],
    ["forward", searchLimit],
  ]);
  assert.deepEqual(posted, [toolLimit, keyLimit, searchLimit]);
  assert.deepEqual(activeHolds(), [], "the child reports instead of keeping a host hold");

  // Replay the child's transport at the receiver, then start another Web from the runner's spawn snapshot.
  for (const value of posted) noteHold(value, NOW);
  const next = webOf({ ...env, ...holdsEnv(NOW) });
  const nextFound = await next.search({ objective: "widgets", n: 2 });
  const nextFetched = await next.fetch(PAGE, guard);
  assert.deepEqual(step(nextFound.receipt), [[ID, "held"]]);
  assert.deepEqual(step(nextFetched.receipt), [[ID, "held"], ["direct", "ok"]]);
  assert.equal(sibling.destinations().search[0].held, undefined);
  assert.equal(sibling.destinations().fetch[0].held, undefined);
  const sends = fc.toolCalls().map(({ body }) => body.params);
  assert.deepEqual(sends.map(({ name }) => name), ["firecrawl_scrape", "firecrawl_search"]);
  assert.equal(reports(observed).length, 6, "the next Web's supplied holds also stay silent");

  trace(t, "keyless", {
    observed, posted, sends,
    first: { found: found.answer, fetched: fetched.answer, costs: [found.receipt.cost, fetched.receipt.cost] },
    next: { found: nextFound.answer, fetched: nextFetched.answer, costs: [nextFound.receipt.cost, nextFetched.receipt.cost] },
    destinations: [first.destinations(), sibling.destinations(), next.destinations()],
  });
});

test("a keyed limit logs locally and neither forwards nor adds another admission", async (t) => {
  cleanHolds(t);
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const temp = mkdtempSync(join(tmpdir(), "web-hold-"));
  const sendsPath = join(temp, "parallel.jsonl");
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const restore = new Map();
  for (const [name, value] of Object.entries({
    AGENTRUN_TEST_FAUX_PARALLEL_CALLS: sendsPath,
    AGENTRUN_TEST_FAUX_PARALLEL_SEARCH: "402",
  })) {
    restore.set(name, process.env[name]);
    process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of restore) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const env = { ...plane("parallel"), [FAUX_PARALLEL_ENV]: fixture("faux-parallel.mjs"), PARALLEL_API_KEY: PARALLEL_KEY };
  const observed = captureReports(t);
  reportHoldsTo((value) => observed.push(["unexpected", value]));
  const run = webOf(env);
  const ledger = await toolLedger(2);
  const money = [];
  const paid = {
    admit(request) {
      money.push(["admit", request]);
      return ledger.admit(request);
    },
    settle(id, usd, options) {
      money.push(["settle", id, usd, options]);
      return ledger.settle(id, usd, options);
    },
  };
  const asked = { objective: "widgets", queries: ["widget makers"], n: 2 };
  const [first, second] = await bookedIn({ call: "web", paid }, async () => [await run.search(asked), await run.search(asked)]);
  assert.deepEqual(step(second.receipt), [["parallel", "held"]]);
  assert.deepEqual(reports(observed), [
    ["log", reportLine("key", "quota", "run", "parallel")],
    ["log", reportLine("search", "quota", "run", "parallel")],
  ]);
  assert.deepEqual(activeHolds(), []);
  assert.deepEqual(money.map(([event]) => event), ["admit", "settle"]);
  assert.equal(money[1][2], 0);
  const sent = readFileSync(sendsPath, "utf8").trim().split("\n").map((value) => {
    const { pid, ...send } = JSON.parse(value);
    return send;
  });
  assert.deepEqual(sent.map(({ path, authorized }) => [path, authorized]), [["/v1/search", true]]);
  const answers = [first, second].map(({ answer, receipt }) => ({ answer, tries: step(receipt), cost: receipt.cost }));
  trace(t, "keyed", { observed, money, sent, answers });
});
