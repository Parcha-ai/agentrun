// Shared fixtures for installing, checking and running recipes with a stand-in ACP agent.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratch } from "./support.mjs";
import { zipOf } from "./fixtures/zip-of.mjs";
import { archivePlatform } from "../dist/harness-archive.js";
import { installRecipe, loadRecipe } from "../dist/harness-recipe.js";

export const { fakeAnthropic } = await import(new URL("../../run-adapters-acp/test/fake-anthropic.mjs", import.meta.url).href);

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const AGENT = new URL("./fixtures/model-acp-agent.mjs", import.meta.url).pathname;
export const PLATFORM = archivePlatform();
export const URL_OF = "https://releases.example.invalid/model-agent-1.0.0.tar.bz2";
export const MODEL = "anthropic/claude-haiku-4-5";
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const linux = process.platform === "linux" ? false : "the agent's environment and its kill are read from /proc";

/** A release of the stand-in agent: `./agent`, a script that runs it, packed in a .tar.bz2 (or a .tar.gz or a .zip: `pack`
 *  "gz" or "zip"). `extra` changes its bytes; `sidecar`, the text of a second executable beside it (`./sidecar`), as
 *  Antigravity's server ships its own beside it. */
export async function release(t, extra = "", pack = "bz2", { sidecar } = {}) {
  const dir = await scratch(t);
  const tree = join(dir, "tree");
  mkdirSync(tree);
  const body = `#!/bin/sh\n${extra}exec '${process.execPath}' '${AGENT}' "$@"\n`;
  const files = { agent: body, ...(sidecar === undefined ? {} : { sidecar }) };
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(tree, name), text);
    chmodSync(join(tree, name), 0o755);
  }
  let bytes;
  if (pack === "zip") bytes = zipOf(Object.entries(files).map(([name, text]) => ({ name, bytes: Buffer.from(text), mode: 0o755 })));
  else {
    const archive = join(dir, `agent.tar.${pack}`);
    const packed = spawnSync("tar", [pack === "gz" ? "-czf" : "-cjf", archive, "-C", tree, ...Object.keys(files).map((name) => `./${name}`)], { encoding: "utf8" });
    assert.equal(packed.status, 0, packed.stderr);
    bytes = readFileSync(archive);
  }
  const { treeDigest } = await import("@parcha/agentrun-harness-acp");
  return { bytes, tree, archiveSha: sha256(bytes), treeSha: await treeDigest(tree) };
}

/** The allowFile in Goose's form, which the stand-in reads where Goose does: it runs the tools named there unasked. */
const ALLOW_FILE = { path: ".config/goose/permission.yaml", form: "goose-permission" };

/** A recipe for the stand-in agent, `over` merged over it. */
export const recipeOf = (archiveSha = "0".repeat(64), over = {}) => ({
  id: "model-agent",
  label: "Model Agent",
  release: { registry: "model-agent", version: "1.0.0", archives: { [PLATFORM]: { url: URL_OF, format: "tar.bz2", sha256: archiveSha, cmd: "./agent" } } },
  env: { MODEL_AGENT_MODE: "good" },
  model: { billing: "proxy", wire: "anthropic-messages", env: "MODEL_AGENT_MODEL" },
  files: { ".config/model-agent/settings.json": "{\"telemetry\": false}\n" },
  state: [".model-agent/sessions"],
  declares: { load: true, mcp: "http" },
  allowFile: ALLOW_FILE,
  ...over,
});

/** The recipe written to a file of its own. */
export async function recipeFile(t, recipe) {
  const file = join(await scratch(t), "recipe.json");
  writeFileSync(file, `${JSON.stringify(recipe, null, 2)}\n`);
  return file;
}

/** A fetch that serves `bytes` at the recipe's URL, each request counted. */
export const servedFetch = (bytes, asked = []) => async (url) => (asked.push(String(url)), String(url) === URL_OF ? new Response(bytes, { status: 200 }) : new Response("no", { status: 404 }));

