import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pruneTypes } from "../scripts/prune-types.mjs";

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "prune-types-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const manifest = JSON.stringify({
  name: "@scope/pkg",
  exports: {
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    "./extra": { types: "./dist/extra.d.ts", default: "./dist/extra.js" },
    "./package.json": "./package.json",
  },
});

test("keeps what the types entries reach, by every import form, and deletes the rest", (t) => {
  const root = fixture({
    "package.json": manifest,
    "dist/index.d.ts": '/// <reference path="./ref.d.ts" />\nexport * from "./a.js";\nexport type B = import("./b/index.js").B;\n',
    "dist/a.d.ts": 'import type { S } from "@scope/pkg/extra";\nexport type A = S;\n',
    "dist/b/index.d.ts": "export type B = 1;\n",
    "dist/ref.d.ts": "declare const r: 1;\n",
    "dist/extra.d.ts": 'export type S = string;\nexport type J = typeof import("./data.json");\n',
    "dist/index.js": "export {};\n",
    "dist/internal/unused.d.ts": "export type U = 1;\n",
    "dist/internal/unused.d.ts.map": "{}",
    "dist/also-unused.d.mts": "export {};\n",
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(pruneTypes(root), { kept: 5, removed: 2 });
  for (const kept of ["index.d.ts", "a.d.ts", "b/index.d.ts", "ref.d.ts", "extra.d.ts", "index.js"]) {
    assert.ok(existsSync(join(root, "dist", kept)), `${kept} stays`);
  }
  for (const gone of ["internal/unused.d.ts", "internal/unused.d.ts.map", "also-unused.d.mts"]) {
    assert.ok(!existsSync(join(root, "dist", gone)), `${gone} is deleted`);
  }
});

test("a reachable import with no declaration fails before anything is deleted", (t) => {
  const root = fixture({
    "package.json": manifest,
    "dist/index.d.ts": 'export * from "./missing.js";\n',
    "dist/extra.d.ts": "export {};\n",
    "dist/unused.d.ts": "export {};\n",
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => pruneTypes(root), /index\.d\.ts imports \.\/missing\.js, which has no declaration file/);
  assert.ok(existsSync(join(root, "dist", "unused.d.ts")));
});

test("a self-reference to a subpath the package does not export fails", (t) => {
  const root = fixture({
    "package.json": manifest,
    "dist/index.d.ts": 'export * from "@scope/pkg/private";\n',
    "dist/extra.d.ts": "export {};\n",
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => pruneTypes(root), /@scope\/pkg\/private, which @scope\/pkg does not export/);
});
