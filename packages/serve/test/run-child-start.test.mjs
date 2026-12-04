// What a run's own process loads before its claim starts (dist/runner/run-child.js's imports, its "child.import" step),
// and what it loads apart, later. Each module below was cut from that start; a test here fails when an import puts one
// back. secretlint, cut from it too, loads as the start ends (startSecretlint) and every scan waits for it: a load that
// fails refuses each scan and each checkpoint that waited for it, never reads as "no secrets", and the next scan loads again.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "run-child-start-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

/** Runs `source` (an ES module) in a node of its own, after `hooks` (a module that registers node:module hooks, or
 *  nothing), in serve's own folder: what it prints, parsed. */
function inNode(name, source, hooks = "") {
  const file = join(scratch, `${name}.mjs`);
  writeFileSync(file, source);
  const args = [];
  if (hooks) {
    writeFileSync(join(scratch, `${name}-hooks.mjs`), hooks);
    args.push("--import", join(scratch, `${name}-hooks.mjs`));
  }
  const ran = spawnSync(process.execPath, [...args, file], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 60_000 });
  assert.equal(ran.status, 0, `${name}: ${ran.stderr}`);
  return JSON.parse(ran.stdout.trim().split("\n").at(-1));
}

/** Every module a run's process loads before its body starts: each import of run-child.js, in order, recorded by a
 *  load hook (its body is not run: it opens the runner's channel on descriptor 4). */
const loaded = inNode("header", `
const { readFileSync } = await import("node:fs");
const child = ${JSON.stringify(join(dist, "runner", "run-child.js"))};
const specifiers = [...readFileSync(child, "utf8").matchAll(/^import .* from "([^"]+)";/gm)].map((m) => m[1]).filter((s) => !s.startsWith("node:"));
if (specifiers.length < 10) throw new Error("run-child.js's imports were not read: " + specifiers.length);
for (const specifier of specifiers) await import(new URL(specifier, "file://" + child).href);
console.log(JSON.stringify(globalThis.__loaded));
`, `
import { registerHooks } from "node:module";
globalThis.__loaded = [];
registerHooks({ load(url, context, next) { globalThis.__loaded.push(url); return next(url, context); } });
`);

const has = (part) => loaded.filter((url) => url.includes(part));

test("a run's process loads its own modules at its start: the run child's imports are read (a check of this test)", () => {
  assert.ok(loaded.length > 500, `${loaded.length} modules`);
  for (const part of ["/dist/runner/run-child-deps.js", "/dist/runner/run-env.js", "/dist/secret-cut.js", "/dist/adapter-facts.js"]) assert.equal(has(part).length, 1, part);
});

test("the server's module and its OpenAPI document are not loaded at a run's start: the importer's port is listen-first's", () => {
  assert.deepEqual([...has("/serve/dist/server.js"), ...has("/serve/dist/openapi.js")], []);
});

test("the runner's own module is not loaded at a run's start: the run environment is run-env's", () => {
  assert.deepEqual(has("/serve/dist/runner/main.js"), []);
});

test("the MCP server SDK is not loaded at a run's start: the computer's MCP handler loads it on its first request", () => {
  assert.deepEqual(has("@modelcontextprotocol/server"), []);
});

test("the ACP harnesses' adapters are not loaded at a run's start: the harness table reads their facts alone", () => {
  assert.ok(has("run-adapters-acp/dist/harness-facts.js").length === 1 || has("agentrun-harness-acp/dist/harness-facts.js").length === 1, "the facts entry is read");
  assert.deepEqual([...has("acp/dist/index.js"), ...has("acp/dist/adapter.js")], []);
});

test("secretlint is not loaded at a run's start: it loads apart, started as the start ends", () => {
  assert.deepEqual(has("@secretlint/"), []);
  assert.match(readFileSync(join(dist, "runner", "run-child.js"), "utf8"), /\nstartSecretlint\(\);\n/);
});

test("the harness table's ACP rows are the package's own facts, read from its harness-facts entry", async () => {
  const [{ GOOSE_FACTS, CURSOR_FACTS, AGY_FACTS }, acp] = await Promise.all([import("../dist/adapter-facts.js"), import("@parcha/agentrun-harness-acp")]);
  assert.equal(GOOSE_FACTS, acp.gooseFacts);
  assert.equal(CURSOR_FACTS, acp.cursorFacts);
  assert.equal(AGY_FACTS, acp.agyFacts);
});

