// tsc writes a declaration file for every source file, but a consumer only ever reads the ones the package's `exports`
// "types" entries reach. The rest ship in the tarball for nobody and cost every install their unpacking. This keeps the
// declarations reachable from those entries, following relative imports, `/// <reference path>` and self-references
// through `exports`, and deletes every other declaration under dist. A reachable import that names no file fails the
// build rather than ship a declaration that points at nothing.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { importsOf } from "../../../scripts/package-imports.mjs";

const DECLARATION = /\.d\.(?:ts|mts|cts)$/;

/** The declaration file a specifier in `from` names, or undefined when none exists. */
function declarationFor(from, specifier) {
  const base = resolve(dirname(from), specifier);
  const candidates = [
    base.replace(/\.js$/, ".d.ts"),
    base.replace(/\.mjs$/, ".d.mts"),
    base.replace(/\.cjs$/, ".d.cts"),
    `${base}.d.ts`,
    join(base, "index.d.ts"),
    base,
  ];
  return candidates.find((file) => DECLARATION.test(file) && existsSync(file));
}

/** The declaration files under `packageRoot` its `exports` "types" entries reach, as absolute paths. */
export function reachableDeclarations(packageRoot) {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  const typesOf = (target) => (typeof target === "object" && target !== null ? target.types : undefined);
  const entries = Object.values(manifest.exports ?? {}).map(typesOf).filter(Boolean);
  if (entries.length === 0) throw new Error(`${manifest.name} exports no "types" entry`);
  const seen = new Set();
  const todo = entries.map((entry) => join(packageRoot, entry));
  while (todo.length > 0) {
    const file = todo.pop();
    if (seen.has(file)) continue;
    if (!existsSync(file)) throw new Error(`${relative(packageRoot, file)} is a "types" target that does not exist`);
    seen.add(file);
    const source = readFileSync(file, "utf8");
    const references = ts.preProcessFile(source, true, true).referencedFiles.map((ref) => ref.fileName);
    for (const specifier of [...importsOf(source), ...references.map((path) => (path.startsWith(".") ? path : `./${path}`))]) {
      if (specifier === manifest.name || specifier.startsWith(`${manifest.name}/`)) {
        const target = typesOf(manifest.exports[`.${specifier.slice(manifest.name.length)}`]);
        if (!target) throw new Error(`${relative(packageRoot, file)} imports ${specifier}, which ${manifest.name} does not export`);
        todo.push(join(packageRoot, target));
      } else if (specifier.startsWith(".") && !specifier.endsWith(".json")) {
        const declaration = declarationFor(file, specifier);
        if (!declaration) throw new Error(`${relative(packageRoot, file)} imports ${specifier}, which has no declaration file`);
        todo.push(declaration);
      }
    }
  }
  return seen;
}

/** Deletes the declarations under `packageRoot/dist` that no "types" entry reaches; returns the counts. */
export function pruneTypes(packageRoot) {
  const keep = reachableDeclarations(packageRoot);
  let kept = 0;
  let removed = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (DECLARATION.test(entry.name) || /\.d\.(?:ts|mts|cts)\.map$/.test(entry.name)) {
        const declaration = path.replace(/\.map$/, "");
        if (keep.has(declaration)) kept += path === declaration ? 1 : 0;
        else {
          rmSync(path);
          removed += path === declaration ? 1 : 0;
        }
      }
    }
  };
  walk(join(packageRoot, "dist"));
  return { kept, removed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { kept, removed } = pruneTypes(join(dirname(fileURLToPath(import.meta.url)), ".."));
  console.log(`prune-types: kept ${kept} declaration files, removed ${removed} no "types" entry reaches`);
}
