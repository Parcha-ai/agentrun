// Real server processes of one deployment on a Postgres schema, for the tests of how servers replace each other
// (server-handoff-pg.test.mjs) and serve beside each other (server-shared-pg.test.mjs).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { offeredSecrets, secretRedactor } from "../../dist/runner/redact.js";
import { agent, FAUX, scratch } from "../support.mjs";
import { client as pgClient, connectionsLeft, dropSchema, freshSchema, PG_URL } from "../store-target.mjs";
import { freePort } from "./ports.mjs";

const CLI = new URL("../../dist/cli.js", import.meta.url).pathname;
export const TOKEN = `ar_test_${"h".repeat(40)}`;
const SEAL = Buffer.alloc(32, 9).toString("base64");
const TAIL_LINES = 100;
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function urlSecrets(url) {
  if (!url) return [];
  const out = [url];
  try {
    const parsed = new URL(url);
    if (parsed.password) {
      out.push(parsed.password);
      const decoded = decodeURIComponent(parsed.password);
      if (decoded !== parsed.password) out.push(decoded);
    }
  } catch {
    // Non-URL values are still redacted whole via `out`.
  }
  return out;
}

function captureLines(stream, target, combined) {
  let partial = "";
  const flush = (chunk) => {
    const parts = (partial + chunk).split(/\r?\n/);
    partial = parts.pop() ?? "";
    for (const line of parts) {
      target.push(line);
      combined.push(line);
    }
  };
  if (stream) {
    stream.setEncoding("utf8");
    stream.on("data", flush);
    stream.on("end", () => {
      if (partial) {
        target.push(partial);
        combined.push(partial);
        partial = "";
      }
    });
  }
  return () => (partial ? [...target, partial] : target);
}

/** Wraps a spawned server/runner process, keeping its stdout and stderr separately (and combined in `err`) and
 *  formatting a redacted status + last-100-line report when a wait times out. */
export function watchProcess(name, child, port, spawnEnv = {}, extraSecrets = []) {
  const err = [];
  const out = [];
  const stderr = [];
  const readOut = captureLines(child.stdout, out, err);
  const readErr = captureLines(child.stderr, stderr, err);
  let spawnError;
  child.once("error", (error) => {
    spawnError = error;
  });
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  const held = [
    ...offeredSecrets(process.env),
    ...offeredSecrets(spawnEnv, [TOKEN, SEAL, ...urlSecrets(PG_URL), ...urlSecrets(spawnEnv.AGENTRUN_STORE_URL), ...extraSecrets]),
  ];
  const redact = secretRedactor(held);
  const status = () => {
    if (spawnError) return `failed to start (${redact(spawnError.message)})`;
    if (child.exitCode !== null) return `exited with code ${child.exitCode}`;
    if (child.signalCode !== null) return `exited on signal ${child.signalCode}`;
    return `still running (pid ${child.pid ?? "unknown"})`;
  };
  const section = (label, lines) => {
    if (lines.length === 0) return `--- ${label} (empty) ---`;
    const tail = lines.slice(-TAIL_LINES);
    return `--- ${label} (last ${tail.length} of ${lines.length} lines) ---\n${redact(tail.join("\n"))}`;
  };
  const report = () => [`process ${name}: ${status()}`, section("stdout", readOut()), section("stderr", readErr())].join("\n");
  return { name, port, child, err, out, stderr, exited, said: (pattern) => err.some((line) => pattern.test(line)), report };
}

/** Waits until `check()` is true, asked every 50 ms, for at most `ms` (a number or `{ ms, server }`); fails naming
 *  `what`, and when `server` is given (a watched process or list of them), includes whether each process is still
 *  running or how it exited and the last 100 lines of its stdout and stderr, redacted. */
export async function until(what, check, msOrOptions = 60_000) {
  const opts = typeof msOrOptions === "number" ? { ms: msOrOptions } : (msOrOptions ?? {});
  const ms = opts.ms ?? 60_000;
  const target = opts.server;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await check()) return;
  const list = target ? (Array.isArray(target) ? target : [target]) : [];
  const details = list.map((one) => one.report()).join("\n");
  assert.fail(details ? `timed out waiting for ${what}\n${details}` : `timed out waiting for ${what}`);
}

/** GET /v2/health on `port`: its status and body. */
export async function health(port) {
  const res = await fetch(`http://127.0.0.1:${port}/v2/health`);
  return { status: res.status, body: await res.json() };
}

/** A deployment on one schema: `start(name)` starts a server on a data root and a port of its own, with AGENTRUN_HANDOFF
 *  and the bounds `bounds` gives; its stderr lines are kept. Every server is stopped, and the schema dropped, after the
 *  test. */
export async function deployment(t, bounds) {
  const schema = await freshSchema();
  const root = await scratch(t);
  const servers = [];
  t.after(async () => {
    for (const s of [...servers].reverse()) {
      if (s.child.exitCode !== null || s.child.signalCode !== null) continue;
      s.child.kill("SIGCONT");
      s.child.kill("SIGKILL");
      await s.exited;
    }
    assert.deepEqual(await connectionsLeft([schema]), [], "every server has let its connections go");
    await dropSchema(schema);
  });
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, XDG_CONFIG_HOME: join(root, "config"), TMPDIR: process.env.TMPDIR ?? root,
    AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: TOKEN, AGENTRUN_SEAL_KEY: SEAL, AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema,
    AGENTRUN_HANDOFF: "1", ...bounds,
  };
  return {
    schema,
    root,
    async start(name, more = {}, args = []) {
      const port = await freePort();
      return this.spawned(name, port, ["--data", join(root, name), "--port", String(port), "--faux", FAUX, "--no-runner", ...args], more);
    },
    /** Applies the schema's migrations, as a deploy's own step does before its servers start. */
    async migrate() {
      const step = this.spawned("migrate", undefined, ["migrate", "--data", join(root, "migrate")], {});
      assert.equal(await step.exited, 0, step.err.join("\n"));
    },
    /** A process of this build, or of `cli`, another build's: a runner says that it is ready on its stdout, so both are kept. */
    spawned(name, port, args, more, cli = CLI) {
      mkdirSync(join(root, name), { recursive: true });
      const spawnEnv = { ...env, ...more };
      const child = spawn(process.execPath, [cli, ...args], { env: spawnEnv, stdio: ["ignore", "pipe", "pipe"] });
      const server = watchProcess(name, child, port, spawnEnv);
      servers.push(server);
      return server;
    },
  };
}

/** `text` on the test database as its own user. */
export async function admin(text, params = []) {
  const c = await pgClient();
  try {
    return (await c.query(text, params)).rows;
  } finally {
    await c.end();
  }
}

const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const started = async (url, body) => {
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const answer = await res.json();
  assert.equal(res.status, 202, JSON.stringify(answer));
  return answer;
};

/** An agent and one run on the server behind `base`, for the callers to read. */
export async function seed(base) {
  const made = await fetch(`${base}/agents`, { method: "POST", headers, body: JSON.stringify(agent("guide")) });
  assert.equal(made.status, 201, await made.text());
  return (await started(`${base}/agents/guide/runs`, { input: { content: "Read." } })).run_id;
}

/** The same on an API-only server, whose agents are made by a run's own start: the run's id and its agent's. */
export async function seedInline(base) {
  const { run_id: runId, agent_id: agentId } = await started(`${base}/runs`, {
    external: { source: "backend", kind: "agent", id: "guide", version: 1 },
    definition: { name: "guide", instructions: "Answer.", skills: [], tools: [] },
    input: { content: "Read." },
  });
  return { runId, agentId };
}
