#!/usr/bin/env node
// The server's load test: one or more builds of this package under the same data and the same requests, each in a fresh
// copy of one Postgres database. See README.md. On demand only: nothing runs it on a pull request or a release, and
// nothing here fails on time. It exits 1 only when a cell could not be measured.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, loadavg, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const number = (value) => ({ type: "string", default: String(value) });
const { values: args } = parseArgs({ options: {
  arm: { type: "string", multiple: true }, rounds: number(3), seconds: number(300), load: number(1), warm: number(20), out: { type: "string" }, pg: { type: "string" }, profile: { type: "boolean", default: false },
  ended: number(1000), big: number(5), "big-working": number(1), "big-mib": number(20), working: number(4), busy: number(1), calls: number(20), "busy-calls": number(2000), "result-bytes": number(4000),
  "every-ms": number(2000), "busy-every-ms": number(250), "timeout-ms": number(60_000), polled: number(0), "polled-every-ms": number(1000), only: { type: "string", multiple: true },
  "polled-hold-ms": number(0), sweep: { type: "boolean", default: false }, "sweep-list-refused": { type: "boolean", default: false }, env: { type: "string", multiple: true },
} });
const n = (name) => {
  const value = Number(args[name]);
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} is a number of 0 or more, not ${args[name]}`);
  return value;
};
const arms = (args.arm ?? [`this=${join(here, "..")}`]).map((arm) => {
  const at = arm.indexOf("=");
  const dir = resolve(arm.slice(at + 1));
  if (at < 1 || !existsSync(join(dir, "dist/cli.js"))) throw new Error(`--arm is NAME=DIR, DIR a built @parcha/agentrun-serve package (with dist/cli.js): ${arm}`);
  return { name: arm.slice(0, at), dir, version: JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version, env: {} };
});
// --env NAME:KEY=VALUE: a variable the server of arm NAME starts with (AGENTRUN_SHED=0, a bound), so one build can be two arms.
for (const given of args.env ?? []) {
  const [, name, key, value] = /^([^:]+):([A-Z][A-Z0-9_]*)=(.*)$/.exec(given) ?? [];
  const arm = arms.find((one) => one.name === name);
  if (!arm) throw new Error(`--env is NAME:KEY=VALUE, NAME an arm's: ${given}`);
  arm.env[key] = value;
}
const SCHEMA = "agentrun_load";
const data = { schema: SCHEMA, ended: n("ended"), big: n("big"), bigWorking: n("big-working"), bigBytes: n("big-mib") * 1024 * 1024, working: n("working"), busy: n("busy"), calls: n("calls"), busyCalls: n("busy-calls"), resultBytes: n("result-bytes"), everyMs: n("every-ms"), busyEveryMs: n("busy-every-ms") };
const SECONDS = n("seconds");
const TIMEOUT_MS = n("timeout-ms");
const out = resolve(args.out ?? mkdtempSync(join(tmpdir(), "agentrun-load-")));
mkdirSync(out, { recursive: true });
const say = (line) => process.stderr.write(`${line}\n`);
const id = (kind, at) => `load-${kind}-${String(at).padStart(5, "0")}`;
const range = (count) => Array.from({ length: count }, (_, i) => i + 1);

/** The ended runs polled, and the person they are polled for. */
const polledRuns = range(Math.min(n("polled"), data.ended)).map((at) => id("ended", data.ended + 1 - at));
const POLLER = { "agentrun-caller": "user:load-poller" };
/** --polled-hold-ms: each read of a polled run the server answers holds its loop that long (probe.mjs). */
const HOLD_MS = n("polled-hold-ms");
const holdPath = `^/v2/runs/(${polledRuns.join("|")})(/|\\?|$)`;
/** The working runs a host's sweep looks after (--sweep). */
const sweptRuns = [...range(data.working).map((at) => id("working", at)), ...range(data.bigWorking).map((at) => id("bigworking", at)), ...range(data.busy).map((at) => id("busy", at))];
const SWEEP_ROUTES = ["sweep, list", "sweep, run read"];

/** The requests of a cell, each sent every `every` ms (--load times as often) whether or not the last was answered, as
 *  separate clients send them: about 4 a second in all with the default data. */
