// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.
// From github.com/vercel-labs/durable-harness, packages/harness-codex/src/app-server.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).
// Changed by Parcha, and AgentRun's own since the port from upstream froze on 2026-11-07.
import type { LineChannel } from './host/process.js';

/**
 * A JSON-RPC 2.0 client for `codex app-server --stdio`, over a child's stdio
 * as a `LineChannel`: one JSON object per line each way. The relay supplies
 * the VM's process channel, and tests can supply a channel of their own.
 *
 * Three kinds of message arrive: responses to our requests, notifications
 * (`item/*`, `turn/*`, deltas), and requests from the server that block
 * until we answer them (`item/tool/call`, approvals). `onRequest` answers
 * the latter; a handler that throws is answered with a JSON-RPC error.
 */

export interface RpcNotification {
  method: string;
  params?: any;
}

export interface RpcServerRequest extends RpcNotification {
  id: number | string;
}

/** A JSON-RPC error app-server answered with. */
export class RpcError extends Error {
  /** app-server's own words, as it answered. */
  readonly said: string;
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown
  ) {
    super(`codex app-server ${method}: ${message} (${code})`);
    this.said = message;
  }
}

/** A `\udXXX` escape in JSON.stringify's output, after an even run of backslashes (a real escape, not an escaped backslash
 *  and text): JSON.stringify writes a whole surrogate pair as its character, so an escaped surrogate is always a lone one. */
const LONE_SURROGATE_ESCAPE = /(?<!\\)((?:\\\\)*)\\u[dD][89a-fA-F][0-9a-fA-F]{2}/g;

/**
 * `value` as Codex can read it: its JSON form with every lone UTF-16 surrogate replaced by U+FFFD. Text cut by UTF-16 index
 * (a script's `line.slice(0, 99)` on a line with an emoji) can end in half a character, and JSON.stringify writes that half
 * as a `\udXXX` escape, which Codex's reader refuses: it drops the whole message ("Failed to deserialize JSONRPCMessage:
 * unexpected end of hex escape") and never says so, so a call answered that way stays unanswered and its turn waits for
 * good. The JSON form is what is repaired, so a key, and text a `toJSON` returns, are too. A value whose JSON holds no lone
 * surrogate is returned itself; one that cannot be serialized is returned as given, for the channel to refuse as before.
 */
export function wellFormed<T>(value: T): T {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return value;
  }
  if (text === undefined) return value;
  LONE_SURROGATE_ESCAPE.lastIndex = 0;
  if (!LONE_SURROGATE_ESCAPE.test(text)) return value;
  return JSON.parse(text.replace(LONE_SURROGATE_ESCAPE, '$1\\ufffd')) as T;
}

/** What `p` settles to, or what `late` gives once `ms` pass. The timer is cleared as soon as the wait is over, also when `p` rejects. */
export async function within<T, L>(p: Promise<T>, ms: number, late: () => L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(r, ms))).then(late)]);
  } finally {
    clearTimeout(timer);
  }
}

export interface AppServerOptions {
  onNotification?: (n: RpcNotification) => void;
  onRequest?: (r: RpcServerRequest) => Promise<unknown>;
  /** A line that is not JSON (app-server logs go to stderr; this should not happen). */
  onNoise?: (line: string) => void;
}

export class AppServer {
  private nextId = 1;
  private readonly pending = new Map<number, { method: string; resolve: (v: any) => void; reject: (e: unknown) => void }>();
  private closedWith: Error | undefined;
  /** Resolves with the reason once stdout ends (the child exited or closed it). */
  readonly closed: Promise<Error>;

  constructor(
    readonly proc: LineChannel,
    private readonly options: AppServerOptions = {}
  ) {
    this.closed = this.read();
  }

  private async read(): Promise<Error> {
    try {
      for await (const line of this.proc.lines()) {
        if (!line.trim()) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          this.options.onNoise?.(line);
          continue;
        }
        if (msg.id != null && msg.method == null) this.settle(msg);
        else if (msg.id != null) void this.answer(msg as RpcServerRequest);
        else if (typeof msg.method === 'string') this.options.onNotification?.(msg as RpcNotification);
      }
    } catch {}
    const exit = await within(this.proc.exited, 1000, () => undefined);
    const how = exit ? (exit.signal ?? `code ${exit.code}`) : 'stdout closed';
    const err = new Error(`codex app-server exited (${how}): ${this.proc.stderrTail().trim().slice(-800)}`);
    this.closedWith = err;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    return err;
  }

  private settle(msg: { id: number; result?: unknown; error?: { code: number; message: string; data?: unknown } }): void {
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new RpcError(p.method, msg.error.code, msg.error.message, msg.error.data));
    else p.resolve(msg.result);
  }

  private async answer(req: RpcServerRequest): Promise<void> {
    try {
      const handler = this.options.onRequest;
      if (!handler) throw Object.assign(new Error(`unhandled ${req.method}`), { code: -32601 });
      const result = await handler(req);
      this.proc.send(wellFormed({ id: req.id, result }));
    } catch (err) {
      const code = typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : -32000;
      this.proc.send(wellFormed({ id: req.id, error: { code, message: (err as Error).message ?? String(err) } }));
    }
  }

  /** Send a request and wait for its result. Rejects with `RpcError`, or when the child goes away. */
  request<T = any>(method: string, params: unknown): Promise<T> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      if (!this.proc.send(wellFormed({ id, method, params }))) {
        this.pending.delete(id);
        reject(new Error(`codex app-server: stdin is closed (${method})`));
      }
    });
  }

  notify(method: string, params: unknown = {}): void {
    this.proc.send(wellFormed({ method, params }));
  }

  /** `initialize` with the experimental API (dynamic tools, `thread/inject_items`), then `initialized`. */
  async initialize(clientName = 'agentrun-codex', version = '0'): Promise<{ userAgent?: string; codexHome?: string }> {
    const result = await this.request('initialize', {
      clientInfo: { name: clientName, version, title: null },
      capabilities: { experimentalApi: true },
    });
    this.notify('initialized', {});
    return result;
  }
}
