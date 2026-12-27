// The runner and a run's own process as self-contained bundles: `node scripts/bundle-runner.mjs` (after the build) writes
// dist/runner-bundle/bin.js (the runner, src/runner/bin.ts), dist/runner-bundle/run-child.js (a run's process) and
// dist/runner-bundle/secrets.js (what a run's process is started with `--import`), one esbuild bundle of their whole module
// graph, the workspace's packages and every other dependency included, minified, code-split so every import() stays a
// chunk loaded when it is reached. A run's process loads ~300 modules in place of ~1,800 and holds about 40 MiB less
// (changes/runner-bundle.md has the numbers). A runner started from bin.js starts each run's process from run-child.js
// (run-child-host.ts childArgv).
//
// Where it is built: the package's build (package.json), and the image, from the package as its archive lays it
// (docker/Dockerfile's layout stage, `--package`), whose runners start from it (docker/start.sh). It is never packed
// (pack-stage.mjs): it holds its dependencies' code, which an install of the package lays beside it anyway.
//
// One instance of each module. Code the bundle loads at run time by a name or path esbuild cannot follow (a package named
// by a constant, `require` of an optional package, a harness module, a test's faux module) would otherwise load the
// package's own files from node_modules beside the bundle's copy: two instances of a package that keeps state at module
// level (the computer package's recoveries, the kernel's registries), each blind to the other. So the bundle carries one
// more entry for every export of every workspace package serve depends on (WORKSPACE_PREFIX: `export *` from it, sharing
// the chunks the runner's own imports of it are in), and dist/runner-bundle/bundle-hook.js, which every file of the bundle
// imports first, registers a resolve hook (module.registerHooks) that sends each import of such an export, by its
// package's name or by its file's path, to that entry. A file of a workspace package that is none of its exports is not
// sent anywhere: a module loaded by path that wants the bundle's instance imports the package by an export.
//
// What stays outside the bundle, read by path as before:
//  - every file a module reaches by path (serveFile: workers, the script host; a package's own package.json, daemon
//    binaries, vocabulary files): each module's import.meta.url is rewritten to where its file is, resolved at run time
//    from the package that holds it (by name, as an import of it from here would find it), never a path of the machine
//    that bundled it. A worker is a thread of its own with its own modules, so it loads its own files as before.
//  - native addons and packages loaded only when asked for (EXTERNAL).
//  - each workspace package that carries code copied from another project (CARRIER_RECORD): the copied code stays in the
//    package that ships it with its attribution, imported from there by name. Its own imports of a workspace package go
//    to the bundle's entries through the hook, as any module's do.
//
// Nothing else in the bundle needs the boundary rules' allowances (scripts/upstream-attribution.mjs): what it holds is
// third-party code, as its packages ship it, and the workspace's own modules, each checked in its own package. The
// package's files leave it out (`!dist/runner-bundle`), as npm's archive does.
//
//   node scripts/bundle-runner.mjs [--package DIR] [--no-minify] [--out DIR] [--meta FILE]
//       --package: the serve package to bundle, built or laid from its archive (default: the one this script is in)
import { build } from "esbuild";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "../../../scripts/is-main.mjs";

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVE_NAME = "@parcha/agentrun-serve";
/** Where the bundles go, under dist/. */
export const OUT = "dist/runner-bundle";
/** The entries: each a path under dist/ (no extension), written as OUT/<basename>.js. run-child-oom is one of its own,
 *  which a run's process from the bundle is started with `--import` first (run-child-host.ts childArgv): run-child.ts
 *  imports it before any other module, and a split bundle evaluates the entry's shared chunks (nearly every module it
 *  holds) before the entry's own code, so inside run-child.js its OOM score would rise only after they had all loaded. */
export const ENTRIES = ["runner/bin", "runner/run-child", "runner/run-child-oom", "secrets"];
/** The bundle's resolve hook and the map it reads (workspace exports to their entries), written beside the bundles. */
export const HOOK = "bundle-hook.js";
export const WORKSPACE_MAP = "workspace.json";
/** The file name of each workspace export's entry: WORKSPACE_PREFIX + the package's name without its scope, + `.` and the
 *  subpath with each `/` a `.` for an export other than the package's root. */
export const WORKSPACE_PREFIX = "ws-";
/** Imports left as imports: native addons, optional or large packages loaded only when a feature asks for them, and the
 *  coding-agent CLIs' packages (the Claude Agent SDK, Codex), which no image carries: each installs on first use into the
 *  data's harnesses (harness-install.ts), and is never ours to bundle. */