const requests = [
  ...[...range(data.working).map((at) => id("working", at)), ...range(data.busy).map((at) => id("busy", at))].flatMap((run) => [
    { route: "run, working", path: `/runs/${run}`, every: 5_000 },
    { route: "timeline, working", path: `/runs/${run}/timeline`, every: 5_000 },
  ]),
  ...range(data.bigWorking).map((at) => id("bigworking", at)).flatMap((run) => [
    { route: "run, working, big result", path: `/runs/${run}`, every: 5_000 },
    { route: "timeline, working, big result", path: `/runs/${run}/timeline`, every: 5_000 },
  ]),
  ...range(Math.min(3, data.ended)).map((at) => ({ route: "run, ended", path: `/runs/${id("ended", at)}`, every: 5_000 })),
  ...range(Math.min(1, data.big)).map((at) => ({ route: "run, ended, big result", path: `/runs/${id("big", at)}`, every: 10_000 })),
  // A client that never stops polling runs long over: their view, timeline and usage in turn, as one person a host serves
  // (AgentRun-Caller), so a server that bounds each caller's reads bounds these together.
  ...polledRuns.flatMap((run) => [
    { route: "run, polled", path: `/runs/${run}`, every: n("polled-every-ms"), headers: POLLER },
    { route: "timeline, polled", path: `/runs/${run}/timeline`, every: n("polled-every-ms"), headers: POLLER },
    { route: "usage, polled", path: `/runs/${run}/usage`, every: n("polled-every-ms"), headers: POLLER },
  ]),
  { route: "list, working", path: "/runs?status=working", every: 5_000 },
  { route: "list", path: "/runs", every: 10_000 },
  { route: "agent", path: "/agents/load-agent", every: 2_000 },
  { route: "capabilities", path: "/capabilities", every: 2_000 },
  { route: "prices", path: "/settings/prices", every: 5_000 },
  { route: "launch", method: "POST", path: "/agents/load-agent/runs", body: { input: { content: "Research the widget market." } }, every: 10_000 },
].filter((request) => !args.only || args.only.includes(request.route)).map((request) => ({ ...request, every: request.every / n("load") }));
if (!n("load")) throw new Error("--load is more than 0");
if (!requests.length && !args.sweep) throw new Error("--only names no route of the test");
if (HOLD_MS && !polledRuns.length) throw new Error("--polled-hold-ms holds the polled runs' reads: give --polled");

const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : undefined);
/** Resolves with a child's first message `is` accepts; rejects when the child ends first. */
const messageOf = (child, is, what) => new Promise((done, fail) => {
  const ended = (code) => fail(new Error(`${what}: the process ended first (${code})`));
  const heard = (message) => is(message) && (child.off("exit", ended), child.off("message", heard), done(message));
  child.on("message", heard).once("exit", ended);
});
/** The processes this run started that have not ended. */
const children = new Set();
const tracked = (child) => (children.add(child), child.once("exit", () => children.delete(child)));
const exited = (child) => (child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((done) => child.once("exit", done)));
async function stop(child) {
  if (!child) return;
  child.kill("SIGTERM");
  const late = setTimeout(() => child.kill("SIGKILL"), 20_000);
  await exited(child);
  clearTimeout(late);
}

/** The database server: --pg's, or a Postgres 16 container of 2 CPUs that this run starts and removes. */
async function postgres() {
  if (args.pg) return { url: args.pg, close: () => undefined };
  const name = `agentrun-load-${process.pid}`;
  const password = randomBytes(12).toString("hex");
  const docker = (...words) => execFileSync("docker", words, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, POSTGRES_PASSWORD: password } }).trim();
  docker("run", "-d", "--rm", "--name", name, "--cpus", "2", "--shm-size", "256m", "-e", "POSTGRES_PASSWORD", "-p", "127.0.0.1::5432", "postgres:16-alpine", "-c", "max_connections=100");
  const close = () => void docker("rm", "-f", "-v", name);
  try {
    const url = `postgres://postgres:${password}@${docker("port", name, "5432/tcp").split("\n")[0]}/postgres`;
    for (let tries = 0; ; tries++) {
      try {
        await sql(url, "SELECT 1");
        return { url, close };
      } catch (error) {
        if (tries > 60) throw error;
        await sleep(500);
      }
    }
  } catch (error) {
    close();
    throw error;
  }
}
async function sql(url, ...statements) {
  const { default: pg } = await import(createRequire(join(arms[0].dir, "package.json")).resolve("pg"));
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}
const database = (url, name) => Object.assign(new URL(url), { pathname: `/${name}` }).href;
const storeProcess = (action, arm, url) => tracked(spawn(process.execPath, ["--experimental-import-meta-resolve", join(here, "store.mjs"), action, arm.dir, JSON.stringify(data)], { stdio: ["ignore", "inherit", "inherit", "ipc"], env: { ...process.env, AGENTRUN_STORE_URL: url } }));

