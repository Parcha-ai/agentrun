// The agent's browser hand-over on an API-only server (browser-no-person.ts). Such a server serves neither the run's live
// view nor its hand-back, so no one can answer an ask there: the ask is refused at once, the agent is told to go on without
// a person, and the run never waits on it (a run parked on it would wait for an answer that cannot come, and its backend
// may end it). The server holds the fact in its store at its start, and the run's browser on the runner reads it there.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { follow, scratch, serve, withEnv } from "./support.mjs";

const { BROWSER_NO_PERSON_KEY, NO_PERSON_WORDS, browserNoPerson, holdBrowserNoPerson } = await import("../dist/browser-no-person.js");

const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
// A snapshot, then browser_request_handoff, then ask_person naming the hand-off's result (so the run waits on a question
// whose words say what the agent was told).
const BROWSE_HANDOFF = new URL("./fixtures/faux-browse-handoff.mjs", import.meta.url).pathname;
const KEYS = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "FAUX_BROWSER_LOG", "AGENTRUN_SEAL_KEY"];

async function browsing(t, options) {
  withEnv(t, { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project", FAUX_BROWSER_LOG: join(await scratch(t), "browser.jsonl"), AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, KEYS);
  return serve(t, { fauxBrowser: FAUX_BROWSER, faux: BROWSE_HANDOFF, ...options });
}

test("API-only: the agent's ask for a person is refused at once, told to go on without one, and the run never waits on the browser", { timeout: 180_000 }, async (t) => {
  const server = await browsing(t, { apiOnly: true });
  const started = await server.api("POST", "/runs", { external: { source: "backend", kind: "expert", id: "sign-in", version: 1 }, definition: { name: "Sign in", instructions: "Browse.", skills: [], tools: ["browser", "ask_person"], harness: "pi" }, input: { content: "Browse the example page." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  // The run's first wait is the agent's own question, which names what the hand-off answered: never the browser's.
  await follow(server.api, runId, ["input_required"]);
  const view = (await server.api("GET", `/runs/${runId}`)).body;
  const rows = (await server.api("GET", `/runs/${runId}/timeline`)).body.rows;
  const seen = JSON.stringify({ pending: view.pending, rows: rows.map((row) => row.summary) });
  assert.equal(view.pending?.kind, "question", `the run waits on no browser ask: ${seen}`);
  assert.match(view.pending.question, /Hand-off: .*No person could take the browser: this server serves the run API alone/, seen);
  assert.ok(view.pending.question.includes("go on without the handoff"), seen);
  assert.ok(!rows.some((row) => row.kind === "waiting" && /^Waiting for you: Sign in/.test(row.summary ?? "")), `no waiting row for an ask: ${seen}`);
  const result = rows.findLast((row) => row.kind === "tool_result" && row.tool_name === "browser_request_handoff");
  assert.ok(result, `the ask has its result: ${seen}`);
  // The run goes on: the person's answer to its question ends it.
  assert.equal((await server.api("POST", `/runs/${runId}/messages`, { content: "ok" })).status < 300, true);
  await follow(server.api, runId, ["completed"]);
});

test("capabilities: an API-only server offers neither the take-over nor the ask; a full server offers both", async (t) => {
  const apiOnly = await serve(t, { apiOnly: true, runner: false });
  assert.deepEqual((await apiOnly.api("GET", "/capabilities")).body.features.browser_live, { read_only: false, take_over: false, ask: false });
  const full = await serve(t, { runner: false });
  assert.deepEqual((await full.api("GET", "/capabilities")).body.features.browser_live, { read_only: false, take_over: true, ask: true });
});

test("the store holds the fact while the server is API-only, and a server that leaves the profile removes it", async (t) => {
  const apiOnly = await serve(t, { apiOnly: true, runner: false });
  assert.deepEqual(await apiOnly.store.settings.get(BROWSER_NO_PERSON_KEY), { api_only: true });
  assert.equal(await browserNoPerson(apiOnly.store), true);
  const full = await serve(t, { runner: false });
  assert.equal(await full.store.settings.get(BROWSER_NO_PERSON_KEY), undefined);
  assert.equal(await browserNoPerson(full.store), false);
});

test("the fact's reader: no store, a store that cannot be read, or another value says nothing; a write then a removal", async () => {
  const held = new Map();
  const store = { settings: { get: async (key) => held.get(key), put: async (key, value) => void held.set(key, value), remove: async (key) => void held.delete(key) } };
  assert.equal(await browserNoPerson(undefined), false);
  assert.equal(await browserNoPerson({ settings: { get: async () => { throw new Error("down"); } } }), false);
  held.set(BROWSER_NO_PERSON_KEY, { api_only: "yes" });
  assert.equal(await browserNoPerson(store), false);
  await holdBrowserNoPerson(store, true);
  assert.equal(await browserNoPerson(store), true);
  await holdBrowserNoPerson(store, false);
  assert.equal(held.has(BROWSER_NO_PERSON_KEY), false);
  assert.match(NO_PERSON_WORDS, /no person can answer a hand-over here/);
});
