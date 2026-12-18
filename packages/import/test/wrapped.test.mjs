// wrappedHome: a year of work under a home, bucketed by each request's time in the local zone.
process.env.TZ = "UTC";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { catalogOf } from "../dist/index.js";
import { anthropicUsage, at, claudeAnswer, claudeFile, claudeUser, codexAnswer, codexContext, codexFile, codexTokens, codexUser, openaiUsage, piFile, piMeta, piUser, tempHome, wrappedHome, writeJsonl } from "./fixtures.mjs";
import { buildChat } from "./fixtures/cursor/fixture.mjs";
import { writeMixedHarnessWrappedHome } from "./fixtures/wrapped-home.mjs";

const WORDS = "Fixture prompt, never reported.";
const answer = (n, i, usage = anthropicUsage(100, 10, 50, 5), model = "claude-fixture-1") => claudeAnswer({ uuid: `a${n}`, msg: `m${n}`, req: `r${n}`, usage, i, model });
const piAnswer = (i, model = "fx-model") => ({ type: "message", timestamp: at(i), message: { role: "assistant", provider: "fx", model, content: [{ type: "text", text: "w" }], stopReason: "stop", usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0 } } } });
const nothing = { catalog: false };

test("a session across New Year splits by request: tokens, requests and days to each year, the session to the year it began in", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(claudeFile(home), [claudeUser({ uuid: "u1", text: WORDS, i: -300 }), answer(1, -120), answer(2, 60), answer(3, 120)]);
  const was = await wrappedHome(home, 2025, nothing);
  const now = await wrappedHome(home, 2026, nothing);
  assert.deepEqual([was.sessions, was.requests, was.tokens.input, was.days.map((d) => d.day)], [1, 1, 100, ["2025-12-31"]]);
  assert.deepEqual([now.sessions, now.requests, now.tokens.input, now.tokens.cacheRead, now.days.map((d) => [d.day, d.requests, d.tokens])], [0, 2, 200, 100, [["2026-01-01", 2, 330]]]);
  assert.equal(now.turns, 0, "the session's prompts count with the session, in 2025");
  assert.equal(was.turns, 1);
  assert.deepEqual([was.qualifyingRequests, now.qualifyingRequests], [3, 0], "the role ratio uses every request from the same qualifying session as its prompts");
  assert.deepEqual(was.sessionPromptBuckets, { zero: 0, one: 1, two: 0, three: 0, four: 0, five: 0, six: 0, sevenPlus: 0 });
  assert.deepEqual(was.sessionActiveMinuteBuckets, { under15: 1, from15To59: 0, from60To239: 0, from240: 0 }, "the qualifying session's whole length counts in the year it began");
  assert.deepEqual(now.sessionActiveMinuteBuckets, { under15: 0, from15To59: 0, from60To239: 0, from240: 0 });
  assert.equal((await wrappedHome(home, 2024, nothing)).requests, 0);
  assert.deepEqual(now.months.find(({ month }) => month === "2026-01"), { month: "2026-01", sessions: 0, requests: 2, activeDays: 1 });
});

test("a session copied under a renamed workspace counts once through the import lineage", async (t) => {
  const home = await tempHome(t);
  const records = [claudeUser({ uuid: "u1", text: WORDS, i: 0 }), answer(1, 10)];
  await writeJsonl(claudeFile(home), records);
  await writeJsonl(claudeFile(home, "00000000-0000-4000-8000-000000000001", "-work-renamed"), records);
  const wrapped = await wrappedHome(home, 2026, nothing);
  assert.deepEqual([wrapped.sessions, wrapped.requests], [1, 1]);
});

