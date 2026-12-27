// The pinned Codex `agentrun codex` runs when the person's own is not the session's version: the npm platform package
// fetched from the registry, checked against its pinned integrity before anything of it is unpacked, kept in this user's
// cache and run from there. Against a stand-in registry on this machine, with a package made here and its integrity:
// nothing is fetched from the network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { test } from "node:test";
import { CODEX_INTEGRITY, CODEX_TRIPLES, CODEX_VERSION, pinnedCodex } from "../lib/codex-pin.mjs";
import { PinError } from "../lib/pin.mjs";
import { stranger } from "../../serve/test/fixtures/stranger.mjs";
import { scratch } from "./support.mjs";

const quiet = { stderr: { write: () => true } };

/** A platform package as npm publishes one (package/vendor/<triple>/bin/codex), its binary a script saying `says`. */
function packageOf(dir, platform, says) {
  const root = join(dir, "pkg");
  const bin = join(root, "package", "vendor", CODEX_TRIPLES[platform], "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "codex"), `#!/bin/sh\necho ${says}\n`);
  chmodSync(join(bin, "codex"), 0o755);
  const tarball = join(dir, "codex.tgz");
  execFileSync("tar", ["-czf", tarball, "-C", root, "package"]);
  const bytes = readFileSync(tarball);
  return { bytes, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };
}

/** A registry that answers the platform package's tarball path with `bytes`, counting what it was asked. */
async function registry(t, bytes) {
  const asked = [];
  const server = createServer((req, res) => {
    if (stranger(req, res)) return;
    asked.push(req.url);
    if (req.url !== `/@openai/codex/-/codex-${CODEX_VERSION}-linux-x64.tgz`) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { asked, url: `http://127.0.0.1:${server.address().port}/` };
}

test("the pinned Codex is fetched from the registry once, checked against its integrity, and run from the cache after that", async (t) => {
  const { dir, env } = scratch("codex-pin");
  const made = packageOf(dir, "linux-x64", "pinned-codex");
  const { asked, url } = await registry(t, made.bytes);
  const pinEnv = { ...env, XDG_CACHE_HOME: join(dir, ".cache"), npm_config_registry: url };
  const integrity = { "linux-x64": made.integrity };
  const first = await pinnedCodex({ env: pinEnv, io: quiet, platform: "linux-x64", integrity });
  assert.equal(first, join(dir, ".cache", "agentrun", "codex", CODEX_VERSION, "package", "vendor", "x86_64-unknown-linux-musl", "bin", "codex"));
  assert.equal(execFileSync(first, { encoding: "utf8" }).trim(), "pinned-codex", "the package's own binary, unpacked");
  assert.deepEqual(asked, [`/@openai/codex/-/codex-${CODEX_VERSION}-linux-x64.tgz`], "the platform package npm's own `npm pack @openai/codex@<version>-<platform>` fetches");
  assert.deepEqual(readdirSync(join(dir, ".cache", "agentrun", "codex")), [CODEX_VERSION], "nothing left beside it: no tarball, no half-unpacked folder");

  const again = await pinnedCodex({ env: pinEnv, io: quiet, platform: "linux-x64", integrity });
  assert.equal(again, first);
  assert.equal(asked.length, 1, "kept: the second run asks the registry nothing");
});

test("a package whose integrity is not the pinned one is refused: nothing of it is unpacked, kept or run", async (t) => {
  const { dir, env } = scratch("codex-pin-bad");
  const made = packageOf(dir, "linux-x64", "not-the-pinned-one");
  const { asked, url } = await registry(t, made.bytes);
  const pinEnv = { ...env, XDG_CACHE_HOME: join(dir, ".cache"), npm_config_registry: url };
  const other = `sha512-${createHash("sha512").update("another package").digest("base64")}`;
  await assert.rejects(pinnedCodex({ env: pinEnv, io: quiet, platform: "linux-x64", integrity: { "linux-x64": other } }), (error) => {
    assert.ok(error instanceof PinError, String(error));
    assert.match(error.message, /is not the pinned one/);
    assert.ok(error.message.includes(made.integrity) && error.message.includes(other), "both integrities named");
    return true;
  });
  assert.equal(asked.length, 1);
  assert.deepEqual(readdirSync(join(dir, ".cache", "agentrun", "codex")), [], "no version folder, no tarball, nothing unpacked");

  // The registry's failure is a refusal too, and a platform with no pin is refused before any request.
  const missing = { ...pinEnv, npm_config_registry: `${url}missing/` };
  await assert.rejects(pinnedCodex({ env: missing, io: quiet, platform: "linux-x64", integrity: { "linux-x64": made.integrity } }), /HTTP 404/);
  await assert.rejects(pinnedCodex({ env: pinEnv, io: quiet, platform: "sunos-sparc" }), /no pinned Codex .* \(sunos-sparc\)/);
  assert.equal(asked.length, 2, "nothing asked for a platform with no pin");
  assert.equal(existsSync(join(dir, ".cache", "agentrun", "codex", CODEX_VERSION)), false);
});

test("the CLI's pinned Codex is the server's: the session's version and each platform package's integrity", async () => {
  const { ATTACH_CODEX_VERSION, ATTACH_CODEX_INTEGRITY } = await import("../../serve/dist/runner/codex-attach.js");
  assert.equal(CODEX_VERSION, ATTACH_CODEX_VERSION);
  assert.deepEqual(Object.fromEntries(Object.entries(CODEX_INTEGRITY).map(([platform, pin]) => [`@openai/codex-${platform}`, pin])), { ...ATTACH_CODEX_INTEGRITY });
  assert.deepEqual(Object.keys(CODEX_TRIPLES).sort(), Object.keys(CODEX_INTEGRITY).sort());
});
