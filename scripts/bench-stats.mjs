#!/usr/bin/env node
// End-to-end benchmark for GET /v2/stats?from=<30d> against the real agentrun-serve
// process seeded with 200 agents and 5,000 runs.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const SERVE_CLI = path.join(REPO, "packages/serve/dist/cli.js");
const RUNS = 7;

const READY_MS = 60_000;

/** Starts the server and waits until it answers healthy. A server that exits first, or is not healthy within READY_MS,
 *  is stopped and the start fails with what it printed. */
async function startServer(dataDir) {
  const proc = spawn("node", [SERVE_CLI, "--data", dataDir, "--port", "0", "--no-runner"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  let failed = null;
  const onData = (d) => { logs += d.toString(); };
  proc.stdout.on("data", onData);
  proc.stderr.on("data", onData);
  proc.on("error", (error) => { failed = `could not start: ${error.message}`; });
  proc.on("exit", (code, signal) => { failed ??= `exited before it was ready (${signal ?? code})`; });

  const deadline = performance.now() + READY_MS;
  try {
    while (true) {
      if (failed) throw new Error(`Server ${failed}: ${logs}`);
      const left = deadline - performance.now();
      if (left <= 0) throw new Error(`Server not ready after ${READY_MS / 1000} s: ${logs}`);
      const url = logs.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (url) {
        const res = await fetch(`${url}/v2/health`, { signal: AbortSignal.timeout(Math.max(1, Math.ceil(left))) }).catch(() => null);
        await res?.arrayBuffer().catch(() => {});
        if (res?.status === 200) return { proc, url, token: fs.readFileSync(path.join(dataDir, ".token"), "utf8").trim() };
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  } catch (error) {
    await stopServer(proc);
    throw error;
  }
}

const STOP_MS = 10_000;

/** Stops the server: SIGTERM, then SIGKILL once STOP_MS pass, since a server still starting up holds the SIGTERM until
 *  its start ends. */
async function stopServer(proc) {
  if (proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((r) => proc.once("exit", r));
  proc.kill("SIGTERM");
  const force = setTimeout(() => proc.kill("SIGKILL"), STOP_MS);
  await exited;
  clearTimeout(force);
}

function seedStore(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, "store.sqlite"));
  db.exec("PRAGMA synchronous = OFF; PRAGMA journal_mode = WAL;");
  db.exec("BEGIN");

  const now = Date.now();
  const DAY = 86400_000;
  const insertAgent = db.prepare(
    "INSERT INTO agents (id, name, description, current_revision, created_at) VALUES (?, ?, ?, ?, ?)"
  );
  const insertRev = db.prepare(
    "INSERT INTO revisions (id, agent_id, kind, body, created_at) VALUES (?, ?, 'agentic', ?, ?)"
  );
  const insertRun = db.prepare(
    "INSERT INTO runs (id, agent_id, revision_id, state, cost_usd, metrics, summary, outcome, started_at, ended_at, list_mark, listing, list_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)"
  );

  const bodyJson = JSON.stringify({
    model: "anthropic/claude-sonnet-4-20250514",
    prompt: "You are a helpful operations agent.",
    tools: ["web_fetch"],
  });

  for (let a = 0; a < 200; a++) {
    const aid = `ag_${String(a).padStart(4, "0")}`;
    const rid = `rev_${String(a).padStart(4, "0")}`;
    const created = now - (200 - a) * 3600_000;
    insertAgent.run(aid, `Agent ${a}`, `Description for agent ${a}`, rid, created);
    insertRev.run(rid, aid, bodyJson, created);
  }

  const statuses = ["ended", "ended", "ended", "ended", "failed", "stopped"];
  for (let r = 0; r < 5000; r++) {
    const a = r % 200;
    const aid = `ag_${String(a).padStart(4, "0")}`;
    const revId = `rev_${String(a).padStart(4, "0")}`;
    const runId = `run_${String(r).padStart(5, "0")}`;
    const state = statuses[r % statuses.length];
    const outcome = state === "ended" ? "completed" : state === "stopped" ? "stopped" : null;
    const startedAt = now - Math.floor((r / 5000) * 29 * DAY);
    const endedAt = startedAt + 12_000 + (r % 60) * 1000;
    const cost = +((0.01 + (r % 50) * 0.005).toFixed(4));
    const metrics = JSON.stringify({ input: 1500 + (r % 1000), cacheRead: 200, cacheWrite: 0, output: 400 + (r % 300), requests: 3 });
    const listing = JSON.stringify({ status: state === "ended" ? "completed" : state, summary: `Completed task #${r}` });
    insertRun.run(runId, aid, revId, state, cost, metrics, `Completed task #${r}`, outcome, startedAt, endedAt, listing, state === "ended" ? "completed" : state);
  }

  db.exec("COMMIT");
  db.close();
  return now;
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentrun-bench-stats-"));
let srv;
try {
  // Initialize schema
  const initSrv = await startServer(dataDir);
  await stopServer(initSrv.proc);

  const now = seedStore(dataDir);
  srv = await startServer(dataDir);

  const from30d = new Date(now - 30 * 86400_000).toISOString();
  const url = `${srv.url}/v2/stats?from=${encodeURIComponent(from30d)}`;
  const headers = { Authorization: `Bearer ${srv.token}` };

  // Warmup
  const warm = await fetch(url, { headers });
  if (warm.status !== 200) throw new Error(`Warmup failed: ${warm.status}`);
  await warm.arrayBuffer();

  const times = [];
  let payloadBytes = 0;
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    const res = await fetch(url, { headers });
    const buf = Buffer.from(await res.arrayBuffer());
    const ms = performance.now() - t0;
    if (res.status !== 200) throw new Error(`Run ${i} failed: ${res.status}`);
    payloadBytes = buf.length;
    times.push(ms);
    console.error(`run ${i + 1}/${RUNS}: ${ms.toFixed(1)} ms (${payloadBytes} bytes)`);
  }

  const sorted = [...times].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  console.error(`min=${sorted[0].toFixed(1)}ms median=${median.toFixed(1)}ms max=${sorted[sorted.length - 1].toFixed(1)}ms`);
  console.log(median.toFixed(1));
} finally {
  if (srv) await stopServer(srv.proc);
  fs.rmSync(dataDir, { recursive: true, force: true });
}
