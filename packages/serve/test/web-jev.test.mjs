// serve's web tools with Jev: where the run's process holds TypeSafe's key as it was handed (the claim's own environment
// here, as the runner hands it), web_search's results are ranked by Jev on jev-1.16.0 under rerank+label, each request
// booked on the run's ledger at the cost Jev reported, never above its hold. No TypeSafe key (an OpenRouter one alone,
// or one only in this process's environment), or AGENTRUN_WEB_JEV_OFF=1, and there is no decider. A failing Jev leaves
// the results unsifted; a fetch without an objective asks only the page guard. The runner hands the key only to
// a run whose web tools run, on TypeSafe's route, with Jev not off; capabilities' why says which. Jev is the fake
// (fixtures/faux-jev-web.mjs over faux-jev.mjs), Parallel too; nothing leaves the machine. The key is the fake's canary,
// and the test checks it is in no log line, answer, filed call or argv.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CANARY as JEV_KEY } from "./fixtures/faux-jev-web.mjs";
import { CANARY as PARALLEL_KEY } from "./fixtures/faux-parallel.mjs";
import { agent, paidBookings, serve, toolLedger } from "./support.mjs";
import { TOOL_VALUE } from "../dist/result.js";

const { searchFor, webSearchTool } = await import("../dist/web-search.js");
const { webFetchTool } = await import("../dist/web-fetch.js");
const { webOf } = await import("../dist/web-run.js");
const { canonicalToolSettings, checkToolSettings, claimPlane, handsJevWeb, explainsView, planeFor, recheckPlane, relaunchPlane, settingsIssues, TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { decisionKeysFor } = await import("../dist/decisions.js");
const { bookedIn } = await import("../dist/paid-calls.js");
const { claimSecrets } = await import("../dist/runner/claim-secrets.js");
const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { putSealedKey } = await import("../dist/server-keys.js");

const FAUX_JEV = new URL("./fixtures/faux-jev-web.mjs", import.meta.url).pathname;
const FAUX_PARALLEL = new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname;
const FAUX_WEB = new URL("./fixtures/faux-web.mjs", import.meta.url).pathname;
/** What capabilities' why must say for a web_search the run's own Web runs, where Jev runs on TypeSafe's key: Jev and its
 *  model, TypeSafe, and that each result's URL goes there. Facts, never the sentence, so a rewording keeps them. */
const ON = [/\bJev\b/, /jev-1\.16\.0/, /TypeSafe/, /\bURL\b/];
/** What it must say for a web_fetch the run's own Web serves, where Jev runs on TypeSafe's key: Jev and its model,
 *  TypeSafe, and that the page's text goes there. */
const FETCH_ON = [/\bJev\b/, /jev-1\.16\.0/, /TypeSafe/, /page's text/];
/** Whether `why` says each of `facts`. */
const says = (why, facts) => facts.every((fact) => fact.test(why));

/** A claim's tool environment as the runner hands it: Parallel's key and a plane resolving both web tools to Parallel,
 *  under --faux, with `more` laid over (TypeSafe's key, the off switch). */
const claimEnv = (more = {}) => ({
  AGENTRUN_SERVE_FAUX: "1",
  AGENTRUN_SERVE_FAUX_PARALLEL: FAUX_PARALLEL,
  AGENTRUN_SERVE_FAUX_JEV: FAUX_JEV,
  AGENTRUN_SERVE_FAUX_WEB: FAUX_WEB,
  PARALLEL_API_KEY: PARALLEL_KEY,
  [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "parallel", web_fetch: "parallel" }),
  ...more,
});

/** `name` set to `value` in this process's environment for the test (deleted when undefined), as it was after. */
function processEnv(t, name, value) {
  const before = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  t.after(() => (before === undefined ? delete process.env[name] : (process.env[name] = before)));
}

/** The Jev requests the fake was sent in this test, as faux-jev-web.mjs files them, and the file's raw text. */
function jevCalls(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "web-jev-"));
  const file = join(dir, "calls.ndjson");
  writeFileSync(file, "");
  processEnv(t, "AGENTRUN_TEST_FAUX_JEV_WEB_CALLS", file);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = () => readFileSync(file, "utf8");
  return Object.assign(() => raw().split("\n").filter(Boolean).map((line) => JSON.parse(line)), { raw });
}

/** What the server writes to stderr while `fn` runs, and what `fn` gave. */
async function withStderr(t, fn) {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => (lines.push(String(chunk)), typeof rest.at(-1) === "function" && rest.at(-1)(), true);
  t.after(() => (process.stderr.write = write));
  try {
    return { got: await fn(), lines: lines.join("").split("\n").filter(Boolean) };
  } finally {
    process.stderr.write = write;
  }
}

/** `fn` inside a call on a fresh run ledger (paid-calls.ts), the ledger's paid rows after, and each hold it admitted. */
async function onLedger(fn) {
  const ledger = await toolLedger();
  const holds = [];
  const paid = { admit: (request) => (holds.push(request), ledger.admit(request)), settle: (id, usd, options) => ledger.settle(id, usd, options) };
  const got = await bookedIn({ call: "test-call", paid }, fn);
  return { got, rows: paidBookings(await ledger.records()), holds };
}

