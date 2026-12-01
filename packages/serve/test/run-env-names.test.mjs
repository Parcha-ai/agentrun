// Two lints over the packages' sources (packages/*/src, tests left out) that keep a child's environment explicit.
//
// The variables code reads by name: each is one a run's process is started with (runner/run-env.ts forRun), a secret (a
// run's come on its pipe, fd 3), or named below as a variable no run reads, with why. A run-side setting missing from the
// allowlist would be cut from the run that reads it; this fails first.
//
// The calls that start a child (node:child_process): each passes an `env` of its own, so none inherits the whole
// environment of the process that starts it, whose environment may hold the server's or the runner's secrets and the
// platform's variables. The calls that do not are listed below by file, with why; the list only shrinks: a new call
// without `env`, or a listed one gone, fails.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";

const { forRun } = await import("../dist/runner/run-env.js");
const { SECRET_NAMES } = await import("../dist/secrets.js");
const { keyShaped } = await import("../dist/secret-name.js");

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));

/** The packages' source files: .ts and .mts under each package's src, no test, fixture or declaration. */
function sources() {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { if (!/^(node_modules|dist|test|tests|testing|__tests__|fixtures)$/.test(name)) walk(path); }
      else if (/\.(ts|mts)$/.test(name) && !/\.(test|spec)\.|\.d\.ts$/.test(name)) files.push(path);
    }
  };
  // Every package's src, and this test's own package's (where that is a copy, under another name).
  const roots = new Set([...readdirSync(PACKAGES).filter((pkg) => !pkg.startsWith(".")).map((pkg) => join(PACKAGES, pkg, "src")), fileURLToPath(new URL("../src/", import.meta.url)).replace(/\/$/, "")]);
  for (const src of roots) {
    try { if (statSync(src).isDirectory()) walk(src); } catch { /* a package with no src */ }
  }
  return files.map((path) => ({ file: relative(PACKAGES, path), source: ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true) }));
}
const SOURCES = sources();

/** Variables code reads by name that no run's process is started with, each with why: by name, and by family. */
const NOT_FOR_RUN = {
  INIT_CWD: "npm's folder for the conformance command a developer runs (runner/conformance), never a run",
};
const NOT_FOR_RUN_FAMILIES = {
  OTEL_: "the runner's own telemetry export: runner/main.ts keeps every OTEL_* to the runner (RUNNER_ONLY), before run-env.ts",
};
const notForRun = (name) => name in NOT_FOR_RUN || Object.keys(NOT_FOR_RUN_FAMILIES).some((family) => name.startsWith(family));

const N = "([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|PATH|HOME|TMPDIR|TZ|LANG|USER|SHELL|TERM)";
const READS = [
  new RegExp(`\\benv(?:\\?\\.|\\.)${N}\\b`, "g"),
  new RegExp(`\\benv\\[\\s*["'\`]${N}["'\`]\\s*\\]`, "g"),
  new RegExp(`\\b[A-Z0-9_]*_ENV\\b\\s*(?::[^=\\n]+)?=\\s*["'\`]${N}["'\`]`, "g"),
  new RegExp(`envValue\\([^,]+,\\s*["'\`]${N}["'\`]`, "g"),
  new RegExp(`\\bEnv\\(\\s*["'\`]${N}["'\`]`, "g"),
];
const printer = ts.createPrinter({ removeComments: true });

/** Each variable name the sources read (as env.NAME, env["NAME"], a *_ENV constant naming it, envValue(env, "NAME") or
 *  Env("NAME")), comments left out, with the files that read it. */
function readNames() {
  const where = new Map();
  for (const { file, source } of SOURCES) {
    const text = printer.printFile(source);
    for (const re of READS) for (const match of text.matchAll(re)) where.set(match[1], [...(where.get(match[1]) ?? []), file]);
  }
  return where;
}

test("every variable the packages read by name is one a run's process is started with, a secret, or named as no run's", () => {
  const reads = readNames();
  assert.ok(reads.size > 100 && reads.has("AGENTRUN_TELEMETRY") && reads.has("DOCKER_HOST"), `the scan finds the packages' reads (${reads.size})`);
  const unlisted = [...reads.keys()].filter((name) => !forRun(name, "") && !SECRET_NAMES.includes(name) && !keyShaped(name) && !notForRun(name));
  assert.deepEqual(unlisted.map((name) => `${name} (${[...new Set(reads.get(name))].join(", ")})`), [], "a variable read by name that is neither passed to a run (run-env.ts) nor named as no run's");
  for (const name of Object.keys(NOT_FOR_RUN)) {
    assert.equal(forRun(name, ""), false, `${name} is named as no run's, yet run-env.ts passes it`);
    assert.ok(reads.has(name), `${name} is named as no run's, yet nothing reads it: take it off the list`);
  }
  for (const family of Object.keys(NOT_FOR_RUN_FAMILIES)) {
    const read = [...reads.keys()].filter((name) => name.startsWith(family));
    assert.ok(read.length > 0, `${family}* is named as no run's, yet nothing reads one: take it off the list`);
    assert.deepEqual(read.filter((name) => forRun(name, "")), [], `${family}* is named as no run's, yet run-env.ts passes these`);
  }
});

