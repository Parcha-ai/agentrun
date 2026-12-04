// lay-packages.mjs (the image's layout stage): each package the release packs is laid from its archive beside its own
// node_modules, a package it does not pack leaves, and anything but one archive per package stops the build.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { layPackages } from "../docker/lay-packages.mjs";
import { scratch } from "./support.mjs";

const write = (path, text) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text); };

/** An npm-shaped archive of `name` holding `files` ({ path: text }) under package/, in `packed`. */
function archive(packed, file, name, files, top = "package") {
  const staging = join(packed, `.${file}`);
  write(join(staging, top, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
  for (const [path, text] of Object.entries(files)) write(join(staging, top, path), text);
  execFileSync("tar", ["-czf", join(packed, file), "-C", staging, top]);
  execFileSync("rm", ["-r", staging]);
}

async function workspace(t) {
  const dir = await scratch(t);
  const root = join(dir, "root");
  for (const [directory, name] of [["serve", "@x/serve"], ["dsl", "@x/dsl"], ["bench", "@x/bench"]]) {
    write(join(root, "packages", directory, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
    write(join(root, "packages", directory, "src", "index.ts"), "source the image never runs");
    write(join(root, "packages", directory, "node_modules", "dep", "index.js"), "installed from the lock");
  }
  const packed = join(dir, "packed");
  mkdirSync(packed);
  archive(packed, "x-serve-1.0.0.tgz", "@x/serve", { "dist/cli.js": "the shipped server", "README.md": "readme" });
  archive(packed, "x-dsl-1.0.0.tgz", "@x/dsl", { "dist/index.js": "the shipped dsl" });
  return { root, packed };
}

test("each package is its archive's files beside its own node_modules, and a package the release does not pack leaves", async (t) => {
  const { root, packed } = await workspace(t);
  const { laid, removed } = layPackages(packed, root, ["serve", "dsl"]);
  assert.deepEqual(laid, [["serve", "x-serve-1.0.0.tgz"], ["dsl", "x-dsl-1.0.0.tgz"]]);
  assert.deepEqual(removed, ["bench"]);
  assert.deepEqual(readdirSync(join(root, "packages")).sort(), ["dsl", "serve"]);
  assert.deepEqual(readdirSync(join(root, "packages", "serve")).sort(), ["README.md", "dist", "node_modules", "package.json"], "no src/: only what the archive holds, and node_modules");
  assert.equal(readFileSync(join(root, "packages", "serve", "dist", "cli.js"), "utf8"), "the shipped server");
  assert.equal(readFileSync(join(root, "packages", "serve", "node_modules", "dep", "index.js"), "utf8"), "installed from the lock");
  assert.ok(!existsSync(join(root, "packages", "dsl", "src")));
});

test("an archive of no package the release packs, two for one package, a package with none, or an entry outside package/ stops it", async (t) => {
  let { root, packed } = await workspace(t);
  archive(packed, "x-bench-1.0.0.tgz", "@x/bench", {});
  assert.throws(() => layPackages(packed, root, ["serve", "dsl"]), /x-bench-1\.0\.0\.tgz is @x\/bench, which is no package the release packs/);

  ({ root, packed } = await workspace(t));
  archive(packed, "x-serve-2.0.0.tgz", "@x/serve", {});
  assert.throws(() => layPackages(packed, root, ["serve", "dsl"]), /x-serve-1\.0\.0\.tgz and x-serve-2\.0\.0\.tgz are both @x\/serve/);

  ({ root, packed } = await workspace(t));
  assert.throws(() => layPackages(packed, root, ["serve", "dsl", "bench"]), /no archive in .* for packages\/bench/);
  assert.ok(existsSync(join(root, "packages", "serve", "src")), "nothing is laid before every archive is accounted for");

  ({ root, packed } = await workspace(t));
  archive(packed, "x-odd-1.0.0.tgz", "@x/odd", {}, "elsewhere");
  assert.throws(() => layPackages(packed, root, ["serve", "dsl"]), /x-odd-1\.0\.0\.tgz: elsewhere\/ is outside package\//);
});
