#!/usr/bin/env node
// What a host's poll of the working runs costs an API-only server on Postgres: GET /runs?status=working (full) against
// GET /runs?status=working&view=light, in turns on the same data: full, light, full, --rounds times. The server runs in a
// process of its own; this one seeds --runs working runs (--entries entries each, the first with one --big-mb tool result),
// then keeps committing to each every --every ms, as runners do, and polls every --poll ms for --seconds a phase.
// It prints, per phase: the polls, the run views built and the run journals read per poll, the route's p50, p95 and
// max, and the server's longest event-loop hold. --lister off stops the server's own
// listing passes, so every view built and every hold is the route's; with it on, the passes' builds count too.
// On demand, never on a PR. From packages/serve after a build, with a database (npm run test:pg:up):
//   AGENTRUN_TEST_PG_URL=postgres://... node scripts/runs-light-bench.mjs [--runs 8] [--entries 3000] [--big-mb 20] [--lister on|off] [--json <file>]
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const TOKEN = "bench-token-0123456789abcdef0123456789abcdef";
const round = (n) => Math.round(n * 10) / 10;

if (process.env.RUNS_LIGHT_BENCH_SERVER) await serverMain();
else await main();

/** The server's process: an API-only server, its views built and loop holds told on each message. */
async function serverMain() {
  const { startServe } = await import("../dist/index.js");
  const { openStore } = await import("../dist/store/index.js");
  const seen = { journals: 0, builds: 0 };
  const server = await startServe({
    data: process.env.BENCH_DATA, port: 0, apiOnly: true, tokens: [{ id: "bench", token: TOKEN }],
    ...(process.env.BENCH_LISTER === "off" ? { listerIdleMs: Infinity } : {}),
    openStore: async (options) => {
      const store = await openStore(options);
      // Each listing built is put once, written or not; each view reads its run's journal in a snapshot of its own.
      const put = store.runs.putListing.bind(store.runs);
      store.runs.putListing = (...args) => (seen.builds++, put(...args));
      const snapshot = store.snapshot.bind(store);
      store.snapshot = (read, ...rest) => snapshot((inside) => read(new Proxy(inside, { get: (target, key) => (key === "readJournal" ? (...args) => (seen.journals++, target.readJournal(...args)) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) })), ...rest);
      return store;
    },
  });
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  process.on("message", async (what) => {
    if (what === "stop") return void (await server.close(), process.exit(0));
    if (what === "settle") return void (await server.listingSettled(), process.send({ settled: true }));
    process.send({ ...seen, holdMs: delay.max / 1e6 });
    Object.assign(seen, { journals: 0, builds: 0 });
    delay.reset();
  });
  process.send({ url: server.url });
}