const search = (env) => searchFor(env, { query: "widgets delaware", n: 4 });

test("with TypeSafe's key handed, web_search's results are ranked by Jev on jev-1.16.0 under rerank+label, and the key is in no log, answer, filed call or argv", async (t) => {
  const calls = jevCalls(t);
  const env = claimEnv({ TYPESAFE_API_KEY: JEV_KEY });
  const { got, lines } = await withStderr(t, () => onLedger(() => search(env)));
  const found = got.got;
  assert.equal(found.error, undefined, `the search ran: ${JSON.stringify(found)}`);
  assert.match(found.sift ?? "", /^jev ordered \d+ results by relevance/, `Jev reranked the results (rerank+label): sift ${JSON.stringify(found.sift)}`);
  assert.ok(found.results.length > 0 && found.results.every((r) => typeof r.relevance === "number"), "every result is kept, each with its relevance");
  const sent = calls();
  assert.ok(sent.length >= 1, "Jev was asked");
  assert.deepEqual([...new Set(sent.map((c) => c.model))], ["jev-1.16.0"], "every Jev request's wire body names jev-1.16.0");
  assert.ok(sent.every((c) => c.authorized), "each carried the handed key");
  const start = lines.filter((line) => line.includes("event=web_destinations"));
  assert.equal(start.length, 1, lines.join("\n"));
  assert.match(start[0], / classifier="jev jev-1\.16\.0 rerank\+label"$/, "the start line names the classifier");
  for (const [where, text] of [["the server's log", lines.join("\n")], ["the answer", JSON.stringify(found)], ["the filed calls", calls.raw()], ["the ledger", JSON.stringify(got.rows)], ["argv", process.argv.join(" ")]]) {
    assert.ok(!text.includes(JEV_KEY), `the key is in ${where}`);
  }
});

test("web_search's objective is what Jev ranks against: the call's objective in, each sift request's query out, its keyword queries not", async (t) => {
  const calls = jevCalls(t);
  const objective = "Which state is Widgets, Inc. incorporated in, and in what year?";
  const queries = ["widgets inc delaware", "widgets incorporation year"];
  const { got: found } = await onLedger(() => searchFor(claimEnv({ TYPESAFE_API_KEY: JEV_KEY }), { objective, queries, n: 4 }));
  assert.equal(found.error, undefined, `the search ran on its objective and queries: ${JSON.stringify(found).slice(0, 300)}`);
  assert.match(found.sift ?? "", /^jev ordered \d+ results by relevance/, `Jev reranked the results: sift ${JSON.stringify(found.sift)}`);
  const sent = calls();
  assert.ok(sent.length >= 1, "Jev was asked");
  assert.deepEqual([...new Set(sent.map((c) => c.query))], [objective], "Jev ranked the results against the objective, not a keyword query");
  assert.deepEqual([...new Set(sent.map((c) => c.task))], [null], "no task given: the objective is the whole need");
});

test("Jev's requests are booked on the run's ledger at the cost Jev reported, under their hold; at the hold when it reports none", async (t) => {
  jevCalls(t);
  processEnv(t, "AGENTRUN_TEST_FAUX_JEV_COST", "0.000001");
  const reported = await onLedger(() => search(claimEnv({ TYPESAFE_API_KEY: JEV_KEY })));
  const jev = ({ rows, holds }) => ({ charges: rows.filter((row) => row.charged_by === "jev" && row.kind === "agentrun.tool_cost"), holds: holds.filter((hold) => hold.chargedBy === "jev") });
  const got = jev(reported);
  assert.equal(got.holds.length, 1, `one Jev request was held on the ledger: ${JSON.stringify(reported.holds)}`);
  assert.equal(got.charges.length, 1, `and charged: ${JSON.stringify(reported.rows)}`);
  assert.ok(got.holds[0].holdUsd > 0.000001, `the hold (${got.holds[0].holdUsd}) is above the reported cost`);
  assert.equal(got.charges[0].usd, 0.000001, "the ledger row is the cost Jev reported, not the hold");

  processEnv(t, "AGENTRUN_TEST_FAUX_JEV_COST", undefined);
  processEnv(t, "AGENTRUN_TEST_FAUX_JEV_NO_USAGE", "1");
  const none = jev(await onLedger(() => search(claimEnv({ TYPESAFE_API_KEY: JEV_KEY }))));
  assert.equal(none.charges.length, 1, "the request with no cost is charged");
  assert.equal(none.charges[0].usd, none.holds[0].holdUsd, "no cost reported: the row is the hold");
});

