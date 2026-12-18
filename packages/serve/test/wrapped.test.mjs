// GET /v2/wrapped: a year of the work under this machine's home, as numbers (wrapped.ts over the import package's
// wrappedHome, read on the import worker), answered only by one owner's server on their own machine. It holds no prompt,
// path or project. Each server here reads the fixture home it is handed (`sessionsHome`), never the runner's HOME.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { request } from "node:http";
import { once } from "node:events";
import { keptReads, loggedReads, within, wrappedView } from "../dist/wrapped.js";
import { serverReadRoutes } from "../dist/routes/server-reads.js";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { Worker } from "node:worker_threads";
import { agent, call, cookieOf, follow, serve, withEnv } from "./support.mjs";
import { cursorChat } from "./fixtures/import-sessions.mjs";

const WORDS = "Fixture prompt, never reported.";
const stamp = (iso) => ({ timestamp: iso, sessionId: "00000000-0000-4000-8000-000000000001", cwd: "/work/wrapped-fixture", isSidechain: false });
const answer = (n, iso, input, output) => ({ ...stamp(iso), type: "assistant", uuid: `a${n}`, requestId: `r${n}`, message: { id: `m${n}`, role: "assistant", model: "claude-fixture-1", content: [{ type: "text", text: "Done." }], usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 50, cache_creation_input_tokens: 5 } } });

async function homeWith(t) {
  const home = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "agentrun-wrapped-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, ".claude", "projects", "-work-wrapped-fixture", "00000000-0000-4000-8000-000000000001.jsonl");
  await mkdir(join(file, ".."), { recursive: true });
  const records = [{ ...stamp("2026-03-02T09:00:00.000Z"), type: "user", uuid: "u1", message: { role: "user", content: WORDS } }, answer(1, "2026-03-02T09:00:10.000Z", 100, 10), answer(2, "2026-03-02T09:00:40.000Z", 200, 20), answer(3, "2025-12-31T23:00:00.000Z", 7, 1)];
  await writeFile(file, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
  return home;
}

test("GET /wrapped reads the year under the home: tokens, days, hours, models, harnesses, sources; nothing of the text", { timeout: 120_000 }, async (t) => {
  const tz = process.env.TZ;
  process.env.TZ = "UTC";
  t.after(() => (tz === undefined ? delete process.env.TZ : (process.env.TZ = tz)));
  const home = await homeWith(t);
  const { api, store } = await serve(t, { sessionsHome: { home } });
  // The runs imported here, by source: a run made here is never one of them, and a run of another year is not counted.
  assert.equal((await api("POST", "/agents", agent("calc"))).status, 201);
  const live = await api("POST", "/agents/calc/runs", { input: { content: "What is six times seven?" } });
  await follow(api, live.body.run_id, ["completed"]);
  const { agentId, revisionId } = await store.runs.get(live.body.run_id);
  const imported = (id, source, startedAt) => store.importRun({ id, agentId, revisionId, importedFrom: { source, session: id }, launch: { body: { input: { content: "hi" }, title: id, place: { mode: "runner" } } }, startedAt: Date.parse(startedAt), transcript: [] });
  await imported("imp-1", "claude-code", "2026-03-02T10:00:00Z");
  await imported("imp-2", "claude-code", "2026-03-03T10:00:00Z");
  await imported("imp-3", "codex", "2026-03-04T10:00:00Z");
  await imported("imp-old", "codex", "2025-03-04T10:00:00Z");
  const { status, body } = await api("GET", "/wrapped?year=2026");
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.year, 2026);
  assert.deepEqual([body.requests, body.sessions, body.turns], [2, 0, 0], "the session began in 2025: it counts there, its requests where they were made");
  assert.deepEqual(body.tokens, { input: 300, output: 30, cache_read: 100, cache_write: 10 });
  assert.deepEqual(body.days, [{ day: "2026-03-02", requests: 2, tokens: 440 }]);
  assert.equal(body.hours[9], 2);
  assert.equal(body.weekdays[1], 2);
  assert.equal(body.active_ms, 30_000);
  assert.deepEqual(body.models.map((m) => [m.model, m.requests, m.tokens, m.unpriced_requests]), [["anthropic/claude-fixture-1", 2, 440, body.unpriced_requests]], "a model's own unpriced count: here its two are all the year's");
  assert.deepEqual(body.sources, [{ source: "claude-code", sessions: 0, requests: 2 }]);
  assert.deepEqual(body.harnesses.map((h) => [h.harness, h.sources]), [["claude-agent", ["claude-code"]]], "each harness row names the sources behind it, for the console's links to their runs");
  assert.deepEqual(body.imported.map((g) => [g.source, g.runs]).sort(), [["claude-code", 2], ["codex", 1]]);
  assert.deepEqual([body.summary.schema, body.summary.surface, body.summary.year, body.summary.timezone], ["wrapped-summary/1", "local", 2026, "UTC"]);
  assert.deepEqual(body.summary.observed_window, { first_day: "2026-03-02", last_day: "2026-03-02" });
  assert.equal(body.summary.metrics.tokens.value, 440);
  assert.equal(body.summary.metrics.months.find((month) => month.month === "2026-03").requests.value, 2);
  assert.ok(body.summary.metrics.harness_mix.some(({ harness }) => harness === "unknown"), "the mix always carries the unknown bucket");
  assert.ok(body.summary.metrics.harness_mix.some(({ harness }) => harness === "claude-code"), "the summary mix identifies the tool, not serve's claude-agent harness");
  assert.deepEqual(body.summary.coverage.sources.find(({ source }) => source === "claude-code"), {
    source: "claude-code", harness: "claude-code", status: "read", qualifying_sessions: 0, requests: 2, unread_files: 0,
    observed_window: { first_day: "2026-03-02", last_day: "2026-03-02" },
  });
  const tokyo = (await api("GET", "/wrapped?year=2026&timezone=Asia%2FTokyo")).body;
  assert.equal(tokyo.summary.timezone, "Asia/Tokyo");
  assert.deepEqual([tokyo.sessions, tokyo.requests, tokyo.hours[8], tokyo.days[0].day], [1, 3, 1, "2026-01-01"], "the same year has its own cached read and calendar boundaries for this zone");
  const was = (await api("GET", "/wrapped?year=2025")).body;
  assert.deepEqual([was.sessions, was.turns, was.requests], [1, 1, 1]);
  const text = JSON.stringify(body) + JSON.stringify(was);
  for (const leak of [WORDS, "/work/wrapped-fixture", "wrapped-fixture", home, "00000000-0000-4000"]) assert.equal(text.includes(leak), false, leak);
});

