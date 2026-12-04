// EXPERIMENTAL (AGENTRUN_PANE_SANDBOX=archil, a Mode 2 server): the agent's own Archil sandbox, the computer of its Codex
// pane. One persistent microVM per agent, in its disk's region (Archil requires it), the agent's workspace folder mounted
// at /workspace: every command is next to the disk, not a region away. Found by its labels (this server's, the agent's,
// the disk's); a paused one is resumed, a stopped one started, none made. Let go by a pause, which keeps its memory and
// processes and bills no compute; never deleted here. While the pane is idle it is suspended the same way (a pause), and
// its processes (Codex's exec-server) live on: the next call resumes it and attaches each of them
// again from the last byte received, so nothing Codex holds is lost to the pause.
//
// Archil's process API is the computer (sandboxClient): a ComputerClient answering what a pane asks of one, exec.run and
// process.start/read/write/signal/wait; any other call is unsupported. Every program runs as the tool user (ARCHIL_TOOL_UID,
// the owner of what the server writes on the disk), with the protocol's minimal environment and the caller's on top.
// Its egress is the launch's allow list as Archil's firewall: no relay in the sandbox.
import { ARCHIL_TOOL_UID, MAX_CHUNK_BYTES, MAX_READ_WAIT_MS, PROCESS_RING_BYTES, ok, type ComputerClient, type ComputerErrorCode, type Result } from "@parcha/agentrun-computer";

/** Where the agent's folder is in its sandbox: the pane's BOX_CWD. */
export const SANDBOX_WORKSPACE = "/workspace";
/** The sandbox's image, its size, and how long it may go with no process connected before Archil pauses it itself. */
export const SANDBOX_IMAGE = "node:24-bookworm";
export const SANDBOX_VCPUS = 4;
export const SANDBOX_MEM_MIB = 8192;
const IDLE_TTL_SECONDS = 1800;
const MAX_TTL_SECONDS = 86_400;

const TOOL_USER = "agentrun-tool";
const TOOL_HOME = `/home/${TOOL_USER}`;
const BASE_ENV: Readonly<Record<string, string>> = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", HOME: TOOL_HOME, USER: TOOL_USER, LOGNAME: TOOL_USER };
/** Run as root at each get: the tool user, made once in the sandbox's own root filesystem, which it keeps. */
const SETUP = `id -u ${TOOL_USER} >/dev/null 2>&1 || useradd -u ${ARCHIL_TOOL_UID} -U -m -s /bin/bash ${TOOL_USER}`;

/** The states a sandbox comes back from. A failed one is deleted, and a new one made; deleting and deleted ones are let be. */
const KEPT = new Set(["pending", "running", "pausing", "paused", "stopping", "stopped", "exited"]);
/** How long a new sandbox's mount waits for a live holder of the disk (a server exec on it) before its boot fails. */
const MOUNT_QUEUE_MS = 60_000;

/** The part of the SDK's sandbox (package `disk`) used here. */
export type SandboxLike = {
  readonly id: string;
  readonly status: string;
  exec(command: string, options?: { cwd?: string; timeoutSeconds?: number }): Promise<{ status: string; exitCode?: number; stdout: string; stderr: string }>;
  run(command: string, options?: { cwd?: string; terminal?: boolean | { cols?: number; rows?: number } }): Promise<SandboxProcessLike>;
  /** A process's connection again, its output from `offset` (a pause closes every connection; the process runs on). */
  attach(processId: string, options: { offset: number }): Promise<SandboxProcessLike>;
  pause(): Promise<unknown>;
  resume(): Promise<SandboxLike | unknown>;
  start(): Promise<SandboxLike | unknown>;
  delete(): Promise<void>;
};
export type SandboxProcessLike = {
  readonly id: string;
  /** Each chunk's `offset` is where it starts in the process's output, both streams counted together. */
  readonly output: AsyncIterable<{ stream: string; offset: number; data: Uint8Array }>;
  sendInput(data: string | Uint8Array): Promise<void>;
  closeStdin(): Promise<void>;
  kill(): Promise<void>;
  wait(): Promise<{ exitCode?: number }>;
};
export type SandboxesLike = {
  list(options: { labels: Record<string, string> }): Promise<readonly SandboxLike[]>;
  create(request: Record<string, unknown>): Promise<SandboxLike>;
};