const EXTERNAL = ["@lydell/node-pty", "quickjs-wasi", "*.node", "bufferutil", "utf-8-validate", "@1password/sdk", "opencode-ai", "@pydantic/monty", "@anthropic-ai/claude-agent-sdk", "@anthropic-ai/claude-agent-sdk/*", "@anthropic-ai/claude-code", "@openai/codex", "@openai/codex/*"];
/** The workspace's packages whose exports get an entry: serve's own scope. Serve itself is not among them (its exports are
 *  the server's API and types for a harness module's author, harness-module.ts). */
const WORKSPACE_SCOPE = "@parcha/";
/** What a workspace package that carries code copied from another project holds (scripts/upstream-attribution.mjs: the
 *  copied files' record, beside the NOTICE and LICENSE the package ships). Such a package is never bundled: the copied code
 *  stays in the one package that carries it with its attribution, and the bundle imports it from there by name (external),
 *  its one instance for every importer. bundleRunner refuses a bundle that holds a file of one. */
export const CARRIER_RECORD = "vendor/durable-harness/UPSTREAM.json";

/** The nearest package.json above `file`: its folder and name. */
const packageOf = (() => {
  const seen = new Map();
  return (file) => {
    for (let folder = dirname(file); ; folder = dirname(folder)) {
      if (seen.has(folder)) return seen.get(folder);
      try {
        const name = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")).name;
        if (typeof name === "string") {
          const found = { folder, name };
          seen.set(folder, found);
          return found;
        }
      } catch {}
      if (dirname(folder) === folder) throw new Error(`bundle-runner: no named package.json above ${file}`);
    }
  };
})();

/** The folder of package `name` as an import of it from `from` (a folder) finds it, its links resolved; undefined if none. */
function packageRoot(name, from) {
  for (const folder of createRequire(join(from, "noop.js")).resolve.paths(name) ?? []) {
    if (existsSync(join(folder, name, "package.json"))) return realpathSync(join(folder, name));
  }
  return undefined;
}

/** The JavaScript file an exports value names for an import from Node (`import`, `node`, `default`), or undefined. */
function exportTarget(value) {
  if (typeof value === "string") return /\.m?js$/.test(value) ? value : undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  for (const condition of ["import", "node", "default"]) if (condition in value) return exportTarget(value[condition]);
  return undefined;
}

/** Every workspace package serve depends on (directly or through another one), each with its folder, its exports that
 *  name a JavaScript file (wildcards left out: none names one today), and whether it carries copied code (CARRIER_RECORD). */
export function workspaceExports(root = PACKAGE) {
  const found = new Map();
  const visit = (from) => {
    const manifest = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
      if (!name.startsWith(WORKSPACE_SCOPE) || name === SERVE_NAME || found.has(name)) continue;
      const folder = packageRoot(name, from);
      if (!folder) continue;
      const exports = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")).exports ?? {};
      const subpaths = typeof exports === "string" ? { ".": exports } : exports;
      const entries = {};
      for (const [subpath, value] of Object.entries(subpaths)) {
        const target = exportTarget(value);
        if (subpath.includes("*") || !target || !existsSync(join(folder, target))) continue;
        entries[subpath] = target.replace(/^\.\//, "");
      }
      found.set(name, { folder, entries, carrier: existsSync(join(folder, CARRIER_RECORD)) });
      visit(folder);
    }
  };
  visit(root);
  return found;
}

/** The entry file name (no extension) of `name`'s export `subpath`. */
/** The file name of the entry of a third-party module the carriers import (carrierShared). */
export const SHARED_PREFIX = "shared-";

/** The third-party modules the carriers (external) import by name, each with the names it exports: the ones a carrier,
 *  from where it sits, resolves to the same file the bundle holds, so the bundle's copy serves the carrier too and the
 *  process holds one instance of each, not the bundle's and node_modules' (typebox alone is ~700 modules). Read from each
 *  carrier's dist/; a module's names by loading it (require: Node 24 loads an ES module that way too). */
