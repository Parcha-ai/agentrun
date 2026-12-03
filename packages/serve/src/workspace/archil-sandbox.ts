// EXPERIMENTAL (AGENTRUN_PANE_SANDBOX=archil, a Mode 2 server): the agent's own Archil sandbox, the computer of its Codex
// pane. One persistent microVM per agent, in its disk's region (Archil requires it), the agent's workspace folder mounted
// at /workspace: every command is next to the disk, not a region away. Found by its labels (this server's, the agent's,
// the disk's); a paused one is resumed, a stopped one started, none made. Let go by a pause, which keeps its memory and
// processes and bills no compute; never deleted here.
//
// Archil's process API is the computer (sandboxClient): a ComputerClient answering what a pane asks of one, exec.run and
// process.start/read/write/signal; any other call is unsupported. Every program runs as the tool user (ARCHIL_TOOL_UID,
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
  pause(): Promise<unknown>;
  resume(): Promise<SandboxLike | unknown>;
  start(): Promise<SandboxLike | unknown>;
  delete(): Promise<void>;
};
export type SandboxProcessLike = {
  readonly id: string;
  readonly output: AsyncIterable<{ stream: string; data: Uint8Array }>;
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
export type AgentSandbox = { readonly id: string; readonly client: ComputerClient; release(): Promise<void> };

const isSandbox = (value: unknown): value is SandboxLike => value !== null && typeof value === "object" && typeof (value as { exec?: unknown }).exec === "function";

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
      name: `agentrun-${o.agentId}-${Date.now().toString(36)}`.slice(0, 63),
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
  return {
    id: sbx.id,
    client: sandboxClient(sbx),
    release: async () => {
      const t = Date.now();
      await sbx.pause();
      o.log?.(`archil-sandbox: paused ${sbx.id} (${Date.now() - t} ms)`);
    },
  };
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

type Running = { proc: SandboxProcessLike; streams: Record<string, Stream>; ended: boolean; changed: Promise<void>; wake: () => void };

const failed = (code: ComputerErrorCode, message: string): Result<never> => (code === "vendor" ? { ok: false, error: { code, vendor: "archil", message } } : { ok: false, error: { code, message } });

/** A ComputerClient over an Archil sandbox's process API: exec.run and process.start/read/write/signal. */
export function sandboxClient(sbx: SandboxLike): ComputerClient {
  const procs = new Map<string, Running>();
  let closed = false;

  const pump = (r: Running) => {
    void (async () => {
      try {
        for await (const chunk of r.proc.output) {
          (r.streams[chunk.stream] ?? r.streams.stdout)!.push(chunk.data);
          r.wake();
        }
        await r.proc.wait().catch(() => undefined);
      } catch {
        // A lost connection ends the process as far as its reader is concerned.
      } finally {
        r.ended = true;
        r.wake();
      }
    })();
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
      const r: Running = { proc, streams: { stdout: new Stream(), stderr: new Stream() }, ended: false, changed: Promise.resolve(), wake: () => wake() };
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
      return ok({ data: got.data.toString("base64"), nextOffset: got.nextOffset, dropped: got.dropped, exited: r.ended && got.nextOffset >= stream.size, size: stream.size });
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
  };

  return {
    async call(method: string, params: unknown) {
      if (closed) return failed("gone", "this sandbox's connection is closed");
      const handler = calls[method];
      if (!handler) return failed("unsupported", `an Archil sandbox answers ${Object.keys(calls).join(", ")}; not ${method}`);
      try {
        return await handler(params as never);
      } catch (error) {
        return failed("vendor", `archil ${method}: ${(error as Error)?.message ?? String(error)}`);
      }
    },
    close() {
      closed = true;
      for (const r of procs.values()) void r.proc.kill().catch(() => undefined);
      procs.clear();
    },
  } as ComputerClient;
}
