// One ACP agent process, and the client connection the adapter speaks to it with over its stdio (newline-delimited
// JSON-RPC, the official SDK's ndJsonStream). Written for AgentRun.
//  - It starts with the environment allowlist (child.ts), in its own process group, watched by this process
//    (parentWatched) inside the host's confinement: a SIGKILLed host leaves no agent behind.
//  - Its stderr is kept, its tail only, for a failure's words; nothing it prints reaches the log whole. The keys it was
//    handed are cut from the tail before it is shortened, with any piece of one at either edge (key-cut.ts). With
//    `stderr: "none"` (an agent run on a person's sign-in, whose token no key cut knows) nothing of it is kept or read:
//    its end is said by its exit status alone.
//  - kill() ends its whole group; so does an abort of `signal`.
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { client, ndJsonStream, type ClientConnection, type RequestPermissionRequest, type RequestPermissionResponse, type SessionNotification } from "@agentclientprotocol/sdk";
import { parentWatched, watchedEnv, wellFormedJson, type ParentWatch } from "@parcha/agentrun-kernel/host";
import { childEnv, confined, stopsHeld, type ConfineChild } from "./child.js";
import { cutKeys, keysToCut } from "./key-cut.js";

const STDERR_TAIL = 8 * 1024;

export interface AgentProcessOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  /** What the child gets beyond the allowlist. */
  env: Record<string, string>;
  /** The environment the allowlist reads. Default `process.env`. */
  from?: Readonly<Record<string, string | undefined>>;
  confine?: ConfineChild;
  parentWatch?: ParentWatch;
  /** The key values in `env` (the recipe's keys): cut from its stderr before the tail is shortened. */
  keys?: readonly string[];
  /** `tail` (default): its stderr's tail is kept for a failure's words. `none`: its stderr goes nowhere, never read. */
  stderr?: "tail" | "none";
  /** A machine's stop signals never end it (stopsHeld): kill() alone does. */
  holdStops?: boolean;
  signal: AbortSignal;
  /** Called as its group is about to be killed (kill(), or an abort of `signal`), while it still runs: the caller's last
   *  look below it, which a kill would leave to no walk once what it started is orphaned. True: that look could not
   *  read all of it, so its group is stopped (SIGSTOP) and not killed, and the caller calls kill() again. */
  beforeKill?: () => boolean | undefined;
  /** Each session/update the agent sends, in the order it sent them. */
  onUpdate(update: SessionNotification): void;
  /** The agent asks permission for a tool call: the answer, or a rejection while `signal` (the connection's) aborts. */
  onPermission(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
}

export interface AgentProcess {
  readonly connection: ClientConnection;
  readonly pid: number | undefined;
  /** The launch's layers, each by its exact arguments, outermost first: what the process spawned ran, and the parent
   *  watch inside it. The agent's own process is found below them (own-processes.ts agentWay). */
  readonly layers: readonly (readonly string[])[];
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  alive(): boolean;
  stderrTail(): string;
  /** How it ended (`exit status 1`, `signal SIGKILL`), once it has; undefined while it runs. */
  ended(): string | undefined;
  kill(): void;
}

/** Start the agent and open the client connection over its stdio. */
export function startAgent(options: AgentProcessOptions): AgentProcess {
  const own = { command: options.command, args: [...options.args] };
  const watched = parentWatched(options.holdStops ? stopsHeld(own) : own, options.parentWatch);
  const run = confined(watched, options.confine);
  // Each layer of the launch by its exact arguments: the command spawned (the confinement's, or the parent watch's
  // where there is none) and the parent watch's inside it.
  const layers = [[run.command, ...run.args], [watched.command, ...watched.args]].filter((layer, i, all) => all.findIndex((other) => other.length === layer.length && other.every((arg, j) => arg === layer[j])) === i);
  const quiet = options.stderr === "none";
  const errTo = quiet ? "ignore" : "pipe";
  const child = spawn(run.command, run.args, { cwd: options.cwd, env: watchedEnv(childEnv(options.from ?? process.env, options.env), options.parentWatch), detached: true, stdio: ["pipe", "pipe", errTo] });
  // What it printed, raw, its last `keep` characters: a key split across chunks is whole here and cut whole, and a piece
  // of one the trim left at the head goes with the head edge (stderrTail). `cut`: whether its start was dropped.
  const keys = keysToCut(options.keys ?? []);
  // The longest key's length kept beyond the tail: a key longer than the tail, cut short by the agent's end, is still its
  // start here, which the tail edge drops; trimmed to the tail alone, it would leave a piece from inside it.
  const keep = STDERR_TAIL + (keys[0]?.length ?? 0);
  let raw = "";
  let cut = false;
  const take = (text: string) => {
    raw += text;
    if (raw.length > keep) {
      raw = raw.slice(-keep);
      cut = true;
    }
  };
  // A key's start at the end goes at every read, the agent alive or not: alive, it may be a key still being written;
  // ended, the most it drops is a key's length less one, and only text that spells a key's start.
  const stderrTail = (): string => cutKeys(raw, keys, { head: cut, tail: true }).slice(-STDERR_TAIL);
  if (!quiet) {
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", take);
  }
  // A write to a stdin the agent closed is its exit's to report, never an unhandled error.
  child.stdin!.on("error", () => {});
  let done = false;
  let end: string | undefined;
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("error", (err) => {
      // The spawn's own error (ENOENT, EACCES): ours, never the agent's words.
      take(`\n${String(err.message)}`);
      done = true;
      end = `it never started (${(err as NodeJS.ErrnoException).code ?? "spawn failed"})`;
      resolve({ code: null, signal: null });
    });
    child.once("close", (code, signal) => {
      done = true;
      end = signal ? `signal ${signal}` : `exit status ${code}`;
      resolve({ code, signal });
    });
  });
  const kill = () => {
    if (done || child.pid === undefined) return;
    let held = false;
    try {
      held = options.beforeKill?.() === true;
    } catch {
      // The kill goes on.
    }
    const end = held ? "SIGSTOP" : "SIGKILL";
    try {
      process.kill(-child.pid, end);
    } catch {
      try { child.kill(end); } catch { /* gone */ }
    }
  };
  if (options.signal.aborted) kill();
  else options.signal.addEventListener("abort", kill, { once: true });

  const app = client({ name: "agentrun" })
    .onNotification("session/update", ({ params }) => options.onUpdate(params))
    .onRequest("session/request_permission", ({ params, signal }) => options.onPermission(params, signal));
  // ndJsonStream writes one complete UTF-8 JSON line per write, including its own protocol errors.
  const output = new WritableStream<Uint8Array>({
    write(line) {
      const text = wellFormedJson(Buffer.from(line.buffer, line.byteOffset, line.byteLength).toString("utf8"));
      return new Promise<void>((resolve, reject) => {
        child.stdin!.write(text, (err) => err ? reject(err) : resolve());
      });
    },
  });
  const connection = app.connect(ndJsonStream(output, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>));
  void exited.then(() =>
    connection.close(new Error(quiet
      ? `the agent's process ended (${end}); what it printed is kept nowhere`
      : `the agent's process ended: ${stderrTail().trim().slice(-300) || "it printed nothing"}`)));
  return { connection, pid: child.pid, layers, exited, alive: () => !done, stderrTail: quiet ? () => "" : stderrTail, ended: () => end, kill };
}