async function main() {
  const { values: args } = parseArgs({ options: { runs: { type: "string", default: "8" }, entries: { type: "string", default: "3000" }, "big-mb": { type: "string", default: "20" }, every: { type: "string", default: "1000" }, poll: { type: "string", default: "1000" }, seconds: { type: "string", default: "20" }, rounds: { type: "string", default: "3" }, lister: { type: "string", default: "on" }, json: { type: "string" } } });
  const n = Object.fromEntries(["runs", "entries", "big-mb", "every", "poll", "seconds", "rounds"].map((key) => [key, Number(args[key])]));
  const url = process.env.AGENTRUN_TEST_PG_URL;
  if (!url) throw new Error("AGENTRUN_TEST_PG_URL names the Postgres to run on");
  const { default: pg } = await import("pg");
  const { openStore } = await import("../dist/store/index.js");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const schema = `runs_light_bench_${process.pid}`;
  const data = mkdtempSync(join(tmpdir(), "runs-light-bench-"));
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const env = { ...process.env, AGENTRUN_STORE_URL: url, AGENTRUN_STORE_SCHEMA: schema, AGENTRUN_HOME: data };
  const child = fork(fileURLToPath(import.meta.url), [], { env: { ...env, RUNS_LIGHT_BENCH_SERVER: "1", BENCH_DATA: data, BENCH_LISTER: args.lister }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const told = () => new Promise((resolve, reject) => {
    const exited = (code) => reject(new Error(`the server exited ${code}`));
    child.once("exit", exited);
    child.once("message", (message) => { child.off("exit", exited); resolve(message); });
  });
  const ask = (what) => { const answer = told(); child.send(what); return answer; };
  let store;
  try {
    const { url: base } = await told();
    Object.assign(process.env, { AGENTRUN_STORE_URL: url, AGENTRUN_STORE_SCHEMA: schema });
    store = await openStore({ data, role: "runner" });
    await store.agents.create({ id: "bench", name: "bench" }, { id: "rev-bench", kind: "agentic", body: { instructions: "Answer." } });
    const text = (size, seed) => `${seed} `.repeat(Math.ceil(size / (String(seed).length + 1))).slice(0, size);
    const runs = [];
    for (let r = 0; r < n.runs; r++) {
      const id = `run-${r}`;
      await store.runs.create({ id, agentId: "bench", revisionId: "rev-bench" }, { body: { input: { content: "Research widgets." }, place: { mode: "runner" } } });
      const claim = await store.claim(id, "bench-runner", { leaseMs: 3_600_000 });
      const journal = store.journal(claim);
      const entry = async (kind, model) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ ...model, timestamp: 0 }] } });
      let calls = 0;
      const call = async (size = 1_500) => {
        const c = `c${++calls}`;
        return [await entry("pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: c, name: "web_search", arguments: { query: `widgets ${c}` } }] }), await entry("pi.tool-result", { role: "toolResult", toolCallId: c, toolName: "web_search", content: [{ type: "text", text: text(size, c) }], isError: false })];
      };
      await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, await entry("pi.user", { role: "user", content: "Research widgets." })], BACKGROUND_CONTEXT);
      for (let at = 0; at < n.entries; at += 200) {
        const writes = [];
        for (let i = 0; i < 100; i++) writes.push(...(await call(r === 0 && at === 0 && i === 0 ? n["big-mb"] * 1_048_576 : undefined)));
        await commitWrites(journal, writes, BACKGROUND_CONTEXT);
      }
      runs.push(async () => commitWrites(journal, await call(), BACKGROUND_CONTEXT));
    }
    await ask("settle");
    let stopping = false;
    const writers = runs.map(async (commit, i) => {
      await new Promise((resolve) => setTimeout(resolve, (i * n.every) / runs.length));
      while (!stopping) (await commit(), await new Promise((resolve) => setTimeout(resolve, n.every)));
    });
    const phases = [];
    for (let at = 1; at <= n.rounds; at++) {
      for (const view of ["full", "light", "full"]) {
        await ask("read");
        const ms = [];
        const listed = new Set();
        for (const end = performance.now() + n.seconds * 1000; performance.now() < end; ) {
          const start = performance.now();
          const res = await fetch(`${base}/v2/runs?status=working&limit=100${view === "light" ? "&view=light" : ""}`, { headers: { authorization: `Bearer ${TOKEN}` } });
          const body = await res.json();
          if (res.status !== 200) throw new Error(JSON.stringify(body));
          ms.push(performance.now() - start);
          listed.add((view === "light" ? body.working : body.runs).length);
          await new Promise((resolve) => setTimeout(resolve, Math.max(0, n.poll - (performance.now() - start))));
        }
        const { journals, builds, holdMs } = await ask("read");
        const sorted = ms.toSorted((a, b) => a - b);
        const q = (p) => round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]);
        phases.push({ round: at, view, polls: ms.length, listed: [...listed], view_builds_per_poll: round(builds / ms.length), journal_reads_per_poll: round(journals / ms.length), p50_ms: q(0.5), p95_ms: q(0.95), max_ms: q(1), longest_hold_ms: round(holdMs), ms: ms.map(round) });
        const { ms: _, ...shown } = phases.at(-1);
        console.log(JSON.stringify(shown));
      }
    }
    stopping = true;
    await Promise.all(writers);
    if (args.json) writeFileSync(args.json, `${JSON.stringify({ node: process.version, lister: args.lister, ...n, phases }, null, 2)}\n`);
  } finally {
    await store?.close();
    child.removeAllListeners("exit");
    const gone = new Promise((resolve) => child.once("exit", resolve));
    if (child.connected) (child.send("stop"), await gone);
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    rmSync(data, { recursive: true, force: true });
  }
}