test("a Jev request's receipt line is its ledger row: the cost Jev reported below the hold, one figure in both", async (t) => {
  jevCalls(t);
  processEnv(t, "AGENTRUN_TEST_FAUX_JEV_COST", "0.000002");
  const { got, rows, holds } = await onLedger(() => webOf(claimEnv({ TYPESAFE_API_KEY: JEV_KEY })).search({ objective: "widgets delaware" }, { n: 4 }));
  const lines = got.receipt.cost.lines.filter((line) => line.by === "jev");
  const charges = rows.filter((row) => row.charged_by === "jev" && row.kind === "agentrun.tool_cost");
  const held = holds.filter((hold) => hold.chargedBy === "jev");
  assert.equal(lines.length, 1, `one Jev line on the receipt: ${JSON.stringify(got.receipt.cost.lines)}`);
  assert.equal(charges.length, 1, `one Jev row on the ledger: ${JSON.stringify(rows)}`);
  assert.ok(held[0].holdUsd > 0.000002, `the hold (${held[0].holdUsd}) is above the reported cost`);
  assert.equal(charges[0].usd, 0.000002, "the ledger row is the cost Jev reported");
  assert.equal(lines[0].usd, charges[0].usd, `the receipt says what the ledger booked, not the hold: ${JSON.stringify(lines[0])}`);
  assert.equal(lines[0].basis, "the cost jev reported");
});

test("a Jev request whose settle fails: the ledger keeps its hold, and so does its receipt line, its basis quoting the cost Jev reported", async (t) => {
  jevCalls(t);
  processEnv(t, "AGENTRUN_TEST_FAUX_JEV_COST", "0.000002");
  const ledger = await toolLedger(1);
  const jev = [];
  const paid = {
    admit: (request) => (request.chargedBy === "jev" && jev.push(request), ledger.admit(request)),
    settle: (id, usd, options) => (jev.some((hold) => hold.id === id) ? Promise.reject(new Error("the ledger is down")) : ledger.settle(id, usd, options)),
  };
  const got = await bookedIn({ call: "test-call", paid }, () => webOf(claimEnv({ TYPESAFE_API_KEY: JEV_KEY })).search({ objective: "widgets delaware" }, { n: 4 }));
  const rows = paidBookings(await ledger.records());
  const lines = got.receipt.cost.lines.filter((line) => line.by === "jev");
  assert.equal(lines.length, 1, `one Jev line on the receipt: ${JSON.stringify(got.receipt.cost.lines)}`);
  assert.equal(jev.length, 1, "one Jev request held");
  assert.ok(jev[0].holdUsd > 0.000002, `the hold (${jev[0].holdUsd}) is above the reported cost`);
  assert.deepEqual(rows.filter((row) => row.charged_by === "jev" && row.kind === "agentrun.tool_cost"), [], "no settle landed: no Jev charge row");
  assert.equal(ledger.heldUsd(), jev[0].holdUsd, "the ledger keeps the Jev hold, and only it");
  assert.deepEqual(rows.filter((row) => row.charged_by === "jev").map((row) => row.heldUsd), [jev[0].holdUsd], "its one ledger row is the hold");
  assert.equal(lines[0].usd, ledger.heldUsd(), `the receipt says what the ledger booked, the hold: ${JSON.stringify(lines[0])}`);
  assert.match(lines[0].basis, /settle failed/, "the basis says the settle failed");
  assert.match(lines[0].basis, /\$0\.000002 \(the cost jev reported\)/, "and quotes the cost Jev reported");
});

test("no decider without TypeSafe's key: an OpenRouter key alone, a key only in this process's environment, or AGENTRUN_WEB_JEV_OFF=1", async (t) => {
  const calls = jevCalls(t);
  const plain = (await onLedger(() => search(claimEnv()))).got;
  assert.equal(plain.sift, undefined, "no key: no sift line");
  const routed = (await onLedger(() => search(claimEnv({ OPENROUTER_API_KEY: JEV_KEY })))).got;
  assert.equal(routed.sift, undefined, "an OpenRouter key gives no web decider");
  const off = (await onLedger(() => search(claimEnv({ TYPESAFE_API_KEY: JEV_KEY, AGENTRUN_WEB_JEV_OFF: "1" })))).got;
  assert.equal(off.sift, undefined, "AGENTRUN_WEB_JEV_OFF=1: no decider, whatever key is handed");
  processEnv(t, "TYPESAFE_API_KEY", JEV_KEY);
  const ambient = (await onLedger(() => search(claimEnv()))).got;
  assert.equal(ambient.sift, undefined, "a key in this process's environment, not the one the run was handed, gives no decider");
  assert.deepEqual(plain.results.map((r) => r.url), ambient.results.map((r) => r.url));
  assert.deepEqual(calls(), [], "Jev was never asked");
});

