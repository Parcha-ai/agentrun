// scripts/pack-stage.mjs lays what npm packs for this package: tsc's dist with its JavaScript bundled by esbuild. The
// tests elsewhere run tsc's dist; these run the bundle, laid under the package's node_modules so it resolves its dependencies as an
// install does, and hold it to what reaches it by path: each entry, each file the server names through serveFile, a
// server that starts from it and runs an agent to the end, and the runner's bundle (scripts/bundle-runner.mjs) bundled from
// it as the image bundles it, whose runner runs one in a process started from that bundle.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packDirectory } from "../../../scripts/pack-packages.mjs";
import { ALONE, ENTRIES, stage } from "../scripts/pack-stage.mjs";
import { bundleRunner, OUT as RUNNER_BUNDLE } from "../scripts/bundle-runner.mjs";
import { agent, client, FAUX, follow, printed, scratch } from "./support.mjs";

const PACKAGE = fileURLToPath(new URL("../", import.meta.url));
const TOKEN = `ar_test_${"b".repeat(40)}`;

/** The bundle, laid once in a folder under the package's node_modules: its imports resolve from there up, as an installed
 *  package's do, and no scan of the workspace's packages meets it. */
let laid;
async function bundled() {
  laid ??= (async () => {
    const out = join(PACKAGE, "node_modules", `.serve-pack-stage-${process.pid}`);
    process.once("exit", () => rmSync(out, { recursive: true, force: true }));
    return { out, ...(await stage(PACKAGE, out)) };
  })();
  return laid;
}

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));

test("each entry keeps its path under dist/, tsc's other JavaScript is left only as shared chunks, and every other file of dist/ is as the build left it", async () => {
  const { out, written } = await bundled();
  for (const [entry, why] of Object.entries({ ...ENTRIES, ...ALONE })) assert.ok(written.includes(`dist/${entry}.js`), `dist/${entry}.js stays a file of its own (${why})`);
  const isScript = (file) => /\.m?js$/.test(file);
  const compiled = (file) => [".ts", ".tsx", ".mts", ".js", ".mjs"].some((extension) => existsSync(join(PACKAGE, "src", `${file.slice("dist/".length).replace(/\.m?js$/, "")}${extension}`)));
  // The runner's bundle (scripts/bundle-runner.mjs) is never packed: the image bundles it from the laid package.
  assert.ok(!written.some((file) => file.startsWith("dist/runner-bundle/")) && !existsSync(join(out, "dist", "runner-bundle")), "the runner's bundle is not packed");
  const built = walk(join(PACKAGE, "dist")).map((file) => relative(PACKAGE, file)).filter((file) => !file.startsWith("dist/runner-bundle/"));
  const kept = built.filter((file) => !(isScript(file) && compiled(file)));
  assert.ok(kept.some((file) => /^dist\/console\/assets\/index-.+\.js$/.test(file)), "the console's scripts are among the files kept");
  for (const file of kept) assert.ok(readFileSync(join(out, file)).equals(readFileSync(join(PACKAGE, file))), `${file} is in the stage as the build left it`);
  const scripts = walk(join(out, "dist")).map((file) => relative(out, file)).filter(isScript).sort();
  assert.deepEqual(scripts, [...written.filter(isScript), ...kept.filter(isScript)].sort(), "the JavaScript under dist/ is the bundle's and the scripts no module of src/ built");
  assert.ok(written.filter(isScript).every((file) => file.startsWith("dist/chunks/") || Object.keys({ ...ENTRIES, ...ALONE }).includes(file.slice("dist/".length, -".js".length))), "each of the bundle's files is an entry, a file bundled alone, or a shared chunk");
});