/** The calls that start a child without an `env` of their own, by file, each with why. Only shrinks. */
const INHERITS = {
  "computer/src/local-supervisor.ts": [1, "Chrome inherits the local browser's supervisor's environment, which the provider already cut to what Chrome reads (local-chrome.ts chromeEnv, CHROME_ENV_NAMES)"],
  "pi-browser/src/providers/cdp.ts": [2, "the library's own local-Chrome provider, which agentrun does not start (it inherits its caller's environment), and taskkill on Windows"],
  "run-adapters/src/host/parent-watch.ts": [1, "the watcher a harness's process is wrapped in hands it the environment the watcher was started with, which its starter set"],
  "run-adapters/src/host/pinned-binary.ts": [2, "its options come from runOptions, which sets env: probe.env"],
};

const STARTS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);

/** Per file, the calls of node:child_process that start a child with no `env` in an options object written at the call. */
function inheriting() {
  const found = {};
  for (const { file, source } of SOURCES) {
    const named = new Map();
    const spaces = new Set();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !/^(node:)?child_process$/.test(statement.moduleSpecifier.text) || !statement.importClause) continue;
      const { name, namedBindings } = statement.importClause;
      if (name) spaces.add(name.text);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) spaces.add(namedBindings.name.text);
      if (namedBindings && ts.isNamedImports(namedBindings)) for (const element of namedBindings.elements) { const own = (element.propertyName ?? element.name).text; if (STARTS.has(own)) named.set(element.name.text, own); }
    }
    if (named.size === 0 && spaces.size === 0) continue;
    const calls = [];
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const fn = ts.isIdentifier(callee) ? named.get(callee.text)
          : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && spaces.has(callee.expression.text) && STARTS.has(callee.name.text) ? callee.name.text : undefined;
        if (fn) {
          const [, second, third] = node.arguments;
          const options = fn === "exec" || fn === "execSync" ? second : second && !ts.isObjectLiteralExpression(second) ? third : second;
          const hasEnv = options && ts.isObjectLiteralExpression(options) && options.properties.some((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText(source) === "env");
          if (!hasEnv) calls.push(`${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}:${fn}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (calls.length) found[file] = calls;
  }
  return found;
}

test("every call that starts a child passes it an environment of its own, but the few listed with why", () => {
  const found = inheriting();
  for (const [file, calls] of Object.entries(found)) {
    const [allowed] = INHERITS[file] ?? [0];
    assert.ok(calls.length <= allowed, `${file} starts a child that inherits its process's whole environment (${calls.join(", ")}): pass it an env (helper-env.ts helperEnv, secrets.ts withoutSecrets)`);
  }
  for (const [file, [allowed]] of Object.entries(INHERITS)) assert.equal(found[file]?.length ?? 0, allowed, `${file} is listed with ${allowed} such calls: make the list match (it only shrinks)`);
});

test("the spawn lint sees a call with no env, with env in a spread only, and passes one with env", () => {
  const probe = (text) => {
    const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
    SOURCES.push({ file: "probe/src/probe.ts", source });
    try { return inheriting()["probe/src/probe.ts"] ?? []; } finally { SOURCES.pop(); }
  };
  assert.deepEqual(probe(`import { spawn } from "node:child_process";\nspawn("x", ["a"], { stdio: "ignore" });`), ["2:spawn"]);
  assert.deepEqual(probe(`import * as cp from "child_process";\ncp.execFileSync("x", [], { ...(t ? { env: {} } : {}) });`), ["2:execFileSync"]);
  assert.deepEqual(probe(`import { execFile as run } from "node:child_process";\nrun("x", ["a"], { env: {} }, () => {});\nrun("y", { env });`), []);
});

/** Each name pi-ai's providers' auth asks for (its own table, and what each provider's auth reads): a run's model reads
 *  them in the run's process, where only what the allowlist passes is. */
async function piAiNames() {
  const { findEnvKeys } = await import("@earendil-works/pi-ai/compat");
  const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
  const { withLocalModels } = await import("../dist/local-models.js");
  const every = new Proxy({}, { get: () => "set" });
  const names = new Set();
  for (const { id } of withLocalModels(builtinModels()).getProviders()) {
    await withLocalModels(builtinModels({ authContext: { env: async (name) => void names.add(name), fileExists: async () => false } })).getAuth(id);
    for (const name of findEnvKeys(id, every) ?? []) names.add(name);
  }
  return names;
}

test("every name a run's model's provider reads beside its key reaches the run's process: pi-ai's providers' settings are on the allowlist, their keys come on the pipe", async () => {
  const names = await piAiNames();
  assert.ok(names.has("GOOGLE_CLOUD_PROJECT") && names.has("OPENAI_API_KEY"), `pi-ai's providers' names (${names.size})`);
  const cut = [...names].filter((name) => !forRun(name, "") && !SECRET_NAMES.includes(name) && !keyShaped(name));
  assert.deepEqual(cut, [], "a provider's setting the allowlist would cut from the run that reads it: add it to run-env.ts RUN_SETTINGS");
});
