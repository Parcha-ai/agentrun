// serve's one debug switch for the ACP adapter, AGENTRUN_LOG=debug, reaches the adapter every ACP entry of the harness
// table builds, whichever way the entry builds it: the built-in Goose's (gooseLaunch, gooseAdapter), agy's (agyLaunch,
// agyAdapter), Muse's (museLaunch, museAdapter) and Grok's (grokLaunch, grokAdapter), the built-in Cursor's and a
// plan-billed recipe's (acpEntryOf's plan branch), a proxy-billed recipe's (its proxy branch). Unset, it reaches none.
// The test walks the table: an entry it does not know (a new ACP entry) fails it until it is walked too.
// What reached each adapter is read from the package itself: a hook hands serve's loader (acp-package.ts) the package
// with each adapter factory recording its options (fixtures/acp-recording.mjs), before serve loads it.
// No real release is needed, so it runs anywhere: Goose, Cursor, agy, Muse and Grok are built on stand-ins installed
// where their installs go, pinned in that package by their own digests (its GOOSE_PIN, CURSOR_PIN, AGY_PIN, MUSE_PIN and
// GROK_PIN). Serve's checks run unchanged on them: Goose's, agy's, Muse's and Grok's binary sha256, Grok's runtime digest
// and Cursor's tree digest against the pin, before their launches reach a factory.
// A stand-in changed after it was pinned is refused by them before any factory is called: the injected pins let no
// stand-in through by themselves.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { after, test } from "node:test";

const PACKAGE = "@parcha/agentrun-harness-acp";
const RECORDING = new URL("./fixtures/acp-recording.mjs", import.meta.url).href;
const hooks = registerHooks({
  resolve: (specifier, context, next) => (specifier === PACKAGE ? { url: RECORDING, shortCircuit: true } : next(specifier, context)),
});
after(() => hooks.deregister());

// The recording module loads in full before any of serve: serve's loader require()s it (through the hook), and Node
// refuses a require() of an ES module still being import()-ed (ERR_REQUIRE_ESM_RACE_CONDITION), so the two can't overlap.
const recording = await import(RECORDING);
// Only now serve: its loader reads the package once, when it is first asked (adapter-facts.ts asks at import).
const [{ harnessRecipesEnv, harnessTable }, { DATA_ENV }, recipes, { archivePlatform }, { layHarnessKeys }, { HarnessUnavailable }, { scratch, withEnv }] = await Promise.all([
  import("../dist/harness-table.js"), import("../dist/files.js"), import("../dist/harness-recipe.js"), import("../dist/harness-archive.js"),
  import("../dist/harness-keys.js"), import("../dist/provider.js"), import("./support.mjs"),
]);

