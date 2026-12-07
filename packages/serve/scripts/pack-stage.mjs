// What npm packs for this package: its `files` as the build leaves them, except that the JavaScript under dist/ is one
// esbuild bundle (split into shared chunks) in place of tsc's file per module. tsc's dist stays what the tests and the
// workspace run; only the packed copy is bundled.
//   node scripts/pack-stage.mjs OUT
//       lays the package to pack in OUT (scripts/pack-packages.mjs packs OUT in place of the package's folder).
// Each entry keeps its path under dist/, so every file anything outside the bundle reaches by path still exists there:
// the package's exports and bin, each worker and file the server names through serveFile (src/serve-file.ts), and the
// dist files an image built on this package imports (ENTRIES says which is which). The script host is bundled alone
// (ALONE): one file that shares no chunk, since the script jail lets the child that runs it read no other file of the
// package. A module named nowhere here is reachable only from inside the bundle. Declarations, JSON, the console (its scripts too) and every other file under dist/
// that is not tsc's build of a module in src/ are copied as the build left them.
// The runner's own bundle (scripts/bundle-runner.mjs: the runner and a run's process, dependencies included) is laid in
// dist/runner-bundle/, bundled afresh from the same build, never copied from the build's folder; the image starts its
// runners from it (docker/start.sh).
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "../../../scripts/is-main.mjs";
import { bundleRunner, OUT as RUNNER_BUNDLE } from "./bundle-runner.mjs";

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Each path under dist/ (no extension) that stays a file of its own, and why. */
export const ENTRIES = {
  // The package's exports and its bin's target.
  index: "export .",
  "harness-module": "export ./harness",
  conformance: "export ./conformance",
  manifest: "export ./manifest",
  "template-source": "export ./template-source",
  cli: "launcher/agentrun-serve runs it",
  "runner/bin": "the runner on its own: `agentrun-serve -- node dist/runner/bin.js --data D`",
  // What the server starts by path (serveFile in src/), each a worker or a process of its own.
  "cut-worker": "serveFile",
  "export-worker": "serveFile",
  "feed/parse-worker": "serveFile",
  "import-worker": "serveFile",
  "learn/dry-run-worker": "serveFile",
  "pattern-worker": "serveFile",
  "runner/code-wasm-worker": "serveFile",
  "runner/conformance/child": "serveFile",
  "runner/run-child": "serveFile",
  "runner/run-cut-worker": "serveFile",
  secrets: "serveFile",
  "store/sqlite/worker": "serveFile",
  "workspace/grep-worker": "serveFile",
  "cli-learning/entry": "serveFile: the Claude Code and Codex hooks `learning connect` writes run it",
  "runner/pi-pane-extension": "serveFile: a pane's pi loads it as its one extension (runner/pi-attach.ts)",
  "runner/pane-sh": "serveFile: a Claude pane's Bash runs it as its shell prefix (runner/claude-attach.ts); it imports nothing",
  "native/remote-worker-bridge": "a worker command a remote host starts by path",
  // What an image built on this package imports by path: the server's own (docker/ffmpeg-check.mjs,
  // scripts/bake-harnesses.mjs, scripts/dial-conformance.mjs, docker/image-custody-check.mjs) and a derived image's
  // (its templates step reads readPackages; its bake check reads the harness installs).
  adapters: "scripts/bake-harnesses.mjs",
  "harness-agy": "scripts/bake-harnesses.mjs",
  "harness-install": "scripts/bake-harnesses.mjs and a derived image's bake check",
  "computer-record": "docker/ffmpeg-check.mjs",
  "computer-attach": "scripts/dial-conformance.mjs",
  "runner/claim-secrets": "docker/image-custody-check.mjs",
  "runner/meta-tools": "docker/script-jail-check.mjs",
  "runner/script-jail": "docker/script-jail-check.mjs",
  "runner/subreaper": "docker/exec-window-check.mjs --run",
  templates: "a derived image's templates step (readPackages)",
};

/** Each path under dist/ (no extension) bundled alone: one file holding all of its own code, sharing no chunk, so a process
 *  that runs it reads no other file of the package. */
export const ALONE = {
  "runner/script-host": "the script jail execs it by path, in a child that may read the host and the manifest of the package alone",
};

const isScript = (path) => path.endsWith(".js") || path.endsWith(".mjs");

