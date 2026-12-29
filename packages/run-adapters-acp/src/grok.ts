// Grok Build as an AgentRun harness: its recipe (recipes/grok.json), loaded and typed, and the adapter a host builds from
// it on a pinned install (grok-install.ts). Written for AgentRun.
//
// What the recipe holds was measured on Grok Build 2.0.25 over ACP, behind a recording Messages origin:
//  - `grok agent stdio` in a private HOME (its config and sessions in `~/.grok`), on a model table of its own written at
//    each start (`.grok/config.toml`): the run's model on Anthropic's Messages API, its base and key read from the
//    proxy's variables (GROK_PROXY_ENV), never the recipe's; its own update check and remote control off, and every other
//    request it would send through HTTP(S)_PROXY to a dead loopback port, loopback exempt;
//  - the recipe's agent file (its `files`), chosen by GROK_AGENT, keeps its model's tools to GetMcpTools and
//    CallMcpTool (Grok's `search_tool` and `use_tool`), and Grok's registry with them: a call of any other tool is "not
//    found" and nothing runs. The proxy refuses a request that offers another tool besides (grok-proxy.ts), and checks
//    every call an answer holds. GROK_WORKFLOWS=0 keeps its workflows and their Deno off;
//  - its runtime, installed read-only (GROK_AGENT_HOST_RUNTIME_DIR), so no start unpacks one; the pinned binary and the
//    runtime are checked before each start, and a runtime the start could write is refused;
//  - the programs it starts itself (grokHelpers): a TLS probe at its start, and its agent host (the process that sends
//    every model request) under a supervisor shell that calls setsid, with a watchdog beside it; git, to read the work
//    folder. Anything else below it ends the run (ownTools "refused"). The agent host listens on a socket in a folder of
//    the start's own (grokProxy), wherever the host would have Grok put it;
//  - its sessions in `.grok/agent-host/sessions`, mirrored so another runner's Grok loads them, each given
//    first the work folder of the start that does, and our agent (grok-folder.ts): Grok goes by what it saved, whatever
//    session/load and GROK_AGENT say; MCP over http, its calls tied to its permission asks by their title;
//  - one name for our MCP server across a run's starts (mcpConfigs, server-name.ts): Grok names the server to its model
//    once, in the session's first message, and a resumed session's model goes on calling it by that name.
import { constants, readFileSync, realpathSync, statSync } from "node:fs";
import { access } from "node:fs/promises";
import { createHash } from "node:crypto";
import { delimiter, join, resolve } from "node:path";
import type { AgentAdapter } from "@parcha/agentrun-kernel";
import { acpAdapter, type AcpAdapterOptions } from "./adapter.js";
import { GROK_PIN, grokFacts, type GrokRelease } from "./grok-facts.js";
import { checkGrokRuntime } from "./grok-install.js";
import { recipeFile } from "./goose.js";
import type { AcpHelper } from "./host/own-helpers.js";
import { childrenTold, ownProcesses } from "./host/own-processes.js";
import { placeGrokSessions } from "./host/grok-folder.js";
import { GROK_PROXY_ENV, grokProxy, type GrokProxyOptions } from "./host/grok-proxy.js";
import { ACP_CODES } from "./facts.js";
import { AcpBinaryRefused, acpPlatform, unpinned, verifyPinnedBinary, verifyPinnedBinaryAsync } from "./pinned-binary.js";
import { recipeProblems, type AcpRecipe } from "./recipe.js";

