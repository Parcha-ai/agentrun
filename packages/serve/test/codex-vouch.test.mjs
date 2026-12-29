// Codex's binary is checked once by the runner (codexVouch: its sha256 and its code-mode hosts' against the pins, then
// `codex --version`) and the pass handed to a claim's own process with the runner's look at the image's install
// (harness-look.ts, cli-run-spec.ts AdapterNeeds.cliVouch), as claude-agent's CLI is. codexOf keeps that pass before its
// own check, and only one handed with the folder the claim's look found: a run of the data's own install (no look), or a
// pass anywhere but the claim's needs (the environment, say), keeps nothing, and the check runs as it always has. The
// pass's own rules (which pins can vouch, which changes undo it) are the Codex package's (its binary-vouch test).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { codexOf, codexPins, codexVouch } from "../dist/adapters.js";
import { harnessOf } from "../dist/harness-table.js";
import { bakedDirOf, HARNESS_INSTALLS, installDirOf, sealBake } from "../dist/harness-install.js";
import { linkHarnesses } from "./support.mjs";

const NEEDS = { model: { provider: "openai", modelId: "gpt-6-luna" }, models: { getModel: () => undefined } };
const KEYED = { OPENAI_API_KEY: `not-a-secret-${"k"}` };

/** A data folder with the pinned Codex linked in, and the real path of its install (what a claim's look hands on). */
async function dataWithCodex(t) {
  const data = mkdtempSync(join(tmpdir(), "agentrun-codex-vouch-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await linkHarnesses(data);
  return { data, root: realpathSync(installDirOf(data, "codex")) };
}

/** The Codex package as codexOf loads it, recording each keep of a pass and each check, its adapter a stand-in. */
async function recording() {
  const real = await import("@parcha/agentrun-harness-codex");
  const calls = [];
  const load = async () => ({
    ...real,
    keepCodexBinaryVouch: (binary, vouch) => (calls.push(["keep", binary.path, vouch]), true),
    verifyCodexAsync: async (binary) => (calls.push(["verify", binary.path]), { path: binary.path }),
    codexAdapter: () => ({ id: "codex" }),
  });
  return { calls, load };
}

test("codexOf keeps the claim's pass of Codex before its own check of it, and keeps none it was not handed with the look's folder", async (t) => {
  const { data, root } = await dataWithCodex(t);
  const { calls, load } = await recording();
  const env = { AGENTRUN_SERVE_DATA: data, ...KEYED };
  await codexOf(env, { ...NEEDS, installRoot: root, cliVouch: "pass-of-the-runner" }, load);
  assert.equal(calls.length, 2, JSON.stringify(calls));
  assert.deepEqual(calls[0].slice(0, 1).concat(calls[0].slice(2)), ["keep", "pass-of-the-runner"]);
  assert.ok(calls[0][1].startsWith(root), `the binary of the folder the look found: ${calls[0][1]}`);
  assert.deepEqual(calls[1], ["verify", calls[0][1]], "then its own check, which answers from the pass when it was kept");

  // The data's own install (a claim with no look: no installRoot), even with a pass in its needs: nothing kept.
  calls.length = 0;
  await codexOf(env, { ...NEEDS, cliVouch: "pass-of-the-runner" }, load);
  assert.deepEqual(calls.map(([what]) => what), ["verify"]);

  // No pass handed: nothing kept.
  calls.length = 0;
  await codexOf(env, { ...NEEDS, installRoot: root }, load);
  assert.deepEqual(calls.map(([what]) => what), ["verify"]);
});

test("a pass is never taken from the environment: only the claim's needs, as its runner's look hands it, carry one", async (t) => {
  const { data, root } = await dataWithCodex(t);
  const { calls, load } = await recording();
  const vouch = await codexVouch(root);
  assert.equal(typeof vouch, "string", "the runner vouches for the pinned Codex");
  const planted = { AGENTRUN_SERVE_DATA: data, ...KEYED, AGENTRUN_CLI_VOUCH: vouch, AGENTRUN_CODEX_VOUCH: vouch, CODEX_VOUCH: vouch, CLI_VOUCH: vouch };
  await codexOf(planted, { ...NEEDS, installRoot: root }, load);
  assert.deepEqual(calls.map(([what]) => what), ["verify"], "no keep of a pass the environment holds");
});

test("the runner's pass of the pinned Codex in an install, and the harness table's Codex entry asks for it", async (t) => {
  const { root } = await dataWithCodex(t);
  const vouch = await codexVouch(root);
  assert.equal(typeof vouch, "string");
  assert.ok(vouch.startsWith(root), "it names the binary of that install");
  assert.equal(await codexVouch(root), vouch, "the same pass while the files are the same");
  assert.equal(await codexVouch(mkdtempSync(join(tmpdir(), "agentrun-codex-none-"))), undefined, "no Codex there, no pass");
  const entry = harnessOf({}, "codex");
  assert.equal(typeof entry?.vouch, "function", "the Codex entry vouches (runner/harness-look.ts asks it of the image's install alone)");
  assert.equal(await entry.vouch(root), vouch);
});

/** Codex in an image's install as its build lays and seals it (sealBake), under `<top>/image`. */
async function bakedCodex(t) {
  const top = mkdtempSync(join(tmpdir(), "agentrun-codex-baked-"));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const root = join(top, "image");
  const pins = await codexPins();
  const entry = HARNESS_INSTALLS.codex;
  const at = bakedDirOf(root, entry.id, pins);
  const from = realpathSync(findCodex().path);
  const bin = join(at, "node_modules", "@openai", `codex-${pins.platform}`, "vendor", pins.target, "bin");
  mkdirSync(bin, { recursive: true, mode: 0o755 });
  mkdirSync(join(at, "node_modules", "@openai", "codex"), { mode: 0o755 });
  for (const [name, version] of [["codex", pins.version], [`codex-${pins.platform}`, `${pins.version}-${pins.platform}`]]) writeFileSync(join(at, "node_modules", "@openai", name, "package.json"), JSON.stringify({ version }), { mode: 0o644 });
  for (const name of ["codex", "codex-code-mode-host"]) copyFileSync(join(dirname(from), name), join(bin, name));
  copyFileSync(entry.lock, join(at, "package-lock.json"));
  chmodSync(join(at, "package-lock.json"), 0o644);
  await sealBake(entry, at, pins);
  return { root, at };
}

/** A claim's look at Codex's baked install, taken by a runner that has not checked it (a new process, so no pass is kept),
 *  and every program that runner started for it, by name: the functions are replaced before any module binds them. */
function claimLook(root, modelAccess, setting) {
  const at = (path) => JSON.stringify(new URL(`../dist/${path}`, import.meta.url).href);
  const script = `
    import { createRequire, syncBuiltinESMExports } from "node:module";
    const cp = createRequire(import.meta.url)("node:child_process");
    const started = [];
    for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) { const was = cp[name]; cp[name] = (...args) => (started.push(args[0]), was(...args)); }
    syncBuiltinESMExports();
    const { heldFor } = await import(${at("runner/run-child-host.js")});
    const { heldRedactor } = await import(${at("runner/redact.js")});
    const claim = { runId: "run-1", runner: "runner-a", epoch: 1, until: Date.now() + 600_000, from: "queued", turn: 1, attempt: 1 };
    const side = heldFor({ store: {}, sealKey: Buffer.alloc(32), env: process.env, data: "/nonexistent" }, { claim, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch: { harness: "codex", ...${JSON.stringify(modelAccess ? { modelAccess } : {})} }, revision: { kind: "agentic", body: {} }, claimed: {} }, heldRedactor((text) => text), () => {});
    started.length = 0;
    const look = await side.held.harnessLook();
    console.log(JSON.stringify({ look, started }));
    process.exit(0);`;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, AGENTRUN_BAKED_HARNESSES: root, ...(setting ? { AGENTRUN_LOGIN_EGRESS: setting } : {}) };
  const ran = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 120_000, env });
  assert.equal(ran.status, 0, ran.stderr);
  return JSON.parse(ran.stdout.trim().split("\n").at(-1));
}

const baked = { skip: (existsSync("/etc/agentrun/baked-harnesses") && "this machine's /etc/agentrun/baked-harnesses names the image's root") || (!findCodex() && "no pinned Codex here"), timeout: 120_000 };
test("a claim on a ChatGPT login whose network is held: a runner that has not checked Codex vouches for it and starts none", baked, async (t) => {
  const { root, at } = await bakedCodex(t);
  const chatgpt = { kind: "host_login", provider: "chatgpt", connectionId: "c", generation: 1 };
  for (const [why, access, setting] of [["the runner's setting", chatgpt, "required"], ["the run's own", { ...chatgpt, egress: "required" }, undefined]]) {
    const held = claimLook(root, access, setting);
    assert.ok(held.look.vouch?.startsWith(at), `${why}: ${JSON.stringify(held.look)}`);
    assert.deepEqual(held.started, [], why);
  }
  for (const [why, access, setting] of [["not held", chatgpt, undefined], ["a model key", undefined, "required"]]) {
    const free = claimLook(root, access, setting);
    assert.ok(free.look.vouch?.startsWith(at), `${why}: ${JSON.stringify(free.look)}`);
    assert.deepEqual(free.started.length, 1, `${why}: its check asks its version, as before`);
  }
});