test("a forked Codex transcript counts copied history once through the import lineage", async (t) => {
  const home = await tempHome(t);
  const parent = "019b76da-a800-7000-8000-00000000000a";
  const fork = "019b76da-a800-7000-8000-00000000000b";
  const meta = (id, i, extra = {}) => ({ type: "session_meta", timestamp: at(i), payload: { id, cwd: "/work/fixture", model_provider: "openai", ...extra } });
  const parentUse = openaiUsage(100, 40, 10);
  const ownUse = openaiUsage(7, 0, 3);
  const parentTurn = [codexContext(1), codexUser("Parent question.", 2), codexAnswer("Parent answer.", 3), codexTokens(parentUse, parentUse, 4)];
  await writeJsonl(codexFile(home, `rollout-2026-01-01T00-00-00-${parent}.jsonl`), [meta(parent, 0), ...parentTurn]);
  await writeJsonl(codexFile(home, `rollout-2026-01-01T00-00-01-${fork}.jsonl`), [
    meta(fork, 20, { forked_from_id: parent }),
    ...parentTurn.map((line) => ({ ...line, timestamp: at(20) })),
    codexContext(30), codexUser("Fork question.", 31), codexAnswer("Fork answer.", 32),
    codexTokens(ownUse, openaiUsage(107, 40, 13), 33),
  ]);
  const wrapped = await wrappedHome(home, 2026, nothing);
  assert.deepEqual([wrapped.sessions, wrapped.requests], [2, 2], "the parent's request and the fork's own request");
});

test("hours, weekdays and year boundaries follow an explicit IANA zone, or the machine zone by default", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(claudeFile(home), [claudeUser({ uuid: "u1", text: WORDS, i: 0 }), answer(1, 5 * 3600), answer(2, 5 * 3600 + 30)]);
  const utc = await wrappedHome(home, 2026, nothing);
  assert.deepEqual([utc.hours[5], utc.weekdays[4]], [2, 2], "05:00 UTC, Thursday 2026-01-01");
  assert.deepEqual([utc.timedHours[5], utc.timedWeekdays[4]], [2, 2], "both requests have their own time");
  const la = await wrappedHome(home, 2026, { ...nothing, timezone: "America/Los_Angeles" });
  assert.equal(la.requests, 0, "21:00 on Dec 31 there: 2025");
  const was = await wrappedHome(home, 2025, { ...nothing, timezone: "America/Los_Angeles" });
  assert.deepEqual([was.timezone, was.requests, was.hours[21], was.weekdays[3], was.days[0].day], ["America/Los_Angeles", 2, 2, 2, "2025-12-31"]);
  await assert.rejects(wrappedHome(home, 2026, { ...nothing, timezone: "Mars/Olympus" }), /timezone: an IANA time zone/);
});

test("time at work and session-length buckets count the gaps under the idle limit and none past it", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(claudeFile(home), [claudeUser({ uuid: "u1", text: WORDS, i: 0 }), answer(1, 10), answer(2, 70), answer(3, 70 + 20 * 60), answer(4, 70 + 20 * 60 + 30)]);
  const longSession = "00000000-0000-4000-8000-000000000002";
  await writeJsonl(claudeFile(home, longSession, "-work-fixture"), [
    claudeUser({ uuid: "u2", text: WORDS, i: 0, session: longSession }),
    ...Array.from({ length: 7 }, (_, index) => claudeAnswer({ uuid: `long-a${index}`, msg: `long-m${index}`, req: `long-r${index}`, usage: anthropicUsage(100, 10, 50, 5), i: 100 + index * 10 * 60, session: longSession })),
  ]);
  const wrapped = await wrappedHome(home, 2026, nothing);
  assert.equal(wrapped.activeMs, 60_000 + 30_000 + 60 * 60_000);
  assert.deepEqual(wrapped.sessionPromptBuckets, { zero: 0, one: 2, two: 0, three: 0, four: 0, five: 0, six: 0, sevenPlus: 0 });
  assert.deepEqual(wrapped.sessionActiveMinuteBuckets, { under15: 1, from15To59: 0, from60To239: 1, from240: 0 });
});

test("models, harnesses and sources: tokens by the request's model, sessions by the reader's harness", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(claudeFile(home), [claudeUser({ uuid: "u1", text: WORDS, i: 0 }), answer(1, 10), answer(2, 20, anthropicUsage(1, 1), "claude-other")]);
  await writeJsonl(piFile(home), [piMeta(), piUser(WORDS, 1), piAnswer(30)]);
  const wrapped = await wrappedHome(home, 2026, nothing);
  assert.deepEqual(wrapped.models.map((m) => [m.model, m.requests]), [["anthropic/claude-fixture-1", 1], ["fx/fx-model", 1], ["anthropic/claude-other", 1]]);
  assert.deepEqual(wrapped.sources.map((s) => [s.source, s.sessions, s.requests]).sort(), [["claude-code", 1, 2], ["pi", 1, 1]]);
  assert.equal(wrapped.sessions, 2);
  assert.equal(wrapped.harnesses.reduce((n, h) => n + h.sessions, 0), 2);
  assert.equal(wrapped.harnesses.reduce((n, h) => n + h.tokens, 0), 165 + 2 + 10);
});

