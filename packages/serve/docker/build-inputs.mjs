// The narrow inputs of the image's build (packages/serve/docker/Dockerfile's inputs stage), cut from the build context so
// a stage that copies one is rebuilt only when it changes, and an edit to any other file reuses that stage.
//   node packages/serve/docker/build-inputs.mjs <checkout> <out>
// <out>/pnpm-version: the pnpm that package.json's packageManager pins, the version alone, a prerelease's too (a
//   `+sha512.<hex>` after it, as corepack writes, is left off: npm checks the tarball it installs against the
//   registry's own integrity).
// <out>/workspace: what `pnpm install` reads. The root's package.json, pnpm-lock.yaml and pnpm-workspace.yaml; the
//   package.json of each package that pnpm-workspace.yaml's `packages` names (each entry a folder or `<folder>/*`); and,
//   for each of those packages' bin files that the checkout holds, a file of its name and mode holding its `#!` line
//   alone. Of a bin's file pnpm's install takes that it is there, its mode and, when it writes a shim for it, the
//   interpreter that line names (pnpm 12.22.0 links a bin of mode 0755, as a CI checkout holds it, and writes a shim
//   for one of mode 0700; it links one that is not there, as a bin under dist/, built later). Nothing below the first
//   line reaches what it lays, so an edit to a launcher there installs nothing again. A bin that does not open with
//   `#!` is copied whole. The build stage copies packages/ over these, and the image takes none of them. With them, each
//   patch file pnpm-workspace.yaml's `patchedDependencies` names: the install applies it to the package it patches.
// <out>/console: apps/console's package.json, pnpm-lock.yaml and pnpm-workspace.yaml (the console has its own lockfile).
// <out>/computer/package.json: the computer package's name and version alone. The daemon's and phoned's builds stamp the
//   version and read nothing else of the manifest, so a change to its scripts or dependencies rebuilds neither.
// It stops with one sentence and exit 1 when a file is missing or holds something it does not read.
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";

const [checkout, out] = process.argv.slice(2);

/** Stops with one sentence on stderr. */
function fail(words) {
  console.error(`build-inputs: ${words}`);
  process.exit(1);
}

if (!checkout || !out) fail("usage: build-inputs.mjs <checkout> <out>");

/** Copies one file of the checkout to the same relative path under <out>/<group>. */
function copy(group, rel) {
  const from = join(checkout, rel);
  if (!existsSync(from)) fail(`${rel} is not in the build context, and pnpm install reads it`);
  cpSync(from, join(out, group, rel));
}

/** Writes what pnpm's install takes of a bin file to the same path under <out>/workspace: its first line, as it is
 *  written, at the file's own mode. A file that does not open with `#!` is copied whole: what pnpm makes of one is not
 *  this script's to guess. */
function copyBinHead(rel) {
  const from = join(checkout, rel);
  if (!statSync(from).isFile()) fail(`${rel} is a bin and not a file`);
  const bytes = readFileSync(from);
  if (bytes[0] !== 0x23 || bytes[1] !== 0x21) return copy("workspace", rel);
  const end = bytes.indexOf(0x0a);
  const to = join(out, "workspace", rel);
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, bytes.subarray(0, end < 0 ? bytes.length : end + 1));
  chmodSync(to, statSync(from).mode & 0o777);
}

/** The `packages` list of a pnpm-workspace.yaml: the `  - entry` lines under a top-level `packages:`, to the next top-level
 *  key. A line of the list it cannot read stops it: skipping one would install without that package. */
function workspacePatterns(yaml) {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => /^packages:\s*$/.test(line));
  if (start < 0) fail("pnpm-workspace.yaml has no top-level packages list");
  const patterns = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^\S/.test(line)) break;
    const entry = /^\s+-\s+(['"]?)([^'"#\s]+)\1\s*(#.*)?$/.exec(line);
    if (entry === null) fail(`pnpm-workspace.yaml's packages list holds a line this script does not read (${line.trim()}), so teach it the new form`);
    patterns.push(entry[2]);
  }
  if (patterns.length === 0) fail("pnpm-workspace.yaml's packages list is empty");
  return patterns;
}

