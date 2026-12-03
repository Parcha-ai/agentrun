// A runner makes the seed of Codex's state databases once, at its start, for the binary its runs load, and each Codex run
// is given it (the adapter's state-seed.ts says what a seed may hold and when a run reads one).
import assert from "node:assert/strict";
import { chmodSync, chownSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexOf, codexStateSeedRoot, makeCodexStateSeed, startCodexStateSeed } from "../dist/adapters.js";
import { harnessesOf } from "../dist/harness-install.js";
import { linkHarnesses } from "./support.mjs";

const needs = { model: { provider: "openai", modelId: "gpt-6-luna" }, models: { getModel: () => undefined } };

test("a runner's start makes the seed once for the installed Codex; a run of the data owner's own uid is given none", async (t) => {
  const codex = await import("@parcha/agentrun-harness-codex");
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-seed-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await linkHarnesses(data);
  // The harnesses' folder as a check's note leaves it (writeChecked): its owner's alone.
  chmodSync(harnessesOf(data), 0o700);
  const env = { OPENAI_API_KEY: `not-a-secret-${"k"}` };
  const lines = [];
  await makeCodexStateSeed(data, env, (line) => lines.push(line), { runsAs: "uid" });
  assert.equal(lines.length, 1);
  // A run's process, a slot's user, crosses it to the seed: traverse for every user, and nothing more.
  assert.equal(statSync(harnessesOf(data)).mode & 0o777, 0o711);
  assert.equal(statSync(codexStateSeedRoot(data)).mode & 0o777, 0o755);
  assert.match(lines[0], new RegExp(`^Codex ${codex.CODEX_VERSION.replace(/\./g, "\\.")}'s state seed made in \\d+ ms: each Codex run starts on a copy of it$`));
  const root = codexStateSeedRoot(data);
  assert.deepEqual(readdirSync(root), [codex.CODEX_VERSION]);
  const read = codex.readStateSeed(root, { version: codex.CODEX_VERSION, sha256: codex.CODEX_BINARY_SHA256[codex.codexTarget().target], owner: process.getuid() });
  assert.ok("files" in read, read.why);

  // Made once: the next start finds it.
  await makeCodexStateSeed(data, env, (line) => lines.push(line), { runsAs: "uid" });
  assert.match(lines[1], /state seed is in place/);

  // A run of the data owner's own uid (this test's) is given no seed: it could rewrite it for the runs after it.
  let given;
  await codexOf({ AGENTRUN_SERVE_DATA: data, ...env }, needs, async () => ({ ...codex, codexAdapter: (options) => ((given = options), codex.codexAdapter(options)) }));
  assert.ok(given, "the run's adapter was made");
  assert.equal(given.stateSeed, undefined);

  // The data folder still goes with a plain rm -rf by its owner, the seed in it included.
  rmSync(data, { recursive: true });
  assert.throws(() => statSync(data), { code: "ENOENT" });
});

