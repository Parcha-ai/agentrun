// A runner makes the seed of Codex's state databases once, at its start, for the binary its runs load, and each Codex run
// is given it (the adapter's state-seed.ts says what a seed may hold and when a run reads one).
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexOf, codexStateSeedRoot, makeCodexStateSeed } from "../dist/adapters.js";
import { linkHarnesses } from "./support.mjs";

const needs = { model: { provider: "openai", modelId: "gpt-6-luna" }, models: { getModel: () => undefined } };

test("a runner's start makes the seed once for the installed Codex, and each Codex run is given it, the data's owner's", async (t) => {
  const codex = await import("@parcha/agentrun-harness-codex");
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-seed-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await linkHarnesses(data);
  const env = { OPENAI_API_KEY: `not-a-secret-${"k"}` };
  const lines = [];
  await makeCodexStateSeed(data, env, (line) => lines.push(line));
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(`^Codex ${codex.CODEX_VERSION.replace(/\./g, "\\.")}'s state seed made in \\d+ ms: each Codex run starts on a copy of it$`));
  const root = codexStateSeedRoot(data);
  assert.deepEqual(readdirSync(root), [codex.CODEX_VERSION]);
  const read = codex.readStateSeed(root, { version: codex.CODEX_VERSION, sha256: codex.CODEX_BINARY_SHA256[codex.codexTarget().target], owner: process.getuid() });
  assert.ok("files" in read, read.why);

  // Made once: the next start finds it.
  await makeCodexStateSeed(data, env, (line) => lines.push(line));
  assert.match(lines[1], /state seed is in place/);

  // A run's adapter is given the seed's folder and the data's owner as the only one it may be written by.
  let given;
  await codexOf({ AGENTRUN_SERVE_DATA: data, ...env }, needs, async () => ({ ...codex, codexAdapter: (options) => ((given = options), codex.codexAdapter(options)) }));
  assert.deepEqual(given.stateSeed, { root, owner: statSync(data).uid });

  // The data folder still goes with a plain rm -rf by its owner, the seed in it included.
  rmSync(data, { recursive: true });
  assert.throws(() => statSync(data), { code: "ENOENT" });
});

test("no Codex installed in the data: a runner's start makes no seed and says nothing, and its runs are given none", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-seed-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const lines = [];
  await makeCodexStateSeed(data, {}, (line) => lines.push(line));
  assert.deepEqual(lines, []);
  assert.throws(() => statSync(codexStateSeedRoot(data)), { code: "ENOENT" });
});
