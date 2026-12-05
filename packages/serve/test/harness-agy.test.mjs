// agy (Antigravity's CLI) in serve's harness table (harness-table.ts, harness-agy.ts): one built-in entry on the ACP
// adapter (agyAdapter), its binary the one `agentrun harness install agy` puts in `<data>/harnesses/agy/antigravity`,
// its model a Gemini model of serve's model gateway (AGENT_MODEL_BASE_URL), on Gemini's API (wire gemini-generate), one of
// those its package lists, Gemini 4 Neon by default. (With no gateway, the same models through OpenRouter: the route's
// own test, gemini-openrouter-route.test.mjs.)
//   - Listed only while its pinned binary is installed and verified; off on a server that serves others (harness-allow).
//   - Not installed, its run is refused naming the code and the install command; nothing on a run's path downloads.
// The test that lists an installed agy reads the real 1.5.14 binary from AGENTRUN_TEST_AGY and skips without it. No
// binary is run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scratch } from "./support.mjs";

const [{ harnessIds, harnessOf }, { DATA_ENV }, { HarnessUnavailable, modelOn, providerFor }, { agyModel, agyModels }, { MODEL_PROVIDER }] = await Promise.all([
  import("../dist/harness-table.js"), import("../dist/files.js"), import("../dist/provider.js"), import("../dist/harness-agy.js"), import("../dist/model.js"),
]);

const AGY = process.env.AGENTRUN_TEST_AGY;
const needsAgy = AGY ? false : "AGENTRUN_TEST_AGY is not set: it names the agy 1.5.14 binary this test lists";
const GATEWAY = "https://gateway.invalid";
const MODELS = ["gemini-4-neon", "gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"];
const namesInstall = (data) => (text) => /HARNESS_NOT_INSTALLED/.test(text) && text.includes(`agentrun harness install agy --data ${data}`);

async function dataWith(t, binary) {
  const data = join(await scratch(t), "agents");
  if (binary) {
    mkdirSync(join(data, "harnesses", "agy"), { recursive: true });
    symlinkSync(binary, join(data, "harnesses", "agy", "antigravity"));
  }
  return data;
}

test("agy is one built-in entry: Antigravity, on Gemini's API, ACP's promises; not listed until its pinned binary is installed", async (t) => {
  const data = await dataWith(t);
  const env = { [DATA_ENV]: data, AGENT_MODEL_BASE_URL: GATEWAY };
  const agy = harnessOf(env, "agy");
  assert.deepEqual([agy?.id, agy?.label, agy?.steer, agy?.facts?.wire, agy?.facts?.id], ["agy", "Antigravity", false, "gemini-generate", "agy"]);
  assert.deepEqual(agy.promises, { resume: "load", tool_gate: "permission", billing: "proxy" });
  assert.equal(agy.installs, undefined, "never installed on first use");
  assert.ok(!harnessIds(env).includes("agy"), "not installed: not listed");
  assert.ok(namesInstall(data)(agy.hidden(env)), agy.hidden(env));
  // A file that is not the pinned binary is not installed either: refused by its digest, never run.
  mkdirSync(join(data, "harnesses", "agy"), { recursive: true });
  writeFileSync(join(data, "harnesses", "agy", "antigravity"), "#!/bin/sh\necho not agy\n", { mode: 0o755 });
  assert.ok(!harnessIds(env).includes("agy"));
  assert.match(agy.hidden(env), /ACP_BINARY_MISMATCH/);
});

test("installed (the real pinned binary), agy is listed", { skip: needsAgy }, async (t) => {
  const data = await dataWith(t, AGY);
  const env = { [DATA_ENV]: data, AGENT_MODEL_BASE_URL: GATEWAY };
  assert.equal(harnessOf(env, "agy").hidden(env), undefined);
  assert.ok(harnessIds(env).includes("agy"));
});

test("its models: the gateway's Gemini models its package lists, Neon first; the default is Neon, and nothing else is run", () => {
  assert.deepEqual([...agyModels()], MODELS);
  const env = { AGENT_MODEL_BASE_URL: GATEWAY };
  assert.deepEqual(agyModel(env, undefined), { model: { provider: MODEL_PROVIDER, modelId: "gemini-4-neon" } });
  for (const id of MODELS) {
    assert.deepEqual(agyModel(env, `${MODEL_PROVIDER}/${id}`), { model: { provider: MODEL_PROVIDER, modelId: id } });
    assert.deepEqual(agyModel(env, id), { model: { provider: MODEL_PROVIDER, modelId: id } });
  }
  for (const ref of ["gemini-3.1-pro", "agent-model/gemini-4-neon-high", "anthropic/claude-sonnet-5-5", "agent-model/claude-sonnet-5-5", "google/gemini-4-neon", ""]) {
    const chosen = agyModel(env, ref);
    assert.equal("model" in chosen, false, ref);
    assert.equal(chosen.needs, "model", ref);
    assert.match(chosen.why, /Antigravity runs agent-model\/gemini-4-neon, /, ref);
  }
  const none = agyModel({}, undefined);
  assert.equal(none.host, true);
  assert.match(none.why, /AGENT_MODEL_BASE_URL/);
});