test("GET /wrapped says a Cursor-only year's tokens are unknown, not zero: tokens_unknown_requests on the year, its harness and its model", { timeout: 120_000 }, async (t) => {
  const home = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "agentrun-wrapped-cursor-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  cursorChat(home, "/work/cursor-fixture", 1);
  const { api } = await serve(t, { sessionsHome: { home } });
  const year = (await api("GET", "/wrapped")).body.year;
  const { status, body } = await api("GET", `/wrapped?year=${year}`);
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(body.requests > 0, JSON.stringify(body));
  assert.equal(body.tokens_unknown_requests, body.requests, "every request's tokens unknown");
  assert.deepEqual(body.harnesses.map((h) => [h.harness, h.requests, h.tokens_unknown_requests]), [["cursor", body.requests, body.requests]]);
  assert.deepEqual(body.models.map((m) => [m.requests, m.tokens_unknown_requests]), [[body.requests, body.requests]]);
  assert.equal(body.summary.metrics.tokens.value, null, "unknown tokens are null in wrapped-summary/1");
});

test("GET /wrapped says a Cursor-only year's time is unknown, not zero: time_unknown_requests on the year", { timeout: 120_000 }, async (t) => {
  const home = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "agentrun-wrapped-cursor-time-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  cursorChat(home, "/work/cursor-fixture", 1);
  const { api } = await serve(t, { sessionsHome: { home } });
  const year = (await api("GET", "/wrapped")).body.year;
  const { status, body } = await api("GET", `/wrapped?year=${year}`);
  assert.equal(status, 200, JSON.stringify(body));
  assert.ok(body.requests > 0, JSON.stringify(body));
  assert.equal(body.time_unknown_requests, body.requests, "every request's time unknown");
  assert.equal(body.active_ms, 0);
});

