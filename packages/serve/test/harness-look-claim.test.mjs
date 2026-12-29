// A claim in a run's own process (cli-run-spec.ts, ownProcess: no seal key, a runner seam) takes the image's install of
// its harness from its runner's look alone. When that look is refused in the process (no look, another claim's, a file
// renamed over another since, a file made group-writable since), the claim fails in the refusal's words: it never falls
// into the install path (claimSettled, installForClaim), whose fresh look at the bytes would take a replaced file of the
// same bytes, and its adapter is never made, so nothing loads from the install and nothing is spawned. A look that holds
// is the folder the adapter loads from, with no look of the adapter's own.
//
// Each claim runs in a fresh node process (nothing kept of any look), against a store and an image's install laid here:
// claude-agent at this server's pins, its SDK and the MCP library re-exporting this repository's copies, its CLI a stub
// that marks each start, sealed as an image's build seals one. These rows are skipped on a machine whose
// /etc/agentrun/baked-harnesses names an image root, which no environment moves.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, cpSync, utimesSync, lstatSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const install = await import("../dist/harness-install.js");
const adapters = await import("../dist/adapters.js");
const { runnerHarnessLook, NO_LOOK, OTHER_CLAIM } = await import("../dist/runner/harness-look.js");
const { harnessOf } = await import("../dist/harness-table.js");
const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const skip = existsSync("/etc/agentrun/baked-harnesses") ? "this machine's /etc/agentrun/baked-harnesses names the image's root, which no environment moves" : false;
const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const BAKED = "AGENTRUN_BAKED_HARNESSES";
const RUN = "run-look-claim";
const CLAIM = { runId: RUN, runner: "runner-a", epoch: 3, until: Date.now() + 600_000, from: "queued", turn: 1, attempt: 1 };
const KEY = "not-a-secret-gateway";
/** A gateway address no request reaches: the claim is built, never run. */
const GATEWAY = "http://127.0.0.1:9";
const SEALED = "its files are not the ones its seal names";
const MODE_CHANGED = "Permissions changed after the image build sealed the install. The group or others can now write to 1 file or directory. A volume permission rewrite may have followed a link into the image.";

/** claude-agent's install as an image's build lays and seals it, under `<top>/g/h`, its SDK's import and its CLI's start
 *  each marked in `marks`; a store holding one queued claude-agent run; the environment both the runner and the run's
 *  process read. */
async function fixture(t) {
  const top = mkdtempSync(join(tmpdir(), "look-claim-"));
  t.after(() => {
    spawnSync("chmod", ["-R", "u+w", top]);
    rmSync(top, { recursive: true, force: true });
  });
  const root = join(top, "g", "h");
  mkdirSync(root, { recursive: true, mode: 0o755 });
  const marks = join(top, "marks");
  writeFileSync(marks, "");
  const pins = await adapters.claudePins();
  const at = install.bakedDirOf(root, "claude-agent", pins);
  const modules = join(at, "node_modules");
  const lay = (path, text, mode = 0o644) => {
    mkdirSync(dirname(join(modules, path)), { recursive: true, mode: 0o755 });
    writeFileSync(join(modules, path), text, { mode });
  };
  const reexport = (specifier) => `export * from ${JSON.stringify(import.meta.resolve(specifier))};\n`;
  const SDK = "@anthropic-ai/claude-agent-sdk";
  const MCP = "@modelcontextprotocol/sdk";
  lay(`${SDK}/package.json`, JSON.stringify({ name: SDK, version: pins.version, type: "module", exports: { ".": "./sdk.mjs" } }));
  lay(`${SDK}/sdk.mjs`, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marks)}, "sdk loaded\\n");\n${reexport(SDK)}`);
  lay(`${MCP}/package.json`, JSON.stringify({ name: MCP, version: "1.32.2", type: "module", exports: { "./server/mcp.js": "./server/mcp.js", "./types.js": "./types.js" } }));
  lay(`${MCP}/server/mcp.js`, reexport(`${MCP}/server/mcp.js`));
  lay(`${MCP}/types.js`, reexport(`${MCP}/types.js`));
  const platform = `@anthropic-ai/claude-agent-sdk-${pins.platform}`;
  lay(`${platform}/package.json`, JSON.stringify({ name: platform, version: pins.version }));
  lay(`${platform}/claude`, `#!/bin/sh\necho "cli started" >> '${marks}'\n`, 0o755);
  const entry = install.HARNESS_INSTALLS["claude-agent"];
  assert.equal(entry.lacking(at, pins), undefined, "the bake is whole at the pin");
  await install.sealArchiveBake("claude-agent", at, [`node_modules/${platform}/claude`], createHash("sha256").update(readFileSync(entry.lock)).digest("hex"));
  const data = join(top, "data");
  mkdirSync(data);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? tmpdir(), [BAKED]: root, AGENTRUN_SERVE_DATA: data, AGENT_MODEL_BASE_URL: GATEWAY, LOOK_CLAIM_KEY: KEY, AGENTRUN_TELEMETRY: "0" };
  const server = await openSqliteStore({ dataDir: data, role: "server" });
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer briefly.", harness: "claude-agent", tools: [] } });
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness: "claude-agent", model: { provider: "agent-model", modelId: "claude-sonnet-5-5" } } });
  await server.flush?.();
  await server.close();
  return { top, at, env, data, marks: () => readFileSync(marks, "utf8").split("\n").filter(Boolean), file: join(modules, SDK, "package.json") };
}

