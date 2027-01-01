// DELETE /v2/runs/{run_id} (agent-delete.ts purgeRun): an owner must be able to delete what a run read, and what it cost
// stays in every total. A run that is not live is purged: its row stays as its tombstone (its id, agent, state, times
// and cost) and everything else of it goes (its launch, journal and timeline, messages and commands, outputs and files,
// kept answers, folders and settings, its kept learning's content, and its agent's learning rows of it: the item versions
// it wrote, its grades, the promotions of its workflows; its merges stay as saves with no text, which no history read
// serves), with the runs
// made from it (its audit's shadow run, a learning run that grades it, the replays of its input), each a tombstone too.
//   - Money: /usage by every group it takes (none is a label), /stats, and a run's spend as the cap reads it are
//     deep-equal before and after. Its metrics keep figures and names alone; its kept learning row is a link alone.
//   - A message or a grade sent while its DELETE runs waits for it and is 410 purged.
//   - Reads: every route of it 410 purged, with its tombstone, but its usage (run-purge-usage.test.mjs); its DELETE 204
//     again; an unknown run 404.
//   - Live (queued, running, waiting on a person, or held by a runner): 409 run_not_final, nothing purged. A run that
//     ended and takes a follow-up (it reads idle), or that a person stopped, is not live.
//   - Who: the owner's session or the API token; no credential 401; a console session that is no owner's 403.
//   - A DELETE stopped part way is finished by the next one.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { purgeRun } from "../dist/agent-delete.js";
import { agentsOnDisk, keepRunDisk, runDiskKey, saveArchilSettings, storeAgentDisk } from "../dist/archil-settings.js";
import { shadowRunId } from "../dist/learn/audit.js";
import { appendCorrection, learningCommit } from "../dist/learn/commit.js";
import { learningOf, runMergeOf } from "../dist/learn/rows.js";
import { StoreConstraint, Unanswered } from "../dist/store/index.js";
import { gradesOf, putGrade } from "../dist/learn/promote.js";
import { metersOverStore, spendOverStore, spentOverStore } from "../dist/store-reads/cap.js";
import { forgetServed, viewOverStore } from "../dist/store-view.js";
import { IDEMPOTENCY_TTL_S } from "../dist/validate.js";
import { runFolder, scratchFolder, scratchLeftFolder } from "../dist/workspace/paths.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { ended, learningAt, learningText, started } from "./learn-support.mjs";
import { putPromotions } from "./learned-workflow-seed-support.mjs";
import { onPostgres, raw, serverStoreOnTarget, storeAtRest } from "./store-target.mjs";
import { agent, answerFlow, builtConsole, call, cookieOf, FAUX, follow, serve as startServer, startInProcessRunner, startRun, WINDOW, withEnv } from "./support.mjs";

// A restart on the same data reuses the first server's schema.
async function serve(t, options) {
  if (!options?.data) await serverStoreOnTarget();
  return startServer(t, options);
}

const placeOf = (data) => onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(data, "store.sqlite");
const jsonOf = (value) => typeof value === "string" ? JSON.parse(value) : value;

/** An agent's folder name on a disk (archil-routes.ts: agentDirName). */
const agentDirOf = (id) => `${id.toLowerCase()}-${createHash("sha256").update(id, "utf8").digest("hex").slice(0, 16)}`;

/** Every table and column with a live value containing `id`. SQLite's file and WAL can also hold deleted rows. */
async function mentions(data, id, forgotten = []) {
  const place = placeOf(data);
  const found = new Set();
  if (onPostgres) {
    // Each deleted run has one empty note to prevent late answers. A shadow's id contains its parent's id.
    const pending = new Set(forgotten.map((run) => `run:${run}`));
    const cells = new Map(await storeAtRest(place));
    for (const [where, bytes] of cells) {
      if (!bytes.includes(id)) continue;
      const key = /^(idempotency\[\d+\])\.key$/.exec(where);
      if (key && pending.delete(bytes.toString())) {
        const row = key[1];
        assert.equal(cells.get(`${row}.scope`).toString(), "replay.forgotten");
        assert.deepEqual(JSON.parse(cells.get(`${row}.response`).toString()), {});
        continue;
      }
      found.add(where.replace(/\[\d+\]\./, "."));
    }
    assert.deepEqual([...pending], [], "every deleted run has its own replay note");
  } else {
    const db = await raw(place, { readOnly: true });
    try {
      for (const { name } of await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")) {
        for (const row of await db.all(`SELECT * FROM "${name}"`)) {
          for (const [column, value] of Object.entries(row)) {
            const text = value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : value;
            if (typeof text === "string" && text.includes(id)) found.add(`${name}.${column}`);
          }
        }
      }
    } finally {
      await db.close();
    }
  }
  return [...found].sort();
}

const purgedMentions = (data, id, ...also) => mentions(data, id, [id, ...also]);

/** The rows `sql` reads from the store. */
async function rowsOf(data, sql, ...params) {
  const db = await raw(placeOf(data), { readOnly: true });
  try {
    return await db.all(sql, ...params);
  } finally {
    await db.close();
  }
}

/** Every string a JSON value holds as a value (never a key), with where: its keys joined by ".", an object of names'
 *  entry by its parent's name and "*" (tools.*.calls), an array's by "[]". */
function stringsIn(value, at = "") {
  if (typeof value === "string") return [[at, value]];
  if (value === null || typeof value !== "object") return [];
  const named = new Set(["tools", "models"]);
  return Object.entries(value).flatMap(([key, each]) => stringsIn(each, Array.isArray(value) ? `${at}[]` : named.has(at) ? `${at}.*` : at ? `${at}.${key}` : key));
}

/** Statements on the store, for rows the server has no route to write. */
async function write(data, statements) {
  const db = await raw(placeOf(data), { timeout: 5_000 });
  try {
    for (const [sql, ...params] of statements) await db.run(sql, ...params);
  } finally {
    await db.close();
  }
}

/** Two completed runs of agent `id`, each graded (its grade kept as the grade route keeps one): their ids. */
async function twoRuns(api, store, id = "calc") {
  const first = await startRun(api, id, "What is six times seven?");
  await follow(api, first.run_id, ["completed"]);
  const second = await api("POST", `/agents/${id}/runs`, { input: { content: "And six times eight?" } });
  assert.equal(second.status, 202, JSON.stringify(second.body));
  await follow(api, second.body.run_id, ["completed"]);
  for (const run of [first.run_id, second.body.run_id]) await putGrade(store.learning, id, { run, correct: true, source: "feedback", at: new Date().toISOString(), path: "agent" });
  return [first.run_id, second.body.run_id];
}

/** A server with a runner of the test's own beside it, which `halt()` closes: the runs the test writes to the store after
 *  that (storedRun) are claimed by the test alone, never raced by a runner. */
async function haltable(t, options = {}) {
  const server = await serve(t, { ...options, runner: false });
  const close = await startInProcessRunner(server.data, { ...options, faux: FAUX, mcpOwn: server.own });
  let closed;
  const halt = () => (closed ??= close());
  t.after(halt);
  return { ...server, halt };
}

/** A run of agent `agentId` written to the store by the test (a replay of another's input, an audit's shadow, a learning
 *  run), claimed at once under the test's own claim, then ended with `patch` unless it is null: the claim. Only on a
 *  server whose runner is halted (haltable). */
async function storedRun(store, agentId, id, patch, launch = { input: { content: "Again." } }) {
  const agent = await store.agents.get(agentId);
  await store.runs.create({ id, agentId, revisionId: agent.currentRevision }, { body: launch });
  const claim = await store.claim(id, "runner-test", { leaseMs: 120_000 });
  assert.ok(claim, `run ${id} is claimed`);
  if (patch) await store.runs.update(claim, patch);
  return claim;
}

/** Everything a total reads: /usage by each group it takes (meter, agent, key, day, region; none is a label); /stats; and
 *  each of `runs`' spend and meters as the cap and /usage read them over the store. */
async function money(api, store, runs) {
  const usage = {};
  for (const group of ["meter", "agent", "key", "day", "region"]) {
    const answer = await api("GET", `/usage?${WINDOW}&group_by=${group}`);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    usage[group] = answer.body;
  }
  const stats = await api("GET", "/stats");
  assert.equal(stats.status, 200, JSON.stringify(stats.body));
  const spend = {};
  for (const run of runs) {
    spend[run] = {
      spent: await spentOverStore(store, run, BACKGROUND_CONTEXT),
      spend: await spendOverStore(store, run, BACKGROUND_CONTEXT),
      meters: await metersOverStore(store, run, BACKGROUND_CONTEXT),
    };
  }
  return { usage, stats: stats.body, spend };
}

/** A purged run's read: 410 purged. */
const purged = (answer, what) => assert.deepEqual([answer.status, answer.body?.error?.code ?? answer.json?.error?.code], [410, "purged"], `${what}: ${answer.status} ${JSON.stringify(answer.body ?? answer.text)}`);