test("GET /wrapped sums the cache the import kept on the year's runs: hit rate, breaks and extra cost by cause; null with none", { timeout: 120_000 }, async (t) => {
  const home = await homeWith(t);
  const { api, store } = await serve(t, { sessionsHome: { home } });
  assert.equal((await api("POST", "/agents", agent("calc"))).status, 201);
  const live = await api("POST", "/agents/calc/runs", { input: { content: "What is six times seven?" } });
  await follow(api, live.body.run_id, ["completed"]);
  const { agentId, revisionId } = await store.runs.get(live.body.run_id);
  assert.equal((await api("GET", "/wrapped?year=2026")).body.cache, null, "no run of the year keeps a cache");
  const causes = (counts) => ({ model: 0, idle: 0, compaction: 0, edited: 0, sidechain: 0, unknown: 0, ...counts });
  const imported = (id, startedAt, cache, source = "claude-code") => store.importRun({ id, agentId, revisionId, importedFrom: { source, session: id }, launch: { body: { input: { content: "hi" }, title: id, place: { mode: "runner" } } }, state: "ended", metrics: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, requests: 1, unmetered: 0, ...(cache ? { cache } : {}) }, startedAt: Date.parse(startedAt), endedAt: Date.parse(startedAt), transcript: [] });
  await imported("imp-1", "2026-03-02T10:00:00Z", { read: 900, prompt: 1000, breaks: causes({ idle: 2, model: 1 }), extraCost: causes({ idle: 0.000003, model: 0.25 }), unpriced: 1 });
  await imported("imp-2", "2026-04-02T10:00:00Z", { read: 100, prompt: 1000, breaks: causes({ idle: 1 }), extraCost: causes({ idle: 0.000004 }), unpriced: 0 }, "codex");
  await imported("imp-none", "2026-05-02T10:00:00Z");
  await imported("imp-old", "2025-03-02T10:00:00Z", { read: 5, prompt: 5, breaks: causes({ edited: 9 }), extraCost: causes(), unpriced: 9 });
  const { status, body } = await api("GET", "/wrapped?year=2026");
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.cache, { runs: 2, hit_rate: 0.5, breaks: causes({ idle: 3, model: 1 }), extra_cost_usd: causes({ idle: 0.000007, model: 0.25 }), unpriced_breaks: 1 }, "the year's two analyzed runs, of either source: one imported before the analysis, and one of 2025, are in no figure");
});

test("GET /wrapped sums the keys and tokens the import cut from the year's runs: runs counted, runs that held one, keys cut; null with none", { timeout: 120_000 }, async (t) => {
  const home = await homeWith(t);
  const { api, store } = await serve(t, { sessionsHome: { home } });
  assert.equal((await api("POST", "/agents", agent("calc"))).status, 201);
  const live = await api("POST", "/agents/calc/runs", { input: { content: "What is six times seven?" } });
  await follow(api, live.body.run_id, ["completed"]);
  const { agentId, revisionId } = await store.runs.get(live.body.run_id);
  assert.equal((await api("GET", "/wrapped?year=2026")).body.secrets, null, "no run of the year keeps a count");
  const imported = (id, startedAt, secrets, source = "claude-code") => store.importRun({ id, agentId, revisionId, importedFrom: { source, session: id }, launch: { body: { input: { content: "hi" }, title: id, place: { mode: "runner" } } }, state: "ended", metrics: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, requests: 1, unmetered: 0, ...(secrets === undefined ? {} : { secrets }) }, startedAt: Date.parse(startedAt), endedAt: Date.parse(startedAt), transcript: [] });
  await imported("imp-1", "2026-03-02T10:00:00Z", 3);
  await imported("imp-2", "2026-04-02T10:00:00Z", 0, "opencode");
  await imported("imp-3", "2026-04-03T10:00:00Z", 1, "codex");
  await imported("imp-none", "2026-05-02T10:00:00Z");
  await imported("imp-old", "2025-03-02T10:00:00Z", 9);
  const { status, body } = await api("GET", "/wrapped?year=2026");
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.secrets, { runs: 3, runs_holding: 2, removed: 4 }, "the year's three counted runs, of any source: one imported before the count, and one of 2025, are in no figure");
});

