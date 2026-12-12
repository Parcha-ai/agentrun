// Codex's binary is checked once by the runner (codexVouch: its sha256 and its code-mode hosts' against the pins, then
// `codex --version`) and the pass handed to a claim's own process with the runner's look at the image's install
// (harness-look.ts, cli-run-spec.ts AdapterNeeds.cliVouch), as claude-agent's CLI is. codexOf keeps that pass before its
// own check, and only one handed with the folder the claim's look found: a run of the data's own install (no look), or a
// pass anywhere but the claim's needs (the environment, say), keeps nothing, and the check runs as it always has. The
// pass's own rules (which pins can vouch, which changes undo it) are the Codex package's (its binary-vouch test).
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexOf, codexVouch } from "../dist/adapters.js";
import { harnessOf } from "../dist/harness-table.js";
import { installDirOf } from "../dist/harness-install.js";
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
