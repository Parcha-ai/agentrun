// A runner makes the seed of Codex's state databases once, at its start, for the binary its runs load, and each Codex run
// is given it (the adapter's state-seed.ts says what a seed may hold and when a run reads one).
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexOf, codexStateSeedRoot, makeCodexStateSeed, startCodexStateSeed } from "../dist/adapters.js";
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

test("a runner's claims never wait on the seed: a run while its make is held starts without one, and the runs after it start on copies", async (t) => {
  const codex = await import("@parcha/agentrun-harness-codex");
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-seed-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await linkHarnesses(data);
  const root = codexStateSeedRoot(data);
  const seedOf = { version: codex.CODEX_VERSION, sha256: codex.CODEX_BINARY_SHA256[codex.codexTarget().target], owner: statSync(data).uid };
  // The make, held until the test lets it go.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let reached;
  const asked = new Promise((resolve) => (reached = resolve));
  const load = async () => ({ ...codex, makeStateSeed: async (options) => (reached(), await held, codex.makeStateSeed(options)) });
  const lines = [];
  const seeding = startCodexStateSeed(data, {}, (line) => lines.push(line), { load });
  let ended = false;
  void seeding.done.then(() => (ended = true));
  // Back at once, with the make under way and not done: the runner goes on to its claims.
  assert.equal(ended, false);
  await asked;
  assert.equal(ended, false);
  // A Codex run claimed now is given the seed's folder, finds none there, and starts as without one.
  let given;
  await codexOf({ AGENTRUN_SERVE_DATA: data, OPENAI_API_KEY: `not-a-secret-${"k"}` }, needs, async () => ({ ...codex, codexAdapter: (options) => ((given = options), codex.codexAdapter(options)) }));
  assert.equal(given.stateSeed.root, root);
  assert.match(codex.readStateSeed(root, seedOf).why, /no seed/);
  // Once the make ends, the next run's read finds it whole.
  release();
  await seeding.done;
  assert.match(lines.join("\n"), /state seed made in \d+ ms/);
  const read = codex.readStateSeed(root, seedOf);
  assert.ok("files" in read, read.why);
});

test("a runner's close stops a make under way: its Codex is killed, the close waits for it, and it says nothing", async (t) => {
  const codex = await import("@parcha/agentrun-harness-codex");
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-seed-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await linkHarnesses(data);
  let seen, reached;
  const asked = new Promise((resolve) => (reached = resolve));
  const load = async () => ({
    ...codex,
    // A make that only ends when it is stopped, as one whose Codex never answers.
    makeStateSeed: (options) => new Promise((resolve) => ((seen = options.signal), reached(), options.signal.addEventListener("abort", () => resolve({ why: "stopped" })))),
  });
  const lines = [];
  const seeding = startCodexStateSeed(data, {}, (line) => lines.push(line), { load });
  await asked;
  assert.ok(seen, "the make was handed a stop");
  await seeding.stop();
  assert.equal(seen.aborted, true);
  assert.deepEqual(lines, []);
});
