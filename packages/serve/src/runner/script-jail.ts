// A codemode script in a jailed child of the run's process (AGENTRUN_SCRIPT_JAIL=required): agentrun-jail (the serve
// package's runas/jail, in the image at /usr/local/bin/agentrun-jail) confines itself (no environment, no descriptor but
// stdio, rlimits, no_new_privs, Landlock to the read set below, seccomp: no sockets, no new processes, no signals or
// reads of another process) and execs Node on the script host (script-host.ts), which runs the script's engine and
// nothing else. The run's process keeps all that decides: the calls the script makes are answered here, at the gate and
// on the journal, as an in-process script's are, and the deadline and the stop are a kill of the child's process group.
//
// The child is untrusted: each line it sends is capped before it is read, the bytes it sends in all are capped, a line
// that is not one of the host's is a kill, and a JavaScript call's id must be the next one, so it can never pick the key
// its call is recorded under. A child that ends before its script's end is the script's failure, in words.
//
// Shared and strict execution require the jail. On a private runner the setting defaults to off: the local engine runs
// in process. A required jail that cannot start refuses the script. After a codemode script, one child of the same
// language is started idle for the next. A workflow job always uses a fresh child.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { type CodemodeRemoteExchange, type CodemodeRemoteMessage, type CodemodeRemoteRequest, MAX_OUTPUT_CHARS, MAX_OUTPUT_ITEMS, RemoteCodemodeSandbox } from "@earendil-works/pi-codemode";
import { strictProcesses } from "../process-confinement.js";
import { servesOthersByEnv } from "../serves-others.js";
import { servePath } from "../serve-file.js";

/** The setting, the binary it names, and the jail's own path in the image. */
export const SCRIPT_JAIL_ENV = "AGENTRUN_SCRIPT_JAIL";
export const SCRIPT_JAIL_PATH_ENV = "AGENTRUN_SCRIPT_JAIL_PATH";
export const SCRIPT_JAIL_BINARY = "/usr/local/bin/agentrun-jail";

export type ScriptJail = { readonly mode: "off" } | { readonly mode: "required"; readonly binary: string } | { readonly mode: "misset"; readonly value: string };

/** Only a private runner may select off. An invalid setting refuses the script. */
export function scriptJailOf(env: NodeJS.ProcessEnv = process.env, shared = false): ScriptJail {
  const value = env[SCRIPT_JAIL_ENV]?.trim() ?? "";
  if (value && value !== "off" && value !== "required") return { mode: "misset", value };
  if (value !== "required" && !shared && !strictProcesses(env) && !servesOthersByEnv(env)) return { mode: "off" };
  return { mode: "required", binary: env[SCRIPT_JAIL_PATH_ENV]?.trim() || SCRIPT_JAIL_BINARY };
}

/** The words of a codemode call that can't run because of the setting or the jail: nothing ran. */
export function unjailedWords(caller: string, why: string): string {
  return `${caller} can't run here: this runner can't jail scripts (${why}), and a script runs jailed or not at all. Nothing was run.`;
}

export const missetWords = (caller: string, value: string) => unjailedWords(caller, `${SCRIPT_JAIL_ENV} is ${JSON.stringify(value.slice(0, 80))}, which is neither off nor required`);

export type ScriptLanguage = "javascript" | "python";

/** The engine package each language's host loads. */
type Engine = ScriptLanguage | "workflow";
const ENGINES: Record<Engine, string> = { workflow: "quickjs-wasi", javascript: "@earendil-works/pi-codemode", python: "@pydantic/monty" };

/** An engine this install lacks (Python's Monty is opt-in). */
export class EngineMissing extends Error {}

// Named from the package's root, never from this module's own URL: the packed bundle (scripts/pack-stage.mjs) puts this
// code in a shared chunk, and the host in a file of its own (ALONE there). tsc's host imports script-values.js beside it;
// the bundle's holds that code, and no such file is there.
const HOST = servePath("dist/runner/script-host.js");
const WORKFLOW_HOST = servePath("dist/runner/code-wasm-worker.js");
const HOST_FILES = [HOST, fileURLToPath(new URL("./script-values.js", pathToFileURL(HOST)))].filter((file) => existsSync(file));

/** The nearest package.json above `file`: Node reads it for the module's type. */
function packageJsonOf(file: string): string | undefined {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
}