test("a failing Jev leaves the results unsifted, as without it; a fetch with no objective asks only the page guard and keeps its page whole", async (t) => {
  const calls = jevCalls(t);
  const without = (await onLedger(() => search(claimEnv()))).got;
  processEnv(t, "AGENTRUN_TEST_FAUX_JEV_STATUS", "503");
  // The search's page checks do not hold delivery, so they would be counted among the fetch's below.
  const failing = (await onLedger(() => search(claimEnv({ TYPESAFE_API_KEY: JEV_KEY, AGENTRUN_PAGE_GUARD: "off" })))).got;
  assert.match(failing.sift ?? "", /^not run \(.+\); these results are unsifted$/, `the sift says why not: ${JSON.stringify(failing.sift)}`);
  assert.deepEqual(failing.results, without.results, "the results are the provider's, whole and in its order");
  assert.ok(calls().length >= 1, "Jev was asked, and failed");

  processEnv(t, "AGENTRUN_TEST_FAUX_JEV_STATUS", undefined);
  const before = calls().length;
  const read = async (env) => (await onLedger(async () => (await webFetchTool(env).execute({ url: "http://public.example/notes.txt" }, {}, {})).details[TOOL_VALUE])).got;
  const plain = await read(claimEnv());
  const judged = await read(claimEnv({ TYPESAFE_API_KEY: JEV_KEY }));
  assert.equal(plain.ok, true, `the page was read: ${JSON.stringify(plain)}`);
  assert.equal(judged.text, plain.text, "the page is whole");
  assert.equal(Object.hasOwn(judged, "sift"), false, `no sift field without an objective: ${JSON.stringify(judged.sift)}`);
  assert.equal(calls().length, before + 1, "a fetch with no objective asks the guard once");
  assert.equal(calls().at(-1).questions, 2);
  assert.match(judged.warning, /addressed to an AI reader/);
});

