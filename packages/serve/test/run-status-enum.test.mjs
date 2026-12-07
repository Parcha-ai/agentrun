import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const src = fileURLToPath(new URL("../src", import.meta.url));
const terminal = ["completed", "failed", "cancelled"];
const waiting = ["input_required", "paused"];
const graph = [...terminal, "stopped", "escalated"];
const computer = [...terminal, "expired"];
const signature = (words) => [...words].sort().join(", ");
const groups = new Set([terminal, waiting, graph, computer, [...terminal, ...waiting], [...terminal, ...waiting, "queued", "working"]].map(signature));

// The remaining wire readers convert in a follow-up. Each file has one permitted set of the stated shape.
const allowed = {
  "run-computer.ts": computer,
  "run-reads-over-store.ts": graph,
  "sdk/runs.ts": terminal,
  "sdk/schema.ts": terminal,
  "template-eval.ts": terminal,
};

function statusSets(source, file) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const sets = [];
  const visit = (node) => {
    if (ts.isArrayLiteralExpression(node) && node.elements.every(ts.isStringLiteralLike)) {
      const key = signature(node.elements.map(({ text }) => text));
      if (groups.has(key)) sets.push({ key, line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return sets;
}

test("serve has one set of wire run statuses, with only the named copies awaiting conversion", async () => {
  const remaining = new Map(Object.entries(allowed).map(([file, words]) => [file, signature(words)]));
  const problems = [];
  const entries = await readdir(src, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
    const path = join(entry.parentPath, entry.name);
    const file = relative(src, path).split(sep).join("/");
    if (file === "run-status.ts") continue;
    for (const { key, line } of statusSets(await readFile(path, "utf8"), file)) {
      if (remaining.get(file) === key) remaining.delete(file);
      else problems.push(`${file}:${line} repeats ${key}. Use run-status.ts.`);
    }
  }
  for (const file of remaining.keys()) problems.push(`${file} no longer repeats its status set. Remove its allowance.`);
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