export type AgentSandboxOptions = {
  readonly sandboxes: SandboxesLike;
  readonly diskId: string;
  /** The agent's folder on the disk (paths.ts agentWorkspaceKey, no trailing slash). */
  readonly subdirectory: string;
  readonly agentId: string;
  /** This server's name for its sandboxes, so two servers on one Archil account never take each other's. */
  readonly server: string;
  /** The hosts its programs may reach (box-settings.ts), or none. */
  readonly allow: readonly string[] | "none";
  /** Revokes what clients gone without checking in still hold on the disk (archil-disk.ts revokeOrphans): a sandbox
   *  killed, a mount never let go. Archil never lets those go on its own, and a mount they hold fails. Asked before a
   *  sandbox is made or started, never before a resume, which keeps its own mount. The disk is the agent's alone. */
  readonly revokeOrphans?: () => Promise<number>;
  readonly log?: (line: string) => void;
};
/** The agent's sandbox: its client; suspend, a pause its client wakes from at its next call (an idle pane); release, the
 *  same pause at the pane's end. */
export type AgentSandbox = SandboxComputer & { readonly id: string; release(): Promise<void> };

const isSandbox = (value: unknown): value is SandboxLike => value !== null && typeof value === "object" && typeof (value as { exec?: unknown }).exec === "function";

/** A sandbox's name for the agent `agentId` made at `at`: Archil's names are 1 to 63 lowercase letters, digits and
 *  hyphens, a letter or digit at each end, and an agent's id may hold capitals and underscores (an id `agentrun codex`
 *  makes from a repository's name). Only a person reads it: the sandbox is found by its labels. */
export function sandboxName(agentId: string, at: number): string {
  const stem = `agentrun-${agentId.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`.replace(/-+$/, "");
  return `${stem.slice(0, 62 - at.toString(36).length).replace(/-+$/, "")}-${at.toString(36)}`;
}

/** The agent's sandbox, running, set up for the tool user. */
export async function agentSandbox(o: AgentSandboxOptions): Promise<AgentSandbox> {
  const labels = { "agentrun.server": o.server, "agentrun.agent": o.agentId, "agentrun.disk": o.diskId };
  const listed = await o.sandboxes.list({ labels });
  for (const dead of listed.filter((s) => s.status === "failed")) {
    await dead.delete().then(() => o.log?.(`archil-sandbox: deleted failed ${dead.id}`), (error: unknown) => o.log?.(`archil-sandbox: failed ${dead.id} not deleted: ${(error as Error)?.message ?? String(error)}`));
  }
  const found = listed.find((s) => KEPT.has(s.status));
  const revoke = async () => {
    const n = (await o.revokeOrphans?.()) ?? 0;
    if (n > 0) o.log?.(`archil-sandbox: revoked ${n} orphaned hold${n === 1 ? "" : "s"} on ${o.diskId}`);
  };
  let sbx: SandboxLike;
  const t0 = Date.now();
  if (found === undefined) {
    await revoke();
    sbx = await o.sandboxes.create({
      name: sandboxName(o.agentId, Date.now()),
      baseImage: SANDBOX_IMAGE,
      vcpuCount: SANDBOX_VCPUS,
      memSizeMiB: SANDBOX_MEM_MIB,
      idleTtlSeconds: IDLE_TTL_SECONDS,
      maxTtlSeconds: MAX_TTL_SECONDS,
      onTimeout: "pause",
      labels,
      mounts: [{ disk: o.diskId, path: SANDBOX_WORKSPACE, subdirectory: o.subdirectory, queueMs: MOUNT_QUEUE_MS }],
      network: { egress: { default: "deny", allow: o.allow === "none" ? [] : [...o.allow] } },
    });
    o.log?.(`archil-sandbox: made ${sbx.id} for agent ${o.agentId} (${Date.now() - t0} ms)`);
  } else if (found.status === "paused" || found.status === "pausing") {
    const resumed = await found.resume();
    sbx = isSandbox(resumed) ? resumed : found;
    o.log?.(`archil-sandbox: resumed ${sbx.id} (${Date.now() - t0} ms)`);
  } else if (found.status === "stopped" || found.status === "stopping" || found.status === "exited") {
    await revoke();
    const started = await found.start();
    sbx = isSandbox(started) ? started : found;
    o.log?.(`archil-sandbox: started ${sbx.id} (${Date.now() - t0} ms)`);
  } else {
    sbx = found;
  }
  const setup = await sbx.exec(SETUP, { timeoutSeconds: 60 });
  if (setup.exitCode !== 0) throw new Error(`the agent's Archil sandbox ${sbx.id} could not be set up: ${(setup.stderr || setup.stdout).trim().slice(-300)}`);
  const computer = sandboxComputer(sbx, o.log);
  return { id: sbx.id, client: computer.client, suspend: computer.suspend, release: computer.suspend };
}

