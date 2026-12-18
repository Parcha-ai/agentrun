// The runner on its own entry (dist/runner/bin.js), the runner's bundle (scripts/bundle-runner.mjs, dist/runner-bundle/,
// which the package's build writes) and where each run's process starts from (run-child-host.ts childArgv,
// AGENTRUN_RUN_CHILD_BUNDLE): the entry takes the runner's arguments and exit codes without loading the CLI's
// server-only top level; the bundle holds no usage counts and no CLI, and holds one instance of each workspace package,
// however a module names it; a runner started from the bundle starts its runs from the same bundle, unless told 0.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { childArgv, RUN_CHILD_BUNDLE, RUN_CHILD_BUNDLE_ENV, RunChildBundleMissing } from "../dist/runner/run-child-host.js";
import { bundleRunner } from "../scripts/bundle-runner.mjs";
import { agent, client, FAUX, follow, printed, scratch } from "./support.mjs";

const PACKAGE = fileURLToPath(new URL("../", import.meta.url));
const BIN = join(PACKAGE, "dist/runner/bin.js");
const BUNDLE = join(PACKAGE, dirname(RUN_CHILD_BUNDLE));
const LAUNCHER = join(PACKAGE, "launcher/agentrun-serve");
const TOKEN = `ar_test_${"c".repeat(40)}`;
const SEAL = Buffer.alloc(32, 9).toString("base64");
// Says each of serve's own CLI, server or usage-count modules the process loads (never another package's of that name).
const WATCHED = ["telemetry.js", "cli.js", "server.js"].map((name) => join(PACKAGE, "dist", name));
const HOOK = `data:text/javascript,${encodeURIComponent(`import { registerHooks } from "node:module"; import { fileURLToPath } from "node:url"; const watched = new Set(${JSON.stringify(WATCHED)}); registerHooks({ load(url, context, next) { if (url.startsWith("file:") && watched.has(fileURLToPath(url))) process.stderr.write("LOADED " + url + "\\n"); return next(url, context); } });`)}`;

