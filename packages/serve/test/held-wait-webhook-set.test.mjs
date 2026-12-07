// A run held in its claim on its question (ask_person with its browser open) while no webhook is set: the server's
// follower reads none of it. A webhook set then, while the server runs, hears the wait without a restart: one
// run.needs_input for the ask, and its run.ended once the answer ends the run. AGENTRUN_HELD_WAIT_REREAD_MS is read at
// the server's start. Through the server and its in-process runner, on the faux model and the faux browser: no network,
// no key. held-waits.test.mjs counts the follower's renders on a fake clock.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { builtConsole, call, cookieOf, follow, scratch, serve, withEnv } from "./support.mjs";

const { journalRecords } = await import("../dist/runner/journal-reader.js");

const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
const BROWSE_ASK_BROWSE = new URL("./fixtures/faux-browse-ask-browse.mjs", import.meta.url).pathname;
const KEYS = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "KERNEL_API_KEY", "FAUX_BROWSER_LOG", "FAUX_BROWSER_PERSON_MS", "AGENTRUN_SEAL_KEY", "AGENTRUN_HELD_WAIT_REREAD_MS"];
const json = { "content-type": "application/json" };
/** A test password, no real one. */
const PASSWORD = ["not-a-secret", "owner"].join("-");
/** The run's ledger hold for the person's time while it waits with its browser open (browser-person.ts WAIT_WHAT). */
const WAIT_HOLD = "paid:keeping the browser open while you answer";

/** `done()`'s value once truthy, read every 25 ms: a fence of `ms` against an event that never comes, never a timing. */
const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

test("a webhook set while a run waits in its claim hears that wait with no restart: run.needs_input once for the ask, then run.ended", { timeout: 180_000 }, async (t) => {
  const got = [];
  const receiver = createServer((req, res) => { const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => { try { got.push(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { /* not a message */ } res.writeHead(200).end(); }); });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (receiver.close(resolve), receiver.closeAllConnections())));
  const log = join(await scratch(t), "browser.jsonl");
  // The held wait read again every 250 ms (the least the variable sets): read at the server's start.
  withEnv(t, { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project", FAUX_BROWSER_LOG: log, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_HELD_WAIT_REREAD_MS: "250" }, KEYS);
  const server = await serve(t, { accounts: true, openSetup: true, console: await builtConsole(t), fauxBrowser: FAUX_BROWSER, faux: BROWSE_ASK_BROWSE, webhookPrivateTargets: true });
  const origin = `http://127.0.0.1:${server.port}`;
  const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: { ...json, origin }, body: { password: PASSWORD } });
  assert.equal(made.status, 201, made.text);
  const cookie = cookieOf(made);
  assert.equal((await server.api("POST", "/agents", { definition: { id: "watch", name: "watch", instructions: "Browse, then ask.", tools: ["browser", "ask_person"] } })).status, 201);
  const started = await server.api("POST", "/agents/watch/runs", { input: { content: "Browse the example page." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;

  // The run waits in its claim on its question, the person's time held, and no webhook is set.
  await follow(server.api, runId, ["input_required"]);
  await until(async () => {
    const row = await server.store.runs.get(runId);
    const held = (await journalRecords(server.store.readJournal(runId), ctx)).entries.some((entry) => entry.kind === "runner.request" && entry.data?.model === WAIT_HOLD);
    return row.state === "running" && row.runner !== null && held;
  }, "the run's wait in its claim with the person's time held");
  assert.equal((await server.api("GET", "/settings/webhook")).body.configured, false, "no webhook yet");

  // The webhook is set now (a secret write: the owner's own session sets it).
  const set = await call(server.port, { method: "PUT", path: "/v2/settings/webhook", headers: { ...json, origin, cookie }, body: { url: `http://127.0.0.1:${receiver.address().port}/hook` } });
  assert.equal(set.status, 201, set.text);
  const needs = () => got.filter((m) => m.type === "run.needs_input" && m.data.run_id === runId);
  const first = await until(() => needs()[0], "run.needs_input for the wait that stood when the webhook was set");
  assert.deepEqual(first.data.pending, { kind: "question" }, "it says the run waits on its question");
  const row = await server.store.runs.get(runId);
  assert.equal(row.state, "running", "told while the claim is held");
  assert.notEqual(row.runner, null);

  // The answer ends the run: its end is told, and the ask was told once across every read of it.
  assert.equal((await server.api("POST", `/runs/${runId}/messages`, { content: "Yes, go on." })).status, 202);
  await follow(server.api, runId, ["completed"]);
  await until(() => got.some((m) => m.type === "run.ended" && m.data.run_id === runId), "run.ended");
  assert.equal(needs().length, 1, "told once for the ask");
});
