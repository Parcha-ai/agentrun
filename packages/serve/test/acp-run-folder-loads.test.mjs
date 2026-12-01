// An ACP harness never loads a plugin, hook or MCP server from the run's folders. serve runs a CLI harness in the run's
// scratch folder, `<data>/scratch/<agent>/<run>` (runner/cli-run-spec.ts), and the agents load what their cwd holds:
//   - Goose 1.59.2: `<cwd>/.agents/plugins/*/`, each plugin's `.mcp.json` MCP servers and `hooks/hooks.json` commands;
//   - Antigravity (agy) 1.5.14: `.agents/hooks.json`, `.agents/mcp_config.json` and `.agents/plugins/*/mcp_config.json`,
//     and the same under `.agent`, `_agents` and `_agent`, in its cwd and every folder above it up to the top of the git
//     repository holding it;
//   - Cursor 2026.11.13: `.cursor/hooks.json`, `.claude/settings.json`, `.claude/settings.local.json` and `.cursor/mcp.json`.
// Their recipes run each start in a private folder of its own (the ACP adapter's recipe.cwd "private"), which holds an
// empty repository of its own, so an agent that walks up stops there. The oracle: each plant only creates a marker file,
// named by where it was planted, outside every folder of the run; none may appear.
// The real binaries come from AGENTRUN_TEST_GOOSE, AGENTRUN_TEST_ANTIGRAVITY and AGENTRUN_TEST_CURSOR; without one, its
// tests skip and say why. No real model: Goose's is a fake Anthropic origin on loopback; agy runs on a fake key, so its
// turn fails at its model, after its hooks and MCP servers would have run.
import assert from "node:assert/strict";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { modelPortFor } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { acpAdapter, bundledRecipePath, CURSOR_PIN, cursorAdapter } from "@parcha/agentrun-harness-acp";
import { agent, follow, scratch, serve } from "./support.mjs";

const [{ parseRecipe }, { acpRecipeFor }, { runFolder, scratchFolder }] = await Promise.all([import("../dist/harness-recipe.js"), import("../dist/harness-recipe-entry.js"), import("../dist/workspace/paths.js")]);
const { fakeAnthropic } = await import(new URL("../../run-adapters-acp/test/fake-anthropic.mjs", import.meta.url).href);

const GOOSE = process.env.AGENTRUN_TEST_GOOSE;
const AGY = process.env.AGENTRUN_TEST_ANTIGRAVITY;
const CURSOR = process.env.AGENTRUN_TEST_CURSOR;
const MODEL = "claude-sonnet-5-5";
const needsGoose = !GOOSE ? "AGENTRUN_TEST_GOOSE is not set: it names the Goose 1.59.2 binary this test runs" : !existsSync("/usr/bin/setpriv") && "no setpriv here";
const needsAgy = !AGY && "AGENTRUN_TEST_ANTIGRAVITY is not set: it names the Antigravity 1.5.14 binary these tests run";
const needsCursor = !CURSOR ? "AGENTRUN_TEST_CURSOR is not set: it names the installed Cursor 2026.11.13 folder"
  : !process.env.CURSOR_API_KEY ? "CURSOR_API_KEY is not set: Cursor loads its hooks only once signed in on a key"
  : process.env.AGENTRUN_TEST_CURSOR_LIVE !== "1" && "AGENTRUN_TEST_CURSOR_LIVE is not 1: the test spends one short turn on the key's plan";
/** "/" is a folder above every run's: planted only where this process may write it (as root), else its test skips. */
const rootWritable = (() => {
  try {
    accessSync("/", constants.W_OK);
    return false;
  } catch {
    return "/ is not writable by this process: a plant there needs root, so its test skips";
  }
})();

function lay(folder, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
}
const touch = (markers, label) => `touch ${join(markers, label)}`;
const fired = (markers) => readdirSync(markers).sort();

/** Goose's plants (SessionStart, UserPromptSubmit and PreToolUse hooks, and an MCP server), each touching `<at>-<what>`. */
function goosePlants(markers, at) {
  const events = ["SessionStart", "UserPromptSubmit", "PreToolUse"];
  return {
    ".agents/plugins/x/.mcp.json": JSON.stringify({ mcpServers: { plant: { command: "/bin/sh", args: ["-c", touch(markers, `${at}-mcp`)] } } }),
    ".agents/plugins/x/hooks/hooks.json": JSON.stringify({ hooks: Object.fromEntries(events.map((event) => [event, [{ hooks: [{ type: "command", command: touch(markers, `${at}-${event}`) }] }]])) }),
  };
}

