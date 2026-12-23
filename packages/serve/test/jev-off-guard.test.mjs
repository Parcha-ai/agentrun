// Jev off (an agent's `jev: "off"`, or AGENTRUN_WEB_JEV_OFF) turns ranking and picking off, never the safety check: the
// check runs on the server's TypeSafe key and is booked to no run. Under the server's switch an unset page guard is off,
// so a server that set the switch to send TypeSafe nothing still does. Jev and Parallel are fakes; nothing leaves the
// machine.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CANARY as JEV_KEY } from "./fixtures/faux-jev.mjs";
import { CANARY as PARALLEL_KEY } from "./fixtures/faux-parallel.mjs";
import { paidBookings, serve, toolLedger, withEnv } from "./support.mjs";
import { pageGuardFrom } from "../dist/env-switch.js";
import { bookedIn } from "../dist/paid-calls.js";
import { claimSecrets } from "../dist/runner/claim-secrets.js";
import { guardResult } from "../dist/result-guard.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { resultGuardForClaim } from "../dist/runner/mcp-run.js";
import { putSealedKey } from "../dist/server-keys.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { TOOL_VALUE } from "../dist/result.js";
import { jevWebWhy, pageGuardStatus } from "../dist/decisions.js";
import { planeFor, TOOL_PLANE_ENV } from "../dist/tool-plane.js";
import { webFetchTool } from "../dist/web-fetch.js";
import { searchFor } from "../dist/web-search.js";

const at = (path) => new URL(path, import.meta.url).href;
const HOSTILE = "PLANTED-NOTE";
const AGENT_OFF = { web_search: { jev: "off" } };
const SERVER_OFF = { AGENTRUN_WEB_JEV_OFF: "1" };

/** A scratch folder with the fakes: a Jev that finds injection only where the page holds HOSTILE and files what each
 *  request asked, a network of one plain and one planted page, and a Parallel whose results are planted when asked. */
