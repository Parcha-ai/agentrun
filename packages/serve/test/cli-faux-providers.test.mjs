// --faux-parallel and --faux-openrouter (with --faux only): a server the CLI starts hands a workflow run's Parallel and
// OpenRouter decisions the fetch from the module named, so a judge node naming `provider: "parallel"` is answered by the
// fake on either route and nothing goes to Parallel or OpenRouter. An offline demo or QA boot of a template using them
// needs no fetch shim. Without the flags the run's process drops the fakes (its AGENTRUN_SERVE_FAUX* variables are the
// server's to give).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CANARY } from "./fixtures/faux-parallel.mjs";

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const FAUX = new URL("./fixtures/faux-model.mjs", import.meta.url).pathname;
const FAUX_PARALLEL = new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname;
const FAUX_SYSTEM_ONE = createRequire(import.meta.url).resolve("@parcha/agentrun-decisions/testing/faux-system-one");

const asked = {
  v: 2, name: "coi-check",
  schemas: {
    In: { type: "object", required: ["doc"], properties: { doc: { type: "string" } } },
    Coi: { type: "object", additionalProperties: false, required: ["is_coi"], properties: { is_coi: { type: "boolean", description: "Is `doc` a certificate of incorporation?" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Coi", path: "coi" },
  root: { node: "judge", label: "coi", provider: "parallel", state: { doc: "{doc}" }, out: "Coi", as: "coi" },
};

for (const flag of ["--faux-parallel", "--faux-openrouter"]) {
  test(`${flag} goes with --faux alone: given without it, the server does not start`, (t) => {
    const home = mkdtempSync(join(tmpdir(), "serve-faux-providers-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const out = spawnSync(process.execPath, [CLI, "--data", join(home, "agents"), flag, FAUX_PARALLEL], { env: { PATH: process.env.PATH ?? "", HOME: home }, encoding: "utf8", timeout: 30_000 });
    assert.equal(out.status, 2, out.stderr);
    assert.match(out.stderr, new RegExp(`${flag} goes with --faux`));
  });
}

/** Starts the CLI with `args` and only the environment named, runs `asked` once and returns the run as read. */
async function runOnce(t, home, args, env) {
  const token = randomBytes(24).toString("hex");
  const child = spawn(process.execPath, [CLI, "--data", join(home, "agents"), "--port", "0", "--faux", FAUX, ...args, "--drain-timeout", "2s"], {
    env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmpdir(), AGENTRUN_BOXES: "none", AGENTRUN_TELEMETRY: "0", AGENTRUN_TOKEN: token, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 15_000).unref())]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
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
  const made = await api("POST", "/agents", { definition: { version: 1, name: "COI check", workflow: asked, tools: [], skills: [] } });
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
  return run;
}

test("a server started with --faux and --faux-parallel answers a parallel judge from the fake, on Parallel's key", { timeout: 180_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "serve-faux-providers-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = join(home, "parallel-calls.jsonl");
  await runOnce(t, home, ["--faux-parallel", FAUX_PARALLEL], { PARALLEL_API_KEY: CANARY, AGENTRUN_TEST_FAUX_PARALLEL_CALLS: calls });
  const lines = readFileSync(calls, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(lines.length >= 1, "the decision went to the fake");
  assert.ok(lines.every((line) => line.authorized), "on the key the server was given");
});

test("a server started with --faux and --faux-openrouter answers a parallel judge on OpenRouter's route from the fake", { timeout: 180_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "serve-faux-providers-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = join(home, "openrouter-calls.txt");
  const module = join(home, "faux-openrouter.mjs");
  writeFileSync(module, [
    `import { appendFileSync } from "node:fs";`,
    `import faux from ${JSON.stringify(FAUX_SYSTEM_ONE)};`,
    `export default async (url, init = {}) => (appendFileSync(${JSON.stringify(calls)}, new URL(String(url)).pathname + "\\n"), faux(url, init));`,
  ].join("\n"));
  await runOnce(t, home, ["--faux-openrouter", module], { OPENROUTER_API_KEY: "o".repeat(24) });
  const paths = readFileSync(calls, "utf8").split("\n").filter(Boolean);
  assert.ok(paths.some((path) => !path.endsWith("/v1/models")), `a decision went to the fake: ${paths.join(", ")}`);
});