/** Whether `file` (under `root`/dist) is tsc's build of a module in src/, which the bundle replaces. Any other script under
 *  dist/ (the console's assets, which Vite built for the browser) is copied as it is. */
const compiled = (root, file) => {
  const base = relative(join(root, "dist"), file).replace(/\.m?js$/, "");
  return [".ts", ".tsx", ".mts", ".js", ".mjs"].some((extension) => existsSync(join(root, "src", `${base}${extension}`)));
};

/** Lays the package to pack from `root` (this package, built) in `out`. Returns the count of modules bundled, the files
 *  written, `from`: for each JavaScript file written, the dist modules (paths from `root`) whose code it holds, and
 *  `runnerImports`: for each file of the runner's bundle, the files of that bundle it imports. */
export async function stage(root = PACKAGE, out) {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(join(root, "package.json"), join(out, "package.json"));
  const dist = join(root, "dist");
  for (const entry of manifest.files) {
    if (!existsSync(join(root, entry))) continue;
    // The runner's bundle is laid below, from this build, never copied.
    cpSync(join(root, entry), join(out, entry), { recursive: true, filter: (source) => source !== join(root, RUNNER_BUNDLE) && !(source.startsWith(`${dist}/`) && isScript(source) && statSync(source).isFile() && compiled(root, source)) });
  }
  const missing = [...Object.keys(ENTRIES), ...Object.keys(ALONE)].filter((entry) => !existsSync(join(dist, `${entry}.js`)));
  if (missing.length) throw new Error(`pack-stage: the build left no ${missing.map((entry) => `dist/${entry}.js`).join(", ")}: build the package first`);
  const shared = await bundle(root, out, ENTRIES, true);
  const alone = await bundle(root, out, ALONE, false);
  const runner = await bundleRunner(root, { outDir: join(out, RUNNER_BUNDLE) });
  const outputs = [...shared.outputs, ...alone.outputs];
  const written = [...outputs.map(([file]) => file), ...runner.written.map((file) => relative(out, file))].sort();
  const from = Object.fromEntries(outputs.filter(([file]) => isScript(file)));
  // The runner's bundle's own imports, each file of it with the files of the bundle it imports (paths from `out`).
  const runnerImports = Object.fromEntries(runner.imports.map(([file, imported]) => [relative(out, file), imported.map((one) => relative(out, one))]));
  return { bundled: new Set([...shared.inputs, ...alone.inputs]).size, written, from, runnerImports };
}

/** esbuild's bundle of `entries` from `root`'s dist into `out`'s, split into shared chunks or each alone. Returns each
 *  file written (a path from `out`) with the dist modules whose code it holds, and the modules bundled. */
async function bundle(root, out, entries, splitting) {
  const dist = join(root, "dist");
  const result = await build({
    absWorkingDir: root,
    entryPoints: Object.keys(entries).map((entry) => join(dist, `${entry}.js`)),
    outdir: join(out, "dist"),
    outbase: dist,
    bundle: true,
    splitting,
    format: "esm",
    platform: "node",
    target: "node22",
    // Dependencies stay imports, resolved from node_modules as before.
    packages: "external",
    chunkNames: "chunks/[name]-[hash]",
    // The manifest's "sideEffects": false is about a consumer's bundler; inside the package an import made for its effect
    // (openapi.js registers the e-mail routes that way) must stay.
    ignoreAnnotations: true,
    legalComments: "inline",
    metafile: true,
    logLevel: "warning",
  });
  // The metafile's paths are relative to absWorkingDir.
  const outputs = Object.entries(result.metafile.outputs).map(([file, output]) => [relative(out, resolve(root, file)), Object.keys(output.inputs).map((input) => relative(root, resolve(root, input))).sort()]);
  return { outputs, inputs: Object.keys(result.metafile.inputs) };
}

if (isMain(import.meta)) {
  const [out] = process.argv.slice(2);
  if (!out) {
    console.error("usage: node scripts/pack-stage.mjs OUT");
    process.exit(2);
  }
  const { bundled, written } = await stage(PACKAGE, resolve(out));
  console.log(`pack-stage: ${bundled} modules into ${written.length} files (${written.filter((file) => file.startsWith("dist/chunks/")).length} shared chunks)`);
}
