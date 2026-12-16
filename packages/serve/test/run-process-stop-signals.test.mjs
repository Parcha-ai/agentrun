// A stop signal that reaches a run's own process (run-child.ts) is its runner's to act on. A platform that stops a
// machine may signal every process in it, not only the runner; the run's process says it was sent one and runs on, so a
// turn in flight finishes within the runner's drain, and one still running at the drain's deadline is handed back once,
// by the runner, which ends the process itself. A runner killed outright (SIGKILL) takes the run's process with it: the
// channel's close ends it within its bound, and no model request starts after.
//
// The real CLI with its real runner and run processes, and a faux model (fixtures/faux-stop-signals.mjs) that runs in the
// run's process and writes down each request's start.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { raw } from "./store-target.mjs";
import { agent, client, scratch } from "./support.mjs";

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const FAUX = new URL("./fixtures/faux-stop-signals.mjs", import.meta.url).pathname;
const TOKEN = `ar_test_${"s".repeat(40)}`;
const LINUX = process.platform === "linux";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 60_000) {
  for (const end = Date.now() + ms; !(await check()); await sleep(20)) assert.ok(Date.now() < end, `${what} (not in ${ms} ms)`);
}

/** Whether `pid` runs: a zombie, which ran its end, counts as gone. */
function alive(pid) {
  try {
    return !/^\S+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

/** Every process under `root` now, from each process's parent in /proc: a run's process in a session of its own too. */
function treeUnder(root) {
  const children = new Map();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      children.set(ppid, [...(children.get(ppid) ?? []), Number(name)]);
    } catch {}
  }
  const out = [];
  const walk = (pid) => { for (const child of children.get(pid) ?? []) { out.push(child); walk(child); } };
  walk(root);
  return out;
}