/** The environment the CLI runs in: the scripted origin's, no other key. */
export function cliEnv(extra = {}) {
  const env = { ...process.env, AGENTRUN_TELEMETRY: "0" };
  for (const name of Object.keys(env)) if (/_API_KEY$|_TOKEN$|^AGENT_MODEL|^ANTHROPIC_|^OPENAI_|^OPENROUTER_/.test(name)) delete env[name];
  return { ...env, ...extra };
}

// A thread can disappear between any two reads. Keep whichever fields are available.
function threadDetails(pid) {
  if (process.platform !== "linux") return [];
  const task = `/proc/${pid}/task`;
  let ids;
  try {
    ids = readdirSync(task);
  } catch {
    return [];
  }
  return ids.map((id) => {
    function read(file) {
      try {
        return readFileSync(join(task, id, file), "utf8").trim();
      } catch {
        return undefined;
      }
    }
    const comm = read("comm");
    const state = read("status")?.match(/^State:\s*(.+)$/m)?.[1];
    const wchan = read("wchan");
    return [`thread ${id}`, comm && `comm=${comm}`, state && `state=${state}`, wchan && `wchan=${wchan}`].filter(Boolean).join(" ");
  });
}

/** `agentrun-serve <args>`, run to its end: status and output. A child still running after `boundMs` is killed and
 *  resolves with `stalled` set and its output so far, so one stall fails its own assertion instead of the test's timeout. */
export function cli(args, env = cliEnv(), boundMs = 60_000, report) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let diagnostics;
    const bound = setTimeout(() => {
      diagnostics = [`stdout: ${stdout.slice(0, 500) || "(empty)"}`, ...threadDetails(child.pid)];
      if (report) diagnostics.push(`report: ${existsSync(report) ? "present" : "absent"}`);
      child.kill("SIGKILL");
    }, boundMs);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (status) => {
      clearTimeout(bound);
      const stalled = diagnostics !== undefined;
      resolve({ status, stdout, stderr: stalled ? `stalled past ${boundMs} ms: ${args.join(" ")}\n${stderr}\n${diagnostics.join("\n")}` : stderr, stalled });
    });
  });
}

/** The check of `file` on `data`, its report read back (`written`: the file as it is on disk). */
export async function check(t, file, data, env = cliEnv(), extra = []) {
  const report = join(await scratch(t), "report.json");
  const run = await cli(["check-harness", "--recipe", file, "--data", data, "--model", MODEL, "--report", report, ...extra], env, undefined, report);
  const written = existsSync(report) ? readFileSync(report, "utf8") : undefined;
  return { ...run, written, report: written === undefined ? undefined : JSON.parse(written) };
}

/** The stand-in agent installed from `recipe` (or `recipe(origin)`) into a fresh data directory, and a scripted origin
 *  for its model (`step`'s answers, checkStep's by default). */
export async function installed(t, recipe, step = checkStep, extra = "") {
  const origin = await fakeAnthropic({ step });
  t.after(() => origin.close());
  if (typeof recipe === "function") recipe = recipe(origin);
  const data = join(await scratch(t), "agents");
  const built = await release(t, extra);
  const file = await recipeFile(t, { ...recipe, release: { ...recipe.release, archives: { [PLATFORM]: { ...recipe.release.archives[PLATFORM], sha256: built.archiveSha } } } });
  await installRecipe(loadRecipe(file).recipe, file, data, { fetch: servedFetch(built.bytes) });
  return { data, file, origin, env: cliEnv({ ANTHROPIC_BASE_URL: origin.url, ANTHROPIC_API_KEY: "fake-test-key" }) };
}

/** The scripted model for the check's turns: it calls the tool a prompt names, with the text the prompt gives, and
 *  answers a tool's result with it. */