/** The runner's look for CLAIM, as run-child-host.ts hands it to the run's process (runnerHarnessLook). */
const runnerLook = (fx, claim = CLAIM) => runnerHarnessLook(harnessOf(fx.env, "claude-agent"), claim, fx.env);

const CHILD = `
const [dist, lookText, claimText] = process.argv.slice(1);
const { setHeld } = await import(dist + "runner/held.js");
const { cliRunSpecFromLaunch } = await import(dist + "runner/cli-run-spec.js");
const { heldRedactor } = await import(dist + "runner/redact.js");
const { openSqliteStore } = await import(dist + "store/sqlite/store.js");
const install = await import(dist + "harness-install.js");
const { readLaunchBody } = await import(dist + "run-launch.js");
const look = lookText === "none" ? undefined : JSON.parse(lookText);
// The runner's seam as the run's process holds it: its look for the claim, the run's model key, and nothing else.
const answers = { harnessLook: async () => look, runModelKey: async () => ({ key: process.env.LOOK_CLAIM_KEY, origin: process.env.AGENT_MODEL_BASE_URL }) };
setHeld(new Proxy({}, { get: (_, name) => (name === "then" ? undefined : answers[name] ?? (async () => undefined)) }));
const env = { ...process.env };
const store = await openSqliteStore({ dataDir: env.AGENTRUN_SERVE_DATA, role: "runner" });
const installs = [];
const deps = { env, data: env.AGENTRUN_SERVE_DATA, store, journal: (claim) => store.journal(claim), routeOf: async () => { throw new Error("a CLI run takes no pi route"); }, computerForClaim: async () => ({ release: async () => {} }), installForClaim: async (entry) => { installs.push(entry.id); } };
const run = { redact: heldRedactor((text) => text), harness: { root: async () => {} }, phase: () => {}, signal: new AbortController().signal };
let outcome;
try {
  const spec = await cliRunSpecFromLaunch(readLaunchBody((await store.runs.launch(JSON.parse(claimText).runId)).body), run, deps, JSON.parse(claimText));
  outcome = { built: true };
  await spec.release?.().catch(() => {});
} catch (error) {
  outcome = { error: error?.constructor?.name ?? null, message: String(error?.message ?? error) };
}
await store.close().catch(() => {});
console.log(JSON.stringify({ ...outcome, installs, walks: install.treeProbe.walks, hashed: install.treeProbe.hashed }));
process.exit(0);
`;

