// scripts/test-run.mjs, the runner of CI's Postgres suite and of its test steps that are no shard, on small test files of its own: the log ends
// with the failed tests and the totals however slowly it is read, and tests that did not run are no pass.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readResults } from "../scripts/test-run-results.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const runner = new URL("../scripts/test-run.mjs", import.meta.url).href;

/** Runs `sources` (name to text) as test files, reading the log `pause` ms after each piece: the exit code, the log, its stderr, the results kept. */
async function run(t, sources, { pause = 0, flags = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "test-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = Object.entries(sources).map(([name, text]) => {
    const file = join(dir, `${name}.test.mjs`);
    writeFileSync(file, `import { describe, test } from "node:test";\n${text}\n`);
    return file;
  });
  const env = { ...process.env };
  // A nested `node --test` under a test runner (NODE_TEST_CONTEXT set) reports to its parent and runs nothing here.
  delete env.NODE_TEST_CONTEXT;
  const folder = join(dir, "kept");
  const script = `const { runTests } = await import(${JSON.stringify(runner)}); process.exitCode = await runTests(${JSON.stringify({ root, files, flags, folder })});`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env, stdio: ["ignore", "pipe", "pipe"] });
  const code = new Promise((resolve) => child.on("close", resolve));
  let log = "";
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
  child.stdout.setEncoding("utf8");
  for await (const chunk of child.stdout) {
    log += chunk;
    if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
  }
  return { code: await code, log, errors, kept: readFileSync(join(folder, "results.ndjson"), "utf8") };
}

const last = (log) => log.trimEnd().split("\n").at(-1);

test("a log read slowly still ends with the failed test, its error and the totals, and holds every result, of files that leave a handle open", { timeout: 60_000 }, async (t) => {
  const many = (name, end = "") => `setInterval(() => {}, 1000);\nfor (let i = 0; i < 400; i++) test(\`${name} \${i} ${"x".repeat(200)}\`, () => { ${end} });`;
  const { code, log, kept } = await run(t, {
    a: 'test("slow first", () => new Promise((resolve) => setTimeout(resolve, 1500)));',
    b: many("b"), c: many("c"), d: many("d"), e: many("e", 'if (i === 399) throw new Error("the last one failed");'),
  }, { pause: 5, flags: ["--test-force-exit"] });
  assert.equal(code, 1);
  assert.equal(last(log), "test-run: 5 of 5 files ended; 1601 tests, 1600 passed, 1 failed, 0 cancelled, 0 skipped, 0 todo");
  assert.match(log, /^test-run: FAILED e 399 x+ \(.*e\.test\.mjs:3\)$/m);
  assert.match(log, /Error: the last one failed/, "the error is in the runner's text");
  assert.doesNotMatch(log, /INCOMPLETE/);
  assert.equal(log.match(/^✔ [b-e] \d+ x/gm).length, 1599, "each passed test is in the log");
  assert.equal(kept.match(/"type":"(?:pass|fail)"/g).length, 1601, "and each result in the kept file");
});

for (const flags of [[], ["--test-force-exit"]]) test(`a file that ends before its last test, with exit code 0, fails the run and is named${flags.map((flag) => ` (${flag})`)}`, { timeout: 60_000 }, async (t) => {
  const { code, log } = await run(t, {
    whole: 'test("one", () => {});',
    cut: 'test("ran", () => {});\ntest("ends the process", async () => { await new Promise((resolve) => setTimeout(resolve, 50)); process.exit(0); });\ntest("never ran", () => {});',
  }, { flags });
  assert.equal(code, 1);
  assert.match(log, /^test-run: INCOMPLETE .*cut\.test\.mjs /m);
  assert.doesNotMatch(log, /INCOMPLETE .*whole\.test\.mjs/);
  assert.match(last(log), /^test-run: 1 of 2 files ended; /);
});

test("a file that ends before its first test, which node's runner counts as one passed test, fails the run and is named", { timeout: 60_000 }, async (t) => {
  const { code, log } = await run(t, { early: 'process.exit(0);\ntest("never ran", () => {});', whole: 'test("one", () => {});' });
  assert.equal(code, 1);
  assert.match(log, /^test-run: INCOMPLETE .*early\.test\.mjs has no end/m);
  assert.match(last(log), /^test-run: 1 of 2 files ended; 2 tests, 2 passed, 0 failed/);
});

