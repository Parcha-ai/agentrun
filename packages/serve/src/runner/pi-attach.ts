// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1, a run started with `pane: "pi"`, pane-loop.ts): a pane's live pi
// session, for a person's TUI (`agentrun pi`) to attach to through the server (agent-attach.ts). Codex's pane
// (codex-attach.ts) in pi's terms.
//
// Three places: the TUI on the person's machine is a client alone, which draws the session with pi's own components;
// the agent loop is `pi --mode rpc`, the pinned pi of this package, in the runner's process tree; every tool call runs
// in the agent's sandbox, never here. pi runs with one extension, this package's (pi-pane-extension.ts): its read, write,
// edit and bash are pi's own tools given remote operations, and each operation (a file's probe, read or write, a
// command, a person's `!command`) is sent to the session's tool bridge here, which runs it in the sandbox as one program
// over the computer protocol's process calls (pi-box.ts). No other extension, package, skill, prompt template, context
// file or project file loads, and pi's own tools are off (--no-builtin-tools), so nothing of pi's reads or runs anything
// on the runner. Its one MCP server is the pane's (pane-mcp.ts: web_search, web_fetch, push_branch, open_pull_request), named in
// its agent folder's mcp.json and reached by pi's own MCP client on loopback, its tools offered to the model directly.
//
// The sandbox is the pane loop's (makeBox: the claim's computer, computerForClaim, its workspace mounted at /workspace),
// shared as Codex's is (sharedBox): got when a tool call first needs it, and let go once nothing has been asked of it for
// a while. Nothing of the session lives in it: pi's session files are in its agent folder on the runner (`agentDir`, kept
// by the pane across claims), the agent's files in its workspace.
//
// Its model requests go through a model proxy of the run's own (the kernel's startModelProxy, under the policy a
// native pi run's wire takes: adapters/pi.ts policyFor), admitted and booked by the pane's booking (`hooks`). pi's
// models.json names the proxy as its one provider, with the proxy's key from pi's environment: pi holds no provider
// credential.
//
// pi's RPC stream (LF-delimited JSON on its stdin and stdout) is relayed by a front on an ephemeral port behind a
// capability token minted here (32 random bytes), handed over sealed under the run's claim (`hand`): a frame a client
// sends goes to pi's stdin if its command is one a client may send (PI_CLIENT_COMMANDS, deny by default: pi runs as the
// runner's user, and its commands that name a runner path are not a client's), and every line pi writes goes to every
// client, get_state's session file path taken out. The bridge's token sits in this process's
// private folder (0600), read by pi's extension, gone with the session; the sandbox never sees either.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import type { ModelProxyHooks, ProviderPolicy } from "@parcha/agentrun-kernel/host";
import type { AttachHandover } from "../agent-attach.js";
import { PI_CLI } from "../attach-clis.js";
import { sessionModel, type SessionLike } from "../port-models.js";
import { activityClock, type ActivityClock } from "./activity-clock.js";
import { BOX_CWD, BOX_IDLE_MS, type CodexBox, sharedBox } from "./codex-attach.js";
import { endClients, SESSION_GONE, type SessionEnd } from "./codex-front.js";
import type { ModelRoute } from "./model-route.js";
import { PANE_MCP_TOKEN_ENV } from "./pane-mcp.js";
import { boxExec, boxProbe, boxRead, boxWrite } from "./pi-box.js";
import { servePath } from "../serve-file.js";
import { SESSION_STATUS } from "./pi-session-status.js";

/** The tools the session's pi offers its model: pi's own four, every one run in the sandbox through the bridge. */
export const PI_PANE_TOOLS = ["read", "write", "edit", "bash"] as const;

/** The name pi gives an MCP server's tool (its mcp.md: `mcp__<server>__<tool>`, each character but a letter, digit or
 *  `_` made `_`). */
