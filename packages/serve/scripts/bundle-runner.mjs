// The runner and a run's own process as self-contained bundles: `node scripts/bundle-runner.mjs` (after the build) writes
// dist/runner-bundle/bin.js (the runner, src/runner/bin.ts) and dist/runner-bundle/run-child.js (a run's process), each
// one esbuild bundle of its whole module graph, dependencies included, minified, code-split so every import() stays a
// chunk loaded when it is reached. A run's process loads ~280 modules in place of ~2,150 and holds about half the heap
// (changes/runner-bundle.md has the numbers). Opt in on a runner with AGENTRUN_RUN_CHILD_BUNDLE=1 (run-child-host.ts
// childArgv); without it nothing here is used. pack-stage.mjs is the published package's bundle and is unchanged.
//
// What stays outside the bundle, read by path as before:
//  - dist/secrets.js: a run's process is started with `--import dist/secrets.js`, which reads its keys from descriptor 3
//    once; the bundle imports that same instance (`../secrets.js`), never a copy of its own.
//  - every file a module reaches by path (serveFile: workers, run-child.js's siblings; a package's own package.json,
//    daemon binaries, vocabulary files): each module's import.meta.url is rewritten to where its file is, resolved at run
//    time from the package that holds it (by name, as an import of it from here would find it), never a path of the
//    machine that bundled it.
//  - native addons and packages loaded only when asked for (EXTERNAL).
//
//   node scripts/bundle-runner.mjs [--no-minify] [--inline-workspace] [--out DIR under the package] [--meta FILE]
import { build } from "esbuild";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "../../../scripts/is-main.mjs";

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVE_NAME = "@parcha/agentrun-serve";
/** Where the bundles go, under dist/ (so `../secrets.js` from a chunk is dist/secrets.js in every layout). */
export const OUT = "dist/runner-bundle";
/** The entries: each a path under dist/ (no extension), written as OUT/<basename>.js. */
export const ENTRIES = ["runner/bin", "runner/run-child"];
/** Imports left as imports: native addons, optional or large packages loaded only when a feature asks for them. */
const EXTERNAL = ["@lydell/node-pty", "quickjs-wasi", "*.node", "bufferutil", "utf-8-validate", "@1password/sdk", "opencode-ai", "@pydantic/monty"];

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

// The run-time half of the rewrite, at the top of every output file: a package's root, found from this file the way an
// import of the package from here is (require.resolve.paths: each node_modules folder up from here), and this package's
// own root (the nearest package.json named SERVE_NAME above this file, as serve-file.ts finds it).
const BANNER = `import { createRequire as __bundleCreateRequire } from "node:module";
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

/** Rewrites import.meta.url in every module that names it to its own file's URL, resolved at run time from its package. */
const ownUrl = {
  name: "own-import-meta-url",
  setup(b) {
    b.onLoad({ filter: /\.(m?js|cjs)$/ }, (args) => {
      const source = readFileSync(args.path, "utf8");
      if (!source.includes("import.meta.url")) return undefined;
      const { folder, name } = packageOf(args.path);
      const within = relative(folder, args.path).split(sep).join("/");
      const url = `new URL(${JSON.stringify(within)}, __bundleRoot(${JSON.stringify(name)})).href`;
      return { contents: source.replaceAll("import.meta.url", `(${url})`), loader: "js", resolveDir: dirname(args.path) };
    });
  },
};

/** dist/secrets.js stays the one instance a run's process preloaded: imported as `../secrets.js` from OUT. */
const secretsOutside = (root) => ({
  name: "secrets-outside",
  setup(b) {
    const secrets = join(root, "dist/secrets.js");
    b.onResolve({ filter: /secrets\.js$/ }, (args) => (resolve(args.resolveDir, args.path) === secrets ? { path: "../secrets.js", external: true } : undefined));
  },
});

/** Writes the bundles from `root` (this package, built). Returns the files written and the modules bundled. */
export async function bundleRunner(root = PACKAGE, { minify = true, meta, inlineWorkspace = false, outDir = OUT } = {}) {
  const out = join(root, outDir);
  rmSync(out, { recursive: true, force: true });
  const result = await build({
    absWorkingDir: root,
    entryPoints: ENTRIES.map((entry) => join(root, "dist", `${entry}.js`)),
    outdir: out,
    entryNames: "[name]",
    // Flat, beside the entries: `../secrets.js` from any of them is dist/secrets.js.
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
    // The workspace's own packages stay imports by default: a module loaded by path at run time (a harness module, a
    // test's faux module) imports them too, and a package that keeps state at module level (the computer package's
    // recoveries, the kernel's registries) must be one instance for both. --inline-workspace bundles them too.
    external: inlineWorkspace ? EXTERNAL : [...EXTERNAL, "@parcha/*"],
    banner: { js: BANNER },
    plugins: [ownUrl, secretsOutside(root)],
    metafile: true,
    logLevel: "warning",
  });
  if (meta) writeFileSync(meta, JSON.stringify(result.metafile));
  const outputs = Object.entries(result.metafile.outputs);
  return { modules: Object.keys(result.metafile.inputs).length, files: outputs.length, bytes: outputs.reduce((sum, [, o]) => sum + o.bytes, 0) };
}

if (isMain(import.meta)) {
  const args = process.argv.slice(2);
  const metaAt = args.indexOf("--meta");
  const outAt = args.indexOf("--out");
  const outDir = outAt >= 0 ? args[outAt + 1] : OUT;
  const { modules, files, bytes } = await bundleRunner(PACKAGE, { minify: !args.includes("--no-minify"), inlineWorkspace: args.includes("--inline-workspace"), outDir, ...(metaAt >= 0 ? { meta: args[metaAt + 1] } : {}) });
  console.log(`bundle-runner: ${modules} modules into ${files} files under ${outDir} (${(bytes / 1048576).toFixed(1)} MiB)`);
}