function carrierShared(carriers, root) {
  const fromRoot = createRequire(join(root, "noop.js"));
  const external = (specifier) => EXTERNAL.some((pattern) => (pattern.endsWith("/*") ? specifier.startsWith(pattern.slice(0, -1)) : specifier === pattern));
  const shared = new Map();
  for (const [, { folder }] of carriers) {
    const from = createRequire(join(folder, "noop.js"));
    const scripts = existsSync(join(folder, "dist")) ? readdirSync(join(folder, "dist"), { recursive: true }).filter((file) => /\.m?js$/.test(file)) : [];
    for (const file of scripts) {
      for (const [, specifier] of readFileSync(join(folder, "dist", file), "utf8").matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"'\n]+)["']/g)) {
        if (shared.has(specifier) || /^(?:\.|\/|node:)/.test(specifier) || builtinModules.includes(specifier) || specifier.startsWith(WORKSPACE_SCOPE) || external(specifier)) continue;
        let names;
        try {
          if (realpathSync(from.resolve(specifier)) !== realpathSync(fromRoot.resolve(specifier))) continue;
          const loaded = from(specifier);
          names = Object.keys(loaded).filter((name) => name !== "__esModule" && /^[A-Za-z_$][\w$]*$/.test(name));
        } catch {
          continue;
        }
        shared.set(specifier, names);
      }
    }
  }
  return shared;
}

/** Each shared module's entry: its names, re-exported from the bundle's copy. */
const sharedEntries = (root, shared) => ({
  name: "shared-entries",
  setup(b) {
    b.onResolve({ filter: /^shared-entry:/ }, (args) => ({ path: args.path.slice("shared-entry:".length), namespace: "shared-entry" }));
    b.onLoad({ filter: /.*/, namespace: "shared-entry" }, (args) => {
      const names = shared.get(args.path);
      const plain = names.filter((name) => name !== "default");
      return { contents: `import * as m from ${JSON.stringify(args.path)};${plain.length ? ` export const { ${plain.join(", ")} } = m;` : ""}${names.includes("default") ? " export default m.default;" : ""}`, loader: "js", resolveDir: root };
    });
  },
});

/** Whether `file` is CommonJS as Node reads it: .cjs is, .mjs is not, any other by its nearest package.json's "type". */
function commonJs(file) {
  if (file.endsWith(".cjs")) return true;
  if (file.endsWith(".mjs")) return false;
  for (let folder = dirname(file); ; folder = dirname(folder)) {
    try {
      return JSON.parse(readFileSync(join(folder, "package.json"), "utf8")).type !== "module";
    } catch {}
    if (dirname(folder) === folder) return true;
  }
}

/** A third-party CommonJS module a file loads by import(), as Node gives it: its module.exports as the default and each of
 *  its own names beside it. esbuild splits such a module into a chunk of its own that exports only the default, so
 *  `const { Agent } = await import("undici")` (the Archil SDK's transport, serve's own pinned dials) read undefined from
 *  the bundle. Each such import gets an entry that requires the module (one instance, the bundle's) and re-exports the
 *  names it has when loaded here, as carrierShared reads a module's names. A module that does not load here keeps
 *  esbuild's chunk. */
const dynamicCommonJs = {
  name: "dynamic-commonjs",
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, async (args) => {
      if (args.kind !== "dynamic-import" || args.path.startsWith("node:") || builtinModules.includes(args.path) || args.path.startsWith(WORKSPACE_SCOPE)) return undefined;
      const found = await b.resolve(args.path, { kind: "import-statement", importer: args.importer, resolveDir: args.resolveDir, namespace: args.namespace });
      if (found.errors.length || found.external || found.namespace !== "file" || !commonJs(found.path)) return undefined;
      let names;
      try {
        names = Object.keys(createRequire(found.path)(found.path)).filter((name) => name !== "default" && name !== "__esModule" && /^[A-Za-z_$][\w$]*$/.test(name));
      } catch {
        return undefined;
      }
      return { path: found.path, namespace: "dynamic-commonjs", pluginData: { names } };
    });
    b.onLoad({ filter: /.*/, namespace: "dynamic-commonjs" }, (args) => {
      const { names } = args.pluginData;
      const local = names.map((name, at) => `const n${at} = m[${JSON.stringify(name)}];`).join(" ");
      const exported = names.map((name, at) => `n${at} as ${name}`).join(", ");
      return { contents: `const m = require(${JSON.stringify(args.path)}); export default m;${names.length ? ` ${local} export { ${exported} };` : ""}`, loader: "js", resolveDir: dirname(args.path) };
    });
  },
};

const sharedName = (specifier) => `${SHARED_PREFIX}${specifier.replace(/[^\w.-]+/g, "_")}`;

const entryName = (name, subpath) => `${WORKSPACE_PREFIX}${name.slice(WORKSPACE_SCOPE.length)}${subpath === "." ? "" : `.${subpath.slice(2).replaceAll("/", ".")}`}`;