test("DELETE /runs/{id} purges an ended run and keeps its money: /usage by each group, /stats and its spend deep-equal, its metrics figures and names alone, its kept learning a link alone, with its audit's shadow and the learning run that grades it; every read of it 410 with its tombstone; in no listing; no table names it but its tombstone; a second DELETE 204; an unknown run 404", { timeout: 180_000 }, async (t) => {
  const { api, data, store, port, token, halt } = await haltable(t);
  const [gone, kept] = await twoRuns(api, store);
  await halt();
  // Its audit's shadow, and a learning run that grades it (named by its kept learning), each with a cost of its own.
  const shadow = shadowRunId(gone);
  await storedRun(store, "calc", shadow, { state: "ended", costUsd: 0.07 });
  await storedRun(store, "calc", "learn-1", { state: "ended", costUsd: 0.05 });
  const [{ metrics: original }] = await rowsOf(data, "SELECT metrics FROM runs WHERE id = ?", gone);
  await write(data, [
    ["UPDATE runs SET cost_usd = ? WHERE id = ?", 0.25, gone],
    ["INSERT INTO learning_proposals (run_id, round, agent_id, turn, proposal, learning_run_id, created_at) VALUES (?, 99, 'calc', ?, ?, 'learn-1', ?)", gone, JSON.stringify({ asked: "What the run read." }), JSON.stringify({ state: "merged", detail: "What it learned from the run." }), Date.now()],
    // Words its metrics may hold beside their figures: a grader's verdict, a learned loop's nodes, an audit's link.
    ["UPDATE runs SET metrics = ? WHERE id = ?", JSON.stringify({
      ...jsonOf(original),
      compared: { same: false, differs_on: "What the grader said of https://example.com/read" },
      loops: [{ node: "What the loop read", iterations: 2, met: true }],
      audit: { of: "another-run", workflow: "flow" },
    }), gone],
  ]);
  const runs = [gone, kept, shadow, "learn-1"];
  const before = await money(api, store, runs);
  assert.ok(before.usage.meter.total_usd >= 0.25 + 0.07 + 0.05, `the run, its shadow and its learning are in the total: ${JSON.stringify(before.usage.meter)}`);
  assert.ok(before.usage.meter.lines.some((line) => line.meter === "learning" && line.usd === 0.05), `its learning run is the learning line: ${JSON.stringify(before.usage.meter.lines)}`);
  const row = await store.runs.get(gone);
  assert.ok((await mentions(data, gone)).includes("run_launch.run_id"), "the run is in the store before");
  assert.ok(existsSync(dirname(runFolder(data, "calc", gone))), "and has a folder");
  // Each marked as a claim that left its scratch behind marks its run (runner/cli-run-spec.ts markLeft).
  mkdirSync(scratchLeftFolder(data), { recursive: true });
  for (const run of [gone, kept]) writeFileSync(join(scratchLeftFolder(data), run), "");

  const deleted = await api("DELETE", `/runs/${gone}`);
  assert.equal(deleted.status, 204, `DELETE /runs/{id}: ${deleted.status} ${JSON.stringify(deleted.body)}`);

  assert.deepEqual(await money(api, store, runs), before, "no total, line or spend moved");

  for (const path of [`/runs/${gone}`, `/runs/${gone}/timeline`, `/runs/${gone}/graph`, `/runs/${gone}/trace`, `/runs/${gone}/files`, `/runs/${gone}/learning`]) purged(await api("GET", path), `GET ${path}`);
  purged(await call(port, { path: `/v2/runs/${gone}/timeline`, headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" } }), "its timeline's event stream");
  for (const [method, path, body] of [["POST", `/runs/${gone}/messages`, { content: "And eight?" }], ["POST", `/runs/${gone}/archive`], ["PUT", `/runs/${gone}/grade`, { correct: true }]]) purged(await api(method, path, body), `${method} ${path}`);
  const tomb = (await api("GET", `/runs/${gone}`)).body.error.details;
  assert.deepEqual(Object.keys(tomb).sort(), ["agent_id", "cost_upper_bound", "cost_usd", "ended_at", "purged_at", "run_id", "started_at", "state", "tools_usd"]);
  const iso = (ms) => new Date(ms).toISOString();
  assert.deepEqual([tomb.run_id, tomb.agent_id, tomb.state, tomb.cost_usd, tomb.cost_upper_bound, tomb.started_at, tomb.ended_at], [gone, "calc", "ended", 0.25, false, iso(row.startedAt), iso(row.endedAt)], `its tombstone: ${JSON.stringify(tomb)}`);
  assert.equal(tomb.tools_usd, before.spend[gone].meters.tools, "its paid tools' meter, as /usage read it");
  assert.ok(Date.parse(tomb.purged_at) >= Date.parse(tomb.ended_at), "purged after it ended");
  for (const child of [shadow, "learn-1"]) purged(await api("GET", `/runs/${child}`), `the run made from it, ${child}`);

  assert.ok(!(await api("GET", "/runs")).body.runs.some((run) => run.run_id === gone), "not in GET /runs");
  assert.ok(!(await api("GET", "/runs?archived=true")).body.runs.some((run) => run.run_id === gone), "nor its archived list");
  assert.deepEqual((await api("GET", "/agents/calc/runs")).body.runs.map((run) => run.run_id), [kept], "its agent lists its other run alone");
  assert.deepEqual(await purgedMentions(data, gone, shadow), ["learning_proposals.run_id", "runs.id"], "no table names it but its tombstone (its shadow's is named after it) and its kept learning's row");
  assert.deepEqual(await mentions(data, "What the run read"), [], "its kept learning's content is gone");
  // Its kept learning row is a money link alone: its ids and its state, no turn or proposal text.
  const [link] = await rowsOf(data, "SELECT * FROM learning_proposals WHERE run_id = ?", gone);
  assert.deepEqual([link.agent_id, link.learning_run_id, jsonOf(link.turn), jsonOf(link.proposal)], ["calc", "learn-1", {}, { state: "merged" }], `its kept learning row: ${JSON.stringify(link)}`);
  // Its metrics are figures and the names they are keyed by: every string in them a key, a tool's or a model's name (a
  // key too), or a code at a place that holds one; no grader's words, loop or link.
  const [{ metrics: stored, outcome }] = await rowsOf(data, "SELECT metrics, outcome FROM runs WHERE id = ?", gone);
  const metrics = jsonOf(stored);
  assert.equal(typeof metrics.requests, "number", `its figures are kept: ${stored}`);
  const CODES = new Set(["effort", "costBasis", "purged.spend.basis", "purged.learning.state", "purged.learning.reason"]);
  // Its kept usage (GET /runs/{run_id}/usage as it read at the purge, runusage/8): codes, times, and the names and vendor
  // ids a usage line or record carries, each a single token (no spaces, so no sentence of the run's).
  const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
  const NAME = /^[\w.:/@+-]{1,200}$/;
  const usageField = (at) => /^purged\.usage\.(currency|reason|lines\[\]\.(meter|unit|basis|absorbed|resource)|browser_sessions\[\]\.(release_reason|provider_record_status))$/.test(at) ? /^[\w-]+$/
    : /^purged\.usage\.(ended_at|lines\[\]\.measured_to|browser_sessions\[\]\.(started_at|ended_at|provider_record\.(started_at|ended_at))|computer_intervals\[\]\.(started_at|ended_at))$/.test(at) ? TIME
    : /^purged\.usage\.(lines\[\]\.(model|provider|charged_by|gpu_type)|browser_sessions\[\]\.(provider|tag|provider_session_id)|computer_intervals\[\]\.(provider|provider_id|kind|gpu\.type))$/.test(at) ? NAME
    : undefined;
  const keptUsage = stringsIn(metrics).filter(([at]) => at.startsWith("purged.usage."));
  assert.ok(keptUsage.some(([at]) => at === "purged.usage.lines[].meter"), `its usage lines are kept: ${stored}`);
  for (const [at, text] of stringsIn(metrics)) {
    const shape = usageField(at) ?? (CODES.has(at) ? /^[\w-]+$/ : undefined);
    assert.ok(shape?.test(text), `a string in its metrics that is no name or code: ${at} = ${JSON.stringify(text)}`);
  }
  for (const words of ["What the grader said", "What the loop read", "another-run", "example.com/read"]) assert.deepEqual(await mentions(data, words), [], `${words}: gone from its metrics`);
  assert.ok(outcome === null || ["completed", "escalated", "stopped", "cancelled"].includes(outcome), `its outcome is a code: ${outcome}`);
  assert.ok(!existsSync(dirname(runFolder(data, "calc", gone))), "its folder is gone");
  assert.ok(!existsSync(scratchFolder(data, "calc", gone)), "and its scratch folder");
  assert.deepEqual(readdirSync(scratchLeftFolder(data)), [kept], "and its mark, its sibling's kept");
  assert.deepEqual((await gradesOf(store.learning, "calc")).map((grade) => grade.run), [kept], "its grade is dropped, its sibling's kept");

  // Its agent and its other run are as they were.
  assert.equal((await api("GET", "/agents/calc")).status, 200);
  const other = await api("GET", `/runs/${kept}`);
  assert.deepEqual([other.status, other.body.status], [200, "completed"]);
  assert.ok((await api("GET", `/runs/${kept}/timeline`)).body.rows.length > 0, "its sibling's timeline is kept");
  assert.ok(existsSync(dirname(runFolder(data, "calc", kept))), "and its folder");

  assert.equal((await api("DELETE", `/runs/${gone}`)).status, 204, "a second DELETE is 204");
  assert.deepEqual(await money(api, store, runs), before, "and moves nothing");
  assert.deepEqual(readdirSync(scratchLeftFolder(data)), [kept], "nor its sibling's mark");
  const unknown = await api("DELETE", "/runs/no-such-run");
  assert.deepEqual([unknown.status, unknown.body.error?.code], [404, "not_found"]);
});

test("a deleted run has no replay note on SQLite and its Postgres note expires after 24 hours", { timeout: 120_000 }, async (t) => {
  const { api, data, store } = await serve(t);
  const { run_id: run } = await startRun(api, "calc", "What is six times seven?");
  await follow(api, run, ["completed"]);
  assert.equal((await api("DELETE", `/runs/${run}`)).status, 204);

  const key = `run:${run}`;
  const notes = () => rowsOf(data, "SELECT scope, key, response FROM idempotency WHERE key = ?", key);
  if (onPostgres) {
    const window = { ttlMs: IDEMPOTENCY_TTL_S * 1000, leaseMs: 30_000 };
    assert.equal(window.ttlMs, 24 * 60 * 60 * 1000);
    await store.replays.sweep(window);
    const fresh = await notes();
    assert.deepEqual(fresh.map((row) => [row.scope, row.key, jsonOf(row.response)]), [["replay.forgotten", key, {}]]);
    // The sweep reads the database clock. Age only this note, relative to the time the store stamped on it.
    await write(data, [["UPDATE idempotency SET at = at - ? WHERE scope = 'replay.forgotten' AND key = ?", window.ttlMs + 1, key]]);
    assert.equal(await store.replays.sweep(window), 1);
  }
  assert.deepEqual(await notes(), []);
});

test("a run that is idle (completed, a follow-up away) or that a person stopped is not live: each is purged", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t);
  const [idle] = await twoRuns(api, store);
  assert.equal((await api("GET", `/runs/${idle}`)).body.state, "idle", "a completed agent run reads idle");
  // A person's stop: its turn is over, not the run (a message opens it again). The DELETE goes the moment it reads idle.
  const stopped = await startRun(api, "slow", "Take your time.");
  await follow(api, stopped.run_id, ["working"]);
  assert.equal((await api("POST", `/runs/${stopped.run_id}/stop`)).status, 200);
  for (const until = Date.now() + 30_000; (await api("GET", `/runs/${stopped.run_id}`)).body.state !== "idle"; ) {
    assert.ok(Date.now() < until, `the stopped run reads idle: ${JSON.stringify((await api("GET", `/runs/${stopped.run_id}`)).body.state)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  for (const run of [stopped.run_id, idle]) {
    const answer = await api("DELETE", `/runs/${run}`);
    assert.equal(answer.status, 204, `${run}: ${answer.status} ${JSON.stringify(answer.body)}`);
    purged(await api("GET", `/runs/${run}`), run);
  }
});

/** A purge's host (agent-delete.ts AgentDeleteHost) over rows the test holds: run `rows[id]` read as the test sets it, its
 *  turn over while `turnOver[id]`, its purge recorded. */
function hostOver(rows, turnOver, { waitMs = 5_000, flips = {} } = {}) {
  const purgedRuns = [];
  // How often each run was read (runs.get) and asked whether its turn is over (turnOver). `flips[id]`: {at, row}, the
  // row the run reads from its at-th read on (its runner wrote it ended meanwhile).
  const reads = {};
  const asked = {};
  const store = {
    // A store's own origin is itself (Store.origin): the readers' caches key on it (store-view.ts forgetServed).
    get origin() {
      return this;
    },
    usageSnapshots: { checkPurge: async () => {} },
    // No run here started learning work (learning-work.ts learningChildrenOf): the purge has none to end first. A purged
    // run's key among its agent's asking runs goes (agent-run-learning.ts unnameRun): none is there.
    settings: { get: async () => undefined, remove: async () => {} },
    runs: {
      get: async (id) => {
        reads[id] = (reads[id] ?? 0) + 1;
        if (flips[id] && reads[id] === flips[id].at) rows[id] = flips[id].row;
        return rows[id] ? { id, agentId: "calc", purgedAt: null, ...rows[id] } : undefined;
      },
      purge: async (id) => {
        if (rows[id].state === "running" || rows[id].runner !== null) throw new StoreConstraint(`run ${id} is live`);
        purgedRuns.push(id);
      },
    },
  };
  const host = {
    store,
    madeFrom: async () => [],
    forgetCopies: async () => {},
    forgetRun: async () => {}, forgetLeftMark: async () => {},
    kept: async () => ({ meters: null, spend: { usd: null }, learning: null }),
    turnOver: async (id) => {
      asked[id] = (asked[id] ?? 0) + 1;
      return turnOver[id] === true;
    },
    waitMs,
    pollMs: 20,
  };
  return { host, purgedRuns, reads, asked };
}

test("a run that reads idle before its runner wrote it ended is waited for, then purged; one whose turn is not over is 409 at once", async () => {
  // Its turn is over (a person's stop): the runner writes it stopped and lets it go before the DELETE's second read of it
  // (the first is the DELETE's own, the second its wait's first poll).
  const rows = { ending: { state: "running", runner: "runner-1" } };
  const { host, purgedRuns, reads } = hostOver(rows, { ending: true }, { flips: { ending: { at: 2, row: { state: "stopped", runner: null } } } });
  await purgeRun(host, "ending");
  assert.deepEqual(purgedRuns, ["ending"]);
  assert.equal(reads.ending, 2, "purged once its wait read it ended");

  // A run working on: refused at once, nothing purged, never waited for: its turn is asked once, and it is read no more.
  const working = hostOver({ busy: { state: "running", runner: "runner-1" } }, {});
  await assert.rejects(purgeRun(working.host, "busy"), (error) => error.code === "run_not_final" && error.extra.details.runs[0] === "busy");
  assert.equal(working.asked.busy, 1, "its turn asked once: answered at once");
  assert.equal(working.reads.busy, 1, "never read again");
  assert.deepEqual(working.purgedRuns, []);

  // One whose end never comes within the wait: refused.
  const stuck = hostOver({ stuck: { state: "running", runner: "runner-1" } }, { stuck: true }, { waitMs: 200 });
  await assert.rejects(purgeRun(stuck.host, "stuck"), (error) => error.code === "run_not_final");
  assert.deepEqual(stuck.purgedRuns, []);
});

test("a run that is live is 409 run_not_final, nothing purged; once cancelled, the DELETE purges it", { timeout: 120_000 }, async (t) => {
  const { api, data, own } = await serve(t, { runner: false });
  const live = await startRun(api, "slow", "Take your time.");
  // Admit to the queued run before the test runner registers its development version.
  const steer = () => api("POST", `/runs/${live.run_id}/messages`, { content: "Use the latest quarter.", expect_mode: "steer" }, { "idempotency-key": "erase-this" });
  const accepted = await steer();
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  t.after(await startInProcessRunner(data, { faux: FAUX, mcpOwn: own }));
  await follow(api, live.run_id, ["working"]);
  const before = await mentions(data, live.run_id);

  const refused = await api("DELETE", `/runs/${live.run_id}`);
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "run_not_final"], JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /cancel it first/);
  assert.deepEqual(refused.body.error.details?.runs, [live.run_id]);
  assert.equal((await api("GET", `/runs/${live.run_id}`)).status, 200, "the run is kept");
  // Nothing purged: every place the run was written before is still there. The live run may be written in more places
  // meanwhile (its listing, built by the lister's pass, can land after the first read), which is no purge.
  const after = await mentions(data, live.run_id);
  assert.deepEqual(before.filter((place) => !after.includes(place)), [], "nothing of it purged");
  assert.ok(existsSync(dirname(runFolder(data, "slow", live.run_id))), "nor its folder");

  assert.equal((await api("POST", `/runs/${live.run_id}/cancel`)).status, 202);
  await follow(api, live.run_id, ["cancelled"]);
  assert.deepEqual((await steer()).body, accepted.body, "a retry after cancellation preserves the original acknowledgement");
  assert.equal((await api("DELETE", `/runs/${live.run_id}`)).status, 204);
  purged(await api("GET", `/runs/${live.run_id}`), "the cancelled run");
  purged(await steer(), "the purged run's old steering key");
  assert.deepEqual(await purgedMentions(data, live.run_id), ["runs.id"]);
});

test("the runs made from a run are purged with it (its audit's shadow run, a replay of its input); one live is 409 run_not_final naming it, nothing purged", { timeout: 120_000 }, async (t) => {
  const { api, data, store, halt } = await haltable(t);
  const [graded, other] = await twoRuns(api, store);
  await halt();
  // A replay of another run's input: kept when that run is purged.
  await storedRun(store, "calc", "replay-of-other", { state: "ended" }, { input: { content: "And six times eight?" }, replay: { of: other } });
  // Held under this test's claim, so the runner beside never takes it: live until the test ends it.
  const claim = await storedRun(store, "calc", "replay-1", null, { input: { content: "What is six times seven?" }, replay: { of: graded } });
  await storedRun(store, "calc", shadowRunId(graded), { state: "ended" });

  const refused = await api("DELETE", `/runs/${graded}`);
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "run_not_final"], JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.details?.runs, ["replay-1"], "the live replay is named");
  for (const id of [graded, "replay-1", shadowRunId(graded)]) assert.equal((await store.runs.get(id)).purgedAt, null, `run ${id} is kept`);

  await store.runs.update(claim, { state: "stopped", outcome: "cancelled" });
  assert.equal((await api("DELETE", `/runs/${graded}`)).status, 204);
  for (const id of [graded, "replay-1", shadowRunId(graded)]) {
    assert.ok((await store.runs.get(id)).purgedAt !== null, `run ${id} is a tombstone`);
    assert.equal(await store.runs.launch(id).then(() => "kept", () => "gone"), "gone", `${id}'s launch is gone`);
  }
  assert.deepEqual(await purgedMentions(data, "replay-1"), ["runs.id"], "no table names the replay but its tombstone");
  for (const id of [other, "replay-of-other"]) assert.equal((await store.runs.get(id)).purgedAt, null, `run ${id}, made from another run, is kept`);
});

for (const step of ["run_made_from_gone", "run_forgotten"]) {
  test(`a run's DELETE stopped at ${step.replaceAll("_", " ")} is not purged yet; the next DELETE finishes it`, { timeout: 120_000 }, async (t) => {
    // It stops at the run's own step (a run made from it passes the same step before it).
    const crash = { done: false, run: undefined };
    const { api, data, store, halt } = await haltable(t, {
      agentDeleteAt: (at, id) => {
        if (at !== step || crash.done || id !== crash.run) return;
        crash.done = true;
        throw new Error(`stopped ${at}`);
      },
    });
    const [gone] = await twoRuns(api, store);
    await halt();
    crash.run = gone;
    mkdirSync(scratchLeftFolder(data), { recursive: true });
    writeFileSync(join(scratchLeftFolder(data), gone), "");
    await storedRun(store, "calc", shadowRunId(gone), { state: "ended", costUsd: 0.07 });
    const before = await money(api, store, [gone, shadowRunId(gone)]);
    const stopped = await api("DELETE", `/runs/${gone}`);
    assert.deepEqual([stopped.status, stopped.body.error?.code], [500, "internal"], JSON.stringify(stopped.body));
    assert.ok(crash.done, "it stopped where it was told to");
    assert.equal((await store.runs.get(gone)).purgedAt, null, "the run is not purged yet");
    assert.deepEqual(readdirSync(scratchLeftFolder(data)), [gone], "so its mark stays: a follow-up's claim still reads it");
    assert.ok((await store.runs.get(shadowRunId(gone))).purgedAt !== null, "the run made from it went first");

    assert.equal((await api("DELETE", `/runs/${gone}`)).status, 204);
    purged(await api("GET", `/runs/${gone}`), "the run");
    assert.deepEqual(await money(api, store, [gone, shadowRunId(gone)]), before, "its money is where it was");
    assert.deepEqual(await purgedMentions(data, gone, shadowRunId(gone)), ["runs.id"], "no table names it but its tombstone");
    assert.ok(!existsSync(dirname(runFolder(data, "calc", gone))), "nor its folder");
    assert.deepEqual(readdirSync(scratchLeftFolder(data)), [], "nor its mark");
    // As a DELETE that stopped right after its purge committed leaves it.
    writeFileSync(join(scratchLeftFolder(data), gone), "");
    assert.equal((await api("DELETE", `/runs/${gone}`)).status, 204);
    assert.deepEqual(readdirSync(scratchLeftFolder(data)), [], "a purged run's DELETE takes a mark left behind");
  });
}

/** `promise`, or a failure in words once `ms` have passed. */
const within = (promise, ms, what) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms).unref())]);

