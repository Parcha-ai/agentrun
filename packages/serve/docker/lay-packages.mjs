// Lays each workspace package of the image from the archive the release packs, so the image runs the files npm ships and
// no others: the Dockerfile's layout stage, over the workspace's install (each package's own node_modules, from the lock).
//   node lay-packages.mjs PACKED ROOT [DIRECTORY...]
// PACKED holds one npm archive (.tgz) per package the release packs (scripts/pack-packages.mjs: the pack stage's, or the
// release's verify job's, passed as the build context `packed`). ROOT is the workspace (packages/<dir>/package.json). Each
// DIRECTORY (the list the release packs) must have exactly one archive, by its package.json's name: its folder is emptied
// but for node_modules and the archive's package/ is laid in its place, owned by whoever runs this. A folder under
// packages/ the release does not pack is removed. An archive for no such folder, two for one, a folder with none, or an
// archive entry outside package/ stops it.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const tar = (args) => execFileSync("tar", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

/** Lays `directories` under `root`/packages from the archives in `packed`. Returns `{ laid: [[directory, archive]], removed }`. */
export function layPackages(packed, root, directories) {
  const packages = join(root, "packages");
  const byName = new Map();
  for (const directory of readdirSync(packages)) {
    try { byName.set(JSON.parse(readFileSync(join(packages, directory, "package.json"), "utf8")).name, directory); }
    catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; }
  }
  const archives = new Map();
  for (const archive of readdirSync(packed).filter((file) => file.endsWith(".tgz")).sort()) {
    const path = join(packed, archive);
    const entries = tar(["-tzf", path]).split("\n").filter(Boolean);
    const outside = entries.find((entry) => !entry.startsWith("package/") || entry.split("/").includes(".."));
    if (outside) throw new Error(`${archive}: ${outside} is outside package/`);
    const { name } = JSON.parse(tar(["-xzOf", path, "package/package.json"]));
    const directory = byName.get(name);
    if (!directory || !directories.includes(directory)) throw new Error(`${archive} is ${name}, which is no package the release packs (${directories.join(", ")})`);
    if (archives.has(directory)) throw new Error(`${archives.get(directory)} and ${archive} are both ${name}`);
    archives.set(directory, archive);
  }
  const missing = directories.filter((directory) => !archives.has(directory));
  if (missing.length) throw new Error(`no archive in ${packed} for ${missing.map((directory) => `packages/${directory}`).join(", ")}`);
  const laid = [];
  for (const directory of directories) {
    const folder = join(packages, directory);
    for (const entry of readdirSync(folder)) if (entry !== "node_modules") rmSync(join(folder, entry), { recursive: true, force: true });
    tar(["-xzf", join(packed, archives.get(directory)), "-C", folder, "--strip-components=1", "--no-same-owner", "--no-same-permissions"]);
    laid.push([directory, archives.get(directory)]);
  }
  const removed = readdirSync(packages).filter((directory) => !directories.includes(directory)).sort();
  for (const directory of removed) rmSync(join(packages, directory), { recursive: true, force: true });
  return { laid, removed };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [packed, root, ...directories] = process.argv.slice(2);
  if (!packed || !root || directories.length === 0) {
    console.error("usage: node lay-packages.mjs PACKED ROOT DIRECTORY...");
    process.exit(2);
  }
  const { laid, removed } = layPackages(packed, root, directories);
  for (const [directory, archive] of laid) console.log(`lay-packages: packages/${directory} from ${archive}`);
  if (removed.length) console.log(`lay-packages: removed ${removed.map((directory) => `packages/${directory}`).join(", ")}, which the release does not pack`);
}