// The run-time half of the rewrite, at the top of every output file: a package's root, found from this file the way an
// import of the package from here is (require.resolve.paths: each node_modules folder up from here), and this package's
// own root (the nearest package.json named SERVE_NAME above this file, as serve-file.ts finds it). Its first line loads the
// resolve hook before any module of the file runs.
const BANNER = `import ${JSON.stringify(`./${HOOK}`)};
import { createRequire as __bundleCreateRequire } from "node:module";
import { existsSync as __bundleExists, readFileSync as __bundleRead } from "node:fs";
import { join as __bundleJoin, dirname as __bundleDirname } from "node:path";
import { fileURLToPath as __bundleToPath, pathToFileURL as __bundleToUrl } from "node:url";
const require = __bundleCreateRequire(import.meta.url);
const __bundleRoots = new Map();
function __bundleRoot(name) {
  let root = __bundleRoots.get(name);
  if (root) return root;
  if (name === ${JSON.stringify(SERVE_NAME)}) {
    for (let folder = __bundleDirname(__bundleToPath(import.meta.url)); ; folder = __bundleDirname(folder)) {
      try { if (JSON.parse(__bundleRead(__bundleJoin(folder, "package.json"), "utf8")).name === name) { root = folder; break; } } catch {}
      if (__bundleDirname(folder) === folder) break;
    }
  } else {
    for (const folder of require.resolve.paths(name) ?? []) if (__bundleExists(__bundleJoin(folder, name, "package.json"))) { root = __bundleJoin(folder, name); break; }
  }
  if (!root) throw new Error("runner bundle: no package " + name + " from " + import.meta.url);
  root = __bundleToUrl(root + "/").href;
  __bundleRoots.set(name, root);
  return root;
}`;

// The resolve hook (HOOK), plain JavaScript written beside the bundles as it is here. It marks the process as the bundle's
// (run-child-host.ts starts each run's process from the same bundle), then sends an import of a workspace export, by name
// or by its file's path, to the bundle's entry for it. A package not installed beside the bundle has no path to match; its
// name still does. An import of one of this package's own entries by its file under dist/ (a module loaded in a run's
// process that imports dist/secrets.js by its path, as the image's custody check does) gets the bundle's entry too: the
// map's `own` names each by its path from the bundle's folder. A carrier's import of a third-party module the bundle holds
// (`shared`, by the name the carrier imports it by) gets the bundle's entry for it (carrierShared).
const HOOK_SOURCE = `// Written by scripts/bundle-runner.mjs: the runner bundle's resolve hook (see that script).
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const here = new URL("./", import.meta.url);
globalThis[Symbol.for("agentrun.runner-bundle")] = here.href;
const { packages: map, own, carriers = [], shared = {} } = JSON.parse(readFileSync(new URL(${JSON.stringify(WORKSPACE_MAP)}, here), "utf8"));
const lookup = createRequire(import.meta.url).resolve.paths;
const entry = (file) => new URL(file, here).href;
let carrierUrls;
const inCarrier = (url) => {
  carrierUrls ??= carriers.map((name) => (lookup(name) ?? []).map((under) => join(under, name)).find((at) => existsSync(join(at, "package.json")))).filter(Boolean).map((at) => pathToFileURL(realpathSync(at)).href + "/");
  return carrierUrls.some((folder) => url.startsWith(folder));
};
let byFile;
const files = () => {
  if (byFile) return byFile;
  byFile = new Map();
  for (const [file, bundled] of Object.entries(own)) {
    const at = new URL(file, here);
    if (existsSync(at)) byFile.set(pathToFileURL(realpathSync(at)).href, entry(bundled));
  }
  for (const [name, { entries }] of Object.entries(map)) {
    const folder = (lookup(name) ?? []).map((under) => join(under, name)).find((at) => existsSync(join(at, "package.json")));
    if (!folder) continue;
    const real = realpathSync(folder);
    for (const [target, file] of Object.entries(entries)) byFile.set(pathToFileURL(join(real, target)).href, entry(file));
  }
  return byFile;
};
registerHooks({
  resolve(specifier, context, next) {
    // The bundle's own files import each other by "./<name>.js" alone, each beside the one that names it: nothing to look up.
    if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL?.startsWith(here.href)) return { url: new URL(specifier, context.parentURL).href, format: "module", shortCircuit: true };
    if (specifier.startsWith(${JSON.stringify(WORKSPACE_SCOPE)})) {
      const parts = specifier.split("/");
      const exported = map[parts.slice(0, 2).join("/")]?.subpaths[parts.length > 2 ? "./" + parts.slice(2).join("/") : "."];
      if (exported) return { url: entry(exported), format: "module", shortCircuit: true };
    }
    if (Object.hasOwn(shared, specifier) && context.parentURL && inCarrier(context.parentURL)) return { url: entry(shared[specifier]), format: "module", shortCircuit: true };
    const found = next(specifier, context);
    if (!found.url.startsWith("file:") || found.url.startsWith(here.href)) return found;
    const exported = files().get(found.url);
    return exported ? { url: exported, format: "module", shortCircuit: true } : found;
  },
});
`;

