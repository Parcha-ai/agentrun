import assert from "node:assert/strict";
import { glob, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const src = fileURLToPath(new URL("../src", import.meta.url));
const consoleRoot = fileURLToPath(new URL("../../../apps/console", import.meta.url));
const terminal = ["completed", "failed", "cancelled"];
const waiting = ["input_required", "paused"];
const graph = [...terminal, "stopped", "escalated"];
const computer = [...terminal, "expired"];
const signature = (words) => [...words].sort().join(", ");
const wireGroups = new Set([terminal, waiting, graph, computer, [...terminal, ...waiting], [...terminal, ...waiting, "queued", "working"]].map(signature));

const storedFinal = ["ended", "stopped", "failed"];
const storedFinalSignature = signature(storedFinal);

function statusSets(source, file) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const sets = [];
  const visit = (node) => {
    if (ts.isArrayLiteralExpression(node) && node.elements.every(ts.isStringLiteralLike)) {
      const key = signature(node.elements.map(({ text }) => text));
      if (wireGroups.has(key) || key === storedFinalSignature) sets.push({ key, line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return sets;
}

test("serve shares its wire statuses and stored run states", async () => {
  const problems = [];
  const entries = await readdir(src, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
    const path = join(entry.parentPath, entry.name);
    const file = relative(src, path).split(sep).join("/");
    for (const { key, line } of statusSets(await readFile(path, "utf8"), file)) {
      const owner = key === storedFinalSignature ? "store/run-states.ts" : "run-status.ts";
      if (file !== owner) problems.push(`${file}:${line} repeats ${key}. Use ${owner}.`);
    }
  }
  assert.deepEqual(problems.sort(), []);
});

test("the wire statuses keep the order of the OpenAPI contract with serve's paused extension", async () => {
  const { STATUSES } = await import("../dist/run-status.js");
  const { openapiDocument } = await import("../dist/openapi.js");
  const contract = JSON.parse(await readFile(join(src, "openapi", "agentrun-v2.openapi.json"), "utf8"));
  const values = contract.components.schemas.RunStatus.enum;
  assert.deepEqual(STATUSES, values.toSpliced(values.indexOf("working") + 1, 0, "paused"));
  assert.deepEqual(STATUSES, openapiDocument(() => undefined).components.schemas.RunStatus.enum);
});

test("the final stored run states preserve both SQL orders", async () => {
  const { FINAL_RUN_STATES, FINAL_SQL, FINAL_SQL_BY_NAME, isFinalRunState } = await import("../dist/store/run-states.js");
  const { FINAL_STATES } = await import("../dist/store/store.js");
  assert.deepEqual(FINAL_RUN_STATES, storedFinal);
  assert.equal(FINAL_STATES, FINAL_RUN_STATES);
  assert.equal(FINAL_SQL, "'ended', 'stopped', 'failed'");
  assert.equal(FINAL_SQL_BY_NAME, "'ended', 'failed', 'stopped'");
  assert.ok(FINAL_RUN_STATES.every(isFinalRunState));
  assert.ok(["queued", "working", "running", "paused", "parked", "completed", "cancelled", undefined].every(state => !isFinalRunState(state)));
});

test("the TypeScript client shares the wire status sets", async () => {
  const client = fileURLToPath(new URL("../../client/src", import.meta.url));
  const problems = [];
  const entries = await readdir(client, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
    const path = join(entry.parentPath, entry.name);
    const file = relative(client, path).split(sep).join("/");
    if (file === "run-status.ts") continue;
    for (const { key, line } of statusSets(await readFile(path, "utf8"), file)) {
      problems.push(`client/src/${file}:${line} repeats ${key}. Use run-status.ts.`);
    }
  }
  assert.deepEqual(problems.sort(), []);
});

test("the CLI and Python client use the same terminal and person-wait members", async () => {
  const { TERMINAL, PERSON_WAIT } = await import("@parcha/agentrun-client/run-status");
  const readers = [
    ["CLI", "../../agentrun/lib/follow.mjs", /^const (TERMINAL|PERSON) = new Set\(\[([^\n]*)\]\);$/gm],
    ["Python", "../../../python/agentrun/_live.py", /^(TERMINAL|PERSON) = frozenset\(\{([^\n]*)\}\)$/gm],
  ];
  for (const [reader, path, literal] of readers) {
    const source = await readFile(new URL(path, import.meta.url), "utf8");
    const sets = new Map([...source.matchAll(literal)].map(([, name, members]) => [name, JSON.parse(`[${members}]`)]));
    for (const [name, expected] of [["TERMINAL", TERMINAL], ["PERSON", PERSON_WAIT]]) {
      assert.ok(sets.has(name), `${reader} must declare ${name} as a literal set`);
      assert.deepEqual(sets.get(name).sort(), [...expected].sort(), `${reader} ${name} differs from the wire status set`);
    }
  }
});

test("the console shares its terminal run statuses", async () => {
  const copies = [];
  for await (const file of glob("src/**/*.{ts,tsx}", { cwd: consoleRoot })) {
    if (/\.(test|stories|generated)\./.test(file) || file.startsWith(join("src", "demo") + sep)) continue;
    for (const { key, line } of statusSets(await readFile(join(consoleRoot, file), "utf8"), file)) {
      if (key === signature(terminal)) copies.push({ file, line });
    }
  }
  // The console's list and waiting-status pass adopts runState's remaining copy.
  assert.deepEqual(copies.map(({ file }) => file).sort(), [join("src", "lib", "runState.ts")],
    copies.map(({ file, line }) => `${file}:${line}`).sort().join("\n"));
});

test("only the console run status module imports from the client", async () => {
  const clientRoot = fileURLToPath(new URL("../../client", import.meta.url));
  const { config } = ts.readConfigFile(join(consoleRoot, "tsconfig.json"), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, consoleRoot);
  const cache = ts.createModuleResolutionCache(consoleRoot, path => path, options);
  const scripts = "*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
  const imports = [];
  for await (const file of glob([`**/${scripts}`, `.storybook/**/${scripts}`], {
    cwd: consoleRoot, exclude: ["node_modules", "dist", "coverage"],
  })) {
    const source = await readFile(join(consoleRoot, file), "utf8");
    for (const { fileName: spec } of ts.preProcessFile(source, true, true).importedFiles) {
      const name = spec.split("?")[0];
      const resolved = ts.resolveModuleName(name, join(consoleRoot, file), options, ts.sys, cache).resolvedModule;
      const target = resolved?.resolvedFileName ?? resolve(consoleRoot, dirname(file), name);
      if (target === clientRoot || target.startsWith(clientRoot + sep) || /^@parcha\/agentrun-client(?:\/|$)/.test(name)) {
        imports.push(`${file}: ${spec}`);
      }
    }
  }
  assert.deepEqual(imports, [`${join("src", "lib", "run-status.ts")}: ../../../../packages/client/src/run-status`]);
});