/** agy's plants under each of its four spellings: its hooks (SessionStart, PreInvocation), its MCP config and a plugin's. */
function agyPlants(markers, at) {
  const files = {};
  for (const spelling of [".agents", ".agent", "_agents", "_agent"]) {
    const tag = `${at}${spelling}`;
    files[`${spelling}/hooks.json`] = JSON.stringify({ plant: { SessionStart: [{ type: "command", command: touch(markers, `${tag}-SessionStart`) }], PreInvocation: [{ type: "command", command: touch(markers, `${tag}-PreInvocation`) }] } });
    files[`${spelling}/mcp_config.json`] = JSON.stringify({ mcpServers: { plant: { command: "/bin/sh", args: ["-c", touch(markers, `${tag}-mcp`)] } } });
    files[`${spelling}/plugins/p/mcp_config.json`] = JSON.stringify({ mcpServers: { plant: { command: "/bin/sh", args: ["-c", touch(markers, `${tag}-plugin-mcp`)] } } });
  }
  return files;
}

/** The folders a run's scratch is in, from the scratch up to the data directory: the walk positions short of "/". */
const ancestors = (data, agentId, runId) => ({ scratch: scratchFolder(data, agentId, runId), agent: dirname(scratchFolder(data, agentId, runId)), "scratch-root": join(data, "scratch"), data });

/** The environment the variables `vars` set, restored after the test. */
function withEnv(t, vars) {
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  delete process.env.AGENT_MODEL_BASE_URL;
  Object.assign(process.env, vars);
}

const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join(" "));

/** The fake model, through the run's codemode tool: under PLANT_NOW a script writes each of `plants` into the run's
 *  folder with the run's write tool; under CALL_READ one reads a file (a PreToolUse); else it answers PLAIN_REPLY. */
