// --faux-jev (with --faux only): a server the CLI starts hands a workflow run's Jev the fetch from the module named, so a
// judge node's decision comes from the fake and nothing goes to TypeSafe. The console's e2e harness starts its servers
// this way; without the flag the run's process drops the fake (its AGENTRUN_SERVE_FAUX* variables are the server's to
// give) and a judge node calls the network.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CANARY } from "./fixtures/faux-jev.mjs";

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const FAUX = new URL("./fixtures/faux-model.mjs", import.meta.url).pathname;
const FAUX_JEV = new URL("./fixtures/faux-jev.mjs", import.meta.url).pathname;

const judged = {
  v: 2, name: "coi-check",
  schemas: {
    In: { type: "object", required: ["doc"], properties: { doc: { type: "string" } } },
    Coi: { type: "object", additionalProperties: false, required: ["is_coi"], properties: { is_coi: { type: "boolean", description: "Is `doc` a certificate of incorporation?" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Coi", path: "coi" },
  root: { node: "judge", label: "coi", state: { doc: "{doc}" }, out: "Coi", as: "coi" },
};

test("--faux-jev goes with --faux alone: given without it, the server does not start", (t) => {
  const home = mkdtempSync(join(tmpdir(), "serve-faux-jev-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const out = spawnSync(process.execPath, [CLI, "--data", join(home, "agents"), "--faux-jev", FAUX_JEV], { env: { PATH: process.env.PATH ?? "", HOME: home }, encoding: "utf8", timeout: 30_000 });
  assert.equal(out.status, 2, out.stderr);
  assert.match(out.stderr, /--faux-jev goes with --faux/);
});

test("a server started with --faux and --faux-jev runs a workflow's judge node on the fake: the decision is the fake's, on the key it was given", { timeout: 180_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "serve-faux-jev-"));
  const calls = join(home, "jev-calls.jsonl");
  const token = randomBytes(24).toString("hex");
  // Only what this test names: no key or base URL of this machine's reaches the server.
  const env = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmpdir(), AGENTRUN_BOXES: "none", AGENTRUN_TELEMETRY: "0", AGENTRUN_TOKEN: token, TYPESAFE_API_KEY: CANARY, AGENTRUN_TEST_FAUX_JEV_CALLS: calls };
  const child = spawn(process.execPath, [CLI, "--data", join(home, "agents"), "--port", "0", "--faux", FAUX, "--faux-jev", FAUX_JEV, "--drain-timeout", "2s"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  // The stop first, then the removal: the server writes into its home until it has stopped.
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 15_000).unref())]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    // A killed server is gone only once it has exited: the removal waits for that too.
    await exited;
  });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  for (let i = 0; !/AGENTRUN_BASE_URL=\S+/.test(out); i++) {
    assert.ok(i < 600 && child.exitCode === null, `the server printed its banner: ${out}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const base = /AGENTRUN_BASE_URL=(\S+)/.exec(out)[1];
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };

  const made = await api("POST", "/agents", { definition: { version: 1, name: "COI check", workflow: judged, tools: [], skills: [] } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await api("POST", `/agents/${encodeURIComponent(made.body.agent_id)}/runs`, { input: { doc: "State of Delaware. Certificate of Incorporation of Example Widgets, Inc." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  let run;
  for (let i = 0; i < 1200; i++) {
    run = (await api("GET", `/runs/${started.body.run_id}`)).body;
    if (!["queued", "working"].includes(run.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(run.status, "completed", `${JSON.stringify(run.error ?? run.status)}\n${out}`);
  assert.deepEqual(run.result?.output, { is_coi: true });
  const lines = readFileSync(calls, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(lines.length, 1, "one decision call, to the fake");
  assert.equal(lines[0].authorized, true, "on the key the server was given");
  assert.equal(lines[0].questions.length, 1);
});