test("cost is the list price of the requests it can price; the rest are counted, not dropped", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(claudeFile(home), [claudeUser({ uuid: "u1", text: WORDS, i: 0 }), answer(1, 10), answer(2, 20, anthropicUsage(1, 1), "claude-unlisted")]);
  const price = (model, usage) => (model === "anthropic/claude-fixture-1" ? usage.input / 100 : undefined);
  const wrapped = await wrappedHome(home, 2026, { catalog: false, price });
  assert.equal(wrapped.cost, 1);
  assert.equal(wrapped.unpricedRequests, 1);
  assert.deepEqual(wrapped.models.map((m) => [m.model, m.cost, m.unpricedRequests]), [["anthropic/claude-fixture-1", 1, 0], ["anthropic/claude-unlisted", 0, 1]], "each model says its own unpriced requests");
  const unpriced = await wrappedHome(home, 2026, nothing);
  assert.equal(unpriced.unpricedRequests, 2);
  assert.deepEqual(unpriced.models.map((m) => m.unpricedRequests), [1, 1]);
});

test("a price that rejects rejects wrappedHome, and the process lives on", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(claudeFile(home), [claudeUser({ uuid: "u1", text: WORDS, i: 0 }), answer(1, 10), answer(2, 20)]);
  const lost = [];
  const watch = (reason) => lost.push(reason);
  process.on("unhandledRejection", watch);
  t.after(() => process.off("unhandledRejection", watch));
  await assert.rejects(wrappedHome(home, 2026, { catalog: false, price: async () => { throw new Error("no price today"); } }), /no price today/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(lost, [], "no rejection left without a handler");
});

test("many requests of a fraction of a millionth each still add up: one rounding per model, not one per request", async (t) => {
  const home = await tempHome(t);
  const tiny = anthropicUsage(10, 0, 0, 0);
  await writeJsonl(claudeFile(home), [claudeUser({ uuid: "u1", text: WORDS, i: 0 }), ...Array.from({ length: 20 }, (_, n) => answer(n + 1, 10 + n, tiny))]);
  // $0.01 per million input tokens: 1e-7 a request, 2e-6 for the twenty.
  const catalog = catalogOf([{ id: "claude-fixture-1", provider: "anthropic", cost: { input: 0.01 } }]);
  const wrapped = await wrappedHome(home, 2026, { catalog });
  assert.equal(wrapped.unpricedRequests, 0);
  assert.equal(wrapped.cost, 0.000002);
  assert.equal(wrapped.models[0].cost, 0.000002);
});

test("a request with no usage (pi leaves it off an aborted one) is unpriced, and one of known zero usage is free", async (t) => {
  const home = await tempHome(t);
  const aborted = { type: "message", timestamp: at(40), message: { role: "assistant", provider: "fx", model: "fx-model", content: [], stopReason: "aborted", timestamp: Date.parse(at(40)) } };
  const free = piAnswer(50);
  free.message.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  await writeJsonl(piFile(home), [piMeta(), piUser(WORDS, 1), piAnswer(30), aborted, free]);
  const catalog = catalogOf([{ id: "fx-model", provider: "fx", cost: { input: 1, output: 1 } }]);
  const wrapped = await wrappedHome(home, 2026, { catalog });
  assert.equal(wrapped.requests, 3);
  assert.equal(wrapped.unpricedRequests, 1, "the aborted one: its cost is unknown, the total says so");
  assert.equal(wrapped.models[0].unpricedRequests, 1, "and its model's row says so too");
  assert.ok(wrapped.cost > 0);
});

