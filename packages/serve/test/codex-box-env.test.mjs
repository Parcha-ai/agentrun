// What a hosted Codex session's box gives every model command beside the image's own (codex-attach.ts): the dev box
// image's PostgreSQL and Valkey, started once as a process of their own that leaves them running (orphans "keep": a
// model's command ends what it starts, computer test/docker/dev-services-lasting.docker.test.mjs), and their variables
// in exec-server's environment with their names on each command's list.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { activityClock } from "../dist/runner/activity-clock.js";
import { bridgeConnection, devServices, devServicesEnv, gitIdentity } from "../dist/runner/codex-attach.js";

const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const PRINTED = "export DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres\nexport REDIS_URL=redis://127.0.0.1:6379/0\nexport PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres\n";
const SERVICES = { DATABASE_URL: "postgresql://postgres@127.0.0.1:5432/postgres", REDIS_URL: "redis://127.0.0.1:6379/0", PGHOST: "127.0.0.1", PGPORT: "5432", PGUSER: "postgres" };

test("the services' variables are the five they print, each a plain value: nothing else printed is taken", () => {
  assert.deepEqual(devServicesEnv(PRINTED), SERVICES);
  assert.deepEqual(devServicesEnv("export PATH=/tmp/evil\nexport DATABASE_URL='x y'\nexport REDIS_URL=$(id)\nnoise\n"), {});
});

test("the services start once, as a process of their own that leaves them running, where the image has the helper; none where it has not", async () => {
  const calls = [];
  const client = (found) => ({
    async call(method, params) {
      calls.push({ method, params });
      if (method === "files.stat") return found ? { ok: true, value: { type: "file" } } : { ok: false, error: { code: "not_found" } };
      if (method === "process.start") return { ok: true, value: { id: "p1" } };
      if (method === "process.wait") return { ok: true, value: { running: false, exitCode: 0 } };
      if (method === "process.read") return { ok: true, value: { data: b64(PRINTED) } };
      throw new Error(`unexpected ${method}`);
    },
  });
  assert.deepEqual(await devServices(client(true), new AbortController().signal), SERVICES);
  assert.deepEqual(calls.find(({ method }) => method === "process.start").params, { argv: ["/usr/local/bin/agentrun-dev-services", "start"], cwd: "/workspace", orphans: "keep" });
  calls.length = 0;
  assert.deepEqual(await devServices(client(false), new AbortController().signal), {});
  assert.deepEqual(calls.map(({ method }) => method), ["files.stat"], "no helper: nothing started");
});

test("exec-server starts with the box's variables, and each model command's list names them", { timeout: 10_000 }, async () => {
  const starts = [];
  let written = "";
  const reading = Promise.withResolvers();
  const client = {
    async call(method, params) {
      if (method === "process.start") return starts.push(params), { ok: true, value: { id: "x" } };
      if (method === "process.write") return (written += Buffer.from(params.data, "base64").toString("utf8")), { ok: true, value: {} };
      if (method === "process.read") return reading.promise;
      if (method === "process.signal") return { ok: true, value: {} };
      throw new Error(`unexpected ${method}`);
    },
  };
  const box = { get: async () => ({ client, codex: "/codex", env: SERVICES }), drop: async () => {} };
  const ws = Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, CONNECTING: 0, send() {}, close() { this.readyState = 3; this.emit("close"); } });
  bridgeConnection(ws, box, new Set(), { underClaim: (operation) => operation(), clock: activityClock() });
  ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize", params: {} })));
  ws.emit("message", Buffer.from(JSON.stringify({ id: 2, method: "process/start", params: { argv: ["true"], envPolicy: { includeOnly: ["PATH"] } } })));
  for (let i = 0; i < 100 && !written.includes("process/start"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(starts, [{ argv: ["/codex", "exec-server", "--listen", "stdio"], cwd: "/workspace", stdin: true, env: SERVICES }]);
  const frame = JSON.parse(written.split("\n").find((line) => line.includes("process/start")));
  assert.deepEqual(frame.params.envPolicy.includeOnly, ["PATH", ...Object.keys(SERVICES)]);
  ws.close();
  reading.resolve({ ok: true, value: { data: "", nextOffset: 0, exited: true } });
});

