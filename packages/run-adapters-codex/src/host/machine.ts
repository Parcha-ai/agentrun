// The local session machine, written for AgentRun: where a session's Codex runs when the host runs it on its own box.
//  - The session gets private directories under its own directory (home, config, codex-home, tmp, cache; mode 0700).
//    Its working directory is the host's workspace when the host names one (`cwd`), where the host's file tools write,
//    and otherwise an empty one of its own (`work`). Codex keeps nothing there (its state is in codex-home), and a
//    tool-less Codex reads nothing there itself.
//    A seed of files the host gives is in one of them at the start of every drive: written at acquire and after each wipe.
//    So is Codex's bundled model catalog without its own apply_patch, when the host asks for it (`catalog`, ../catalog.ts).
//  - A child's environment is an allowlist: PATH, LANG and TZ from this process, plus what the harness names (its homes,
//    and the per-session proxy key). Nothing else is inherited, so no provider key, token or host secret reaches it.
//  - A child's git stops at the session's directory and at a workspace's parent (GIT_CEILING_DIRECTORIES), and the host may start every child under its
//    own confinement, in front of the command.
//  - Each child runs in its own process group, which kill() and close() end whole, and dies with this process: started
//    with a watch on its parent (./host's parentWatched, inside the host's confinement), so a host that is SIGKILLed,
//    and runs no close, leaves no Codex behind.
//  - The model proxy (@parcha/agentrun-kernel/host, with the Codex policy) starts with the machine and stops with it. It
//    checks that the session's key comes from a process this machine spawned, not from one of its children
//    (ModelProxyOptions.peers).
//  - With `egress`, every child runs in the network-only jail and reaches that proxy alone (egress.ts).
import { spawn as spawnChild, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { createInterface } from "node:readline";
import { FileTail } from "@parcha/agentrun-kernel/process";
import { childOf } from "./childless.js";
import type { AcquireMachine, AcquireMachineRequest, CacheDir, CacheFile, KillSignal, MachineSpawn, MachineTail, SessionMachine, SessionProcess } from "./process.js";
import { brandMachine } from "./process.js";
import { childRunning, parentWatched, peerModeOf, watchedEnv, watchedProcessOf, startModelProxy, type ModelProxyHooks, type ModelProxyOptions, type ParentWatch } from "@parcha/agentrun-kernel/host";
import type { CapCut } from "@parcha/agentrun-kernel";
import { type CodexEgress, EgressRefused, endInJail, jailed, jailRefused } from "./egress.js";
import { type Announce, codexPolicy, withWebSearches } from "./policy.js";
import type { TomlValue } from "../config.js";
import { codexCellLine, UNWATCHED } from "../scripts.js";
import { type CodexCommand, MODEL_CATALOG_FILE, patchlessCatalog } from "../catalog.js";
import { readStateSeed } from "../state-seed.js";

/** The variables a child takes from this process, when they are set. */
export const INHERITED_ENV = Object.freeze(["PATH", "LANG", "TZ"] as const);
const DIRS: readonly CacheDir[] = ["home", "config", "codex-home", "tmp", "cache"];
const STDERR_TAIL = 8 * 1024;
/** The most calls whose cell is kept (MachineCells): the oldest go first. */
const CELLS_KEPT = 65_536;

/** app-server's stderr as its lines come: the tail of what it says, and, apart from it, the call and cell each line of
 *  Codex's cell log names (scripts.ts codexCellLine), which `named` is told. */
function stderrReader(named: (id: string, cell: string) => void) {
  let tail = "";
  let part = "";
  /** What becomes of the rest of a line already longer than the tail, as its start said: said too, or dropped with it. */
  let long: "said" | "dropped" | undefined;
  const say = (text: string) => void (tail = (tail + text).slice(-STDERR_TAIL));
  /** Whether `line` (a whole one, or a long one's start) is of the cell log, telling `named` the cell it names. */
  const cellLog = (line: string): boolean => {
    const said = codexCellLine(line);
    if (said) named(said.id, said.cell);
    return said !== undefined;
  };
  return {
    push(chunk: string): void {
      if (long) {
        const end = chunk.indexOf("\n") + 1;
        if (long === "said") say(end ? chunk.slice(0, end) : chunk);
        if (!end) return;
        long = undefined;
        chunk = chunk.slice(end);
      }
      const lines = (part + chunk).split("\n");
      part = lines.pop()!;
      for (const line of lines) if (!cellLog(line)) say(`${line}\n`);
      // A line with no end in sight is not held: its start says which it is, for all of it.
      if (part.length > STDERR_TAIL) {
        long = cellLog(part) ? "dropped" : "said";
        if (long === "said") say(part);
        part = "";
      }
    },
    /** What was said apart from the cell log, a line still being written included. */
    tail: (): string => (codexCellLine(part) === undefined ? (tail + part).slice(-STDERR_TAIL) : tail),
    add: say,
  };
}

/** One of a session's private directories under its own directory `dir`, where the local machine makes it. */
export const sessionDir = (dir: string, which: CacheDir): string => join(normalize(dir), which);

/** Files one of the machine's private directories holds at the start of every drive: each file's text by its path
 *  relative to that directory. */
export interface MachineSeed {
  dir: CacheDir;
  files: Readonly<Record<string, string>>;
}

/** The seed's files as the machine writes them; throws, naming the first path that is not a plain relative path inside
 *  its directory (empty, absolute, a backslash or NUL, an empty part, or a part that starts with a dot, `..` among them),
 *  or a directory that is not one of the machine's private ones. */
function seedFiles(seed: MachineSeed | undefined): readonly CacheFile[] {
  if (seed === undefined) return [];
  if (!DIRS.includes(seed.dir)) throw new Error(`agentrun-harness-codex: a seed goes in one of the machine's private directories (${DIRS.join(", ")}), not ${JSON.stringify(String(seed.dir).slice(0, 40))}`);
  const encoder = new TextEncoder();
  return Object.entries(seed.files).map(([path, text]) => {
    if (!path || path.startsWith("/") || /[\\\0]/.test(path) || path.split("/").some((part) => part === "" || part.startsWith("."))) throw new Error(`agentrun-harness-codex: the seed path ${JSON.stringify(path.slice(0, 80))} is not a plain relative path inside ${seed.dir}`);
    if (typeof text !== "string") throw new Error(`agentrun-harness-codex: the seed file ${JSON.stringify(path.slice(0, 80))} is not text`);
    return { path, bytes: encoder.encode(text) };
  });
}

export interface LocalMachineOptions {
  /** The session's own directory. The machine makes its private directories in it and deletes only those. One machine
   *  holds it at a time (a lease, in this process and in its numbered lease files `.lease-<n>`): an acquire on a
   *  directory another machine holds waits for that one's close, up to `leaseWaitMs`, then refuses. */
  dir: string;
  /** How long an acquire waits for the machine that holds its directory to close (LEASE_WAIT_MS). */
  leaseWaitMs?: number;
  /** Codex's working directory: the host's workspace (absolute), where its file tools confine. Default `<dir>/work`.
   *  Never wiped: a drive wipes only the private directories. */
  cwd?: string;
  /** Start every child of the session (Codex) under the host's confinement. */
  confine?: ConfineChild;
  /** Hold the network of every child of the session to the session's model proxy, or start none (egress.ts). */
  egress?: CodexEgress;
  /** How a child is tied to this process (default what the machine supports; tests force the shim). */
  parentWatch?: ParentWatch;
  /** Codex's own sub-agents: each one's thread is read apart (SessionMachine.thread), its requests told by it. Default off. */
  subagents?: boolean;
  /** Codex's own web search, live: Codex's config says `web_search = "live"` (`configure`), and the proxy admits the tool
   *  Codex then sends and adds each search to the price. Default off. */
  webSearch?: "live";
  /** With `webSearch`: whether the host lets the session search now, asked before each request that offers it
   *  (CodexPolicyOptions.searchAllowed). */
  searchAllowed?: () => Promise<boolean>;
  /** The model proxy: the runner's hooks, the provider's price, and the session's tools and limits; its route comes
   *  from the harness. */
  proxy: {
    hooks: ModelProxyHooks;
    /** What the window has left since the last answer (CodexHarnessOptions.turn), which the proxy opens with each answer's facts. */
    turn?: ModelProxyOptions["turn"];
    /** What the window has left for the results since the last answer (CodexPolicyOptions.resultRoom). */
    resultRoom?: () => number | undefined;
    tools: readonly string[];
    price?: ModelProxyOptions["price"];
    maxOutputTokens?: number;
    /** On a person's ChatGPT plan: its rules (CodexPolicyOptions.plan). */
    plan?: boolean;
    /** The reasoning its requests leave out (CodexPolicyOptions.sealedByOthers). */
    sealedByOthers?: ReadonlySet<string>;
    credentialRefused?: ModelProxyOptions["credentialRefused"];
    planRefused?: ModelProxyOptions["planRefused"];
    /** Headers the host adds to every forwarded request (a gateway's spend-logs metadata). */
    headers?: ModelProxyOptions["headers"];
    gateway?: ModelProxyOptions["gateway"];
    log?: ModelProxyOptions["log"];
    fetch?: typeof fetch;
    /** How long the provider may send nothing on a request before the proxy stops it (ModelProxyOptions.stallMs). */
    stallMs?: number;
  };
  /** For tests: the process environment the allowlist reads. Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Files one of the session's private directories holds at the start of every drive: written when the machine is
   *  acquired and again after every wipe, which the harness runs before it starts Codex. Its paths are checked here. */
  seed?: MachineSeed;
  /** The binary the session runs, when its built-ins are off: Codex's own apply_patch, which then has no environment to run
   *  in, is offered to no model. Its bundled catalog without it (../catalog.ts) is read once per binary, written in codex-home
   *  with the seed and named in Codex's config (`configure`, `model_catalog_json`); one that can't be read is logged, and the
   *  session runs on Codex's own. */
  catalog?: CodexCommand;
  /** Codex's state databases as the host made them for this binary (../state-seed.ts, in `<root>/<version>`): read at
   *  acquire, and written into codex-home with the seed, each a file of the session's own (mode 0600), so app-server
   *  starts on them instead of making and migrating its own. Read only when the folder and its files are `owner`'s,
   *  written by no one else, and stamped for `version` and `sha256` (the binary the session runs, as checked); else
   *  Codex makes its own, as without one, and `log` says why. */
  stateSeed?: { root: string; version: string; sha256: string; owner: number; log?: (message: string, fields?: Record<string, unknown>) => void } | { files: readonly CacheFile[] };
}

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

/** The command `confine` makes of `child`, refused unless it ends with the child's command and arguments unchanged. */
export function confined(child: ChildCommand, confine: ConfineChild | undefined): ChildCommand {
  if (!confine) return child;
  const out = confine({ command: child.command, args: [...child.args] });
  const argv = [out?.command, ...(Array.isArray(out?.args) ? out.args : [])];
  const tail = argv.slice(argv.length - child.args.length - 1);
  const kept = argv.length > child.args.length + 1 && tail.length === child.args.length + 1 && tail.every((a, i) => a === (i === 0 ? child.command : child.args[i - 1]));
  if (typeof out?.command !== "string" || !argv.every((a) => typeof a === "string") || !kept) throw new Error("agentrun-harness-codex: the host's confinement must start the child's own command and arguments, after its own");
  return { command: out.command, args: out.args };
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

/** A path inside `base`, from a relative one; anything that would leave it throws. */
function inside(base: string, rel: string): string {
  if (typeof rel !== "string" || !rel || isAbsolute(rel) || rel.includes("\0")) throw new Error(`agentrun-harness-codex: ${JSON.stringify(String(rel).slice(0, 80))} is not a relative path`);
  const path = normalize(join(base, rel));
  if (!path.startsWith(base + sep)) throw new Error(`agentrun-harness-codex: ${JSON.stringify(rel.slice(0, 80))} leaves the session's directory`);
  return path;
}

/** In front of a child that holds the platform's stop signals (MachineSpawn.holdStops): env blocks them and execs the
 *  child in place, the same pid. A command Codex starts itself has them blocked too, so this is for one that starts none. */
const HOLD_STOPS = ["/usr/bin/env", "--block-signal=TERM,INT,HUP"] as const;
let canHoldStops: boolean | undefined;
const holdsStops = () => (canHoldStops ??= process.platform === "linux" && spawnSync(HOLD_STOPS[0], [HOLD_STOPS[1], "true"], { env: {} }).status === 0);

/** Start a child of the session, ended when this process ends. Its git stops at `ceiling` (the session's directory): it never looks for a repository
 *  above the session, in a parent the model could write, whose branch and remote would otherwise reach the records. */
function start(options: MachineSpawn, from: Readonly<Record<string, string | undefined>>, cwd: string, ceiling: string, { confine, parentWatch: watch, egress }: Pick<LocalMachineOptions, "confine" | "parentWatch" | "egress">, admit?: (pid: number | Promise<number | undefined>) => void, port?: number, named: (id: string, cell: string) => void = () => {}): SessionProcess {
  // The watch is inside the confinement, so it is set after any switch of user the prefix makes.
  const held = Boolean(options.holdStops) && holdsStops();
  const own = { command: options.command, args: options.args ?? [] };
  const inner = held ? { command: HOLD_STOPS[0], args: [HOLD_STOPS[1], own.command, ...own.args] } : own;
  const env = { ...childEnv(from, options.env), GIT_CEILING_DIRECTORIES: ceiling };
  // The jail is itself the watch on this process (egress.ts), in place of parentWatched's.
  const run = confined(egress ? jailed(egress, inner, env, port) : parentWatched(inner, watch), confine);
  const child = spawnChild(run.command, run.args, {
    cwd: options.cwd ?? cwd,
    env: egress ? env : watchedEnv(env, watch),
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // Named to the model proxy before this turn of the event loop ends, so before the child can have asked it anything: the
  // process Codex runs in, under the parent watch (watchedProcessOf: the same pid under setpriv, the shim's child under
  // the shim), or the jail's child.
  if (child.pid !== undefined) admit?.(egress ? childRunning(child.pid, own.command) : watchedProcessOf(child.pid, watch));
  const stderr = stderrReader(named);
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => stderr.push(chunk));
  child.stdin!.on("error", () => {});
  let done = false;
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("error", (err) => {
      stderr.add(`\n${String(err.message)}`);
      done = true;
      resolve({ code: null, signal: null });
    });
    child.once("close", (code, signal) => {
      done = true;
      resolve(egress ? endInJail({ code, signal }) : { code, signal });
    });
  });
  const kill = (signal: KillSignal = "SIGTERM") => {
    if (done || child.pid === undefined) return;
    // A held stop would stay pending for ever: the child is ended outright.
    const sent = held && (signal === "SIGTERM" || signal === "SIGINT") ? "SIGKILL" : signal;
    try {
      process.kill(-child.pid, sent);
    } catch {
      try { child.kill(sent); } catch { /* gone */ }
    }
  };
  if (options.signal) {
    const signal = options.signal;
    const onAbort = () => kill("SIGKILL");
    if (signal.aborted) kill("SIGKILL");
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      // Off once the child is gone: the signal can outlive it (a session's), and the listener holds the child's frame.
      void exited.then(() => signal.removeEventListener("abort", onAbort));
    }
  }
  const reader = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  return {
    send: (line) => {
      if (done || !child.stdin!.writable) return false;
      return child.stdin!.write(`${JSON.stringify(line)}\n`) || true;
    },
    end: () => child.stdin!.end(),
    lines: () => reader[Symbol.asyncIterator]() as unknown as AsyncIterable<string> & AsyncIterator<string>,
    exited,
    stderrTail: () => stderr.tail(),
    alive: () => !done,
    kill,
  };
}

