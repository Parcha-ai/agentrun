// The runner started as its own process through the server's launcher: `agentrun-serve runner --data D [--loops N]`, the
// same bin and Node as the server, its secrets over the launcher's pipe. Each case spawns the launcher as a real child
// (no test runner context in its environment) and drives it by its own lines, never a sleep:
//   - one ready line once it can claim: `Runner <name> ready: store sqlite schema v<N>, <N> loops`, then its memory
//     budget on a line of its own: `Runner <name> memory: <N> MiB for runs, each weighed by its harness; memory.oom.group <0|1|unknown>`; before them,
//     what its cgroup allows (an `event=runner_cgroup` line, runner/cgroup-report.ts);
//   - exit 2 on bad arguments (runnerArgs' words), 3 on a store the server has not set up or has yet to upgrade, 0 on
//     SIGTERM after closing;
//   - each option also as `--option=value` (the bin hands a data directory that starts with "-" as `--data=<dir>`), an
//     empty value refused in words;
//   - AGENTRUN_RUNNER_NAME names it, in its lines and in the runs it claims;
//   - SIGTERM hands a held run back at once, for another runner to claim;
//   - `--check` passes while its heartbeat file (runner-<name>.alive under --data) is younger than twice its renew
//     interval, and fails in words when it is not;
//   - a runner-placed run's agent under the started runner has no bash (no computer mounts its folder, which is one of
//     this server's own): bash is not offered, and a model's call of it (`env`) answers that it is not available, so
//     nothing of the runner's environment reaches the model: the store URL with its password (the real test Postgres's,
//     with AGENTRUN_TEST_PG_URL; on SQLite another AGENTRUN_STORE_* value), the seal key, the server's token and API key,
//     the model key. A shell in a computer runs on the fixed environment (runner-secret-edge.test.mjs);
//   - the runner's strip itself, where its output goes: the run environment it hands its loops (runEnv: a claimed run's
//     model route and computer read it in the runner's own process), and the environment a claimed run's host tools are
//     handed (claim-secrets.ts over runEnv, as the dispatch builds each claim's ToolHost.env), each with none of the
//     runner's own secrets by name or by value, read or listed. A CLI harness's process (codex, claude-agent, opencode)
//     is spawned on its own allowlist (PATH, LANG, TZ and the harness's own names), never on the run environment, so
//     there is nothing of runEnv's in it to pin.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dockerHost } from "./docker-host-fake.mjs";
import { migrate, migrationsIn, openPostgresStore, openSqliteStore, PgConnection } from "../dist/store/index.js";
import { STORE_FILE } from "../dist/store/sqlite/store.js";
import { until } from "./runner-support.mjs";
import { dropSchema, freshSchema, onPostgres, PG_URL, postgresOnly } from "./store-target.mjs";

const { fakeAnthropic } = await import("@parcha/agentrun-harness-claude/testing");
const main = await import("../dist/runner/main.js");
const { SCHEMA_VERSION } = await import("../dist/store/schema.js");
const { hostMemory, runsMemoryMib } = await import("../dist/host.js");
const { cgroupFields, cgroupReport } = await import("../dist/runner/cgroup-report.js");
const { oomGroup } = await import("../dist/runner/memory-pressure.js");

const LAUNCHER = fileURLToPath(new URL("../launcher/agentrun-serve", import.meta.url));
const MODEL = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
const READY = /^Runner (\S+) ready: store sqlite schema v(\d+), (\d+) loops$/;
const SEAL = Buffer.alloc(32, 5).toString("base64");
/** The ready line of a runner on `kind`'s store. */
const READY_ON = (kind) => new RegExp(`^Runner (\\S+) ready: store ${kind} schema v(\\d+), (\\d+) loops$`);
/** Values planted where the runner holds secrets: none may reach a run's own process. The store's own (its URL with its
 *  password) are planted per store by storePlant: a store URL is the live store to a runner, never a dummy. */
const PLANT = {
  AGENTRUN_TOKEN: `planted-token-${"t1".repeat(10)}`,
  AGENTRUN_API_KEY: `planted-apikey-${"a1".repeat(10)}`,
  ANTHROPIC_API_KEY: `planted-model-${"k1".repeat(10)}`,
};
/** The names of the runner's planted secrets (PLANT, the store's own `plant` from storePlant, and the seal key) whose
 *  value is in `text`. */
const plantedIn = (text, plant = {}) => [...Object.entries(PLANT), ...Object.entries(plant), ["AGENTRUN_SEAL_KEY", SEAL]].filter(([, value]) => text.includes(value)).map(([name]) => name);

/** The runner processes each test started, by test: every one is ended (SIGKILL, its exit awaited) before any of the
 *  test's scratch directories goes. A test's after-hooks run in the order they were added, and a directory is made before
 *  the runners that write in it, so its hook would otherwise remove it under a live runner (ENOTEMPTY). */
const children = new WeakMap();

/** `child` (its `exited` the promise of its exit) ended with test `t`: before its scratch directories go, and at its end. */
function endsWithTest(t, child, exited) {
  const end = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  };
  if (!children.has(t)) children.set(t, new Set());
  children.get(t).add(end);
  t.after(end);
}

function scratch(t, name) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), name));
  t.after(async () => {
    await Promise.all([...(children.get(t) ?? [])].map((end) => end()));
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** A data directory the server set up (`dir`, a new scratch one by default): agent-1 (pi, granted bash) and `runs`
 *  queued, each launched on pi with MODEL. */
async function serverData(t, runs = [], dir = scratch(t, "agentrun-runner-start-")) {
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["bash"] } });
  for (const id of runs) await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Go." }, title: id, place: { mode: "runner" }, harness: "pi", model: MODEL } });
  await server.close();
  return dir;
}