const { RECORDS } = recording;
/** The table's entries that run on no ACP adapter. */
const NATIVE = ["pi", "claude-agent", "codex", "opencode"];
const MODEL = "claude-sonnet-5-5";
/** agy's model: a Gemini model of serve's gateway (harness-agy.ts agyModel). */
const GEMINI = { provider: "agent-model", modelId: "gemini-4-neon" };
/** Muse's: a Meta model of serve's gateway, on the Responses API (harness-muse.ts museModel). */
const META = { provider: "agent-model", modelId: "muse-spark-1.3" };
/** Grok's: a model serve's gateway serves (harness-grok.ts grokModel). */
const GROK = { provider: "agent-model", modelId: "grok-4.7" };
const AGENT = new URL("./fixtures/model-acp-agent.mjs", import.meta.url).pathname;
const PLATFORM = archivePlatform();
const URL_OF = "https://releases.example.invalid/model-agent-1.0.0.tar.bz2";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A gateway on loopback that lists `ids` at GET /v1/models. */
async function gateway(t, ids) {
  const server = createServer((req, res) => res.end(JSON.stringify(req.url === "/v1/models" ? { data: ids.map((id) => ({ id })) } : {})));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

/** The stand-in agent's release (harness-recipe.test.mjs's): `./agent`, a script that runs it, in a .tar.bz2. */
async function release(t) {
  const dir = await scratch(t);
  const tree = join(dir, "tree");
  mkdirSync(tree);
  writeFileSync(join(tree, "agent"), `#!/bin/sh\nexec '${process.execPath}' '${AGENT}' "$@"\n`);
  chmodSync(join(tree, "agent"), 0o755);
  const archive = join(dir, "agent.tar.bz2");
  const packed = spawnSync("tar", ["-cjf", archive, "-C", tree, "./agent"], { encoding: "utf8" });
  assert.equal(packed.status, 0, packed.stderr);
  const bytes = readFileSync(archive);
  return { bytes, archiveSha: sha256(bytes) };
}

/** A recipe for the stand-in agent, its release `built`'s, `over` merged over it. */
const recipeOf = (built, over = {}) => ({
  id: "model-agent",
  label: "Model Agent",
  release: { registry: "model-agent", version: "1.0.0", archives: { [PLATFORM]: { url: URL_OF, format: "tar.bz2", sha256: built.archiveSha, cmd: "./agent" } } },
  env: { MODEL_AGENT_MODE: "good" },
  model: { billing: "proxy", wire: "anthropic-messages", env: "MODEL_AGENT_MODEL" },
  files: { ".config/model-agent/settings.json": "{\"telemetry\": false}\n" },
  state: [".model-agent/sessions"],
  declares: { load: true, mcp: "http" },
  allowFile: { path: ".config/goose/permission.yaml", form: "goose-permission" },
  ...over,
});

/** `recipe` written to a file, installed from `built` into `data` and noted as checked, as a passed harness-check notes
 *  it: the file. */
async function installed(t, data, built, recipe) {
  const file = join(await scratch(t), `${recipe.id}.json`);
  writeFileSync(file, `${JSON.stringify(recipe, null, 2)}\n`);
  const fetch = async (url) => (String(url) === URL_OF ? new Response(built.bytes, { status: 200 }) : new Response("no", { status: 404 }));
  await recipes.installRecipe(recipes.loadRecipe(file).recipe, file, data, { fetch });
  const { recipe: loaded, sha256: recipeSha } = recipes.loadRecipe(file);
  recipes.writeChecked(data, loaded.id, { recipe: recipeSha, tree: recipes.recipeInstall(data, loaded, file, process.env, PLATFORM).tree.sha256, platform: PLATFORM });
  return file;
}

/** A stand-in for an owner-installed release in `data` (Goose's, Cursor's): an executable at `cmd` in its folder, and
 *  `files` (path: text) beside it, pinned in the recording package's `pin` by the executable's sha256 and, for a tree, by
 *  the folder's digest, as the real pin holds them. Its folder and executable. */
async function standIn(data, id, pin, cmd, tree = false, files = {}) {
  const root = join(data, "harnesses", id);
  const binary = join(root, cmd);
  mkdirSync(join(binary, ".."), { recursive: true });
  writeFileSync(binary, "#!/bin/sh\nexit 0\n");
  chmodSync(binary, 0o755);
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  const archive = { url: `https://releases.example.invalid/${id}.tar.gz`, format: "tar.gz", sha256: "0".repeat(64), cmd: `./${cmd}`, binarySha256: sha256(readFileSync(binary)) };
  pin.archives[recording.acpPlatform()] = tree ? { ...archive, treeSha256: await recording.treeDigest(root) } : archive;
  return { root, binary };
}

/** A stand-in Grok install in `data`, as installGrok lays one: its binary and a runtime folder beside it, pinned in the
 *  recording package's GROK_PIN by the binary's sha256 and the runtime's digest. */
async function grokStandIn(data) {
  const runtime = join(data, "harnesses", "grok", "runtime", "stand-in");
  mkdirSync(runtime, { recursive: true });
  writeFileSync(join(runtime, ".unpacked"), "");
  writeFileSync(join(runtime, "..", "..", "grok"), "#!/bin/sh\nexit 0\n");
  const runtimePin = { hash: "stand-in", treeSha256: await recording.grokRuntimeDigest(runtime), nodeSha256: "0".repeat(64) };
  recording.GROK_PIN.releases[recording.acpPlatform()] = { url: "https://releases.example.invalid/grok", size: 18, sha256: sha256(readFileSync(join(runtime, "..", "..", "grok"))), runtime: runtimePin };
}

/** For each ACP entry of `env`'s table, built under AGENTRUN_LOG as `value` says (undefined: unset): each adapter
 *  factory it called and whether `debug: true` reached it. */
async function walk(env, value) {
  if (value === undefined) delete process.env.AGENTRUN_LOG;
  else process.env.AGENTRUN_LOG = value;
  const calls = (globalThis[RECORDS] ??= []);
  const table = harnessTable(env);
  const seen = {};
  for (const id of Object.keys(table).filter((one) => !NATIVE.includes(one)).sort()) {
    calls.length = 0;
    const wire = table[id].facts?.wire;
    const model = id === "grok" ? GROK : wire === "anthropic-messages" ? { provider: "anthropic", modelId: MODEL } : wire === "gemini-generate" ? GEMINI : wire === "openai-responses" ? META : { provider: id, modelId: "default" };
    try {
      await table[id].adapter(env, { model, models: { getModel: () => undefined } });
    } catch (error) {
      assert.fail(`${id}'s adapter was not built: ${error instanceof HarnessUnavailable ? error.message : error?.stack ?? error}`);
    }
    seen[id] = calls.map((call) => [call.factory, call.debug === true]);
  }
  return seen;
}

test("AGENTRUN_LOG=debug reaches the adapter every ACP entry of the harness table builds: the built-in Goose's, agy's and Cursor's, a proxy-billed recipe's and a plan-billed recipe's; unset, it reaches none", { timeout: 120_000 }, async (t) => {
  // Both restored after the test.
  withEnv(t, {}, ["AGENTRUN_LOG", "AGENT_MODEL_BASE_URL"]);
  const data = join(await scratch(t), "agents");
  mkdirSync(join(data, "harnesses"), { recursive: true });
  await standIn(data, "goose", recording.GOOSE_PIN, "goose");
  await standIn(data, "cursor", recording.CURSOR_PIN, "dist-package/cursor-agent", true);
  await standIn(data, "agy", recording.AGY_PIN, "antigravity");
  await standIn(data, "muse", recording.MUSE_PIN, "muse");
  await grokStandIn(data);
  const built = await release(t);
  const proxy = await installed(t, data, built, recipeOf(built));
  const plan = await installed(t, data, built, recipeOf(built, {
    id: "plan-agent",
    label: "Plan Agent",
    keys: ["MODEL_AGENT_API_KEY"],
    env: { MODEL_AGENT_MODE: "plan", MODEL_AGENT_VENDOR: "127.0.0.1:9", MODEL_AGENT_MODEL: "vendor-model" },
    model: { billing: "plan", maxTurns: 8, maxToolCalls: 8, hosts: ["127.0.0.1:9"] },
  }));
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, [DATA_ENV]: data, ...harnessRecipesEnv([proxy, plan], data), ANTHROPIC_API_KEY: "fake-test-key", CURSOR_API_KEY: "fake-test-key", AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL_API_KEY: "fake-test-key" };
  // The plan-billed recipe's key, as a start's claim lays it.
  layHarnessKeys(env, { MODEL_AGENT_API_KEY: "fake-test-key" });

  const expect = (debug) => ({
    agy: [["agyAdapter", debug]],
    cursor: [["acpAdapter", debug]],
    goose: [["gooseAdapter", debug]],
    grok: [["grokAdapter", debug]],
    "model-agent": [["acpAdapter", debug]],
    muse: [["museAdapter", debug]],
    "plan-agent": [["acpAdapter", debug]],
  });
  assert.deepEqual(await walk(env, "debug"), expect(true));
  assert.deepEqual(await walk(env, undefined), expect(false));
  assert.deepEqual(await walk(env, "quiet"), expect(false));
});

