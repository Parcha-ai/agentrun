// Muse Code in serve's harness table (harness-table.ts, harness-muse.ts): one built-in entry on the ACP adapter
// (museAdapter), its binary the one `agentrun harness install muse` puts in `<data>/harnesses/muse/muse`, its model a
// Meta model of serve's model gateway (AGENT_MODEL_BASE_URL), on the Responses API, one of those its package lists, Muse
// Spark 1.3 by default.
//   - Listed only while its pinned binary is installed and verified; off on a server that serves others (harness-allow).
//   - Not installed, its run is refused naming the code and the install command; nothing on a run's path downloads.
// The test that lists an installed Muse reads the real 1.5.1 binary from AGENTRUN_TEST_MUSE and skips without it. No
// binary is run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scratch } from "./support.mjs";

const [{ harnessIds, harnessOf }, { DATA_ENV }, { HarnessUnavailable, providerFor }, { MUSE, museModel, museModels }, { MODEL_PROVIDER }] = await Promise.all([
  import("../dist/harness-table.js"), import("../dist/files.js"), import("../dist/provider.js"), import("../dist/harness-muse.js"), import("../dist/model.js"),
]);

const MUSE_BINARY = process.env.AGENTRUN_TEST_MUSE;
const needsMuse = MUSE_BINARY ? false : "AGENTRUN_TEST_MUSE is not set: it names the Muse 1.5.1 binary this test lists";
const GATEWAY = "https://gateway.invalid";
const MODELS = ["muse-spark-1.3", "muse-ember-1.1", "muse-ember-1.0"];
const namesInstall = (data) => (text) => /HARNESS_NOT_INSTALLED/.test(text) && text.includes(`agentrun harness install muse --data ${data}`);