test("an invalid year or IANA timezone is 400; no year uses the current year in the selected zone", { timeout: 120_000 }, async (t) => {
  const home = await homeWith(t);
  const { api } = await serve(t, { sessionsHome: { home } });
  for (const year of ["26", "2026x", "-2026", "20260", "", "0050", "0000", String(new Date().getFullYear() + 1)]) {
    const refused = await api("GET", `/wrapped?year=${year}`);
    assert.deepEqual([refused.status, refused.body.error?.code], [400, "bad_request"], `${year}: ${JSON.stringify(refused.body)}`);
  }
  for (const timezone of ["Mars/Olympus", "", "Los_Angeles"]) {
    const refused = await api("GET", `/wrapped?timezone=${encodeURIComponent(timezone)}`);
    assert.deepEqual([refused.status, refused.body.error?.code], [400, "bad_request"], `${timezone}: ${JSON.stringify(refused.body)}`);
  }
  const badRefresh = await api("GET", "/wrapped?refresh=0");
  assert.deepEqual([badRefresh.status, badRefresh.body.error?.code], [400, "bad_request"], JSON.stringify(badRefresh.body));
  const now = await api("GET", "/wrapped");
  assert.equal(now.status, 200);
  assert.equal(now.body.year, new Date().getFullYear());
});

test("a server with a public URL does not read the machine's files: 403", { timeout: 120_000 }, async (t) => {
  const home = await homeWith(t);
  const { api } = await serve(t, { publicUrl: "https://agentrun.example.test", sessionsHome: { home } });
  const refused = await api("GET", "/wrapped");
  assert.deepEqual([refused.status, refused.body.error?.code], [403, "forbidden"], JSON.stringify(refused.body));
});

