// docker/build-inputs.mjs, the image build's inputs stage: the narrow inputs later stages take in place of whole files,
// cut from the build context so a stage is rebuilt only when its own input changes. The files `pnpm install` reads
// (missing one breaks the install or changes what it lays; copying more makes every edit to it reinstall), the pnpm
// version the root pins, and the computer package's version alone.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { scratch } from "./support.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPT = join(ROOT, "packages/serve/docker/build-inputs.mjs");

const inputs = (checkout, out) => spawnSync(process.execPath, [SCRIPT, checkout, out], { encoding: "utf8" });

async function files(dir) {
  const found = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) if (entry.isFile()) found.push(relative(dir, join(entry.parentPath, entry.name)));
  return found.sort();
}

async function plant(dir, tree) {
  for (const [path, text] of Object.entries(tree)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
}

const CONSOLE = { "apps/console/package.json": "{}", "apps/console/pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "apps/console/pnpm-workspace.yaml": "nodeLinker: hoisted\n", "apps/console/src/main.tsx": "x" };
const ROOT_MANIFEST = JSON.stringify({ name: "planted", packageManager: "pnpm@1.2.3", scripts: { build: "x" } });
const COMPUTER = { "packages/computer/package.json": JSON.stringify({ name: "@planted/computer", version: "0.4.0-beta.2", scripts: { "build:daemon": "x" }, dependencies: { zod: "4.0.0" } }) };

test("on this repository, every importer pnpm-lock.yaml names has its package.json, the bins kept in source come along, and the two versions are read out", async (t) => {
  const out = join(await scratch(t), "out");
  const run = inputs(ROOT, out);
  assert.equal(run.status, 0, run.stderr);
  const lock = await readFile(join(ROOT, "pnpm-lock.yaml"), "utf8");
  // Every document's importers: pnpm 12's lockfile opens with one for its own config dependencies, whose only importer is ".".
  const importers = [...new Set([...lock.matchAll(/^importers:\n([\s\S]*?)\n(?=\S)/gm)].flatMap(([, block]) => [...block.matchAll(/^ {2}(\S+):$/gm)].map(([, path]) => path)))];
  assert.ok(importers.includes(".") && importers.includes("packages/serve"), `the lockfile's importers: ${importers.join(", ")}`);
  for (const importer of importers) assert.ok(existsSync(join(out, "workspace", importer, "package.json")), `${importer}/package.json is an install input`);
  for (const path of ["pnpm-lock.yaml", "pnpm-workspace.yaml", "packages/serve/launcher/agentrun-serve", "packages/agentrun/bin/agentrun.mjs"])
    assert.ok(existsSync(join(out, "workspace", path)), `${path} is an install input`);
  assert.deepEqual(await files(join(out, "console")), ["apps/console/package.json", "apps/console/pnpm-lock.yaml", "apps/console/pnpm-workspace.yaml"]);
  assert.equal(existsSync(join(out, "workspace", "packages/serve/src")), false, "no source comes along");
  const root = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  assert.equal(await readFile(join(out, "pnpm-version"), "utf8"), `${root.packageManager.replace(/^pnpm@/, "")}\n`, "the pnpm the root pins, the version alone");
  const computer = JSON.parse(await readFile(join(ROOT, "packages/computer/package.json"), "utf8"));
  assert.deepEqual(JSON.parse(await readFile(join(out, "computer/package.json"), "utf8")), { name: computer.name, version: computer.version }, "the computer package's name and version alone");
});

test("a planted workspace: each package a pattern names, its bins that are there, the two versions, and nothing else", async (t) => {
  const dir = await scratch(t);
  const checkout = join(dir, "checkout");
  await plant(checkout, {
    ...CONSOLE,
    ...COMPUTER,
    "package.json": ROOT_MANIFEST,
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    // The list ends at the next top-level key; a comment or a blank line inside it does not end it.
    "pnpm-workspace.yaml": "# the workspace\npackages:\n  - 'libs/*'\n\n  # tools too\n  - \"tools\" # one folder\n\nnodeLinker: hoisted\nallowBuilds:\n  - not-a-package\n",
    "libs/a/package.json": JSON.stringify({ bin: "./bin/a.mjs" }),
    "libs/a/bin/a.mjs": "x",
    "libs/a/src/index.ts": "x",
    "libs/b/package.json": JSON.stringify({ bin: { b: "dist/cli.js", bee: "launcher/bee" } }),
    "libs/b/launcher/bee": "x",
    "libs/notes/README.md": "no package.json, so not a package",
    "tools/package.json": "{}",
    "other/package.json": "{}",
  });
  const out = join(dir, "out");
  const run = inputs(checkout, out);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(await files(out), [
    "computer/package.json",
    "console/apps/console/package.json", "console/apps/console/pnpm-lock.yaml", "console/apps/console/pnpm-workspace.yaml",
    "pnpm-version",
    "workspace/libs/a/bin/a.mjs", "workspace/libs/a/package.json", "workspace/libs/b/launcher/bee", "workspace/libs/b/package.json",
    "workspace/package.json", "workspace/pnpm-lock.yaml", "workspace/pnpm-workspace.yaml", "workspace/tools/package.json",
  ]);
  assert.equal(await readFile(join(out, "pnpm-version"), "utf8"), "1.2.3\n");
  // The daemon's and phoned's builds stamp the version and read nothing else of the manifest: an edit to its scripts or
  // dependencies changes none of this file, so it rebuilds neither.
  assert.equal(await readFile(join(out, "computer/package.json"), "utf8"), `${JSON.stringify({ name: "@planted/computer", version: "0.4.0-beta.2" }, null, 2)}\n`);
  assert.equal(await readFile(join(out, "workspace/package.json"), "utf8"), ROOT_MANIFEST, "an install input is copied as it is");
});

test("a pattern or a list line it does not read, a missing input, a bin outside its package or a version it cannot read out stops it with one sentence", async (t) => {
  const dir = await scratch(t);
  const base = { ...CONSOLE, ...COMPUTER, "package.json": ROOT_MANIFEST, "pnpm-lock.yaml": "x\n", "pnpm-workspace.yaml": "packages:\n  - packages/*\n", "packages/a/package.json": "{}" };
  const cases = [
    [{ "pnpm-workspace.yaml": "packages:\n  - 'packages/**'\n" }, /^build-inputs: pnpm-workspace\.yaml names packages\/\*\*; this script reads only a folder or <folder>\/\*/],
    [{ "pnpm-workspace.yaml": "nodeLinker: hoisted\n" }, /^build-inputs: pnpm-workspace\.yaml has no top-level packages list\n$/],
    // A line of the list it cannot read never drops that package, and the ones after it, from the install in silence.
    [{ "pnpm-workspace.yaml": "packages:\n  - packages/*\n  - \"tools/my pkg\"\n  - extras/*\n" }, /^build-inputs: pnpm-workspace\.yaml's packages list holds a line this script does not read \(- "tools\/my pkg"\)/],
    [{ "packages/a/package.json": JSON.stringify({ bin: "../../outside.mjs" }) }, /^build-inputs: packages\/a\/package\.json names bin \.\.\/\.\.\/outside\.mjs, outside its package\n$/],
    [{ "package.json": JSON.stringify({ packageManager: "npm@11.21.3" }) }, /^build-inputs: package\.json's packageManager is "npm@11\.21\.3", not pnpm@<version>, and the image installs the pnpm it pins\n$/],
    [{ "package.json": "{}" }, /^build-inputs: package\.json's packageManager is undefined, not pnpm@<version>/],
    [{ "packages/computer/package.json": JSON.stringify({ name: "@planted/computer" }) }, /^build-inputs: packages\/computer\/package\.json has no version, and the daemon's and phoned's builds stamp it\n$/],
  ];
  for (const [index, [change, words]] of cases.entries()) {
    const checkout = join(dir, `checkout-${index}`);
    await plant(checkout, { ...base, ...change });
    const run = inputs(checkout, join(dir, `out-${index}`));
    assert.equal(run.status, 1, `case ${index} fails: ${run.stderr}`);
    assert.match(run.stderr, words);
    assert.equal(run.stderr.trim().split("\n").length, 1, "in one sentence");
  }
  for (const [missing, words] of [
    ["apps/console/pnpm-lock.yaml", /^build-inputs: apps\/console\/pnpm-lock\.yaml is not in the build context, and pnpm install reads it\n$/],
    ["packages/computer/package.json", /^build-inputs: packages\/computer\/package\.json is not in the build context, and the daemon's and phoned's builds stamp its version\n$/],
  ]) {
    const checkout = join(dir, `without-${missing.replaceAll("/", "-")}`);
    const { [missing]: _gone, ...rest } = base;
    await plant(checkout, rest);
    const run = inputs(checkout, join(dir, `out-${missing.replaceAll("/", "-")}`));
    assert.equal(run.status, 1, `without ${missing}: ${run.stderr}`);
    assert.match(run.stderr, words);
  }
});
