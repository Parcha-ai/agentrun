#!/usr/bin/env node
// What the runs' lister (run-listing.ts) costs the server's process while many runs work at once: a store of --runs
// working runs (each claimed by a runner, its journal begun with --entries entries), each committing one more entry about
// every --every ms (jittered), for --seconds of wall time, with the server's lister running its own passes beside them.
// It prints the lister's passes and listing builds per second, the main thread's busy share (event-loop utilization) and
// CPU time, the event loop's delay (p50, p99, max), and how stale a working run's listing got (from its first commit not
// yet listed to the build that listed it: p50, p99, max), and how many listings were behind at a time (sampled every 250
// ms: what a runs list filtered by status would build before answering). Then it stops the commits, lets the lister settle, and checks
// that every listing is current and equal to one built afresh from the run's view. Last, a restart: --held ended runs whose
// learning holds a workflow for the owner's OK and --failed failed runs, a first start over them, then a second start with
// the same keys and learning, timed to the end of its first settled pass with the rows it marked behind.
// On demand, never on a PR: nothing here fails on time. Run it from packages/serve after a build:
//   node scripts/lister-bench.mjs [--runs 50] [--every 5000] [--seconds 30] [--entries 200] [--held 100] [--failed 500] [--json]
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";

const { values: args } = parseArgs({ options: { runs: { type: "string", default: "50" }, every: { type: "string", default: "5000" }, seconds: { type: "string", default: "30" }, entries: { type: "string", default: "200" }, held: { type: "string", default: "100" }, failed: { type: "string", default: "500" }, "list-every": { type: "string", default: "2000" }, "pass-ms": { type: "string" }, json: { type: "boolean", default: false } } });
const RUNS = Number(args.runs);
const EVERY = Number(args.every);
const SECONDS = Number(args.seconds);
const ENTRIES = Number(args.entries);
const HELD = Number(args.held);
const FAILED = Number(args.failed);
const LIST_EVERY = Number(args["list-every"]);
const PASS = args["pass-ms"] === undefined ? {} : { passMs: Number(args["pass-ms"]) };
const { createLister } = await import("../dist/run-listing.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { listingOverStore } = await import("../dist/store-view.js");

const FLOW = "workflows/file-ticket/workflow.json";
const PENDING = new Map([[FLOW, { status: "pending" }]]);
const deps = { origin: "http://127.0.0.1:7340", serverSecrets: () => [], sealKey: Buffer.alloc(32, 7), keyEnv: () => ({ PATH: "/usr/bin" }), statuses: async () => PENDING };
const words = (n, seed) => Array.from({ length: n }, (_, i) => ["widget", "part", "supplier", "price", "report", "market", "filing", "review"][(i * 7 + seed) % 8]).join(" ");
const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0);
const round = (n, places = 1) => Math.round(n * 10 ** places) / 10 ** places;

/** A run of agent-1 claimed by a runner, its journal begun with `entries` entries (a user line, then tool calls and their
 *  results). Its claim and journal. */
async function begin(store, id, entries) {
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Research the widget market." }, title: `Widget research ${id}`, place: { mode: "runner" } } });
  const claim = await store.claim(id, "runner-a", { leaseMs: 3_600_000 });
  const journal = store.journal(claim);
  const entry = async (kind, model) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ ...model, timestamp: 0 }] } });
  const writes = [{ type: "conversation", value: { id: 1 } }, await entry("pi.user", { role: "user", content: "Research the widget market." })];
  for (let n = 1; writes.length < entries; n++) {
    writes.push(await entry("pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: `c${n}`, name: "web_search", arguments: { query: `widgets ${n}` } }] }));
    writes.push(await entry("pi.tool-result", { role: "toolResult", toolCallId: `c${n}`, toolName: "web_search", content: [{ type: "text", text: words(120, n) }], isError: false }));
  }
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  return { claim, journal, entry, n: entries };
}

/** `store` with the lister's passes (each starts with a read at offset 0) and listing writes counted. */
function counted(store, onWrite) {
  const seen = { passes: 0, writes: 0 };
  const runs = new Proxy(store.runs, {
    get: (target, key) => {
      if (key === "behind") return (options) => ((options.offset ?? 0) === 0 && seen.passes++, target.behind(options));
      if (key === "putListing") return async (id, mark, listing) => {
        const done = await target.putListing(id, mark, listing);
        if (done) (seen.writes++, onWrite?.(id, mark));
        return done;
      };
      return typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key);
    },
  });
  return { store: new Proxy(store, { get: (target, key) => (key === "runs" ? runs : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key)) }), seen };
}