test("Muse on a gateway of other models: its proxy is given the model's own output ceiling here, and a person is offered the models Muse runs", { timeout: 60_000 }, async (t) => {
  withEnv(t, {}, ["AGENTRUN_LOG", "AGENT_MODEL_BASE_URL"]);
  const data = join(await scratch(t), "agents");
  await standIn(data, "muse", recording.MUSE_PIN, "muse");
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, [DATA_ENV]: data, AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL_API_KEY: "fake-test-key", AGENT_MODEL: "openai/gpt-6.1-sol", AGENT_MODEL_FAST: "openai/gpt-6-luna" };
  const calls = (globalThis[RECORDS] ??= []);
  // Muse asks 128,000 of every model: held to what the gateway's model takes here, the most a model of it does included.
  for (const maxTokens of [16_384, 32_000, 64_000, undefined]) {
    calls.length = 0;
    await harnessTable(env).muse.adapter(env, { model: META, models: { getModel: () => ({ maxTokens }) } });
    assert.deepEqual(calls.map((call) => [call.factory, call.maxOutputTokens]), [["museAdapter", maxTokens]]);
  }
  const { harnessOffers } = await import("../dist/harness.js");
  const runs = ["agent-model/muse-spark-1.3", "agent-model/muse-ember-1.1", "agent-model/muse-ember-1.0"];
  const offered = async (listed) => {
    const offer = (await harnessOffers({ ...env, AGENT_MODEL_BASE_URL: await gateway(t, listed) })).find((one) => one.id === "muse");
    return [offer?.available, offer?.default_model, offer?.models, offer?.ready_models];
  };
  assert.deepEqual(await offered(["muse-spark-1.3", "muse-ember-1.1", "muse-ember-1.0", "gpt-6-luna"]), [true, runs[0], runs, runs]);
  // A gateway that serves one of the three: that one alone is offered, and Spark, its default, is none here.
  assert.deepEqual(await offered(["muse-ember-1.1", "gpt-6-luna"]), [true, null, [runs[1]], [runs[1]]]);
  // One whose list can't be read as the offers are made: all three stay offered, and it is asked once, not once for each
  // model, so one that hangs holds the start for one timeout.
  let asked = 0;
  const down = createServer((_req, res) => (asked++, res.writeHead(500).end()));
  await new Promise((done) => down.listen(0, "127.0.0.1", done));
  t.after(() => down.close());
  const unread = (await harnessOffers({ ...env, AGENT_MODEL_BASE_URL: `http://127.0.0.1:${down.address().port}` })).find((one) => one.id === "muse");
  assert.equal(asked, 1);
  assert.deepEqual([unread?.default_model, unread?.models, unread?.ready_models], [runs[0], runs, runs]);
});