test("a run whose data folder isn't made yet (a stand-in Codex, no install) is given no seed, and its adapter is made", async (t) => {
  const codex = await import("@parcha/agentrun-harness-codex");
  const home = mkdtempSync(join(tmpdir(), "agentrun-codex-seed-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const data = join(home, "not-made");
  const standIn = JSON.stringify({ command: process.execPath, args: ["-e", ""] });
  let given;
  await codexOf({ AGENTRUN_SERVE_DATA: data, AGENTRUN_SERVE_CODEX_STANDIN: standIn, OPENAI_API_KEY: `not-a-secret-${"k"}` }, needs, async () => ({ ...codex, codexAdapter: (options) => ((given = options), codex.codexAdapter(options)) }));
  assert.ok(given, "the run's adapter was made");
  assert.equal(given.stateSeed, undefined);
});

test("no Codex installed in the data: a runner's start makes no seed and says nothing, and its runs are given none", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-seed-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const lines = [];
  await makeCodexStateSeed(data, {}, (line) => lines.push(line), { runsAs: "uid" });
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
  const seeding = startCodexStateSeed(data, {}, (line) => lines.push(line), { runsAs: "uid", load });
  let ended = false;
  void seeding.done.then(() => (ended = true));
  // Back at once, with the make under way and not done: the runner goes on to its claims.
  assert.equal(ended, false);
  await asked;
  assert.equal(ended, false);
  // A Codex run claimed now finds no seed there, and starts as without one.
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
  const seeding = startCodexStateSeed(data, {}, (line) => lines.push(line), { runsAs: "uid", load });
  await asked;
  assert.ok(seen, "the make was handed a stop");
  await seeding.stop();
  assert.equal(seen.aborted, true);
  assert.deepEqual(lines, []);
});

// Only root runs a process as another user: this reads the seed as a run's process would, a user that is not the data's.
test("a run's process, another user than the data's, reads the seed: the harnesses' folder is crossed, never listed", { skip: process.getuid?.() !== 0 && "reads as another user only as root" }, async (t) => {
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-seed-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  // The data folder as a runner lays it for its slots (layRunFolders): traverse-only.
  chmodSync(data, 0o711);
  await linkHarnesses(data);
  // The harnesses' folder as a check's note leaves it (writeChecked): its owner's alone.
  chmodSync(harnessesOf(data), 0o700);
  const lines = [];
  await makeCodexStateSeed(data, {}, (line) => lines.push(line), { runsAs: "uid" });
  assert.match(lines[0], /state seed made in/);
  const dir = join(codexStateSeedRoot(data), (await import("@parcha/agentrun-harness-codex")).CODEX_VERSION);
  // What a session's copy does, as uid 65534: open each file of the seed by its path, and list the harnesses' folder.
  const asNobody = () =>
    spawnSync(process.execPath, ["-e", `const fs = require("node:fs"), p = require("node:path"), d = ${JSON.stringify(dir)};
      let n = 0; for (const f of fs.readdirSync(d)) n += fs.readFileSync(p.join(d, f)).length;
      let listed = "no"; try { fs.readdirSync(p.dirname(p.dirname(d))); listed = "yes"; } catch {}
      console.log(JSON.stringify({ n, listed }));`], { uid: 65534, gid: 65534, encoding: "utf8" });
  const read = asNobody();
  assert.equal(read.status, 0, read.stderr);
  const said = JSON.parse(read.stdout);
  assert.ok(said.n > 0);
  assert.equal(said.listed, "no", "another user crosses the harnesses' folder and never lists it");
  // Made 0700 again, the seed is out of the other user's reach (what the start's chmod prevents); the next start gives it back.
  chmodSync(harnessesOf(data), 0o700);
  assert.match(asNobody().stderr, /EACCES/);
  await makeCodexStateSeed(data, {}, (line) => lines.push(line), { runsAs: "uid" });
  assert.match(lines[1], /is in place/);
  assert.equal(asNobody().status, 0);
  // A run of another uid than the data owner's is given the seed's folder and that owner as its only writer.
  const codex = await import("@parcha/agentrun-harness-codex");
  chownSync(data, 65534, 65534);
  let given;
  await codexOf({ AGENTRUN_SERVE_DATA: data, OPENAI_API_KEY: `not-a-secret-${"k"}` }, needs, async () => ({ ...codex, codexAdapter: (options) => ((given = options), codex.codexAdapter(options)) }));
  assert.deepEqual(given.stateSeed, { root: codexStateSeedRoot(data), owner: 65534 });
});

test("a runner whose runs run as its own user, the data's owner, makes no seed and says why once: a run could rewrite it for the runs after it", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-seed-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await linkHarnesses(data);
  for (const runsAs of ["process", undefined]) {
    const lines = [];
    await startCodexStateSeed(data, {}, (line) => lines.push(line), runsAs ? { runsAs } : undefined).done;
    assert.equal(lines.length, 1, String(runsAs));
    assert.match(lines[0], /^no state seed for Codex [\d.]+: this runner's runs run as its own user, the data's owner, so a run could rewrite it for the runs after it; each Codex run makes its own databases$/);
    assert.throws(() => statSync(codexStateSeedRoot(data)), { code: "ENOENT" }, "nothing made");
  }
});