export function checkStep(body) {
  const last = body.messages.at(-1);
  const tools = (body.tools ?? []).map((tool) => tool.name);
  const results = Array.isArray(last?.content) ? last.content.filter((b) => b.type === "tool_result") : [];
  if (results.length) return { text: `RESULT ${JSON.stringify(results[0].content).slice(0, 80)}` };
  const prompt = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
  // The last ask in the prompt: a restarted agent's prompt holds the conversation's note before it.
  const use = [...prompt.matchAll(/Use the (check_\w+) tool once, with the text argument set to (\w+)(?: and the path argument set to (\w+\.\w+))?/g)].at(-1);
  if (use) {
    const tool = tools.find((name) => name.endsWith(use[1]));
    return tool ? { tool, input: { text: use[2], ...(use[3] ? { path: use[3] } : {}) } } : { text: `NO ${use[1]} among ${tools}` };
  }
  return { text: "ready" };
}

/** A plan-billed recipe for the stand-in agent on `origin` as its vendor, `over` merged over its model. */
export const planOn = (origin, { env = {}, model = {}, ...over } = {}) => {
  const vendor = new URL(origin.url).host;
  return recipeOf(undefined, { keys: ["MODEL_AGENT_API_KEY"], env: { MODEL_AGENT_MODE: "plan", MODEL_AGENT_VENDOR: vendor, MODEL_AGENT_MODEL: "vendor-model", ...env }, model: { billing: "plan", maxTurns: 8, maxToolCalls: 8, hosts: [vendor], ...model }, ...over });
};

/** The code Google's page shows the person, which they paste into the agent: never a real one. The agent keeps
 *  `signed-<code>` as its sign-in. */
const CODE = "Qz7Wv9Lm2Np4Rs6Tx8Yb3Kc5Hd";
export const TOKEN = `signed-${CODE}`;
/** The key saved for this harness alone, and the server's own under the name the agent reads (GEMINI_API_KEY): fakes. */
export const SAVED_KEY = "fake-harness-gemini-key";
export const SERVER_KEY = "fake-server-gemini-key";
export const SIGN_IN_HOME = (data) => join(data, "harnesses", "model-agent.sign-in");
/** The stand-in's sign-in as agy's is (`agy acp --login --gemini-dir DIR`): its own flag, and the flag naming its folder. */
export const SIGN_IN = { args: ["--login"], homeArg: "--model-agent-dir" };
/** A plan-billed recipe for the stand-in agent as Antigravity's is: a key saved for it alone and handed as GEMINI_API_KEY
 *  (keyMethod), the route its check, a schedule and a shared server take, and its owner's own sign-in beside it (signIn). */
export const signingIn = (origin, { env = {} } = {}) => {
  const { keys: _, ...recipe } = planOn(origin, { env: { MODEL_AGENT_AUTH: "1", MODEL_AGENT_READS: "GEMINI_API_KEY", ...env } });
  return { ...recipe, keys: [{ name: "MODEL_AGENT_GEMINI_API_KEY", env: "GEMINI_API_KEY" }], keyMethod: "model-agent-api-key", signIn: SIGN_IN };
};

/** `agentrun-serve sign-in-harness` on `file` and `data`, the test as the person at its terminal: the agent prints the
 *  address to open there, and once it asks for the code the person types `code` and presses Enter. */
export function signIn(file, data, { env = cliEnv(), code = CODE } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "sign-in-harness", "--recipe", file, "--data", data], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let typed = false;
    child.stdout.on("data", (c) => {
      stdout += c;
      if (!typed && /paste the authorization code/.test(stdout)) {
        typed = true;
        child.stdin.end(`${code}\n`);
      }
    });
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** The note a passing check writes (harness-recipe.ts writeChecked), written here for the install as it now is. */
export async function noteChecked(data, file) {
  const { recipeInstall, writeChecked } = await import("../dist/harness-recipe.js");
  const { recipe, sha256: recipeSha } = loadRecipe(file);
  writeChecked(data, recipe.id, { recipe: recipeSha, tree: recipeInstall(data, recipe, file, process.env, PLATFORM).tree.sha256, platform: PLATFORM });
}