/** The pid written in `file`: 0 while it is not there or holds none yet. */
function pidIn(file) {
  try {
    const pid = Number(readFileSync(file, "utf8"));
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

/** The CLI on its own data root (`drain` its drain) with one run whose second model request is held `holdMs` in the
 *  run's process (`linger`: with a handle left open there), `env` over its environment. Answers once that request has
 *  started. */
async function heldTurn(t, { drain, holdMs, linger = false, env = {} }) {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const child = spawn(process.execPath, [CLI, "--data", data, "--port", "0", "--faux", FAUX, "--drain-timeout", drain], { env: { ...process.env, AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: TOKEN, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal, at: Date.now() })));
  let tree = [];
  t.after(() => { for (const pid of [child.pid, ...tree]) if (alive(pid)) try { process.kill(pid, "SIGKILL"); } catch {} });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  await until(() => /^Open /m.test(out), `the banner: ${out}`);
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(out)[1]);
  const api = client(`http://127.0.0.1:${port}/v2`, TOKEN);
  assert.equal((await api("POST", "/agents", agent("held"))).status, 201);
  const run = await api("POST", "/agents/held/runs", { input: { content: `Hold the second request in ${dir} for ${holdMs} ms${linger ? ", and leave a handle open" : ""}.` } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  // The faux makes the file, then writes its pid in it: a read between the two finds it empty. Waited for until it
  // holds a pid, never taken at its first sight.
  let runPid = 0;
  await until(() => (runPid = pidIn(join(dir, "asked"))) > 0, `the run's second request started: ${out}`);
  tree = treeUnder(child.pid);
  assert.ok(tree.includes(runPid), `the run's process (pid ${runPid}) is under the CLI: ${tree.join(" ")}`);
  return {
    child, exited, runPid, tree, said: () => out, runId: run.body.run_id,
    requests: () => lines(join(dir, "requests.jsonl")),
    aborted: () => lines(join(dir, "aborted.jsonl")),
    /** The run's row and its attempts, read from the store once the CLI has exited. */
    stored: async () => {
      const db = await raw(join(data, "store.sqlite"), { readOnly: true, timeout: 10_000 });
      try {
        const row = await db.get("SELECT state, runner FROM runs WHERE id = ?", run.body.run_id);
        const attempts = await db.all("SELECT attempt, cut, died FROM run_attempts WHERE run_id = ? ORDER BY epoch", run.body.run_id);
        return { state: row.state, runner: row.runner, attempts: attempts.map((one) => [one.attempt, one.cut, one.died]) };
      } finally {
        await db.close();
      }
    },
  };
}

// The run's process says it on its stderr, which its runner writes on its own log as the run's (run-child-host.ts).
const SAID_TERM = /^agentrun-serve runner: run \S+ wrote on stderr: agentrun-serve run: the run's process \(pid \d+\) was sent SIGTERM: it runs on, and its runner ends it$/gm;

/** Whether every process of `tree` is gone within `ms`. */
async function goneWithin(tree, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (!tree.some(alive)) return true;
  return !tree.some(alive);
}

for (const whom of ["every process", "the runner alone"]) {
  test(`a SIGTERM to ${whom} mid-turn: the run's turn finishes inside the drain, the CLI exits 0, and nothing of its tree is left`, { skip: !LINUX && "reads /proc", timeout: 120_000 }, async (t) => {
    const { child, exited, runPid, tree, said, requests, stored } = await heldTurn(t, { drain: "30s", holdMs: 2_500 });
    const signalled = Date.now();
    for (const pid of whom === "every process" ? [child.pid, ...tree] : [child.pid]) try { process.kill(pid, "SIGTERM"); } catch {}
    const end = await exited;
    assert.deepEqual([end.code, end.signal], [0, null], said());
    assert.ok(end.at - signalled < 25_000, `it ended once the turn did, inside the drain (${end.at - signalled} ms)`);
    // The turn went on to its end: its third request started after the signal, in the same process.
    const third = requests().filter((one) => one.round === 2);
    assert.equal(third.length, 1, JSON.stringify(requests()));
    assert.equal(third[0].pid, runPid);
    assert.ok(third[0].at > signalled);
    assert.equal(said().match(SAID_TERM)?.length ?? 0, whom === "every process" ? 1 : 0, said());
    const { state, attempts } = await stored();
    assert.notEqual(state, "running", "the run's turn ended, not handed back");
    assert.deepEqual(attempts, [[1, null, null]], "one attempt, never cut, no death");
    assert.ok(await goneWithin(tree, 2_000), `left running: ${tree.filter(alive).join(" ")}`);
  });
}

test("a SIGTERM to every process mid-turn with the reader of their output gone: the run's process still runs on, and its turn finishes inside the drain", { skip: !LINUX && "reads /proc", timeout: 120_000 }, async (t) => {
  const { child, exited, runPid, tree, said, requests, stored } = await heldTurn(t, { drain: "30s", holdMs: 2_500 });
  // The CLI's stdout and stderr, which its run's processes share, lose their reader before the stop, as a machine
  // stopping may take its log reader first: the run's process's line about the signal then has nowhere to go.
  child.stdout.destroy();
  child.stderr.destroy();
  const signalled = Date.now();
  for (const pid of [child.pid, ...tree]) try { process.kill(pid, "SIGTERM"); } catch {}
  const end = await exited;
  assert.deepEqual([end.code, end.signal], [0, null], said());
  const third = requests().filter((one) => one.round === 2);
  assert.equal(third.length, 1, JSON.stringify(requests()));
  assert.equal(third[0].pid, runPid);
  assert.ok(third[0].at > signalled);
  const { state, attempts } = await stored();
  assert.notEqual(state, "running", "the run's turn ended, not handed back");
  assert.deepEqual(attempts, [[1, null, null]], "one attempt, never cut, no death");
  assert.ok(await goneWithin(tree, 2_000), `left running: ${tree.filter(alive).join(" ")}`);
});

test("a turn still running at the drain's deadline after a SIGTERM to every process is handed back once, and the runner ends the run's process itself", { skip: !LINUX && "reads /proc", timeout: 120_000 }, async (t) => {
  const { child, exited, runPid, tree, said, requests, aborted, stored } = await heldTurn(t, { drain: "3s", holdMs: 60_000 });
  const signalled = Date.now();
  for (const pid of [child.pid, ...tree]) try { process.kill(pid, "SIGTERM"); } catch {}
  // The run's process took the signal and runs on until its runner ends it.
  await sleep(500);
  assert.ok(alive(runPid), `the run's process runs on after its SIGTERM: ${said()}`);
  const end = await exited;
  assert.deepEqual([end.code, end.signal], [0, null], said());
  assert.ok(end.at - signalled < 20_000, `it ended at the drain's deadline (${end.at - signalled} ms)`);
  assert.equal(said().match(SAID_TERM)?.length, 1, said());
  assert.equal(aborted().length, 1, "the held request cut once, by the deadline");
  assert.deepEqual(requests().filter((one) => one.round === 2), [], "no request after the cut");
  const { state, runner, attempts } = await stored();
  assert.deepEqual([state, runner], ["running", null], "handed back, still running, held by no runner");
  assert.deepEqual(attempts, [[1, "drain", null]], "handed back once, cut drain, no death counted");
  assert.ok(await goneWithin(tree, 2_000), `left running: ${tree.filter(alive).join(" ")}`);
});

for (const linger of [false, true]) {
  test(`a runner SIGKILLed mid-request${linger ? " while a tool's handle is open in the run's process" : ""}: the run's process is gone within its bound, and no model request starts after`, { skip: !LINUX && "reads /proc", timeout: 120_000 }, async (t) => {
    const { child, runPid, tree, requests, aborted } = await heldTurn(t, { drain: "30s", holdMs: 4_000, linger });
    const killed = Date.now();
    child.kill("SIGKILL");
    // Its bound: no browser recovery under way here, so the channel's close ends it at once; a few seconds is room.
    assert.ok(await goneWithin([runPid], 5_000), `the run's process (pid ${runPid}) outlived its runner by 5 s`);
    // Past when the held answer would have come and the loop gone on, with time for its next request.
    await sleep(Math.max(0, killed + 6_000 - Date.now()));
    assert.deepEqual(requests().filter((one) => one.at >= killed), [], "no model request started after the runner's death");
    assert.equal(aborted().length, 1, "the request in flight was cut");
    assert.ok(await goneWithin(tree, 2_000), `left running: ${tree.filter(alive).join(" ")}`);
  });
}

/** An OTLP collector on loopback: each request's path and body. */
async function collector(t) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ url: req.url, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { requests, port: server.address().port };
}

test("the line a run's process writes on its stderr is a log record in the run's trace, from the CLI's own runner", { skip: !LINUX && "reads /proc", timeout: 120_000 }, async (t) => {
  const { traceIdOf } = await import("../dist/otel/tracer.js");
  const { requests, port } = await collector(t);
  // No variable of the shell's sends logs anywhere else: the collector's endpoint alone.
  const off = Object.fromEntries(Object.keys(process.env).filter((name) => name.startsWith("OTEL_") || name.startsWith("SENTRY_") || name === "AGENTRUN_OTLP_LOGS_ENDPOINT").map((name) => [name, ""]));
  const { child, exited, tree, said, runId } = await heldTurn(t, { drain: "30s", holdMs: 2_500, env: { ...off, OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}` } });
  for (const pid of [child.pid, ...tree]) try { process.kill(pid, "SIGTERM"); } catch {}
  const end = await exited;
  assert.deepEqual([end.code, end.signal], [0, null], said());
  const [line] = said().match(SAID_TERM) ?? [];
  assert.ok(line?.includes(`run ${runId} wrote on stderr: `), said());
  const records = requests.filter(({ url }) => url === "/v1/logs").flatMap(({ body }) => JSON.parse(body).resourceLogs.flatMap((logs) => logs.scopeLogs.flatMap((scope) => scope.logRecords)));
  const record = records.find((one) => one.body.stringValue === line);
  assert.ok(record, `its record: ${records.map((one) => one.body.stringValue).join("\n")}`);
  assert.equal(record.traceId, traceIdOf(runId), "in the run's trace");
  assert.deepEqual(record.attributes, [{ key: "agentrun.run", value: { stringValue: runId } }]);
  assert.ok(await goneWithin(tree, 2_000), `left running: ${tree.filter(alive).join(" ")}`);
});
