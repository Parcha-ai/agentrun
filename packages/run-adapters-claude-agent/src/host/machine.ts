// The local session machine, written for AgentRun: where a session's Claude Agent CLI runs when the host runs it on its
// own box (an operator's machine, or a sandbox box the host runs in). Nothing here assumes where that is:
//  - the session gets private directories under its own directory (home, config, tmp, cache; mode 0700). Its working
//    directory is the host's workspace when the host names one (`cwd`), where the host's file tools write, and otherwise
//    an empty one of its own (`work`). The CLI keeps nothing there: its state is in the private directories;
//  - a child's environment is an allowlist: PATH, LANG and TZ from this process, plus what the harness names (its
//    homes, and the per-session proxy key). Nothing else is inherited, so no provider key, token, sign-in or another
//    session's state reaches it;
//  - each child runs in its own process group, which kill() and close() end whole, and dies with this process: started
//    with a watch on its parent (./host's parentWatched, inside the host's confinement), so a host that is SIGKILLed,
//    and runs no close, leaves no CLI behind;
//  - the model proxy (@parcha/agentrun-kernel/host, with the Anthropic policy) starts with the machine and stops with it,
//    and checks that the session's key comes from a process this machine started, not from one of its children;
//    a machine whose CLI runs on a person's own login (login.ts) has none;
//  - with `egress`, a login's CLI runs in the network-only jail and reaches its provider alone, through a forwarder that
//    starts and stops with the machine (egress.ts).
import { spawn as spawnChild, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { constants } from "node:os";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { parentWatched, peerModeOf, watchedEnv, watchedProcessOf, startModelProxy, type ModelProxyHooks, type ModelProxyOptions, type ParentWatch, type ProxyRequest } from "@parcha/agentrun-kernel/host";
import { EgressRefused, type Forwarder, jailRefused, type LoginEgress, startForwarder } from "./egress.js";
import type { AcquireMachine, CacheDir, KillSignal, MachineSpawn, SessionMachine, SessionProcess } from "./process.js";
import { brandMachine } from "./process.js";
import { anthropicPolicy, type AnthropicPolicyOptions, CLAUDE_REFUSAL_CREDIT_BETA, withWebSearches } from "./policy.js";

/** The variables a child takes from this process, when they are set. */
export const INHERITED_ENV = Object.freeze(["PATH", "LANG", "TZ"] as const);
const DIRS: readonly CacheDir[] = ["home", "config", "tmp", "cache"];
const STDERR_TAIL = 8 * 1024;

/** A command and its arguments, as the machine starts it. */
export interface ChildCommand {
  command: string;
  args: string[];
}

/** The host's confinement of a child: the same command and arguments, started under the host's own (a
 *  `setpriv --no-new-privs` prefix, say). It may only add in front: what it returns must end with the command and its
 *  arguments unchanged, and it never sees or changes the child's environment. The prefix must exec the child in place
 *  (as setpriv does): a wrapper that forks and stays as the child's parent defeats the parent watch, since the death
 *  signal then follows the wrapper, not this process. */
export type ConfineChild = (child: Readonly<ChildCommand>) => ChildCommand;

export interface LocalMachineOptions {
  /** The session's own directory. The machine makes its private directories in it. */
  dir: string;
  /** The CLI's working directory: the host's workspace (absolute), where its file tools confine. Default `<dir>/work`. */
  cwd?: string;
  /** Start every child of the session (the CLI) under the host's confinement. */
  confine?: ConfineChild;
  /** How a child is tied to this process (default what the machine supports; tests force the shim). */
  parentWatch?: ParentWatch;
  /** The model proxy: the runner's hooks, the provider's price, and the session's tools and limits. None when the CLI
   *  runs on a person's own login (login.ts): the machine then starts no proxy, and holds no model URL or key. */
  proxy?: {
    hooks: ModelProxyHooks;
    /** The session's turn budget (ResultBudget.turn), which the proxy opens with each answer's facts. */
    turn?: ModelProxyOptions["turn"];
    /** Its sub-agents' own (ChildTurns). */
    childTurns?: ModelProxyOptions["childTurns"];
    tools: readonly string[];
    /** The CLI's own tools the session has (`Skill`, with skills; `WebSearch`), offered beside its tools. */
    builtins?: readonly string[];
    /** Admit Anthropic's web search server tool, the one the CLI's WebSearch asks for. */
    webSearch?: boolean;
    /** The input a request carrying it may read in beyond its body, for its input bound (anthropicPolicy). */
    webSearchAllowance?: number;
    /** The CLI's own tool search is on: its beta, its tools and its tool references pass (anthropicPolicy). */
    toolSearch?: boolean;
    /** The CLI runs its own sub-agents, whose requests name them (anthropicPolicy). */
    subagents?: boolean;
    /** The day of the run's clock, when the host set it: the CLI's date lines say it (anthropicPolicy `day`). */
    day?: () => string;
    /** How the CLI's requests for a summary are told from the turn's own (anthropicPolicy `summary`). */
    summary?: AnthropicPolicyOptions["summary"];
    /** The tokens' price; each web search a response reports is added to it (`withWebSearches`). */
    price?: ModelProxyOptions["price"];
    maxOutputTokens?: number;
    auth?: AnthropicPolicyOptions["auth"];
    /** Headers the host adds to every forwarded request (a gateway's spend tags). */
    headers?: ModelProxyOptions["headers"];
    gateway?: ModelProxyOptions["gateway"];
    log?: ModelProxyOptions["log"];
    fetch?: typeof fetch;
    /** How long the provider may send nothing on a request before the proxy stops it (ModelProxyOptions.stallMs). */
    stallMs?: number;
  };
  /** Hold the CLI's network to its provider (egress.ts). Only without `proxy`: on a login, the CLI calls its provider itself. */
  egress?: LoginEgress;
  log?: (message: string, detail?: Record<string, unknown>) => void;
  /** For tests: the process environment the allowlist reads. Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}

/** The child's environment: the allowlist from `from`, then what the caller names. */
export function childEnv(from: Readonly<Record<string, string | undefined>>, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of INHERITED_ENV) {
    const value = from[name];
    if (typeof value === "string") env[name] = value;
  }
  return { ...env, ...extra };
}

/** A machine's child: started detached (its own process group), with the allowlisted environment. */
export interface MachineChild extends SessionProcess {
  readonly child: ChildProcess;
}

/** The command `confine` makes of `child`, refused unless it ends with the child's command and arguments unchanged. */
export function confined(child: ChildCommand, confine: ConfineChild | undefined): ChildCommand {
  if (!confine) return child;
  const out = confine({ command: child.command, args: [...child.args] });
  const argv = [out?.command, ...(Array.isArray(out?.args) ? out.args : [])];
  const tail = argv.slice(argv.length - child.args.length - 1);
  const kept = argv.length > child.args.length + 1 && tail.length === child.args.length + 1 && tail.every((a, i) => a === (i === 0 ? child.command : child.args[i - 1]));
  if (typeof out?.command !== "string" || !argv.every((a) => typeof a === "string") || !kept) throw new Error("agentrun-harness-claude: the host's confinement must start the child's own command and arguments, after its own");
  return { command: out.command, args: out.args };
}

/** The command a child is started with: the child, watched by this process (it dies with it), under the host's
 *  confinement. The watch is inside the confinement, so it is set after any switch of user the prefix makes. */
export function launchCommand(child: ChildCommand, confine: ConfineChild | undefined, watch?: ParentWatch): ChildCommand {
  return confined(parentWatched(child, watch), confine);
}

/** Start a child of the session: `env` beyond the allowlist, in its own process group, killed whole, and ended when
 *  this process ends. Its git stops at `ceiling` (the session's directory): it never looks for a repository above the
 *  session, in a parent the model could write. */
export function startChild(options: MachineSpawn, from: Readonly<Record<string, string | undefined>>, cwd: string, ceiling?: string, confine?: ConfineChild, watch?: ParentWatch, admit?: (pid: number | Promise<number | undefined>) => void, forwarder?: Forwarder): MachineChild {
  const command = { command: options.command, args: options.args ?? [] };
  const env = { ...childEnv(from, options.env), ...(ceiling ? { GIT_CEILING_DIRECTORIES: ceiling } : {}), ...(forwarder ? { HTTPS_PROXY: forwarder.url } : {}) };
  // The jail is itself the watch on this process (egress.ts), in place of parentWatched's.
  const run = forwarder ? confined(forwarder.jailed(command, env), confine) : launchCommand(command, confine, watch);
  const child = spawnChild(run.command, run.args, {
    cwd: options.cwd ?? cwd,
    env: forwarder ? env : watchedEnv(env, watch),
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // Named to the model proxy before this turn of the event loop ends, so before the child can have asked it anything: the
  // process the CLI runs in, under the parent watch (watchedProcessOf: the same pid under setpriv, the shim's child under
  // the shim).
  if (child.pid !== undefined) {
    if (forwarder) forwarder.admit(child.pid, options.command);
    else admit?.(watchedProcessOf(child.pid, watch));
  }
  let stderr = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL);
  });
  child.stdin!.on("error", () => {});
  let done = false;
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("error", (err) => {
      stderr = (stderr + `\n${String(err.message)}`).slice(-STDERR_TAIL);
      done = true;
      resolve({ code: null, signal: null });
    });
    child.once("close", (code, signal) => {
      done = true;
      // The jail says its CLI's end by a signal as a shell does: the kernel's kill reads as one (oom.ts).
      resolve(forwarder && code === 128 + constants.signals.SIGKILL ? { code: null, signal: "SIGKILL" } : { code, signal });
    });
  });
  const kill = (signal: KillSignal = "SIGTERM") => {
    if (done || child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      try { child.kill(signal); } catch { /* gone */ }
    }
  };
  if (options.signal) {
    if (options.signal.aborted) kill("SIGKILL");
    else options.signal.addEventListener("abort", () => kill("SIGKILL"), { once: true });
  }
  return { child, exited, stderrTail: () => stderr, alive: () => !done, kill };
}