/** Where Node finds package `name` from `dir`: the first node_modules/<name> above it, by its real path. */
function packageFrom(name: string, dir: string): string | undefined {
  for (let at = dir; ; at = dirname(at)) {
    const candidate = join(at, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(at) === at) return undefined;
  }
}

/** `root` and each package its dependencies need, by real path (optional and peer dependencies left out). */
function closure(root: string, into: Set<string>): void {
  if (into.has(root)) return;
  into.add(root);
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const found = packageFrom(name, root);
    if (!found) throw new Error(`${name}, a dependency of ${root}, is not installed`);
    closure(found, into);
  }
}

/** The shared objects this Node maps, each by the path it was mapped from: the jailed Node maps the same ones. */
function sharedObjects(): string[] {
  const found = new Set<string>();
  for (const line of readFileSync("/proc/self/maps", "utf8").split("\n")) {
    const path = line.slice(line.indexOf("/"));
    if (line.includes("/") && /\.so(\.\d+)*$/.test(path) && existsSync(path)) found.add(path);
  }
  return [...found];
}

/** Package `name`'s directory, by its real path, as Node resolves it from the host's directory (this module's). */
function engineRoot(name: string): string {
  let file: string;
  try {
    file = fileURLToPath(import.meta.resolve(name));
  } catch (error) {
    if ((error as { code?: unknown }).code === "ERR_MODULE_NOT_FOUND") throw new EngineMissing(`${name} is not installed`);
    throw error;
  }
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest) && (JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown }).name === name) return realpathSync(dir);
    if (dirname(dir) === dir) throw new Error(`${name} resolved to ${file}, in no package of that name`);
  }
}

const readSets = new Map<Engine, string[]>();

/** What the jail lets the child read and run, for `language`: Node, what its loader and OpenSSL read, the host's files
 *  and its package.json, and the engine with its dependencies. EngineMissing where the engine is not installed. */
export function readsFor(language: Engine): string[] {
  const known = readSets.get(language);
  if (known) return known;
  const engine = engineRoot(ENGINES[language]);
  const packages = new Set<string>();
  closure(engine, packages);
  const manifest = packageJsonOf(HOST);
  const reads = [realpathSync(process.execPath), ...sharedObjects(), ...["/etc/ld.so.cache", "/etc/ssl/openssl.cnf", "/usr/lib/ssl/openssl.cnf", "/usr/local/ssl/openssl.cnf"].filter((path) => existsSync(path)), ...(language === "workflow" ? [WORKFLOW_HOST] : HOST_FILES), ...(manifest ? [manifest] : []), ...packages];
  const set = [...new Set(reads)];
  readSets.set(language, set);
  return set;
}

/** The threads a child may start beyond the tasks its uid runs when it starts (the jail's --threads): the host starts
 *  about 13 and no more once ready; the rest is room for the uid's other tasks that start meanwhile, since the kernel
 *  counts every task of the uid (64 left a host short of its own threads on a busy machine). */
export const SCRIPT_THREADS = 256;
/** The most one line of the child may hold before it is read, and the most it may send in all. */
export const CHILD_LINE_MAX = 24 << 20;
export const CHILD_BYTES_MAX = 128 << 20;
const STDERR_KEPT = 2000;

export type Line = Record<string, unknown>;

/** One jailed script host: its lines, capped, one handler at a time; its end, once, in words. */
export class ScriptChild {
  readonly binary: string;
  readonly language: Engine;
  readonly ready: Promise<void>;
  private readonly proc: ChildProcess;
  private chunks: Buffer[] = [];
  private held = 0;
  private sent = 0;
  private stderr = "";
  private handler: ((line: Line) => void) | undefined;
  private endWhy: string | undefined;
  private own: { readonly signal: NodeJS.Signals | null } | undefined;
  private whole = false;
  private signalled = false;
  private readonly ends: ((why: string) => void)[] = [];

