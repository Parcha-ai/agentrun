// One `opencode serve` for one drive of a session, and the HTTP client the drive speaks to it with. Written for AgentRun.
//  - The child's environment is an allowlist: PATH, LANG and TZ from this process, then what the drive names (its private
//    homes, its config, its server password and OpenCode's own switches). Nothing else is inherited, so no provider key,
//    token or host secret reaches it.
//  - It runs in its own process group, which `kill()` ends whole, and dies with this process: started with a watch on its
//    parent (./host's parentWatched), inside the host's confinement, so a host that is SIGKILLed leaves no OpenCode behind.
//  - Its port is the one it says it listens on (its line `opencode server listening on <loopback URL>`): `--port 0` is
//    not a free port of the system's choosing to OpenCode, which takes its default when that is free.
//  - Every request carries the server's basic auth (user `opencode`, the drive's own password), on connections of the
//    drive's own, which end with it: none is ever used for the next drive's OpenCode.
//  - With `egress` it runs in the network-only jail, which is its watch on this process, and which opens those connections
//    (egress.ts). A jail that starts nothing is the start's failure: nothing runs without it.
import { spawn } from "node:child_process";
import { Agent, request as httpRequest, type IncomingMessage } from "node:http";
import { createInterface } from "node:readline";
import { childRunning, parentWatched, watchedEnv, watchedProcessOf, type ParentWatch } from "@parcha/agentrun-kernel/host";
import { doorAgent, EgressRefused, jailed, jailRefused, type OpenCodeEgress } from "./egress.js";

/** The variables a child takes from this process, when they are set. */
export const INHERITED_ENV = Object.freeze(["PATH", "LANG", "TZ"] as const);

/** A command and its arguments, as the drive starts it. */
export interface ChildCommand {
  command: string;
  args: string[];
}

/** The host's confinement of a child: the same command and arguments, started under the host's own (a
 *  `setpriv --no-new-privs` prefix, say). It may only add in front, and never sees or changes the child's environment. */
export type ConfineChild = (child: Readonly<ChildCommand>) => ChildCommand;