test("every file the server names through serveFile, and every file the package's manifest points at, is in the bundle", async () => {
  const { out } = await bundled();
  const named = new Set();
  // Any quote: "…", '…' or `…`. A template names the folder before its first ${…}, which must be there.
  for (const file of walk(join(PACKAGE, "src")).filter((path) => path.endsWith(".ts"))) {
    for (const [, , path] of readFileSync(file, "utf8").matchAll(/serve(?:File|Path)\((["'`])(.*?)\1\)/g)) named.add(path.includes("${") ? path.slice(0, path.indexOf("${")) : path);
  }
  assert.ok(named.size > 15, `serveFile names ${named.size} paths`);
  for (const path of named) assert.ok(existsSync(join(out, path)), `${path}, which src/ names through serveFile`);
  const manifest = JSON.parse(readFileSync(join(out, "package.json"), "utf8"));
  const targets = [manifest.main, ...Object.values(manifest.exports).flatMap((value) => (typeof value === "string" ? [value] : Object.values(value))), ...Object.values(manifest.bin)];
  for (const target of targets) assert.ok(existsSync(join(out, target)), `${target}, which package.json points at`);
});

test("no file of the bundle imports a relative path outside the package, or one that is not there", async () => {
  const { out } = await bundled();
  for (const file of walk(join(out, "dist")).filter((path) => /\.(?:m?js)$/.test(path))) {
    for (const [, spec] of readFileSync(file, "utf8").matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const target = resolve(dirname(file), spec);
      assert.ok(target.startsWith(`${out}/`), `${relative(out, file)} imports ${spec}, outside the package`);
      assert.ok(existsSync(target), `${relative(out, file)} imports ${spec}, which the bundle does not hold`);
    }
  }
});

test("the pane account image check can load its runner modules from the staged package", async () => {
  const { out } = await bundled();
  const { mirrorThreads, ROLLOUT } = await import(pathToFileURL(join(out, "dist", "runner", "pane-loop.js")).href);
  const { RUN_SLOTS, Slots, takePaneSlot } = await import(pathToFileURL(join(out, "dist", "runner", "run-child-host.js")).href);
  assert.equal(typeof mirrorThreads, "function");
  assert.equal(typeof ROLLOUT, "string");
  assert.ok(Number.isInteger(RUN_SLOTS) && RUN_SLOTS > 0);
  assert.equal(typeof Slots, "function");
  assert.equal(typeof takePaneSlot, "function");
});

test("serveFile in the bundle names the bundle's own root, whichever file of dist/ its code landed in", async () => {
  const { out } = await bundled();
  const { readPackages } = await import(pathToFileURL(join(out, "dist", "templates.js")).href);
  assert.ok(readPackages().length > 0, "a derived image's templates step reads the packaged templates through the bundle");
  const { HARNESS_INSTALLS, bakedDirOf } = await import(pathToFileURL(join(out, "dist", "harness-install.js")).href);
  assert.equal(typeof bakedDirOf, "function");
  assert.ok(Object.keys(HARNESS_INSTALLS).length > 0);
});

const HOST = "dist/runner/script-host.js";
const relativeImports = (file) => [...readFileSync(file, "utf8").matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)].map(([, spec]) => spec);

test("the script host is a file of its own that imports nothing of the server, so of the package a jailed script's child reads it and the manifest alone", async () => {
  const { out, written } = await bundled();
  assert.ok(written.includes(HOST), `${HOST} stays a file of its own: the script jail execs it by path`);
  assert.deepEqual(relativeImports(join(out, HOST)), [], `${HOST} imports no chunk: the jail lets its child read nothing else of the package`);
  const { readsFor } = await import(pathToFileURL(join(out, "dist", "runner", "script-jail.js")).href);
  const workflow = "dist/runner/code-wasm-worker.js";
  assert.deepEqual(relativeImports(join(out, workflow)), [], "the jailed workflow worker imports no chunk");
  assert.deepEqual(readsFor("workflow").filter(path => path.startsWith(`${out}/`)).map(path => relative(out, path)).sort(), [workflow, "package.json"]);
  for (const language of ["javascript", "python"]) {
    const reads = readsFor(language);
    for (const path of reads) assert.ok(existsSync(path), `${language}: the jail is to let its child read ${path}, which is not there`);
    assert.deepEqual(reads.filter((path) => path.startsWith(`${out}/`)).map((path) => relative(out, path)).sort(), [HOST, "package.json"], `${language}: of the package, its child reads the host and the manifest`);
  }
});

test("a codemode script runs jailed from the bundle, in a child on the bundle's own host", { skip: (process.platform !== "linux" && "a jail is Linux's") || (!process.env.AGENTRUN_SCRIPT_JAIL_PATH && "needs AGENTRUN_SCRIPT_JAIL_PATH, a built agentrun-jail (CI's runas job sets it)"), timeout: 120_000 }, async (t) => {
  const { out } = await bundled();
  const { metaTools } = await import(pathToFileURL(join(out, "dist", "runner", "meta-tools.js")).href);
  const { keepWarmChild, SCRIPT_JAIL_ENV } = await import(pathToFileURL(join(out, "dist", "runner", "script-jail.js")).href);
  const was = process.env[SCRIPT_JAIL_ENV];
  process.env[SCRIPT_JAIL_ENV] = "required";
  keepWarmChild(false);
  t.after(() => {
    keepWarmChild(false);
    if (was === undefined) delete process.env[SCRIPT_JAIL_ENV];
    else process.env[SCRIPT_JAIL_ENV] = was;
  });
  /** The host each child of this process runs, by the path on its command line. */
  const hosts = () =>
    readdirSync(`/proc/${process.pid}/task`)
      .flatMap((task) => readFileSync(`/proc/${process.pid}/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean))
      .flatMap((pid) => {
        try {
          return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter((arg) => arg.endsWith("/script-host.js"));
        } catch {
          return [];
        }
      });
  const tool = { name: "read_file", description: "Read a file.", inputSchema: { type: "object", properties: {} }, replay: "never", call: async () => ({ text: "read" }) };
  const [codemode] = metaTools({ tools: () => [tool], granted: async () => true, codemode: true, discovery: { search: false, call: false } });
  for (const [language, script] of [
    ["javascript", 'await tools.read_file({});\nreturn "done";'],
    ["python", 'await tools.read_file({})\nreturn "done"'],
  ]) {
    const calls = [];
    const seen = [];
    const nested = {
      call: async (name) => {
        calls.push(name);
        seen.push(...hosts());
        return { text: `${name} ran`, fresh: true };
      },
      memo: async (_key, value) => value,
    };
    const answer = await codemode.call({ script, language }, { signal: new AbortController().signal, nested });
    assert.equal(answer.structured, "done", `${language}: ${answer.text}`);
    assert.deepEqual(calls, ["read_file"], language);
    assert.deepEqual(seen, [join(out, HOST)], `${language}: the script ran in a child of this process on the bundle's host`);
  }
});

test("a Claude pane's shell prefix in the bundle imports nothing of it and runs as a program", async () => {
  // The pane's jail reads the prefix's folder alone (runner/claude-attach.ts claudeJailed): a shared chunk it imported
  // would be out of its reach, and a main guard in a chunk would never run.
  const { out } = await bundled();
  const prefix = join(out, "dist", "runner", "pane-sh.js");
  const text = readFileSync(prefix, "utf8");
  assert.deepEqual([...text.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']*)["']/g)].map((m) => m[1]), [], "no import of the bundle's own files");
  const child = spawn(process.execPath, [prefix, "true"], { env: { PATH: process.env.PATH ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (data) => (err += data));
  const [code] = await once(child, "exit");
  assert.equal(code, 126, "run outside a pane, it says so and exits 126");
  assert.match(err, /runs in no pane/);
});

test("two packs of the same build, each staged in a folder of its own, are the same bytes", { timeout: 300_000 }, async (t) => {
  // The release takes the merge queue's archives only when its own build packs each byte for byte, and its preflight repacks
  // the package to bind the build to the verified archive: a bundle that held where it was staged would match neither.
  const packs = [];
  for (let run = 0; run < 2; run++) {
    const out = mkdtempSync(join(tmpdir(), "serve-pack-twice-"));
    t.after(() => rmSync(out, { recursive: true, force: true }));
    const packed = await packDirectory(PACKAGE, out);
    packs.push({ files: packed.files.length, sha256: createHash("sha256").update(readFileSync(join(out, packed.filename))).digest("hex") });
  }
  assert.deepEqual(packs[1], packs[0]);
});

test("a server started from the bundle's cli.js runs an agent on the faux model to the end", { timeout: 120_000 }, async (t) => {
  const { out } = await bundled();
  const data = join(await scratch(t), "agents");
  const child = spawn(process.execPath, [join(out, "dist", "cli.js"), "--data", data, "--port", "0", "--faux", FAUX], { env: { ...process.env, AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: TOKEN }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await exited;
  });
  const printedOut = await printed(child, /^Open /m);
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(printedOut)[1]);
  const api = client(`http://127.0.0.1:${port}/v2`, TOKEN);
  assert.equal((await api("POST", "/agents", agent("plain"))).status, 201);
  const run = await api("POST", "/agents/plain/runs", { input: { content: "Say hello." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { last, rows } = await follow(api, run.body.run_id, ["completed", "failed", "cancelled"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify((await api("GET", `/runs/${run.body.run_id}`)).body));
  assert.ok(JSON.stringify(rows).includes("On Say hello.: done."), "the faux model's answer");
});

test("the runner's bundle, bundled from the stage as the image bundles it: its runner claims a run beside a server started from the stage, and runs it in a process started from that bundle", { skip: process.platform !== "linux" && "reads the run's process's arguments from /proc", timeout: 240_000 }, async (t) => {
  const { out } = await bundled();
  const { imports } = await bundleRunner(out);
  t.after(() => rmSync(join(out, RUNNER_BUNDLE), { recursive: true, force: true }));
  // esbuild's own list of each file's imports: the bundle holds its dependencies' code, whose strings may read as imports.
  for (const [file, imported] of imports) for (const target of imported) assert.ok(target.startsWith(`${join(out, RUNNER_BUNDLE)}/`) && existsSync(target), `${relative(out, file)} imports ${relative(out, target)}, which the runner's bundle does not hold`);
  const data = join(await scratch(t), "agents");
  const home = await scratch(t);
  const base = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), AGENTRUN_SEAL_KEY: Buffer.alloc(32, 3).toString("base64"), AGENTRUN_RUN_USER: "same" };
  const children = [];
  t.after(async () => {
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
    }
  });
  const server = spawn(process.execPath, [join(out, "dist", "cli.js"), "--data", data, "--port", "0", "--no-runner", "--faux", FAUX], { env: { ...base, AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: TOKEN }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(server);
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(await printed(server, /^agentrun-serve on /m))[1]);
  const bundle = join(out, "dist", "runner-bundle");
  const runner = spawn(process.execPath, [join(bundle, "bin.js"), "--data", data, "--name", "packed", "--faux", FAUX], { env: base, stdio: ["ignore", "pipe", "pipe"] });
  children.push(runner);
  await printed(runner, /^Runner packed ready: /m);
  const api = client(`http://127.0.0.1:${port}/v2`, TOKEN);
  assert.equal((await api("POST", "/agents", agent("plain"))).status, 201);
  const run = await api("POST", "/agents/plain/runs", { input: { content: "Say hello." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const seen = new Set();
  const look = setInterval(() => {
    for (const task of readdirSync(`/proc/${runner.pid}/task`)) {
      for (const pid of readFileSync(`/proc/${runner.pid}/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean)) {
        try {
          seen.add(readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" "));
        } catch {}
      }
    }
  }, 50);
  t.after(() => clearInterval(look));
  const { last } = await follow(api, run.body.run_id, ["completed", "failed", "cancelled"], { deadlineMs: 90_000 });
  clearInterval(look);
  assert.equal(last.status, "completed", JSON.stringify((await api("GET", `/runs/${run.body.run_id}`)).body));
  const runChildren = [...seen].filter((line) => line.includes("run-child.js"));
  assert.ok(runChildren.length > 0, `the run's process was seen among the runner's children: ${[...seen].join(" | ")}`);
  for (const line of runChildren) assert.ok(line.includes(`--import ${pathToFileURL(join(bundle, "secrets.js")).href} ${join(bundle, "run-child.js")}`), `the run's process started from the stage's runner bundle: ${line}`);
});