/** The store of a rule-5 case (a runner's secrets reach none of its runs or computers) and the secrets the runner holds
 *  for it, set up by the server: agent-1 with `agent` as its body and `runs` ([id, title, place]) queued on pi with MODEL.
 *  On Postgres (AGENTRUN_TEST_PG_URL): the real test store's URL, its password in it, and a schema of the case's own, which
 *  the runner opens (a store URL is the live store to a runner, never a dummy). On SQLite, the data directory's store and
 *  no store URL (it would switch the store): the schema name, and a password-bearing value under another name the runner
 *  keeps to itself (AGENTRUN_STORE_*), so its strip is still pinned. `open()`: the store as a runner opens it, to read
 *  its rows. One builder for both rule-5 cases. */
async function storePlant(t, { agent = { instructions: "Answer.", tools: ["bash"] }, runs = [] } = {}) {
  const dir = scratch(t, "agentrun-runner-start-");
  const setUp = async (server) => {
    await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: agent });
    for (const [id, title, place] of runs) await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Go." }, title, place, harness: "pi", model: MODEL } });
    await server.close();
  };
  if (!onPostgres) {
    await setUp(await openSqliteStore({ dataDir: dir, role: "server" }));
    const plant = { AGENTRUN_STORE_SCHEMA: "planted_schema", AGENTRUN_STORE_PASSWORD: `postgres://runner:${"plantedstorepass"}@db.invalid:5432/agentrun` };
    return { dir, kind: "sqlite", plant, open: () => openSqliteStore({ dataDir: dir, role: "runner" }) };
  }
  const schema = await freshSchema();
  t.after(() => dropSchema(schema));
  await setUp(await openPostgresStore({ url: PG_URL, schema, role: "server" }));
  const plant = { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema };
  return { dir, kind: "postgres", plant, open: () => openPostgresStore({ url: PG_URL, schema, role: "runner" }) };
}

/** The launcher started as `agentrun-serve runner ...args`, its environment built whole (no NODE_TEST_CONTEXT from this
 *  test runner), in `cwd` (this process's by default): its lines on stdout and stderr, and its exit. */
/** A runner child's environment: no test runner context, a config home of its own. */
function runnerEnv(t, extra = {}) {
  const config = scratch(t, "agentrun-runner-config-");
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: config,
    XDG_CONFIG_HOME: config,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    AGENTRUN_SEAL_KEY: SEAL,
    ...extra,
  };
}

