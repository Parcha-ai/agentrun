// docker/build-inputs.mjs, the image build's inputs stage: the narrow inputs later stages take in place of whole files,
// cut from the build context so a stage is rebuilt only when its own input changes. The files `pnpm install` reads
// (missing one breaks the install or changes what it lays; copying more makes every edit to it reinstall), of a bin
// file its mode and `#!` line alone, the pnpm version the root pins, and the computer package's version alone.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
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

test("on this repository, every importer pnpm-lock.yaml names has its package.json, the bins kept in source come along as their first line, and the two versions are read out", async (t) => {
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
  // The frozen install refuses a lockfile whose patch hash it cannot check, so each patch the workspace names comes along.
  const patches = [...(await readFile(join(ROOT, "pnpm-workspace.yaml"), "utf8")).matchAll(/^ {2}'[^']+': (\S+\.patch)$/gm)].map(([, path]) => path);
  assert.ok(patches.length > 0, "the workspace patches a dependency");
  for (const path of patches) assert.equal(await readFile(join(out, "workspace", path), "utf8"), await readFile(join(ROOT, path), "utf8"), `${path} is an install input`);
  // The launcher is the bin edited most. pnpm's install takes its mode and, for a shim, its interpreter line; nothing
  // below that line reaches what it lays, so nothing below it is an install input, and an edit there installs nothing
  // again. (Checked by installing on whole bins and on these, at mode 0755 and at 0700: one listing of .bin each time.)
  for (const bin of ["packages/serve/launcher/agentrun-serve", "packages/agentrun/bin/agentrun.mjs"]) {
    const [first] = (await readFile(join(ROOT, bin), "utf8")).split("\n", 1);
    assert.match(first, /^#!/, `${bin} opens with its interpreter line`);
    assert.equal(await readFile(join(out, "workspace", bin), "utf8"), `${first}\n`, `${bin}'s interpreter line alone`);
  }
  assert.deepEqual(await files(join(out, "console")), ["apps/console/package.json", "apps/console/pnpm-lock.yaml", "apps/console/pnpm-workspace.yaml"]);
  assert.equal(existsSync(join(out, "workspace", "packages/serve/src")), false, "no source comes along");
  const root = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  assert.equal(await readFile(join(out, "pnpm-version"), "utf8"), `${root.packageManager.replace(/^pnpm@/, "")}\n`, "the pnpm the root pins, the version alone");
  const computer = JSON.parse(await readFile(join(ROOT, "packages/computer/package.json"), "utf8"));
  assert.deepEqual(JSON.parse(await readFile(join(out, "computer/package.json"), "utf8")), { name: computer.name, version: computer.version }, "the computer package's name and version alone");
});

const text = async (dir) => Object.fromEntries(await Promise.all((await files(dir)).map(async (path) => [path, await readFile(join(dir, path), "utf8")])));

test("a planted workspace: each package a pattern names, the first line and mode of its bins that are there, the two versions, and nothing else", async (t) => {
  const dir = await scratch(t);
  const checkout = join(dir, "checkout");
  await plant(checkout, {
    ...CONSOLE,
    ...COMPUTER,
    "package.json": ROOT_MANIFEST,
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    // The list ends at the next top-level key; a comment or a blank line inside it does not end it.
    "pnpm-workspace.yaml": "# the workspace\npackages:\n  - 'libs/*'\n\n  # tools too\n  - \"tools\" # one folder\n\nnodeLinker: hoisted\nallowBuilds:\n  - not-a-package\npatchedDependencies:\n  # one patch\n  'left-pad@1.3.0': patches/left-pad@1.3.0.patch\n  \"@scope/b@2.0.0\": \"patches/@scope__b@2.0.0.patch\"\n",
    "patches/left-pad@1.3.0.patch": "diff --git a/index.js b/index.js\n",
    "patches/@scope__b@2.0.0.patch": "diff --git a/b.js b/b.js\n",
    "patches/unused.patch": "not named, so not an input",
    "libs/a/package.json": JSON.stringify({ bin: "./bin/a.mjs" }),
    "libs/a/bin/a.mjs": "#!/usr/bin/env node\nconsole.log('a');\n",
    "libs/a/src/index.ts": "x",
    "libs/b/package.json": JSON.stringify({ bin: { b: "dist/cli.js", bee: "launcher/bee" } }),
    "libs/b/launcher/bee": "\n#!/bin/sh\nno interpreter line opens it\n",
    "libs/notes/README.md": "no package.json, so not a package",
    "tools/package.json": "{}",
    "other/package.json": "{}",
  });
  await chmod(join(checkout, "libs/a/bin/a.mjs"), 0o755);
  await chmod(join(checkout, "libs/b/launcher/bee"), 0o644);
  const out = join(dir, "out");
  const run = inputs(checkout, out);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(await files(out), [
    "computer/package.json",
    "console/apps/console/package.json", "console/apps/console/pnpm-lock.yaml", "console/apps/console/pnpm-workspace.yaml",
    "pnpm-version",
    "workspace/libs/a/bin/a.mjs", "workspace/libs/a/package.json", "workspace/libs/b/launcher/bee", "workspace/libs/b/package.json",
    "workspace/package.json", "workspace/patches/@scope__b@2.0.0.patch", "workspace/patches/left-pad@1.3.0.patch",
    "workspace/pnpm-lock.yaml", "workspace/pnpm-workspace.yaml", "workspace/tools/package.json",
  ]);
  assert.equal(await readFile(join(out, "pnpm-version"), "utf8"), "1.2.3\n");
  // The daemon's and phoned's builds stamp the version and read nothing else of the manifest: an edit to its scripts or
  // dependencies changes none of this file, so it rebuilds neither.
  assert.equal(await readFile(join(out, "computer/package.json"), "utf8"), `${JSON.stringify({ name: "@planted/computer", version: "0.4.0-beta.2" }, null, 2)}\n`);
  assert.equal(await readFile(join(out, "workspace/package.json"), "utf8"), ROOT_MANIFEST, "an install input is copied as it is");
  // Of a bin, what pnpm's install takes: the interpreter line and the file's mode. One that does not open with `#!`
  // (a blank line first, here) comes whole: what pnpm makes of it is not the script's to guess.
  assert.equal(await readFile(join(out, "workspace/libs/a/bin/a.mjs"), "utf8"), "#!/usr/bin/env node\n");
  assert.equal(await readFile(join(out, "workspace/libs/b/launcher/bee"), "utf8"), "\n#!/bin/sh\nno interpreter line opens it\n");
  assert.equal((await stat(join(out, "workspace/libs/a/bin/a.mjs"))).mode & 0o777, 0o755);
  assert.equal((await stat(join(out, "workspace/libs/b/launcher/bee"))).mode & 0o777, 0o644);
  // So an edit to a bin below its first line, or to any source, changes none of the output: the stages that copy from it
  // are reused. An edit to the interpreter line or to a manifest changes it.
  await appendFile(join(checkout, "libs/a/bin/a.mjs"), "console.log('edited');\n");
  await appendFile(join(checkout, "libs/a/src/index.ts"), "edited\n");
  const again = join(dir, "again");
  assert.equal(inputs(checkout, again).status, 0);
  assert.deepEqual(await text(again), await text(out), "an edit below a bin's first line is no install input");
  await writeFile(join(checkout, "libs/a/bin/a.mjs"), "#!/usr/bin/env -S node --no-warnings\nconsole.log('a');\n");
  const other = join(dir, "other");
  assert.equal(inputs(checkout, other).status, 0);
  assert.equal(await readFile(join(other, "workspace/libs/a/bin/a.mjs"), "utf8"), "#!/usr/bin/env -S node --no-warnings\n", "its interpreter line is one");
  // corepack writes the pin with the tarball's hash after the version; the version alone is read out, a prerelease's too.
  for (const [pin, version] of [["pnpm@1.2.3+sha512.0a1b2c3d", "1.2.3"], ["pnpm@13.0.0-rc.1", "13.0.0-rc.1"], ["pnpm@13.0.0-rc.1+sha512.0a1b2c3d", "13.0.0-rc.1"]]) {
    await writeFile(join(checkout, "package.json"), JSON.stringify({ name: "planted", packageManager: pin }));
    const pinned = join(dir, `pinned-${version}-${pin.length}`);
    assert.equal(inputs(checkout, pinned).status, 0);
    assert.equal(await readFile(join(pinned, "pnpm-version"), "utf8"), `${version}\n`, pin);
  }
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
    // A bin that is no path, or no file, stops it in a sentence too, not in a stack trace.
    [{ "packages/a/package.json": JSON.stringify({ bin: { a: 5 } }) }, /^build-inputs: packages\/a\/package\.json names a bin that is not a path \(5\)\n$/],
    [{ "packages/a/package.json": JSON.stringify({ bin: "./lib" }), "packages/a/lib/index.mjs": "x" }, /^build-inputs: packages\/a\/lib is a bin and not a file\n$/],
    // A form of naming bins it does not read never leaves them unlinked in silence.
    [{ "packages/a/package.json": JSON.stringify({ directories: { bin: "bin" } }) }, /^build-inputs: packages\/a\/package\.json names its bins by directories\.bin, which this script does not read, so teach it that form\n$/],
    [{ "package.json": JSON.stringify({ packageManager: "npm@11.21.3" }) }, /^build-inputs: package\.json's packageManager is "npm@11\.21\.3", not pnpm@<version>, and the image installs the pnpm it pins\n$/],
    [{ "package.json": "{}" }, /^build-inputs: package\.json's packageManager is undefined, not pnpm@<version>/],
    [{ "packages/computer/package.json": JSON.stringify({ name: "@planted/computer" }) }, /^build-inputs: packages\/computer\/package\.json has no version, and the daemon's and phoned's builds stamp it\n$/],
    // A patch it cannot read, or one outside the checkout, is never left out of the install in silence.
    [{ "pnpm-workspace.yaml": "packages:\n  - packages/*\npatchedDependencies:\n  left-pad@1.3.0: [patches/a.patch]\n" }, /^build-inputs: pnpm-workspace\.yaml's patchedDependencies holds a line this script does not read \(left-pad@1\.3\.0: \[patches\/a\.patch\]\)/],
    [{ "pnpm-workspace.yaml": "packages:\n  - packages/*\npatchedDependencies:\n  left-pad@1.3.0: ../outside.patch\n" }, /^build-inputs: pnpm-workspace\.yaml patches with \.\.\/outside\.patch, outside the checkout\n$/],
    [{ "pnpm-workspace.yaml": "packages:\n  - packages/*\npatchedDependencies:\n  left-pad@1.3.0: patches/gone.patch\n" }, /^build-inputs: patches\/gone\.patch is not in the build context, and pnpm install reads it\n$/],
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