/** A server whose run DELETE holds at `step` for the run `gate.run` once `gate.arm()` was called: `gate.reached` settles
 *  when it holds there, `gate.release()` lets it go on. `gate.queued(agentId, n)` settles once `n` requests wait in that
 *  agent's delete turn (the server's deleteTurnQueued seam): each is provably behind the held DELETE. */
async function heldAt(t, step) {
  const gate = { armed: false, run: undefined, waits: [] };
  gate.arm = (run) => {
    gate.run = run;
    gate.armed = true;
    gate.reached = new Promise((resolve) => (gate.reach = resolve));
    gate.held = new Promise((resolve) => (gate.release = resolve));
  };
  gate.queued = (agentId, n) => new Promise((resolve) => gate.waits.push({ agentId, n, resolve }));
  const server = await haltable(t, {
    agentDeleteAt: async (at, id) => {
      if (at !== step || !gate.armed || id !== gate.run) return;
      gate.armed = false;
      gate.reach();
      await gate.held;
    },
    deleteTurnQueued: (agentId, waiting) => {
      for (const one of gate.waits) if (one.agentId === agentId && waiting >= one.n) one.resolve();
    },
  });
  return { ...server, gate };
}

test("a message sent while a run's DELETE runs (its folders gone, its tombstone not yet written) waits for it and is 410 purged: the run is never opened again under its purge", { timeout: 120_000 }, async (t) => {
  const { api, data, store, halt, gate } = await heldAt(t, "run_forgotten");
  const [gone] = await twoRuns(api, store);
  await halt();
  assert.equal((await api("GET", `/runs/${gone}`)).body.state, "idle", "a message would open it again");
  gate.arm(gone);
  const deleting = api("DELETE", `/runs/${gone}`);
  await within(gate.reached, 60_000, "the DELETE reached its folders' end");
  const sending = api("POST", `/runs/${gone}/messages`, { content: "And eight?" });
  await within(gate.queued("calc", 1), 60_000, "the message waits in the DELETE's turn");
  gate.release();
  const [deleted, sent] = await Promise.all([deleting, sending]);
  assert.equal(deleted.status, 204, `the DELETE: ${deleted.status} ${JSON.stringify(deleted.body)}`);
  purged(sent, "the message");
  purged(await api("GET", `/runs/${gone}`), "the run");
  assert.deepEqual(await purgedMentions(data, gone), ["runs.id"], "no message or command of it is written");
});

