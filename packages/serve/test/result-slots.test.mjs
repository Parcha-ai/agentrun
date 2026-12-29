// Result checks of a runner apart share one pool of RESULT_SLOTS rows in the store. A check that finds it full waits
// for a slot inside its own bound. Everything here goes through the real store, relay and a hook on 127.0.0.1.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { queryObjects } from "node:v8";
import { openSqliteStore } from "../dist/store/index.js";
import { hookServer, until } from "./trigger-support.mjs";

const { mintSecret } = await import("../dist/standard-webhooks.js");
const { askThroughStore, connectorResultCheckOf, RESULT_SLOTS, startLearningRelay, writeLearningJudge } = await import("../dist/learning-judge.js");
const { guardResult } = await import("../dist/result-guard.js");
const { logRecordOf } = await import("../dist/otel/logs.js");

const answer = (res, body = { verdict: "allow" }) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const question = (tool, text = "RESULT-A") => ({ kind: "connector_result", agent_id: "agent-1", run_id: "run-1", labels: {}, tool, arguments: {}, result_text: text, result_chars: text.length });
const page = (windows, text) => ({ surface: "web", tool: "web_fetch", agentId: "agent-1", runId: "run-1", text: text ?? "a".repeat(16_000 * windows - 100) });

/** A server with its relay and a runner apart's check. `respond` answers each question the host got. */
async function pool(t, respond) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-result-slots-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const runner = await openSqliteStore({ dataDir: dir, role: "runner" });
  const asked = [];
  const hook = await hookServer(t, (res, sent) => { asked.push({ res, sent }); respond?.(res, sent); });
  await writeLearningJudge(server.settings, { judged: false, relay: true });
  const relay = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret: mintSecret() }, pollMs: 10 });
  const check = await connectorResultCheckOf(runner.settings, undefined, { pollMs: 10 });
  t.after(async () => {
    for (const { res } of asked) if (!res.writableEnded && !res.destroyed) answer(res);
    await relay.close();
    await runner.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const rows = () => server.settings.all({ prefix: "result_ask:" });
  /** Every slot taken by a check the host holds. */
  const fill = async () => {
    const jobs = Array.from({ length: RESULT_SLOTS }, () => check(question("web_fetch", "HELD")));
    await until(() => asked.filter(one => one.sent.result_text === "HELD").length === RESULT_SLOTS, 5000, "the pool is full");
    return jobs;
  };
  const release = () => { for (const { res, sent } of asked) if (sent.result_text === "HELD" && !res.writableEnded) answer(res); };
  return { check, asked, rows, fill, release };
}
const slowly = ms => res => { setTimeout(() => answer(res), ms); };

test("a page with more windows than the pool has slots gets a full verdict", { timeout: 20_000 }, async t => {
  const { check, asked } = await pool(t, slowly(100));
  const result = await guardResult(page(RESULT_SLOTS + 2), { mode: "gate", check });
  assert.equal(result.action, "deliver");
  assert.equal(asked.length, RESULT_SLOTS + 2);
});

test("pages fetched at once and an MCP check all get verdicts", { timeout: 20_000 }, async t => {
  const { check, asked } = await pool(t, slowly(100));
  const lines = [];
  const deps = { mode: "gate", check, log: line => lines.push(line) };
  const results = await Promise.all([...[4, 4, 4, 1].map(n => guardResult(page(n), deps)),
    guardResult({ ...page(1), surface: "mcp", tool: "mcp:example/list" }, deps)]);
  assert.deepEqual(results.map(r => r.action), Array(5).fill("deliver"));
  assert.equal(asked.length, 14);
  assert.ok(lines.every(line => logRecordOf(line, "info").attributes["agentrun.skipped"] === undefined));
});

test("shadow checks past the slot count wait and are judged, with delivery never held", { timeout: 20_000 }, async t => {
  const { check, asked } = await pool(t, slowly(100));
  const lines = [];
  const started = Date.now();
  for (let i = 0; i < 20; i++) assert.equal((await guardResult(page(1, "p".repeat(3_700)), { mode: "shadow", check, log: line => lines.push(line) })).action, "deliver");
  assert.ok(Date.now() - started < 1000, "delivery did not wait for the checks");
  await until(() => lines.length === 20, 10_000, "every shadow check ended");
  assert.equal(asked.length, 20);
  assert.ok(lines.every(line => logRecordOf(line, "info").attributes["agentrun.reason_class"] === "allow"));
});

test("an abort ends a wait for a slot and leaves no row", { timeout: 20_000 }, async t => {
  const { check, asked, rows, fill, release } = await pool(t);
  const jobs = await fill();
  const stop = new AbortController();
  let ended;
  const waiting = check(question("web_fetch", "WAITING"), stop.signal).then(value => { ended = value; });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(ended, undefined, "a full pool is waited for");
  stop.abort();
  await waiting;
  assert.deepEqual(ended, { verdict: "unjudged" });
  assert.equal((await rows()).length, RESULT_SLOTS);
  release();
  await Promise.all(jobs);
  assert.equal(asked.length, RESULT_SLOTS, "the stopped check never reached the host");
  assert.equal((await rows()).length, 0);
});

test("a check with no slot before its deadline is busy, while there is still time to say so", { timeout: 20_000 }, async t => {
  const { check, rows, fill, release } = await pool(t);
  const jobs = await fill();
  const started = Date.now();
  assert.deepEqual(await check(question("web_fetch"), undefined, started + 1500), { verdict: "unjudged", skipped: "busy" });
  const waited = Date.now() - started;
  assert.ok(waited >= 400 && waited < 1500, `waited ${waited} ms`);
  assert.equal((await rows()).length, RESULT_SLOTS);
  release();
  await Promise.all(jobs);
});

test("an MCP check does not wait behind a backlog of web windows", { timeout: 20_000 }, async t => {
  const { check, asked, fill, release } = await pool(t);
  const held = await fill();
  const web = Array.from({ length: 20 }, () => check(question("web_fetch")));
  const mcp = check(question("mcp:example/list", "MCP"));
  const hostGot = () => asked.findIndex(one => one.sent.result_text === "MCP");
  await new Promise(resolve => setTimeout(resolve, 100));
  // One slot at a time is freed, and each web check that takes one keeps it. The web line and the MCP line race for it,
  // so MCP may lose several in a row; in one shared line it would get none until every web check had one.
  for (let i = 0; i < web.length && hostGot() < 0; i++) {
    answer(asked[i].res);
    const seen = i + RESULT_SLOTS + 1;
    await until(() => asked.length >= seen, 5000, "the freed slot was taken");
  }
  assert.ok(hostGot() >= 0, "the MCP check got a slot before the web backlog was through");
  release();
  const drain = setInterval(() => { for (const { res } of asked) if (!res.writableEnded) answer(res); }, 20);
  t.after(() => clearInterval(drain));
  await Promise.all([...held, ...web, mcp]);
});

for (const surface of ["web", "mcp"]) test(`a ${surface} check the host could not make is asked once more`, async () => {
  const unavailable = { verdict: "refuse", retryable: true, reason_class: "check_unavailable", text: "LINE-A" };
  const ask = { ...page(1, "PAGE-A"), surface, tool: surface === "web" ? "web_fetch" : "mcp:example/list" };
  for (const [answers, action, calls] of [
    [[unavailable, { verdict: "allow" }], "deliver", 2],
    [[unavailable, unavailable, { verdict: "allow" }], "withhold", 2],
    // A second ask that gets no verdict keeps the first answer and its words.
    [[unavailable, { verdict: "unjudged", skipped: "busy" }], "withhold", 2],
    [[unavailable, { verdict: "refuse", text: "LINE-B", reason_class: "violence" }], "withhold", 2],
    [[{ verdict: "refuse", text: "LINE-A", reason_class: "violence" }, { verdict: "allow" }], "withhold", 1],
  ]) {
    let asked = 0;
    const result = await guardResult(ask, { mode: "gate", check: async () => answers[asked++] });
    assert.equal(result.action, action);
    assert.equal(asked, calls);
    if (action === "withhold") assert.equal(result.text, answers[1]?.reason_class === "violence" && calls === 2 ? "LINE-B" : "LINE-A");
  }
});

/** A store with `free` result slots whose every reserved ask is answered at once. `taken` names them as they reserve. */
function slots(free) {
  const rows = new Map(), taken = [];
  const settings = {
    async putIfAbsent(key, value) {
      if (rows.size >= pool.free) return undefined;
      rows.set(key, value);
      taken.push(value.ask.result_text);
      return value;
    },
    async get(key) { const row = rows.get(key); return row && { ...row, state: "answered", verdict: { keep: true }, answeredAt: Date.now() }; },
    async removeIf(key) { return rows.delete(key); },
    async replaceIf() { return false; },
  };
  const pool = { free, taken };
  let n = 0;
  pool.ask = (name, signal) => askThroughStore(settings, { ...question("web_fetch", name), event_id: `res_${name}_${n++}` }, Date.now() + 30_000, { pollMs: 1 }, signal);
  return pool;
}

test("waiters take slots in the order they asked, past one that stops waiting", { timeout: 20_000 }, async () => {
  const pool = slots(0);
  const stop = new AbortController();
  const asks = ["a", "b", "c", "d", "e"].map(name => pool.ask(name, name === "c" ? stop.signal : undefined));
  await new Promise(resolve => setTimeout(resolve, 20));
  stop.abort();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(pool.taken, []);
  pool.free = 1;
  await Promise.all(asks);
  assert.deepEqual(pool.taken, ["a", "b", "d", "e"]);
});

test("a finished check leaves nothing behind in its line", { timeout: 30_000 }, async () => {
  const pool = slots(RESULT_SLOTS);
  const run = async count => { for (let i = 0; i < count; i++) assert.deepEqual(await pool.ask("x"), { keep: true }); pool.taken.length = 0; };
  await run(10);
  const before = queryObjects(Array, { format: "count" });
  await run(1000);
  const kept = queryObjects(Array, { format: "count" }) - before;
  assert.ok(kept < 500, `${kept} arrays kept after 1000 checks`);
});