test("the route is under the token: no Bearer is 401, a wrong one is 401", { timeout: 120_000 }, async (t) => {
  const home = await homeWith(t);
  const { api, baseUrl } = await serve(t, { sessionsHome: { home } });
  assert.equal((await fetch(`${baseUrl}/wrapped`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/wrapped`, { headers: { authorization: "Bearer not-the-token" } })).status, 401);
  assert.equal((await api("GET", "/wrapped")).status, 200);
});

test("a Host that is not a loopback name is 403 here even where the server's own Host check lets it through (an allowed name)", { timeout: 120_000 }, async (t) => {
  const home = await homeWith(t);
  const { baseUrl, token, api } = await serve(t, { allowHosts: ["tunnel.example.test"], sessionsHome: { home } });
  const asked = (hostHeader) => new Promise((resolve, reject) => {
    const req = request(`${baseUrl}/wrapped`, { agent: false, headers: { authorization: `Bearer ${token}`, host: hostHeader } }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on("error", reject);
    req.end();
  });
  const port = new URL(baseUrl).port;
  const rebound = await asked(`tunnel.example.test:${port}`);
  assert.deepEqual([rebound.status, rebound.body.error?.code], [403, "forbidden"], JSON.stringify(rebound.body));
  // Another route answers the same Host: it is this one's check, not the server's.
  const other = await asked(`127.0.0.1:${port}`);
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.equal((await api("GET", "/wrapped")).status, 200);
});

test("the owner and loopback checks run before any history read", async () => {
  let reads = 0;
  const routes = (ownershipIssues) => serverReadRoutes({
    store: {},
    ownershipIssues,
    readWrapped: async () => { reads += 1; return { wrapped: {}, unread: 0 }; },
    wrappedWaitMs: () => 0,
    runningViews: () => async () => undefined,
    byHost: () => true,
    bodyOf: async () => ({}),
  });
  await assert.rejects(routes(() => ["is not an owner's server"]).getWrapped({ headers: { host: "127.0.0.1" } }, {}, new URL("http://127.0.0.1/wrapped")), (error) => error?.code === "forbidden");
  await assert.rejects(routes(() => []).getWrapped({ headers: { host: "tunnel.example.test" } }, {}, new URL("http://tunnel.example.test/wrapped")), (error) => error?.code === "forbidden");
  assert.equal(reads, 0);
});

test("the API-only profile refuses it in its own words: 403, not an unknown address", { timeout: 120_000 }, async (t) => {
  const home = await homeWith(t);
  const { api } = await serve(t, { apiOnly: true, runner: false, sessionsHome: { home } });
  const refused = await api("GET", "/wrapped");
  assert.deepEqual([refused.status, refused.body.error?.code], [403, "forbidden"], JSON.stringify(refused.body));
});

test("a session file that cannot be read is counted, as a number and no path, not dropped silently and not a failure of the year", { timeout: 120_000, skip: process.getuid?.() === 0 ? "root reads any file" : false }, async (t) => {
  const home = await homeWith(t);
  const clean = (await (await serve(t, { sessionsHome: { home } })).api("GET", "/wrapped?year=2026")).body;
  assert.equal(clean.unread_files, 0);
  const locked = join(home, ".claude", "projects", "-work-wrapped-fixture", "00000000-0000-4000-8000-000000000002.jsonl");
  await writeFile(locked, `${JSON.stringify({ type: "user", uuid: "x", timestamp: "2026-03-02T09:00:00.000Z", sessionId: "00000000-0000-4000-8000-000000000002", cwd: "/work/wrapped-fixture", message: { role: "user", content: "hi" } })}\n`);
  await chmod(locked, 0);
  t.after(() => chmod(locked, 0o600).catch(() => {}));
  const { api } = await serve(t, { sessionsHome: { home } });
  const { status, body } = await api("GET", "/wrapped?year=2026");
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.unread_files, 1);
  assert.equal(body.requests, 2, "the rest of the year is read");
  assert.equal(JSON.stringify(body).includes("00000000-0000-4000-8000-000000000002"), false, "no path or id");
});

test("a Codex rollout Codex compressed (rollout-*.jsonl.zst) counts in the year; one that does not decompress counts in unread_files, never as no session", { timeout: 120_000 }, async (t) => {
  const home = await homeWith(t);
  const day = join(home, ".codex", "sessions", "2026", "03", "02");
  await mkdir(day, { recursive: true });
  const codexRollout = (id) => [
    { type: "session_meta", timestamp: "2026-03-02T10:00:00.000Z", payload: { id, cwd: "/work/wrapped-fixture", model_provider: "openai" } },
    { type: "turn_context", timestamp: "2026-03-02T10:00:01.000Z", payload: { model: "gpt-fixture", cwd: "/work/wrapped-fixture" } },
    { type: "response_item", timestamp: "2026-03-02T10:00:02.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: WORDS }] } },
    { type: "event_msg", timestamp: "2026-03-02T10:00:03.000Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 70, cached_input_tokens: 0, output_tokens: 7, reasoning_output_tokens: 0, total_tokens: 77 }, total_token_usage: { input_tokens: 70, cached_input_tokens: 0, output_tokens: 7, reasoning_output_tokens: 0, total_tokens: 77 } } } },
  ].map((r) => `${JSON.stringify(r)}\n`).join("");
  const read = "019cad00-0000-7000-8000-0000000000e1";
  const spoilt = "019cad00-0000-7000-8000-0000000000e2";
  await writeFile(join(day, `rollout-2026-03-02T10-00-00-${read}.jsonl.zst`), zstdCompressSync(codexRollout(read)));
  const whole = zstdCompressSync(codexRollout(spoilt));
  await writeFile(join(day, `rollout-2026-03-02T11-00-00-${spoilt}.jsonl.zst`), whole.subarray(0, Math.floor(whole.length / 2)));
  const { api } = await serve(t, { sessionsHome: { home } });
  const { status, body } = await api("GET", "/wrapped?year=2026");
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.sources.map((s) => [s.source, s.sessions, s.requests]).sort(), [["claude-code", 0, 2], ["codex", 1, 1]], "the compressed rollout read");
  assert.equal(body.tokens.input, 300 + 70);
  assert.equal(body.unread_files, 1, "the one cut short: counted, not taken for no session");
  assert.equal(JSON.stringify(body).includes(spoilt), false, "no path or id");
});

test("the import worker's Wrapped read names its bounds and counts timed-out files as unread", { timeout: 120_000 }, async (t) => {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "agentrun-wrapped-worker-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The worker's own import of the import package, and only that one, is a stub that hands back the options it was called with.
  const stub = join(dir, "stub.mjs");
  await writeFile(stub, "export const wrappedHome = async (_home, _year, { threads, readAhead, sourceTimeoutMs, timezone }) => ({ threads, readAhead, sourceTimeoutMs, timezone, coverage: [{ unreadFiles: 3 }] });\nexport const withRetired = (catalog) => catalog;\n");
  const hooks = join(dir, "hooks.mjs");
  await writeFile(hooks, `import { registerHooks } from "node:module";
registerHooks({ resolve: (specifier, context, next) => (specifier === "@parcha/agentrun-import" && context.parentURL?.endsWith("/import-worker.js") ? { url: ${JSON.stringify(pathToFileURL(stub).href)}, shortCircuit: true } : next(specifier, context)) });
`);
  const worker = new Worker(new URL("../dist/import-worker.js", import.meta.url), { workerData: { task: "wrapped", data: dir, home: dir, year: 2026, timezone: "America/Los_Angeles" }, execArgv: ["--import", pathToFileURL(hooks).href] });
  const [answer] = await once(worker, "message");
  assert.deepEqual(answer, { wrapped: { threads: Math.max(1, Math.min(availableParallelism() - 1, 8)), readAhead: 512 * 2 ** 20, sourceTimeoutMs: 120_000, timezone: "America/Los_Angeles", coverage: [{ unreadFiles: 3 }] }, unread: 3 });
});

test("a harness row lists the source behind it, a source of a reader outside the table standing for itself", () => {
  const row = (harness) => ({ harness, sessions: 1, requests: 1, tokens: 1 });
  const src = (source) => ({ source, sessions: 1, requests: 1 });
  const body = wrappedView({ year: 2026, timezone: "UTC", sessions: 3, turns: 0, qualifyingRequests: 3, requests: 3, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0, unpricedRequests: 0, tokensUnknownRequests: 0, timeUnknownRequests: 0, days: [], months: [], hours: [], weekdays: [], timedHours: new Array(24).fill(0), timedWeekdays: new Array(7).fill(0), sessionPromptBuckets: { zero: 3, one: 0, two: 0, three: 0, four: 0, five: 0, six: 0, sevenPlus: 0 }, sessionActiveMinuteBuckets: { under15: 3, from15To59: 0, from60To239: 0, from240: 0 }, activeMs: 0, harnesses: [row("pi"), row("claude-agent"), row("own-harness")], models: [], sources: [src("pi"), src("claude-code"), src("own-harness")], coverage: [] }, [], 0, undefined, undefined, new Date("2026-06-01T00:00:00.000Z"));
  assert.deepEqual(body.harnesses.map((h) => [h.harness, h.sources]), [["pi", ["pi"]], ["claude-agent", ["claude-code"]], ["own-harness", ["own-harness"]]]);
});

test("a server that takes two API tokens does not read the machine's files for either holder: 403", { timeout: 120_000 }, async (t) => {
  const home = await homeWith(t);
  const { api } = await serve(t, { token: "a".repeat(40), tokens: [{ id: "second", token: "b".repeat(40) }], runner: false, sessionsHome: { home } });
  const refused = await api("GET", "/wrapped");
  assert.deepEqual([refused.status, refused.body.error?.code], [403, "forbidden"], JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /takes 2 API tokens/);
});

// A key made in the console for an app is one more caller, as a second token is (claude-login.ts whyNotOneOwner counts
// them): while one is live, neither its holder nor the token reads the machine's year, and once it is revoked the owner does.
test("a server with an API key made in the console does not read the machine's files for anyone: 403 until it is revoked", { timeout: 120_000 }, async (t) => {
  const home = await homeWith(t);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { accounts: true, openSetup: true, runner: false, sessionsHome: { home } });
  const origin = `http://127.0.0.1:${server.port}`;
  const set = await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: "not-a-secret" } });
  assert.equal(set.status, 201, set.text);
  const cookie = cookieOf(set);
  const page = async (method, path, body) => (await call(server.port, { method, path: `/v2${path}`, headers: { cookie, origin, ...(method === "GET" ? {} : { "content-type": "application/json" }) }, body }));
  const made = await page("POST", "/settings/api-keys", { name: "an app" });
  assert.equal(made.status, 201, made.text);
  const byKey = await server.api("GET", "/wrapped?year=2026", undefined, { authorization: `Bearer ${made.json.api_key}` });
  assert.deepEqual([byKey.status, byKey.body.error?.code], [403, "forbidden"], JSON.stringify(byKey.body));
  assert.match(byKey.body.error.message, /has an API key made for apps/);
  assert.equal((await server.api("GET", "/wrapped?year=2026")).status, 403, "the token's own ask too: the key's holder is another caller");
  assert.equal((await page("DELETE", `/settings/api-keys/${made.json.id}`)).status, 204);
  const after = await server.api("GET", "/wrapped?year=2026");
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.equal(after.body.requests, 2);
});