test("on serve's gateway, Goose's, agy's, Muse's and Grok's proxies are given the headers that name the run and its attempt; on a provider's own endpoint, none", { timeout: 60_000 }, async (t) => {
  withEnv(t, {}, ["AGENTRUN_LOG", "AGENT_MODEL_BASE_URL"]);
  const { attemptTag, gatewayHeadersOf, REQUEST_METADATA_ENV, REQUEST_TAGS_HEADER, requestMetadataOf } = await import("../dist/request-metadata.js");
  const data = join(await scratch(t), "agents");
  await standIn(data, "goose", recording.GOOSE_PIN, "goose");
  await standIn(data, "agy", recording.AGY_PIN, "antigravity");
  await standIn(data, "muse", recording.MUSE_PIN, "muse");
  await grokStandIn(data);
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, [DATA_ENV]: data, AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL_API_KEY: "fake-test-key", ANTHROPIC_API_KEY: "fake-test-key", [REQUEST_METADATA_ENV]: JSON.stringify(requestMetadataOf({ runId: "run_1", turn: 1, attempt: 2 })) };
  const headers = gatewayHeadersOf(env);
  assert.equal(headers?.[REQUEST_TAGS_HEADER], attemptTag(2));
  const calls = (globalThis[RECORDS] ??= []);
  const given = async (id, model) => {
    calls.length = 0;
    await harnessTable(env)[id].adapter(env, { model, models: { getModel: () => undefined } });
    return calls.map((call) => call.headers);
  };
  assert.deepEqual(await given("muse", META), [headers]);
  assert.deepEqual(await given("agy", GEMINI), [headers]);
  assert.deepEqual(await given("grok", GROK), [headers]);
  assert.deepEqual(await given("goose", { provider: "agent-model", modelId: MODEL }), [headers]);
  assert.deepEqual(await given("goose", { provider: "anthropic", modelId: MODEL }), [undefined]);
});

test("Grok on the gateway: its proxy is given the model's own output ceiling here, Grok its window, and a person is offered its default and the host's models the gateway lists", { timeout: 60_000 }, async (t) => {
  withEnv(t, {}, ["AGENTRUN_LOG", "AGENT_MODEL_BASE_URL"]);
  const data = join(await scratch(t), "agents");
  await grokStandIn(data);
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, [DATA_ENV]: data, AGENT_MODEL_BASE_URL: await gateway(t, ["grok-4.7", "openai/gpt-6.1-sol"]), AGENT_MODEL_API_KEY: "fake-test-key", AGENT_MODEL: "openai/gpt-6.1-sol", AGENT_MODEL_FAST: "openai/not-listed" };
  const calls = (globalThis[RECORDS] ??= []);
  for (const [maxTokens, contextWindow] of [[16_384, 128_000], [32_000, 262_144], [64_000, undefined], [undefined, 128_000]]) {
    calls.length = 0;
    await harnessTable(env).grok.adapter(env, { model: GROK, models: { getModel: () => ({ maxTokens, contextWindow }) } });
    assert.deepEqual(calls.map((call) => [call.factory, call.maxOutputTokens, call.contextWindow]), [["grokAdapter", maxTokens, contextWindow]]);
  }
  const { harnessOffers } = await import("../dist/harness.js");
  const offer = (await harnessOffers(env)).find((one) => one.id === "grok");
  const runs = ["agent-model/grok-4.7", "agent-model/openai/gpt-6.1-sol"];
  assert.deepEqual([offer?.available, offer?.default_model, offer?.models, offer?.ready_models], [true, runs[0], runs, runs]);
});

