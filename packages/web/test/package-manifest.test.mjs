// What the manifest promises a caller who installs the package, and what the workspace packs from it.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const read = (url) => JSON.parse(readFileSync(url, "utf8"));
const pkg = read(new URL("../package.json", import.meta.url));
const README = new URL("../README.md", import.meta.url);
const PACKAGES = new URL("../../", import.meta.url);
/** Each workspace package's name and version, as this checkout holds them. */
const workspace = new Map(readdirSync(PACKAGES, { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(new URL(`${entry.name}/package.json`, PACKAGES))).flatMap((entry) => {
  const { name, version } = read(new URL(`${entry.name}/package.json`, PACKAGES));
  return name ? [[name, version]] : [];
}));
const inWorkspace = workspace.get(pkg.name) === pkg.version;

test("every @parcha package this one names is the workspace's own version, as a release moves them together", { skip: !inWorkspace && "not inside the workspace" }, () => {
  // The workspace packs each package at the version its manifest holds, and a release moves every @parcha specifier from
  // that version to the next. A range of another shape is left behind, and refuses the packs it is installed beside.
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      if (name.startsWith("@parcha/")) assert.equal(spec, workspace.get(name), `${field}["${name}"]`);
    }
  }
});

test("pi-browser is no peer: the guard is the caller's, and a guard that never asks beforeRedirect is refused when a page is read", () => {
  assert.equal(pkg.peerDependencies?.["@parcha/pi-browser"], undefined);
  assert.ok(pkg.devDependencies?.["@parcha/pi-browser"], "the tests run on pi-browser's guard");
});

test("each package a README example imports is a devDependency, so the example runs in this package's tests", { skip: !existsSync(README) && "no README beside this copy of the package" }, () => {
  const imported = new Set([...readFileSync(README, "utf8").matchAll(/from "(@parcha\/[^"]+)"/g)].map((match) => match[1]).filter((name) => name !== pkg.name));
  for (const name of imported) assert.ok(pkg.devDependencies?.[name], `${name} is imported by a README example`);
});