async function working(dir) {
  const store = await openSqliteStore({ file: join(dir, "working.sqlite"), role: "server" });
  try {
    await store.agents.create({ id: "agent-1", name: "agent-1" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
    const runs = [];
    for (let i = 0; i < RUNS; i++) runs.push({ id: `run-${String(i).padStart(3, "0")}`, ...(await begin(store, `run-${String(i).padStart(3, "0")}`, ENTRIES)) });
    // The lister of a server that started before these runs: their first builds are not part of the window.
    const first = createLister(store, () => deps, { idleMs: Infinity });
    await first.settled();
    await first.stop();

    /** Each run's first commit since its listing was last current (ms), and the lag of each build that listed it. */
    const pending = new Map();
    const lags = [];
    const { store: watched, seen } = counted(store, async (id, mark) => {
      const since = pending.get(id);
      if (since === undefined) return;
      if ((await store.runs.listMark(id)) === mark) (lags.push(performance.now() - since), pending.delete(id));
    });
    const lister = createLister(watched, () => deps, PASS);
    const delay = monitorEventLoopDelay({ resolution: 5 });
    let commits = 0;
    let stopping = false;
    const writers = runs.map((run) => (async () => {
      // Each run's commits spread across the period, so they do not all land at once.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * EVERY));
      while (!stopping) {
        const at = performance.now();
        await commitWrites(run.journal, [await run.entry("pi.assistant", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: words(40, run.n++) }] })], BACKGROUND_CONTEXT);
        commits++;
        if (!pending.has(run.id)) pending.set(run.id, at);
        await new Promise((resolve) => setTimeout(resolve, EVERY * (0.8 + Math.random() * 0.4)));
      }
    })());
    const elu = performance.eventLoopUtilization();
    const cpu = process.cpuUsage();
    const t0 = performance.now();
    delay.enable();
    lister.start();
    // Every 250 ms, how many working runs' listings are behind: what a runs list filtered by status made then would build
    // before answering (server.ts runsPage).
    const behindAt = [];
    const sampler = setInterval(() => void store.runs.behind({ limit: RUNS + 10 }).then((rows) => behindAt.push(rows.length)), 250);
    // Every --list-every ms, a runs list filtered by status as the server makes one: each working run whose listing is
    // behind built first, through the lister (server.ts runsPage, listNow), one list at a time.
    const lists = { count: 0, builds: 0, ms: [] };
    let listing = false;
    const poller = LIST_EVERY > 0 ? setInterval(async () => {
      if (listing) return;
      listing = true;
      const t = performance.now();
      for (const { id, mark } of await store.runs.behind({ limit: RUNS + 10 })) if ((await lister.build(id, mark, deps)).written) lists.builds++;
      lists.ms.push(performance.now() - t);
      lists.count++;
      listing = false;
    }, LIST_EVERY) : undefined;
    await new Promise((resolve) => setTimeout(resolve, SECONDS * 1000));
    clearInterval(sampler);
    clearInterval(poller);
    while (listing) await new Promise((resolve) => setTimeout(resolve, 10));
    const wall = (performance.now() - t0) / 1000;
    delay.disable();
    const used = process.cpuUsage(cpu);
    const busy = performance.eventLoopUtilization(elu);
    const window = { passes: seen.passes, writes: seen.writes - lists.builds };
    stopping = true;
    await Promise.all(writers);
    await lister.stop();

    // Settled: every listing current, and each one what a build from the run's view makes now.
    const final = createLister(store, () => deps, { idleMs: Infinity, minMs: 0 });
    await final.settled();
    await final.stop();
    const behind = (await store.runs.behind({ limit: RUNS + 10 })).length;
    let differ = 0;
    for (const read of await store.runs.listings(runs.map((run) => run.id))) {
      const fresh = await listingOverStore(store, read.id, deps);
      if (JSON.stringify(read.listing.item) !== JSON.stringify(fresh.item)) differ++;
    }
    const sorted = lags.sort((a, b) => a - b);
    return {
      runs: RUNS, commits, seconds: round(wall),
      passes_per_s: round(window.passes / wall), builds_per_s: round(window.writes / wall), commits_per_s: round(commits / wall),
      busy_pct: round(busy.utilization * 100), cpu_ms_per_s: round((used.user + used.system) / 1000 / wall),
      loop_delay_ms: { p50: round(delay.percentile(50) / 1e6), p99: round(delay.percentile(99) / 1e6), max: round(delay.max / 1e6) },
      stale_ms: { p50: Math.round(quantile(sorted, 0.5)), p99: Math.round(quantile(sorted, 0.99)), max: Math.round(sorted.at(-1) ?? 0), listed: sorted.length },
      lists: { every_ms: LIST_EVERY, count: lists.count, builds_per_s: round(lists.builds / wall), ms_p50: Math.round(quantile(lists.ms.sort((a, b) => a - b), 0.5)), ms_max: Math.round(lists.ms.at(-1) ?? 0) },
      builds_total_per_s: round(seen.writes / wall),
      behind_runs: { mean: round(behindAt.reduce((a, b) => a + b, 0) / Math.max(1, behindAt.length)), p99: quantile(behindAt.sort((a, b) => a - b), 0.99) },
      settled: { behind, differ },
    };
  } finally {
    await store.close();
  }
}

async function restart(dir) {
  const store = await openSqliteStore({ file: join(dir, "restart.sqlite"), role: "server" });
  try {
    await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "File the ticket.", learning: true } });
    const kept = { state: "merged", merged: "a".repeat(40), detail: "Waiting for your OK: workflow file-ticket.", workflows: [{ file: FLOW, name: "file-ticket", pending: true }] };
    for (let i = 0; i < HELD + FAILED; i++) {
      const id = `${i < HELD ? "held" : "failed"}-${i}`;
      const { claim } = await begin(store, id, 20);
      if (i < HELD) await store.runs.update(claim, { state: "ended" }, { also: [{ table: "learning_proposals", row: { turn: {}, proposal: kept } }] });
      else await store.runs.update(claim, { state: "failed", outcome: null, summary: "The model provider refused the request: 401" });
    }
    const startOnce = async () => {
      let said;
      const { store: watched, seen } = counted(store);
      const t0 = performance.now();
      const lister = createLister(watched, () => deps, { idleMs: Infinity, relisted: (fields) => (said = fields) });
      await lister.settled();
      const ms = performance.now() - t0;
      await lister.stop();
      return { ms: Math.round(ms), marked: said?.marked, keyed: said?.keyed, builds: seen.writes };
    };
    const first = await startOnce();
    const second = await startOnce();
    return { held: HELD, failed: FAILED, first, second };
  } finally {
    await store.close();
  }
}

const dir = mkdtempSync(join(tmpdir(), "lister-bench-"));
try {
  const result = { working: await working(dir), restart: await restart(dir) };
  if (args.json) console.log(JSON.stringify(result));
  else console.log(JSON.stringify(result, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