  constructor(binary: string, language: Engine, reads: readonly string[], cpuSeconds: number) {
    this.binary = binary;
    this.language = language;
    // --parent: this process, so a jail whose caller is already gone runs nothing. Node spawns on its main thread (the
    // event loop's), the thread whose end the child's parent-death signal follows.
    const argv = ["exec", "--parent", String(process.pid), ...reads.flatMap((path) => ["--read", path]), "--cpu", String(cpuSeconds), "--threads", String(SCRIPT_THREADS), "--", realpathSync(process.execPath), "--disable-wasm-trap-handler", ...(language === "workflow" ? ["--max-old-space-size=512", WORKFLOW_HOST] : [HOST]), language];
    // Its own process group (the jail starts a session too): a stop kills the group, whatever the child started.
    this.proc = spawn(binary, argv, { env: {}, stdio: ["pipe", "pipe", "pipe"], detached: true });
    this.proc.stdin!.on("error", () => {});
    this.proc.stderr!.on("data", (chunk: Buffer) => {
      if (this.stderr.length < STDERR_KEPT) this.stderr += chunk.toString("utf8").slice(0, STDERR_KEPT - this.stderr.length);
    });
    this.proc.stdout!.on("data", (chunk: Buffer) => this.take(chunk));
    this.proc.on("error", (error) => this.end(`${binary}: ${error.message}`));
    this.proc.on("close", (code, signal) => {
      // Its first line and its last: a refusal is one line, and a crash's words lead a traceback that runs past what is kept.
      const lines = this.stderr.trim().split("\n").filter(Boolean);
      if (this.endWhy === undefined) this.own = { signal };
      const said = lines.length > 1 ? `${lines[0].slice(0, 200)} … ${lines.at(-1)!.slice(0, 200)}` : lines[0]?.slice(0, 400);
      this.end(said ?? `the script's sandbox ended (${code !== null ? `exit code ${code}` : `signal ${signal}`})`);
    });
    this.ready = new Promise<void>((resolve, reject) => {
      this.handler = (line) => (line.t === "ready" ? resolve() : this.kill("its sandbox said something before it was ready"));
      this.onEnd(reject.bind(undefined) as (why: string) => void);
    }).then(
      () => {
        this.handler = undefined;
      },
      (why: unknown) => {
        throw new Error(String(why));
      },
    );
  }

  /** The child's pid, the leader of its process group. */
  get pid(): number | undefined {
    return this.proc.pid;
  }

  /** Why the child is gone or was stopped; undefined while it runs. */
  get gone(): string | undefined {
    return this.endWhy;
  }

  /** Its script's end was read: what it does after cuts nothing. */
  scriptEnded(): void {
    this.whole = true;
  }

  /** Whether it ended by itself or by another's signal, before its script did: never stopped by this process. */
  get died(): boolean {
    return this.own !== undefined && !this.whole;
  }

  /** Whether a signal a machine's stop sends ended it. */
  get stopSignalled(): boolean {
    return this.own?.signal === "SIGTERM" || this.own?.signal === "SIGINT" || this.own?.signal === "SIGHUP";
  }

  onLine(handler: (line: Line) => void): void {
    this.handler = handler;
  }

  onEnd(listener: (why: string) => void): void {
    if (this.endWhy !== undefined) listener(this.endWhy);
    else this.ends.push(listener);
  }

  send(line: Line): void {
    if (this.endWhy === undefined) this.proc.stdin!.write(`${JSON.stringify(line)}\n`);
  }

  /** Stops reading its lines (the parent works on one), or reads them again. */
  pause(): void {
    this.proc.stdout!.pause();
  }

  resume(): void {
    this.proc.stdout!.resume();
  }