test("the runner hands TypeSafe's key for web tools that run, on TypeSafe's route, unless Jev is off", () => {
  const server = { TYPESAFE_API_KEY: JEV_KEY };
  const keys = (env, plane) => Object.keys(decisionKeysFor(env, { providers: [], parallelWeb: false, jevWeb: handsJevWeb(plane, env) }));
  assert.deepEqual(keys(server, { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" }), ["TYPESAFE_API_KEY"], "a run whose web tools run gets TypeSafe's key");
  assert.deepEqual(keys(server, { web_fetch: "kernel" }), ["TYPESAFE_API_KEY"], "a web_fetch that runs is enough");
  assert.deepEqual(keys(server, {}), [], "a run with no web tool gets none");
  assert.deepEqual(keys(server, { web_search: "unavailable: turned off" }), [], "web_search off: none");
  assert.deepEqual(keys({ ...server, AGENTRUN_WEB_JEV_OFF: "1" }, { web_search: "parallel" }), [], "AGENTRUN_WEB_JEV_OFF=1: none");
  assert.deepEqual(keys({ OPENROUTER_API_KEY: JEV_KEY }, { web_search: "parallel" }), [], "an OpenRouter key is never handed for the web tools");
});

test("a claim whose web tools run is handed the runner's TypeSafe key in its own environment; none with AGENTRUN_WEB_JEV_OFF=1 or no web tool", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "web-jev-claim-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => { await store.close().catch(() => {}); rmSync(dir, { recursive: true, force: true }); });
  const seal = randomBytes(32);
  await putSealedKey(store, seal, "TYPESAFE_API_KEY", JEV_KEY);
  const claim = (env, tools, plane) => claimSecrets({ store, sealKey: seal, env, redact: { carry() {} } }, { kind: "agentic", body: { tools } }, { plane });
  const web = { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" };
  // Compared, never printed: a failing assert shows only whether the key was handed, not the key.
  const handed = (env) => (env.TYPESAFE_API_KEY === undefined ? "none" : env.TYPESAFE_API_KEY === JEV_KEY ? "the key" : "another value");
  assert.equal(handed(await claim({}, ["web_search", "web_fetch"], web)), "the key", "a run whose web tools run gets the key, as Parallel's is handed");
  assert.equal(handed(await claim({ AGENTRUN_WEB_JEV_OFF: "1" }, ["web_search", "web_fetch"], web)), "none", "Jev off: no key");
  assert.equal(handed(await claim({}, ["read"], {})), "none", "no web tool: no key");
  const browser = { kind: "agentic", body: { tools: [], computer: { kind: "browser", provider: "browserbase" } } };
  const { toolingOf } = await import("../dist/tools.js");
  const onComputer = async (env, runner = {}) => {
    const plane = planeFor(env, await toolingOf(browser), {});
    return handed(await claimSecrets({ store, sealKey: seal, env: runner, redact: { carry() {} } }, browser, { plane }));
  };
  assert.equal(await onComputer({}), "the key", "a browser computer supplies browser reads without an explicit tool");
  assert.equal(await onComputer({ AGENTRUN_WEB_JEV_OFF: "1" }), "the key", "a runner host without the switch runs its page guard, on the key");
  assert.equal(await onComputer({ AGENTRUN_WEB_JEV_OFF: "1" }, { AGENTRUN_PAGE_GUARD: "off" }), "none", "the server's switch travels to a separate runner: with no guard there, no key");
});

/** A claim store holding TypeSafe's key sealed, and a claim of a revision on `harness` with `tools` on `plane`: whether
 *  its environment was handed the key ("the key"), compared and never printed. */
async function nativeClaims(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "web-jev-native-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => { await store.close().catch(() => {}); rmSync(dir, { recursive: true, force: true }); });
  const seal = randomBytes(32);
  await putSealedKey(store, seal, "TYPESAFE_API_KEY", JEV_KEY);
  return async (harness, tools, plane) => {
    const env = await claimSecrets({ store, sealKey: seal, env: {}, redact: { carry() {} } }, { kind: "agentic", body: { harness, tools } }, { plane });
    return env.TYPESAFE_API_KEY === undefined ? "none" : env.TYPESAFE_API_KEY === JEV_KEY ? "the key" : "another value";
  };
}

test("a codex run on its own (native) search with web_fetch is handed TypeSafe's key, for the fetch", async (t) => {
  const claim = await nativeClaims(t);
  assert.equal(await claim("codex", ["web_search", "web_fetch"], { web_search: "native", web_fetch: "firecrawl-keyless" }), "the key", "web_fetch is always the run's own, so Jev may run on it");
});

test("a codex run on its own (native) search with no web_fetch is not handed TypeSafe's key: no Jev call can happen", async (t) => {
  const claim = await nativeClaims(t);
  assert.equal(await claim("codex", ["web_search"], { web_search: "native" }), "none", "codex native search runs inside the CLI, so no key for it");
});

test("a pi run on native search is handed TypeSafe's key: its hosted search goes through the run's own web_search", async (t) => {
  const claim = await nativeClaims(t);
  assert.equal(await claim("pi", ["web_search"], { web_search: "native" }), "the key", "pi native search is ours, ranked by Jev");
});

test("a codex run on auto with web_search alone is handed TypeSafe's key: auto is the run's own search on every harness", async (t) => {
  const claim = await nativeClaims(t);
  // The plane the server resolves for the run at launch, on a server whose codex has its own search (OpenAI's key).
  const plane = planeFor({ OPENAI_API_KEY: "not-a-secret" }, { harness: "codex", tools: ["web_search"] }, {});
  assert.notEqual(plane.web_search, "native", `auto resolves to the run's own search on codex, not Codex's: ${JSON.stringify(plane)}`);
  assert.equal(await claim("codex", ["web_search"], plane), "the key", "the run's own web_search is ranked by Jev, so its key is handed");
});

test("Jev off on the server holds on a runner host without the switch: the run's plane carries it, so nothing is ranked; the key is handed for that host's page check", async (t) => {
  const calls = jevCalls(t);
  const claim = await nativeClaims(t);
  const tooling = { harness: "pi", tools: ["web_search", "web_fetch"] };
  // The plane the server resolves at launch under its own switch; the runner host that claims the run has none.
  const server = { AGENTRUN_WEB_JEV_OFF: "1", PARALLEL_API_KEY: PARALLEL_KEY };
  const plane = planeFor(server, tooling, {});
  assert.equal(plane.jev, "off", `the server's plane says Jev is off: ${JSON.stringify(plane)}`);
  assert.equal(await claim("pi", tooling.tools, plane), "the key", "that host's page guard is on by default, so it hands the key for the check");
  const toolEnv = claimEnv({ TYPESAFE_API_KEY: JEV_KEY, [TOOL_PLANE_ENV]: JSON.stringify({ ...plane, web_search: "parallel", web_fetch: "parallel" }) });
  const found = (await onLedger(() => search(toolEnv))).got;
  assert.equal(found.sift, undefined, "its plane says Jev is off, so nothing is ranked");
  assert.ok(calls().every((call) => call.query === null), "Jev was asked no ranking question");
});

test("a run's kept Jev off holds when its runner checks the plane again: a runner without the switch keeps it, one with it adds it", () => {
  const kept = { web_search: "parallel", web_fetch: "parallel", jev: "off" };
  const runner = { PARALLEL_API_KEY: PARALLEL_KEY };
  assert.equal(recheckPlane(kept, runner).jev, "off", `a runner host with no switch of its own keeps the server's Jev off: ${JSON.stringify(recheckPlane(kept, runner))}`);
  assert.equal(recheckPlane({ web_search: "parallel" }, { ...runner, AGENTRUN_WEB_JEV_OFF: "1" }).jev, "off", "a runner's own switch adds Jev off");
  assert.equal(recheckPlane({ web_search: "parallel" }, runner).jev, undefined, "neither the plane nor the runner turns it off: Jev stays on");
});

test("capabilities' why says what Jev does with web_search: on with TypeSafe's key, off with an OpenRouter key alone or AGENTRUN_WEB_JEV_OFF; nothing with no key", () => {
  const why = (env) => explainsView(env, {}).web_search.why;
  const resolves = explainsView({}, {}).web_search.resolves;
  const ours = Object.keys(resolves).find((harness) => resolves[harness] === "firecrawl-keyless");
  assert.ok(ours, `a harness whose web_search is the run's own: ${JSON.stringify(resolves)}`);
  assert.ok(says(why({ TYPESAFE_API_KEY: JEV_KEY })[ours], ON), why({ TYPESAFE_API_KEY: JEV_KEY })[ours]);
  const openRouter = why({ OPENROUTER_API_KEY: JEV_KEY })[ours];
  assert.ok(/\bJev off\b/.test(openRouter) && /TypeSafe key/.test(openRouter) && !says(openRouter, ON), `an OpenRouter key alone: Jev off, for want of a TypeSafe key: ${openRouter}`);
  const off = why({ TYPESAFE_API_KEY: JEV_KEY, AGENTRUN_WEB_JEV_OFF: "1" })[ours];
  assert.ok(/\bJev off\b/.test(off) && /AGENTRUN_WEB_JEV_OFF/.test(off) && !says(off, ON), `the switch: Jev off, naming it: ${off}`);
  assert.doesNotMatch(why({})[ours], /Jev/, "no key: the why is as it was");
  assert.ok(!JSON.stringify(explainsView({ TYPESAFE_API_KEY: JEV_KEY }, {})).includes(JEV_KEY), "the key is in no why");
});

test("capabilities disclose separate browser and fetch page guard limits", () => {
  const env = { KERNEL_API_KEY: "fake-test-key", TYPESAFE_API_KEY: JEV_KEY };
  const { browser, web_fetch } = explainsView(env, {});
  for (const mode of ["shadow", "warn", "gate"]) {
    const why = explainsView({ ...env, AGENTRUN_PAGE_GUARD: mode }, {}).browser.why.pi;
    assert.match(why, /\brun\b.*only in gate mode/);
  }
  assert.match(browser.why.pi, /URL.*up to four windows of 16,000 characters.*64,000.*redacted.*TypeSafe.*operator/);
  assert.match(web_fetch.why.pi, /first 16,000 characters/);
  const gated = explainsView({ ...env, AGENTRUN_PAGE_GUARD: "gate" }, {}).web_fetch.why.pi;
  assert.match(gated, /title.*links.*chunks.*windows of (?:up to )?16,000 characters/);
  assert.doesNotMatch(gated, /first 16,000/);
  assert.doesNotMatch(web_fetch.why.pi, /four windows|64,000/);
  assert.doesNotMatch(explainsView({ ...env, AGENTRUN_PAGE_GUARD: "off" }, {}).browser.why.pi, /TypeSafe/);
});

test("capabilities' why for web_fetch says what goes to TypeSafe where Jev picks its chunks: the page's text and the objective; off, or with no TypeSafe key, it claims none", () => {
  const why = (env, settings = {}) => explainsView(env, settings).web_fetch.why;
  const harnesses = Object.keys(why({}));
  assert.ok(harnesses.length > 0, "capabilities lists harnesses");
  for (const harness of harnesses) {
    const on = why({ TYPESAFE_API_KEY: JEV_KEY })[harness];
    assert.ok(says(on, FETCH_ON), `${harness}: a server holding TypeSafe's key says web_fetch sends the page's text to TypeSafe: ${on}`);
    const keyedEnv = { TYPESAFE_API_KEY: JEV_KEY, PARALLEL_API_KEY: PARALLEL_KEY };
    const keyed = why(keyedEnv)[harness];
    assert.ok(explainsView(keyedEnv, {}).web_fetch.resolves[harness] === "parallel" && says(keyed, FETCH_ON), `${harness}: Parallel first, and the same TypeSafe facts: ${keyed}`);
    const off = why({ TYPESAFE_API_KEY: JEV_KEY, AGENTRUN_WEB_JEV_OFF: "1" })[harness];
    assert.ok(/\bJev off\b/.test(off) && /AGENTRUN_WEB_JEV_OFF/.test(off) && !/page's text/.test(off), `${harness}: Jev off claims nothing goes to TypeSafe: ${off}`);
    const openRouter = why({ OPENROUTER_API_KEY: JEV_KEY })[harness];
    assert.ok(/\bJev off\b/.test(openRouter) && /TypeSafe key/.test(openRouter) && !/page's text/.test(openRouter), `${harness}: an OpenRouter key alone: no web Jev: ${openRouter}`);
    assert.doesNotMatch(why({})[harness], /Jev|TypeSafe/, `${harness}: no key: the why is as it was`);
    assert.doesNotMatch(why({ TYPESAFE_API_KEY: JEV_KEY }, { web_fetch: { permission: "deny" } })[harness], /TypeSafe/, `${harness}: a denied web_fetch sends nothing, and says nothing of Jev`);
  }
});

test("web_search's description says a result may carry relevance and a sift line says how the results were ranked, naming no provider", () => {
  const { description } = webSearchTool(claimEnv());
  assert.match(description, /\brelevance \(0 to 1\)/, "a result may carry relevance, 0 to 1");
  assert.match(description, /\bsift\b/, "a sift line says how the results were ranked");
  assert.doesNotMatch(description, /Jev|TypeSafe/);
});

// A Jev that refuses the run's key (401) or its account (402) books nothing and is held for the rest of the run: the
// run's later searches and fetches send it nothing, their sift saying it is held. An outage (5xx) is booked at the hold
// and asked again (the failing-Jev test above).
for (const [status, code] of [["401", "auth"], ["402", "payment_required"]]) {
  test(`a Jev that answers ${status} books $0 (${code}) and is held for the rest of the run: a later search or fetch sends it nothing`, async (t) => {
    const calls = jevCalls(t);
    processEnv(t, "AGENTRUN_TEST_FAUX_JEV_STATUS", status);
    const env = claimEnv({ TYPESAFE_API_KEY: JEV_KEY });
    const first = await onLedger(() => webOf(env).search({ objective: "widgets delaware" }, { n: 4 }));
    const asked = calls().length;
    assert.ok(asked >= 1, "Jev was asked, and refused");
    assert.ok(first.got.answer.sift?.startsWith(`not run (${code})`), `the sift names the refusal: ${first.got.answer.sift}`);
    const lines = first.got.receipt.cost.lines.filter((line) => line.by === "jev");
    const charges = first.rows.filter((row) => row.charged_by === "jev" && row.kind === "agentrun.tool_cost");
    assert.equal(lines.length, asked, `a line for each Jev request: ${JSON.stringify(first.got.receipt.cost.lines)}`);
    assert.deepEqual(lines.map(({ usd, basis }) => ({ usd, basis })), lines.map(() => ({ usd: 0, basis: `not billed (${code})` })), "each refused request is $0 on the receipt");
    assert.deepEqual(charges.map((row) => row.usd), lines.map(() => 0), `and $0 on the ledger: ${JSON.stringify(first.rows)}`);

    const second = await onLedger(() => webOf(env).search({ objective: "widgets delaware" }, { n: 4 }));
    assert.equal(calls().length, asked, "the run's next search sends Jev nothing");
    assert.ok(second.got.answer.sift?.startsWith("not run (held)"), `the sift says Jev is held: ${second.got.answer.sift}`);
    assert.deepEqual(second.got.receipt.cost.lines.filter((line) => line.by === "jev"), [], "no Jev line");
    assert.deepEqual(second.rows.filter((row) => row.charged_by === "jev"), [], "nothing held or booked for Jev");
    assert.equal(second.got.receipt.classifier.requests, 0, "the record says no request was sent");

    const read = await onLedger(async () => (await webFetchTool(env).execute({ url: "http://public.example/notes.txt", objective: "where widgets are incorporated" }, {}, {})).details[TOOL_VALUE]);
    assert.equal(calls().length, asked, "nor does its next fetch with an objective");
    assert.ok(read.got.sift?.startsWith("objective not applied (held)"), `the fetch's sift says Jev is held, in a fetch's words: ${read.got.sift}`);
    assert.deepEqual(read.rows.filter((row) => row.charged_by === "jev"), [], "nothing held or booked for Jev");
  });
}

// An agent's own Jev switch: `jev: "off"` on web_search or web_fetch in its definition's tool_settings turns Jev off for
// both of its web tools, as the server's AGENTRUN_WEB_JEV_OFF does for every agent. The run's plane carries it, so its
// Web ranks and picks nothing. The page guard is the server's: while it is on, the key is handed for it.

/** A server holding TypeSafe's key and Parallel's, with no Jev switch of its own. */
const KEYED = { TYPESAFE_API_KEY: JEV_KEY, PARALLEL_API_KEY: PARALLEL_KEY };
/** A pi agent granted both web tools, its own tool settings `overrides`. */
const webAgent = (overrides) => ({ harness: "pi", tools: ["web_search", "web_fetch"], ...(overrides ? { overrides } : {}) });

for (const on of ["web_search", "web_fetch"]) {
  test(`an agent's own jev "off" on ${on} turns ranking and picking off for both web tools: its plane says so and its Web ranks nothing; the key is handed for the page check alone`, async (t) => {
    const calls = jevCalls(t);
    const claim = await nativeClaims(t);
    const tooling = webAgent({ [on]: { jev: "off" } });
    const plane = planeFor(KEYED, tooling, {}, { run: true });
    assert.equal(plane.jev, "off", `the run's plane says Jev is off: ${JSON.stringify(plane)}`);
    assert.equal(handsJevWeb(plane, KEYED, "pi"), true, "the server's page guard is on, so the run is handed the key for it");
    assert.equal(handsJevWeb(plane, { ...KEYED, AGENTRUN_PAGE_GUARD: "off" }, "pi"), false, "with ranking and the guard both off, nothing uses the key");
    assert.equal(await claim("pi", tooling.tools, plane), "the key", "a claim of it is handed TypeSafe's key");
    const toolEnv = claimEnv({ TYPESAFE_API_KEY: JEV_KEY, [TOOL_PLANE_ENV]: JSON.stringify(plane) });
    const found = (await onLedger(() => search(toolEnv))).got;
    assert.equal(found.sift, undefined, "its plane says Jev is off, so nothing is ranked");
    assert.ok(calls().every((call) => call.query === null), "Jev was asked no ranking question");
  });
}

test("an agent's Jev off is kept at every later launch and claim: relaunchPlane (with a plane kept, and for a run kept before planes were) and claimPlane, past a ceiling too", () => {
  const tooling = webAgent({ web_search: { jev: "off" } });
  const kept = planeFor(KEYED, tooling, {}, { run: true });
  assert.equal(kept.jev, "off");
  const runner = { PARALLEL_API_KEY: PARALLEL_KEY };
  assert.equal(relaunchPlane(kept, runner, tooling, {}).jev, "off", "a relaunch keeps it on a runner with no switch");
  assert.equal(relaunchPlane(undefined, KEYED, tooling, {}).jev, "off", "a run kept before its plane was resolves today's, with it");
  assert.equal(relaunchPlane(undefined, KEYED, tooling, {}, { first: true }).jev, "off", "and at its first launch");
  assert.equal(claimPlane(kept, KEYED, tooling, {}).jev, "off", "a claim keeps it");
  const ceiling = { web_search: { provider: "native" } };
  const past = claimPlane(kept, KEYED, tooling, ceiling);
  assert.notEqual(past.web_search, kept.web_search, `the claim resolved web_search again under the ceiling: ${JSON.stringify(past)}`);
  assert.equal(past.jev, "off", "and keeps Jev off");
});

test("an agent with no jev setting is unchanged: Jev on, the key handed, the why the server's", () => {
  for (const overrides of [undefined, { web_search: { provider: "parallel" }, web_fetch: { permission: "allow" } }]) {
    const tooling = webAgent(overrides);
    const plane = planeFor(KEYED, tooling, {}, { run: true });
    assert.equal(Object.hasOwn(plane, "jev"), false, `no jev field: ${JSON.stringify(plane)}`);
    assert.equal(handsJevWeb(plane, KEYED, "pi"), true, "the run is handed TypeSafe's key");
    assert.equal(relaunchPlane(undefined, KEYED, tooling, {}).jev, undefined);
  }
  const view = explainsView({ TYPESAFE_API_KEY: JEV_KEY }, {}, { web_search: { provider: "auto" } });
  for (const why of Object.values(view.web_search.why).filter((one) => one.includes("Jev"))) assert.ok(says(why, ON), why);
  for (const why of Object.values(view.web_fetch.why)) assert.ok(says(why, FETCH_ON), why);
  assert.equal(planeFor(KEYED, { harness: "pi", tools: ["read"], overrides: { web_search: { jev: "off" } } }, {}).jev, undefined, "a plane with no web tool carries no jev, as under the server's switch");
});

test("settings: jev is an agent's own, on web_search or web_fetch, and only \"off\"; the one form keeps it; the server's file drops it", () => {
  const issues = (value, layer) => settingsIssues(value, "tool_settings", layer).map((issue) => [issue.field, issue.reason]);
  assert.deepEqual(settingsIssues({ web_search: { jev: "off" } }, "tool_settings", "agent"), [], "off on web_search");
  assert.deepEqual(settingsIssues({ web_fetch: { jev: "off", provider: "auto", permission: "allow" } }, "tool_settings", "agent"), [], "off on web_fetch, beside its provider and permission");
  assert.deepEqual(issues({ web_search: { jev: "on" } }, "agent"), [["tool_settings.web_search.jev", "not_an_option"]], "on is not an option: leaving it out is on");
  assert.deepEqual(issues({ web_search: { jev: true } }, "agent"), [["tool_settings.web_search.jev", "not_an_option"]]);
  const bash = settingsIssues({ bash: { jev: "off" } }, "tool_settings", "agent");
  assert.deepEqual(bash.map((issue) => [issue.field, issue.reason]), [["tool_settings.bash.jev", "not_allowed"]], "never on another tool");
  assert.match(bash[0].message, /definition\.tool_settings\.web_search\.jev/, bash[0].message);
  const server = settingsIssues({ web_search: { jev: "off" } });
  assert.deepEqual(server.map((issue) => [issue.field, issue.reason]), [["web_search.jev", "not_allowed"]], "never the server's");
  assert.match(server[0].message, /definition\.tool_settings\.web_search\.jev/, server[0].message);
  assert.match(settingsIssues({ web_fetch: "off" }, "tool_settings", "agent")[0].message, /\bjev\b/, "an agent's web tool's setting lists jev among its fields");
  assert.equal(JSON.stringify(canonicalToolSettings({ web_search: { provider: "auto", jev: "off" }, web_fetch: { jev: "off" } })), JSON.stringify({ web_fetch: { jev: "off" }, web_search: { jev: "off", provider: "auto" } }), "a revision body keeps jev");
  const read = checkToolSettings({ web_search: { provider: "parallel", jev: "off" } }, "tools.json");
  assert.deepEqual(read.settings, { web_search: { provider: "parallel" } }, "the server's file keeps what reads and drops jev");
  assert.deepEqual(read.problems, ["tools.json: web_search.jev not_allowed"]);
});

test("the API: POST /v2/agents keeps an agent's jev off and GET answers it; jev on, on another tool or in the server's settings is refused", async (t) => {
  const { api } = await serve(t, {});
  const made = await api("POST", "/agents", agent("unranked", { tools: ["web_search", "web_fetch"], tool_settings: { web_search: { jev: "off" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual((await api("GET", "/agents/unranked")).body.definition.tool_settings, { web_search: { jev: "off" } });
  const on = await api("POST", "/agents", agent("ranked", { tools: ["web_search"], tool_settings: { web_search: { jev: "on" } } }));
  assert.equal(on.status, 422);
  assert.ok(JSON.stringify(on.body).includes("tool_settings.web_search.jev"), JSON.stringify(on.body));
  assert.equal((await api("POST", "/agents", agent("bash-jev", { tool_settings: { bash: { jev: "off" } } }))).status, 422);
  assert.equal((await api("PUT", "/settings/tools", { web_search: { jev: "off" } })).status, 422);
});