/**
 * A child's sends with no `turn/start` once the drive is stopped: no turn starts after a stop. Whether a placed prompt
 * reached Codex is its rollout's to say (the settle reads it as the session keeps it): Codex answers turn/start before it
 * writes the user message, so a stop just after the send can kill it with the prompt unrecorded. Every other line goes
 * unchanged, in order, at once (the stop's own `turn/interrupt` too).
 */
export function withoutTurnsAfterStop<P extends Pick<SessionProcess, "send">>(proc: P, signal: AbortSignal): P {
  const send = proc.send.bind(proc);
  return {
    ...proc,
    send(line: Parameters<P["send"]>[0]) {
      if (signal.aborted && (line as { method?: unknown })?.method === "turn/start") return true;
      return send(line);
    },
  } as P;
}

/** How long an acquire waits by default for the machine that holds its directory to close: a session's close kills its
 *  Codex and waits for its tool calls, well within this. */
export const LEASE_WAIT_MS = 30_000;

/** The session directories a machine of this process holds (by their real path), each with what its close settles. */
const leases = new Map<string, Promise<void>>();

/** Whether process `pid` is there (one of another user's included). */
const alive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Resolves when `held` settles or `ms` pass, whichever is first; rejects when `signal` aborts. Leaves nothing behind. */
const waitOn = (held: Promise<void> | undefined, ms: number, signal: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      done();
      reject(signal.reason);
    };
    const timer = setTimeout(() => (done(), resolve()), Math.max(0, ms));
    signal.addEventListener("abort", onAbort, { once: true });
    void held?.then(() => (done(), resolve()));
  });