test("a read past the wait answers 503 with a retry while it goes on", { timeout: 120_000 }, async (t) => {
  const home = await homeWith(t);
  const { api } = await serve(t, { sessionsHome: { home }, wrappedWaitMs: 0 });
  // No wait: the worker has not even started when the answer is due. That the read goes on, and is then kept, is keptReads'.
  const early = await api("GET", "/wrapped?year=2026");
  assert.deepEqual([early.status, early.body.error?.code, early.body.error?.retry_after_ms], [503, "unavailable", 5_000], JSON.stringify(early.body));
});

test("within answers the read when it comes in time and undefined at the wait's end, on the clock it is given", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resolve;
  const slow = within(new Promise((r) => (resolve = r)), 15_000);
  t.mock.timers.tick(15_000);
  assert.equal(await slow, undefined, "still going at the wait's end");
  resolve(READ);
  const quick = within(Promise.resolve(READ), 15_000);
  assert.equal(await quick, READ);
  await assert.rejects(within(Promise.reject(new Error("the worker ended")), 15_000), /the worker ended/, "a read that fails in time fails the wait");
});

test("Wrapped prices at serve's catalog: a model serve lists and pi-ai's built-in list does not is priced, not unpriced", { timeout: 120_000 }, async (t) => {
  const home = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "agentrun-wrapped-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, ".pi", "agent", "sessions", "--work-fixture--", "2026-03-02T09-00-00_pi-free.jsonl");
  await mkdir(join(file, ".."), { recursive: true });
  const stampAt = (s) => `2026-03-02T09:00:0${s}.000Z`;
  const records = [
    { type: "session", id: "pi-free", cwd: "/work/fixture", timestamp: stampAt(0) },
    { type: "message", timestamp: stampAt(1), message: { role: "user", content: "hi", timestamp: Date.parse(stampAt(1)) } },
    // serve's ADDED_MODELS (local-models.ts): an OpenRouter model at $0 that pi-ai's built-in catalog does not list.
    { type: "message", timestamp: stampAt(2), message: { role: "assistant", provider: "openrouter", model: "inclusionai/ling-3.2-flash:free", content: [{ type: "text", text: "Done." }], stopReason: "stop", usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, timestamp: Date.parse(stampAt(2)) } },
  ];
  await writeFile(file, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
  const { api } = await serve(t, { sessionsHome: { home } });
  const { status, body } = await api("GET", "/wrapped?year=2026");
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.models.map((m) => [m.model, m.requests]), [["openrouter/inclusionai/ling-3.2-flash:free", 1]]);
  assert.deepEqual([body.unpriced_requests, body.cost_usd], [0, 0], "priced at its $0 entry");
});