/** CLAIM built in a fresh process of its own, handed `look` by its runner (none: "none"). */
function claimIn(fx, look, claim = CLAIM) {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD, DIST, look === undefined ? "none" : JSON.stringify(look), JSON.stringify(claim)], { env: fx.env, encoding: "utf8", timeout: 120_000 });
  assert.equal(run.status, 0, `the run's process failed: ${run.stderr}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

/** The claim refused in the words of its look's refusal: HarnessUnavailable, no install asked, no adapter made (the SDK
 *  never imported), nothing spawned. */
function refusedIn(fx, outcome, why) {
  assert.equal(outcome.error, "HarnessUnavailable", JSON.stringify(outcome));
  assert.ok(outcome.message.includes(why), `in the refusal's words (${why}): ${outcome.message}`);
  assert.deepEqual(outcome.installs, [], "the install path is never taken");
  assert.deepEqual(fx.marks(), [], "no adapter loaded from the install, nothing spawned");
}

test("a look that holds: the claim takes the install from it, walking it once by stat and reading no file, with no install and no look of the adapter's own", { skip }, async (t) => {
  const fx = await fixture(t);
  const look = await runnerLook(fx);
  assert.equal(look.baked?.at, fx.at, `the runner's look holds: ${JSON.stringify(look.baked)}`);
  const outcome = claimIn(fx, look);
  assert.deepEqual(outcome.installs, [], "no install asked");
  assert.equal(outcome.walks, 1, `one walk of the install, the process's own of the look: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.hashed, 0, "no file of it read");
  assert.ok(fx.marks().includes("sdk loaded"), `the adapter loaded the SDK from the install: ${JSON.stringify(outcome)}`);
});

test("a file renamed over another since the runner's look (its bytes the same): the claim fails in the look's words, never installs, never makes its adapter", { skip }, async (t) => {
  const fx = await fixture(t);
  const look = await runnerLook(fx);
  assert.ok(look.baked?.at, "the runner's look holds");
  const was = lstatSync(fx.file, { bigint: true });
  spawnSync("chmod", ["u+w", dirname(fx.file)]);
  copyFileSync(fx.file, `${fx.file}.next`);
  utimesSync(`${fx.file}.next`, was.atime, was.mtime);
  renameSync(`${fx.file}.next`, fx.file);
  chmodSync(dirname(fx.file), Number(lstatSync(dirname(fx.file)).mode & 0o555));
  assert.notEqual(lstatSync(fx.file, { bigint: true }).ino, was.ino, "another inode, the same bytes");
  refusedIn(fx, claimIn(fx, look), SEALED);
});

test("a file made group-writable since the runner's look: the claim fails in the look's words, never installs, never makes its adapter", { skip }, async (t) => {
  const fx = await fixture(t);
  const look = await runnerLook(fx);
  assert.ok(look.baked?.at, "the runner's look holds");
  chmodSync(fx.file, 0o664);
  refusedIn(fx, claimIn(fx, look), MODE_CHANGED);
});

test("a run's process handed no look: the claim fails saying so, never installs, never makes its adapter", { skip }, async (t) => {
  const fx = await fixture(t);
  refusedIn(fx, claimIn(fx, undefined), NO_LOOK);
});

test("a run's process handed another claim's look: the claim fails saying so, never installs, never makes its adapter", { skip }, async (t) => {
  const fx = await fixture(t);
  const other = await runnerLook(fx, { ...CLAIM, epoch: CLAIM.epoch + 1 });
  assert.ok(other.baked?.at, "the other claim's look holds");
  refusedIn(fx, claimIn(fx, other), OTHER_CLAIM);
});

test("a run's process whose runner found no install baked: the adapter loads the data's install, taking no look of its own at the image's", { skip }, async (t) => {
  const fx = await fixture(t);
  const { baked, vouch, ...none } = await runnerLook(fx);
  assert.ok(baked?.at && none.claim, "the runner's look, its install left out");
  const dir = install.installDirOf(fx.data, "claude-agent");
  mkdirSync(dirname(dir));
  cpSync(fx.at, dir, { recursive: true });
  const outcome = claimIn(fx, none);
  assert.deepEqual(outcome.installs, [], `the data's install is whole: no install asked: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.walks, 0, `no walk of the image's install in the run's process: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.hashed, 0, "no file of it read");
  assert.ok(fx.marks().includes("sdk loaded"), `the adapter loaded the SDK from the data's install: ${JSON.stringify(outcome)}`);
});

test("the look a runner begins as the run's process starts is that process's first answer alone, asked again it looks again; what changed since is refused by the process's own walk", { skip }, async (t) => {
  const { heldFor } = await import("../dist/runner/run-child-host.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const fx = await fixture(t);
  // heldFor's look reads the runner's own environment.
  const own = process.env[BAKED];
  process.env[BAKED] = fx.env[BAKED];
  t.after(() => own === undefined ? delete process.env[BAKED] : (process.env[BAKED] = own));
  const side = heldFor({ store: {}, sealKey: Buffer.alloc(32), env: fx.env, data: fx.data }, { claim: CLAIM, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch: { harness: "claude-agent" }, revision: { kind: "agentic", body: {} }, claimed: {} }, heldRedactor((text) => text), () => {});
  const unbegun = await side.held.harnessLook();
  assert.equal(unbegun.baked?.at, fx.at, "with none begun, a look of its own");
  const walksOf = async (work) => { const before = install.treeProbe.walks; await work(); return install.treeProbe.walks - before; };
  let begun;
  assert.ok(await walksOf(async () => {
    side.lookAhead();
    begun = await side.held.harnessLook();
  }) > 0, "begun, it walked the install");
  assert.equal(begun.baked?.at, fx.at);
  assert.deepEqual(begun.claim, { runId: CLAIM.runId, epoch: CLAIM.epoch }, "taken for this claim");
  assert.ok(await walksOf(() => side.held.harnessLook()) > 0, "asked again, it walks again");
  // The change comes after the look began and before the process walks: the early look never counts in the walk's place.
  side.lookAhead();
  const early = await side.held.harnessLook();
  chmodSync(fx.file, 0o664);
  refusedIn(fx, claimIn(fx, early), MODE_CHANGED);
  assert.ok("why" in (await side.held.harnessLook()).baked, "and a look taken now refuses it too");
});

/** The fixture with an opencode run in place of its claude-agent one, and OpenCode's packages (its binary a stub, so its
 *  check's refusal says which binary was checked) sealed in the image; `baked` false: the image holds none. */
async function openCodeFixture(t, baked = true) {
  const fx = await fixture(t);
  const { openCodePackages } = await import("../dist/harness-opencode/binary.js");
  const pins = await adapters.openCodeInstallPins();
  const entry = install.IMAGE_INSTALLS.opencode;
  const at = install.bakedDirOf(fx.env[BAKED], "opencode", pins);
  const [pkg] = openCodePackages();
  if (baked) {
    for (const name of [entry.package, pkg]) {
      mkdirSync(join(at, "node_modules", name, "bin"), { recursive: true, mode: 0o755 });
      writeFileSync(join(at, "node_modules", name, "package.json"), JSON.stringify({ name, version: pins.version }), { mode: 0o644 });
    }
    writeFileSync(join(at, "node_modules", pkg, "bin", "opencode"), "#!/bin/sh\necho 0.0.1\n", { mode: 0o755 });
    await install.sealArchiveBake("opencode", at, [`node_modules/${pkg}/bin/opencode`], createHash("sha256").update(readFileSync(entry.lock)).digest("hex"));
  }
  const server = await openSqliteStore({ dataDir: fx.data, role: "server" });
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness: "opencode", tools: [] } });
  await server.runs.create({ id: "run-opencode", agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness: "opencode", model: { provider: "agent-model", modelId: "gpt-test" } } });
  await server.flush?.();
  await server.close();
  const claim = { ...CLAIM, runId: "run-opencode" };
  const env = { ...fx.env, OPENCODE_BIN: join(fx.top, "beside-the-server") };
  return { ...fx, env, at, claim, look: () => runnerHarnessLook(harnessOf(env, "opencode"), claim, env) };
}