/** A gateway on loopback that lists `ids` at GET /v1/models. */
async function gateway(t, ids) {
  const server = createServer((req, res) => res.end(JSON.stringify(req.url === "/v1/models" ? { data: ids.map((id) => ({ id })) } : {})));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function dataWith(t, binary) {
  const data = join(await scratch(t), "agents");
  if (binary) {
    mkdirSync(join(data, "harnesses", "muse"), { recursive: true });
    symlinkSync(binary, join(data, "harnesses", "muse", "muse"));
  }
  return data;
}

test("Muse is one built-in entry: Muse Code, on the Responses API, ACP's promises; not listed until its pinned binary is installed", async (t) => {
  const data = await dataWith(t);
  const env = { [DATA_ENV]: data, AGENT_MODEL_BASE_URL: GATEWAY };
  const muse = harnessOf(env, "muse");
  assert.deepEqual([muse?.id, muse?.label, muse?.steer, muse?.runMib, muse?.facts?.wire], ["muse", "Muse Code", false, 128, "openai-responses"]);
  assert.deepEqual(muse.promises, { resume: "load", tool_gate: "permission", billing: "proxy" });
  assert.equal(muse.installs, undefined, "never installed on first use");
  assert.ok(!harnessIds(env).includes("muse"), "not installed: not listed");
  assert.ok(namesInstall(data)(muse.hidden(env)), muse.hidden(env));
  // A file that is not the pinned binary is not installed either: refused by its digest, never run.
  mkdirSync(join(data, "harnesses", "muse"), { recursive: true });
  writeFileSync(join(data, "harnesses", "muse", "muse"), "#!/bin/sh\necho not muse\n", { mode: 0o755 });
  assert.ok(!harnessIds(env).includes("muse"));
  assert.match(muse.hidden(env), /ACP_BINARY_MISMATCH/);
});

test("installed (the real pinned binary), Muse is listed", { skip: needsMuse }, async (t) => {
  const data = await dataWith(t, MUSE_BINARY);
  const env = { [DATA_ENV]: data, AGENT_MODEL_BASE_URL: GATEWAY };
  assert.equal(harnessOf(env, "muse").hidden(env), undefined);
  assert.ok(harnessIds(env).includes("muse"));
});

test("its models: the gateway's Meta models its package lists, Spark first and by default, and nothing else is run", () => {
  assert.deepEqual([...museModels()], MODELS);
  const env = { AGENT_MODEL_BASE_URL: GATEWAY };
  assert.deepEqual(museModel(env, undefined), { model: { provider: MODEL_PROVIDER, modelId: "muse-spark-1.3" } });
  for (const id of MODELS) {
    assert.deepEqual(museModel(env, `${MODEL_PROVIDER}/${id}`), { model: { provider: MODEL_PROVIDER, modelId: id } });
    assert.deepEqual(museModel(env, id), { model: { provider: MODEL_PROVIDER, modelId: id } });
  }
  for (const ref of ["muse-spark-1.3-contributor", "agent-model/muse-spark", "meta/muse-spark-1.3", "agent-model/gpt-5.4", ""]) {
    const chosen = museModel(env, ref);
    assert.equal("model" in chosen, false, ref);
    assert.equal(chosen.needs, "model", ref);
    assert.match(chosen.why, /Muse Code runs agent-model\/muse-spark-1\.3, /, ref);
  }
  const none = museModel({}, undefined);
  assert.equal(none.host, true);
  assert.match(none.why, /AGENT_MODEL_BASE_URL/);
});

test("its entry runs only its own models, on the gateway alone, and chooses Spark when the agent names none; the Responses API sends it to the gateway with the gateway's key", async (t) => {
  const data = await dataWith(t);
  const env = { [DATA_ENV]: data, AGENT_MODEL_BASE_URL: GATEWAY, AGENT_MODEL_API_KEY: "fake-test-key", OPENAI_API_KEY: "YOUR_OPENAI_KEY" };
  const muse = harnessOf(env, "muse");
  assert.equal(muse.runs(env, "agent-model/muse-ember-1.0"), true);
  assert.equal(muse.runs(env, "agent-model/gpt-5.4"), false);
  assert.equal(muse.runs({ [DATA_ENV]: data }, "agent-model/muse-spark-1.3"), false, "no gateway: none");
  const served = { ...env, AGENT_MODEL_BASE_URL: await gateway(t, ["muse-spark-1.3", "gpt-5.4"]) };
  assert.deepEqual(await muse.model(served, undefined, true), { model: { provider: MODEL_PROVIDER, modelId: "muse-spark-1.3" } });
  assert.match((await muse.model(served, "agent-model/gpt-5.4", true)).why, /Muse Code runs agent-model\/muse-spark-1\.3, /, "listed, and none of Muse's");
  // One of Muse's that the gateway does not list is refused where it is chosen, naming what was asked.
  const unlisted = await muse.model(served, "agent-model/muse-ember-1.0", true);
  assert.deepEqual([unlisted.needs, unlisted.host], ["model", false]);
  // A list that can't be read refuses none of Muse's, and still none but Muse's is taken.
  let up = false;
  const down = createServer((_req, res) => (up ? res.end(JSON.stringify({ data: [{ id: "muse-spark-1.3" }] })) : res.writeHead(500).end()));
  await new Promise((done) => down.listen(0, "127.0.0.1", done));
  t.after(() => down.close());
  const unread = { ...env, AGENT_MODEL_BASE_URL: `http://127.0.0.1:${down.address().port}` };
  assert.deepEqual(await muse.model(unread, "agent-model/muse-ember-1.0", true), { model: { provider: MODEL_PROVIDER, modelId: "muse-ember-1.0" } });
  assert.equal("model" in (await muse.model(unread, "agent-model/gpt-5.4", true)), false);
  // Answering again, its list is read once the failed read is forgotten (30 seconds, or a restart), and refuses again.
  up = true;
  t.mock.method(performance, "now", ((real) => () => real() + 31_000)(performance.now.bind(performance)));
  assert.equal((await muse.model(unread, "agent-model/muse-ember-1.0", true)).needs, "model");
  assert.match(unlisted.why, /agent-model\/muse-ember-1\.0 is not one: the gateway does not list muse-ember-1\.0 at GET \S+\/v1\/models/);
  assert.equal(await muse.model(env, undefined, false), undefined);
  const provider = providerFor("openai-responses", env, { provider: MODEL_PROVIDER, modelId: "muse-spark-1.3" }, "Muse Code");
  assert.equal(provider.origin, GATEWAY);
  assert.equal(provider.modelId, "muse-spark-1.3");
  assert.equal(await provider.credential(), "fake-test-key", "the gateway's key, never an OpenAI key of the host's");
});

test("not installed, a run's adapter is refused naming the code and the command, and nothing is downloaded", async (t) => {
  const data = await dataWith(t);
  const env = { [DATA_ENV]: data, AGENT_MODEL_BASE_URL: GATEWAY };
  const muse = harnessOf(env, "muse");
  const needs = { model: { provider: MODEL_PROVIDER, modelId: "muse-spark-1.3" }, models: { getModel: () => undefined } };
  const fetched = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => (fetched.push(String(args[0])), realFetch(...args));
  t.after(() => (globalThis.fetch = realFetch));
  await assert.rejects(muse.adapter(env, needs), (error) => error instanceof HarnessUnavailable && error.fix === "install" && namesInstall(data)(error.message));
  const refused = await muse.refusal(env, undefined, { atStart: false });
  assert.ok(namesInstall(data)(refused?.reason ?? ""), refused?.reason);
  assert.deepEqual(fetched, [], "nothing on a run's path downloads");
  assert.equal(existsSync(join(data, "harnesses", "muse")), false, "nor installs");
});

test("its install and bake: the pinned binary into <data>/harnesses/muse, an image's at muse@<version>-<platform>", () => {
  assert.equal(MUSE.id, "muse");
  assert.equal(MUSE.label, "Muse Code");
  assert.equal(MUSE.verified, "the binary's sha256 matches the pin");
  assert.equal(MUSE.dirOf("/data"), join("/data", "harnesses", "muse"));
  const platform = process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64") ? `linux-${process.arch === "x64" ? "x86_64" : "aarch64"}` : undefined;
  assert.equal(MUSE.bakedName(), platform && `muse@1.5.1-R11278.1-${platform}`);
});

test("harness-muse loads first in a fresh process: its import of the model module, which reaches the harness table, finds every name it needs", () => {
  for (const first of ["../dist/harness-muse.js", "../dist/harness-table.js"]) {
    const out = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(new URL(first, import.meta.url).href)}); const t = await import(${JSON.stringify(new URL("../dist/harness-table.js", import.meta.url).href)}); if (!t.BUILTIN_HARNESS_IDS.includes("muse")) throw new Error("muse not built in");`], { encoding: "utf8", timeout: 60_000 });
    assert.equal(out.status, 0, `${first} first: ${out.stderr.slice(-600)}`);
  }
});