/** A lease file: `.lease-<n>`, n counting the machines that held the directory. */
const LEASE_FILE = /^\.lease-([1-9][0-9]*)$/;

/**
 * The newest lease file in `base`: its number (0 when there is none) and the pid it holds (0 once released). A file of
 * that name this harness cannot have made is refused, not read: one numbered past the largest safe integer (the next
 * number would be the same one, and the acquire would loop on it without yielding), a link (opened without following
 * it) or anything but a regular file (a FIFO's read would block the process).
 */
function newestLease(base: string): { n: number; pid: number } {
  let n = 0;
  for (const name of readdirSync(base)) {
    const m = LEASE_FILE.exec(name);
    if (!m) continue;
    if (!Number.isSafeInteger(Number(m[1]) + 1)) throw notALease(base, name, "its number is past the last one a lease takes");
    n = Math.max(n, Number(m[1]));
  }
  if (n === 0) return { n, pid: 0 };
  const name = `.lease-${n}`;
  let fd: number;
  try {
    fd = openSync(join(base, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") throw notALease(base, name, "it is a link");
    throw err;
  }
  try {
    if (!fstatSync(fd).isFile()) throw notALease(base, name, "it is not a regular file");
    return { n, pid: Number(readFileSync(fd, "utf8")) };
  } finally {
    closeSync(fd);
  }
}

const notALease = (base: string, name: string, why: string): Error =>
  new Error(`agentrun-harness-codex: ${name} in the session directory ${base} is not a lease file this harness made (${why}): remove it to use the directory`);

/** `file` made with this pid in it, whole at once (a link of a written file), unless it is there: then false. */
function claim(file: string): boolean {
  const written = `${file}.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeFileSync(written, String(process.pid), { flag: "wx", mode: 0o600 });
  try {
    linkSync(written, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    rmSync(written, { force: true });
  }
}

/**
 * `base` held by the machine being acquired, alone: in this process (the leases map, by its real path, so a link to it
 * is the same directory) and against any other (its lease files). The newest lease file holds the pid of the machine's
 * process, or nothing once released; one released, or whose process is gone, is followed by the next number, made at
 * once with O_EXCL. A lease file is never removed or made again, so of the processes that find the same one free, one
 * makes the next and the others see it; none can take a lease file another one made. Another holder is waited for, up
 * to `waitMs` and while `signal` holds, then refused. The release it resolves with is idempotent.
 */
async function lease(base: string, signal: AbortSignal, waitMs: number): Promise<() => void> {
  const key = realpathSync(base);
  const end = Date.now() + waitMs;
  for (;;) {
    signal.throwIfAborted();
    const held = leases.get(key);
    if (!held) {
      const newest = newestLease(base);
      // No machine of this process holds it, so a lease of this pid's is one an earlier process of the same pid left.
      if (newest.pid === process.pid || !alive(newest.pid)) {
        const file = join(base, `.lease-${newest.n + 1}`);
        // Another took this number first: look at the newest again at once.
        if (!claim(file)) continue;
        let release!: () => void;
        leases.set(key, new Promise<void>((resolve) => (release = resolve)));
        let done = false;
        return () => {
          if (done) return;
          done = true;
          try {
            truncateSync(file, 0);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          } finally {
            leases.delete(key);
            release();
          }
        };
      }
    }
    const left = end - Date.now();
    if (left <= 0) throw new Error(`agentrun-harness-codex: the session directory ${base} is held by another session's machine, still open after ${waitMs} ms: a session's Codex never shares its directory`);
    // In this process its close is waited for; another process's is looked for again shortly.
    await waitOn(held, held ? left : Math.min(left, 100), signal);
  }
}

/** What the model proxy's answers and the rollout's lines say of one thread, as code mode reads it. */
function threadView() {
  // The code-mode `exec` the model proxy's latest answer carried: set while the answer passes, before Codex has it.
  let announced: string | undefined;
  // The script of the last `exec` announced, by its call id: what the host's record of that exec shows.
  let script: { callId: string; input: string } | undefined;
  let open = 0;
  const rolloutListeners: ((line: string) => void)[] = [];
  const answerListeners: ((exec?: string) => void)[] = [];
  const wordsListeners: ((id: string) => void)[] = [];
  const answeredListeners: ((callIds: readonly string[]) => void)[] = [];
  const againListeners: ((again: boolean) => void)[] = [];
  let unclear: ((answer: string) => Promise<boolean>) | undefined;
  const announce: Announce = {
    lost: async (answer) => (await unclear?.(answer)) ?? false,
    // The cost is liveness, not safety: after an overlap a never call is declined until the next single answer, which the model's
    // next wait or exec gives.
    // A second answer that starts while one is open (a background call beside the turn) makes every tie ambiguous until both have
    // ended: which of them carried which exec cannot be told. A failed watch, likewise, stands for an exec not seen.
    response: () => {
      open += 1;
      announced = open > 1 ? UNWATCHED : undefined;
      for (const listener of answerListeners) listener();
    },
    words: (id) => {
      for (const listener of wordsListeners) listener(id);
    },
    exec: (callId, input) => {
      script = { callId, input: input ?? "" };
      announced = open > 1 || announced === UNWATCHED ? UNWATCHED : callId;
      for (const listener of answerListeners) listener(callId);
    },
    failed: () => void (announced = UNWATCHED),
    end: () => void (open = Math.max(0, open - 1)),
    askedAgain: (again) => {
      for (const listener of againListeners) listener(again);
    },
    answered: (callIds) => {
      for (const listener of answeredListeners) listener(callIds);
    },
  };
  const reads: Pick<SessionMachine, "announcedExec" | "announcedInput" | "onRolloutLine" | "onAnswer" | "onAskedAgain" | "onWords" | "onAnswered" | "onUnclear"> = {
    onUnclear: (ask) => void (unclear = ask),
    announcedExec: () => announced,
    announcedInput: (callId) => (script?.callId === callId ? script.input : undefined),
    onRolloutLine: (listener) => void rolloutListeners.push(listener),
    onAnswer: (listener) => void answerListeners.push(listener),
    onAskedAgain: (listener) => void againListeners.push(listener),
    onWords: (listener) => void wordsListeners.push(listener),
    onAnswered: (listener) => void answeredListeners.push(listener),
  };
  return { announce, reads, line: (line: string) => rolloutListeners.forEach((listener) => listener(line)) };
}

/** A machine factory for sessions under `options.dir`: each acquire makes the directories fresh and starts a proxy. */
export function localMachine(options: LocalMachineOptions): AcquireMachine {
  const from = options.env ?? process.env;
  const seeded = seedFiles(options.seed);
  return async ({ ctx, model }) => {
    if (!model) throw new Error("agentrun-harness-codex: the harness gave the machine no model route");
    const base = normalize(options.dir);
    if (!isAbsolute(base)) throw new Error("agentrun-harness-codex: the session directory must be an absolute path");
    mkdirSync(base, { recursive: true, mode: 0o700 });
    // Before anything is written in it: a session still open on the directory (a session of the same key opened again
    // while the first one closes) would have its codex-home made over, or wiped, under its Codex.
    // A drive's context always has its signal; a bare one (a caller of the factory's own) waits unstopped.
    const release = await lease(base, ctx.signal ?? new AbortController().signal, options.leaseWaitMs ?? LEASE_WAIT_MS);
    try {
      return await acquireOn(base, release, ctx, model);
    } catch (err) {
      release();
      throw err;
    }
  };

  async function acquireOn(base: string, release: () => void, ctx: AcquireMachineRequest["ctx"], model: NonNullable<AcquireMachineRequest["model"]>): Promise<SessionMachine> {
    const dirs = Object.fromEntries(DIRS.map((d) => [d, sessionDir(base, d)])) as Record<CacheDir, string>;
    if (options.cwd !== undefined && !isAbsolute(options.cwd)) throw new Error("agentrun-harness-codex: the working directory must be an absolute path");
    const root = options.cwd === undefined ? join(base, "work") : normalize(options.cwd);
    for (const dir of [...Object.values(dirs), root]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    // git stops at the session's directory and, for a workspace outside it, at the workspace's parent.
    const ceiling = [base, ...(root === base || root.startsWith(base + sep) ? [] : [dirname(root)])].join(":");
    const upload = (dir: CacheDir, files: readonly CacheFile[]) => {
      for (const file of files) {
        const path = inside(dirs[dir], file.path);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(path, file.bytes, { mode: file.mode ?? 0o600 });
      }
    };
    // Read in a CODEX_HOME of its own, not the session's, before Codex starts: while the model proxy starts (below).
    const own = join(dirs.cache, "codex-catalog");
    if (options.catalog) mkdirSync(own, { recursive: true, mode: 0o700 });
    const reading = options.catalog ? patchlessCatalog((spawnOptions) => start(spawnOptions, from, root, ceiling, options), options.catalog, { home: dirs.home, tmp: dirs.tmp, own }, ctx.signal) : undefined;
    // Handled from here on: the read can fail (a drive stopped while it runs) before acquire awaits it, while the proxy
    // starts, and a rejection with no handler then ends the process. Acquire still gets that failure where it awaits.
    void reading?.catch(() => {});
    // Whatever else fails first, the read is waited for: nothing it started is left running.
    const settled = () => (reading ?? Promise.resolve()).then(() => {}, () => {});
    let catalog: Uint8Array | undefined;
    // The state databases, read once for the session; never through a link, and only if they are the host's alone.
    // Or the host's own bytes (the adapter checked what binary they are for), as they are: no folder is read.
    const onDisk = options.stateSeed && "root" in options.stateSeed ? options.stateSeed : undefined;
    const state = onDisk ? readStateSeed(onDisk.root, onDisk) : options.stateSeed && "files" in options.stateSeed ? { files: options.stateSeed.files } : undefined;
    if (onDisk && state && "why" in state) onDisk.log?.(`codex: no state seed (${state.why}); Codex makes its own databases`, { root: onDisk.root, version: onDisk.version });
    const stateFiles = state && "files" in state ? state.files : [];
    const seed = () => {
      if (options.seed) upload(options.seed.dir, seeded);
      if (catalog) upload("codex-home", [{ path: MODEL_CATALOG_FILE, bytes: catalog }]);
      // Written, never linked or moved: each a file of this session's own, so what it writes stays in it.
      if (stateFiles.length) upload("codex-home", stateFiles);
    };
    // Before the proxy starts: a seed that cannot be written is refused with nothing left running.
    try {
      seed();
    } catch (err) {
      await settled();
      throw err;
    }

    const key = randomBytes(32).toString("base64url");
    const route = model.options;
    const main = threadView();
    // Each sub-agent's thread by its id: made the first time the proxy or the harness names it.
    const threads = new Map<string, ReturnType<typeof threadView>>();
    const threadOf = (id: string) => {
      let view = threads.get(id);
      if (!view) threads.set(id, (view = threadView()));
      return view;
    };
    const cutListeners: ((stop: { outputTokens?: number; capCut?: CapCut }) => void)[] = [];
    const inflightListeners: ((open: number, own: number) => void)[] = [];
    const search = options.webSearch === "live";
    const price = options.proxy.price && search ? withWebSearches(options.proxy.price) : options.proxy.price;
    // Its options built inside the try too: a throw while they are (a route with no models) still waits for the read.
    let proxy: Awaited<ReturnType<typeof startModelProxy>>;
    try {
      proxy = await startModelProxy({
        policy: codexPolicy({
          model: route.models.model,
          tools: options.proxy.tools,
          ...(options.proxy.maxOutputTokens ? { maxOutputTokens: options.proxy.maxOutputTokens } : {}),
          ...(options.proxy.plan ? { plan: true } : {}),
          ...(options.proxy.sealedByOthers ? { sealedByOthers: options.proxy.sealedByOthers } : {}),
          ...(options.proxy.resultRoom ? { resultRoom: options.proxy.resultRoom } : {}),
          ...(search ? { webSearch: "live" as const, ...(options.searchAllowed ? { searchAllowed: options.searchAllowed } : {}) } : {}),
          announce: main.announce,
          ...(options.subagents ? { subagents: true, announceIn: (id: string) => threadOf(id).announce } : {}),
        }),
        hooks: options.proxy.hooks,
        ...(options.proxy.turn ? { turn: options.proxy.turn } : {}),
        model: route.models.model,
        origin: route.target,
        credential: async () => (await route.credential()) ?? "",
        ...(options.proxy.credentialRefused ? { credentialRefused: options.proxy.credentialRefused } : {}),
        ...(options.proxy.planRefused ? { planRefused: options.proxy.planRefused } : {}),
        ...(options.proxy.headers ? { headers: options.proxy.headers } : {}),
        ...(options.proxy.gateway ? { gateway: options.proxy.gateway } : {}),
        ...(price ? { price } : {}),
        ...(options.proxy.log ? { log: options.proxy.log } : {}),
        onInflight: (open, own) => {
          for (const listener of inflightListeners) listener(open, own);
        },
        // Codex names a spawned thread's parent on each of its requests: what the main thread asks (its summaries too) has none.
        ofSubagent: (headers) => headers["x-codex-parent-thread-id"] !== undefined,
        ...(options.proxy.fetch ? { fetch: options.proxy.fetch } : {}),
        ...(options.proxy.stallMs !== undefined ? { stallMs: options.proxy.stallMs } : {}),
        // The provider stopped the turn's answer on its content filter: no retry of it can pass, so the turn ends at once.
        onFiltered: (message) => ctx.halt?.(new Error(message)),
        // The provider's error answer ends the run (a ChatGPT plan's limit reached), or the proxy stopped a request the
        // provider sent nothing on for its stall bound: no retry or other key can pass it.
        onFinal: (message) => ctx.halt?.(new Error(message)),
        // The provider cut the turn's answer at its output limit: Codex would ask for it again (it retries an incomplete
        // stream), so the harness ends the turn there, its answer cut.
        onCut: (stop) => {
          for (const listener of cutListeners) listener(stop);
        },
        // The key is in app-server's environment, which every process of its user can read: the proxy checks that it comes
        // from a process this machine spawned (app-server), never from that process's children (its code-mode host, a
        // tool). Enforced, unless the host's environment asks for log only or off (PEER_CHECK_ENV).
        peers: { mode: peerModeOf(from), session: ctx.runId },
      }, key);
    } catch (err) {
      await settled();
      throw err;
    }
    // The read and the catalog's write, after the proxy started: either failing closes the proxy.
    let read: Awaited<NonNullable<typeof reading>> | undefined;
    try {
      read = await reading;
      catalog = read?.bytes;
      if (catalog) upload("codex-home", [{ path: MODEL_CATALOG_FILE, bytes: catalog }]);
    } catch (err) {
      await proxy.close().catch(() => {});
      throw err;
    }
    // A catalog that could not be read is never silent: the run is told why apply_patch stays listed (the machine's notes).
    const notes = read?.why ? [read.why] : [];
    const lost = new AbortController();
    const children = new Set<SessionProcess>();
    let closed = false;
    // The process of the app-server spawned last, whose child the code-mode host is.
    let codexPid: number | Promise<number | undefined> | undefined;
    /** The cell of each call Codex's log has named (SessionMachine.cellOf). */
    const cells = new Map<string, string>();
    const named = (id: string, cell: string) => {
      cells.set(id, cell);
      if (cells.size > CELLS_KEPT) cells.delete(cells.keys().next().value!);
    };

    const machine: SessionMachine = {
      sessionId: ctx.runId,
      root,
      dirs,
      signal: lost.signal,
      modelUrl: proxy.url,
      modelKey: key,
      ...main.reads,
      ...(options.subagents ? { thread: (id: string) => ({ ...machine, ...threadOf(id).reads }) } : {}),
      onCut: (listener) => void cutListeners.push(listener),
      onModelInflight: (listener) => void inflightListeners.push(listener),
      cellOf: (id) => cells.get(id),
      hostGone: async () => {
        const pid = await codexPid;
        const child = pid === undefined ? "unknown" : await childOf(pid);
        if (child !== "none") options.proxy.log?.(child === "running" ? "codex: a process is still under Codex, so its code-mode host is not known to be gone" : "codex: it could not be told whether Codex's code-mode host is gone");
        return child === "none";
      },
      openTurn: () => proxy.openTurn(),
      message: () => proxy.message(),
      ...(search || catalog ? {
        configure: (config: Record<string, TomlValue>) => {
          if (search) config.web_search = "live";
          // Only with the built-ins off: with them on, apply_patch runs through the shell.
          const features = config.features as Record<string, TomlValue> | undefined;
          if (catalog && features?.shell_tool !== true && features?.unified_exec !== true) config.model_catalog_json = join(dirs["codex-home"], MODEL_CATALOG_FILE);
        },
      } : {}),
      notes,
      spawn: async (spawnOptions) => {
        if (closed) throw new Error("agentrun-harness-codex: the session machine is closed");
        const proc = withoutTurnsAfterStop(start(spawnOptions, from, root, ceiling, options, (pid) => {
          proxy.admitProcess(pid);
          // app-server alone runs the turns: never the sandbox's self-test.
          if (spawnOptions.args?.includes("app-server")) codexPid = pid;
        }, Number(new URL(proxy.url).port), named), ctx.signal);
        children.add(proc);
        void proc.exited.then((exit) => {
          children.delete(proc);
          // Before the harness reads the exit as its app-server's death, which it would start again.
          const refused = options.egress && !closed && jailRefused(exit, proc.stderrTail());
          if (refused) ctx.halt?.(new EgressRefused(`its jail started nothing (${refused})`));
        });
        return proc;
      },
      files: {
        upload: async (dir: CacheDir, files: readonly CacheFile[]) => upload(dir, files),
        // Everything goes, then the seed is written again: what a drive starts with is the host's, never an earlier drive's.
        wipe: async () => {
          for (const dir of Object.values(dirs)) {
            rmSync(dir, { recursive: true, force: true });
            mkdirSync(dir, { recursive: true, mode: 0o700 });
          }
          seed();
        },
      },
      tail: async (dir: CacheDir, path: string, tailOptions = {}): Promise<MachineTail> => {
        const file = inside(dirs[dir], path);
        const tail = new FileTail(file, tailOptions.offset ?? 0);
        return {
          get offset() { return tail.offset; },
          read: () => {
            // Only the file Codex wrote: a link put in its place is not followed.
            try {
              if (lstatSync(file).isSymbolicLink()) throw new Error(`agentrun-harness-codex: ${path} is a link`);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
            }
            const fresh = tail.read();
            const view = tailOptions.thread === undefined ? main : threadOf(tailOptions.thread);
            for (const line of fresh) view.line(line);
            return fresh;
          },
          // A local file is read to its end on every read.
          sync: async () => {},
          close: () => {},
        };
      },
      // A tool-less session writes no files of its own to flush.
      fsync: async () => {},
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          for (const proc of children) proc.kill("SIGKILL");
          await Promise.all([...children].map((p) => p.exited));
          lost.abort();
          await proxy.close();
        } finally {
          // Its processes gone: the directory is the next session's.
          release();
        }
      },
    };
    return brandMachine(machine);
  }
}