/** A PUT of `path` whose JSON body is sent in two parts, `tail` once `finish()` is called: its answer. */
function slowPut(port, token, path, head, tail) {
  let finish;
  const answer = new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "PUT", path, headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(head + tail) } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.write(head);
    finish = () => req.end(tail);
  });
  return { answer, finish };
}

test("a grade whose body arrives while its run's DELETE runs (its run read live when it was sent) waits for the DELETE and is 410 purged: no grade of the run is kept", { timeout: 120_000 }, async (t) => {
  const { api, data, store, port, token, halt, gate } = await heldAt(t, "run_forgotten");
  const [gone, kept] = await twoRuns(api, store);
  await halt();
  // The grade's run is read when it is sent, before the purge's tombstone; its body comes while the DELETE holds the turn.
  const grading = slowPut(port, token, `/v2/runs/${gone}/grade`, '{"correct":', " false}");
  gate.arm(gone);
  const deleting = api("DELETE", `/runs/${gone}`);
  await within(gate.reached, 60_000, "the DELETE reached its folders' end");
  grading.finish();
  await within(gate.queued("calc", 1), 60_000, "the grade waits in the DELETE's turn");
  gate.release();
  assert.equal((await deleting).status, 204);
  purged(await grading.answer, "the grade");
  assert.deepEqual((await gradesOf(store.learning, "calc")).map((grade) => grade.run), [kept], "no grade of the purged run");
  assert.deepEqual(await purgedMentions(data, gone), ["runs.id"], "no table names it but its tombstone");
});

test("a replay of a run's input made while its DELETE runs (the runs made from it purged, its tombstone not yet written) holds the DELETE: 409 naming it, the run kept; once it ends, the next DELETE purges both; a replay or an audit's shadow made after is refused, nothing written", { timeout: 120_000 }, async (t) => {
  const { api, data, store, halt, gate } = await heldAt(t, "run_made_from_gone");
  const [gone] = await twoRuns(api, store);
  await halt();
  const { currentRevision } = await store.agents.get("calc");
  // The launch a live run's claim read before the DELETE (checkInputs), as reserve hands it to startReplay.
  const read = (await store.runs.launch(gone)).body;
  const replayOf = (id, link) => store.runs.create({ id, agentId: "calc", revisionId: currentRevision }, { body: { ...read, ...link } });
  gate.arm(gone);
  const deleting = api("DELETE", `/runs/${gone}`);
  await within(gate.reached, 60_000, "the DELETE purged the runs made from it");
  await replayOf("replay-late", { replay: { of: gone, workflow: "flow", digest: "d1" } });
  gate.release();
  const refused = await deleting;
  assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.details?.runs], [409, "run_not_final", ["replay-late"]], `the DELETE names the replay: ${JSON.stringify(refused.body)}`);
  assert.equal((await store.runs.get(gone)).purgedAt, null, "the run is kept for the next DELETE");

  // The replay ends (its claim refused, say); the next DELETE purges both.
  const claim = await store.claim("replay-late", "runner-test", { leaseMs: 120_000 });
  await store.runs.update(claim, { state: "ended" });
  assert.equal((await api("DELETE", `/runs/${gone}`)).status, 204);
  for (const id of [gone, "replay-late"]) assert.ok((await store.runs.get(id)).purgedAt !== null, `${id} is a tombstone`);
  assert.deepEqual(await mentions(data, "six times seven"), [], "its input is in no table");

  // Made after its purge: refused at the create, nothing written.
  for (const [id, link] of [["replay-after", { replay: { of: gone, workflow: "flow", digest: "d1" } }], [shadowRunId(gone), { audit: { of: gone, workflow: "flow", digest: "d1" } }]]) {
    await assert.rejects(replayOf(id, link), (error) => error?.name === "RunPurged" && error.runId === gone, `${id} is refused`);
    assert.equal(await store.runs.get(id), undefined, `${id}: nothing written`);
  }
  assert.deepEqual(await mentions(data, "six times seven"), [], "its input is in no table after");
});

/** A test's owner password (no secret: joined so a scan for a literal one never reads it as one). */
const PASSWORD = ["not-a-secret", "owner"].join("-");

/** An accounts-on server whose owner set a password: its port, its session cookie and the page's headers. */
async function ownedServer(t) {
  const server = await serve(t, { accounts: true, openSetup: true, console: await builtConsole(t) });
  const origin = `http://127.0.0.1:${server.port}`;
  const made = await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: PASSWORD } });
  assert.equal(made.status, 201, made.text);
  return { ...server, page: { "content-type": "application/json", origin, cookie: cookieOf(made) } };
}

