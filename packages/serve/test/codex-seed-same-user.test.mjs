// A runner whose runs are processes of its own user (AGENTRUN_RUN_USER=same) holds the seed of Codex's state databases in
// memory: made before its first claim, never left on disk, and handed to a Codex run's process as a copy over its
// channel. A run of that user can write any file the runner's user can, so a seed on disk would be every later run's to
// rewrite; these tests hold that nothing a run writes reaches the next run's copy.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CODEX_VERSION, walkBeyondOthers } from "@parcha/agentrun-harness-codex";
import { fileURLToPath } from "node:url";
import { CODEX_SEED_WAIT_MS, codexOf, codexStateSeedRoot, startCodexStateSeed } from "../dist/adapters.js";
import { heldCodexStateSeed } from "../dist/codex-seed-held.js";
import { harnessesOf } from "../dist/harness-install.js";
import { startRunnerProcess } from "../dist/runner/main.js";
import { Channel } from "../dist/runner/run-channel.js";
import { heldFor } from "../dist/runner/run-child-host.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { openSqliteStore } from "../dist/store/index.js";
import { fauxLoops, until } from "./runner-support.mjs";
import { linkHarnesses } from "./support.mjs";

// The seed is made only from a Codex no other user could change: every folder on the way to it root's or this user's,
// none writable by its group or others (walkBeyondOthers). These rows link the harness into this checkout's own
// node_modules (support.mjs linkHarnesses), so a checkout made under a umask that leaves group write on (0o002, a regular
// Ubuntu user's) can hold no Codex here: said, and skipped, except where a missing one must fail (CI's
// AGENTRUN_CODEX_REQUIRE_BINARY).
const checkout = walkBeyondOthers(fileURLToPath(new URL("../../../node_modules/@openai/codex", import.meta.url)));
const seeded = "why" in checkout && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" ? `this checkout can hold no Codex for a seed: ${checkout.why}` : false;

const needs = { model: { provider: "openai", modelId: "gpt-6-luna" }, models: { getModel: () => undefined } };
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const shasOf = (seed) => Object.fromEntries(seed.files.map((f) => [f.path, sha(f.bytes)]));

/** A runner's seed for a data folder of its own, as a runner of its own user's runs makes it before its first claim. */
async function runnerHolding(t) {
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-same-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await linkHarnesses(data);
  const lines = [];
  const seeding = startCodexStateSeed(data, {}, (line) => lines.push(line), { runsAs: "process" });
  t.after(() => seeding.stop());
  // The cases below that call ready() cover the startup deadline. These need the finished seed.
  await seeding.done;
  const seed = heldCodexStateSeed(data, "codex");
  assert.ok(seed, `the runner holds a seed: ${lines.join("; ")}`);
  return { data, seed, lines };
}