const quote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;

/** The shell line that runs argv as the tool user, with the minimal environment and `env` on top, nothing else. */
function asTool(argv: readonly string[], env: Readonly<Record<string, string>> | undefined): string {
  const vars = Object.entries({ ...BASE_ENV, ...env }).map(([k, v]) => quote(`${k}=${v}`));
  return `exec setpriv --reuid=${ARCHIL_TOOL_UID} --regid=${ARCHIL_TOOL_UID} --init-groups env -i -- ${vars.join(" ")} ${argv.map(quote).join(" ")}`;
}

/** One stream of a process: its bytes since the last read's offset (a single reader), at most the ring's. */
class Stream {
  #buf = Buffer.alloc(0);
  #base = 0;
  /** Whether a read answered this stream's end (the process ended, and every byte taken): its reader is done with it. */
  ended = false;
  push(data: Uint8Array): void {
    this.#buf = Buffer.concat([this.#buf, data]);
    const over = this.#buf.length - PROCESS_RING_BYTES;
    if (over > 0) {
      this.#buf = this.#buf.subarray(over);
      this.#base += over;
    }
  }
  get size(): number {
    return this.#base + this.#buf.length;
  }
  read(offset: number, max: number): { data: Buffer; nextOffset: number; dropped: number } {
    const from = Math.max(offset, this.#base);
    const start = Math.min(from - this.#base, this.#buf.length);
    const data = this.#buf.subarray(start, start + max);
    // Bytes before the reader's offset are never asked again.
    this.#buf = this.#buf.subarray(start);
    this.#base += start;
    return { data, nextOffset: this.#base + data.length, dropped: from - offset };
  }
}

/** A process of the client's: its connection now, its output so far, and the offset after the last byte received (where
 *  an attach picks it up). `cut` while its connection is gone and the process is not known to have exited. */
type Running = { proc: SandboxProcessLike; streams: Record<string, Stream>; next: number; ended: boolean; exitCode: number | null; waited: boolean; cut: boolean; changed: Promise<void>; wake: () => void };

const failed = (code: ComputerErrorCode, message: string): Result<never> => (code === "vendor" ? { ok: false, error: { code, vendor: "archil", message } } : { ok: false, error: { code, message } });

/** A sandbox's computer: its client, and a suspend (a pause) that the client's next call that needs the sandbox wakes
 *  from. Asked twice, or while one is under way, it pauses once. */
export type SandboxComputer = { readonly client: ComputerClient; suspend(): Promise<void> };

/** A ComputerClient over an Archil sandbox's process API: exec.run and process.start/read/write/signal/wait. */
export function sandboxClient(sbx: SandboxLike): ComputerClient {
  return sandboxComputer(sbx).client;
}

const message = (error: unknown) => (error as Error)?.message ?? String(error);

export function sandboxComputer(sbx: SandboxLike, log?: (line: string) => void): SandboxComputer {
  const procs = new Map<string, Running>();
  let closed = false;
  // Whether the sandbox is paused (by suspend) and the pause or resume under way, which every change waits for.
  let paused = false;
  let turn: Promise<void> = Promise.resolve();
  // Calls to the sandbox under way, counted from their wake: a pause waits for them (a drop's kill, then its release).
  let active = 0;
  let quiet: (() => void) | undefined;
  const inTurn = <T>(step: () => Promise<T>): Promise<T> => {
    const done = turn.then(step);
    turn = done.then(() => undefined, () => undefined);
    return done;
  };

  // A process's connection again, from the last byte received. Failing, the process is let go as exited: its reader is
  // told so, as for any lost process.
  const attach = async (r: Running) => {
    try {
      r.proc = await sbx.attach(r.proc.id, { offset: r.next });
      r.cut = false;
      pump(r);
    } catch (error) {
      log?.(`archil-sandbox: process ${r.proc.id} not attached again: ${message(error)}`);
      r.cut = false;
      r.ended = true;
      r.wake();
    }
  };

  // The sandbox running, and every process whose connection was cut attached again, before a call that needs it.
  const awake = () =>
    inTurn(async () => {
      if (paused) {
        const t = Date.now();
        await sbx.resume();
        paused = false;
        log?.(`archil-sandbox: resumed ${sbx.id} (${Date.now() - t} ms)`);
      }
      await Promise.all([...procs.values()].filter((r) => r.cut).map(attach));
      active += 1;
    });
  const done = () => {
    active -= 1;
    if (active === 0) quiet?.();
  };

  const suspend = () =>
    inTurn(async () => {
      if (paused || closed) return;
      while (active > 0) await new Promise<void>((resolve) => (quiet = resolve));
      quiet = undefined;
      const t = Date.now();
      // Paused first: its connections close as it pauses, and their pumps see `paused` and wait for the next wake.
      paused = true;
      try {
        await sbx.pause();
      } catch (error) {
        paused = false;
        throw error;
      }
      log?.(`archil-sandbox: paused ${sbx.id} (${Date.now() - t} ms)`);
    });

  const pump = (r: Running) => {
    const proc = r.proc;
    void (async () => {
      try {
        for await (const chunk of proc.output) {
          (r.streams[chunk.stream] ?? r.streams.stdout)!.push(chunk.data);
          r.next = chunk.offset + chunk.data.length;
          r.wake();
        }
        const exit = await proc.wait().catch(() => undefined);
        r.exitCode = typeof exit?.exitCode === "number" ? exit.exitCode : null;
        r.ended = true;
      } catch (error) {
        if (closed || r.ended) return;
        // The connection went and the process runs on (Archil closes every connection at a pause). Paused by suspend, it
        // waits for the next wake; otherwise it is attached again now.
        r.cut = true;
        if (!paused) {
          log?.(`archil-sandbox: process ${proc.id} lost its connection (${message(error)}); attaching again`);
          void awake().then(done, () => undefined);
        }
      } finally {
        r.wake();
      }
    })();
  };

  const forget = (id: string, r: Running) => {
    if (r.ended && r.waited && Object.values(r.streams).every((stream) => stream.ended)) procs.delete(id);
  };

  const calls: Record<string, (params: never) => Promise<Result<unknown>>> = {
    "exec.run": async (p: { argv: string[]; cwd?: string; env?: Record<string, string>; timeoutMs: number; maxOutput?: number }) => {
      const r = await sbx.exec(asTool(p.argv, p.env), { ...(p.cwd ? { cwd: p.cwd } : {}), timeoutSeconds: Math.max(1, Math.ceil(p.timeoutMs / 1000)) });
      const timedOut = r.status === "timed_out";
      const cap = p.maxOutput ?? Number.POSITIVE_INFINITY;
      const out = Buffer.from(r.stdout);
      const err = Buffer.from(r.stderr);
      return ok({
        exitCode: timedOut ? null : (r.exitCode ?? null),
        stdout: out.subarray(0, cap).toString("base64"),
        stderr: err.subarray(0, cap).toString("base64"),
        timedOut,
        truncated: out.length > cap || err.length > cap,
      });
    },
    "process.start": async (p: { argv: string[]; cwd?: string; env?: Record<string, string>; stdin?: boolean; pty?: { cols: number; rows: number } }) => {
      const proc = await sbx.run(asTool(p.argv, p.env), { ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.pty ? { terminal: { cols: p.pty.cols, rows: p.pty.rows } } : {}) });
      let wake = () => {};
      const r: Running = { proc, streams: { stdout: new Stream(), stderr: new Stream() }, next: 0, ended: false, exitCode: null, waited: false, cut: false, changed: Promise.resolve(), wake: () => wake() };
      const arm = () => {
        r.changed = new Promise<void>((resolve) => {
          wake = () => {
            arm();
            resolve();
          };
        });
      };
      arm();
      procs.set(proc.id, r);
      pump(r);
      if (!p.stdin && !p.pty) await proc.closeStdin().catch(() => undefined);
      return ok({ id: proc.id, pid: 0 });
    },
    "process.read": async (p: { id: string; stream: string; offset: number; maxBytes?: number; waitMs?: number }) => {
      const r = procs.get(p.id);
      if (!r) return failed("not_found", `no process ${p.id}`);
      const stream = r.streams[p.stream === "pty" ? "stdout" : p.stream];
      if (!stream) return failed("invalid", `a process here has no ${p.stream} stream`);
      const max = Math.min(p.maxBytes ?? MAX_CHUNK_BYTES, MAX_CHUNK_BYTES);
      const wait = Math.min(p.waitMs ?? 0, MAX_READ_WAIT_MS);
      if (stream.size <= p.offset && !r.ended && wait > 0) {
        const deadline = Date.now() + wait;
        while (stream.size <= p.offset && !r.ended && Date.now() < deadline) {
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([r.changed, new Promise<void>((resolve) => (timer = setTimeout(resolve, deadline - Date.now())))]);
          clearTimeout(timer);
        }
      }
      const got = stream.read(p.offset, max);
      const exited = r.ended && got.nextOffset >= stream.size;
      if (exited) stream.ended = true;
      forget(p.id, r);
      return ok({ data: got.data.toString("base64"), nextOffset: got.nextOffset, dropped: got.dropped, exited, size: stream.size });
    },
    "process.write": async (p: { id: string; data?: string; close?: boolean }) => {
      const r = procs.get(p.id);
      if (!r) return failed("not_found", `no process ${p.id}`);
      if (p.data) await r.proc.sendInput(Buffer.from(p.data, "base64"));
      if (p.close) await r.proc.closeStdin();
      return ok({});
    },
    "process.signal": async (p: { id: string; signal: string }) => {
      const r = procs.get(p.id);
      if (!r) return failed("not_found", `no process ${p.id}`);
      if (!r.ended) await r.proc.kill();
      return ok({});
    },
    // The process's end as its connection saw it, waited for up to timeoutMs. Archil says an exit code alone: a process
    // it killed (process.signal) reads as one that ended with none. An ended process is let go once its end was answered
    // and its output all read (`forget`), whichever comes last.
    "process.wait": async (p: { id: string; timeoutMs: number }) => {
      const r = procs.get(p.id);
      if (!r) return failed("not_found", `no process ${p.id}`);
      const deadline = Date.now() + Math.max(0, p.timeoutMs);
      while (!r.ended && Date.now() < deadline) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([r.changed, new Promise<void>((resolve) => (timer = setTimeout(resolve, deadline - Date.now())))]);
        clearTimeout(timer);
      }
      if (!r.ended) return ok({ running: true, exitCode: null, signal: null });
      r.waited = true;
      forget(p.id, r);
      return ok({ running: false, exitCode: r.exitCode, signal: null });
    },
  };

  const client = {
    async call(method: string, params: unknown) {
      if (closed) return failed("gone", "this sandbox's connection is closed");
      const handler = calls[method];
      if (!handler) return failed("unsupported", `an Archil sandbox answers ${Object.keys(calls).join(", ")}; not ${method}`);
      try {
        // A read or a wait is of what was received, here: it never wakes the sandbox. Every other call needs it running.
        if (method === "process.read" || method === "process.wait") return await handler(params as never);
        await awake();
        try {
          return await handler(params as never);
        } finally {
          done();
        }
      } catch (error) {
        return failed("vendor", `archil ${method}: ${message(error)}`);
      }
    },
    close() {
      closed = true;
      for (const r of procs.values()) void r.proc.kill().catch(() => undefined);
      procs.clear();
    },
  } as ComputerClient;
  return { client, suspend };
}
