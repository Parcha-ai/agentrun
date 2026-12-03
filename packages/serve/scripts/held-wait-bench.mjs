#!/usr/bin/env node
// What runs held in their claims on their person cost a server that follows the run-change feed for its webhook
// (held-waits.ts): --held runs, each waiting on its question (ask_person) in a claim no runner renews, and a server
// with no runner beside it, so nothing else reads them. With --webhook a webhook is set (to a receiver in this process);
// without it none is. After --warm seconds it counts, for --seconds, the follower's renders (each run's view and its
// timeline, store-view.ts viewOverStore and timelineOverStore, counted by a loader hook that wraps the two in the build's
// own module) and the main thread's busy time (performance.eventLoopUtilization). --dist names the build to measure
// (another checkout's dist, to compare two builds on one store). On demand, never on a PR: nothing here fails on time.
// Run it from packages/serve after a build:
//   node scripts/held-wait-bench.mjs [--held 20] [--webhook] [--seconds 20] [--warm 3] [--dist dist] [--json]
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({ options: {
  held: { type: "string", default: "20" }, webhook: { type: "boolean", default: false }, seconds: { type: "string", default: "20" },
  warm: { type: "string", default: "3" }, dist: { type: "string", default: "dist" }, json: { type: "boolean", default: false },
  // A store a run of this script prepared (its --keep): measured again as it is, so two builds read the same runs.
  store: { type: "string" }, keep: { type: "string" },
} });
const HELD = Number(args.held);
const SECONDS = Number(args.seconds);
const WARM = Number(args.warm);
const DIST = resolve(args.dist);
const ASK_FIRST = new URL("../test/fixtures/faux-browse-ask-browse.mjs", import.meta.url).pathname;
const ASK_PERSON_WAITING = "Waiting for your reply";
const say = (line) => args.json || process.stderr.write(`${line}\n`);
const until = async (done, what, ms = 300_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
};
const client = (base, token) => async (method, path, body) => {
  const res = await fetch(`${base.replace(/\/v2\/?$/, "")}/v2${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
};

/** A store of HELD runs parked on their question by the CLI's server and runner (the faux model asks first), then each
 *  moved to running in a claim of a runner that is not there (its row's summary the question's, its claim an hour long):
 *  as a run waiting in its claim reads to the server's follower. */
async function prepare(data) {
  const child = spawn(process.execPath, [join(DIST, "cli.js"), "--data", data, "--port", "0", "--faux", ASK_FIRST], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += chunk));
  try {
    const base = await until(() => /AGENTRUN_BASE_URL=(\S+)/.exec(out)?.[1], "the CLI's banner", 120_000);
    const api = client(base, readFileSync(join(data, ".token"), "utf8").trim());
    const made = await api("POST", "/agents", { definition: { id: "asker", name: "asker", instructions: "Ask first.", tools: ["ask_person"] } });
    if (made.status !== 201) throw new Error(`agent: ${made.status} ${JSON.stringify(made.body)}`);
    const ids = [];
    for (let i = 0; i < HELD; i++) {
      const started = await api("POST", "/agents/asker/runs", { input: { content: `Ask first. (${i})` } });
      if (started.status !== 202) throw new Error(`run: ${started.status} ${JSON.stringify(started.body)}`);
      ids.push(started.body.run_id);
    }
    await until(async () => {
      for (const id of ids) if ((await api("GET", `/runs/${id}`)).body?.status !== "input_required") return false;
      return true;
    }, `${HELD} runs parked on their question`);
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    const db = new DatabaseSync(join(data, "store.sqlite"));
    try {
      const held = db.prepare("UPDATE runs SET state = 'running', runner = 'bench-holder', claimed_until = ?, summary = ? WHERE id = ? AND state = 'parked'");
      for (const id of ids) if (held.run(Date.now() + 3_600_000, ASK_PERSON_WAITING, id).changes !== 1) throw new Error(`${id} was not parked`);
    } finally {
      db.close();
    }
    return ids;
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

let data;
let ids;
if (args.store) {
  data = mkdtempSync(join(tmpdir(), "held-wait-bench-"));
  cpSync(args.store, data, { recursive: true });
  ids = JSON.parse(readFileSync(join(args.store, "bench-runs.json"), "utf8"));
} else {
  data = mkdtempSync(join(tmpdir(), "held-wait-bench-"));
  say(`preparing ${HELD} held runs in ${data}`);
  ids = await prepare(data);
  if (args.keep) {
    cpSync(data, args.keep, { recursive: true });
    await import("node:fs").then(({ writeFileSync }) => writeFileSync(join(args.keep, "bench-runs.json"), JSON.stringify(ids)));
  }
}

// The renders, counted in the build's own store-view.js: each of the two functions wrapped by a counter of the same name.
globalThis.heldWaitBench = { view: 0, timeline: 0 };
const hook = `
export async function load(url, context, next) {
  const loaded = await next(url, context);
  if (!url.endsWith("/store-view.js") || !url.startsWith(${JSON.stringify(pathToFileURL(DIST).href)})) return loaded;
  let source = String(loaded.source);
  for (const [name, key] of [["viewOverStore", "view"], ["timelineOverStore", "timeline"]]) {
    const at = "export async function " + name + "(";
    if (!source.includes(at)) throw new Error(name + " is not in " + url);
    source = source.replace(at, "export async function " + name + "(...a) { globalThis.heldWaitBench." + key + "++; return " + name + "$counted(...a); }\\nasync function " + name + "$counted(");
  }
  return { ...loaded, source };
}`;
register(`data:text/javascript,${encodeURIComponent(hook)}`);
const { startServe } = await import(pathToFileURL(join(DIST, "server.js")).href);

const got = [];
const receiver = createServer((req, res) => { const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => { try { got.push(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { /* not a message */ } res.writeHead(200).end(); }); });
await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
const server = await startServe({ data, port: 0, webhookPrivateTargets: true, drainTimeout: "5s" });
try {
  const api = client(server.baseUrl, server.token);
  const one = await api("GET", `/runs/${ids[0]}`);
  if (one.body?.status !== "input_required") throw new Error(`a held run reads ${one.body?.status}, not input_required`);
  if (args.webhook) {
    const set = await api("PUT", "/settings/webhook", { url: `http://127.0.0.1:${receiver.address().port}/hook` });
    if (set.status !== 201) throw new Error(`webhook: ${set.status} ${JSON.stringify(set.body)}`);
  }
  await new Promise((r) => setTimeout(r, WARM * 1000));
  const before = { ...globalThis.heldWaitBench };
  const elu = performance.eventLoopUtilization();
  await new Promise((r) => setTimeout(r, SECONDS * 1000));
  const used = performance.eventLoopUtilization(elu);
  const view = globalThis.heldWaitBench.view - before.view;
  const timeline = globalThis.heldWaitBench.timeline - before.timeline;
  const result = {
    dist: args.dist, held: HELD, webhook: args.webhook, seconds: SECONDS,
    renders: view + timeline, renders_per_s: +((view + timeline) / SECONDS).toFixed(2),
    view_per_run_per_s: +(view / SECONDS / HELD).toFixed(3), timeline_per_run_per_s: +(timeline / SECONDS / HELD).toFixed(3),
    busy_ms_per_s: +(used.active / SECONDS).toFixed(1), utilization: +used.utilization.toFixed(4),
    needs_input_told: new Set(got.filter((m) => m.type === "run.needs_input").map((m) => m.data.run_id)).size,
  };
  if (args.webhook) {
    const told = new Set(got.map((m) => m.data?.run_id));
    result.not_told = await Promise.all(ids.filter((id) => !told.has(id)).map(async (id) => ({ id, ...(await api("GET", `/runs/${id}`)).body })).map((p) => p.then(({ id, status, state, pending }) => ({ id, status, state, pending }))));
    result.other_messages = got.filter((m) => m.type !== "run.needs_input").map((m) => m.type);
  }
  if (args.json) process.stdout.write(`${JSON.stringify(result)}\n`);
  else for (const [key, value] of Object.entries(result)) process.stdout.write(`${key.padEnd(24)} ${value}\n`);
} finally {
  await server.close();
  receiver.close();
  rmSync(data, { recursive: true, force: true });
}