test("a commit made in the box is the run's, in a neutral name at an address no one receives mail at, never a name the model makes up", () => {
  assert.deepEqual(gitIdentity("01a297b1-d08d"), { GIT_AUTHOR_NAME: "AgentRun run 01a297b1-d08d", GIT_AUTHOR_EMAIL: "run-01a297b1-d08d@agentrun.invalid", GIT_COMMITTER_NAME: "AgentRun run 01a297b1-d08d", GIT_COMMITTER_EMAIL: "run-01a297b1-d08d@agentrun.invalid" });
  assert.equal(gitIdentity("a b@c").GIT_AUTHOR_EMAIL, "run-a-b-c@agentrun.invalid");
});

test("a services helper still running at its bound is killed, the services it may have started are stopped (bounded), and none of its variables given", async () => {
  const calls = [];
  const client = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === "files.stat") return { ok: true, value: { type: "file" } };
      if (method === "process.start") return { ok: true, value: { id: "hung" } };
      if (method === "process.wait") return { ok: true, value: { running: true, exitCode: null } };
      if (method === "process.signal") return { ok: true, value: {} };
      if (method === "exec.run") return { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } };
      throw new Error(`unexpected ${method}`);
    },
  };
  assert.deepEqual(await devServices(client, new AbortController().signal), {});
  assert.deepEqual(calls.find(({ method }) => method === "process.wait").params, { id: "hung", timeoutMs: 90_000 });
  assert.deepEqual(calls.find(({ method }) => method === "process.signal")?.params, { id: "hung", signal: "KILL" }, "killed at its bound");
  const stop = calls.find(({ method }) => method === "exec.run");
  assert.deepEqual(stop?.params.argv, ["/usr/local/bin/agentrun-dev-services", "stop"], "then its stop, as its rollback never ran");
  assert.ok(stop.params.timeoutMs > 0 && stop.params.timeoutMs <= 20_000, "bounded");
  assert.deepEqual(calls.map(({ method }) => method), ["files.stat", "process.start", "process.wait", "process.signal", "exec.run"], "nothing read after");
});

test("a computer that never answers a call of the start (a hung stat) costs the box the start's one deadline at most: it goes on without the services", async () => {
  const client = {
    call: (method, _params, options) => new Promise((resolve, reject) => {
      // Never answered: only the caller's signal ends it.
      options?.signal?.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    }),
  };
  const at = Date.now();
  assert.deepEqual(await devServices(client, new AbortController().signal, undefined, { waitMs: 200, deadlineMs: 300 }), {});
  assert.ok(Date.now() - at < 5_000, `gone on after the deadline: ${Date.now() - at} ms`);
});

test("a name the box's own environment already sets (an image built from the dev one with its own DATABASE_URL) is the image's: the services' value is never given over it", async () => {
  const client = {
    async call(method) {
      if (method === "files.stat") return { ok: true, value: { type: "file" } };
      if (method === "process.start") return { ok: true, value: { id: "p1" } };
      if (method === "process.wait") return { ok: true, value: { running: false, exitCode: 0 } };
      if (method === "process.read") return { ok: true, value: { data: b64(PRINTED) } };
      if (method === "exec.run") return { ok: true, value: { exitCode: 0, stdout: b64("PATH=/usr/bin\0DATABASE_URL=postgresql://the-image/db\0") } };
      throw new Error(`unexpected ${method}`);
    },
  };
  const { DATABASE_URL: _image, ...rest } = SERVICES;
  assert.deepEqual(await devServices(client, new AbortController().signal), rest);
});