test("its entry runs only its own models and chooses Neon when the agent names none", async (t) => {
  const data = await dataWith(t);
  const env = { [DATA_ENV]: data, AGENT_MODEL_BASE_URL: GATEWAY };
  const agy = harnessOf(env, "agy");
  assert.equal(agy.runs(env, "agent-model/gemini-4-neon"), true);
  assert.equal(agy.runs(env, "agent-model/gemini-3.6-flash"), true);
  assert.equal(agy.runs(env, "agent-model/claude-sonnet-5-5"), false);
  assert.equal(agy.runs({ [DATA_ENV]: data }, "agent-model/gemini-4-neon"), false, "no gateway: none");
  assert.deepEqual(await agy.model(env, undefined, true), { model: { provider: MODEL_PROVIDER, modelId: "gemini-4-neon" } });
  assert.equal(await agy.model(env, undefined, false), undefined);
});

test("Gemini's API goes to serve's gateway alone: its base and key, a bearer; no gateway, or a model not the gateway's, is refused", async () => {
  const env = { AGENT_MODEL_BASE_URL: GATEWAY, AGENT_MODEL_API_KEY: "fake-test-key", GEMINI_API_KEY: "YOUR_GEMINI_KEY", GOOGLE_API_KEY: "YOUR_GOOGLE_KEY" };
  const model = { provider: MODEL_PROVIDER, modelId: "gemini-4-neon" };
  const provider = providerFor("gemini-generate", env, model, "Antigravity");
  assert.equal(provider.origin, GATEWAY);
  assert.equal(provider.auth, "bearer");
  assert.equal(provider.modelId, "gemini-4-neon");
  assert.equal(await provider.credential(), "fake-test-key", "the gateway's key, never a Google key of the host's");
  assert.throws(() => providerFor("gemini-generate", { GEMINI_API_KEY: "YOUR_GEMINI_KEY" }, model, "Antigravity"), (e) => e instanceof HarnessUnavailable && /AGENT_MODEL_BASE_URL/.test(e.message));
  assert.throws(() => providerFor("gemini-generate", env, { provider: "google", modelId: "gemini-4-neon" }, "Antigravity"), (e) => e instanceof HarnessUnavailable && /google\/gemini-4-neon/.test(e.message));
  assert.deepEqual(await modelOn("gemini-generate", env, "agent-model/gemini-4-neon", "Antigravity"), { model });
  assert.equal((await modelOn("gemini-generate", {}, "agent-model/gemini-4-neon", "Antigravity")).host, true);
  assert.equal("model" in (await modelOn("gemini-generate", env, undefined, "Antigravity")), false, "no default of the host's");
  assert.equal("model" in (await modelOn("gemini-generate", env, "google/vertex/gemini", "Antigravity")), false);
});

test("not installed, a run's adapter is refused naming the code and the command, and nothing is downloaded", async (t) => {
  const data = await dataWith(t);
  const env = { [DATA_ENV]: data, AGENT_MODEL_BASE_URL: GATEWAY };
  const agy = harnessOf(env, "agy");
  const needs = { model: { provider: MODEL_PROVIDER, modelId: "gemini-4-neon" }, models: { getModel: () => undefined } };
  const fetched = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => (fetched.push(String(args[0])), realFetch(...args));
  t.after(() => (globalThis.fetch = realFetch));
  await assert.rejects(agy.adapter(env, needs), (error) => error instanceof HarnessUnavailable && error.fix === "install" && namesInstall(data)(error.message));
  const refused = await agy.refusal(env, undefined, { atStart: false });
  assert.ok(namesInstall(data)(refused?.reason ?? ""), refused?.reason);
  assert.deepEqual(fetched, [], "nothing on a run's path downloads");
  assert.equal(existsSync(join(data, "harnesses", "agy")), false, "nor installs");
});

test("a harness module may not name agy: a built-in harness", async (t) => {
  const { HARNESS_MODULES_ENV, harnessTable } = await import("../dist/harness-table.js");
  const path = join(await scratch(t), "agy.mjs");
  writeFileSync(path, "export const entries = () => ({ agy: { runs: () => false } });\n");
  assert.throws(() => harnessTable({ [HARNESS_MODULES_ENV]: JSON.stringify([path]) }), /agy.*built-in/);
});

test("harness-agy loads first in a fresh process: its import of the model module, which reaches the harness table, finds every name it needs", () => {
  // The table builds agy's entry while harness-agy is still loading, when this module is the first one imported (the CLI's
  // installer, a host's own import). Nothing of harness-agy's may be read until the entry is used.
  for (const first of ["../dist/harness-agy.js", "../dist/harness-table.js"]) {
    const out = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(new URL(first, import.meta.url).href)}); const t = await import(${JSON.stringify(new URL("../dist/harness-table.js", import.meta.url).href)}); if (!t.BUILTIN_HARNESS_IDS.includes("agy")) throw new Error("agy not built in");`], { encoding: "utf8", timeout: 60_000 });
    assert.equal(out.status, 0, `${first} first: ${out.stderr.slice(-600)}`);
  }
});