/** The runner's side and a run's process's side of one channel (run-channel.ts), over a Unix socket. */
async function channelPair(t) {
  const dir = mkdtempSync(join(tmpdir(), "agentrun-codex-same-ch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "s");
  const accepted = new Promise((resolve) => {
    const server = createServer((socket) => (server.close(), resolve(socket)));
    server.listen(path);
  });
  const child = connect(path);
  const runnerSide = new Channel(await accepted, { onClose: () => {} });
  const childSide = new Channel(child, { onClose: () => {} });
  t.after(() => (runnerSide.close(), childSide.close()));
  return { runnerSide, childSide };
}

/** The runner's Held for a claim of `harness` (run-child-host.ts heldFor), as a run's process reaches it. */
const heldOf = (data, harness) => heldFor({ store: {}, sealKey: Buffer.alloc(32), env: {}, data }, { claim: { runId: "run-1", epoch: 1 }, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch: { harness }, revision: { kind: "agentic", body: {} }, claimed: {} }, heldRedactor((text) => text), () => {}).held;

test("a Codex run of the runner's own user starts on the seed its runner holds: handed the five databases' bytes for the checked binary, with nothing of the seed on disk", { skip: seeded }, async (t) => {
  const codex = await import("@parcha/agentrun-harness-codex");
  const { data, seed, lines } = await runnerHolding(t);
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(`^Codex ${CODEX_VERSION.replace(/\./g, "\\.")}'s state seed made in \\d+ ms, held by this runner: each Codex run starts on a copy of it$`));
  assert.equal(seed.codex, CODEX_VERSION);
  assert.equal(seed.sha256, codex.CODEX_BINARY_SHA256[codex.codexTarget().target]);
  assert.deepEqual(seed.files.map((f) => f.path).sort(), [...codex.STATE_SEED_FILES].sort());
  assert.equal(codex.seedBytesWhy(seed.files), undefined, "schema only, as the binary makes it");
  // None on disk where a slot-mode runner keeps its seed.
  assert.throws(() => statSync(join(codexStateSeedRoot(data), CODEX_VERSION)), { code: "ENOENT" });

  // The run's adapter, in a process of the data owner's own uid (this test's), asks for it and is handed it.
  const ask = async () => heldCodexStateSeed(data, "codex");
  let given;
  await codexOf({ AGENTRUN_SERVE_DATA: data, OPENAI_API_KEY: `not-a-secret-${"k"}` }, { ...needs, codexStateSeed: ask }, async () => ({ ...codex, codexAdapter: (options) => ((given = options), codex.codexAdapter(options)) }));
  assert.ok(given, "the run's adapter was made");
  assert.equal(given.stateSeed?.codex, CODEX_VERSION);
  assert.equal(given.stateSeed?.sha256, seed.sha256);
  assert.deepEqual(shasOf(given.stateSeed), shasOf(seed));
});

test("a same-user run's writes never reach the next run's copy: each is handed a copy over its channel, and whatever a run writes, in its copy or under the data's harnesses, the next gets the bytes the runner made", { skip: seeded }, async (t) => {
  const { data, seed } = await runnerHolding(t);
  const made = shasOf(seed);
  const { runnerSide, childSide } = await channelPair(t);
  const held = heldOf(data, "codex");
  // As run-child-host.ts exposes a claim's Held to its run's process.
  runnerSide.expose("held", (method, args) => held[method](...args));

  const first = await childSide.call("held", "codexStateSeed", []);
  assert.deepEqual(shasOf(first), made, "the first run's copy is the runner's bytes");
  // The run writes over its copy, as its Codex writes its databases.
  for (const file of first.files) file.bytes.fill(0x41);
  // And over anything of a seed it can reach as the runner's user: the slot-mode seed's folder under the data, with a
  // planted stamp, and a make's work folder beside it.
  const dir = join(codexStateSeedRoot(data), CODEX_VERSION);
  mkdirSync(dir, { recursive: true });
  for (const file of seed.files) writeFileSync(join(dir, file.path), "planted by a run");
  writeFileSync(join(dir, "seed.json"), JSON.stringify({ codex: CODEX_VERSION, sha256: seed.sha256, files: {} }));
  mkdirSync(join(codexStateSeedRoot(data), ".make-planted"), { recursive: true });
  writeFileSync(join(harnessesOf(data), "planted"), "planted by a run");

  const next = await childSide.call("held", "codexStateSeed", []);
  assert.deepEqual(shasOf(next), made, "the next run's copy is still the runner's bytes");
  assert.deepEqual(shasOf(heldCodexStateSeed(data, "codex")), made, "the runner's own bytes unchanged");
});

test("only a Codex claim's run is handed the seed: a run of another harness asks and gets nothing", { skip: seeded }, async (t) => {
  const { data } = await runnerHolding(t);
  const { runnerSide, childSide } = await channelPair(t);
  const held = heldOf(data, "claude-agent");
  runnerSide.expose("held", (method, args) => held[method](...args));
  assert.ok(await childSide.call("held", "codexStateSeed", []) === undefined, "a run of another harness gets none");
  // A revision that names its harness in its body, as one with no launch harness does.
  const fromBody = heldFor({ store: {}, sealKey: Buffer.alloc(32), env: {}, data }, { claim: { runId: "run-2", epoch: 1 }, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch: {}, revision: { kind: "agentic", body: { harness: "codex" } }, claimed: {} }, heldRedactor((text) => text), () => {}).held;
  assert.ok(await fromBody.codexStateSeed(), "a Codex revision's run is handed it");
  assert.ok(heldCodexStateSeed(data, undefined) === undefined, "a claim that names no harness gets none");
});

test("a runner of its own user's runs settles its seed before its first claim: its start returns with the seed held (or, past the wait, said to be none), and a run queued before it is claimed after", { skip: seeded }, async (t) => {
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-same-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await linkHarnesses(data);
  const server = await openSqliteStore({ dataDir: data, role: "server" });
  t.after(() => server.close());
  await server.agents.create({ id: "agent-1", name: "Agent one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const faux = fauxLoops({ turns: 1, turnMs: 10 });
  const lines = [];
  const seedLines = () => lines.filter((line) => /state seed/.test(line));
  const atClaim = [];
  const createLoop = (deps) => (atClaim.push({ said: seedLines().length, held: heldCodexStateSeed(data, "codex") !== undefined }), faux.createLoop(deps));
  const runner = await startRunnerProcess({ dataDir: data, name: "runner-same", runsAs: "process", createLoop, warn: (line) => lines.push(line), env: { ...process.env, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") } });
  t.after(() => runner.close());
  // Nothing awaited since its start returned: the seed is settled, held or said to be none (a host slower than the
  // wait), in one line.
  const said = seedLines();
  assert.equal(said.length, 1, `one seed line when the start returns: ${lines.join("; ")}`);
  const held = /held by this runner/.test(said[0]);
  assert.ok(held || /not made in 5 s/.test(said[0]), said[0]);
  assert.equal(heldCodexStateSeed(data, "codex") !== undefined, held, "held exactly when it says so");
  await until(async () => (await server.runs.get("run-1")).state === "ended", "the queued run ends");
  assert.ok(atClaim.length >= 1, "the queued run was claimed");
  assert.deepEqual(atClaim.map((at) => at.said), atClaim.map(() => 1), "every claim came after the seed was settled");
  assert.ok(atClaim.every((at) => at.held === held));
});

test("a runner of its own user's runs waits for its seed at most CODEX_SEED_WAIT_MS: a make not done by then is stopped, said once, and its runs start without one", { skip: seeded }, async (t) => {
  const codex = await import("@parcha/agentrun-harness-codex");
  assert.equal(CODEX_SEED_WAIT_MS, 5_000);
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-same-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await linkHarnesses(data);
  let seen;
  // A make that only ends when it is stopped, as one whose Codex never answers; its binary's check is instant, so the
  // cap is spent in the make.
  const stopped = (signal) => new Promise((resolve) => (signal.aborted ? resolve({ why: "stopped" }) : signal.addEventListener("abort", () => resolve({ why: "stopped" }))));
  const load = async () => ({ ...codex, verifyCodexAsync: async () => {}, holdStateSeed: (options) => ((seen = options.signal), stopped(options.signal)) });
  const lines = [];
  const seeding = startCodexStateSeed(data, {}, (line) => lines.push(line), { runsAs: "process", load, waitMs: 200 });
  t.after(() => seeding.stop());
  const at = performance.now();
  await seeding.ready();
  const waited = performance.now() - at;
  assert.ok(waited >= 150 && waited < 5_000, `waited ${Math.round(waited)} ms`);
  assert.equal(seen?.aborted, true, "the make was stopped");
  let settled = false;
  await Promise.race([seeding.done.then(() => (settled = true)), new Promise((resolve) => setTimeout(resolve, 1_000))]);
  assert.ok(settled, "the make ended");
  assert.deepEqual(lines, [`no state seed for Codex ${CODEX_VERSION}: not made in 0.2 s, and a make beside this runner's claims could be written by a run of its own user before it is read; each Codex run makes its own databases`]);
  assert.ok(heldCodexStateSeed(data, "codex") === undefined);
  // Asked again (a second start of the same runner's claims), it says nothing more.
  await seeding.ready();
  assert.equal(lines.length, 1);
});

test("a binary check slower than CODEX_SEED_WAIT_MS holds a runner's claims no longer than the wait, and when it ends no make starts and no seed is held", { skip: seeded }, async (t) => {
  const codex = await import("@parcha/agentrun-harness-codex");
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-same-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await linkHarnesses(data);
  // The binary's check (its hash and its --version) still going at the wait's end, on a slow disk or a busy host.
  let checked;
  const checking = new Promise((resolve) => (checked = resolve));
  let makes = 0;
  const load = async () => ({ ...codex, verifyCodexAsync: () => checking, holdStateSeed: async () => (makes++, { why: "made" }) });
  const lines = [];
  const seeding = startCodexStateSeed(data, {}, (line) => lines.push(line), { runsAs: "process", load, waitMs: 200 });
  t.after(() => (checked(), seeding.stop()));
  const at = performance.now();
  await seeding.ready();
  const waited = performance.now() - at;
  assert.ok(waited >= 150 && waited < 2_000, `the claims waited ${Math.round(waited)} ms, not for the check`);
  assert.equal(lines.length, 1, lines.join("; "));
  // The check ends after the wait: nothing is made, nothing held, nothing more said.
  checked();
  await seeding.done;
  assert.equal(makes, 0, "no make started after the wait");
  assert.ok(heldCodexStateSeed(data, "codex") === undefined);
  assert.equal(lines.length, 1);
});

test("a runner of its own user's runs with no Codex installed makes no seed and does not wait: ready at once, nothing said", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-same-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const lines = [];
  const seeding = startCodexStateSeed(data, {}, (line) => lines.push(line), { runsAs: "process" });
  const at = performance.now();
  await seeding.ready();
  assert.ok(performance.now() - at < 1_000);
  assert.deepEqual(lines, []);
  assert.ok(heldCodexStateSeed(data, "codex") === undefined);
  assert.deepEqual(readdirSync(data), []);
});