test("a request whose session records no tokens (Cursor keeps none) is counted as tokens unknown, by harness and model too, never as zero tokens known", async (t) => {
  const tz = process.env.TZ;
  process.env.TZ = "UTC";
  t.after(() => (tz === undefined ? delete process.env.TZ : (process.env.TZ = tz)));
  const home = await tempHome(t);
  await buildChat(join(home, ".cursor"));
  const cursorOnly = await wrappedHome(home, 2026, { catalog: false });
  assert.ok(cursorOnly.requests > 0, "the chat's answers are requests");
  assert.equal(cursorOnly.tokensUnknownRequests, cursorOnly.requests, "a Cursor-only year: every request's tokens are unknown");
  assert.deepEqual(cursorOnly.harnesses.map((h) => [h.harness, h.requests, h.tokensUnknownRequests]), [["cursor", cursorOnly.requests, cursorOnly.requests]]);
  assert.deepEqual(cursorOnly.models.map((m) => [m.requests, m.tokensUnknownRequests]), [[cursorOnly.requests, cursorOnly.requests]]);
  // A pi session beside it: its requests carry usage, so they are not counted; an aborted one with none is.
  const aborted = { type: "message", timestamp: at(40), message: { role: "assistant", provider: "fx", model: "fx-model", content: [], stopReason: "aborted", timestamp: Date.parse(at(40)) } };
  await writeJsonl(piFile(home), [piMeta(), piUser(WORDS, 1), piAnswer(30), aborted]);
  const both = await wrappedHome(home, 2026, { catalog: false });
  assert.equal(both.tokensUnknownRequests, cursorOnly.requests + 1);
  assert.deepEqual(both.harnesses.find((h) => h.harness === "pi")?.tokensUnknownRequests, 1);
  assert.deepEqual(both.models.find((m) => m.model === "fx/fx-model")?.tokensUnknownRequests, 1);
});

test("a request whose time is only its session's start (Cursor keeps no message times) is counted as time unknown, and adds no time at work", async (t) => {
  const tz = process.env.TZ;
  process.env.TZ = "UTC";
  t.after(() => (tz === undefined ? delete process.env.TZ : (process.env.TZ = tz)));
  const home = await tempHome(t);
  await buildChat(join(home, ".cursor"));
  const cursorOnly = await wrappedHome(home, 2026, { catalog: false });
  assert.ok(cursorOnly.requests > 0, "the chat's answers are requests");
  assert.equal(cursorOnly.timeUnknownRequests, cursorOnly.requests, "a Cursor-only year: every request's time is unknown");
  assert.equal(cursorOnly.activeMs, 0);
  assert.equal(cursorOnly.timedHours.reduce((sum, value) => sum + value, 0), 0);
  assert.equal(cursorOnly.timedWeekdays.reduce((sum, value) => sum + value, 0), 0);
  assert.equal(cursorOnly.sessionActiveMinuteBuckets, null);
  // A pi session beside it: its requests carry their own times, so they are not counted, and its time at work is.
  await writeJsonl(piFile(home), [piMeta(), piUser(WORDS, 1), piAnswer(30)]);
  const both = await wrappedHome(home, 2026, { catalog: false });
  assert.equal(both.timeUnknownRequests, cursorOnly.requests);
  assert.equal(both.requests, cursorOnly.requests + 1);
  assert.equal(both.timedHours.reduce((sum, value) => sum + value, 0), 1);
  assert.equal(both.sessionActiveMinuteBuckets, null, "one unknown session makes the complete histogram unknown");
});

test("a model the catalog does not list leaves its requests with tokens unpriced, and its zero-token requests are not counted as unpriced", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(claudeFile(home), [claudeUser({ uuid: "u1", text: WORDS, i: 0 }), answer(1, 10, anthropicUsage(0, 0, 0, 0), "claude-unlisted"), answer(2, 20, anthropicUsage(5, 5, 0, 0), "claude-unlisted")]);
  const catalog = catalogOf([{ id: "something-else", provider: "anthropic", cost: { input: 1 } }]);
  const wrapped = await wrappedHome(home, 2026, { catalog });
  assert.equal(wrapped.requests, 2);
  assert.equal(wrapped.unpricedRequests, 1);
});

test("harnesses are the ones of the readers it is given, not only the built-in ones", async (t) => {
  const home = await tempHome(t);
  await mkdir(join(home, ".own"), { recursive: true });
  const store = join(home, ".own", "store.json");
  await writeFile(store, "[]");
  const own = {
    source: "own",
    name: "Own",
    harness: "own-harness",
    discover: async () => [{ file: store }],
    read: async (locator) => ({
      sessions: [{ locator, session: { source: "own", id: "s1", file: store, state: "completed", child: false, turns: [], users: 1, activeMs: 0, copies: 0 }, requests: [{ role: "assistant", text: "", calls: [], at: Date.parse(at(10)), usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 } }] }],
      cursor: 0,
      read: 0,
      resumed: false,
    }),
  };
  const wrapped = await wrappedHome(home, 2026, { sources: ["own"], readers: { own }, catalog: false });
  assert.deepEqual(wrapped.harnesses, [{ harness: "own-harness", sessions: 1, requests: 1, tokens: 10, tokensUnknownRequests: 0 }]);
});