function runnerChild(t, args, extra = {}, { cwd } = {}) {
  const env = runnerEnv(t, extra);
  const child = spawn("sh", [LAUNCHER, "runner", ...args], { env, stdio: ["ignore", "pipe", "pipe"], ...(cwd ? { cwd } : {}) });
  const out = [];
  const err = [];
  let notify = () => {};
  createInterface({ input: child.stdout }).on("line", (line) => (out.push(line), notify()));
  createInterface({ input: child.stderr }).on("line", (line) => (err.push(line), notify()));
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  endsWithTest(t, child, exited);
  /** The first stdout line matching `pattern`, within `ms`. */
  const line = (pattern, ms = 30_000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no line ${pattern} within ${ms} ms: ${JSON.stringify({ out, err })}`)), ms);
    const look = () => {
      const found = out.find((one) => pattern.test(one));
      if (found) {
        clearTimeout(timer);
        notify = () => {};
        resolve(found);
      }
    };
    notify = look;
    look();
    exited.then(() => look());
  });
  return { child, out, err, exited, line };
}

test("bad arguments: the runner exits 2 in runnerArgs' words, and claims nothing", async (t) => {
  const none = runnerChild(t, []);
  assert.deepEqual(await none.exited, { code: 2, signal: null });
  assert.match(none.err.join("\n"), /a runner needs its data directory: --data D/);
  const loops = runnerChild(t, ["--data", "/nowhere", "--loops", "0"]);
  assert.deepEqual(await loops.exited, { code: 2, signal: null });
  assert.match(loops.err.join("\n"), /--loops is a whole number of runs above zero, not "0"/);
});

test("Archil settings in the runner's environment that are not whole: the runner exits 2 in words naming what is missing, and claims nothing", async (t) => {
  const child = runnerChild(t, ["--data", scratch(t, "agentrun-runner-archil-")], { AGENTRUN_ARCHIL_REGION: "eu-test-9" });
  assert.deepEqual(await child.exited, { code: 2, signal: null });
  assert.match(child.err.join("\n"), /AGENTRUN_ARCHIL_S3_URL is needed for the region eu-test-9/);
});

test("the equals form: `runner --data=-odd-dir --loops=2 --name=runner-eq` opens that data directory (a name that starts with a dash) under those loops and that name", async (t) => {
  const parent = scratch(t, "agentrun-runner-eq-");
  const dir = join(parent, "-odd-dir");
  mkdirSync(dir);
  await serverData(t, [], dir);
  const child = runnerChild(t, ["--data=-odd-dir", "--loops=2", "--name=runner-eq"], {}, { cwd: parent });
  // Ready only on the store the server set up there: an unset directory exits 3, an argument not taken exits 2.
  const first = await Promise.race([child.line(READY), child.exited.then((exit) => ({ exit }))]);
  assert.equal(typeof first, "string", `the runner said it was ready, not ${JSON.stringify({ first, err: child.err })}`);
  assert.deepEqual(first.match(READY).slice(1), ["runner-eq", String(SCHEMA_VERSION), "2"]);
  child.child.kill("SIGTERM");
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

test("the equals form with nothing after it: `runner --data=` is refused, exit 2, in words", async (t) => {
  const child = runnerChild(t, ["--data="]);
  assert.deepEqual(await child.exited, { code: 2, signal: null });
  assert.match(child.err.join("\n"), /--data needs a value/);
});

test("a data directory the server has not set up: the runner exits 3, saying so", async (t) => {
  const dir = scratch(t, "agentrun-runner-unset-");
  const child = runnerChild(t, ["--data", dir]);
  assert.deepEqual(await child.exited, { code: 3, signal: null });
  assert.match(child.err.join("\n"), /not set up yet: start the server on this data directory first/);
});

test("a store its server has yet to upgrade: the runner exits 3 on SQLite and on Postgres alike, saying to start the server first", async (t) => {
  // SQLite: the server's store, set back one schema version (the server upgrades it at its next start).
  const dir = await serverData(t);
  const db = new DatabaseSync(join(dir, STORE_FILE));
  db.prepare("UPDATE store_meta SET schema_version = ?").run(SCHEMA_VERSION - 1);
  db.close();
  const starts = [["sqlite", runnerChild(t, ["--data", dir])]];
  if (onPostgres) {
    // Postgres: every migration but this build's last, as the earlier release's server left the schema.
    const schema = await freshSchema();
    t.after(() => dropSchema(schema));
    const connection = await PgConnection.open({ url: PG_URL, schema });
    try {
      await connection.withClient((c) => migrate(c, schema, 0, migrationsIn().slice(0, -1)));
    } finally {
      await connection.close();
    }
    starts.push(["postgres", runnerChild(t, ["--data", scratch(t, "agentrun-runner-pg-")], { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema })]);
  }
  for (const [kind, child] of starts) {
    assert.deepEqual({ kind, exit: await child.exited }, { kind, exit: { code: 3, signal: null } }, child.err.join("\n"));
    assert.match(child.err.join("\n"), /start the server first, which upgrades the store in place, then the runner/);
  }
});

test("a store a later server moved past this runner while it ran: it stops claiming, hands its runs back and exits 3, saying why", { timeout: 60_000 }, async (t) => {
  const dir = await serverData(t);
  const child = runnerChild(t, ["--data", dir], { AGENTRUN_RUNNER_NAME: "runner-floor" });
  await child.line(READY);
  // A later release's server upgraded the file: on SQLite a runner opens only its own version, so its floor is the version.
  // The running runner writes the same file (its presence, its claims' polls): this write waits its turn, as a server's would.
  const db = new DatabaseSync(join(dir, STORE_FILE), { timeout: 10_000 });
  db.prepare("UPDATE store_meta SET schema_version = ?").run(SCHEMA_VERSION + 1);
  db.close();
  // Read again soon after the store says its file changed (Store.watchSchema), idle as it is; at its next renewal
  // (every 10 s) at the latest.
  assert.deepEqual(await child.exited, { code: 3, signal: null }, child.err.join("\n"));
  assert.match(child.err.join("\n"), new RegExp(`Runner runner-floor stops claiming and hands its runs back: the store is at schema version ${SCHEMA_VERSION + 1}, and its runner floor rose to ${SCHEMA_VERSION + 1}, above the version this runner \\(agentrun [^)]+\\) knows \\(${SCHEMA_VERSION}\\)`));
});

test("on the server's store the runner says what its cgroup allows, that it is ready in one line, then its memory budget in another, claims nothing with nothing queued, and SIGTERM closes it with exit 0", async (t) => {
  const dir = await serverData(t);
  const child = runnerChild(t, ["--data", dir, "--loops", "3"], { AGENTRUN_RUNNER_NAME: "runner-solo" });
  const ready = (await child.line(READY)).match(READY);
  assert.deepEqual(ready.slice(1), ["runner-solo", String(SCHEMA_VERSION), "3"]);
  // What its runs may hold: this host's memory (its container's limit, where it has one; the child shares this process's
  // cgroup) less the server's own, as memory-claim.ts budgets it. The line after the ready line, never in it.
  const memory = await child.line(/^Runner runner-solo memory: /);
  // And whether its container's OOM kill takes every process in it at once (memory.oom.group): the child's cgroup is this
  // process's.
  const group = oomGroup();
  assert.equal(memory, `Runner runner-solo memory: ${runsMemoryMib(hostMemory())} MiB for runs, each weighed by its harness; memory.oom.group ${group === undefined ? "unknown" : group ? 1 : 0}`);
  assert.equal(child.out.indexOf(memory), child.out.findIndex((line) => READY.test(line)) + 1, "right after the ready line");
  // What its cgroup allows, said once before the ready line: the child shares this process's cgroup, so the same facts.
  const said = child.out.filter((line) => / event=runner_cgroup /.test(line));
  assert.equal(said.length, 1, child.out.join("\n"));
  const fields = Object.entries({ runner: "runner-solo", ...cgroupFields(cgroupReport()) }).map(([key, value]) => `${key}=${value}`).join(" ");
  assert.ok(said[0].endsWith(` event=runner_cgroup ${fields}`), `${said[0]} ends with ${fields}`);
  assert.ok(child.out.indexOf(said[0]) < child.out.indexOf(memory) - 1, "before the ready line");
  child.child.kill("SIGTERM");
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

test("with its stdout a regular file (its other lines then queued, line-out.ts), what its cgroup allows is still written before the ready line", async (t) => {
  const dir = await serverData(t);
  const file = join(scratch(t, "agentrun-runner-out-"), "out.log");
  const fd = openSync(file, "w");
  const child = spawn("sh", [LAUNCHER, "runner", "--data", dir], { env: runnerEnv(t, { AGENTRUN_RUNNER_NAME: "runner-file" }), stdio: ["ignore", fd, "pipe"] });
  closeSync(fd);
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  endsWithTest(t, child, exited);
  const lines = () => readFileSync(file, "utf8").split("\n");
  await until(() => lines().some((line) => READY.test(line)), "the ready line", 30_000);
  const out = lines();
  const said = out.findIndex((line) => / event=runner_cgroup runner=runner-file /.test(line));
  assert.ok(said >= 0 && said < out.findIndex((line) => READY.test(line)), out.join("\n"));
  child.kill("SIGTERM");
  assert.deepEqual(await exited, { code: 0, signal: null });
});

test("two runners on one store claim under their own names; SIGTERM hands the held run back at once, and a third runner claims it", async (t) => {
  const fake = await fakeAnthropic({ reply: () => ({ hold: new Promise(() => {}), then: { text: "never" } }) });
  t.after(() => fake.close());
  const dir = await serverData(t, ["run-1", "run-2"]);
  const model = { ANTHROPIC_BASE_URL: fake.url, ANTHROPIC_API_KEY: PLANT.ANTHROPIC_API_KEY };
  const read = async () => {
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    try {
      return { "run-1": (await store.runs.get("run-1")).runner, "run-2": (await store.runs.get("run-2")).runner };
    } finally {
      await store.close();
    }
  };
  // No drain: its turn never ends, so a drain would only wait out its bound before the same hand-back.
  const a = runnerChild(t, ["--data", dir, "--loops", "1", "--drain-timeout", "0s"], { ...model, AGENTRUN_RUNNER_NAME: "runner-a" });
  await a.line(READY);
  await until(async () => Object.values(await read()).includes("runner-a"), "runner-a holds a run", 30_000);
  const b = runnerChild(t, ["--data", dir, "--loops", "1"], { ...model, AGENTRUN_RUNNER_NAME: "runner-b" });
  await b.line(READY);
  await until(async () => new Set(Object.values(await read())).size === 2 && !Object.values(await read()).includes(null), "each runner holds one run", 30_000);
  const held = await read();
  assert.deepEqual(new Set(Object.values(held)), new Set(["runner-a", "runner-b"]), `each run claimed under its runner's name: ${JSON.stringify(held)}`);
  const ofA = Object.keys(held).find((id) => held[id] === "runner-a");
  a.child.kill("SIGTERM");
  assert.deepEqual(await a.exited, { code: 0, signal: null }, "runner-a closed on SIGTERM");
  // Its stop says the signal, the one run it drains and its --drain-timeout, once, as the server's stop does.
  assert.deepEqual(a.err.filter((line) => line.includes(": stopping")), ["agentrun-serve runner: SIGTERM: stopping, draining 1 run for up to 0 s"], JSON.stringify(a.err));
  assert.equal((await read())[ofA], null, "its run was handed back as it closed, not left to its lease");
  const c = runnerChild(t, ["--data", dir, "--loops", "1"], { ...model, AGENTRUN_RUNNER_NAME: "runner-c" });
  await c.line(READY);
  await until(async () => (await read())[ofA] === "runner-c", "runner-c claims the run runner-a handed back", 30_000);
});