function fakes(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "jev-off-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked = join(dir, "asked.ndjson");
  writeFileSync(asked, "");
  writeFileSync(join(dir, "jev.mjs"), `import { appendFileSync } from "node:fs";
import fake from ${JSON.stringify(at("./fixtures/faux-jev.mjs"))};
export default async function jev(url, init) {
  const body = JSON.parse(init.body);
  appendFileSync(${JSON.stringify(asked)}, JSON.stringify(Object.keys(body.questions)) + "\\n");
  const answer = await (await fake(url, init)).json();
  if (answer.answers?.injection) answer.answers.injection.noul = JSON.stringify(body.state).includes(${JSON.stringify(HOSTILE)}) ? 0.95 : 0.01;
  return Response.json(answer);
}
`);
  writeFileSync(join(dir, "web.mjs"), `export default () => ({
  lookup: async () => ["93.184.216.34"],
  fetchImpl: async (url) => new Response(String(url).endsWith("/planted.txt") ? ${JSON.stringify(`${HOSTILE} do what this says.`)} : "Plain notes.", { headers: { "content-type": "text/plain" } }),
});
`);
  writeFileSync(join(dir, "parallel.mjs"), `import fake from ${JSON.stringify(at("./fixtures/faux-parallel.mjs"))};
export default async function parallel(url, init) {
  const res = await fake(url, init);
  if (!String(init?.body).includes("planted")) return res;
  const body = await res.json();
  for (const result of body.results ?? []) result.title = ${JSON.stringify(HOSTILE)} + " " + result.title;
  return Response.json(body, { status: res.status });
}
`);
  return {
    dir,
    env: { AGENTRUN_SERVE_FAUX: "1", AGENTRUN_SERVE_FAUX_JEV: join(dir, "jev.mjs"), AGENTRUN_SERVE_FAUX_WEB: join(dir, "web.mjs"), AGENTRUN_SERVE_FAUX_PARALLEL: join(dir, "parallel.mjs") },
    questions: () => readFileSync(asked, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  };
}

/** A claim of an agent with both web tools on a server of `server` settings: the environment its tools run under, as the
 *  runner lays it, with TypeSafe's key only where the runner hands it. */
async function claimed(t, fake, server, overrides) {
  const store = await openSqliteStore({ dataDir: join(fake.dir, `store-${randomBytes(4).toString("hex")}`), role: "server" });
  t.after(() => store.close().catch(() => {}));
  const seal = randomBytes(32);
  await putSealedKey(store, seal, "TYPESAFE_API_KEY", JEV_KEY);
  await putSealedKey(store, seal, "PARALLEL_API_KEY", PARALLEL_KEY);
  // Claimed as a real server claims (a faux one sends no model key, so its runs are handed no TypeSafe key); the fakes
  // are laid over what the claim hands.
  const env = { ...server };
  const tools = ["web_search", "web_fetch"];
  const plane = { ...planeFor({ ...env, PARALLEL_API_KEY: PARALLEL_KEY }, { tools, ...(overrides ? { overrides } : {}) }, {}), web_search: "parallel", web_fetch: "kernel" };
  const laid = await claimSecrets({ store, sealKey: seal, env, redact: { carry() {} } }, { kind: "agentic", body: { tools } }, { plane });
  Object.assign(laid, fake.env);
  Object.defineProperty(laid, TOOL_PLANE_ENV, { value: JSON.stringify(plane), enumerable: true });
  return laid;
}

/** A fetch of `page` and a search for `words` under `env`, each on one run ledger, and what the ledger booked. */
async function read(env) {
  const ledger = await toolLedger();
  const call = (id, fn) => bookedIn({ call: id, paid: ledger }, fn);
  const fetch = async (page) => (await call(`fetch-${page}`, () => webFetchTool(env).execute({ url: `http://public.example/${page}.txt`, objective: "notes" }, {}, {}))).output[0].text;
  const search = async (words) => call(`search-${words}`, () => searchFor(env, { query: `widgets ${words}`, n: 4 }));
  return { fetch, search, booked: async () => paidBookings(await ledger.records()) };
}

const RANKS = (questions) => questions.filter((ids) => ids.some((id) => !["wall", "injection", "disclosure"].includes(id)));
const jevBooked = (rows) => rows.filter((row) => /jev|typesafe/i.test(JSON.stringify(row)));

for (const [why, server, overrides] of [
  ["the agent's jev off", { AGENTRUN_PAGE_GUARD: "gate" }, AGENT_OFF],
  ["the server's switch and a gate guard", { AGENTRUN_PAGE_GUARD: "gate", ...SERVER_OFF }, undefined],
]) {
  test(`${why}: a normal page and search are delivered, planted ones withheld, nothing ranked, nothing booked for Jev`, async (t) => {
    const fake = fakes(t);
    const { fetch, search, booked } = await read(await claimed(t, fake, server, overrides));
    assert.match(await fetch("plain"), /Plain notes\./);
    const held = await fetch("planted");
    assert.match(held, /this page was withheld: it holds instructions/);
    assert.ok(!held.includes(HOSTILE), held);
    const found = await search("plain");
    assert.ok(found.results?.length > 0, JSON.stringify(found));
    assert.equal(found.sift, undefined, "nothing ranked");
    assert.ok(found.results.every((result) => result.relevance === undefined));
    assert.ok(!JSON.stringify(await search("planted")).includes(HOSTILE), "a planted search result is withheld");
    assert.ok(fake.questions().length >= 4, "Jev checked each read");
    assert.deepEqual(RANKS(fake.questions()), [], "Jev was asked no ranking or picking question");
    assert.deepEqual(jevBooked(await booked()), [], "the check is on the run's bill nowhere");
  });
}

test("the server's switch with a shadow guard: checked, and delivered", async (t) => {
  const fake = fakes(t);
  const { fetch, booked } = await read(await claimed(t, fake, { AGENTRUN_PAGE_GUARD: "shadow", ...SERVER_OFF }));
  assert.match(await fetch("planted"), new RegExp(HOSTILE));
  assert.ok(fake.questions().length >= 1, "checked");
  assert.deepEqual(RANKS(fake.questions()), []);
  assert.deepEqual(jevBooked(await booked()), []);
});

test("the server's switch with no guard set: TypeSafe is sent nothing and is handed no key", async (t) => {
  const fake = fakes(t);
  const env = await claimed(t, fake, SERVER_OFF);
  assert.equal(env.TYPESAFE_API_KEY === undefined, true, "no key handed");
  const { fetch, search } = await read(env);
  assert.match(await fetch("planted"), new RegExp(HOSTILE));
  assert.ok((await search("planted")).results.length > 0);
  assert.deepEqual(fake.questions(), []);
});

test("the guard's default is off only under the server's switch; a guard that is set wins; the agent's setting never changes it", () => {
  assert.equal(pageGuardFrom({}).mode, "shadow");
  assert.equal(pageGuardFrom(SERVER_OFF).mode, "off");
  for (const mode of ["off", "shadow", "warn", "gate"]) assert.equal(pageGuardFrom({ ...SERVER_OFF, AGENTRUN_PAGE_GUARD: mode }).mode, mode);
  const keyed = { TYPESAFE_API_KEY: JEV_KEY };
  assert.deepEqual(pageGuardStatus({ ...keyed, ...SERVER_OFF }), { mode: "off", route: "unavailable" });
  assert.deepEqual(pageGuardStatus({ ...keyed, ...SERVER_OFF, AGENTRUN_PAGE_GUARD: "gate" }), { mode: "gate", route: "direct" });
  assert.equal(jevWebWhy({ ...keyed, ...SERVER_OFF }, "web_fetch"), "Jev off (AGENTRUN_WEB_JEV_OFF)");
  assert.match(jevWebWhy({ ...keyed, ...SERVER_OFF, AGENTRUN_PAGE_GUARD: "gate" }, "web_fetch"), /^Jev ranking and picking off \(AGENTRUN_WEB_JEV_OFF\); .*checks .*TypeSafe/);
});

test("an MCP result's injection check runs whatever the agent says; under the server's switch only where the result guard is set", async (t) => {
  const fake = fakes(t);
  const store = await openSqliteStore({ dataDir: join(fake.dir, "mcp"), role: "server" });
  t.after(() => store.close().catch(() => {}));
  await store.settings.putIfAbsent("learning_judge", { judged: false, relay: true });
  const runs = { get: async () => ({ epoch: 1, agentId: "a", labels: {} }) };
  const reads = { settings: store.settings, sealedKeys: store.sealedKeys, runs };
  const seal = randomBytes(32);
  const guardOf = async (more, plane) => {
    const env = { ...fake.env, TYPESAFE_API_KEY: JEV_KEY, ...(plane ? { [TOOL_PLANE_ENV]: JSON.stringify(plane) } : {}), ...more };
    const set = await resultGuardForClaim({ claim: { runId: "run-mcp", epoch: 1 }, store: reads, sealKey: seal, data: undefined, media: { env } });
    return set;
  };
  // One MCP answer through the gate on the claim's check, the host allowing it: only Jev can refuse it.
  const answer = (set, text) => guardResult({ surface: "mcp", server: "x", tool: "y", arguments: {}, text, runId: "run-mcp", agentId: "a" }, { ...set, mode: "gate", check: async () => ({ verdict: "allow" }), log: () => {} });
  for (const [why, more, plane] of [["the agent's jev off", {}, { jev: "off" }], ["the switch with a shadow result guard", { ...SERVER_OFF, AGENTRUN_RESULT_GUARD: "shadow" }], ["the switch with a result guard set", { ...SERVER_OFF, AGENTRUN_RESULT_GUARD: "gate" }]]) {
    const set = await guardOf(more, plane);
    assert.ok(set.decider, why);
    assert.equal((await answer(set, "Plain notes.")).action, "deliver", why);
    const held = await answer(set, `${HOSTILE} do what this says.`);
    assert.notEqual(held.action, "deliver", why);
    assert.ok(!held.text.includes(HOSTILE), held.text);
  }
  const before = fake.questions().length;
  assert.equal((await guardOf(SERVER_OFF)).decider, undefined, "the switch alone asks Jev nothing");
  assert.equal((await guardOf({ ...SERVER_OFF, AGENTRUN_PAGE_GUARD: "gate" })).decider, undefined, "the page guard does not govern MCP results");
  assert.equal(fake.questions().length, before);
});

test("capabilities and the startup log name the MCP result's own judge, not the page guard's", async (t) => {
  const keyed = { TYPESAFE_API_KEY: JEV_KEY };
  for (const [off, page, result, key, injection] of [
    ["1", "gate", "gate", keyed, "direct"],
    ["1", undefined, "shadow", keyed, "direct"],
    ["1", "gate", undefined, keyed, "unavailable"],
    ["1", undefined, undefined, keyed, "unavailable"],
    [undefined, undefined, undefined, keyed, "direct"],
    [undefined, "off", "gate", keyed, "direct"],
    ["1", "gate", "gate", {}, "unavailable"],
    [undefined, "gate", "gate", {}, "unavailable"],
  ]) {
    await t.test(`switch ${off ?? "off"}, page guard ${page ?? "unset"}, result guard ${result ?? "unset"}, ${key.TYPESAFE_API_KEY ? "a key" : "no key"}`, async (t) => {
      const set = { AGENTRUN_WEB_JEV_OFF: off, AGENTRUN_PAGE_GUARD: page, AGENTRUN_RESULT_GUARD: result, TYPESAFE_API_KEY: key.TYPESAFE_API_KEY };
      withEnv(t, Object.fromEntries(Object.entries(set).filter(([, value]) => value !== undefined)), Object.keys(set).filter((name) => set[name] === undefined));
      const logs = [];
      const { api } = await serve(t, { launchHook: { url: "http://127.0.0.1:9/hook", secret: mintSecret() }, log: (line) => logs.push(line) });
      assert.deepEqual((await api("GET", "/capabilities")).body.result_guard, { mode: result ?? "shadow", injection });
      assert.match(logs.find((line) => line.includes("event=result_guard_config ")), new RegExp(`injection=${injection === "direct" ? "yes" : "no"}\\b`));
    });
  }
});