test("an opencode claim runs the image's binary by its runner's look alone, walked once; where that look found none, the one beside the server", { skip: skip || (!["x64", "arm64"].includes(process.arch) && "OpenCode ships no build here") }, async (t) => {
  const fx = await openCodeFixture(t);
  const look = await fx.look();
  assert.equal(look.baked?.at, fx.at, JSON.stringify(look));
  const held = claimIn(fx, look, fx.claim);
  assert.match(held.message, /its image's install of it for .* can't be used \(its binary is not the pinned build: /, "the image's stub is the binary checked");
  assert.deepEqual([held.walks, held.installs], [1, []]);
  for (const [handed, why] of [[undefined, NO_LOOK], [{ ...look, claim: { runId: "run-other", epoch: 1 } }, OTHER_CLAIM]]) {
    const refused = claimIn(fx, handed, fx.claim);
    assert.deepEqual([refused.error, refused.message.includes(why), refused.installs], ["HarnessUnavailable", true, []], refused.message);
  }
  const none = await openCodeFixture(t, false);
  const nothing = await none.look();
  assert.deepEqual(nothing, { claim: { runId: "run-opencode", epoch: CLAIM.epoch } });
  // Its image names a root its process could not check: handed "none", it never looks there itself.
  const beside = claimIn({ ...none, env: { ...none.env, [BAKED]: fx.env[BAKED] } }, nothing, none.claim);
  assert.match(beside.message, /OpenCode [\d.]+ is not installed \(no file at .*beside-the-server\)/);
  assert.equal(beside.walks, 0);
  // On an API-only server there is no other to run: as this runner's environment says it, or as the store does (below).
  const only = claimIn({ ...none, env: { ...none.env, AGENTRUN_API_ONLY: "1", AGENTRUN_SERVE_HARNESSES: "opencode" } }, nothing, none.claim);
  assert.match(only.message, /this server is API-only .* its image holds no install of it for/);
  const listed = { ...none, env: { ...none.env, AGENTRUN_SERVE_HARNESSES: "opencode" } };
  assert.equal(claimIn(listed, { ...nothing, apiOnly: true }, none.claim).message, only.message);
  assert.match(claimIn(listed, nothing, none.claim).message, /beside-the-server/, "its server not API-only, that runner runs the one beside it");
});

test("a runner apart from its server tells an opencode claim that the server is API-only, by the store alone; a store it can't read counts as that", { skip }, async () => {
  const { heldFor } = await import("../dist/runner/run-child-host.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { API_ONLY_MCP_ORIGINS_KEY, holdApiOnlyMcpOrigins } = await import("../dist/mcp-api-only-origins.js");
  assert.equal(process.env.AGENTRUN_API_ONLY, undefined);
  const lookOf = (settings, harness = "opencode") => heldFor({ store: { settings }, sealKey: Buffer.alloc(32), env: {}, data: tmpdir() }, { claim: CLAIM, run: { agentId: "agent-1", revisionId: "rev-1", signInHanded: null }, launch: { harness }, revision: { kind: "agentic", body: {} }, claimed: {} }, heldRedactor((text) => text), () => {}).held.harnessLook();
  // What a server writes at its start (server.ts), API-only and not.
  const rows = new Map();
  const settings = { get: async (key) => rows.get(key), put: async (key, value) => void rows.set(key, value), remove: async (key) => void rows.delete(key) };
  await holdApiOnlyMcpOrigins({ settings }, true, []);
  assert.ok(rows.has(API_ONLY_MCP_ORIGINS_KEY));
  assert.equal((await lookOf(settings)).apiOnly, true);
  assert.equal((await lookOf(settings, "codex")).apiOnly, undefined, "said of OpenCode alone");
  await holdApiOnlyMcpOrigins({ settings }, false, []);
  assert.equal((await lookOf(settings)).apiOnly, undefined);
  assert.equal((await lookOf({ get: async () => { throw new Error("no store"); } })).apiOnly, true);
});