export const piMcpToolName = (server: string, tool: string) => `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");

/** pi's output files (the whole text of a result it cut: bash's pi-bash-<hex>.log, an MCP tool's pi-mcp-<hex><ext>), as
 *  pi names them in its TMPDIR (utils/output-files.ts). */
export const PI_SPILL_NAME = /^pi-[a-z]+-[0-9a-f]{16}(\.[A-Za-z0-9]{1,16})?$/;
/** Where in the sandbox an output file of pi's is kept, so the model's read and bash reach it by the path it is told. */
export const BOX_SPILL_DIR = "/tmp";
/** The largest output file kept in the sandbox; a larger one is not kept, and the model is told so. */
export const SPILL_MAX_BYTES = 64 * 1024 * 1024;
/** How long a keep waits for pi to close an output file it named while still writing it; past that, the file is not
 *  kept, and the keep says why. */
export const SPILL_CLOSE_MS = 10_000;
/** How often a keep looks whether pi has closed the file. */
const SPILL_LOOK_MS = 25;

/** Whether process `pid` holds `path` open: one of its file descriptors (Linux's /proc/<pid>/fd) resolves to it. False
 *  once the process is gone; undefined where its descriptors cannot be read (no /proc, another OS). */
export async function heldOpen(pid: number, path: string): Promise<boolean | undefined> {
  if (!existsSync("/proc/self/fd")) return undefined;
  let fds: string[];
  try {
    fds = await readdir(`/proc/${pid}/fd`);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? false : undefined;
  }
  // A descriptor's link names the file by its real path, links resolved.
  const real = await realpath(path).catch(() => path);
  for (const fd of fds) if ((await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")) === real) return true;
  return false;
}

/** Resolves once process `pid` (pi) has closed `path`: none of its descriptors resolves to it. pi 1.5.2 answered a
 *  person's `!command` before the output file it names was closed (its executor ended the file's stream and returned
 *  without waiting for it to finish), and says nothing when it is. pi 1.8.0 closes the file before it answers, so this
 *  resolves at its first look; it stays as the check that the file is whole before it is read. Where pi's descriptors
 *  cannot be read (no /proc: not a runner's Linux), the file's size unchanged across two looks 100 ms apart, which holds
 *  against the pause of a stream's flush, not against a writer that stops for longer. Rejects, saying so, when pi still
 *  writes it after `ms`, or at `signal`. */
export async function whenClosed(path: string, pid: number | undefined, ms: number = SPILL_CLOSE_MS, signal?: AbortSignal): Promise<void> {
  const until = Date.now() + ms;
  const pause = (wait: number) => new Promise<void>((resolve) => setTimeout(resolve, wait));
  while (Date.now() < until) {
    if (signal?.aborted) throw new Error(`${basename(path)} was not kept: its keep was called off`);
    const held = pid === undefined ? undefined : await heldOpen(pid, path);
    if (held === false) return;
    if (held === undefined) {
      const before = (await lstat(path)).size;
      await pause(SPILL_LOOK_MS * 4);
      if ((await lstat(path)).size === before) return;
    } else await pause(SPILL_LOOK_MS);
  }
  throw new Error(`pi was still writing ${basename(path)} after ${ms / 1000} s: not kept`);
}

/** Where the runner's bridge listens, for pi alone (its child). */
const LOOPBACK = "127.0.0.1";

/** The provider pi's models.json names the run's model under. */
export const PI_PROVIDER = "agentrun";

/** The extension a pane's pi runs with: this package's own, an entry of its bundle of its own (pack-stage.mjs ENTRIES). */
export const PI_PANE_EXTENSION = servePath("dist/runner/pi-pane-extension.js");

export type PiAttachOptions = {
  readonly runId: string;
  /** The sandbox, got now, the agent's workspace at /workspace: asked when a tool call needs one and the session has
   *  none (the pane loop's makeBox, Codex's too). `lost` is told, with serve's words, when its provider is found to have
   *  lost it: the session lets it go then, so the next tool call makes a new one. */
  readonly makeBox: (lost: (words: string) => void) => Promise<CodexBox>;
  /** pi's agent folder (PI_CODING_AGENT_DIR): its session files under sessions/, kept by the caller. Its models.json and
   *  settings.json are written fresh here. Never removed here. */
  readonly agentDir: string;
  /** The session file under agentDir/sessions to go on with (the one it was on, as the journal holds it); none, a new
   *  session. */
  readonly session?: string;
  /** Told the session file pi is on after each switch (a /new, a /resume, whoever made it), so the caller resumes that one
   *  and not the last file that grew. */
  readonly onSession?: (file: string) => void;
  /** A private folder of this claim's: the bridge's token, pi's HOME. Removed at the stop. */
  readonly dir: string;
  /** The run's model route (model-route.ts), as a native pi run reaches it. */
  readonly route: Pick<ModelRoute, "provider" | "model" | "price" | "fetch" | "cost" | "unpriced" | "contextWindow" | "outputCeiling" | "reasoning" | "thinkingLevelMap"> & { readonly like?: SessionLike };
  /** The pane's booking of each model request. */
  readonly hooks: ModelProxyHooks;
  /** The run's effort (low, medium, high): pi's thinking level at the start of a new session. */
  readonly effort?: string;
  /** What the model is told beside pi's own system prompt (the agent's repository, as found or made: agent-repo.ts). */
  readonly instructions?: string;
  /** The pane's MCP server (pane-mcp.ts): its URL, the bearer token pi sends it (from pi's environment, never in a file),
   *  its tools' names, and how long pi waits on a call. */
  readonly mcp?: { readonly name: string; readonly url: string; readonly token: string; readonly tools: readonly string[]; readonly timeoutSec?: number; /** The agent's own MCP servers the pane serves (PaneMcp.servers), behind the same token. */ readonly servers?: readonly { readonly name: string; readonly url: string; readonly tools: readonly string[] }[] };
  /** Where the front listens: the runner's live bind and host when it is on another host than its server. */
  readonly live?: { readonly host: string; readonly bind: string };
  readonly hand: { put(handover: AttachHandover): Promise<boolean>; drop(): Promise<void> };
  /** The session's activity clock, shared with the caller's own uses (its model requests): a tool call in the sandbox is
   *  work, a TUI connected an attach. Default: a clock of its own. */
  readonly clock?: ActivityClock;
  readonly boxIdleMs?: number;
  /** The PATH pi runs with. */
  readonly path?: string;
  readonly redact?: (text: string) => string;
  readonly log?: (line: string) => void;
  /** For tests: pi's CLI script (else the pinned pi's, this package's dependency). */
  readonly binary?: string;
  /** For tests: the policy (else a native pi run's on the route's wire). */
  readonly policy?: ProviderPolicy;
};

/** `stop(end)`: what attached clients are told (codex-front.ts SessionEnd; SESSION_GONE when not said). */
export type PiAttach = { stop(end?: SessionEnd): Promise<void>; readonly ended: Promise<string> };

/** The most of pi's own stderr lines a session puts in the run's log. */
const LOGGED = 200;
/** How long pi has to answer its first command. */
const START_MS = 60_000;
/** The prefix of the ids of the commands this process sends pi itself: their answers go to no client. */
const OWN = "agentrun-pane-";
/** How long pi has to answer a command of this process's own after it is up. */
const ASK_MS = 10_000;
/** The methods of pi's extension_ui_request that are a dialog pi waits on an answer to. */
const DIALOGS = new Set(["select", "confirm", "input", "editor"]);
/** The type of the front's own line to its clients that a dialog pi asked is closed: one client answered it, or its own
 *  timeout passed. pi's RPC says neither, so a TUI showing the dialog closes its copy on this line (pi-tui.mjs holds the
 *  same name; pi.test.mjs holds the two equal). */
export const DIALOG_CLOSED = "agentrun_dialog_closed";

/** The pi this pane's lists below were read against (package.json pins it exactly); a test fails when the installed pi
 *  is another one, or when its RPC mode's commands are not PI_RPC_COMMANDS. */
export const PI_VERSION = "1.8.0";
/** Every command the pinned pi's RPC mode takes (its rpc-mode.js), so that one a newer pi adds is looked at, not let
 *  through: what a client may send is PI_CLIENT_COMMANDS, and everything else is refused. */
export const PI_RPC_COMMANDS = [
  "abort", "abort_bash", "abort_retry", "bash", "clear_queue", "clone", "compact", "cycle_model", "cycle_thinking_level",
  "export_html", "follow_up", "fork", "get_available_models", "get_available_thinking_levels", "get_commands",
  "get_entries", "get_fork_messages", "get_last_assistant_text", "get_messages", "get_session_stats", "get_state",
  "get_tree", "new_session", "prompt", "set_auto_compaction", "set_auto_retry", "set_follow_up_mode", "set_model",
  "set_session_name", "set_steering_mode", "set_thinking_level", "steer", "switch_session",
] as const;
/** What a pane's client may send pi: what `agentrun pi`'s TUI sends, and its answers to pi's dialogs. pi runs as the
 *  runner's user, and some of its commands name a runner path it then reads or writes (switch_session opens any session
 *  file, export_html writes anywhere, fork and clone copy one), so the front lets through these alone, deny by default.
 *  A session is switched to with the pane's /resume, which picks from its own folder (pi-pane-extension.ts). */
export const PI_CLIENT_COMMANDS: ReadonlySet<string> = new Set([
  "prompt", "steer", "follow_up", "abort", "bash", "abort_bash", "compact", "new_session", "set_session_name",
  "get_state", "get_messages", "get_session_stats", "get_available_models", "set_model", "get_available_thinking_levels",
  "set_thinking_level", "cycle_thinking_level", "extension_ui_response",
]);

/** A client's frame, as the front takes it: the command to write to pi's stdin, or why it is refused. A command keeps
 *  only what is the client's to say: new_session's parentSession (a path pi records as the new session's parent) goes. */
export function clientCommand(command: unknown): { send: Record<string, unknown> } | { refuse: string } | undefined {
  if (command === null || typeof command !== "object" || Array.isArray(command)) return undefined;
  const { id, type } = command as { id?: unknown; type?: unknown };
  if (typeof id === "string" && id.startsWith(OWN)) return undefined;
  if (typeof type !== "string" || !PI_CLIENT_COMMANDS.has(type)) return { refuse: `${typeof type === "string" ? type : "a command with no type"} is not taken from a pane's client` };
  // pi answers under the id it was sent: only a string is one a client can tell its answer by.
  if (id !== undefined && typeof id !== "string") return { refuse: "a command whose id is not a string is not taken from a pane's client" };
  const { parentSession: _dropped, ...send } = command as Record<string, unknown>;
  return { send: type === "new_session" ? send : (command as Record<string, unknown>) };
}