test("who may purge: the owner's session 204, the API token 204, no credential 401", { timeout: 180_000 }, async (t) => {
  const server = await ownedServer(t);
  const [bySession, byToken] = await twoRuns(server.api, server.store);
  const none = await call(server.port, { method: "DELETE", path: `/v2/runs/${bySession}` });
  assert.deepEqual([none.status, none.json?.error?.code], [401, "unauthenticated"], none.text);
  assert.equal((await server.store.runs.get(bySession)).purgedAt, null, "nothing purged");
  const session = await call(server.port, { method: "DELETE", path: `/v2/runs/${bySession}`, headers: server.page });
  assert.equal(session.status, 204, `the owner's session: ${session.text}`);
  assert.equal((await server.api("DELETE", `/runs/${byToken}`)).status, 204, "the API token");
  for (const run of [bySession, byToken]) purged(await server.api("GET", `/runs/${run}`), run);
});

test("a console session that is no owner's (accounts off on a server bound off loopback) is 403 forbidden, nothing purged", { timeout: 120_000 }, async (t) => {
  const host = Object.values(networkInterfaces()).flat().find((nic) => nic && nic.family === "IPv4" && !nic.internal)?.address;
  if (!host) return t.skip("this machine has no address off loopback");
  const server = await serve(t, { host });
  const [run] = await twoRuns(server.api, server.store);
  const at = (method, path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host, port: server.port, method, path, headers: { host: `${host}:${server.port}`, ...headers } }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.once("error", reject).end();
    });
  const link = await at("GET", `/?launch=${server.launchCode}`);
  assert.equal(link.status, 303, `the launch link sets the console's cookie: ${link.text}`);
  const refused = await at("DELETE", `/v2/runs/${run}`, { cookie: cookieOf(link), origin: `http://${host}:${server.port}`, "content-type": "application/json" });
  assert.deepEqual([refused.status, refused.json?.error?.code], [403, "forbidden"], refused.text);
  assert.equal((await server.store.runs.get(run)).purgedAt, null, "nothing purged");
  const disk = await at("DELETE", "/v2/workspace/disk", { cookie: cookieOf(link), origin: `http://${host}:${server.port}`, "content-type": "application/json" });
  assert.deepEqual([disk.status, disk.json?.error?.code], [403, "forbidden"], `nor the workspace's disk: ${disk.text}`);
});