test("one timed-out or unavailable source does not block a finished source, and coverage names each result", async (t) => {
  const home = await tempHome(t);
  const files = [join(home, "session-1.jsonl"), join(home, "session-2.jsonl")];
  await Promise.all(files.map((file) => writeFile(file, "fixture")));
  const session = (source, file = files[0]) => ({
    sessions: [{ locator: { file }, session: { source, id: `${source}-${file.endsWith("1.jsonl") ? 1 : 2}`, file, state: "completed", child: false, turns: [], users: 1, activeMs: 0, copies: 0 }, requests: [{ role: "assistant", text: "", calls: [], at: Date.parse(at(10)), usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 } }] }],
    cursor: 0, read: 1, resumed: false,
  });
  const progressing = [];
  const readers = {
    progressing: { source: "progressing", name: "Progressing", harness: "progressing", discover: async () => files.map((file) => ({ file })), read: async (locator) => new Promise((resolve) => progressing.push(() => resolve(session("progressing", locator.file)))) },
    stalled: { source: "stalled", name: "Stalled", harness: "stalled", discover: async () => [{ file: files[0] }], read: async () => new Promise(() => {}) },
    unavailable: { source: "unavailable", name: "Unavailable", harness: "unavailable", discover: async () => { throw new Error("reader unavailable"); }, read: async () => session("unavailable") },
    finished: { source: "finished", name: "Finished", harness: "finished", discover: async () => [{ file: files[0] }], read: async () => session("finished") },
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reading = wrappedHome(home, 2026, { sources: ["progressing", "stalled", "unavailable", "finished"], readers, sourceTimeoutMs: 10, catalog: false });
  while (progressing.length < 1) await new Promise(setImmediate);
  t.mock.timers.tick(9);
  progressing[0]();
  while (progressing.length < 2) await new Promise(setImmediate);
  t.mock.timers.tick(9);
  progressing[1]();
  await new Promise(setImmediate);
  t.mock.timers.tick(10);
  const wrapped = await reading;
  assert.deepEqual([wrapped.sessions, wrapped.requests], [3, 3], "a source whose files make progress for longer than one stall window finishes");
  assert.deepEqual(wrapped.coverage.map(({ source, status, sessions, requests }) => [source, status, sessions, requests]), [
    ["progressing", "read", 2, 2],
    ["stalled", "timed_out", 0, 0],
    ["unavailable", "unavailable", 0, 0],
    ["finished", "read", 1, 1],
  ]);
});

test("a built-in history folder that cannot be listed is unavailable, never a complete empty source", async (t) => {
  const home = await tempHome(t);
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(join(home, ".claude", "projects"), "not a directory");

  const wrapped = await wrappedHome(home, 2026, { ...nothing, threads: 2 });
  const claude = wrapped.coverage.find(({ source }) => source === "claude-code");
  assert.deepEqual([claude.status, claude.sessions, claude.requests], ["unavailable", 0, 0]);
});

test("the exported mixed-harness fixture produces stable Claude Code and pi counts", async (t) => {
  const home = await tempHome(t);
  await writeMixedHarnessWrappedHome(home);
  const wrapped = await wrappedHome(home, 2026, nothing);
  assert.deepEqual(wrapped.harnesses.map(({ harness, sessions, requests }) => [harness, sessions, requests]).sort(), [
    ["claude-agent", 1, 1],
    ["pi", 1, 1],
  ]);
});

test("the report holds no prompt, path or project, only numbers and names", async (t) => {
  const home = await tempHome(t);
  await writeJsonl(claudeFile(home), [claudeUser({ uuid: "u1", text: WORDS, i: 0 }), answer(1, 10)]);
  const text = JSON.stringify(await wrappedHome(home, 2026, nothing));
  for (const leak of [WORDS, "/work/fixture", "-work-fixture", home, "00000000-0000-4000"]) assert.equal(text.includes(leak), false, leak);
});
