// The narrow inputs of the image's build (packages/serve/docker/Dockerfile's inputs stage), cut from the build context so a
// stage that copies one is rebuilt only when it changes, and an edit to any other file reuses that stage.
//   node packages/serve/docker/build-inputs.mjs <checkout> <out>
// <out>/pnpm-version: the pnpm that package.json's packageManager pins, the version alone.
// <out>/workspace: what `pnpm install` reads. The root's package.json, pnpm-lock.yaml and pnpm-workspace.yaml; the
//   package.json of each package that pnpm-workspace.yaml's `packages` names (each entry a folder or `<folder>/*`); and each
//   of those packages' bin files that the checkout holds, since pnpm links a bin only when its file is there (a bin under
//   dist/ is built later, as before).
// <out>/console: apps/console's package.json, pnpm-lock.yaml and pnpm-workspace.yaml (the console has its own lockfile).
// <out>/computer/package.json: the computer package's name and version alone. The daemon's and phoned's builds stamp the
//   version and read nothing else of the manifest, so a change to its scripts or dependencies rebuilds neither.
// It stops with one sentence and exit 1 when a file is missing or holds something it does not read.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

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
for (const dir of workspacePatterns(readFileSync(join(checkout, "pnpm-workspace.yaml"), "utf8")).flatMap(packageDirs)) {
  copy("workspace", `${dir}/package.json`);
  const { bin } = JSON.parse(readFileSync(join(checkout, dir, "package.json"), "utf8"));
  for (const target of typeof bin === "string" ? [bin] : Object.values(bin ?? {})) {
    const rel = normalize(target);
    if (isAbsolute(rel) || rel.startsWith("..")) fail(`${dir}/package.json names bin ${target}, outside its package`);
    if (existsSync(join(checkout, dir, rel))) copy("workspace", `${dir}/${rel}`);
  }
}
for (const rel of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) copy("console", `apps/console/${rel}`);

const { packageManager } = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
const pinned = /^pnpm@(\d+\.\d+\.\d+)$/.exec(packageManager ?? "");
if (pinned === null) fail(`package.json's packageManager is ${JSON.stringify(packageManager)}, not pnpm@<version>, and the image installs the pnpm it pins`);
writeFileSync(join(out, "pnpm-version"), `${pinned[1]}\n`);

const manifest = "packages/computer/package.json";
if (!existsSync(join(checkout, manifest))) fail(`${manifest} is not in the build context, and the daemon's and phoned's builds stamp its version`);
const computer = JSON.parse(readFileSync(join(checkout, manifest), "utf8"));
if (typeof computer.version !== "string" || computer.version === "") fail(`${manifest} has no version, and the daemon's and phoned's builds stamp it`);
mkdirSync(join(out, "computer"), { recursive: true });
writeFileSync(join(out, "computer", "package.json"), `${JSON.stringify({ name: computer.name, version: computer.version }, null, 2)}\n`);