// keptReads over reads the test settles by hand, on a mocked clock (Date only: setImmediate stays real).
function keptOver() {
  const calls = [];
  const kept = keptReads((year) => new Promise((resolve, reject) => void calls.push({ year, resolve, reject })));
  return { calls, kept };
}
const READ = { wrapped: {}, unread: 0 };
const settled = () => new Promise((resolve) => setImmediate(resolve));

test("keptReads shares an active read, keeps a complete current year for a day, and refreshes explicitly", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 5, 1).getTime() });
  const { calls, kept } = keptOver();
  const first = kept(2026);
  t.mock.timers.tick(10 * 60_000);
  assert.equal(kept(2026), first, "a read still going is shared, past any minute");
  assert.equal(calls.length, 1);
  calls[0].resolve(READ);
  await first;
  await settled();
  t.mock.timers.tick(23 * 60 * 60_000);
  assert.equal(kept(2026), first, "kept within the day after it ended");
  const refreshed = kept(2026, true);
  assert.notEqual(refreshed, first, "refresh starts a new completed read before the day ends");
  assert.deepEqual(calls.map((call) => call.year), [2026, 2026]);
  calls[1].resolve(READ);
  await refreshed;
});

test("keptReads keeps a year already over until the server stops, and reads each year once", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 5, 1).getTime() });
  const { calls, kept } = keptOver();
  const past = kept(2025);
  calls[0].resolve(READ);
  await past;
  await settled();
  t.mock.timers.tick(30 * 24 * 3_600_000);
  assert.equal(kept(2025), past);
  kept(2024);
  assert.deepEqual(calls.map((call) => call.year), [2025, 2024]);
});

test("keptReads retries an incomplete past-year snapshot after a minute", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 5, 1).getTime() });
  const { calls, kept } = keptOver();
  const partial = kept(2025);
  calls[0].resolve({ wrapped: { coverage: [{ status: "timed_out" }] }, unread: 3 });
  await partial;
  await settled();
  t.mock.timers.tick(59_000);
  assert.equal(kept(2025), partial, "the partial answer is shared within the retry window");
  t.mock.timers.tick(2_000);
  assert.notEqual(kept(2025), partial, "a transient source timeout cannot freeze an incomplete past year until restart");
  assert.deepEqual(calls.map((call) => call.year), [2025, 2025]);
});