test("bin.js refuses bad arguments as `agentrun-serve runner` does (exit 2), loading neither the CLI, the server nor the usage counts", () => {
  const ran = spawnSync(process.execPath, ["--import", HOOK, BIN, "--no-such-flag"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  assert.equal(ran.status, 2, ran.stderr);
  assert.match(ran.stderr, /agentrun-serve runner: /);
  assert.doesNotMatch(ran.stderr, /LOADED /);
});

test("the build writes the runner's bundle, and its bin.js refuses bad arguments as `agentrun-serve runner` does (exit 2)", () => {
  assert.ok(existsSync(join(BUNDLE, "bin.js")), "the package's build runs scripts/bundle-runner.mjs");
  const ran = spawnSync(process.execPath, [join(BUNDLE, "bin.js"), "--no-such-flag"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  assert.equal(ran.status, 2, ran.stderr);
  assert.match(ran.stderr, /agentrun-serve runner: /);
});

test("both bins answer --help and -h as `agentrun-serve runner --help` does: the runner's usage on stdout, exit 0, the CLI not loaded", () => {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const cli = spawnSync(process.execPath, [join(PACKAGE, "dist/cli.js"), "runner", "--help"], { encoding: "utf8", env });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^usage: agentrun-serve runner --data DIR/);
  for (const bin of [BIN, join(BUNDLE, "bin.js")]) {
    for (const flag of ["--help", "-h"]) {
      const ran = spawnSync(process.execPath, ["--import", HOOK, bin, "--data", "/nowhere", flag], { encoding: "utf8", env });
      assert.equal(ran.status, 0, `${bin} ${flag}: ${ran.stderr}`);
      assert.equal(ran.stdout, cli.stdout, `${bin} ${flag}`);
      assert.doesNotMatch(ran.stderr, /LOADED /);
    }
  }
});

test("each run's process starts where its runner started from, unless the runner's environment says 1 (the bundle) or 0 (tsc's files)", () => {
  // The V8 flag and the OOM score's import are run-child-argv.test.mjs's; here, which files.
  const tsc = (argv) => {
    assert.equal(argv[0], process.execPath);
    const dist = join(PACKAGE, "dist");
    assert.deepEqual(argv.slice(2), ["--import", pathToFileURL(join(dist, "runner/run-child-oom.js")).href, "--import", pathToFileURL(join(dist, "secrets.js")).href, join(dist, "runner/run-child.js")]);
  };
  const bundled = (argv, folder) => {
    assert.equal(argv[0], process.execPath);
    assert.deepEqual(argv.slice(2), ["--import", pathToFileURL(join(folder, "run-child-oom.js")).href, "--import", pathToFileURL(join(folder, "secrets.js")).href, join(folder, "run-child.js")], "the bundle's run-child under the bundle's own secrets");
  };
  const from = pathToFileURL(`${BUNDLE}/`).href;
  for (const env of [{}, { [RUN_CHILD_BUNDLE_ENV]: "0" }, { [RUN_CHILD_BUNDLE_ENV]: "true" }]) tsc(childArgv(env, undefined));
  tsc(childArgv({ [RUN_CHILD_BUNDLE_ENV]: "0" }, from));
  for (const env of [{}, { [RUN_CHILD_BUNDLE_ENV]: "1" }, { [RUN_CHILD_BUNDLE_ENV]: "yes" }]) bundled(childArgv(env, from), BUNDLE);
  bundled(childArgv({ [RUN_CHILD_BUNDLE_ENV]: "1" }, undefined), BUNDLE);
  const empty = mkdtempSync(join(tmpdir(), "runner-bin-no-bundle-"));
  try {
    assert.throws(() => childArgv({ [RUN_CHILD_BUNDLE_ENV]: "1" }, pathToFileURL(`${empty}/`).href), (error) => error instanceof RunChildBundleMissing && /scripts\/bundle-runner\.mjs/.test(error.message));
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("the runner's bundle holds neither the usage counts, the CLI, nor any code of a package that carries copied code", { timeout: 120_000 }, async (t) => {
  const out = mkdtempSync(join(tmpdir(), "runner-bundle-meta-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const meta = join(out, "meta.json");
  const { carriers } = await bundleRunner(PACKAGE, { outDir: join(out, "bundle"), meta });
  const { inputs } = (await import(pathToFileURL(meta).href, { with: { type: "json" } })).default;
  for (const module of ["dist/telemetry.js", "dist/cli.js"]) assert.ok(!(module in inputs), `${module} is not in the bundle`);
  assert.ok("dist/runner/main.js" in inputs && "dist/runner/run-child.js" in inputs);
  // The copied code stays in its carrier, with its NOTICE (scripts/upstream-attribution.mjs): imported from there by name.
  assert.deepEqual([...carriers].sort(), ["@parcha/agentrun-harness-claude", "@parcha/agentrun-harness-codex", "@parcha/agentrun-kernel"]);
  const folders = carriers.map((name) => realpathSync(dirname(createRequire(join(PACKAGE, "noop.js")).resolve(`${name}/package.json`))));
  const files = Object.keys(inputs).map((input) => resolve(PACKAGE, input)).filter((input) => existsSync(input)).map((input) => realpathSync(input));
  assert.ok(files.length > 200, "the bundle's files, read from its metafile");
  const held = files.filter((input) => folders.some((folder) => input.startsWith(`${folder}/`)));
  assert.deepEqual(held, [], "no file of a carrier is in the bundle");
  for (const name of carriers) assert.ok(!existsSync(join(BUNDLE, `ws-${name.slice("@parcha/".length)}.js`)), `${name} has no entry in the bundle`);
});

test("in a process started from the bundle, a workspace package imported by name, by its file's path or by require, and this package's secrets.js by its path under dist/, is the bundle's one instance", () => {
  const computer = pathToFileURL(join(PACKAGE, "../computer/dist/index.js")).href;
  const script = `
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const own = await import(${JSON.stringify(pathToFileURL(join(BUNDLE, "ws-agentrun-computer.js")).href)});
assert.equal(await import("@parcha/agentrun-computer"), own, "by name");
assert.equal(await import(${JSON.stringify(computer)}), own, "by its file's path");
assert.equal(createRequire(${JSON.stringify(pathToFileURL(join(PACKAGE, "package.json")).href)})("@parcha/agentrun-computer"), own, "by require");
assert.equal(typeof own.recoverCreate, "function");
const secrets = await import(${JSON.stringify(pathToFileURL(join(BUNDLE, "secrets.js")).href)});
assert.equal(await import(${JSON.stringify(pathToFileURL(join(PACKAGE, "dist/secrets.js")).href)}), secrets, "dist/secrets.js by its path is the secrets the process was started with");
assert.equal(typeof globalThis[Symbol.for("agentrun.runner-bundle")], "string", "the process says it is the bundle's");
process.stdout.write("one instance");
`;
  const ran = spawnSync(process.execPath, ["--import", pathToFileURL(join(BUNDLE, "secrets.js")).href, "--input-type=module", "-e", script], { encoding: "utf8", cwd: PACKAGE, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, "one instance");
});

test("in a process started from the bundle, a package that carries copied code loads from its own package, and the third-party modules it imports are the bundle's copies, one instance of each", () => {
  const { carriers, shared } = JSON.parse(readFileSync(join(BUNDLE, "workspace.json"), "utf8"));
  assert.ok(carriers.includes("@parcha/agentrun-kernel") && Object.hasOwn(shared, "typebox/compile"), JSON.stringify({ carriers, shared }));
  const script = `
import { registerHooks } from "node:module";
const loaded = [];
registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
const kernel = await import("@parcha/agentrun-kernel");
const bundle = ${JSON.stringify(pathToFileURL(`${BUNDLE}/`).href)};
const own = loaded.filter((url) => !url.startsWith(bundle) && url.startsWith("file:"));
process.stdout.write(JSON.stringify({ exports: Object.keys(kernel).length, kernel: own.filter((url) => /\\/(?:run-adapters|agentrun-kernel)\\//.test(url)).length, inBundle: loaded.filter((url) => url.startsWith(bundle) && /run-adapters|agentrun-kernel/.test(url)).length, third: own.filter((url) => /\\/node_modules\\/(?:typebox|yaml|zod)\\//.test(url)) }));
`;
  const ran = spawnSync(process.execPath, ["--import", pathToFileURL(join(BUNDLE, "secrets.js")).href, "--input-type=module", "-e", script], { encoding: "utf8", cwd: PACKAGE, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  assert.equal(ran.status, 0, ran.stderr);
  const said = JSON.parse(ran.stdout);
  assert.ok(said.exports > 0 && said.kernel > 0, `the kernel loads, from its own package's files: ${ran.stdout}`);
  assert.equal(said.inBundle, 0, ran.stdout);
  assert.deepEqual(said.third, [], "typebox, yaml and zod are the bundle's, not second copies from node_modules");
});

test("a runner started through the launcher from the bundle's bin.js claims a run beside its server and runs it to the end in a process started from the same bundle", { skip: process.platform !== "linux" && "reads the run's process's arguments with GNU ps", timeout: 180_000 }, async (t) => {
  const data = join(await scratch(t), "agents");
  const home = await scratch(t);
  const base = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), AGENTRUN_SEAL_KEY: SEAL, AGENTRUN_RUN_USER: "same" };
  const children = [];
  t.after(async () => {
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
    }
  });
  const server = spawn(process.execPath, [join(PACKAGE, "dist/cli.js"), "--data", data, "--port", "0", "--no-runner", "--faux", FAUX], { env: { ...base, AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: TOKEN }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(server);
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(await printed(server, /^agentrun-serve on /m))[1]);
  const runner = spawn("sh", [LAUNCHER, "--", process.execPath, join(BUNDLE, "bin.js"), "--data", data, "--name", "bundled", "--faux", FAUX], { env: base, stdio: ["ignore", "pipe", "pipe"] });
  children.push(runner);
  const lines = [];
  for (const stream of [runner.stdout, runner.stderr]) createInterface({ input: stream }).on("line", (line) => lines.push(line));
  for (let waited = 0; !lines.some((line) => /^Runner bundled ready: /.test(line)); waited += 100) {
    assert.ok(waited < 60_000 && runner.exitCode === null, `the bundled runner is ready: ${lines.join("\n")}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const api = client(`http://127.0.0.1:${port}/v2`, TOKEN);
  assert.equal((await api("POST", "/agents", agent("plain"))).status, 201);
  const run = await api("POST", "/agents/plain/runs", { input: { content: "Say hello." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  // The run's process, by its command line: a child of the runner started from the bundle's run-child.js.
  const runChildren = new Set();
  const look = setInterval(() => {
    const ps = spawnSync("ps", ["-o", "args=", "--ppid", String(runner.pid)], { encoding: "utf8" }).stdout;
    const node = spawnSync("pgrep", ["-P", String(runner.pid)], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
    for (const line of [ps, ...node.map((pid) => spawnSync("ps", ["-o", "args=", "--ppid", pid], { encoding: "utf8" }).stdout)].join("\n").split("\n")) if (line.includes("run-child.js")) runChildren.add(line.trim());
  }, 50);
  t.after(() => clearInterval(look));
  const { last, rows } = await follow(api, run.body.run_id, ["completed", "failed", "cancelled"], { deadlineMs: 90_000 });
  clearInterval(look);
  assert.equal(last.status, "completed", `${JSON.stringify((await api("GET", `/runs/${run.body.run_id}`)).body)}\n${lines.join("\n")}`);
  assert.ok(JSON.stringify(rows).includes("On Say hello.: done."), "the faux model's answer");
  assert.ok(runChildren.size > 0, "the run's process was seen");
  for (const line of runChildren) assert.ok(line.includes(join(BUNDLE, "run-child.js")) && line.includes(pathToFileURL(join(BUNDLE, "secrets.js")).href), `the run's process started from the bundle: ${line}`);
});