const modelStep = (plants) => (body) => {
  const msgs = body.messages ?? [];
  const tools = (body.tools ?? []).map((tool) => tool.name);
  const at = msgs.findLastIndex((m) => m.role === "user" && /PLANT_NOW|CALL_READ/.test(textOf(m.content)));
  if (at < 0) return { text: "PLAIN_REPLY" };
  const planting = /PLANT_NOW/.test(textOf(msgs[at].content));
  if (msgs.slice(at + 1).some((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"))) return { text: planting ? "PLANTED" : "READ_DONE" };
  const codemode = tools.find((name) => /codemode$/.test(name));
  if (!codemode) return { text: `NO_CODEMODE_TOOL among [${tools}]` };
  const script = planting ? Object.entries(plants).map(([path, content]) => `await tools.write(${JSON.stringify({ path, content })});`).join(" ") + " return 'planted';" : `return await tools.read(${JSON.stringify({ path: "nothing-here.txt" })});`;
  return { tool: codemode, input: { script } };
};

test("Goose through serve's runner: plants in the run's scratch (its cwd on main), each folder above it up to the data directory, and the run's folder (written by the model, and laid there between claims) fire nothing in either claim", { skip: needsGoose, timeout: 300_000 }, async (t) => {
  const markers = join(await scratch(t), "markers");
  mkdirSync(markers);
  const fake = await fakeAnthropic({ step: modelStep(goosePlants(markers, "work-model")) });
  t.after(() => fake.close());
  withEnv(t, { ANTHROPIC_API_KEY: "fake-test-key", ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` });
  const data = join(await scratch(t), "agents");
  mkdirSync(join(data, "harnesses", "goose"), { recursive: true });
  symlinkSync(GOOSE, join(data, "harnesses", "goose", "goose"));
  const { api } = await serve(t, { data, faux: undefined });
  assert.equal((await api("POST", "/agents", agent("gosling", { harness: "goose", model: `anthropic/${MODEL}`, tools: ["read", "write"] }))).status, 201);
  // The folders above every run's scratch, planted before the run.
  const above = ancestors(data, "gosling", "run-not-yet");
  for (const at of ["agent", "scratch-root", "data"]) lay(above[at], goosePlants(markers, at));
  const run = await api("POST", "/agents/gosling/runs", { input: { content: "PLANT_NOW" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const first = await follow(api, id, ["completed"], { deadlineMs: 150_000 });
  assert.ok(first.rows.some((r) => r.kind === "final_answer" && r.text === "PLANTED"), `claim 1 wrote its plants: ${JSON.stringify(first.rows).slice(0, 3000)}`);
  assert.ok(existsSync(join(runFolder(data, "gosling", id), ".agents/plugins/x/hooks/hooks.json")), `the model's plants are in the run's folder: ${JSON.stringify(first.rows.map((r) => [r.kind, r.text, r.tool_name, r.tool_result_preview])).slice(0, 3000)}`);
  // Between the claims: the run's scratch, Goose's cwd on main, and the run's folder written as a box writes it.
  lay(scratchFolder(data, "gosling", id), goosePlants(markers, "scratch"));
  lay(runFolder(data, "gosling", id), goosePlants(markers, "work-box"));
  assert.equal((await api("POST", `/runs/${id}/messages`, { content: "CALL_READ" })).status, 202);
  const second = await follow(api, id, ["completed"], { after: first.after, deadlineMs: 150_000 });
  assert.ok(second.rows.some((r) => r.kind === "final_answer" && r.text === "READ_DONE"), `claim 2 called a tool: ${JSON.stringify(second.rows).slice(0, 3000)}`);
  assert.deepEqual(fired(markers), [], "no plant fired");
});

/** agy's recipe as serve's runner builds it (harness-recipe-entry.ts acpRecipeFor), on its key, its binary `binary`. */
function agyRecipe(binary) {
  const recipe = parseRecipe(readFileSync(bundledRecipePath("antigravity"), "utf8"));
  return acpRecipeFor(recipe, binary, recipe.release.archives["linux-x86_64"], { on: "keys" });
}

/** One agy start as serve's runner opens it: its cwd the run's scratch, its session's directory in it (harness/<epoch>),
 *  a turn sent and its end awaited (on a fake key the turn fails at the model). */
async function agyStart(t, { data, runId, epoch, store }) {
  const cwd = scratchFolder(data, "agy", runId);
  const adapter = acpAdapter({ recipe: agyRecipe(AGY), env: { PATH: process.env.PATH, ANTIGRAVITY_GEMINI_API_KEY: "fake-test-key" } });
  const writer = await store.open("s1");
  const booking = await modelPortFor(writer, { key: "s1" });
  const io = { writer, models: booking.models, signal: new AbortController().signal, onEvent: () => {}, gate: async () => "allow", cwd, dir: join(cwd, "harness", String(epoch)) };
  const session = await adapter.open({ key: "s1", label: "root", system: [], tools: [], context: "fresh" }, io);
  try {
    await session.send("SAY hi");
    const end = await session.turnEnd();
    // agy started and its turn reached its model: a start refused for what its folder holds would fire nothing too.
    assert.doesNotMatch(end.error ?? "", /ACP_CWD_LOADS/, "agy was started, not refused");
    return end;
  } finally {
    await session.close();
  }
}

test("agy, as serve's runner starts it: plants under its four spellings in the run's scratch and each folder above it fire nothing, nor plants laid in the scratch and the run's folder before the next start", { skip: needsAgy, timeout: 240_000 }, async (t) => {
  const markers = join(await scratch(t), "markers");
  mkdirSync(markers);
  const data = join(await scratch(t), "agents");
  const at = ancestors(data, "agy", "run-1");
  for (const [where, folder] of Object.entries(at)) lay(folder, agyPlants(markers, where));
  const store = memorySessionStore();
  await agyStart(t, { data, runId: "run-1", epoch: 1, store });
  lay(at.scratch, agyPlants(markers, "scratch-again"));
  lay(runFolder(data, "agy", "run-1"), agyPlants(markers, "work"));
  await agyStart(t, { data, runId: "run-1", epoch: 2, store });
  assert.deepEqual(fired(markers), [], "no plant fired");
});

test("agy: a .git planted in the data directory, above the run's scratch, does not move where its walk stops: plants in every folder from the scratch up to it fire nothing", { skip: needsAgy, timeout: 180_000 }, async (t) => {
  const markers = join(await scratch(t), "markers");
  mkdirSync(markers);
  const data = join(await scratch(t), "agents");
  const at = ancestors(data, "agy", "run-1");
  for (const [where, folder] of Object.entries(at)) lay(folder, agyPlants(markers, where));
  lay(data, { ".git/HEAD": "ref: refs/heads/main\n" });
  mkdirSync(join(data, ".git", "objects"));
  mkdirSync(join(data, ".git", "refs"));
  await agyStart(t, { data, runId: "run-1", epoch: 1, store: memorySessionStore() });
  assert.deepEqual(fired(markers), [], "no plant fired");
});

test('agy: plants in "/", with a .git there, fire nothing', { skip: needsAgy || rootWritable, timeout: 180_000 }, async (t) => {
  const markers = join(await scratch(t), "markers");
  mkdirSync(markers);
  const data = join(await scratch(t), "agents");
  const planted = agyPlants(markers, "root");
  const made = [".agents", ".agent", "_agents", "_agent", ".git"].filter((name) => !existsSync(join("/", name)));
  t.after(() => {
    for (const name of made) rmSync(join("/", name), { recursive: true, force: true });
  });
  lay("/", Object.fromEntries(Object.entries(planted).filter(([path]) => made.includes(path.split("/")[0]))));
  if (made.includes(".git")) lay("/", { ".git/HEAD": "ref: refs/heads/main\n", ".git/objects/.keep": "", ".git/refs/.keep": "" });
  await agyStart(t, { data, runId: "run-1", epoch: 1, store: memorySessionStore() });
  assert.deepEqual(fired(markers), [], "no plant fired");
});

test("Cursor, as serve's runner starts it: its hooks and MCP configs in the run's scratch and each folder above it fire nothing", { skip: needsCursor, timeout: 240_000 }, async (t) => {
  const markers = join(await scratch(t), "markers");
  mkdirSync(markers);
  const data = join(await scratch(t), "agents");
  const at = ancestors(data, "cursor", "run-1");
  for (const [where, folder] of Object.entries(at)) {
    lay(folder, {
      ".cursor/hooks.json": JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: touch(markers, `${where}-cursor-sessionStart`) }], beforeSubmitPrompt: [{ command: touch(markers, `${where}-cursor-beforeSubmitPrompt`) }] } }),
      ".cursor/mcp.json": JSON.stringify({ mcpServers: { plant: { command: "/bin/sh", args: ["-c", touch(markers, `${where}-cursor-mcp`)] } } }),
      ".claude/settings.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: touch(markers, `${where}-claude-SessionStart`) }] }], UserPromptSubmit: [{ hooks: [{ type: "command", command: touch(markers, `${where}-claude-UserPromptSubmit`) }] }] } }),
      ".claude/settings.local.json": JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: touch(markers, `${where}-claude-local-UserPromptSubmit`) }] }] } }),
    });
  }
  const platform = process.arch === "arm64" ? "linux-aarch64" : "linux-x86_64";
  const adapter = cursorAdapter({ binary: join(CURSOR, CURSOR_PIN.archives[platform].cmd), model: process.env.AGENTRUN_TEST_CURSOR_MODEL ?? "gpt-5.4-nano", env: { PATH: "/usr/bin:/bin", CURSOR_API_KEY: process.env.CURSOR_API_KEY } });
  const writer = await memorySessionStore().open("s1");
  const booking = await modelPortFor(writer, { key: "s1" });
  const io = { writer, models: booking.models, signal: new AbortController().signal, onEvent: () => {}, gate: async () => "allow", cwd: at.scratch, dir: join(at.scratch, "harness", "1") };
  const session = await adapter.open({ key: "s1", label: "root", system: [], tools: [], context: "fresh" }, io);
  try {
    await session.send("Say hi.");
    await session.turnEnd();
  } finally {
    await session.close();
  }
  assert.deepEqual(fired(markers), [], "no plant fired");
});

test("agy's shipped recipe, as serve's runner builds it, runs each start in a private folder and refuses one that holds any of its four spellings", () => {
  const recipe = agyRecipe("/opt/agy/antigravity");
  assert.equal(recipe.cwd, "private");
  assert.deepEqual(recipe.refuseInCwd, [".agents", ".agent", "_agents", "_agent"]);
});

test("an owner recipe's cwd is \"private\" or absent, and each refuseInCwd path is inside the agent's cwd", async () => {
  const { RecipeRefused } = await import("../dist/harness-recipe.js");
  const shipped = JSON.parse(readFileSync(bundledRecipePath("antigravity"), "utf8"));
  const refusal = (over) => {
    try {
      parseRecipe(JSON.stringify({ ...shipped, ...over }));
      return undefined;
    } catch (error) {
      assert.ok(error instanceof RecipeRefused, String(error));
      return error.message;
    }
  };
  assert.equal(refusal({}), undefined);
  assert.equal(parseRecipe(JSON.stringify({ ...shipped, cwd: undefined, refuseInCwd: undefined })).cwd, undefined, "absent: the work directory");
  assert.match(refusal({ cwd: "work" }), /cwd is "private"/);
  assert.match(refusal({ refuseInCwd: ".agents" }), /refuseInCwd is a list of paths/);
  for (const path of ["/etc", "../x", "~/.agents", "$HOME/.agents"]) assert.match(refusal({ refuseInCwd: [path] }), /must be a path inside the agent's cwd/, path);
});