test("keptReads keeps a read that failed for a minute, as it keeps one that read: the next ask gets its failure, not a second read", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 5, 1).getTime() });
  const { calls, kept } = keptOver();
  const failed = kept(2025);
  calls[0].reject(new Error("the worker ended"));
  await assert.rejects(failed, /the worker ended/);
  await settled();
  t.mock.timers.tick(59_000);
  assert.equal(kept(2025), failed, "the failure is kept within the minute: a home past the worker's heap is not read again on every ask");
  assert.equal(calls.length, 1);
  t.mock.timers.tick(2_000);
  const again = kept(2025);
  assert.notEqual(again, failed, "read again past the minute, even for a year already over");
  assert.equal(calls.length, 2);
  calls[1].resolve(READ);
  assert.equal(await again, READ);
});

test("loggedReads: an ask answered 503 whose read then fails logs it once, and the asks after it get that failure with no second read", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date(2026, 5, 1).getTime() });
  const calls = [];
  const logged = [];
  const kept = loggedReads((year) => new Promise((resolve, reject) => calls.push({ year, resolve, reject })), (year, error) => logged.push([year, error.message]));
  const first = within(kept(2026), 15_000);
  t.mock.timers.tick(15_000);
  assert.equal(await first, undefined, "the first ask's answer: still being read (the route's 503)");
  calls[0].reject(new Error("the worker ended (1) with no answer"));
  await settled();
  assert.deepEqual(logged, [[2026, "the worker ended (1) with no answer"]], "logged once, though no ask was waiting");
  t.mock.timers.tick(30_000);
  await assert.rejects(within(kept(2026), 15_000), /the worker ended/, "the next ask gets the failure (the route's 500)");
  await assert.rejects(within(kept(2026), 15_000), /the worker ended/);
  assert.equal(calls.length, 1, "no second read within the minute");
  assert.equal(logged.length, 1, "and no second log line");
});

// A read of this year that started before New Year holds the year only up to then: once it is over, that read is still
// not the whole year, so it keeps the minute's rule. A year is kept for good only when it was over before its read began.
test("keptReads keeps a year for good only when it was over before its read started: one read before New Year is read again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 31, 22, 0).getTime() });
  const { calls, kept } = keptOver();
  const first = kept(2026);
  calls[0].resolve(READ);
  await first;
  await settled();
  t.mock.timers.tick(2 * 3_600_000 + 2 * 60_000);
  assert.notEqual(kept(2026), first, "read again: the kept read began before 2026 was over");
  assert.deepEqual(calls.map((call) => call.year), [2026, 2026]);
});

// The year is the one the read BEGAN in: a read that begins before New Year and ends after it still holds the year only
// up to its start, so it is not kept for good either.
test("keptReads takes the year from when the read began, not when it ended: a read across New Year is read again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 31, 23, 59).getTime() });
  const { calls, kept } = keptOver();
  const first = kept(2026);
  t.mock.timers.tick(2 * 60_000);
  calls[0].resolve(READ);
  await first;
  await settled();
  t.mock.timers.tick(2 * 60_000);
  assert.notEqual(kept(2026), first, "read again: the read began in 2026, before the year was over");
  assert.deepEqual(calls.map((call) => call.year), [2026, 2026]);
});

// Each read is a worker holding a year's sessions (up to 2 GB): one at a time per server, so asking for several years
// at once never runs several. A year waiting its turn is a read still going: past the route's wait it answers 503.
test("keptReads reads one year at a time: the next starts when the one before ends, whether it read or failed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 5, 1).getTime() });
  const { calls, kept } = keptOver();
  const a = kept(2025);
  const b = kept(2024);
  const c = kept(2023);
  assert.equal(kept(2024), b, "a year waiting its turn is shared too");
  await settled();
  assert.deepEqual(calls.map((call) => call.year), [2025], "only the first read runs");
  calls[0].resolve(READ);
  await a;
  await settled();
  assert.deepEqual(calls.map((call) => call.year), [2025, 2024]);
  calls[1].reject(new Error("the worker ended"));
  await assert.rejects(b, /the worker ended/);
  await settled();
  assert.deepEqual(calls.map((call) => call.year), [2025, 2024, 2023], "a failed read frees the turn");
  calls[2].resolve(READ);
  assert.equal(await c, READ);
});