/** A line of pi's, as a client gets it: get_state's answer without the session file's path, a runner path no client
 *  needs. Any other line as pi wrote it. A line that names a session file and cannot be read (not JSON, or too deep to
 *  write again) is withheld (undefined): it may hold that path, and pi's own lines are JSON. Never throws. */
export function clientLine(line: string): string | undefined {
  if (!line.includes('"sessionFile"')) return line;
  try {
    const message = JSON.parse(line) as { type?: unknown; data?: { sessionFile?: unknown } };
    if (message === null || typeof message !== "object" || message.type !== "response" || message.data === null || typeof message.data !== "object") return line;
    delete message.data.sessionFile;
    return JSON.stringify(message);
  } catch {
    return undefined;
  }
}

/** A line of pi's that names an output file (`fullOutputPath`: a `!command`'s answer, its message in a session's, a
 *  tool's details), as a client gets it: by the sandbox's path, where a client's `read` and `!command` reach it. One of
 *  this pi's (in `spill`, its TMPDIR on the runner) named in an answer is kept (`keep`, which copies it into the sandbox
 *  and says where) before the line goes, or not named where it is not kept; one named in an event (a running tool's
 *  update, its file still being written) is named by the path it will be kept at, the tool's result keeping it. One
 *  already the sandbox's goes as it is; any other (an earlier claim's, gone with that claim's folder) is not named. A
 *  line that cannot be read (not JSON, or too deep to write again) is withheld (undefined). Never rejects. */
