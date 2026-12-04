// The README's examples run against this package's build as written: each ```js block is run on its own in a child
// process (fixtures/readme-preload.mjs), `@parcha/agentrun-web` resolving to dist/ and nothing leaving the machine, so a
// provider answers that it could not connect. What it checks is that every name an example imports exists, every config
// it passes is taken and every call it makes returns. The README shows the setup AgentRun's server ships.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const README = new URL("../README.md", import.meta.url);
const PRELOAD = new URL("./fixtures/readme-preload.mjs", import.meta.url).href;
const text = existsSync(README) ? readFileSync(README, "utf8") : undefined;
const blocks = text === undefined ? [] : [...text.matchAll(/^```js\n([\s\S]*?)^```$/gm)].map((match) => match[1]);
/** Why `name` does not load from this package as it would for a caller who installed it; undefined when it loads. */
const loadError = async (name) => import(name).then(() => undefined, (error) => error);

test("the README shows the shipped setup: Jev ranking and labelling search results, a fetch that finds an objective", { skip: text === undefined && "no README beside this copy of the package" }, () => {
  assert.ok(blocks.length >= 2, `${blocks.length} js examples`);
  assert.ok(blocks.some((code) => /jevWebDecider\(/.test(code) && /judge: \{ decider: jev\.decider \}/.test(code)), "an example builds Jev's web decider and judges with it");
  assert.ok(blocks.some((code) => /\.fetch\([^)]*find:/s.test(code)), "an example fetches to find an objective");
  assert.doesNotMatch(text, /"drop"`?,? (?:is )?the default/i);
});

for (const [i, code] of blocks.entries()) {
  const needs = [...new Set([...code.matchAll(/from "(@parcha\/[^"]+)"/g)].map((match) => match[1]))].filter((name) => name !== "@parcha/agentrun-web");
  test(`README example ${i + 1} runs against the build (${needs.join(", ") || "no other package"})`, { timeout: 120_000 }, async (t) => {
    // Each is a devDependency (package-manifest.test.mjs), so one that does not load is a broken example, never a skip.
    for (const name of needs) {
      const error = await loadError(name);
      assert.equal(error, undefined, `${name}, imported by example ${i + 1}, does not load: ${error?.message}`);
    }
    const dir = mkdtempSync(join(tmpdir(), "web-readme-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, `example-${i + 1}.mjs`);
    writeFileSync(file, code);
    // A key that is no one's: the example reads TYPESAFE_API_KEY, and nothing it sends leaves the machine.
    const run = spawnSync(process.execPath, ["--import", PRELOAD, file], { encoding: "utf8", timeout: 100_000, env: { ...process.env, TYPESAFE_API_KEY: "fake-test-key" } });
    assert.equal(run.status, 0, `example ${i + 1} exited ${run.status} (${run.signal ?? "no signal"}):\n${run.stderr}\n--- example ---\n${code}`);
  });
}