/** A local machine also lets its spawner adopt a child it started itself (the CLI, through the SDK's spawn hook). */
export interface LocalSessionMachine extends SessionMachine {
  /** The environment the allowlist reads. */
  readonly from: Readonly<Record<string, string | undefined>>;
  /** Start a child of the session, ended with it. */
  start(options: MachineSpawn): MachineChild;
}

/** Whether `path` is `base` or below it. */
const inside = (path: string, base: string): boolean => path === base || path.startsWith(base + sep);

/** A machine factory for sessions under `options.dir`: each acquire makes the directories and starts a proxy. */
export function localMachine(options: LocalMachineOptions): AcquireMachine {
  const from = options.env ?? process.env;
  return async ({ ctx, model }) => {
    if (options.proxy && !model) throw new Error("agentrun-harness-claude: the harness gave the machine no model route");
    if (!options.proxy && model) throw new Error("agentrun-harness-claude: a machine with no model proxy takes no model route");
    if (options.egress && options.proxy) throw new Error("agentrun-harness-claude: a machine takes a model proxy or a login's egress, not both");
    const base = normalize(options.dir);
    if (!isAbsolute(base)) throw new Error("agentrun-harness-claude: the session directory must be an absolute path");
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const dirs = Object.fromEntries(DIRS.map((d) => [d, join(base, d)])) as Record<CacheDir, string>;
    if (options.cwd !== undefined && !isAbsolute(options.cwd)) throw new Error("agentrun-harness-claude: the working directory must be an absolute path");
    const root = options.cwd === undefined ? join(base, "work") : normalize(options.cwd);
    for (const dir of [...Object.values(dirs), root]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    // git stops at the session's directory and, for a workspace outside it, at the workspace's parent.
    const ceiling = [base, ...(inside(root, base) ? [] : [dirname(root)])].join(":");

    const key = randomBytes(32).toString("base64url");
    // What the provider does with a token count (a free route it may not serve), said once per session, a status only.
    let counted = false;
    // Whether the provider has refused the session's key (one paid 401): said once.
    let refused = false;
    const route = model?.options;
    const po = options.proxy;
    // No proxy on a person's own login: the CLI calls its provider itself.
    const proxy = !po || !route ? undefined : await startModelProxy({
      policy: anthropicPolicy({
        model: route.models.model,
        ...(route.models.smallModel ? { smallModel: route.models.smallModel } : {}),
        tools: po.tools,
        ...(po.builtins?.length ? { builtins: po.builtins } : {}),
        ...(po.maxOutputTokens ? { maxOutputTokens: po.maxOutputTokens } : {}),
        ...(po.webSearch ? { webSearch: true, ...(po.webSearchAllowance !== undefined ? { webSearchAllowance: po.webSearchAllowance } : {}) } : {}),
        ...(po.auth ? { auth: po.auth } : {}),
        ...(po.toolSearch ? { toolSearch: true } : {}),
        betas: [CLAUDE_REFUSAL_CREDIT_BETA],
        ...(po.subagents ? { subagents: true } : {}),
        ...(po.day ? { day: po.day } : {}),
        ...(po.summary ? { summary: po.summary } : {}),
        onThinkingDisabled: ({ model: main }) => po.log?.("claude-agent: thinking.disabled", { model: main }),
      }),
      // Every other hook stays the host's own, read from it at each use: a copy would lose what its class or getters hold.
      hooks: Object.create(po.hooks, { beforeRequest: { value: async (request: ProxyRequest) => {
        if (request.conversation !== undefined) await route.childRecorded?.(request.conversation);
        // The drive has ended and its CLI is killed: a request already on its way here is not admitted, sent or booked.
        ctx.signal.throwIfAborted();
        return po.hooks.beforeRequest(request);
      } } }) as ModelProxyHooks,
      ...(po.turn ? { turn: po.turn } : {}),
      ...(po.childTurns ? { childTurns: po.childTurns } : {}),
      model: route.models.model,
      origin: route.target,
      credential: async () => (await route.credential()) ?? "",
      ...(po.price ? { price: withWebSearches(po.price) } : {}),
      ...(po.headers ? { headers: po.headers } : {}),
      ...(po.gateway ? { gateway: po.gateway } : {}),
      ...(po.log ? { log: po.log } : {}),
      ...(po.stallMs !== undefined ? { stallMs: po.stallMs } : {}),
      // The provider stopped the turn's answer on its content filter: no retry of it can pass, so the turn ends at once.
      onFiltered: (message) => ctx.halt?.(new Error(message)),
      // The proxy stopped a request the provider sent nothing on for its stall bound: the turn ends in its words.
      onFinal: (message) => ctx.halt?.(new Error(message)),
      onResponse: ({ path, status }) => {
        if (path !== "/v1/messages/count_tokens" || counted) return;
        counted = true;
        po.log?.("claude-agent: the provider answered count_tokens", { status });
      },
      fetch: async (input, init) => {
        const answer = await (po.fetch ?? fetch)(input, init);
        // A paid request the provider answers 401 is the key refused: said to the harness once, with the provider's words
        // (what of its body comes within REFUSAL_WAIT_MS, never waiting on one that does not end).
        if (answer.status === 401 && route.onKeyRefused && !refused && new URL(String(input instanceof Request ? input.url : input)).pathname.endsWith("/v1/messages")) {
          refused = true;
          route.onKeyRefused(refusalDetail(await bodyStart(answer)));
        }
        return answer;
      },
      // The key is in the CLI's environment, which every process of its user can read: the proxy checks that it comes from
      // a process this machine started (the CLI, through the SDK's spawn hook), never from that process's children or from
      // the host that runs the SDK. Enforced, unless the host's environment asks for log only or off (PEER_CHECK_ENV).
      peers: { mode: peerModeOf(from), session: ctx.runId },
    }, key);
    // Each drive has a forwarder, a key and a jail of its own: a CLI started again holds nothing the one before could use.
    const forwarder = options.egress && (await startForwarder(options.egress, (error) => ctx.halt?.(error), options.log));
    const lost = new AbortController();
    const children = new Set<MachineChild>();
    let closed = false;
    const start = (spawnOptions: MachineSpawn): MachineChild => {
      if (closed) throw new Error("agentrun-harness-claude: the session machine is closed");
      const ca = options.egress?.test?.ca;
      const proc = startChild(ca ? { ...spawnOptions, env: { ...spawnOptions.env, NODE_EXTRA_CA_CERTS: ca } } : spawnOptions, from, root, ceiling, options.confine, options.parentWatch, proxy ? (pid) => proxy.admitProcess(pid) : undefined, forwarder);
      children.add(proc);
      void proc.exited.then((exit) => {
        children.delete(proc);
        const refused = forwarder && jailRefused(exit, proc.stderrTail());
        if (refused) ctx.halt?.(new EgressRefused(`its jail started nothing (${refused})`));
      });
      return proc;
    };

    const machine: LocalSessionMachine = {
      sessionId: ctx.runId,
      root,
      dirs,
      signal: lost.signal,
      ...(proxy ? { modelUrl: proxy.url, modelKey: key, message: (conversation?: string) => proxy.message(conversation) } : {}),
      notes: [],
      from,
      start,
      spawn: async (spawnOptions) => start(spawnOptions),
      // A session with its built-ins off writes no files of its own to flush.
      fsync: async () => {},
      close: async () => {
        if (closed) return;
        closed = true;
        for (const proc of children) proc.kill("SIGKILL");
        await Promise.all([...children].map((p) => p.exited));
        lost.abort();
        await proxy?.close();
        await forwarder?.close();
      },
    };
    return brandMachine(machine);
  };
}

/** A JSON string's body as JSON reads it, from a capture that a cut may have ended mid-escape (a lone backslash, or a
 *  \\u with fewer than four digits, is dropped); the capture as it came if it still does not read. */
function jsonString(body: string): string {
  const whole = body.replace(/((?:^|[^\\])(?:\\\\)*)\\(?:u[0-9a-fA-F]{0,3})?$/, "$1");
  try {
    return JSON.parse(`"${whole}"`) as string;
  } catch {
    return whole;
  }
}

/** How much of a refusal's body is read for its words, and how long it is waited for: the turn ends either way. */
const REFUSAL_BYTES = 4096;
const REFUSAL_WAIT_MS = 2000;

/** The start of `answer`'s body, from a copy (the client still reads the original whole): at most REFUSAL_BYTES, and
 *  what came within REFUSAL_WAIT_MS. */
async function bodyStart(answer: Response): Promise<string> {
  const reader = answer.clone().body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<undefined>((resolve) => (timer = setTimeout(resolve, REFUSAL_WAIT_MS, undefined)));
  try {
    while (text.length < REFUSAL_BYTES) {
      const next = await Promise.race([reader.read(), waited]);
      if (!next || next.done) break;
      text += decoder.decode(next.value, { stream: true });
    }
  } catch {
    // What came is what is said.
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
  return text.slice(0, REFUSAL_BYTES);
}

/** The provider's words in a 401's body: its error's message (Anthropic's `{error: {message}}`, OpenRouter's too), a
 *  string `error`, or a top-level `message`; a body that is no JSON, its text; a cut body, its message if that much came.
 *  Never JSON itself: a body with no string message says nothing, and the run's error is the plain refused-key words.
 *  The first line, with no control character (C0 or C1), at most 200 characters. */
export function refusalDetail(text: string): string {
  let said = "";
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown };
    const error = body?.error;
    const message = error !== null && typeof error === "object" ? (error as { message?: unknown }).message : error ?? body?.message;
    said = typeof message === "string" ? message : "";
  } catch {
    // A body cut before its end: its message, if that much came.
    const caught = /"message"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(text)?.[1];
    said = caught === undefined ? (text.trimStart().startsWith("{") ? "" : text) : jsonString(caught);
  }
  return said.split("\n")[0]!.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, 200);
}
