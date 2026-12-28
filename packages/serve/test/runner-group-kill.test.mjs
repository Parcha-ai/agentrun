// A container whose OOM kill takes every process in it at once (cgroup v2 memory.oom.group) ends its runner and every run
// it holds with no word from any of them. One run has grown, two beside it are ordinary, each with a finished tool call
// and a model request in flight. All of the container's processes are killed once, as that kill does; the next runner
// takes the three once their leases lapse. Each run ends once and completed: its message there once, its finished tool
// call not made again, and its usage says each answered request once as billable, and the request the kill cut, which the
// next runner sent again, apart as not billable.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { REQUEST_USD } from "./fixtures/faux-tools-cost.mjs";
import { client, follow, printed } from "./support.mjs";

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const FAUX = new URL("./fixtures/faux-kill-resume.mjs", import.meta.url).pathname;
/** What the MCP server's one call costs. */
const CALL_USD = 0.05;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const micro = (usd) => (usd === null ? null : Math.round(usd * 1e6));

/** Whether this host runs a command in a transient user scope with a memory limit of its own (systemd-run --user). */
const scopes = process.platform === "linux" && spawnSync("systemd-run", ["--user", "--scope", "-q", "-p", "MemoryMax=64M", "-p", "MemorySwapMax=0", "true"], { stdio: "ignore", timeout: 10_000 }).status === 0;

test("a runner's container killed whole with one grown run and two beside it: the next runner ends all three once, no message lost or run twice, no finished tool call made again, each answered request billed once", { skip: !scopes && "needs systemd-run --user scopes with a memory limit", timeout: 180_000 }, async (t) => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "group-kill-"));
  const undo = [() => rmSync(root, { recursive: true, force: true })];
  t.after(async () => {
    for (const step of undo.reverse()) await step();
  });
  const data = join(root, "data");
  const dir = join(root, "marks");
  mkdirSync(dir);
  const token = `ar_test_${"g".repeat(40)}`;
  const env = { PATH: `${join(process.execPath, "..")}:/usr/bin:/bin`, HOME: root, XDG_CONFIG_HOME: join(root, "config"), TMPDIR: process.env.TMPDIR ?? root, AGENTRUN_TOKEN: token, AGENTRUN_SEAL_KEY: Buffer.alloc(32, 5).toString("base64"), AGENTRUN_RUN_USER: "same", AGENTRUN_TELEMETRY: "0", AGENTRUN_MCP_ALLOW_LOOPBACK: "1" };
  const server = spawn(process.execPath, [CLI, "--data", data, "--port", "0", "--faux", FAUX, "--no-runner"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const serverExited = new Promise((resolve) => server.once("exit", resolve));
  undo.push(async () => {
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGTERM");
    await serverExited;
  });
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(await printed(server, /^Open /m))[1]);
  const api = client(`http://127.0.0.1:${port}/v2`, token);
  const fake = await startFakeMcp();
  /** Each call the server ran, by the run's name in it. */
  const calls = [];
  const run = fake.tools.paid.run;
  fake.tools.paid.run = (input) => (calls.push(input.query), run(input));
  undo.push(() => fake.close());
  const saved = await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "none" }, prices: { paid: CALL_USD } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const made = await api("POST", "/agents", { definition: { id: "worker", name: "worker", instructions: "Answer.", tools: ["mcp:fake/paid"], tool_settings: { "mcp:fake/paid": { permission: "allow" } }, place: { mode: "runner" } } });
  assert.equal(made.status, 201, JSON.stringify(made.body));

  const bus = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`, ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) };
  /** A runner in a container of its own: a scope whose kill takes every process in it. */
  const container = (name) => {
    const unit = `agentrun-${name}-${process.pid}-${Date.now()}.scope`;
    const child = spawn("systemd-run", ["--user", "--scope", "-q", `--unit=${unit}`, "-p", "MemoryMax=3G", "-p", "MemorySwapMax=0", "-p", "OOMPolicy=kill", "--", process.execPath, CLI, "runner", "--data", data, "--faux", FAUX, "--loops", "3", "--name", name], { env: { ...env, ...bus }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => void (out += chunk));
    child.stderr.on("data", (chunk) => void (out += chunk));
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    // The kernel's kill of a whole cgroup (cgroup.kill), as a group OOM kill takes it: every process at once.
    const kill = () => writeFileSync(`/sys/fs/cgroup${readFileSync(`/proc/${child.pid}/cgroup`, "utf8").trim().split("::")[1]}/cgroup.kill`, "1");
    undo.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await exited;
      spawnSync("systemctl", ["--user", "stop", unit], { stdio: "ignore", timeout: 20_000 });
      spawnSync("systemctl", ["--user", "reset-failed", unit], { stdio: "ignore", timeout: 20_000 });
    });
    return { exited, kill, out: () => out };
  };

  const first = container("runner-a");
  const names = ["grown", "beside-1", "beside-2"];
  const ids = {};
  for (const name of names) {
    const started = await api("POST", "/agents/worker/runs", { input: { content: JSON.stringify({ name, dir, ...(name === "grown" ? { grow: true } : {}) }) } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    ids[name] = started.body.run_id;
  }
  const marks = [...names.map((name) => `${name}.asked`), "grown.grown"];
  for (let i = 0; i < 600 && !marks.every((mark) => existsSync(join(dir, mark))); i++) await sleep(50);
  assert.ok(marks.every((mark) => existsSync(join(dir, mark))), `each run has its second request in flight, one has grown: ${JSON.stringify((await api("GET", `/runs/${ids.grown}`)).body).slice(0, 1_500)}\n${first.out().slice(-1_500)}`);
  first.kill();
  assert.deepEqual(await first.exited, { code: null, signal: "SIGKILL" }, "the runner went with its container");
  writeFileSync(join(dir, "go"), "");

  const next = container("runner-b");
  for (const name of names) {
    const { last, rows } = await follow(api, ids[name], ["completed", "failed", "cancelled"], { deadlineMs: 90_000 });
    const told = `${name}: ${JSON.stringify(rows.map((row) => [row.seq, row.kind, row.summary]))}\n${next.out().slice(-1_500)}`;
    assert.equal(last.status, "completed", told);
    const count = (kind) => rows.filter((row) => row.kind === kind).length;
    assert.deepEqual([count("user_message"), count("tool_use"), count("tool_result"), count("final_answer")], [1, 1, 1, 1], told);
    assert.equal((await api("GET", `/runs/${ids[name]}`)).body.result?.final_answer, `Worked ${name}`, told);
    assert.equal(calls.filter((call) => call === name).length, 1, `its finished tool call was made once: ${told}`);
    assert.equal(readFileSync(join(dir, `${name}.asked`), "utf8"), "asked\nasked\n", `the request the kill cut was sent again, once: ${told}`);
    const { status, body: usage } = await api("GET", `/runs/${ids[name]}/usage`);
    assert.equal(status, 200, JSON.stringify(usage));
    assert.deepEqual(
      usage.lines.map((line) => [line.meter, line.attempt, line.billable, line.requests, micro(line.usd)]),
      [["tokens", 1, false, 1, null], ["tokens", 1, true, 1, micro(REQUEST_USD)], ["tokens", 2, true, 1, micro(REQUEST_USD)], ["tools", 1, true, undefined, micro(CALL_USD)]],
      `the cut request apart and not billable, each answered one and the paid call billable once: ${JSON.stringify(usage)}`,
    );
  }
});