test("a held run whose model was refused at its create still gets its adapter, so its claim holds the computer: agy's, Muse's and Grok's are given a model of their own; a run that is not held keeps the model it names", { timeout: 60_000 }, async (t) => {
  withEnv(t, {}, ["AGENTRUN_LOG", "AGENT_MODEL_BASE_URL"]);
  const data = join(await scratch(t), "agents");
  await standIn(data, "agy", recording.AGY_PIN, "antigravity");
  await standIn(data, "muse", recording.MUSE_PIN, "muse");
  await grokStandIn(data);
  // No gateway and no key: what refused the model at the create.
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, [DATA_ENV]: data };
  const calls = (globalThis[RECORDS] ??= []);
  const models = { getModel: () => undefined };
  for (const [id, factory, own] of [["agy", "agyAdapter", recording.AGY_MODELS[0]], ["muse", "museAdapter", recording.MUSE_MODELS[0]], ["grok", "grokAdapter", recording.GROK_DEFAULT_MODEL]]) {
    // As its claim names it (heldModelOf): a revision that names no model, and one that names another harness's.
    for (const model of [{ provider: "none", modelId: "none" }, { provider: "openai", modelId: "a name no config holds" }]) {
      calls.length = 0;
      await harnessTable(env)[id].adapter(env, { model, models, heldRefusal: "No model here." });
      assert.deepEqual(calls.map((call) => [call.factory, call.model]), [[factory, own]]);
    }
    const gated = { ...env, AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL_API_KEY: "fake-test-key" };
    const refused = { model: { provider: "agent-model", modelId: "not a model" }, models };
    if (id !== "grok") {
      await assert.rejects(harnessTable(gated)[id].adapter(gated, refused), /"not a model" is not one/);
      continue;
    }
    // The recording package's Grok makes no adapter, so it refuses no name: it is handed the run's own.
    calls.length = 0;
    await harnessTable(gated).grok.adapter(gated, refused);
    assert.deepEqual(calls.map((call) => call.model), ["not a model"]);
    await assert.rejects(harnessTable(env).grok.adapter(env, refused), /AGENT_MODEL_BASE_URL/, "not held, no gateway: refused");
  }
});

test("a stand-in whose files no longer match its pin is refused by serve's own check before any adapter is made: Goose's binary changed after its sha256 was pinned, a file of Cursor's tree changed after its digest was pinned", { timeout: 60_000 }, async (t) => {
  withEnv(t, { AGENTRUN_LOG: "debug" }, ["AGENTRUN_LOG", "AGENT_MODEL_BASE_URL"]);
  const data = join(await scratch(t), "agents");
  const goose = await standIn(data, "goose", recording.GOOSE_PIN, "goose");
  const cursor = await standIn(data, "cursor", recording.CURSOR_PIN, "dist-package/cursor-agent", true, { "dist-package/index.js": "// the launcher's code\n" });
  // Changed after the pin was taken, never read before: no digest of them is remembered.
  writeFileSync(goose.binary, "#!/bin/sh\n# changed after it was pinned\nexit 0\n");
  writeFileSync(join(cursor.root, "dist-package", "index.js"), "// changed after it was pinned\n");
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, [DATA_ENV]: data, ANTHROPIC_API_KEY: "fake-test-key", CURSOR_API_KEY: "fake-test-key" };
  const table = harnessTable(env);
  const calls = (globalThis[RECORDS] ??= []);
  const refusals = [
    ["goose", { provider: "anthropic", modelId: MODEL }, /ACP_BINARY_MISMATCH: the binary at \S+ has sha256 [0-9a-f]{64}, and the pin is [0-9a-f]{64}/],
    ["cursor", { provider: "cursor", modelId: "default" }, /ACP_BINARY_MISMATCH: the files at \S+ have the tree sha256 [0-9a-f]{64}, and the pin is [0-9a-f]{64}/],
  ];
  for (const [id, model, words] of refusals) {
    calls.length = 0;
    await assert.rejects(table[id].adapter(env, { model, models: { getModel: () => undefined } }), (error) => {
      assert.ok(error instanceof HarnessUnavailable, `${id}: ${error?.stack ?? error}`);
      assert.match(error.message, words, id);
      return true;
    });
    assert.deepEqual(calls, [], `${id}: no adapter factory was called`);
  }
});