/** The files a pnpm-workspace.yaml's top-level `patchedDependencies` names: the value of each `  'package@version': path`
 *  line under it, to the next top-level key; none without the key. A line it cannot read stops it: an install without
 *  that patch would lay the package unpatched, and the frozen lockfile's patch hash refuses that. */
function patchFiles(yaml) {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => /^patchedDependencies:\s*$/.test(line));
  if (start < 0) return [];
  const files = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^\S/.test(line)) break;
    const entry = /^\s+(['"]?)[^'"\s]+\1:\s+(['"]?)([\w.@+\/-]+)\2\s*(#.*)?$/.exec(line);
    if (entry === null) fail(`pnpm-workspace.yaml's patchedDependencies holds a line this script does not read (${line.trim()}), so teach it the new form`);
    const rel = normalize(entry[3]);
    if (isAbsolute(rel) || rel.startsWith("..")) fail(`pnpm-workspace.yaml patches with ${entry[3]}, outside the checkout`);
    files.push(rel);
  }
  return files;
}

/** The package folders one pattern names, relative to the checkout. */
function packageDirs(pattern) {
  const folder = /^[\w.@-]+(?:\/[\w.@-]+)*$/;
  if (pattern.endsWith("/*") && folder.test(pattern.slice(0, -2))) {
    const parent = pattern.slice(0, -2);
    return readdirSync(join(checkout, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(checkout, parent, entry.name, "package.json")))
      .map((entry) => `${parent}/${entry.name}`)
      .sort();
  }
  if (folder.test(pattern)) return [pattern];
  fail(`pnpm-workspace.yaml names ${pattern}; this script reads only a folder or <folder>/*, so teach it the new pattern`);
}

for (const rel of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) copy("workspace", rel);
for (const rel of patchFiles(readFileSync(join(checkout, "pnpm-workspace.yaml"), "utf8"))) copy("workspace", rel);
for (const dir of workspacePatterns(readFileSync(join(checkout, "pnpm-workspace.yaml"), "utf8")).flatMap(packageDirs)) {
  copy("workspace", `${dir}/package.json`);
  const { bin, directories } = JSON.parse(readFileSync(join(checkout, dir, "package.json"), "utf8"));
  if (directories?.bin !== undefined) fail(`${dir}/package.json names its bins by directories.bin, which this script does not read, so teach it that form`);
  for (const target of typeof bin === "string" ? [bin] : Object.values(bin ?? {})) {
    if (typeof target !== "string") fail(`${dir}/package.json names a bin that is not a path (${JSON.stringify(target)})`);
    const rel = normalize(target);
    if (isAbsolute(rel) || rel.startsWith("..")) fail(`${dir}/package.json names bin ${target}, outside its package`);
    if (existsSync(join(checkout, dir, rel))) copyBinHead(`${dir}/${rel}`);
  }
}
for (const rel of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) copy("console", `apps/console/${rel}`);

const { packageManager } = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
const pinned = /^pnpm@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+sha\d+\.[0-9a-f]+)?$/.exec(packageManager ?? "");
if (pinned === null) fail(`package.json's packageManager is ${JSON.stringify(packageManager)}, not pnpm@<version>, and the image installs the pnpm it pins`);
writeFileSync(join(out, "pnpm-version"), `${pinned[1]}\n`);

const manifest = "packages/computer/package.json";
if (!existsSync(join(checkout, manifest))) fail(`${manifest} is not in the build context, and the daemon's and phoned's builds stamp its version`);
const computer = JSON.parse(readFileSync(join(checkout, manifest), "utf8"));
if (typeof computer.version !== "string" || computer.version === "") fail(`${manifest} has no version, and the daemon's and phoned's builds stamp it`);
mkdirSync(join(out, "computer"), { recursive: true });
writeFileSync(join(out, "computer", "package.json"), `${JSON.stringify({ name: computer.name, version: computer.version }, null, 2)}\n`);