  /** Kills the child's process group, once and only while its leader is unreaped (after, the pid may be another's);
   *  `why` is its end. */
  kill(why: string): void {
    this.end(why);
    const pid = this.proc.pid;
    if (pid === undefined || this.signalled || this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    this.signalled = true;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // Gone already.
      }
    }
  }

  /** Whether the child keeps this process alive: an idle one waiting for a script does not. */
  keepsAlive(on: boolean): void {
    for (const handle of [this.proc, this.proc.stdin, this.proc.stdout, this.proc.stderr] as ({ ref?(): void; unref?(): void } | null)[]) {
      if (on) handle?.ref?.();
      else handle?.unref?.();
    }
  }

  private end(why: string): void {
    if (this.endWhy !== undefined) return;
    this.endWhy = why;
    for (const listener of this.ends.splice(0)) listener(why);
  }

  private take(chunk: Buffer): void {
    if (this.endWhy !== undefined) return;
    this.sent += chunk.length;
    if (this.sent > CHILD_BYTES_MAX) return this.kill(`the script's sandbox sent more than ${CHILD_BYTES_MAX} bytes, the most a script may`);
    let start = 0;
    for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, start)) {
      const piece = chunk.subarray(start, newline);
      start = newline + 1;
      if (this.held + piece.length > CHILD_LINE_MAX) return this.kill(`the script's sandbox sent a line longer than ${CHILD_LINE_MAX} bytes`);
      const text = Buffer.concat([...this.chunks, piece]).toString("utf8");
      this.chunks = [];
      this.held = 0;
      let line: unknown;
      try {
        line = JSON.parse(text);
      } catch {
        return this.kill("the script's sandbox sent a line that is not JSON");
      }
      if (line === null || typeof line !== "object" || Array.isArray(line)) return this.kill("the script's sandbox sent a line that is not an object");
      if (!this.handler) return this.kill("the script's sandbox sent a line nothing waited for");
      // A handler that throws on what the child sent stops the child, never the run's process.
      try {
        this.handler(line as Line);
      } catch (error) {
        return this.kill(`the script's sandbox sent a line the runner could not read (${error instanceof Error ? error.name : "an error"})`);
      }
      if (this.endWhy !== undefined) return;
    }
    const rest = chunk.subarray(start);
    this.held += rest.length;
    if (this.held > CHILD_LINE_MAX) return this.kill(`the script's sandbox sent a line longer than ${CHILD_LINE_MAX} bytes`);
    if (rest.length) this.chunks.push(rest);
  }
}

/** The idle child started after a script, for the next one of its language. */
let warm: ScriptChild | undefined;
let warmOn = true;
process.once("exit", () => warm?.kill("the run's process exited"));

/** Whether a child is started idle after each script (on unless a test turns it off). */
export function keepWarmChild(on: boolean): void {
  warmOn = on;
  if (!on) {
    warm?.kill("no idle child is kept");
    warm = undefined;
  }
}

/** How long a new child has to say it is ready: one that hasn't by then is one this runner can't jail. */
export const SCRIPT_READY_MS = 30_000;

/** A jailed host for one `language` script, ready: the idle one if it is that language's and jail's and alive, else a new one. It
 *  rejects, in the jail's or the system's words, when the child ends before it is ready; with `signal`'s reason when the
 *  call is stopped first; and in words when it isn't ready in `readyMs`. Each time the child is killed. A child ended
 *  before it was ready by a signal a machine's stop sends was handed no script: one more is started, once, in the same time. */
export async function scriptChild(binary: string, language: Engine, cpuSeconds: number, signal: AbortSignal, readyMs = SCRIPT_READY_MS): Promise<ScriptChild> {
  // A call stopped already starts no child, and leaves the idle one for the next.
  signal.throwIfAborted();
  let child = warm?.language === language && warm.binary === binary && warm.gone === undefined ? warm : undefined;
  if (warm && warm !== child) warm.kill("an idle child of another language or jail");
  warm = undefined;
  const started = performance.now();
  for (let again = false; ; again = true) {
    child ??= new ScriptChild(binary, language, readsFor(language), cpuSeconds);
    child.keepsAlive(true);
    try {
      await readyOrNot(child, signal, again ? Math.max(0, Math.ceil(readyMs - (performance.now() - started))) : readyMs);
      return child;
    } catch (error) {
      child.kill(error instanceof Error ? error.message : String(error));
      if (again || signal.aborted || !child.stopSignalled) throw error;
      child = undefined;
    }
  }
}

/** `child.ready`, or `signal`'s stop (its reason), or `ms` gone by (in words): whichever comes first. */
function readyOrNot(child: ScriptChild, signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => settle(new Error(`its sandbox was not ready in ${ms / 1000} s`)), ms);
    const stopped = () => settle(signal.reason ?? new Error("its script was stopped"));
    function settle(error?: unknown) {
      clearTimeout(timer);
      signal.removeEventListener("abort", stopped);
      if (error === undefined) resolve();
      else reject(error);
    }
    // The ready promise's end is handled first, so its rejection when the child is killed is never left unhandled.
    child.ready.then(
      () => settle(),
      (error: unknown) => settle(error ?? new Error("its sandbox ended before it was ready")),
    );
    if (signal.aborted) return stopped();
    signal.addEventListener("abort", stopped, { once: true });
  });
}