/** The variables grok.ts and the proxy set: the recipe file never names them. */
const SET_ELSEWHERE: ReadonlySet<string> = new Set([...Object.values(GROK_PROXY_ENV), "GROK_AGENT_HOST_RUNTIME_DIR", "GROK_HOME", "GROK_FOLDER_TRUST"]);
/** The model table's name in Grok's config: its agent host is started with it (`--model-id`). */
const MODEL_KEY = "agentrun";
/** A model name as a gateway gives one: printable ASCII but `"`, `\` (TOML's) and `$` (Grok expands a variable there). */
const MODEL_NAME = /^[!#%-[\]-~]{1,200}$/;
/** The `-c` settings Grok's agent host runs git with, as recorded. */
const SAFE_GIT = ["safe.bareRepository=explicit", "core.fsmonitor=", "core.hooksPath=/dev/null", "core.attributesFile=/dev/null", "submodule.recurse=false", "fetch.recurseSubmodules=false", "diff.submodule=short", "status.submoduleSummary=false", "log.showSignature=false", "log.diffMerges=separate", "gpg.openpgp.program=/dev/null", "gpg.x509.program=/dev/null", "gpg.ssh.program=/dev/null"].flatMap((c) => ["-c", c]);
/** The config Grok's agent host hands that git in its environment besides, as recorded: a loader variable Grok itself is
 *  not started with, so the helper names its exact value. */
const SAFE_GIT_ENV = { GIT_CONFIG_PARAMETERS: "'safe.bareRepository=explicit' 'core.fsmonitor=' 'core.hooksPath=/dev/null' 'core.attributesFile=/dev/null' 'core.quotePath=false'" };

/** `name` as a shell's `command -p` finds it (the default PATH), or as `path` does: the first executable file there. */
function which(name: string, path: string = "/usr/bin:/bin"): string {
  for (const dir of path.split(delimiter)) {
    const at = join(dir || ".", name);
    try {
      const file = statSync(at);
      if (dir.startsWith("/") && file.isFile() && file.mode & 0o111) return at;
    } catch {
      /* not here */
    }
  }
  return `/usr/bin/${name}`;
}

/** The programs Grok 2.0.25 starts itself, as the process watch takes them (own-helpers.ts): `rt` is its runtime folder
 *  (`<GROK_AGENT_HOST_RUNTIME_DIR>/<hash>`), `scripts` the supervisor's and watchdog's sha256s. Each was recorded with
 *  its exact arguments: its paths are under the start's HOME or the runtime, its ids Grok's pid or a number. */
export function grokHelpers(rt: string, scripts: { supervisor: string; watchdog: string } = GROK_PIN.scripts, path: string = process.env.PATH ?? ""): AcpHelper[] {
  const node = `${rt}/node/bin/node`;
  const host = "{home}/.grok/agent-host";
  // The recipe's proxy variables (a dead port) add Node's own proxy flags to every Node Grok starts.
  const flags = ["--use-system-ca", "--max-semi-space-size=8", "--heap-growing-percent=50", "--use-env-proxy", "--disable-warning=UNDICI-EHPA"];
  const [sh, env, cat, sleep, rm, git] = ["/bin/sh", which("env"), which("cat"), which("sleep"), which("rm"), which("git", path)];
  // The agent host listens on the socket the proxy names for the start (grokProxy), never where Grok would put it itself
  // (HOME, /run/user/<uid> or /tmp/grok-<uid>, as the host has them) nor on another start's: the supervisor's family.
  // Grok names the settings file beside it by the socket's name, a digest of its path and Grok's pid.
  const socket = `{env:${GROK_PROXY_ENV.socket}}`;
  const settings = `${host}/daemon-{hex:16}-{agent}.remote-settings.json`;
  return [
    { name: "tls-probe", parent: "agent", program: node, argv: [node, ...flags, "-e", "require('tls').createSecureContext()"] },
    // With a proxy in its environment, Grok first asks its Node whether it takes --use-env-proxy.
    { name: "proxy-probe", parent: "agent", program: node, argv: [node, "--use-env-proxy", "--disable-warning=UNDICI-EHPA", "-e", "require('http'); require('https')"] },
    { name: "git-head", parent: "agent", program: git, argv: ["git", "--no-optional-locks", "rev-parse", "--revs-only", "HEAD", "--symbolic-full-name", "HEAD"] },
    { name: "supervisor", parent: "agent", program: sh, argv: [sh, "-c", { sha256: scripts.supervisor }, "grok-agent-host-supervisor", socket, settings, "99", "1", { rest: "agent-host" }] },
    { name: "agent-host", parent: "supervisor", program: node, argv: [node, ...flags, "--disable-sigusr1", `${rt}/host-dist/bin/xai-grok-agent-host.cjs`, "--listen", `unix://${socket}`, "--blobs-dir", host, "--stop-on-stdin-close", "--local-loop", "--model-id", MODEL_KEY, "--admission", "local", "--output-cut-off", "fail", "--grok-host-server", "/proc/{agent}/exe", "--grok-host-server-addon", `${rt}/grok-host-server.node`, "--grok-client-hooks"] },
    // The watchdog is `env -i ... /bin/sh -c <script>`: env, then the shell it execs in the same process.
    { name: "watchdog-env", parent: "supervisor", program: env, argv: ["env", "-i", `socket=${socket}`, `remove_after_exit=${settings}`, "stop_bound=99", "child={int}", "group={int}", "/bin/sh", "-c", { sha256: scripts.watchdog }] },
    { name: "watchdog", parent: "supervisor", program: sh, argv: [sh, "-c", { sha256: scripts.watchdog }] },
    { name: "watchdog-wait", parent: "watchdog", program: cat, argv: ["cat"] },
    { name: "watchdog-bound", parent: "watchdog", program: sleep, argv: ["sleep", "99"] },
    { name: "watchdog-clean", parent: "watchdog", program: rm, argv: ["rm", "-f", "--", socket, settings] },
    { name: "supervisor-clean", parent: "supervisor", program: rm, argv: ["rm", "-f", "--", socket, settings] },
    { name: "supervisor-sweep", parent: "supervisor", program: sleep, argv: ["sleep", "0.02"] },
    { name: "git-top", parent: "agent-host", program: git, argv: ["git", ...SAFE_GIT, "rev-parse", "--show-toplevel"], env: SAFE_GIT_ENV },
    // Asked once a session, before the first file the agent host writes for itself: a tool list its model asked for that
    // is over 12,000 bytes. It reads one setting of a work folder that is empty at each start, and runs nothing.
    { name: "git-origin", parent: "agent-host", program: git, argv: ["git", "-C", "{work}", "remote", "get-url", "origin"] },
  ];
}

/** Grok's `.grok/config.toml` for a run on `model`: one model table on the proxy's Messages API, its update off. */
export function grokConfig(model: string, contextWindow: number): string {
  return [
    "[cli]", "auto_update = false", "",
    "[models]", `default = "${MODEL_KEY}"`, "",
    `[model.${MODEL_KEY}]`, `model = "${model}"`, 'name = "AgentRun"',
    `base_url = "\${${GROK_PROXY_ENV.url}}"`, `env_key = "${GROK_PROXY_ENV.key}"`, 'api_backend = "messages"', `context_window = ${contextWindow}`, "",
  ].join("\n");
}

export interface GrokRecipeOptions {
  /** The grok binary, absolute: one that met its pin. */
  command: string;
  /** The installed runtime's folder (`<install>/runtime`), as GROK_AGENT_HOST_RUNTIME_DIR names it. */
  runtime: string;
  /** The run's model, as the gateway names it. */
  model: string;
  /** The model's context window in tokens. Default 200 000. */
  contextWindow?: number;
  /** The pinned release the runtime is: its runtime folder's name. Default this platform's in GROK_PIN. */
  release?: GrokRelease;
  /** The PATH Grok is started with: its git is the first there. Default this process's. */
  path?: string;
}

/** Grok Build's recipe for one run: its file, with the binary, the runtime, the run's model table and its helpers. Refused
 *  when it could not run. */
export function grokRecipe(options: GrokRecipeOptions): AcpRecipe {
  if (!MODEL_NAME.test(options.model)) throw new Error(`acp: ${JSON.stringify(String(options.model).slice(0, 80))} is not a model name Grok Build's config can hold`);
  const release = options.release ?? GROK_PIN.releases[acpPlatform() ?? "linux-x86_64"];
  if (!release?.runtime) throw unpinned("Grok Build", GROK_PIN.version);
  const file = recipeFile("grok");
  const named = Object.keys(file.env ?? {}).filter((name) => SET_ELSEWHERE.has(name));
  if (named.length) throw new Error(`acp: the grok recipe file names ${named.join(", ")}, which grok.ts and the proxy set`);
  if (file.ownTools !== "refused" || file.work !== "fresh") throw new Error('acp: the grok recipe file must refuse Grok\'s own tools (ownTools "refused") and start it in a fresh folder (work "fresh")');
  const runtime = resolve(options.runtime);
  const recipe: AcpRecipe = {
    ...file,
    command: options.command,
    // Folder trust on, over any config.toml (only an administrator's requirements.toml outranks the variable): the work
    // folder is never trusted (not HOME, not a root, no `--trust`, no grant in a HOME emptied at each start), so its
    // `.grok/` (MCP servers, hooks, agents, plugins) and `AGENTS.md` load nothing.
    env: { ...file.env, GROK_AGENT_HOST_RUNTIME_DIR: runtime, GROK_FOLDER_TRUST: "1" },
    files: { ...file.files, ".grok/config.toml": grokConfig(options.model, options.contextWindow ?? 200_000) },
    helpers: grokHelpers(join(runtime, release.runtime.hash), GROK_PIN.scripts, options.path),
  };
  const problems = recipeProblems(recipe);
  if (problems.length) throw new Error(`acp: the grok recipe cannot run: ${problems.join("; ")}`);
  return recipe;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** Grok's agent host, the process that sends its model requests, once it shows below the agent at `pid`: the runtime's
 *  Node on its program, started by the supervisor `script` runs, which Grok started. Undefined once Grok is gone, or
 *  after `waitMs`. */
export async function grokAgentHost(pid: number, rt: string, script: string, waitMs = 120_000): Promise<number | undefined> {
  const node = realpathSync(`${rt}/node/bin/node`);
  const program = `${rt}/host-dist/bin/xai-grok-agent-host.cjs`;
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    let below;
    try {
      readFileSync(`/proc/${pid}/stat`);
      below = ownProcesses(pid);
    } catch {
      return undefined;
    }
    const supervisors = new Set(below.filter((p) => p.parent === pid && p.argv[2] !== undefined && sha256(p.argv[2]) === script).map((p) => p.pid));
    const host = below.find((p) => supervisors.has(p.parent) && !p.pending && p.exe === node && p.argv.includes(program));
    if (host) return host.pid;
    await new Promise((done) => setTimeout(done, 50));
  }
  return undefined;
}

export interface GrokAdapterOptions extends Omit<AcpAdapterOptions, "recipe" | "proxy" | "beforeStart" | "resultMaxBytes" | "turnShare">, Omit<GrokProxyOptions, "log" | "caller"> {
  /** The grok binary, absolute. Its sha256 is checked when the adapter is made and again before every start of a Grok
   *  process, and it is never run for the check. */
  binary: string;
  /** The installed runtime's folder (`<install>/runtime`): checked against the pin before every start. */
  runtime: string;
  contextWindow?: number;
}

/** Refuses a runtime folder this process can write. Grok gives its agent host Node's compile cache whenever it can write
 *  that folder (`--require <rt>/node-compile-cache.cjs`, the cache in `<rt>/node-compile-cache`), as root can through
 *  its 0555, and no variable turns that off: the helper list never takes that agent host, a cache one start wrote would
 *  run in the next, and the runtime would no longer meet its pin. */
async function refuseWritable(rt: string): Promise<void> {
  const writable = await access(rt, constants.W_OK).then(() => true, () => false);
  if (writable) throw new AcpBinaryRefused(ACP_CODES.binaryMismatch, `Grok Build's runtime at ${rt} can be written by this process, and Grok would write its compile cache there: start Grok as a user that cannot write it, or mount it read-only`);
}

/** Grok Build as a harness adapter (id `grok`): its pinned binary and runtime checked, its recipe for the run's model,
 *  and a Messages model proxy of its own for each Grok process, on the session's booking, admitting its agent host. */
export function grokAdapter(options: GrokAdapterOptions): AgentAdapter {
  const { binary, runtime, contextWindow, model, provider, price, maxOutputTokens, stepFailingMs, fetch, ...rest } = options;
  const release = GROK_PIN.releases[acpPlatform() ?? "linux-x86_64"];
  if (!release?.runtime || !acpPlatform()) throw unpinned("Grok Build", GROK_PIN.version);
  verifyPinnedBinary(binary, release.sha256);
  const recipe = grokRecipe({ command: binary, runtime, model, release, ...(contextWindow ? { contextWindow } : {}), ...(rest.env ? { path: rest.env.PATH ?? "" } : {}) });
  const rt = join(resolve(runtime), release.runtime.hash);
  return acpAdapter({
    ...rest,
    ...(contextWindow ? { contextWindow } : {}),
    resultMaxBytes: grokFacts.resultMaxBytes,
    turnShare: false,
    recipe,
    // Checked again before each process starts: a binary or a runtime file replaced since never runs unchecked.
    beforeStart: async (command, start) => {
      if (!childrenTold()) throw new Error("acp: this host's /proc does not tell a process's children, so Grok Build's agent host cannot be told from another process: Grok is not started");
      await verifyPinnedBinaryAsync(command, release.sha256);
      await checkGrokRuntime(rt, release);
      await refuseWritable(rt);
      await placeGrokSessions(start.home, start.work, recipe.env!.GROK_AGENT!, start.signal);
    },
    proxy: grokProxy({ model, provider, ...(price ? { price } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}), ...(stepFailingMs === undefined ? {} : { stepFailingMs }), ...(fetch ? { fetch } : {}), ...(rest.log ? { log: rest.log } : {}), caller: (pid) => grokAgentHost(pid, rt, GROK_PIN.scripts.supervisor) }),
  });
}