test("the exit of a module a test file imports counts as the file's", { timeout: 60_000 }, async (t) => {
  const { code, log } = await run(t, { imports: 'test("ran", () => {});\nawait import("data:text/javascript,process.exit(0)");\ntest("never ran", () => {});' });
  assert.equal(code, 1);
  assert.match(log, /^test-run: INCOMPLETE .*imports\.test\.mjs has no end/m);
});

test("a failed test's error is printed as it fails, in the lines the runner prints at its end and no other, and counts once", { timeout: 60_000 }, async (t) => {
  const { code, log, errors, kept } = await run(t, {
    fails: `import assert from "node:assert/strict";
test("throws", () => { throw Object.assign(new Error("planted-top\\nplanted-second", { cause: new Error("planted-cause") }), { a: { b: { c: { d: "planted-deep" } } }, long: "x".repeat(20000), list: Array.from({ length: 300 }, (_, i) => i) }); });
test("differs", () => assert.deepEqual({ a: 1, s: "x".repeat(3000) }, { a: 2 }));
test("green body", (t) => { t.after(() => { throw new Error("planted-hook"); }); });
test("parent", async (t) => { await t.test("child", () => { throw new Error("planted-child"); }); });
test("known open", { todo: true }, () => { throw new Error("planted-todo"); });
test("passes", () => {});`,
  });
  assert.equal(code, 1);
  assert.deepEqual(errors.match(/^test-run: ERROR .*(?= \()/gm), ["throws", "differs", "green body", "child"].map((name) => `test-run: ERROR ${name}`));
  for (const text of ["top", "second", "cause", "hook", "child"]) assert.match(errors, new RegExp(`planted-${text}`));
  const printed = new Set(log.split("\n").map((line) => line.trim()));
  assert.deepEqual(errors.split("\n").filter((line) => !line.startsWith("test-run: ERROR ") && !printed.has(line.trim())), []);
  assert.match(last(log), /^test-run: 1 of 1 files ended; 7 tests, 1 passed, 5 failed, 0 cancelled, 0 skipped, 1 todo$/);
  assert.doesNotMatch(kept, /planted/);
});

test("the kept file holds names, results and times: no error, no skip's reason and nothing a test printed, all of which the log has", { timeout: 60_000 }, async (t) => {
  const { log, kept } = await run(t, {
    says: `test("fails", () => { console.log("planted-line"); console.error("planted-stderr"); throw new Error("planted-error", { cause: "planted-cause" }); });
test("skips", (t) => { t.diagnostic("planted-note"); t.skip("planted-reason"); });
test("later", (t) => t.todo("planted-todo"));`,
  });
  for (const text of ["line", "error", "cause", "note", "reason", "todo"]) assert.match(log, new RegExp(`planted-${text}`));
  assert.doesNotMatch(kept, /planted/);
  const rows = kept.trimEnd().split("\n").map((line) => JSON.parse(line)).filter(({ type }) => type !== "end");
  assert.deepEqual(rows.map(({ type, name, skip, todo }) => [type, name, skip, todo]), [["fail", "fails", undefined, undefined], ["pass", "skips", true, undefined], ["pass", "later", undefined, true]]);
  assert.deepEqual([...new Set(rows.flatMap(Object.keys))].sort(), ["failure", "file", "line", "ms", "name", "nesting", "of", "skip", "todo", "type"]);
});

test("suites, subtests, skipped and todo tests are a whole run", { timeout: 60_000 }, async (t) => {
  const { code, log } = await run(t, {
    mixed: `describe("a suite", () => { test("in it", async (t) => { await t.test("a subtest", () => {}); }); test.skip("skipped", () => {}); });
test("skips itself", (t) => t.skip("not here"));
test.todo("later");
test("known open", { todo: "open" }, () => { throw new Error("not a failure"); });`,
  });
  assert.doesNotMatch(log, /INCOMPLETE|FAILED/);
  assert.equal(code, 0, log);
  assert.match(last(log), /^test-run: 1 of 1 files ended; 6 tests, 2 passed, 0 failed, 0 cancelled, 2 skipped, 2 todo$/);
});

test("a test a shared helper defines counts for the file that ran it, and is named at the helper's line when it fails", { timeout: 60_000 }, async (t) => {
  const helper = 'data:text/javascript,import { test } from "node:test"; export const row = (name, run = () => {}) => test(name, run);';
  const { code, log } = await run(t, {
    one: `import { row } from ${JSON.stringify(helper)};\nrow("from the helper"); test("its own", () => {});`,
    two: `import { row } from ${JSON.stringify(helper)};\nrow("fails there", () => { throw new Error("no"); });`,
  });
  assert.equal(code, 1);
  assert.doesNotMatch(log, /INCOMPLETE/);
  assert.match(log, /^test-run: FAILED fails there \(/m);
  assert.equal(last(log), "test-run: 2 of 2 files ended; 3 tests, 2 passed, 1 failed, 0 cancelled, 0 skipped, 0 todo");
});

test("a run filtered by name passes when a file has no test of that name, and still fails when one ends early", { timeout: 60_000 }, async (t) => {
  const flags = ["--test-name-pattern=wanted"];
  const filtered = await run(t, { one: 'test("wanted", () => {}); test("other", () => {});', two: 'test("other", () => {});' }, { flags });
  assert.equal(filtered.code, 0, filtered.log);
  assert.match(last(filtered.log), /^test-run: 2 of 2 files ended; /);
  const early = await run(t, { one: 'test("wanted", () => {});', two: 'process.exit(0);' }, { flags });
  assert.equal(early.code, 1);
  assert.match(early.log, /^test-run: INCOMPLETE .*two\.test\.mjs has no end: /m);
});

test("a file whose one suite is skipped is whole, and one that ends early after a skipped suite is not", { timeout: 60_000 }, async (t) => {
  const suite = 'describe("needs a tool", { skip: "not here" }, () => { test("in it", () => {}); });';
  const whole = await run(t, { runs: 'test("runs", () => {});', skipped: suite });
  assert.equal(whole.code, 0, whole.log);
  assert.match(whole.errors, /^test-run: SKIPPED SUITE needs a tool \(.*skipped\.test\.mjs:\d+\): not here$/m);
  assert.match(whole.log, /^test-run: SKIPPED WHOLE .*skipped\.test\.mjs: it ran no test\ntest-run: 1 of 2 files skipped whole$/m);
  assert.doesNotMatch(whole.kept, /not here/);
  assert.equal(last(whole.log), "test-run: 2 of 2 files ended; 1 tests, 1 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo");
  for (const end of ['test("ends the process", () => process.exit(0));', 'process.exit(0);\ndescribe("never registered", () => { test("lost", () => {}); });']) {
    const early = await run(t, { runs: 'test("runs", () => {});', cut: `${suite}\n${end}` });
    assert.equal(early.code, 1, end);
    assert.match(early.log, /^test-run: INCOMPLETE .*cut\.test\.mjs has no end: /m);
    assert.doesNotMatch(early.log, /SKIPPED WHOLE/);
  }
});

test("a file that ended with no test fails a run without a name filter, and is named", { timeout: 60_000 }, async (t) => {
  const { code, log } = await run(t, { one: 'test("runs", () => {});', two: 'describe("empty", () => {});' });
  assert.equal(code, 1);
  assert.match(log, /^test-run: INCOMPLETE .*two\.test\.mjs counted 0 tests and gave 0 results$/m);
  // A file whose tests a filter leaves out, as node reports it: its end counts 0, and the file itself is the one result.
  const row = JSON.stringify({ type: "pass", name: "a", of: "/a" });
  const text = (rows, counts) => [JSON.stringify({ type: "end", file: "/a", counts }), ...rows, JSON.stringify({ type: "end", counts: { tests: 1 } })].join("\n");
  assert.deepEqual(readResults(text([row], { tests: 0 }), ["/a"]).missing, ["/a counted 0 tests and gave 1 results"]);
  assert.deepEqual(readResults(text([row], { tests: 0 }), ["/a"], { filtered: true }).missing, []);
  assert.deepEqual(readResults(text([row, row], { tests: 0 }), ["/a"], { filtered: true }).missing, ["/a counted 0 tests and gave 2 results"]);
  assert.equal(readResults(text([row], {}), ["/a"], { filtered: true }).missing.length, 1);
});

test("a failed subtest is named once, not its parent too", { timeout: 60_000 }, async (t) => {
  const { code, log } = await run(t, { nested: 'test("parent", async (t) => { await t.test("child", () => { throw new Error("no"); }); });' });
  assert.equal(code, 1);
  assert.deepEqual(log.match(/FAILED \S+/g), ["FAILED child"]);
});
