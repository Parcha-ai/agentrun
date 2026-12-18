import assert from "node:assert/strict";
import { glob, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const src = fileURLToPath(new URL("../src", import.meta.url));
const consoleRoot = fileURLToPath(new URL("../../../apps/console", import.meta.url));
const consoleStatusModule = join("src", "lib", "run-status.ts");
const terminal = ["completed", "failed", "cancelled"];
const waiting = ["input_required", "paused"];
const queuedOrWorking = ["queued", "working"];
const graph = [...terminal, "stopped", "escalated"];
const computer = [...terminal, "expired"];
const signature = (words) => [...words].sort().join(", ");
const wireGroups = new Set([terminal, waiting, graph, computer, [...terminal, ...waiting], [...terminal, ...waiting, ...queuedOrWorking]].map(signature));
const consoleGroups = new Set([...wireGroups, signature(queuedOrWorking), signature([...queuedOrWorking, ...waiting])]);

const storedFinal = ["ended", "stopped", "failed"];
const storedFinalSignature = signature(storedFinal);
const sourceGroups = new Set([...wireGroups, storedFinalSignature]);

const isOr = node => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken;

function equalityChain(node) {
  if (isOr(node)) {
    const left = equalityChain(node.left);
    const right = equalityChain(node.right);
    if (left && right && left.receiver === right.receiver) {
      return { receiver: left.receiver, values: [...left.values, ...right.values] };
    }
  } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
             (ts.isIdentifier(node.left) || ts.isPropertyAccessExpression(node.left)) && ts.isStringLiteral(node.right)) {
    return { receiver: node.left.getText(), values: [node.right.text] };
  }
}

function statusSets(source, file, { groups = sourceGroups, equalityChains = false } = {}) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const sets = [];
  const visit = (node) => {
    let values;
    if (ts.isArrayLiteralExpression(node) && node.elements.every(ts.isStringLiteralLike)) {
      values = node.elements.map(({ text }) => text);
    } else if (equalityChains && isOr(node) && !isOr(node.parent)) {
      values = equalityChain(node)?.values;
    }
    if (values) {
      const key = signature(values);
      if (groups.has(key)) sets.push({ key, line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1 });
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
  const generated = [
    [new URL("../../client/src/operations.generated.ts", import.meta.url), /^export type RunStatus = (.*);$/m],
    [join(consoleRoot, "src", "lib", "api.generated.ts"), /^  RunStatus: (.*);$/m],
  ];
  for (const [file, declaration] of generated) {
    const union = declaration.exec(await readFile(file, "utf8"))?.[1];
    assert.ok(union, `Expected a generated RunStatus union in ${file}.`);
    assert.deepEqual(union.split(" | ").map(member => JSON.parse(member)), STATUSES, String(file));
  }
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

test("the client graph completion helper stays identical to the DSL owner", async () => {
  const [{ graphFinished: owner }, { graphFinished: client }] = await Promise.all([
    import("@parcha/agentrun-dsl/graph"),
    import("@parcha/agentrun-client/run-status"),
  ]);
  const ended = "2026-12-10T00:00:00.000Z";
  for (const status of ["queued", "working", "paused", "input_required", "completed", "failed", "cancelled", "stopped", "escalated"]) {
    for (const endedAt of [null, ended]) assert.equal(client(status, endedAt), owner(status, endedAt), `${status}/${endedAt ?? "live"}`);
  }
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

test("the console shares its run status sets", async () => {
  const copies = [];
  const activeGroups = [];
  for await (const file of glob("src/**/*.{ts,tsx}", { cwd: consoleRoot })) {
    if (/\.(test|stories|generated)\./.test(file) || file.startsWith(join("src", "demo") + sep)) continue;
    for (const { key, line } of statusSets(await readFile(join(consoleRoot, file), "utf8"), file, { groups: consoleGroups, equalityChains: true })) {
      const location = `${file}:${line}`;
      if (file === consoleStatusModule && key === signature(queuedOrWorking)) activeGroups.push(location);
      else copies.push(`${location} repeats ${key}.`);
    }
  }
  assert.deepEqual(copies.sort(), []);
  assert.equal(activeGroups.length, 1, "The console status module owns one queued or working group.");
});

test("the console guard detects exact status equality chains", () => {
  const source = [
    'const waiting = run.status === "paused" || run.status === "input_required";',
    'const final = status === "completed" || status === "failed" || status === "cancelled";',
    'const mixed = run.status === "paused" || other.status === "input_required";',
    'const inTurn = status === "queued" || (status === "working" && state === "working");',
  ].join("\n");
  assert.deepEqual(statusSets(source, "run-fixture.ts", { groups: consoleGroups, equalityChains: true }), [
    { key: "input_required, paused", line: 1 },
    { key: "cancelled, completed, failed", line: 2 },
  ]);
});

test("the console imports the two client leaves only through their own shims", async () => {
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
  assert.deepEqual(imports.sort(), [
    `${join("src", "lib", "restart-policy.ts")}: ../../../../packages/client/src/restart-policy`,
    `${consoleStatusModule}: ../../../../packages/client/src/run-status`,
  ]);
});

test("the shared restart policy imports nothing", async () => {
  const source = await readFile(new URL("../../client/src/restart-policy.ts", import.meta.url), "utf8");
  const { importedFiles, referencedFiles, typeReferenceDirectives } = ts.preProcessFile(source, true, true);
  assert.deepEqual([...importedFiles, ...referencedFiles, ...typeReferenceDirectives].map((file) => file.fileName), []);
});