/** The command `confine` makes of `child`, refused unless it ends with the child's command and arguments unchanged. */
export function confined(child: ChildCommand, confine: ConfineChild | undefined): ChildCommand {
  if (!confine) return child;
  const out = confine({ command: child.command, args: [...child.args] });
  const argv = [out?.command, ...(Array.isArray(out?.args) ? out.args : [])];
  const tail = argv.slice(argv.length - child.args.length - 1);
  const kept = argv.length > child.args.length + 1 && tail.length === child.args.length + 1 && tail.every((a, i) => a === (i === 0 ? child.command : child.args[i - 1]));
  if (typeof out?.command !== "string" || !argv.every((a) => typeof a === "string") || !kept) throw new Error("opencode: the host's confinement must start the child's own command and arguments, after its own");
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

const LISTENING = /opencode server listening on (http:\/\/127\.0\.0\.1:(\d+))\b/;
const STDERR_TAIL = 8 * 1024;

export interface OpenCodeServerOptions {
  command: string;
  args: string[];
  cwd: string;
  /** What the child gets beyond the allowlist. */
  env: Record<string, string>;
  /** The environment the allowlist reads. Default `process.env`. */
  from?: Readonly<Record<string, string | undefined>>;
  password: string;
  confine?: ConfineChild;
  /** Hold OpenCode's network in this jail: it connects to `ports` alone, on loopback, and only this process to it. */
  egress?: OpenCodeEgress & { readonly ports: readonly number[] };
  parentWatch?: ParentWatch;
  /** How long OpenCode may take to say it listens. Default 60 s. */
  startMs?: number;
  signal: AbortSignal;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** Told the pid OpenCode runs in as soon as it is spawned, before it can have called anything (the model proxy's
   *  admitProcess): a number under setpriv, a promise of the shim's child under the shim (watchedProcessOf), or of the
   *  jail's. */
  onSpawn?: (pid: number | Promise<number | undefined>) => void;
}

export interface OpenCodeServer {
  readonly url: string;
  readonly pid: number | undefined;
  /** A request to the server: its status and its JSON body (undefined when empty or not JSON). */
  request(method: string, path: string, body?: unknown, signal?: AbortSignal, progress?: () => void): Promise<{ status: number; body: unknown; text: string }>;
  /** The server's event stream: each event's JSON, until the stream ends or `signal` aborts. */
  events(signal: AbortSignal): AsyncIterable<{ type?: string; properties?: Record<string, unknown> }>;
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  alive(): boolean;
  stderrTail(): string;
  kill(): void;
}

type ListenFailure = { kind: "failed"; reason: "spawn-error" | "close" | "timeout"; error: Error };
type ListenResult = { kind: "listening"; url: string } | ListenFailure;
type ListenState = { kind: "waiting" } | ListenResult;
type OpenCodeStart = { kind: "listening"; server: OpenCodeServer } | ListenFailure;

/** Start `opencode serve` and report its listening endpoint or the reason startup failed. */
export async function startOpenCodeServer(options: OpenCodeServerOptions): Promise<OpenCodeStart> {
  const { egress } = options;
  const own = { command: options.command, args: options.args };
  const env = childEnv(options.from ?? process.env, options.env);
  const run = confined(egress ? jailed(egress, own, env, egress.ports) : parentWatched(own, options.parentWatch), options.confine);
  const child = spawn(run.command, run.args, { cwd: options.cwd, env: egress ? env : watchedEnv(env, options.parentWatch), detached: true, stdio: ["ignore", "pipe", "pipe", ...(egress ? ["ipc" as const] : [])] });
  // The process OpenCode runs in, under the parent watch (watchedProcessOf: the same pid under setpriv, the shim's child
  // under the shim), or the jail's child.
  if (child.pid !== undefined) options.onSpawn?.(egress ? childRunning(child.pid, own.command) : watchedProcessOf(child.pid, options.parentWatch));
  let stderr = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => void (stderr = (stderr + chunk).slice(-STDERR_TAIL)));
  let done = false;
  let startupExit: "spawn-error" | "close" = "close";
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("error", (err) => {
      stderr = (stderr + `\n${String(err.message)}`).slice(-STDERR_TAIL);
      startupExit = "spawn-error";
      done = true;
      resolve({ code: null, signal: null });
    });
    child.once("close", (code, signal) => {
      done = true;
      resolve({ code, signal });
    });
  });
  const kill = () => {
    if (done || child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
    }
  };
  if (options.signal.aborted) kill();
  else options.signal.addEventListener("abort", kill, { once: true });

  // Only the transport decodes the pinned child's announcement. Keep draining stdout for diagnostics and to avoid
  // blocking the child on its pipe after the endpoint is known.
  const listening = await new Promise<ListenResult>((resolve) => {
    let state: ListenState = { kind: "waiting" };
    let out = "";
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    const startMs = options.startMs ?? 60_000;
    const timer = setTimeout(() => fail("timeout", `OpenCode did not say it listens within ${Math.round(startMs / 1000)} s`), startMs);
    const finish = (result: ListenResult) => {
      if (state.kind !== "waiting") return;
      state = result;
      clearTimeout(timer);
      if (result.kind === "failed") kill();
      resolve(result);
    };
    const fail = (reason: ListenFailure["reason"], message: string) => finish({
      kind: "failed", reason, error: new Error(`opencode: ${message}: ${(out + stderr).trim().slice(-600) || "it printed nothing"}`),
    });
    lines.on("line", (line) => {
      out = (out + line + "\n").slice(-STDERR_TAIL);
      if (state.kind !== "waiting") return;
      const match = LISTENING.exec(line);
      if (match) finish({ kind: "listening", url: match[1]! });
    });
    void exited.then((exit) => {
      const refused = egress && jailRefused(exit, stderr);
      if (refused) finish({ kind: "failed", reason: startupExit, error: new EgressRefused(`its jail started nothing (${refused})`) });
      else fail(startupExit, `OpenCode exited before it listened (${exit.signal ?? `code ${exit.code}`})`);
    });
  });
  if (listening.kind === "failed") return listening;
  const { url } = listening;

  const auth = `Basic ${Buffer.from(`opencode:${options.password}`).toString("base64")}`;
  // The drive's own connections, ended with its OpenCode: a connection kept alive for a server that is gone is never used
  // for the next one. A process-wide pool would hand the next drive's first request a socket to the killed process when
  // the new OpenCode listens on the same port (it takes 4096 whenever that is free), and that request fails with a reset.
  const agent = egress ? doorAgent(child) : new Agent({ keepAlive: true });
  const call = (method: string, path: string, body: unknown, accept: string, signal: AbortSignal) => new Promise<IncomingMessage>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const sent = httpRequest(`${url}${path}`, {
      method,
      agent,
      signal,
      headers: { authorization: auth, accept, ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }) },
    }, resolve);
    sent.once("error", reject);
    sent.end(payload);
  });
  const request: OpenCodeServer["request"] = async (method, path, body, signal, progress) => {
    const response = await call(method, path, body, "application/json", signal ? AbortSignal.any([signal, options.signal]) : options.signal);
    progress?.();
    let text = "";
    const decoder = progress && new TextDecoder("utf-8", { ignoreBOM: true });
    if (!decoder) response.setEncoding("utf8");
    for await (const chunk of response) {
      progress?.();
      text += decoder ? decoder.decode(chunk, { stream: true }) : chunk;
    }
    if (decoder) text += decoder.decode();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {}
    return { status: response.statusCode ?? 0, body: parsed, text };
  };

  async function* events(signal: AbortSignal): AsyncIterable<{ type?: string; properties?: Record<string, unknown> }> {
    const response = await call("GET", "/event", undefined, "text/event-stream", AbortSignal.any([signal, options.signal]));
    if (response.statusCode !== 200) {
      response.resume();
      throw new Error(`opencode: OpenCode's event stream answered ${response.statusCode}`);
    }
    response.setEncoding("utf8");
    let buffer = "";
    let data: string[] = [];
    for await (const chunk of response as AsyncIterable<string>) {
      buffer += chunk;
      for (let at = buffer.search(/\r\n|\r|\n/); at >= 0; at = buffer.search(/\r\n|\r|\n/)) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + (buffer.startsWith("\r\n", at) ? 2 : 1));
        if (line === "") {
          const text = data.join("\n");
          data = [];
          if (!text) continue;
          try {
            yield JSON.parse(text) as { type?: string; properties?: Record<string, unknown> };
          } catch {
            options.log?.("opencode: an event that is not JSON was skipped", { bytes: text.length });
          }
        } else if (line.startsWith("data:")) data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
      }
    }
  }

  // Its connections end with it.
  const end = () => {
    kill();
    agent.destroy();
  };
  return { kind: "listening", server: { url, pid: child.pid, request, events, exited, alive: () => !done, stderrTail: () => stderr, kill: end } };
}