test("--check: a running runner's heartbeat passes; a name that never ran fails in words", async (t) => {
  const dir = await serverData(t);
  const child = runnerChild(t, ["--data", dir], { AGENTRUN_RUNNER_NAME: "runner-beat" });
  await child.line(READY);
  const alive = runnerChild(t, ["--check", "--data", dir, "--name", "runner-beat"]);
  assert.deepEqual(await alive.exited, { code: 0, signal: null }, JSON.stringify(alive.err));
  const never = runnerChild(t, ["--check", "--data", dir, "--name", "runner-never"]);
  assert.equal((await never.exited).code, 1);
  assert.match(never.err.join("\n"), /runner-never has no heartbeat/);
});

test("a SIGTERM during the runner's start (it already claims runs) is its own stop: it closes once the start is done and exits 0, never ended by the signal itself", { timeout: 60_000 }, async (t) => {
  // One run queued, so the runner holds a claim when the stop comes. Its model request is held open and never answered,
  // so the run can't end on its own before the stop hands it back: with no model to reach, it failed at its first request,
  // sometimes before the signal landed, and the runner had no run to drain.
  const fake = await fakeAnthropic({ reply: () => ({ hold: new Promise(() => {}), then: { text: "never" } }) });
  t.after(() => fake.close());
  const dir = await serverData(t, ["run-held"]);
  // A child that runs runnerMain with a start hook: once the runner holds the run, before its stop handlers take over, it
  // sends itself SIGTERM and waits for the signal to land (a listener of its own hears it beside the runner's), no longer.
  // Ended by the signal, the child never says its code.
  const script = [
    `const { runnerMain } = await import(${JSON.stringify(new URL("../dist/runner/main.js", import.meta.url).href)});`,
    `const held = async (process) => { for (let i = 0; i < 1000 && process.runner.held().length === 0; i++) await new Promise((r) => setTimeout(r, 10)); console.log("held " + process.runner.held().map((c) => c.runId).join(",")); };`,
    `const code = await runnerMain(["--data", ${JSON.stringify(dir)}, "--name", "runner-early", "--drain-timeout", "2s"], process.env, { started: async (started) => { await held(started); await new Promise((r) => { process.once("SIGTERM", r); process.kill(process.pid, "SIGTERM"); }); } });`,
    `console.log("exit " + code);`,
    `process.exit(code);`,
  ].join("\n");
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: scratch(t, "agentrun-runner-config-"), TMPDIR: process.env.TMPDIR ?? tmpdir(), AGENTRUN_SEAL_KEY: SEAL, ANTHROPIC_BASE_URL: fake.url, ANTHROPIC_API_KEY: PLANT.ANTHROPIC_API_KEY };
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exiting = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  // A child a regression keeps alive is ended with the test, its pipes closed.
  endsWithTest(t, child, exiting);
  const out = [];
  const err = [];
  createInterface({ input: child.stdout }).on("line", (line) => out.push(line));
  createInterface({ input: child.stderr }).on("line", (line) => err.push(line));
  const exited = await exiting;
  assert.deepEqual(exited, { code: 0, signal: null }, `closed by its own stop, not ended by the signal: ${JSON.stringify(out)}`);
  assert.ok(out.includes("held run-held"), `it held the run when the stop came: ${JSON.stringify(out)}`);
  assert.ok(out.includes("Runner runner-early stopping: a stop came during its start"), JSON.stringify(out));
  assert.ok(!out.some((line) => READY.test(line)), "never said ready: it was stopping");
  // The kept signal is said once, by name, with the run it held and its bound, as a stop after the start says it.
  assert.deepEqual(err.filter((line) => line.includes(": stopping")), ["agentrun-serve runner: SIGTERM: stopping, draining 1 run for up to 2 s"], JSON.stringify(err));
  // Its close handed the run back: no runner holds it.
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  try {
    const row = await store.runs.get("run-held");
    assert.equal(row.runner, null, `the run is handed back: ${JSON.stringify({ state: row.state, runner: row.runner })}`);
  } finally {
    await store.close();
  }
});

