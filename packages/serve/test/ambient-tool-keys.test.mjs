// The serve tests' preload (fixtures/sqlite-guard-register.mjs) removes the tool keys a machine's environment may hold
// (fixtures/ambient-tool-keys.mjs) before secrets.js reads them, so no test server holds one it was not given, and a test
// that sets one itself still gets it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PRELOAD = fileURLToPath(new URL("./fixtures/sqlite-guard-register.mjs", import.meta.url));
const SECRETS = new URL("../dist/secrets.js", import.meta.url).href;
const fake = (name) => `not-a-secret-${name}-0123456789abcdef`;
const NAMES = ["PARALLEL_API_KEY", "FIRECRAWL_API_KEY", "BROWSERBASE_API_KEY"];
const AMBIENT = Object.fromEntries(NAMES.map((name) => [name, fake(`ambient-${name}`)]));
const ON_PURPOSE = fake("set-on-purpose");

/** What a test process started under the preload, with the three keys in its environment, reads for each: as secret()
 *  holds it and as process.env has it, after `body` runs. */
function readUnderPreload(body = "") {
  const script = `${body}
const { secret } = await import(${JSON.stringify(SECRETS)});
const names = ${JSON.stringify(NAMES)};
process.stdout.write(JSON.stringify({ held: names.map((n) => secret(n) ?? null), env: names.map((n) => process.env[n] ?? null) }));`;
  const child = spawnSync(process.execPath, ["--import", PRELOAD, "--input-type=module", "-e", script], {
    env: { ...process.env, ...AMBIENT },
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test("a tool key the machine's environment holds reaches no test server: the preload removes it before secrets.js reads it", () => {
  assert.deepEqual(readUnderPreload(), { held: [null, null, null], env: [null, null, null] });
});

test("a test that sets a tool key itself still gets it, from secret() as a server reads it", () => {
  const read = readUnderPreload(`process.env.PARALLEL_API_KEY = ${JSON.stringify(ON_PURPOSE)};`);
  assert.deepEqual(read.held, [ON_PURPOSE, null, null]);
});
