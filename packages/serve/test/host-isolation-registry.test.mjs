// The host-isolation suite's registry (test/host-isolation/): every harness serve can run, and every pin a harness is run
// at, has its conformance entry, so a new harness or a pin bump cannot land without one. For each harness id (the
// built-in table's and each bundled recipe's): one declaration beside its pin (declaration.mjs), a suite
// (test/host-isolation/<id>.test.mjs), and a leg of CI's host-isolation job (host-isolation-refused for a harness the
// server refuses where it serves others), or a suite that is skipped saying why.
// Each declaration's pins equal the code's; every pin in the code is some declaration's. Fast and untraced: it runs in
// the ordinary test shards.
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { BUNDLED_RECIPES } from "@parcha/agentrun-harness-acp";
import { BUILTIN_HARNESS_IDS } from "../dist/harness-table.js";
import { declarations, pinValue, REPO, RUNNER } from "./host-isolation/declaration.mjs";

const SUITES = join(REPO, "packages", "serve", "test", "host-isolation");
const ids = [...BUILTIN_HARNESS_IDS, ...BUNDLED_RECIPES].sort();

/** The harness legs of CI's host-isolation jobs: the runs (host-isolation) and the refusals (host-isolation-refused). */
function ciLegs() {
  const ci = parse(readFileSync(join(REPO, ".github", "workflows", "ci.yml"), "utf8"));
  return ["host-isolation", "host-isolation-refused"].flatMap((job) => ci.jobs?.[job]?.strategy?.matrix?.harness ?? []);
}

/** Every pin in the code a harness runs at, as the pointer a declaration names it by (declaration.mjs). */
function codePins() {
  const pins = [];
  const ts = globSync(["packages/run-adapters*/src/**/*.ts", "packages/serve/src/harness-*/**/*.ts"], { cwd: REPO });
  for (const file of ts) {
    const text = readFileSync(join(REPO, file), "utf8");
    for (const [, name] of text.matchAll(/export const ([A-Z][A-Z0-9_]*_VERSION)\b[^=]*=\s*['"`]/g)) pins.push(`${file}#${name}`);
    for (const [, name] of text.matchAll(/export const ([A-Z][A-Z0-9_]*_PIN)\b/g)) pins.push(`${file}#${name}.version`);
  }
  for (const file of globSync("packages/*/recipes/bundled/*.json", { cwd: REPO })) pins.push(`${file}#/release/version`);
  const serve = JSON.parse(readFileSync(join(REPO, "packages", "serve", "package.json"), "utf8"));
  const harnessPackage = (name) => /^@earendil-works\/pi-(coding-agent|agent-core|codemode)$|^@pydantic\/monty$|^opencode-ai$/.test(name);
  for (const field of ["dependencies", "devDependencies"]) {
    for (const name of Object.keys(serve[field] ?? {}).filter(harnessPackage)) pins.push(`packages/serve/package.json#/${field}/${name.replace(/~/g, "~0").replace(/\//g, "~1")}`);
  }
  return pins.sort();
}

test("every harness serve runs has one host-isolation declaration, a suite, and a CI leg (or a suite skipped saying why)", () => {
  assert.ok(ids.length >= 7, `the harness table lists ${ids.join(", ")}`);
  const decls = declarations();
  const legs = ciLegs();
  const missing = [];
  for (const id of ids) {
    const found = decls.filter((d) => d.id === id);
    if (found.length !== 1) missing.push(`${id}: ${found.length} declarations (packages/*/src/**/host-isolation.json)`);
    const suite = join(SUITES, `${id}.test.mjs`);
    if (!existsSync(suite)) missing.push(`${id}: no suite (${relative(REPO, suite)})`);
    else if (!legs.includes(id) && !/\bskip: "[^"]+"/.test(readFileSync(suite, "utf8"))) missing.push(`${id}: no leg in ci.yml's host-isolation or host-isolation-refused job, and its suite is not skipped with a reason`);
  }
  assert.deepEqual(missing, []);
});

test("no declaration or CI leg names a harness serve does not run", () => {
  const known = new Set([...ids, RUNNER]);
  assert.deepEqual(declarations().map((d) => d.id).filter((id) => !known.has(id)), []);
  assert.deepEqual(ciLegs().filter((id) => !ids.includes(id)), []);
  for (const d of declarations()) {
    assert.ok(Array.isArray(d.exec) && Array.isArray(d.env), `${d.id} (${d.file}) declares exec and env lists`);
    if (d.id !== RUNNER) assert.ok(Array.isArray(d.tools), `${d.id} (${d.file}) declares the tools its model may be offered`);
    assert.ok(typeof d.why === "string" && d.why.length > 0, `${d.id} (${d.file}) says why it starts what it does`);
  }
});

test("each declaration's pins are the code's: a bump without a new check fails here", () => {
  const stale = [];
  for (const d of declarations()) {
    for (const [pointer, version] of Object.entries(d.pin ?? {})) {
      const actual = pinValue(pointer);
      if (actual !== version) stale.push(`${d.id}: ${pointer} is ${actual === undefined ? "not in the code" : JSON.stringify(actual)}, checked at ${JSON.stringify(version)}`);
    }
  }
  assert.deepEqual(stale, []);
});

test("every pin a harness runs at is some declaration's: a new pin without a conformance entry fails here", () => {
  const declared = new Set(declarations().flatMap((d) => Object.keys(d.pin ?? {})));
  const pins = codePins();
  assert.ok(pins.length >= 8, `the sweep found ${pins.join(", ")}`);
  assert.deepEqual(pins.filter((p) => !declared.has(p)), []);
});