/** Sends the cell's requests for SECONDS. Each is timed from when it was due, so a server that answers nothing for a
 *  while is charged for every request that waited, and one not answered within TIMEOUT_MS counts as that long. */
async function load(base, token) {
  const seen = [];
  const open = new Set();
  const from = performance.now() + 100;
  const until = from + SECONDS * 1_000;
  // The sweep runs beside the requests, from the window's start.
  if (args.sweep) open.add(sweep(base, token, from, until, seen));
  await Promise.all(requests.map(async (request, at) => {
    for (let due = from + (request.every * at) / requests.length; due < until; due += request.every) {
      await sleep(Math.max(0, due - performance.now()));
      const sent = fetch(`${base}${request.path}`, {
        method: request.method ?? "GET", signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { authorization: `Bearer ${token}`, ...request.headers, ...(request.body ? { "content-type": "application/json" } : {}) }, ...(request.body ? { body: JSON.stringify(request.body) } : {}),
      }).then(async (res) => (await res.arrayBuffer(), res.status)).catch((error) => (error.name === "TimeoutError" ? "timeout" : "failed"))
        .then((status) => void seen.push({ route: request.route, at: Math.round(due - from), ms: Math.round((performance.now() - due) * 10) / 10, status }))
        .finally(() => open.delete(sent));
      open.add(sent);
    }
  }));
  // The window ends here for the server's figures; the answers still due are waited for after it.
  await sleep(Math.max(0, until - performance.now()));
  return { seen, rest: () => Promise.all(open) };
}

/** A host's sweep of the runs under way (--sweep): every SWEEP_EVERY_MS after the last
 *  pass ended, one light list of the working runs (`view=light`), waited on up to SWEEP_TIMEOUT_MS. A list the server
 *  could not answer (no answer in time, a 429 or a 5xx) makes an overloaded pass: each run is read on its own only when
 *  its last read is SWEEP_READ_EVERY_MS old, and only within SWEEP_READS_MS of the pass's start. With
 *  --sweep-list-refused every list counts as failed and is not sent, so that path is what each pass does. Each request is
 *  sent once: the host's own retries are not modelled. */
const SWEEP_EVERY_MS = 5_000;
const SWEEP_TIMEOUT_MS = 30_000;
const SWEEP_READ_EVERY_MS = 60_000;
const SWEEP_READS_MS = 10_000;
async function sweep(base, token, from, until, seen) {
  const lastRead = new Map();
  const get = async (route, path) => {
    const sent = performance.now();
    const status = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(SWEEP_TIMEOUT_MS) })
      .then(async (res) => (await res.arrayBuffer(), res.status)).catch((error) => (error.name === "TimeoutError" ? "timeout" : "failed"));
    seen.push({ route, at: Math.round(sent - from), ms: Math.round((performance.now() - sent) * 10) / 10, status });
    return status;
  };
  await sleep(Math.max(0, from - performance.now()));
  while (performance.now() < until) {
    const start = performance.now();
    const listed = args["sweep-list-refused"] ? "refused" : await get("sweep, list", "/runs?status=working&view=light&limit=100");
    if (typeof listed !== "number" || listed === 429 || listed >= 500) {
      for (const run of [...sweptRuns].sort((a, b) => (lastRead.get(a) ?? -Infinity) - (lastRead.get(b) ?? -Infinity))) {
        const now = performance.now();
        if (now >= start + SWEEP_READS_MS || now >= until) break;
        if (now - (lastRead.get(run) ?? -Infinity) < SWEEP_READ_EVERY_MS) continue;
        lastRead.set(run, now);
        await get("sweep, run read", `/runs/${run}`);
      }
    }
    await sleep(SWEEP_EVERY_MS);
  }
}