test("a process's first scan runs with secretlint's profiler off, and leaves no performance marks", () => {
  // The pinned profiler starts off; one that started on would record every scan (and an older one left marks). It is
  // switched on here before anything of serve loads, so only the scan's own load can switch it off.
  const first = inNode("first-scan", `
const { secretLintProfiler } = await import(${JSON.stringify(import.meta.resolve("@secretlint/profiler"))});
secretLintProfiler.setEnabled(true);
const { secretsIn } = await import(${JSON.stringify(join(dist, "secret-cut.js"))});
const found = await secretsIn("token " + ["gh", "p"].join("") + "_" + "a1B2c3D4e5F6g7H8i9J0".repeat(2).slice(0, 36));
console.log(JSON.stringify({ found: found.length, enabled: secretLintProfiler.isEnabled, recorded: secretLintProfiler.getStats().length, marks: performance.getEntriesByType("mark").length }));
`);
  assert.deepEqual(first, { found: 1, enabled: false, recorded: 0, marks: 0 });
});

test("when secretlint fails to load, every scan throws and a project checkpoint refuses (nothing reads it as no secrets), and a later scan loads it again", () => {
  const seen = inNode("load-fails", `
const { lintFinds, secretlintRuleIds, secretsIn, startSecretlint } = await import(${JSON.stringify(join(dist, "secret-cut.js"))});
const { captureProject } = await import(${JSON.stringify(join(dist, "source-sync", "capture-project.js"))});
const { localWorkspace } = await import(${JSON.stringify(join(dist, "workspace", "index.js"))});
const { sourceSnapshotDigest } = await import(${JSON.stringify(join(dist, "native", "source-snapshot-types.js"))});
const { mkdtemp } = await import("node:fs/promises");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
let unhandled = 0;
process.on("unhandledRejection", () => void (unhandled += 1));
startSecretlint();
await new Promise((resolve) => setTimeout(resolve, 200));
const why = async (promise) => { try { await promise; return "resolved"; } catch (error) { return String(error?.message ?? error); } };
const root = await mkdtemp(join(tmpdir(), "load-fails-"));
const work = localWorkspace(root);
await work.write("notes.txt", "plain words, no key here\\n");
const value = { version: 1, complete: true, source: { runtime: "codex", machine_id: "fixture", project: "/fixture/project", selector: { kind: "project" } }, entries: [], blobs: {},
  instructions: { text: "", layers: [] }, skills: [], configuration: { model: "fixture-model", tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [] };
console.log(JSON.stringify({
  unhandled,
  secretsIn: await why(secretsIn("plain words, no key here")),
  again: await why(secretsIn("plain words, no key here")),
  lintFinds: await why(lintFinds("plain words")),
  ruleIds: await why(secretlintRuleIds()),
  checkpoint: await why(captureProject({ workspace: work, baseline: { ...value, digest: sourceSnapshotDigest(value) }, exclude: [] })),
  // The module can be found again: a failed load was not kept, so the next scan loads it and finds the key.
  recovered: await (globalThis.__secretlintMissing = false, secretsIn("token " + ["gh", "p"].join("") + "_" + "a1B2c3D4e5F6g7H8i9J0".repeat(2).slice(0, 36))).then((found) => found.length, (error) => String(error?.message ?? error)),
}));
`, `
import { registerHooks } from "node:module";
globalThis.__secretlintMissing = true;
registerHooks({ resolve(specifier, context, next) { if (globalThis.__secretlintMissing && specifier === "@secretlint/core") throw new Error("secretlint is not installed (test)"); return next(specifier, context); } });
`);
  assert.equal(seen.unhandled, 0, "the early start leaves no rejection unhandled");
  for (const key of ["secretsIn", "again", "lintFinds", "ruleIds", "checkpoint"]) assert.match(seen[key], /secretlint is not installed \(test\)/, key);
  assert.equal(seen.recovered, 1, "once secretlint loads, the next scan finds the key: a failed load is not kept");
});