/** A script's child, done with: killed, and an idle one of its language started for the next script. */
export function scriptChildDone(child: ScriptChild, binary: string, cpuSeconds: number): void {
  child.kill("its script ended");
  if (!warmOn || warm) return;
  let next: ScriptChild;
  try {
    next = new ScriptChild(binary, child.language, readsFor(child.language), cpuSeconds);
  } catch {
    return;
  }
  next.keepsAlive(false);
  next.ready.catch(() => {});
  next.onEnd(() => {
    if (warm === next) warm = undefined;
  });
  warm = next;
}

/** A value a child sent, in the parent's words: a number, boolean or null as it is, a string quoted and cut, else only
 *  its kind. Never JSON.stringify of a child's array or object: nested deep enough, it overflows the stack. */
function shown(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value.slice(0, 80));
  if (value === null || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/** Why a batch of the JavaScript host's messages is not one pi-codemode's VM sends, or undefined: each call's id the
 *  next (1, 2, ...), the output within the VM's own caps. pi-codemode's Execution checks the rest of the bridge. */
function jsChecks(): (messages: readonly unknown[]) => string | undefined {
  let nextCall = 1;
  let items = 0;
  let chars = 0;
  return (messages) => {
    // The VM waits on each call's answer: a batch holds one call at most (the exchange answers only its first).
    if (messages.filter((message) => (message as { type?: unknown } | null)?.type === "call").length > 1) return "two calls in one exchange";
    for (const message of messages) {
      if (message === null || typeof message !== "object") return "a message that is not an object";
      const m = message as Record<string, unknown>;
      switch (m.type) {
        case "call":
          if (m.id !== nextCall) return `a call numbered ${shown(m.id)} where ${nextCall} was next`;
          nextCall += 1;
          if (typeof m.name !== "string" || m.name.length > 1024 || (m.target !== "tool" && m.target !== "global") || (m.args !== undefined && typeof m.args !== "string")) return "a malformed call";
          break;
        case "output": {
          const item = m.item as Record<string, unknown> | null | undefined;
          items += 1;
          if (item?.type === "text" && typeof item.text === "string") chars += item.text.length;
          else if (!(item?.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string" && item.mimeType.length <= 255)) return "a malformed output item";
          if (items > MAX_OUTPUT_ITEMS || chars > MAX_OUTPUT_CHARS) return "more output than a script may show";
          break;
        }
        case "started":
        case "idle":
        case "done":
        case "crash":
          break;
        case "failure": {
          const error = m.error as Record<string, unknown> | null | undefined;
          if (typeof error?.kind !== "string" || typeof error.message !== "string") return "a malformed failure";
          break;
        }
        default:
          return `a message of type ${shown(m.type)}`;
      }
    }
    return undefined;
  };
}

const PROTOCOL = (what: string) => `the script's sandbox sent ${what}, which a script host never sends; it was stopped`;

/** One execution's VM in `child`, over pi-codemode's remote exchange: each batch the host sends, checked, goes to the
 *  execution here, and its reply goes back. Rejects with the child's end when it ends before the script's. */
function serveIn(child: ScriptChild, request: CodemodeRemoteRequest, exchange: CodemodeRemoteExchange): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = jsChecks();
    child.onEnd((why) => reject(new Error(why)));
    child.onLine((line) => {
      if (line.t === "end") return child.scriptEnded(), resolve();
      if (line.t !== "x" || !Number.isSafeInteger(line.k) || !Array.isArray(line.m)) return child.kill(PROTOCOL("a line of no kind it has"));
      const bad = check(line.m as unknown[]);
      if (bad) return child.kill(PROTOCOL(bad));
      exchange(line.m as CodemodeRemoteMessage[]).then(
        (reply) => child.send({ t: "r", k: line.k, m: reply }),
        (error: unknown) => child.kill(`the script's bridge failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    });
    child.send({ t: "js", request });
  });
}

/** pi-codemode's sandbox with its VM in a jailed child (its remote seam): the same API and results as CodemodeSandbox,
 *  the execution and its determinism kept here. Closing it kills the child, which a computing VM would not hear. */
export class JailedCodemodeSandbox extends RemoteCodemodeSandbox {
  private readonly child: ScriptChild;

  constructor(child: ScriptChild, options: { memoryLimitBytes: number }) {
    super({ memoryLimitBytes: options.memoryLimitBytes, interruptBudget: Number.MAX_SAFE_INTEGER, remote: () => ({ execute: (request, exchange) => serveIn(child, request, exchange) }) });
    this.child = child;
  }

  override async close(): Promise<void> {
    await super.close();
    this.child.kill("its script ended");
  }
}