test("the runner says ready only once its stop signals are handled: a SIGTERM sent on reading the line always closes it", async () => {
  // In this process, on a signal no one else listens to (SIGWINCH: not SIGUSR2, which a test runner's --report-on-signal
  // answers with a report file): the ready callback must find the handler already installed. Emitted, never sent.
  const before = process.listenerCount("SIGWINCH");
  let handledAtReady = -1;
  let closed = false;
  const running = main.runUntilSignalled({ close: async () => void (closed = true) }, ["SIGWINCH"], () => {
    handledAtReady = process.listenerCount("SIGWINCH") - before;
  });
  assert.equal(handledAtReady, 1, "the handler was installed before ready was said");
  process.emit("SIGWINCH");
  await running;
  assert.equal(closed, true, "the signal closed it");
  assert.equal(process.listenerCount("SIGWINCH"), before, "and its handler is gone");
});

// A second docker stop, or a double Ctrl-C, while the runner closes: with no handler left Node's default action would end
// it at once, mid-renewal, before renewal_drain_cut could say so.
test("a stop signal again while the runner closes neither ends it nor closes it twice: it is said once, and its handlers go with the close", async () => {
  const before = process.listenerCount("SIGWINCH");
  let finish;
  let closes = 0;
  const said = [];
  const running = main.runUntilSignalled({ close: () => ((closes += 1), new Promise((resolve) => (finish = resolve))) }, ["SIGWINCH"], () => {}, () => {}, (line) => said.push(line));
  process.emit("SIGWINCH");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closes, 1, "the first signal closes it");
  assert.equal(process.listenerCount("SIGWINCH") - before, 1, "still handled while it closes");
  process.emit("SIGWINCH");
  process.emit("SIGWINCH");
  assert.equal(closes, 1, "never closed twice");
  assert.equal(said.length, 1, `said once: ${JSON.stringify(said)}`);
  assert.match(said[0], /already stopping/);
  finish();
  await running;
  assert.equal(process.listenerCount("SIGWINCH"), before, "and its handlers are gone once it closed");
});

// A platform's drain of the runner (a node drain, a redeploy) shows in its log: the first stop signal is said, by name,
// before the close begins; a repeat is the "already stopping" line alone, and a stop by the floor says its own words.
test("the runner's first stop signal is told by name before its close begins, once; a stop by the floor is not a signal", async () => {
  const told = [];
  const said = [];
  let toldAtClose = -1;
  let finish;
  const running = main.runUntilSignalled({ close: () => ((toldAtClose = told.length), new Promise((resolve) => (finish = resolve))) }, ["SIGWINCH"], () => {}, () => {}, (line) => said.push(line), (signal) => told.push(signal));
  process.emit("SIGWINCH");
  await new Promise((resolve) => setImmediate(resolve));
  process.emit("SIGWINCH");
  assert.deepEqual(told, ["SIGWINCH"], "told once, by its name");
  assert.equal(toldAtClose, 1, "before the close began");
  assert.equal(said.length, 1, "the repeat says the already-stopping line alone");
  finish();
  await running;
  const byFloor = [];
  let floor;
  const outdated = new Promise((resolve) => (floor = resolve));
  const stopped = main.runUntilSignalled({ close: async () => {}, outdated }, ["SIGWINCH"], () => {}, () => {}, () => {}, (signal) => byFloor.push(signal));
  floor("schema v9");
  assert.equal(await stopped, "schema v9");
  assert.deepEqual(byFloor, [], "the floor's stop has its own words");
});