export async function withSandboxOutputs(line: string, spill: string, keep: (from: string) => Promise<string>): Promise<string | undefined> {
  try {
    const message: unknown = JSON.parse(line);
    const answer = (message as { type?: unknown } | null)?.type === "response";
    const swaps: Promise<void>[] = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(walk);
      if (value === null || typeof value !== "object") return;
      const object = value as Record<string, unknown>;
      for (const [key, inner] of Object.entries(object)) {
        if (key !== "fullOutputPath") {
          walk(inner);
          continue;
        }
        if (typeof inner !== "string") continue;
        const name = basename(inner);
        if (!PI_SPILL_NAME.test(name) || (dirname(inner) !== spill && dirname(inner) !== BOX_SPILL_DIR)) delete object[key];
        else if (dirname(inner) === spill && answer) swaps.push(keep(inner).then((to) => void (object[key] = to), () => void delete object[key]));
        else if (dirname(inner) === spill) object[key] = `${BOX_SPILL_DIR}/${name}`;
      }
    };
    walk(message);
    await Promise.all(swaps);
    return JSON.stringify(message);
  } catch {
    return undefined;
  }
}

/** `line` parsed as a JSON object, or undefined where it is none (a stray line of pi's): never throws. */
function objectOf(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The pinned pi's CLI: the bundle of this package's pi-coding-agent. */
function pinnedPi(): string {
  return join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle", "cli.js");
}

/** Whether `header` is `Bearer <token>`, compared in constant time. */
function bearerIs(header: unknown, token: string): boolean {
  const given = Buffer.from(typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** pi's models.json: the run's model as its one model, under PI_PROVIDER at the proxy, its key from `keyEnv`. */
export function piModels(route: PiAttachOptions["route"], proxyUrl: string, keyEnv: string): unknown {
  // The model's price as the route has it (input, output, cache read and write, its tiers), as a native pi run's session
  // has it (adapter-run-spec.ts), so pi's own count of a session's cost is the run's; a model with no known price, none.
  const cost = route.unpriced ? undefined : route.cost;
  // The model's own settings where the route's `like` says none (a direct Anthropic route's says only what it takes as
  // input): whether it reasons and its levels' efforts, which pi offers a person; its window, which pi compacts by; its
  // output ceiling. pi-ai's stand-ins otherwise (no reasoning, sessionModel's window and 32,000 tokens out).
  const own = {
    ...(route.reasoning !== undefined ? { reasoning: route.reasoning } : {}),
    ...(route.thinkingLevelMap ? { thinkingLevelMap: route.thinkingLevelMap } : {}),
    ...(route.contextWindow ? { contextWindow: route.contextWindow } : {}),
    ...(route.outputCeiling ? { maxTokens: route.outputCeiling } : {}),
  };
  const like = { ...own, ...route.like, ...(cost ? { cost: cost as NonNullable<SessionLike["cost"]> } : {}) };
  const model = sessionModel(route.provider.api, proxyUrl, route.model, { provider: PI_PROVIDER, like, reasoning: false }) as unknown as Record<string, unknown>;
  const pick = (keys: readonly string[]) => Object.fromEntries(keys.filter((key) => model[key] !== undefined).map((key) => [key, model[key]]));
  return {
    providers: {
      [PI_PROVIDER]: {
        api: route.provider.api,
        baseUrl: model.baseUrl,
        apiKey: `$${keyEnv}`,
        // The proxy knows a request by `authorization: Bearer <key>`; pi's Anthropic client sends its key as x-api-key.
        ...(route.provider.api === "anthropic-messages" ? { authHeader: true } : {}),
        models: [{ ...pick(["id", "name", "reasoning", "thinkingLevelMap", "input", "inputLimits", "cost", "contextWindow", "maxTokens", "compat"]) }],
      },
    },
  };
}

/** One call of the bridge's: the request's JSON body, its answer streamed back as JSON lines (`{output}`, base64 bytes as
 *  they come, then `{done}` or `{failed, code?}`, a file's failure keeping Node's code), the sandbox busy and the pane in
 *  use until it ends; a client gone aborts it. */
async function bridgeRequest(req: IncomingMessage, res: ServerResponse, run: (body: Record<string, unknown>, output: (data: Buffer) => void, signal: AbortSignal) => Promise<unknown>): Promise<void> {
  let text = "";
  for await (const chunk of req) text += chunk;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
  } catch {
    return void res.writeHead(400).end("a JSON object");
  }
  const aborted = new AbortController();
  res.on("close", () => { if (!res.writableFinished) aborted.abort(new Error("the tool call's client went")); });
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  const send = (value: unknown) => { if (!res.destroyed) res.write(`${JSON.stringify(value)}\n`); };
  try {
    send({ done: (await run(body, (data) => send({ output: data.toString("base64") }), aborted.signal)) ?? {} });
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    send({ failed: (error as Error)?.message ?? String(error), ...(typeof code === "string" ? { code } : {}) });
  }
  res.end();
}

/** Starts the pane's pi session: the bridge, the run's model proxy, pi over `agentDir`, the front, then the hand-over.
 *  No sandbox is made until a tool call needs one. A failure at any step leaves nothing running and throws. */
export async function startPiAttach(opts: PiAttachOptions): Promise<PiAttach> {
  const { log } = opts;
  const redact = opts.redact ?? ((text: string) => text);
  const { startModelProxy } = await import("@parcha/agentrun-kernel/host");
  const stops: (() => Promise<void>)[] = [];
  const stopAll = async () => {
    for (const stop of stops.splice(0).reverse()) await stop().catch(() => undefined);
  };
  let stopped: Promise<void> | undefined;
  let stopping = false;
  let ending: SessionEnd = SESSION_GONE;
  const stopOnce = (end?: SessionEnd) => (stopped ??= (async () => {
    stopping = true;
    if (end) ending = end;
    await stopAll();
    log?.("pi-attach: stopped");
  })());
  try {
    await mkdir(opts.dir, { recursive: true, mode: 0o700 });
    stops.push(() => rm(opts.dir, { recursive: true, force: true }));

    // The session's sandbox, got when a tool call first needs one.
    // Let go on the session's one clock, as Codex's is: never while a tool call or a model turn runs.
    const clock = opts.clock ?? activityClock();
    // A sandbox its provider lost is let go (only while it is still the current one), so the next tool call makes a new
    // one rather than every call answering the loss, as Codex's is.
    const box = sharedBox<CodexBox>(async () => {
      let self: (CodexBox & { release(): Promise<void> }) | undefined;
      const made = await opts.makeBox((words) => {
        if (self) void box.drop(`it was lost: ${words}`, self);
      });
      self = made;
      return made;
    }, opts.boxIdleMs ?? BOX_IDLE_MS, clock, log && ((line) => log(`pi-attach: ${line}`)));
    stops.push(() => box.drop("the session stopped"));
    /** `work` on the sandbox's client, work on the session's clock while it runs. */
    const inBox = async <T>(work: (client: CodexBox["client"]) => Promise<T>): Promise<T> => {
      clock.work.start();
      try {
        return await work((await box.get(() => undefined)).client);
      } finally {
        clock.work.end(Date.now());
      }
    };

    // The bridge: pi's tool operations, on loopback behind their own token (pi is this process's child). Each path's
    // body names a path in the sandbox (absolute, as pi's tools resolve it in /workspace) or a command.
    const bridgeToken = randomBytes(32).toString("base64url");
    const bridgeTokenFile = join(opts.dir, "bridge-token");
    await writeFile(bridgeTokenFile, bridgeToken, { mode: 0o600 });
    // pi's TMPDIR: its output files go here, in the claim's folder (gone with it), not the runner's /tmp.
    const spill = join(opts.dir, "tmp");
    await mkdir(spill, { recursive: true, mode: 0o700 });
    // An output file of pi's (its TMPDIR's, by pi's name for one) copied into the sandbox's BOX_SPILL_DIR, then let go
    // here: the path the model (pi-pane-extension.ts) and a client (withSandboxOutputs) are told is the sandbox's.
    // Checked before any sandbox is got. Each file once, whoever asks first (the extension's hooks, the relay below):
    // a second copy would find this one gone. One not kept is asked anew. It is read once pi has closed it (whenClosed),
    // and let go here only when what was copied is the whole of it: its size then, and pi not holding it.
    let piPid: number | undefined;
    const kept = new Map<string, Promise<string>>();
    const keepOutput = (from: string, signal?: AbortSignal): Promise<string> => {
      let asked = kept.get(from);
      if (asked) return asked;
      asked = (async () => {
        if (dirname(from) !== spill || !PI_SPILL_NAME.test(basename(from))) throw new Error("only an output file of this pi's is kept");
        await whenClosed(from, piPid, SPILL_CLOSE_MS, signal);
        const info = await lstat(from);
        if (!info.isFile()) throw new Error("only an output file of this pi's is kept");
        if (info.size > SPILL_MAX_BYTES) throw new Error(`the output is ${info.size} bytes, over the ${SPILL_MAX_BYTES} kept`);
        const bytes = await readFile(from);
        const to = `${BOX_SPILL_DIR}/${basename(from)}`;
        await inBox((client) => boxWrite(client, to, bytes, signal));
        const after = await lstat(from);
        if (after.size !== bytes.length || (piPid !== undefined && (await heldOpen(piPid, from)) === true)) throw new Error(`${basename(from)} changed while it was copied: not let go, asked anew`);
        await rm(from, { force: true });
        return to;
      })();
      kept.set(from, asked);
      asked.catch((error: unknown) => {
        kept.delete(from);
        log?.(`pi-attach: ${basename(from)} not kept: ${redact((error as Error)?.message ?? String(error))}`);
      });
      return asked;
    };
    const pathOf = (body: Record<string, unknown>) => {
      if (typeof body.path !== "string" || !body.path.startsWith("/")) throw new Error("a file operation takes an absolute path");
      return body.path;
    };
    const operations: Record<string, (body: Record<string, unknown>, output: (data: Buffer) => void, signal: AbortSignal) => Promise<unknown>> = {
      "/probe": (body, _output, signal) => inBox(async (client) => {
        const got = await boxProbe(client, pathOf(body), signal);
        return { readable: got.readable, writable: got.writable, head: got.head.toString("base64") };
      }),
      "/read": (body, output, signal) => inBox((client) => boxRead(client, pathOf(body), output, signal)),
      "/write": (body, _output, signal) => inBox(async (client) => {
        if (typeof body.content !== "string") throw new Error("a write takes the file's content, text");
        await boxWrite(client, pathOf(body), Buffer.from(body.content, "utf8"), signal);
      }),
      "/keep": async (body, _output, signal) => ({ path: await keepOutput(pathOf(body), signal) }),
      "/exec": (body, output, signal) => inBox(async (client) => {
        if (typeof body.command !== "string") throw new Error("exec takes a command");
        const cwd = typeof body.cwd === "string" && body.cwd.startsWith("/") ? body.cwd : BOX_CWD;
        return { exitCode: await boxExec(client, body.command, cwd, output, signal) };
      }),
    };
    const bridge = createServer((req, res) => {
      if (req.method !== "POST" || !bearerIs(req.headers.authorization, bridgeToken)) return void res.writeHead(req.method !== "POST" ? 405 : 401).end();
      const operation = operations[req.url ?? ""];
      if (!operation) return void res.writeHead(404).end();
      return void bridgeRequest(req, res, operation);
    });
    await new Promise<void>((resolve, reject) => bridge.once("error", reject).listen(0, LOOPBACK, () => resolve()));
    stops.push(() => new Promise<void>((resolve) => { bridge.closeAllConnections(); bridge.close(() => resolve()); }));
    const bridgePort = (bridge.address() as AddressInfo).port;

    // The run's model proxy: the pane's booking admits and books each request, under the policy that admits the tools
    // the session offers (pi's four, and the pane's MCP server's by pi's names for them).
    const { policyFor } = await import("./adapters/pi.js");
    const offered = [...PI_PANE_TOOLS, ...(opts.mcp?.tools ?? []).map((tool) => piMcpToolName(opts.mcp!.name, tool)), ...(opts.mcp?.servers ?? []).flatMap((server) => server.tools.map((tool) => piMcpToolName(server.name, tool)))];
    const proxyKey = randomBytes(32).toString("base64url");
    const proxy = await startModelProxy(
      {
        policy: opts.policy ?? (await policyFor(opts.route.provider, opts.route.model, offered)),
        hooks: opts.hooks,
        model: opts.route.model,
        origin: opts.route.provider.origin,
        credential: async () => (await opts.route.provider.credential()) ?? "",
        ...(opts.route.provider.refused ? { credentialRefused: opts.route.provider.refused } : {}),
        ...(opts.route.price ? { price: opts.route.price as never } : {}),
        ...(opts.route.fetch ? { fetch: opts.route.fetch } : {}),
        ...(opts.route.provider.headers ? { headers: opts.route.provider.headers } : {}),
        redact,
        ...(log ? { log: (message: string, detail?: Record<string, unknown>) => log(`pi-attach model: ${message}${detail ? ` ${JSON.stringify(detail).slice(0, 300)}` : ""}`) } : {}),
      },
      proxyKey,
    );
    stops.push(() => proxy.close());

    // pi's agent folder: its models and settings written fresh at each start (the proxy is this claim's), its sessions
    // as the caller left them.
    const keyEnv = "AGENTRUN_PANE_MODEL_KEY";
    const sessions = join(opts.agentDir, "sessions");
    await mkdir(sessions, { recursive: true, mode: 0o700 });
    await writeFile(join(opts.agentDir, "models.json"), JSON.stringify(piModels(opts.route, proxy.url, keyEnv), null, 2), { mode: 0o600 });
    await writeFile(join(opts.agentDir, "settings.json"), JSON.stringify({ defaultProvider: PI_PROVIDER, defaultModel: opts.route.model, ...(opts.effort ? { defaultThinkingLevel: opts.effort } : {}), quietStartup: true }, null, 2), { mode: 0o600 });
    // Its MCP servers: the pane's own and the agent's it serves (pane-mcp.ts `servers`), their tools declared to the model
    // as pi's own are (`direct`), the token from pi's environment. Written fresh, or removed, at each start: the servers
    // are this claim's.
    const mcpTokenEnv = PANE_MCP_TOKEN_ENV;
    const mcpConfig = join(opts.agentDir, "mcp.json");
    if (opts.mcp) {
      // Each server's bearer token is read from pi's environment (the one token for all: they are the pane's), never written.
      const at = (url: string) => ({ url, headers: { Authorization: `Bearer \${${mcpTokenEnv}}` }, exposure: "direct", ...(opts.mcp!.timeoutSec ? { timeout: opts.mcp!.timeoutSec } : {}) });
      const servers = Object.fromEntries([[opts.mcp.name, at(opts.mcp.url)], ...(opts.mcp.servers ?? []).map((server) => [server.name, at(server.url)])]);
      await writeFile(mcpConfig, JSON.stringify({ mcpServers: servers }, null, 2), { mode: 0o600 });
    } else await rm(mcpConfig, { force: true });
    const work = join(opts.dir, "work");
    await mkdir(work, { recursive: true, mode: 0o700 });
    const instructions = join(opts.dir, "instructions.md");
    if (opts.instructions) await writeFile(instructions, opts.instructions, { mode: 0o600 });

    const binary = opts.binary ?? pinnedPi();
    const args = [
      binary, "--mode", "rpc",
      // Only this package's extension; nothing pi would find on the runner (extensions, packages, skills, prompt
      // templates, themes, context files, a project's files), none of pi's own tools, and MCP servers only as its agent
      // folder names them (above), or none. -ne turns pi's built-in MCP support off with every other extension: it is
      // named again when the pane has its server.
      "-ne", "-e", PI_PANE_EXTENSION, ...(opts.mcp ? ["-e", "builtin:mcp"] : ["--no-mcp"]), "--no-skills", "-np", "--no-themes", "-nc", "-na", "--no-builtin-tools", "--offline",
      ...(opts.instructions ? ["--append-system-prompt", instructions] : []),
      "--session-dir", sessions,
      ...(opts.session ? ["--session", opts.session] : []),
    ];
    // Its working directory is `/`, on every runner: pi keeps it in each session file and, at a resume, runs the session
    // in it again, refusing one that is gone (a claim's own folder is, at the next claim, or on another runner). No tool
    // of pi's runs here, and nothing pi would read from it loads (above); the model is told /workspace
    // (pi-pane-extension.ts).
    const pi: ChildProcess = spawn(process.execPath, args, {
      cwd: "/",
      env: {
        PATH: opts.path ?? "/usr/bin:/bin", HOME: work, TMPDIR: spill, PI_CODING_AGENT_DIR: opts.agentDir, PI_OFFLINE: "1", NO_COLOR: "1",
        [keyEnv]: proxyKey, AGENTRUN_PANE_BRIDGE: `http://${LOOPBACK}:${bridgePort}`, AGENTRUN_PANE_BRIDGE_TOKEN_FILE: bridgeTokenFile,
        ...(opts.mcp ? { [mcpTokenEnv]: opts.mcp.token } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    piPid = pi.pid;
    stops.push(async () => {
      if (pi.exitCode !== null || pi.signalCode !== null) return;
      const gone = new Promise<void>((resolve) => pi.once("exit", () => resolve()));
      // pi's RPC mode ends when its input does; TERM, then KILL, if it doesn't.
      pi.stdin?.end();
      const term = setTimeout(() => pi.kill("SIGTERM"), 3_000);
      const kill = setTimeout(() => pi.kill("SIGKILL"), 6_000);
      await gone;
      clearTimeout(term);
      clearTimeout(kill);
    });
    pi.stdin!.on("error", () => undefined);
    let tail = "";
    const exited = new Promise<string>((resolve) => pi.once("exit", (code, signal) => resolve(`pi exited (${code ?? signal}): ${redact(tail.slice(-600))}`)));
    const ended = exited.then((why) => (stopping ? new Promise<string>(() => undefined) : why));

    // Its stderr in the run's log, redacted, at most LOGGED lines.
    let logged = 0;
    let partial = "";
    // Decoded as one stream, as stdout is: a character split between two chunks is read whole.
    pi.stderr!.setEncoding("utf8");
    pi.stderr!.on("data", (d: string) => {
      tail = (tail + d).slice(-4000);
      const lines = (partial + d).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim() || logged >= LOGGED) continue;
        logged += 1;
        log?.(`pi-attach pi: ${redact(line).slice(0, 600)}${logged === LOGGED ? " (no more of its lines are kept)" : ""}`);
      }
    });

    // pi's stdout, line by line (LF alone: a JSON string may hold U+2028), to every client; its answers to this
    // process's own commands to their waiter. A dialog pi waits on (an extension's select, confirm, input or editor) is
    // kept until a client answers it, and sent again to each client that attaches meanwhile: pi asks once, and a
    // person who was away, or whose TUI went, still has it to answer. Once it is closed (a client answers it, or its own
    // timeout passes, when pi gives up on it), every other client is told (DIALOG_CLOSED), so no TUI keeps showing it.
    const clients = new Set<WebSocket>();
    const waiting = new Map<string, (line: Record<string, unknown>) => void>();
    const asking = new Map<string, string>();
    // Lines go to the clients in pi's order. One naming an output file of pi's goes as withSandboxOutputs makes it (an
    // answer's file kept in the sandbox first), and every line after it waits behind it.
    let behind: Promise<void> | undefined;
    const toClients = (line: string | Promise<string | undefined>, by?: WebSocket) => {
      const send = (sent: string | undefined) => {
        if (sent !== undefined) for (const client of clients) if (client !== by && client.readyState === client.OPEN) client.send(sent);
      };
      if (typeof line === "string" && !behind) return send(line);
      const next: Promise<void> = (behind ?? Promise.resolve()).then(() => line).then(send).catch(() => undefined).finally(() => {
        if (behind === next) behind = undefined;
      });
      behind = next;
    };
    const closed = (id: string, by?: WebSocket) => {
      if (!asking.delete(id)) return;
      toClients(JSON.stringify({ type: DIALOG_CLOSED, id }), by);
    };
    let out = "";
    // One UTF-8 stream across pi's chunks: a chunk can end inside a character, which decoding each alone would replace.
    pi.stdout!.setEncoding("utf8");
    pi.stdout!.on("data", (d: string) => {
      out += d;
      let at: number;
      while ((at = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, at).replace(/\r$/, "");
        out = out.slice(at + 1);
        if (!line) continue;
        // A line that is no JSON object (something pi's process printed besides its RPC) is relayed as any other, or
        // withheld by clientLine; it never throws out of this callback, which would take the runner down.
        if (line.includes('"extension_ui_request"')) {
          const request = objectOf(line);
          if (request?.type === "extension_ui_request" && typeof request.id === "string" && DIALOGS.has(request.method as string)) {
            const id = request.id;
            asking.set(id, line);
            // pi answers a dialog with a timeout itself when it passes, and says nothing: closed here then too.
            if (typeof request.timeout === "number" && request.timeout > 0) setTimeout(() => closed(id), request.timeout).unref();
          }
          // A session switch, said by the pane's extension: the file pi is on now, read from pi and told to the caller.
          if (request?.type === "extension_ui_request" && request.method === "setStatus" && request.statusKey === SESSION_STATUS && opts.onSession) {
            const told = opts.onSession;
            void ask({ type: "get_state" }, ASK_MS).then((state) => {
              const file = (state.data as { sessionFile?: unknown } | undefined)?.sessionFile;
              if (state.success === true && typeof file === "string") told(file);
            }, (error: unknown) => log?.(`pi-attach: the session pi switched to could not be read: ${redact((error as Error)?.message ?? String(error))}`));
          }
        }
        if (line.includes(`"${OWN}`)) {
          const message = objectOf(line);
          const waiter = typeof message?.id === "string" ? waiting.get(message.id) : undefined;
          if (message && waiter) {
            waiting.delete(message.id as string);
            waiter(message);
            continue;
          }
        }
        const sent = clientLine(line);
        if (sent === undefined) continue;
        toClients(sent.includes('"fullOutputPath"') ? withSandboxOutputs(sent, spill, keepOutput) : sent);
      }
    });
    const ask = (command: Record<string, unknown>, ms: number) => new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = `${OWN}${randomBytes(6).toString("hex")}`;
      const timer = setTimeout(() => (waiting.delete(id), reject(new Error(`pi did not answer in ${ms / 1000} s: ${redact(tail.slice(-600))}`))), ms);
      waiting.set(id, (line) => (clearTimeout(timer), resolve(line)));
      void exited.then((why) => (clearTimeout(timer), reject(new Error(why))));
      pi.stdin!.write(`${JSON.stringify({ ...command, id })}\n`);
    });
    // pi is up when it answers: its session, model and extension loaded.
    const state = await ask({ type: "get_state" }, START_MS);
    if (state.success !== true) throw new Error(`pi's first answer was a failure: ${redact(JSON.stringify(state).slice(0, 400))}`);
    const said = state.data as { model?: { id?: string }; sessionFile?: string } | undefined;
    log?.(`pi-attach: pi up on ${said?.model?.id ?? "no model"}${opts.session ? ", its session restored" : ""}`);

    // The front: a WebSocket per client, behind the session's capability token.
    const token = randomBytes(32).toString("base64url");
    const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 << 20 });
    const front = createServer((_req, res) => res.writeHead(426, { connection: "close" }).end());
    front.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (!bearerIs(req.headers.authorization, token)) return void socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      wss.handleUpgrade(req, socket, head, (client) => {
        clients.add(client);
        for (const line of asking.values()) client.send(line);
        clock.attach.start();
        let gone = false;
        const close = () => {
          if (gone) return;
          gone = true;
          clients.delete(client);
          clock.attach.end(Date.now());
        };
        client.on("close", close).on("error", close);
        client.on("message", (data, binary) => {
          if (binary) return;
          // Nothing a client sends throws out of this callback, which would take the runner down: a frame that is no JSON
          // is dropped, and one the front cannot write again as one line (too deep) is refused under its id.
          let command: unknown;
          try {
            command = JSON.parse(data.toString());
          } catch {
            return;
          }
          const taken = clientCommand(command);
          if (!taken) return;
          const { id, type } = command as { id?: unknown; type?: unknown };
          const refuse = (error: string) => {
            try {
              client.send(JSON.stringify({ type: "response", ...(typeof id === "string" ? { id } : {}), ...(typeof type === "string" ? { command: type } : {}), success: false, error }));
            } catch {
              // A client gone as it was answered: nothing to tell it.
            }
          };
          if ("refuse" in taken) return refuse(taken.refuse);
          // One command a frame, written as one line: whatever it held, re-serialised, so no frame can split into two.
          let line: string;
          try {
            line = JSON.stringify(taken.send);
          } catch {
            return refuse(`${type as string} could not be read: it is nested too deep`);
          }
          pi.stdin!.write(`${line}\n`);
          if (type === "extension_ui_response" && typeof id === "string") closed(id, client);
        });
      });
    });
    const bind = opts.live?.bind ?? "127.0.0.1";
    await new Promise<void>((resolve, reject) => front.once("error", reject).listen(0, bind, () => resolve()));
    stops.push(async () => {
      await endClients(clients, ending);
      front.closeAllConnections();
      await new Promise<void>((resolve) => front.close(() => resolve()));
    });
    const port = (front.address() as AddressInfo).port;

    const handed = await opts.hand.put({ cli: PI_CLI, port, token, ...(opts.live ? { host: opts.live.host } : {}) });
    if (!handed) throw new Error("the run's claim is no longer this runner's: no session was handed over");
    stops.push(() => opts.hand.drop());
    log?.(`pi-attach: pi session for run ${opts.runId} on port ${port}`);
    return { stop: stopOnce, ended };
  } catch (error) {
    await stopAll();
    throw error;
  }
}