/** Where in `source` a statement may go first without moving its prologue: after a `#!` line, leading comments and a
 *  "use strict" directive, so a module that was strict stays strict. */
const afterPrologue = (source) => /^(?:#![^\n]*\n)?(?:\s+|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:(["'])use strict\1;?)?/.exec(source)[0].length;

/** Rewrites, in every module that names them, import.meta.url to its own file's URL, and CommonJS's __filename and
 *  __dirname (which an ES module bundle does not have) to its own file and folder, each resolved at run time from its
 *  package. A module that declares a __filename or __dirname of its own keeps it. */
const ownUrl = {
  name: "own-import-meta-url",
  setup(b) {
    b.onLoad({ filter: /\.(m?js|cjs)$/, namespace: "file" }, (args) => {
      const source = readFileSync(args.path, "utf8");
      const names = ["__filename", "__dirname"].filter((name) => new RegExp(`\\b${name}\\b`).test(source) && !new RegExp(`\\b(?:const|let|var|function|class)\\s+${name}\\b`).test(source));
      if (!source.includes("import.meta.url") && !names.length) return undefined;
      const { folder, name } = packageOf(args.path);
      const within = relative(folder, args.path).split(sep).join("/");
      const url = `new URL(${JSON.stringify(within)}, __bundleRoot(${JSON.stringify(name)})).href`;
      let contents = source.replaceAll("import.meta.url", `(${url})`);
      if (names.length) {
        const file = `__bundleToPath(${url})`;
        const own = `var ${names.map((each) => (each === "__filename" ? `__filename = ${file}` : `__dirname = __bundleDirname(${file})`)).join(", ")};`;
        const at = afterPrologue(contents);
        contents = `${contents.slice(0, at)}\n${own}\n${contents.slice(at)}`;
      }
      return { contents, loader: "js", resolveDir: dirname(args.path) };
    });
  },
};

/** The files of `files` (absolute) that have a default export of their own: esbuild's reading of each, not bundled. */
async function withDefaults(root, files) {
  const read = await build({ absWorkingDir: root, entryPoints: files, outdir: join(root, ".bundle-runner-exports"), bundle: false, write: false, format: "esm", platform: "node", metafile: true, logLevel: "error" });
  return new Set(Object.values(read.metafile.outputs).filter((output) => output.entryPoint && output.exports.includes("default")).map((output) => resolve(root, output.entryPoint)));
}

/** Each workspace export's entry: a module of its own that re-exports the package's export (its default too, where the
 *  file has one), so its code is the one copy the rest of the bundle imports. */
const workspaceEntries = (root, packages, defaults) => ({
  name: "workspace-entries",
  setup(b) {
    b.onResolve({ filter: /^workspace-entry:/ }, (args) => ({ path: args.path.slice("workspace-entry:".length), namespace: "workspace-entry" }));
    b.onLoad({ filter: /.*/, namespace: "workspace-entry" }, (args) => {
      const [name, subpath] = args.path.split("|");
      const { folder, entries } = packages.get(name);
      const specifier = subpath === "." ? name : `${name}/${subpath.slice(2)}`;
      const withDefault = defaults.has(join(folder, entries[subpath]));
      return { contents: `export * from ${JSON.stringify(specifier)};${withDefault ? ` export { default } from ${JSON.stringify(specifier)};` : ""}`, loader: "js", resolveDir: root };
    });
  },
});

/** Writes the bundles from `root` (this package, built) into `outDir` (under `root`, or absolute: pack-stage writes them into
 *  its stage). Returns the count of modules bundled, the files written (absolute paths), each bundle file's imports of
 *  the bundle's own files, and the bytes of the bundles. */
export async function bundleRunner(root = PACKAGE, { minify = true, meta, outDir = OUT } = {}) {
  const out = isAbsolute(outDir) ? outDir : join(root, outDir);
  rmSync(out, { recursive: true, force: true });
  const packages = workspaceExports(root);
  const carriers = [...packages].filter(([, { carrier }]) => carrier);
  const map = {};
  const workspace = [];
  for (const [name, { entries, carrier }] of packages) {
    if (carrier) continue;
    map[name] = { subpaths: {}, entries: {} };
    for (const [subpath, target] of Object.entries(entries)) {
      const file = entryName(name, subpath);
      map[name].subpaths[subpath] = `${file}.js`;
      map[name].entries[target] = `${file}.js`;
      workspace.push({ in: `workspace-entry:${name}|${subpath}`, out: file });
    }
  }
  const shared = carrierShared(carriers, root);
  for (const specifier of shared.keys()) workspace.push({ in: `shared-entry:${specifier}`, out: sharedName(specifier) });
  const result = await build({
    absWorkingDir: root,
    entryPoints: [...ENTRIES.map((entry) => ({ in: join(root, "dist", `${entry}.js`), out: entry.split("/").at(-1) })), ...workspace],
    outdir: out,
    // Flat, beside the entries: `./bundle-hook.js` from any file is the hook.
    chunkNames: "[name]-[hash]",
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: "node24",
    minify,
    // Error classes are told apart by name in places (run-errors.ts registers them for the channel): keep every name.
    keepNames: true,
    // As pack-stage.mjs: an import made for its effect must stay.
    ignoreAnnotations: true,
    external: [...EXTERNAL, `./${HOOK}`, ...carriers.flatMap(([name]) => [name, `${name}/*`])],
    banner: { js: BANNER },
    plugins: [ownUrl, sharedEntries(root, shared), dynamicCommonJs, workspaceEntries(root, packages, await withDefaults(root, [...packages.values()].flatMap(({ folder, entries }) => Object.values(entries).map((target) => join(folder, target)))))],
    metafile: true,
    logLevel: "warning",
  });
  writeFileSync(join(out, HOOK), HOOK_SOURCE);
  const own = Object.fromEntries(ENTRIES.map((entry) => [relative(out, join(root, "dist", `${entry}.js`)).split(sep).join("/"), `${entry.split("/").at(-1)}.js`]));
  writeFileSync(join(out, WORKSPACE_MAP), `${JSON.stringify({ packages: map, own, carriers: carriers.map(([name]) => name), shared: Object.fromEntries([...shared.keys()].map((specifier) => [specifier, `${sharedName(specifier)}.js`])) })}\n`);
  if (meta) writeFileSync(meta, JSON.stringify(result.metafile));
  // A carrier's file reached by a path its name does not cover (a relative import into it) would bundle copied code.
  const held = Object.keys(result.metafile.inputs).map((input) => resolve(root, input)).filter((input) => carriers.some(([, { folder }]) => existsSync(input) && realpathSync(input).startsWith(`${folder}${sep}`)));
  if (held.length) throw new Error(`bundle-runner: the bundle holds files of a package that carries copied code (${CARRIER_RECORD}), which stays in that package: ${held.slice(0, 5).join(", ")}`);
  const outputs = Object.entries(result.metafile.outputs);
  const written = [...outputs.map(([file]) => resolve(root, file)), join(out, HOOK), join(out, WORKSPACE_MAP)];
  // Each bundle file and the files of the bundle it imports, statically or by import(), as absolute paths.
  const imports = outputs.map(([file, output]) => [resolve(root, file), output.imports.filter((one) => !one.external).map((one) => resolve(root, one.path))]);
  return { modules: Object.keys(result.metafile.inputs).length, files: written.length, written, imports, bytes: outputs.reduce((sum, [, o]) => sum + o.bytes, 0), carriers: carriers.map(([name]) => name) };
}

if (isMain(import.meta)) {
  const args = process.argv.slice(2);
  const metaAt = args.indexOf("--meta");
  const outAt = args.indexOf("--out");
  const outDir = outAt >= 0 ? resolve(args[outAt + 1]) : OUT;
  const packageAt = args.indexOf("--package");
  const root = packageAt >= 0 ? resolve(args[packageAt + 1]) : PACKAGE;
  const { modules, files, bytes } = await bundleRunner(root, { minify: !args.includes("--no-minify"), outDir, ...(metaAt >= 0 ? { meta: args[metaAt + 1] } : {}) });
  console.log(`bundle-runner: ${modules} modules into ${files} files under ${relative(root, isAbsolute(outDir) ? outDir : join(root, outDir)) || outDir} (${(bytes / 1048576).toFixed(1)} MiB)`);
}