test("the heartbeat check, on an injected clock and file times: younger than twice the renew interval passes, older fails in words", (t) => {
  const dir = scratch(t, "agentrun-runner-beat-");
  const check = (now) => main.checkRunner({ dataDir: dir, name: "runner-x", now: () => now });
  const file = join(dir, "runner-runner-x.alive");
  writeFileSync(file, "");
  const at = Date.parse("2026-11-09T12:00:00Z");
  utimesSync(file, at / 1000, at / 1000);
  const twice = 2 * main.RUNNER_RENEW_EVERY_MS;
  assert.deepEqual(check(at + twice - 1_000), { ok: true });
  const stale = check(at + twice + 1_000);
  assert.equal(stale.ok, false);
  assert.match(stale.why, /runner-x's heartbeat is \d+ s old/);
});

// The Docker computer's daemon file, which the computer package's build:daemon makes with Go (CI's build job does; a
// machine with no Go has none). The fake docker never runs it: the provider only copies and binds it.
const DAEMON = fileURLToPath(new URL(`../../computer/dist/computerd-linux-amd64`, import.meta.url));

test("a box-placed run gets its Docker computer through the runner process (the composer's claim): made under its run's labels with its folder mounted, never refused; a runner-placed run beside it gets none", { skip: !existsSync(DAEMON) && "no computerd-linux-amd64: run pnpm --filter @parcha/agentrun-computer run build:daemon (CI's build job does)" }, async (t) => {
  // A fresh host first on the runner's PATH (docker-host-fake.mjs): it keeps its images (none yet; the provider builds the
  // recipe's there first) over the computer package's fake docker, which answers run, inspect, exec (the daemon's hello)
  // and rm. No Docker is reached. The computer is made at the run's first tool call that uses it: each run's model calls
  // bash first, then answers. The daemon answers hello and no file call, so the box-placed run holds once its computer
  // is attached: the case reads what the runner made, then stops the runner.
  const docker = dockerHost();
  const shim = docker.dir;
  const fake = await fakeAnthropic({ reply: (request) => (Object.keys(request.results ?? {}).length === 0 ? { tool: { name: "bash", input: { command: "true" } } } : { text: "Done." }) });
  t.after(() => fake.close());
  const { dir, kind, plant, open } = await storePlant(t, {
    agent: { instructions: "Answer.", tools: ["bash"] },
    runs: [["run-box", "box", { mode: "sandbox", box: "docker" }], ["run-here", "here", { mode: "runner" }]],
  });
  const child = runnerChild(t, ["--data", dir, "--loops", "2"], {
    PATH: `${shim}:${dirname(process.execPath)}:/usr/bin:/bin`,
    // Every secret the runner holds, planted (the seal key is runnerChild's own; the store's are the plant): none may
    // reach the computer.
    ...PLANT, ...plant, ANTHROPIC_BASE_URL: fake.url, AGENTRUN_RUNNER_NAME: "runner-box",
  });
  await child.line(READY_ON(kind));
  const states = async () => {
    const store = await open();
    try {
      return Object.fromEntries(await Promise.all(["run-box", "run-here"].map(async (id) => [id, await store.runs.get(id)])));
    } finally {
      await store.close();
    }
  };
  // The box-placed run's computer made and attached (its daemon said hello), and the runner-placed run ended.
  const name = () => docker.calls().find((args) => args[0] === "run")?.[docker.calls().find((args) => args[0] === "run").indexOf("--name") + 1];
  let seen;
  await until(async () => {
    const rows = await states();
    seen = { box: [rows["run-box"].state, rows["run-box"].summary], here: [rows["run-here"].state, rows["run-here"].summary] };
    const made = name();
    return made !== undefined && docker.calls().some((args) => args[0] === "exec" && args.includes(made)) && rows["run-here"].state === "ended";
  }, "the box-placed run's computer is attached and the runner-placed run ended", 60_000).catch((error) => assert.fail(`${error.message}: ${JSON.stringify({ seen, docker: docker.calls(), err: child.err.slice(-20) })}`));
  const rows = await states();
  assert.equal(rows["run-box"].state, "running", `the box-placed run runs on its computer, never refused: ${rows["run-box"].summary}`);
  assert.equal(rows["run-here"].state, "ended", `the runner-placed run ran: ${rows["run-here"].summary}`);
  const runs = docker.calls().filter((args) => args[0] === "run");
  assert.equal(runs.length, 1, `one container, the box-placed run's: ${JSON.stringify(docker.calls())}`);
  const flag = (args, name) => args.flatMap((arg, i) => (args[i - 1] === name ? [arg] : []));
  assert.deepEqual(flag(runs[0], "--label").filter((label) => label.startsWith("agentrun.run=") || label.startsWith("agentrun.epoch=")), ["agentrun.run=run-box", "agentrun.epoch=1"], "under its run's labels");
  assert.ok(flag(runs[0], "--mount").some((mount) => mount.includes("/runs/run-box/work,dst=/workspace")), `its run's folder at /workspace: ${flag(runs[0], "--mount").join(" ")}`);
  assert.deepEqual(flag(runs[0], "--network"), ["none"], "no box_allow: no network");
  assert.ok(!runs[0].some((arg) => arg.includes("run-here")), "none for the runner-placed run");
  // Rule 5: a key goes into the server-side provider call alone. Every docker call made for the computer (its argv, so its
  // labels and its --env too) holds none of the runner's secrets.
  assert.deepEqual(plantedIn(JSON.stringify(docker.calls()), plant), [], "the computer's argv, labels and env hold none of the runner's secrets");
  // The runner stops with the run held: handed back for the next claim, whose computer releases this one by its lower
  // epoch (the one fence). A release at the run's end is the composer's (workspace-computer-deps: docker rm).
  child.child.kill("SIGTERM");
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

test("under the launcher, a runner given AGENTRUN_STORE_URL opens that Postgres store, and its process environment holds neither the URL nor its name", postgresOnly("a store URL is a Postgres store's"), async (t) => {
  // The launcher takes the URL (its password in it) out of the environment into its pipe (agentrun-serve's list); the
  // runner reads it back by name (secrets.ts secret), so it opens the store the URL names, never the data directory's.
  const { dir, plant } = await storePlant(t);
  const child = runnerChild(t, ["--data", dir], { ...PLANT, ...plant, AGENTRUN_RUNNER_NAME: "runner-url" });
  await child.line(READY_ON("postgres"));
  // The launcher execs the runner in its own process (exec env node ...): its environment as it started, from /proc.
  const environ = readFileSync(`/proc/${child.child.pid}/environ`, "latin1").split("\0");
  assert.ok(environ.includes("AGENTRUN_RUNNER_NAME=runner-url"), "the runner's own environment, read whole");
  assert.deepEqual(environ.filter((entry) => entry.startsWith("AGENTRUN_STORE_URL=") || entry.includes(plant.AGENTRUN_STORE_URL)), [], "no store URL, by name or value");
  child.child.kill("SIGTERM");
  assert.deepEqual(await child.exited, { code: 0, signal: null });
});

test("started without its launcher (node dist/cli.js runner), a runner reads AGENTRUN_STORE_URL from its own environment, as the capabilities say, and opens that Postgres store", postgresOnly("a store URL is a Postgres store's"), async (t) => {
  // No launcher, no pipe: secrets.ts secret falls back to this process's own environment, where a process of its user can
  // read it (the capabilities' words for a server started another way).
  const { dir, plant } = await storePlant(t);
  const config = scratch(t, "agentrun-runner-config-");
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: config, XDG_CONFIG_HOME: config, TMPDIR: process.env.TMPDIR ?? tmpdir(), AGENTRUN_SEAL_KEY: SEAL, AGENTRUN_RUNNER_NAME: "runner-bare", ...plant };
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const child = spawn(process.execPath, [cli, "runner", "--data", dir], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  endsWithTest(t, child, exited);
  const err = [];
  createInterface({ input: child.stderr }).on("line", (line) => err.push(line));
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ready line within 30000 ms: ${err.join("\n")}`)), 30_000);
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (READY_ON("postgres").test(line)) {
        clearTimeout(timer);
        resolve(line);
      }
    });
    exited.then(() => reject(new Error(`exited before ready: ${err.join("\n")}`)));
  });
  assert.match(ready, /^Runner runner-bare ready: store postgres /);
  child.kill("SIGTERM");
  assert.deepEqual(await exited, { code: 0, signal: null });
});

test("a runner-placed run's agent under the started runner has no bash: it is not offered, a model's `env` call answers that it is not available, and no store URL, seal key, token, API key or model key reaches the model", async (t) => {
  let asked = 0;
  const fake = await fakeAnthropic({ reply: () => (++asked === 1 ? { tool: { name: "bash", input: { command: "env" } } } : { text: "Done." }) });
  t.after(() => fake.close());
  const { dir, kind, plant } = await storePlant(t, { runs: [["run-env", "run-env", { mode: "runner" }]] });
  const child = runnerChild(t, ["--data", dir], { ...PLANT, ...plant, ANTHROPIC_BASE_URL: fake.url, AGENTRUN_RUNNER_NAME: "runner-env" });
  try {
    await child.line(READY_ON(kind));
    await until(() => fake.messages().length >= 2, "the run's agent called bash and its answer went back", 60_000);
    assert.ok(!fake.messages()[0].tools.some((name) => name.startsWith("bash")), `no bash family offered: ${fake.messages()[0].tools}`);
    const shown = Object.values(fake.messages()[1].results ?? {}).join("\n");
    assert.match(shown, /bash is not available/, `the bash call answers that it is not available: ${shown.slice(0, 200)}`);
    assert.ok(!/^PATH=/m.test(shown), "no command ran");
    assert.deepEqual(plantedIn(JSON.stringify(fake.messages().map((one) => one.body)), plant), [], "no secret of the runner's reached the model");
    assert.ok(!/AGENTRUN_STORE_|AGENTRUN_SEAL_KEY|AGENTRUN_TOKEN|AGENTRUN_API_KEY/.test(shown), "nor their names");
  } finally {
    // storePlant registered its schema drop before runnerChild registered its cleanup. Stop this still-polling
    // child before either hook runs: DROP SCHEMA and a live runner can deadlock, skipping later cleanup hooks.
    if (child.child.exitCode === null && child.child.signalCode === null) child.child.kill("SIGKILL");
    await child.exited;
  }
});

/** The runner's own secrets as it holds them: the store's connection (the real test Postgres's URL, its password in it, on
 *  Postgres), another store name, the seal key and the server's token and API key, beside the model key. */
const RUNNER_OWN = {
  ...PLANT,
  AGENTRUN_STORE_URL: onPostgres ? PG_URL : `postgres://runner:${"plantedstorepass"}@db.invalid:5432/agentrun`,
  AGENTRUN_STORE_SCHEMA: "planted_schema",
  AGENTRUN_SEAL_KEY: SEAL,
};
/** The runner's own names (RUNNER_OWN's but the model key, which a run's model needs) found in `env`, by name (every own
 *  name, enumerable or not: secrets.ts gives a run its pipe's secrets readable by name but not listed) or by value under
 *  any name. */
function runnerOwnIn(env) {
  const names = Object.getOwnPropertyNames(env);
  const values = names.map((name) => String(env[name])).join("\n");
  const own = ["AGENTRUN_STORE_URL", "AGENTRUN_STORE_SCHEMA", "AGENTRUN_SEAL_KEY", "AGENTRUN_TOKEN", "AGENTRUN_API_KEY"];
  return {
    names: names.filter((name) => /^AGENTRUN_STORE_|^AGENTRUN_SEAL_KEY$|^AGENTRUN_TOKEN$|^AGENTRUN_API_KEY$/.test(name)),
    values: own.filter((name) => values.includes(RUNNER_OWN[name])),
  };
}

// The CLI start's beside-runner (cli.ts): a test switch left in the shell that started it never reaches its runs, as the
// server's own environment drops one; only the switches this start enabled (--faux and its modules) do. On compose a
// leftover AGENTRUN_SERVE_FAUX would otherwise make the runner skip the named data volume (box-paths.ts dockerPathsForRuns).
test("the beside-runner's environment has no test switch this process inherited, only the ones its start enabled, and runEnv's strip still holds", () => {
  const inherited = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", AGENTRUN_SERVE_FAUX: "/tmp/left-over-model.mjs", AGENTRUN_SERVE_FAUX_BOX: "/tmp/left-over-box.mjs", AGENTRUN_HARNESS_TABLE: "/tmp/left-over-table.mjs", ...RUNNER_OWN };
  const none = main.besideRunEnv(inherited, {});
  assert.deepEqual(Object.keys(none).filter((name) => name.startsWith("AGENTRUN_SERVE_FAUX") || name === "AGENTRUN_HARNESS_TABLE"), [], "no inherited switch");
  assert.equal(none.LANG, "C.UTF-8", "the rest passes through");
  assert.deepEqual(runnerOwnIn(none), { names: [], values: [] }, "none of the runner's own names");
  const enabled = main.besideRunEnv(inherited, { AGENTRUN_SERVE_FAUX: "/opt/test/faux-model.mjs" });
  assert.deepEqual([enabled.AGENTRUN_SERVE_FAUX, enabled.AGENTRUN_SERVE_FAUX_BOX], ["/opt/test/faux-model.mjs", undefined], "only the switch this start enabled");
});

test("the run environment the runner hands its loops holds none of the runner's own secrets: no store URL or other AGENTRUN_STORE_ name, seal key, token or API key, by name or value, listed or not", () => {
  const env = main.runEnv({ PATH: "/usr/bin:/bin", LANG: "C.UTF-8", AGENTRUN_RUNNER_NAME: "runner-env", ...RUNNER_OWN });
  assert.equal(env.LANG, "C.UTF-8", "a name the runner does not keep to itself passes through");
  assert.deepEqual(runnerOwnIn(env), { names: [], values: [] }, "none of the runner's own names, nor their values under another name");
});

test("the environment a claimed run's host tools are handed holds none of the runner's own secrets: no store URL or other AGENTRUN_STORE_ name, seal key, token or API key, by name or value, listed or not", async () => {
  // As the dispatch builds each claim's ToolHost.env (runner/adapter-run-spec.ts): claimSecrets over the run environment
  // the runner hands its loops, for a revision whose tools unlock keys (none saved here, so none is added).
  const { claimSecrets } = await import("../dist/runner/claim-secrets.js");
  const runs = main.runEnv({ PATH: "/usr/bin:/bin", LANG: "C.UTF-8", AGENTRUN_RUNNER_NAME: "runner-tools", ...RUNNER_OWN });
  const store = { sealedKeys: { get: async () => undefined, getMany: async () => new Map() } };
  const tools = await claimSecrets({ store, sealKey: Buffer.from(SEAL, "base64"), env: runs }, { kind: "agentic", body: { tools: ["bash", "web_search", "monid:faux/person/enrich"] } }, {});
  assert.equal(tools.LANG, "C.UTF-8", "the run environment's other names reach the tools");
  assert.deepEqual(runnerOwnIn(tools), { names: [], values: [] }, "none of the runner's own names, nor their values under another name");
});

test("a claimed run's host tools are cut of the server's secrets even from an environment that still holds them: no store URL, seal key, token or API key, by name or value", async () => {
  // The second strip, apart from runEnv's: claimSecrets cuts every secret on the launcher's list (secrets.ts
  // withoutSecrets) from whatever environment it is given, so a run environment that kept one still hands the tools none.
  const { claimSecrets } = await import("../dist/runner/claim-secrets.js");
  const store = { sealedKeys: { get: async () => undefined, getMany: async () => new Map() } };
  const tools = await claimSecrets({ store, sealKey: Buffer.from(SEAL, "base64"), env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", ...RUNNER_OWN } }, { kind: "agentic", body: { tools: ["bash", "web_search", "monid:faux/person/enrich"] } }, {});
  assert.equal(tools.LANG, "C.UTF-8", "the environment's other names reach the tools");
  const listed = ["AGENTRUN_STORE_URL", "AGENTRUN_SEAL_KEY", "AGENTRUN_TOKEN", "AGENTRUN_API_KEY"];
  const names = Object.getOwnPropertyNames(tools);
  const values = names.map((name) => String(tools[name])).join("\n");
  assert.deepEqual({ names: names.filter((name) => listed.includes(name)), values: listed.filter((name) => values.includes(RUNNER_OWN[name])) }, { names: [], values: [] }, "none of the server's secrets by name, nor their values under another name");
});
