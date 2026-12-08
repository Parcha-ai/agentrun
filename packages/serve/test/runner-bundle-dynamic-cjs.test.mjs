// The runner's bundle (scripts/bundle-runner.mjs) splits each module a file loads by import() into a chunk of its own. For
// a CommonJS module, Node's own import() gives its exports by name beside the default (`const { Agent } = await
// import("undici")`), and the bundle's chunk must too: the Archil SDK builds its pooled transport that way, so a chunk
// that exports only `default` broke every Archil call a runner makes ("o is not a constructor").
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { bundleRunner } from "../scripts/bundle-runner.mjs";

const PACKAGE = fileURLToPath(new URL("../", import.meta.url));

test("a third-party CommonJS module the bundle loads by import() keeps its names: undici's Agent and fetch, and every other such chunk's", { timeout: 180_000 }, async (t) => {
  // Under the package's node_modules, as pack-stage.test.mjs lays its bundle: a chunk finds the packages it names from
  // where it sits, and dist/, which other tests copy and scan, is left alone.
  const out = mkdtempSync(join(PACKAGE, "node_modules", ".runner-bundle-dynamic-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const meta = join(out, "meta.json");
  await bundleRunner(PACKAGE, { outDir: join(out, "bundle"), meta });
  const { outputs } = JSON.parse(readFileSync(meta, "utf8"));
  const loaded = new Set(Object.values(outputs).flatMap(({ imports }) => imports.filter((one) => one.kind === "dynamic-import" && !one.external).map((one) => one.path)));
  // Each chunk an import() loads whose module is a third-party file, by that file (its namespace prefix, if any, cut).
  const chunks = Object.entries(outputs)
    .filter(([file, { entryPoint }]) => loaded.has(file) && entryPoint?.includes("node_modules/"))
    .map(([file, { entryPoint, exports }]) => ({ file, module: resolve(PACKAGE, entryPoint.replace(/^[\w-]+:/, "")), exports }));
  const undici = chunks.find(({ module }) => /\/node_modules\/undici\/index\.js$/.test(module));
  assert.ok(undici, `the bundle loads undici by import() (the Archil SDK's transport): ${chunks.map(({ module }) => module).join(", ")}`);
  for (const name of ["Agent", "fetch", "default"]) assert.ok(undici.exports.includes(name), `undici's chunk exports ${name}: it exports ${undici.exports.join(", ")}`);
  // Loaded as the runner loads it, in a process of its own: an Agent is made and closed, as the Archil SDK's transport
  // makes one (no request is sent).
  const chunk = pathToFileURL(resolve(PACKAGE, undici.file)).href;
  const loads = spawnSync(process.execPath, ["--input-type=module", "-e", `const { Agent, fetch } = await import(${JSON.stringify(chunk)}); if (typeof Agent !== "function" || typeof fetch !== "function") throw new Error("Agent " + typeof Agent + ", fetch " + typeof fetch); await new Agent({ connections: 1 }).close(); console.log("made and closed an Agent");`], { encoding: "utf8", timeout: 60_000 });
  assert.equal(loads.status, 0, `undici's chunk loads in a process of its own: ${loads.stderr}`);
  assert.match(loads.stdout, /made and closed an Agent/);
  const short = [];
  for (const { file, module, exports } of chunks) {
    let names;
    try {
      names = Object.keys(createRequire(module)(module)).filter((name) => name !== "default" && name !== "__esModule" && /^[A-Za-z_$][\w$]*$/.test(name));
    } catch {
      continue;
    }
    const missing = names.filter((name) => !exports.includes(name));
    if (missing.length) short.push(`${file} (${module}): ${missing.slice(0, 5).join(", ")}`);
  }
  assert.deepEqual(short, [], "every chunk an import() loads exports the names Node's own import of its module gives");
});