for (const pinned of [false, true]) {
  test(`a stale first disk row cannot hide a live owner in another workspace from a ${pinned ? "region-pinned" : "legacy"} launch purge`, async t => {
    const disk = new FakeArchilDisk(), region = "aws-us-east-1", other = "aws-us-west-2";
    const homeKey = "fake-home-account", eastKey = "fake-east-account";
    withEnv(t, { AGENTRUN_ARCHIL_REGION: other, ARCHIL_API_KEY: homeKey, ARCHIL_API_KEY_AWS_US_EAST_1: eastKey },
      ["AGENTRUN_ARCHIL_PLACEMENT", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
    const control = archilControlFetch({ region, strict: true, disks: [{ id: disk.id }] });
    const opened = [];
    const { api, store } = await serve(t, { runner: false, archilControl: {
      fetch: control.fetch, makeDisk: options => { opened.push(options.region); return disk; },
    } });
    for (const id of ["notes", "owner"]) assert.equal((await api("POST", "/agents", agent(id))).status, 201);
    const run = "run-1";
    await storedRun(store, "notes", run, { state: "ended" }, { input: {}, title: "Test", place: { mode: "runner" },
      archil_disk: { disk_id: disk.id, kind: "launch", ...(pinned ? { region } : {}) } });
    await storeAgentDisk(store, "former", { diskId: disk.id, region: other }, true);
    await storeAgentDisk(store, "owner", { diskId: disk.id, region }, true);
    await store.agents.adoptWorkspace("owner", "east");
    assert.deepEqual(await agentsOnDisk(store, disk.id), ["former", "owner"]);
    const file = `agents/${agentDirOf("notes")}/runs/${run}/work/keep.txt`;
    await disk.putObject(file, Buffer.from("data"));
    const refused = await api("DELETE", `/runs/${run}`);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error.retryable, false);
    assert.match(refused.body.error.message, /another workspace/);
    assert.deepEqual(opened, []);
    assert.equal(control.requests.length, 0);
    assert.ok(disk.files.has(file));
    assert.equal((await store.runs.get(run)).purgedAt, null);
    // Once the workspace is correct, only the live owner's account can authorize cleanup.
    await store.agents.adoptWorkspace("notes", "east");
    assert.equal((await api("DELETE", `/runs/${run}`)).status, 204);
    assert.deepEqual(opened, [region]);
    assert.equal(disk.files.has(file), false);
  });
}

for (const [pane, placement, workspace] of [[false, false, false], [false, false, true], [false, true, true], [true, true, true]]) {
  const label = pane ? "a pane" : "a non-pane run naming the workspace disk";
  test(placement ? `deleting ${label} with placement keeps shared files` : "What the server keeps for an agent lies in a folder of its own.", async (t) => {
    const region = "aws-us-east-1";
    const workspaceKey = "fake-workspace-key";
    withEnv(t, { AGENTRUN_ARCHIL_REGION: region, ARCHIL_API_KEY: workspaceKey,
      ...(pane ? { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1" } : {}),
      ...(placement ? { AGENTRUN_ARCHIL_PLACEMENT: `workspace=${region}` } : {}),
    }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_ARCHIL_PLACEMENT", ...Object.getOwnPropertyNames(process.env).filter(name => name.startsWith("ARCHIL_API_KEY_"))]);
    // Without placement a caller's own disk still gets the legacy cleanup.
    // The same launch naming a workspace disk must preserve the shared files.
    const disk = new FakeArchilDisk();
    const control = archilControlFetch({ region, strict: true, disks: workspace ? [] : [{ id: disk.id }] });
    const { api, store } = await serve(t, { runner: false, archilControl: { fetch: control.fetch, makeDisk: () => disk } });
    let diskId = disk.id;
    if (workspace) {
      const setup = await api("POST", "/workspace/disk");
      assert.equal(setup.status, 200, JSON.stringify(setup.body));
      diskId = setup.body.workspace_disk.disk_id;
    }
    for (const id of ["notes", "empty"]) {
      assert.equal((await api("POST", "/agents", agent(id, { computer: { kind: "sandbox", provider: "archil" } }))).status, 201);
      const dir = `agents/${agentDirOf(id)}`;
      const paths = id === "notes" ? ["learning/notes.md", "learning.exec-out/plan.txt", "workspace/report.md"] : [];
      for (const path of paths) await disk.putObject(`${dir}/${path}`, Buffer.from("keep"));
      const start = pane ? { pane: "codex" } : { archil_disk: { disk_id: diskId } };
      const run = await api("POST", `/agents/${id}/runs`, { input: { content: "Hi" }, ...start });
      assert.equal(run.status, 202, JSON.stringify(run.body));
      const runId = run.body.run_id;
      const launched = (await store.runs.launch(runId)).body.archil_disk;
      await store.runs.update(await store.claim(runId, "runner-test", { leaseMs: 60_000 }), { state: "ended" });
      const work = `${dir}/runs/${runId}/work/result.txt`;
      await disk.putObject(work, Buffer.from("private"));
      const gone = await api("DELETE", `/runs/${runId}`);
      assert.equal(gone.status, 204, JSON.stringify(gone.body));
      assert.equal(disk.files.has(work), false, "the deleted run's files are gone");
      for (const path of paths) {
        if (workspace || path === "workspace/report.md") assert.equal(Buffer.from(disk.files.get(`${dir}/${path}`)).toString(), "keep", path);
        else assert.equal(disk.files.has(`${dir}/${path}`), false, path);
      }
      assert.equal(disk.dirs.has(`${dir}/runs`), workspace);
      assert.equal(disk.dirs.has(dir), workspace || id === "notes");
      assert.deepEqual(launched, {
        disk_id: diskId, kind: pane ? "workspace" : "launch", ...(placement ? { region } : {}),
      });
    }
  });
}

test("without regional accounts deleting a pane uses its launch disk even if a workspace pin remains", async t => {
  const region = "aws-us-east-1", own = "dsk-a9e0d15c00000001";
  withEnv(t, { AGENTRUN_ARCHIL_REGION: region, ARCHIL_API_KEY: "fake-test-key" },
    ["AGENTRUN_ARCHIL_PLACEMENT", ...Object.getOwnPropertyNames(process.env).filter(name => name.startsWith("ARCHIL_API_KEY_"))]);
  const control = archilControlFetch({ region, strict: true, disks: [{ id: own }] });
  const disk = new FakeArchilDisk();
  const opened = [];
  const { api, store } = await serve(t, { runner: false, archilControl: { fetch: control.fetch,
    makeDisk: options => { opened.push([options.disk, options.region]); return disk; } } });
  assert.equal((await api("POST", "/agents", agent("notes"))).status, 201);
  await storeAgentDisk(store, "notes", { diskId: own });
  const run = "pane-1";
  await storedRun(store, "notes", run, { state: "ended" }, { input: {}, title: "Test", place: { mode: "runner" },
    pane: "codex", archil_disk: { kind: "agent", disk_id: own } });
  await store.settings.put(runDiskKey(run), { kind: "workspace", diskId: "dsk-0000000000000fab", region: "aws-us-west-2" });
  const work = `agents/${agentDirOf("notes")}/runs/${run}/work/result.txt`;
  await disk.putObject(work, Buffer.from("private"));
  const gone = await api("DELETE", `/runs/${run}`);
  assert.equal(gone.status, 204, JSON.stringify(gone.body));
  assert.deepEqual(opened, [[own, region]]);
  assert.equal(disk.files.has(work), false);
});

for (const named of [false, true]) test(`a default-account 404 cannot purge a run whose id-only ${named ? "launch" : "pin"} names a regional agent disk`, async t => {
  const diskId = "dsk-a9e0d15c00000002", region = "aws-us-east-1";
  const homeKey = "fake-home-account", eastKey = "fake-east-account";
  withEnv(t, { ARCHIL_API_KEY: homeKey, ARCHIL_API_KEY_AWS_US_EAST_1: eastKey },
    ["AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_PLACEMENT", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const home = archilControlFetch({ region: "gcp-us-central1", strict: true });
  const east = archilControlFetch({ region, strict: true, disks: [{ id: diskId }] });
  const disk = new FakeArchilDisk();
  disk.id = diskId;
  disk.gone = { region, words: "bucket unavailable" };
  const accounts = [];
  const { api, store } = await serve(t, { runner: false, archilControl: {
    fetch: (url, init) => (new URL(url).host.includes("us-east-1") ? east : home).fetch(url, init),
    makeDisk: options => { accounts.push(options.region); return disk; },
  } });
  // The run predates placement. Its launch can name the disk explicitly, or its claim can pin it.
  if (named) await saveArchilSettings(store, { region, s3Url: "https://s3.east.example" });
  assert.equal((await api("POST", "/agents", agent("notes"))).status, 201);
  const start = await api("POST", "/agents/notes/runs", { input: { content: "Hi" }, ...(named ? { archil_disk: { disk_id: diskId } } : {}) });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  const run = start.body.run_id;
  await store.runs.update(await store.claim(run, "test", { leaseMs: 60_000 }), { state: "ended" });
  if (named) assert.deepEqual((await store.runs.launch(run)).body.archil_disk, { disk_id: diskId, kind: "launch" });
  else await keepRunDisk(store, run, diskId);
  const before = east.requests.length;
  await saveArchilSettings(store, { region: "gcp-us-central1", s3Url: "https://s3.default.example" });
  if (named) {
    // The launch named a second agent's disk. Backfilling its workspace first must not
    // let this run remove files there before the run's own agent joins that workspace.
    assert.equal((await api("POST", "/agents", agent("archive"))).status, 201);
    await storeAgentDisk(store, "archive", { diskId, region }, true);
    await store.agents.adoptWorkspace("archive", "east");
    const mismatch = await api("DELETE", `/runs/${run}`);
    assert.equal(mismatch.status, 403, JSON.stringify(mismatch.body));
    assert.equal(mismatch.body.error.code, "forbidden");
    assert.equal(mismatch.body.error.retryable, false);
    assert.equal(mismatch.body.error.retry_after_ms, undefined);
    assert.match(mismatch.body.error.message, /another workspace/);
    assert.doesNotMatch(mismatch.body.error.message, /send the DELETE again/);
    assert.equal((await store.runs.get(run)).purgedAt, null);
    assert.deepEqual(accounts, []);
    await store.agents.adoptWorkspace("notes", "east");
  } else await storeAgentDisk(store, "notes", { diskId, region }, true);
  const refused = await api("DELETE", `/runs/${run}`);
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  if (!named) assert.deepEqual(await store.settings.get(runDiskKey(run)), { diskId });
  assert.equal((await store.runs.get(run)).purgedAt, null);
  east.disks.delete(diskId);
  assert.equal((await api("DELETE", `/runs/${run}`)).status, 204, "the disk's own account now confirms it is gone");
  assert.deepEqual(accounts, [region, region]);
  assert.deepEqual(home.requests, []);
  assert.deepEqual(east.requests.slice(before).map(r => [r.method, r.authorization]), Array(2).fill(["GET", `Bearer ${eastKey}`]));
});

test("an old launch can purge its run folder in the recorded region after the disk's owning agent was removed", async t => {
  const diskId = "dsk-a9e0d15c00000003", region = "aws-us-east-1";
  const homeKey = "fake-home-account", eastKey = "fake-east-account";
  withEnv(t, { ARCHIL_API_KEY: homeKey }, ["AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_PLACEMENT",
    "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", ...Object.getOwnPropertyNames(process.env).filter(name => name.startsWith("ARCHIL_API_KEY_")),
    "ARCHIL_API_KEY_AWS_US_EAST_1"]);
  const east = archilControlFetch({ region, strict: true, disks: [{ id: diskId }] });
  const disk = new FakeArchilDisk();
  disk.id = diskId;
  const accounts = [];
  const archilControl = { fetch: east.fetch, makeDisk: options => { accounts.push(options.region); return disk; } };
  const first = await serve(t, { runner: false, archilControl });
  const { api, store } = first;
  await saveArchilSettings(store, { region, s3Url: "https://s3.east.example" });
  for (const id of ["notes", "archive"]) assert.equal((await api("POST", "/agents", agent(id))).status, 201);
  await storeAgentDisk(store, "archive", { diskId });
  const start = await api("POST", "/agents/notes/runs", { input: { content: "Hi" }, archil_disk: { disk_id: diskId } });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  const run = start.body.run_id;
  assert.deepEqual((await store.runs.launch(run)).body.archil_disk, { disk_id: diskId, kind: "launch" });
  await store.runs.update(await store.claim(run, "test", { leaseMs: 60_000 }), { state: "ended" });
  await storeAgentDisk(store, "archive", { diskId, region }, true);
  await store.agents.remove("archive");
  assert.equal(await store.agents.workspace("archive"), undefined);
  await saveArchilSettings(store, { region: "gcp-us-central1", s3Url: "https://s3.default.example" });
  await first.stop();
  process.env.ARCHIL_API_KEY_AWS_US_EAST_1 = eastKey;
  const next = await serve(t, { data: first.data, runner: false, archilControl });
  const own = `agents/${agentDirOf("notes")}/runs/${run}/work/result.txt`;
  const other = `agents/${agentDirOf("archive")}/keep.txt`;
  for (const path of [own, other]) await disk.putObject(path, Buffer.from("data"));
  const deleted = await next.api("DELETE", `/runs/${run}`);
  assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
  assert.deepEqual(accounts, [region]);
  assert.equal(disk.files.has(own), false);
  assert.equal(disk.files.has(other), true);
  assert.notEqual((await next.store.runs.get(run)).purgedAt, null);
});

test("a run on its agent's own Archil disk: its folder there is deleted, the disk, the agent's folder and its sibling's folder kept; while Archil refuses, 503 with the run not purged, and the next DELETE finishes", { timeout: 120_000 }, async (t) => {
  const own = "dsk-a9e0d15c00000001";
  const control = archilControlFetch({ region: "aws-us-east-1", strict: true, disks: [{ id: own, name: "its-agents-disk" }] });
  withEnv(t, { ARCHIL_API_KEY: "fake-test-key" }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const disk = new FakeArchilDisk();
  disk.id = own;
  const { api, store } = await serve(t, { archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: () => disk } });
  const [gone, kept] = await twoRuns(api, store);
  // Both ran on the agent's disk, as a run's claim keeps the disk it resolved to (archil-settings.ts: keepRunDisk).
  await storeAgentDisk(store, "calc", { diskId: own });
  for (const run of [gone, kept]) await keepRunDisk(store, run, own);
  const dir = `agents/${agentDirOf("calc")}`;
  const its = [`${dir}/runs/${gone}/work/notes.md`, `${dir}/runs/${gone}/exec-out/spill.txt`];
  const theirs = [`${dir}/runs/${kept}/work/kept.md`, `${dir}/notes/kept.md`];
  for (const key of [...its, ...theirs]) await disk.putObject(key, Buffer.from("bytes"));

  // Archil is off: the folder can't be reached, so the run is kept for the next DELETE.
  const off = await api("DELETE", `/runs/${gone}`);
  assert.deepEqual([off.status, off.body.error?.code], [503, "unavailable"], JSON.stringify(off.body));
  assert.match(off.body.error.message, new RegExp(`${gone}[^]*${own}[^]*its agent's own`));
  assert.equal((await api("GET", `/runs/${gone}`)).status, 200, "the run is not purged");
  assert.ok(disk.files.has(its[0]), "and its file on the disk is kept");

  await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  const done = await api("DELETE", `/runs/${gone}`);
  assert.equal(done.status, 204, JSON.stringify(done.body));
  const left = [...disk.files.keys(), ...disk.dirs].filter((key) => key === `${dir}/runs/${gone}` || key.startsWith(`${dir}/runs/${gone}/`));
  assert.deepEqual(left, [], "nothing of the run is left on the disk");
  for (const key of theirs) assert.ok(disk.files.has(key), `${key} is kept`);
  assert.ok(control.disks.has(own), "the disk itself is kept");
  assert.equal(await store.settings.get(runDiskKey(gone)), undefined, "the run's disk setting is gone");
  assert.deepEqual(await store.settings.get(runDiskKey(kept)), { diskId: own }, "its sibling's is kept");
  assert.equal((await api("GET", `/runs/${kept}`)).status, 200);
});

test("a purged run's answer and input stay in no in-process cache of its store: a read keeps both (its view's answer and input, its whole answer row), and its purge drops them", { timeout: 120_000 }, async (t) => {
  const { api, store, halt } = await haltable(t);
  // The faux model answers "On <the message>: done.": an answer one past a Timeline row's cap is read again whole, and
  // kept by the journal's reader as well as the view's.
  const content = `${"z".repeat(1991 - 4)} end`;
  const { run_id: run } = await startRun(api, "calc", content);
  await follow(api, run, ["completed"]);
  await halt();
  const deps = { origin: "", serverSecrets: () => [] };
  const read = async () => assert.equal((await viewOverStore(store, run, deps)).result.final_answer, `On ${content}: done.`);
  await read();
  const held = forgetServed(store, run);
  assert.deepEqual(held.slice(0, 3), [`answer ${run}`, `input ${run}`, `person ${run}`], `a read keeps its answer, its input and its person's words as cut (its title): ${JSON.stringify(held)}`);
  assert.equal(held.length, 4, `and its whole answer row: ${JSON.stringify(held)}`);
  await read();

  const host = {
    store,
    madeFrom: async () => [],
    forgetCopies: async () => {},
    forgetRun: async () => {}, forgetLeftMark: async () => {},
    kept: async () => ({ meters: null, spend: { usd: null }, learning: null }),
    turnOver: async () => false,
    waitMs: 0,
    pollMs: 20,
  };
  await purgeRun(host, run);
  assert.notEqual((await store.runs.get(run)).purgedAt, null, "the run is purged");
  assert.deepEqual(forgetServed(store, run), [], "nothing of it is kept once it is purged");
});

test("a purge that commits and then throws keeps none of the run's text in memory (a retried DELETE skips a purged run), and one that throws before it commits keeps what a read filled", { timeout: 120_000 }, async (t) => {
  const { api, store, halt } = await haltable(t);
  const { run_id: lost } = await startRun(api, "calc", "The answer whose commit went unanswered.");
  const { run_id: faulted } = await startRun(api, "calc-faulted", "The answer whose purge faulted past its commit.");
  const { run_id: refused } = await startRun(api, "calc-refused", "The answer whose purge faulted before its commit.");
  for (const run of [lost, faulted, refused]) await follow(api, run, ["completed"]);
  await halt();
  const deps = { origin: "", serverSecrets: () => [] };
  // A read fills the run's answer and input slots (forgetServed says it held them; a second read fills them again).
  const held = async (run) => {
    await viewOverStore(store, run, deps);
    assert.deepEqual(forgetServed(store, run).slice(0, 2), [`answer ${run}`, `input ${run}`], `a read of ${run} keeps its answer and input`);
    await viewOverStore(store, run, deps);
  };
  const host = {
    store,
    madeFrom: async () => [],
    forgetCopies: async () => {},
    forgetRun: async () => {}, forgetLeftMark: async () => {},
    kept: async () => ({ meters: null, spend: { usd: null }, learning: null }),
    turnOver: async () => false,
    waitMs: 0,
    pollMs: 20,
  };
  // The store's purge commits, then throws: `after` is what it throws.
  const purge = store.runs.purge;
  t.after(() => (store.runs.purge = purge));
  const committedThen = (after) => (store.runs.purge = async (...args) => {
    await purge.apply(store.runs, args);
    throw after;
  });

  // Postgres answered nothing past the commit, which landed: the run's text goes with the refusal.
  await held(lost);
  committedThen(new Unanswered("its commit", 1));
  await assert.rejects(purgeRun(host, lost), (error) => error.name === "Unanswered");
  assert.notEqual((await store.runs.get(lost)).purgedAt, null, "the purge committed");
  assert.deepEqual(forgetServed(store, lost), [], "nothing of the run whose commit went unanswered is kept");

  // Another fault past the commit: the same, and the client's retry, which finds the run purged, answers.
  await held(faulted);
  committedThen(new Error("a fault past the commit"));
  await assert.rejects(purgeRun(host, faulted), /a fault past the commit/);
  store.runs.purge = purge;
  assert.notEqual((await store.runs.get(faulted)).purgedAt, null, "the purge committed");
  assert.deepEqual(forgetServed(store, faulted), [], "nothing of the run whose purge faulted past its commit is kept");
  assert.equal(await purgeRun(host, faulted), undefined, "the retry answers");

  // A fault before the commit: nothing purged, and what a read filled stays, as before the DELETE.
  await held(refused);
  store.runs.purge = async () => {
    throw new Error("a fault before the commit");
  };
  await assert.rejects(purgeRun(host, refused), /a fault before the commit/);
  store.runs.purge = purge;
  assert.equal((await store.runs.get(refused)).purgedAt, null, "nothing was purged");
  assert.deepEqual(forgetServed(store, refused).slice(0, 2), [`answer ${refused}`, `input ${refused}`], "what the process served of it is kept");
});

test("a read begun before a run's purge and finished after it keeps none of the purged run's text: its answer and input stay in no in-process cache, and no later read serves them", { timeout: 120_000 }, async (t) => {
  const { store, halt } = await haltable(t);
  await halt();
  // A run whose learning held a draft for its owner's OK: its read checks the agent's folder (deps.statuses) after its
  // snapshot, and the test holds it there.
  const run = "run-read-over-purge";
  const answer = "The held answer, purged.";
  const input = { content: "The held input, purged." };
  await store.agents.create({ id: "calc", name: "Calc" }, { id: "rev-calc", kind: "agentic", body: { instructions: "Answer.", learning: true } });
  const claim = await storedRun(store, "calc", run, null, { input, title: "Held", place: { mode: "runner" } });
  const file = "workflows/held/workflow.json";
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: answer, costUsd: 0, endedAt: Date.now() }, { also: [{ table: "learning_proposals", row: { turn: {}, proposal: { state: "merged", merged: "c1", detail: "Waiting for your OK: workflow held.", workflows: [{ file, name: "held", pending: true }] } } }] });
  let asked;
  const askedFolder = new Promise((resolve) => (asked = resolve));
  let release;
  const folderRead = new Promise((resolve) => (release = resolve));
  const deps = { origin: "", serverSecrets: () => [], statuses: async () => (asked(), folderRead) };
  const reading = viewOverStore(store, run, deps);
  await askedFolder;

  const host = {
    store,
    madeFrom: async () => [],
    forgetCopies: async () => {},
    forgetRun: async () => {}, forgetLeftMark: async () => {},
    kept: async () => ({ meters: null, spend: { usd: null }, learning: null }),
    turnOver: async () => false,
    waitMs: 0,
    pollMs: 20,
  };
  await purgeRun(host, run);
  assert.notEqual((await store.runs.get(run)).purgedAt, null, "the run is purged while its read waits");
  release(new Map([[file, { status: "pending" }]]));
  const held = await reading;
  assert.deepEqual([held.result.final_answer, held.input], [answer, input], "the read served what it read before the purge");

  assert.deepEqual(forgetServed(store, run), [], "the read that the purge overtook kept none of the run's text");
  const after = JSON.stringify((await viewOverStore(store, run, { origin: "", serverSecrets: () => [] })) ?? null);
  assert.ok(!after.includes(answer) && !after.includes(input.content), `no read after the purge serves its answer or input: ${after}`);
});


/** `write` over agent `agentId`'s learning in the server's store (learn/rows.ts learningOf), as a run's look-back or its
 *  compile writes it (learn/commit.ts): its merge's save id. */
async function learned(store, agentId, write) {
  const done = await write(learningOf(store, agentId));
  assert.equal(done.ok, true, JSON.stringify(done));
  return done.commit;
}

/** What agent `agentId`'s learning rows hold, read whole (learningText), with its newest save's id. */
/** Agent `agentId`'s feedback lines, its corrections.md's lines that hold one. */
const linesOf = async (store, agentId) => ((await learningAt(store, agentId)).text("corrections.md") ?? "").split("\n").filter(Boolean);

const heldOf = async (store, agentId) => ({ main: (await store.learning.newest(agentId))?.save.id, text: await learningText(store, agentId) });

test("a run's purge removes what its agent's learning keeps of it (its feedback line from every version, its merge's diff, the line as a later merge's diff shows it), another run's kept, as the README says; its merge stays a save with no text; the agent's purge removes every learning row", { timeout: 120_000 }, async (t) => {
  const { api, store, halt } = await haltable(t);
  const [gone, kept] = await twoRuns(api, store);
  await halt();
  // Each run's look-back merged one feedback line (learn/commit.ts appendCorrection). The later merge's diff shows the
  // earlier line as context.
  const merge = await learned(store, "calc", (learning) => appendCorrection(learning, { runId: gone, text: "Say six times seven is 42." }));
  await learned(store, "calc", (learning) => appendCorrection(learning, { runId: kept, text: "Answer in words." }));
  assert.match(JSON.stringify(await runMergeOf(learningOf(store, "calc"), kept)), /six times seven/, "the later merge's diff shows the earlier line");
  const main = (await store.learning.newest("calc")).save.id;

  assert.equal((await api("DELETE", `/runs/${gone}`)).status, 204);
  assert.equal((await learningAt(store, "calc")).text("corrections.md"), "- Answer in words.\n", "its line leaves the learning, another run's stays");
  // The purge is the host's save (kind purged, no words) after the newest, which the log never shows.
  const after = (await store.learning.newest("calc")).save;
  assert.notEqual(after.id, main);
  assert.deepEqual(after.by, { host: "purged" }, "the purge is a save of its own: its line leaves every version");
  assert.doesNotMatch(await learningText(store, "calc"), /six times seven/, "no row of the agent's learning holds its line");
  assert.equal(await runMergeOf(learningOf(store, "calc"), gone), undefined, "its merge's diff is gone");
  assert.deepEqual((await store.learning.saveOf("calc", { id: merge }))?.by, { host: "purged" }, "its merge stays a save, the host's, with no text");
  const later = await runMergeOf(learningOf(store, "calc"), kept);
  assert.deepEqual(later.files.map(({ path }) => path), ["corrections.md"]);
  assert.match(later.files[0].patch, /^\+- Answer in words\.$/m, "the later merge's diff keeps its own line");
  assert.doesNotMatch(later.files[0].patch, /six times seven/, "the purged one gone from its context");

  assert.equal((await api("POST", "/agents/calc/archive")).status, 200);
  assert.equal((await api("DELETE", "/agents/calc")).status, 204);
  const nothing = async () => [await store.learning.newest("calc"), (await store.learning.saves("calc")).total, ...(await Promise.all(["promotion", "grade", "audit"].map((kind) => store.learning.records("calc", kind)))).map((records) => records.length)];
  assert.deepEqual(await nothing(), [undefined, 0, 0, 0, 0], "the agent's purge removes every learning row");
  assert.equal((await api("DELETE", `/runs/${gone}`)).status, 204);
  assert.deepEqual(await nothing(), [undefined, 0, 0, 0, 0], "a purged run's DELETE again makes no learning row");
});

test("a run's purge takes its own feedback line alone: another run's same line stays; a DELETE again changes nothing", { timeout: 120_000 }, async (t) => {
  const { api, store, halt } = await haltable(t);
  const [gone, kept] = await twoRuns(api, store);
  await halt();
  await learned(store, "calc", (learning) => appendCorrection(learning, { runId: kept, text: "Answer in words." }));
  await learned(store, "calc", (learning) => appendCorrection(learning, { runId: gone, text: "Answer in words." }));
  assert.deepEqual(await linesOf(store, "calc"), ["- Answer in words.", "- Answer in words."]);
  assert.equal((await api("DELETE", `/runs/${gone}`)).status, 204);
  assert.deepEqual(await linesOf(store, "calc"), ["- Answer in words."], "one of the two same lines leaves, the other run's stays");
  const after = await heldOf(store, "calc");

  assert.equal((await api("DELETE", `/runs/${gone}`)).status, 204);
  assert.deepEqual(await heldOf(store, "calc"), after, "a DELETE again changes no learning row");
});

test("a run's purge scrubs its text from its agent's learning rows: its workflow and its feedback line leave every version, its merges' diffs and the promotions of its workflows go, and the history reads (the log, a workflow's revisions, a champion read by its digest) serve none of its merges; a DELETE again changes nothing", { timeout: 180_000 }, async (t) => {
  const mark = `PURGE-MARK-${randomBytes(6).toString("hex")}`;
  const { api, store } = await serve(t, { learning: "on" });
  // The run: its input and its answer hold the marker (the faux model answers "On <the message>: done."), and so does its
  // owner's feedback, which its look-back merges as one line of corrections.md.
  const gone = (await startRun(api, "keeper", `What is ${mark}?`, { learning: true, instructions: "Answer the question." })).run_id;
  const done = await ended(api, gone);
  assert.ok(JSON.stringify(done.view).includes(mark), "its answer holds the marker");
  const graded = await api("PUT", `/runs/${gone}/grade`, { correct: false, label: `Never answer ${mark} again.` });
  assert.deepEqual([graded.status, graded.body.feedback], [200, "correction"], JSON.stringify(graded.body));
  const looked = await ended(api, gone);
  assert.equal(looked.view.learning?.state, "merged", JSON.stringify(looked.view.learning));
  // Another run's look-back merged its own feedback line after (its diff shows the purged run's line as context). A later
  // round of the purged run merged two workflows, its reason holding the marker; a later round of the other run revised
  // one of them, and no run the other ("solo", which the purge takes off the learning). Promotion records name the purged
  // run's revisions by their digests and its merge.
  const kept = await started(api, "keeper", "What is two and two?");
  await ended(api, kept);
  const keptGraded = await api("PUT", `/runs/${kept}/grade`, { correct: false, label: "Answer in whole numbers." });
  assert.deepEqual([keptGraded.status, keptGraded.body.feedback], [200, "correction"], JSON.stringify(keptGraded.body));
  assert.equal((await ended(api, kept)).view.learning?.state, "merged");
  const path = "workflows/answer/workflow.json";
  const readmeOf = (name, how = "") => ({ path: `workflows/${name}/README.md`, text: `---\nname: ${name}\ndescription: Answers a question${how}; use when asked\n---\n` });
  const v1 = JSON.stringify(answerFlow("Answer the question."));
  const v2 = JSON.stringify(answerFlow("Answer the question, in whole numbers."));
  const solo = JSON.stringify(answerFlow("Answer the question alone."));
  const merge = await learned(store, "keeper", (learning) => learningCommit(learning, { runId: gone, round: 7, reason: `It learned from ${mark}.`, files: [{ path, text: v1 }, readmeOf("answer"), { path: "workflows/solo/workflow.json", text: solo }, readmeOf("solo")] }));
  // Its own README.md too: a file given as the version before held it stays that version's writer's (the purged run's).
  await learned(store, "keeper", (learning) => learningCommit(learning, { runId: kept, round: 7, reason: "It answers in whole numbers.", files: [{ path, text: v2 }, readmeOf("answer", " in whole numbers")] }));
  const digestOf = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
  const [digest, soloDigest] = [digestOf(v1), digestOf(solo)];
  const record = (workflow, at) => ({ workflow, digest: at, at: new Date().toISOString(), decided: "promote", reason: "checked: promoted", commit: merge });
  await putPromotions(store, "keeper", [record("answer", digest), record("solo", soloDigest)]);
  const championOf = (read, workflow) => read.promotions.serving.find((line) => line.workflow === workflow)?.champion;

  const reads = async () => {
    const one = async (route) => {
      const res = await api("GET", `/agents/keeper/learning${route}`);
      assert.equal(res.status, 200, `${route}: ${JSON.stringify(res.body)}`);
      return res.body;
    };
    const diff = await api("GET", `/runs/${kept}/learning/diff`);
    assert.equal(diff.status, 200, JSON.stringify(diff.body));
    return { view: await one(""), log: await one("/log?limit=200"), revisions: await one("/workflows/answer/revisions"), promotions: await one("/promotions"), diff: diff.body };
  };
  const before = await reads();
  assert.ok((await learningAt(store, "keeper")).text("corrections.md").includes(mark), "the learning holds its feedback line");
  assert.ok(before.log.items.some(({ by }) => by.run === gone) && JSON.stringify(before.log).includes(mark), "the log serves its merges and their reasons");
  assert.deepEqual(before.revisions.revisions.map(({ commit }) => commit).slice(0, 1), [merge], "its revision is the workflow's first");
  assert.deepEqual([championOf(before, "answer")?.commit, championOf(before, "solo")?.commit], [merge, merge], "each champion is read at its merge");
  assert.ok(JSON.stringify(before.diff).includes(mark), "the other run's diff shows its line as context");
  // A page of the log read before the purge, newest first: the other run's revision, then the purged run's merge.
  const first = (await api("GET", "/agents/keeper/learning/log?limit=2")).body;
  assert.deepEqual(first.items.map(({ by }) => by.run), [kept, gone]);
  const main = (await store.learning.newest("keeper")).save.id;

  assert.equal((await api("DELETE", `/runs/${gone}`)).status, 204);
  // a. No row of the agent's learning holds the marker (every version of every item, every save, diff and record); the
  //    other run's line stays; the purge's own save, the host's with no words, is the newest.
  const scrubbed = await heldOf(store, "keeper");
  assert.ok(!scrubbed.text.includes(mark), "no learning row holds the marker");
  assert.notEqual(scrubbed.main, main);
  assert.deepEqual((await store.learning.newest("keeper")).save.by, { host: "purged" }, "the purge is a save of its own");
  const now = await learningAt(store, "keeper");
  assert.deepEqual(await linesOf(store, "keeper"), ["- Answer in whole numbers."]);
  // b. Its merges' diffs are gone, round 1's and round 7's.
  for (const round of [1, 7]) assert.equal(await runMergeOf(learningOf(store, "keeper"), gone, round), undefined, `its round ${round} merge's diff is gone`);
  purged(await api("GET", `/runs/${gone}/learning/diff`), "its diff route");
  // c. The history reads serve none of its merges (their ids, their reasons) and no marker: the log and the view's log
  //    leave them out, the workflow's revisions skip its merge, and no champion is named: its promotions went with it.
  const after = await reads();
  const said = JSON.stringify(after);
  assert.ok(!said.includes(mark), `no history read serves the marker: ${said}`);
  // Ids stay: the other run's diff keeps its parent's id (its base).
  const history = { view: after.view, log: after.log, revisions: after.revisions, champion: championOf(after, "answer"), solo: championOf(after, "solo") };
  for (const commit of [merge, looked.view.learning.merged]) {
    const naming = Object.entries(history).filter(([, read]) => JSON.stringify(read ?? null).includes(commit)).map(([key, read]) => `${key}: ${JSON.stringify(read)}`);
    assert.deepEqual(naming, [], `no history read names its merge ${commit}`);
  }
  assert.ok(after.log.items.some(({ by }) => by.run === kept), "another run's merge stays in the log");
  assert.deepEqual([after.revisions.revisions.length, after.revisions.total], [1, 1], "the workflow's one revision left is the other run's");
  const servingOf = (workflow) => after.promotions.serving.filter((line) => line.workflow === workflow).map((line) => ({ digest: line.digest, champion: line.champion }));
  assert.deepEqual(servingOf("answer"), [], "its revision is no champion: its promotion went with it, none serves, none is read");
  // The page after the one read before the purge starts where that one ended: the other run's look-back.
  const next = (await api("GET", `/agents/keeper/learning/log?limit=2&cursor=${first.next_cursor}`)).body;
  assert.deepEqual([next.items.map(({ by }) => by.run), next.next_cursor], [[kept], null], "the next page skips no change");
  // A workflow it was the last to change reads so too: the purge took it off the learning.
  assert.deepEqual(now.view.workflows.map(({ name }) => name), ["answer"]);
  assert.deepEqual(servingOf("solo"), [], "nor its workflow off the learning");

  // A DELETE again changes nothing.
  assert.equal((await api("DELETE", `/runs/${gone}`)).status, 204);
  assert.deepEqual(await heldOf(store, "keeper"), scrubbed, "a DELETE again changes no learning row");
});