/** How many commits the writer has made so far. Throws when it has ended: a cell with fewer commits is no comparison. */
async function committed(writer, label) {
  if (!writer.connected) throw new Error(`${label}: the writer ended early`);
  const answer = messageOf(writer, (message) => message.commits !== undefined, `${label}: the writer`);
  writer.send("count");
  return (await answer).commits;
}

async function cell(pg, arm, round) {
  const label = `${round}-${arm.name}`;
  const name = `load_cell_${process.pid}`;
  const url = database(pg.url, name);
  const home = mkdtempSync(join(tmpdir(), "agentrun-load-cell-"));
  const token = randomBytes(24).toString("hex");
  let server, writer;
  await sql(pg.url, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`, `CREATE DATABASE ${name} TEMPLATE load_seed`);
  try {
    let printed = "";
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|HOME|LANG|TMPDIR|TZ)$/.test(key)));
    server = tracked(spawn(process.execPath, ["--import", join(here, "probe.mjs"), join(arm.dir, "dist/cli.js"), "--data", home, "--port", "0", "--no-runner", "--faux", join(here, "faux.mjs")], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: { ...env, ...arm.env, AGENTRUN_STORE_URL: url, AGENTRUN_STORE_SCHEMA: SCHEMA, AGENTRUN_TOKEN: token, AGENTRUN_TELEMETRY: "0", ...(HOLD_MS ? { LOAD_HOLD_MS: String(HOLD_MS), LOAD_HOLD_PATH: holdPath } : {}) },
    }));
    for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => {
      if (printed.length < 100_000) printed += chunk;
      appendFileSync(join(out, `${label}.log`), chunk);
    });
    let base;
    for (const end = Date.now() + 180_000; !(base = /AGENTRUN_BASE_URL=(\S+)/.exec(printed)?.[1]); await sleep(100)) {
      if (Date.now() > end || server.exitCode !== null) throw new Error(`${label}: the server did not start:\n${printed.slice(-2_000)}`);
    }
    base = `${base.replace(/\/(v2\/?)?$/, "")}/v2`;
    writer = storeProcess("write", arm, url);
    await messageOf(writer, (message) => message.ready, `${label}: the writer`);
    await sleep(n("warm") * 1_000);
    const hostLoad = loadavg()[0];
    const probing = messageOf(server, (message) => message.probe === "started", `${label}: the server`);
    server.send({ probe: "start", ...(args.profile ? { profile: join(out, `${label}.cpuprofile`) } : {}) });
    await probing;
    const commitsBefore = await committed(writer, label);
    const { seen, rest } = await load(base, token);
    const commits = (await committed(writer, label)) - commitsBefore;
    const stopped = messageOf(server, (message) => message.probe === "stopped", `${label}: the server`);
    server.send({ probe: "stop" });
    const { figures } = await stopped;
    await rest();
    const result = { arm: arm.name, version: arm.version, round, host_load: [hostLoad, loadavg()[0]], commits, server: figures, requests: seen };
    writeFileSync(join(out, `${label}.json`), JSON.stringify(result));
    return result;
  } finally {
    await stop(writer);
    await stop(server);
    rmSync(home, { recursive: true, force: true });
    await sql(pg.url, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  }
}

const ms = (value) => (value === undefined ? "-" : value >= 100 ? String(Math.round(value)) : value.toFixed(1));
const median = (values) => quantile([...values].sort((a, b) => a - b), 0.5);
/** The report: per route, the median over the rounds of each round's p50 and p95, and every request not answered 2xx. */
function report(cells) {
  const of = (arm) => cells.filter((one) => one.arm === arm.name);
  const row = (name, value) => `| ${name} | ${arms.map((arm) => value(of(arm))).join(" | ")} |`;
  const routes = [...new Set([...requests.map((request) => request.route), ...(args.sweep ? SWEEP_ROUTES : [])])];
  const timed = (one, route) => one.requests.filter((request) => request.route === route);
  const at = (one, route, q) => quantile(timed(one, route).map((request) => request.ms).sort((a, b) => a - b), q);
  const bad = (request) => typeof request.status !== "number" || (request.status >= 300 && request.status !== 503);
  const refused = (request) => request.status === 503;
  const heldOver = (one, bound) => one.server.holds.filter((held) => held >= bound);
  const spread = (values, show = ms) => (values.length > 1 ? `${show(median(values))} (${show(Math.min(...values))} to ${show(Math.max(...values))})` : show(values[0]));
  return [
    `| p50 / p95 ms | ${arms.map((arm) => `${arm.name} (${arm.version})`).join(" | ")} |`, `|---|${arms.map(() => "---|").join("")}`,
    ...routes.map((route) => row(route, (ones) => {
      const all = ones.flatMap((one) => timed(one, route));
      const failed = all.filter(bad).length;
      const shed = all.filter(refused).length;
      return `${ms(median(ones.map((one) => at(one, route, 0.5))))} / ${ms(median(ones.map((one) => at(one, route, 0.95))))}${shed ? `, ${shed} of ${all.length} refused (503)` : ""}${failed ? `, ${failed} failed` : ""}`;
    })),
    ...(requests.some((request) => request.route === "launch") ? [row("**launches answered 2xx within 1 s**", (ones) => {
      const launches = ones.flatMap((one) => timed(one, "launch"));
      return `${launches.filter((request) => typeof request.status === "number" && request.status < 300 && request.ms < 1_000).length} of ${launches.length}; longest ${ms(Math.max(0, ...launches.map((request) => request.ms)))} ms`;
    })] : []),
    ...(HOLD_MS ? [row(`reads that held the loop ${HOLD_MS} ms`, (ones) => spread(ones.map((one) => one.server.held_reads ?? 0), String))] : []),
    row("**longest loop hold, ms**", (ones) => spread(ones.map((one) => Math.max(0, ...one.server.holds)))),
    row("**holds of 200 ms or more, per minute**", (ones) => spread(ones.map((one) => (heldOver(one, 200).length * 60) / one.server.seconds))),
    row("**share of time in holds of 200 ms or more**", (ones) => spread(ones.map((one) => heldOver(one, 200).reduce((a, b) => a + b, 0) / 10 / one.server.seconds), (value) => `${value.toFixed(1)}%`)),
    row("server CPU, cores", (ones) => spread(ones.map((one) => one.server.cpu_s / one.server.seconds), (value) => value.toFixed(2))),
    row("server CPU, ms per request", (ones) => spread(ones.map((one) => (one.server.cpu_s * 1_000) / one.requests.length))),
    row("server peak heap, MiB", (ones) => spread(ones.map((one) => one.server.peak_heap_mib))),
    row("server peak memory, MiB", (ones) => spread(ones.map((one) => one.server.peak_rss_mib))),
    row("commits to working runs", (ones) => spread(ones.map((one) => one.commits))),
    row("host load average at the start", (ones) => spread(ones.map((one) => one.host_load[0]))),
  ].join("\n");
}

const pg = await postgres();
// Stopped early, it leaves no database and no server behind.
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
  for (const child of children) child.kill("SIGKILL");
  pg.close();
  process.exit(130);
});
try {
  say(`results in ${out}; ${cpus().length} CPUs, load ${loadavg()[0].toFixed(1)}`);
  await sql(pg.url, "DROP DATABASE IF EXISTS load_seed WITH (FORCE)", "CREATE DATABASE load_seed");
  say(`seeding with ${arms[0].name} (${arms[0].version})`);
  const seed = storeProcess("seed", arms[0], database(pg.url, "load_seed"));
  await exited(seed);
  if (seed.exitCode !== 0) throw new Error(`the seed failed (${seed.exitCode})`);
  const cells = [];
  for (const round of range(n("rounds"))) {
    // Every other round runs the arms backwards, so a host that slows down over the test favours neither.
    for (const arm of round % 2 ? arms : [...arms].reverse()) {
      say(`round ${round}: ${arm.name}`);
      cells.push(await cell(pg, arm, round));
    }
  }
  const text = `${report(cells)}\n`;
  writeFileSync(join(out, "report.md"), text);
  writeFileSync(join(out, "options.json"), JSON.stringify({ args, arms: arms.map(({ name, version }) => ({ name, version })), node: process.version, cpus: cpus().length }, null, 2));
  process.stdout.write(text);
} finally {
  pg.close();
}
