// One drive of an OpenCode session: the pinned `opencode serve`, started for the drive and ended with it, driven over its
// HTTP API and its event stream. Written for AgentRun. OpenCode is event-sourced: its per-session events are mirrored into
// the session's records and given back to the next process, which rebuilds the session from them.
//
// A drive:
//  1. makes the session's private directories fresh (HOME, XDG config, data, cache and state, tmp): what OpenCode starts
//     with is never an earlier drive's, only what the session's records hold; and makes OpenCode's working directory, a
//     fresh folder of the drive's own with an empty repository in it, OpenCode's project root for the drive, so it reads
//     config from no folder above it (./project-root.ts); the model is told the host's working directory in its place;
//  2. starts the session's model proxy (the OpenCode policy) and its MCP server (the host's tools), then OpenCode, whose
//     config (a 0600 file OPENCODE_CONFIG names) points its one provider at the proxy and its one MCP server at the adapter's, turns
//     every one of its own tools, agents and side requests off, and gives it the session's instructions as its agent's
//     prompt;
//  3. gives OpenCode back its session: the events mirrored so far (`/sync/replay`), or a new session (`POST /session`);
//  4. runs a turn a crash cut off (the kernel's recovery note, as a user message), then each pending submission, one per
//     turn: each placed first, then sent (`prompt_async`), and over when OpenCode says the session is idle, or errs;
//  5. mirrors OpenCode's events into the session's records (`/sync/history`) before every paid model request, before every
//     `never` tool call, and at each turn's end: no paid request and no call that may not run twice runs ahead of the log.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { GateAnswer, GateCall } from "@parcha/agentrun-kernel";
import type { DriveContext, HostTool, SessionState } from "@parcha/agentrun-kernel/kernel";
import { journalRecords, journalTurn, NativeJournal, placeSubmissions, recoveryNote, resumeUnstartedCalls, toolBridge, transcriptOf, type ResultBudget, type TranscriptEntry } from "@parcha/agentrun-kernel/process";
import { peerModeOf, startModelProxy, type ModelProxyHooks, type ModelProxyOptions, type ParentWatch } from "@parcha/agentrun-kernel/host";
import { openCodeConfig } from "./config.js";
import { danglingCalls, settleCall } from "./transcript.js";
import { startMcpServer } from "./host/mcp.js";
import { openCodePolicy, TOOL_PREFIX, type WatchedCall } from "./host/policy.js";
import { childEnv, startOpenCodeServer, type ConfineChild, type OpenCodeServer } from "./host/server.js";
import { checkProjectRoot, layProjectRoot, onlyRepository, refuseConfigAbove, removeProjectRoot } from "./project-root.js";

/** The journal stream that holds OpenCode's own events for the session, as `/sync/history` gives them. */
export const SYNC_STREAM = "opencode.sync";
/** The journal stream that holds the message id each submission was sent under. */
export const PROMPT_STREAM = "opencode.prompt";

/** The submissions a drive of the session marked as sent to OpenCode (PROMPT_STREAM, written just before each send),
 *  with those a recovery's send carried (its `covers`). */
export function sentSubmissions(state: SessionState): Set<string> {
  const ids = journalRecords<{ submission?: unknown; covers?: unknown }>(state, PROMPT_STREAM).flatMap((r) => [r.data?.submission, ...(Array.isArray(r.data?.covers) ? r.data.covers : [])]);
  return new Set(ids.filter((s): s is string => typeof s === "string"));
}
/** The session's private directories, under its own directory. */
export const PRIVATE_DIRS = ["home", "config", "data", "cache", "state", "tmp"] as const;
/** OpenCode's agent for the session: its prompt is the session's instructions, and its only tools are the host's. */
export const AGENT = "hands";
/** How long one try of a drive's event stream may take to say `server.connected`, and how many tries a drive has. */
export const EVENT_CONNECT_MS = 10_000;
export const EVENT_TRIES = 3;
/** How long a stop waits for OpenCode to end the turn itself before the drive is halted. */
export const INTERRUPT_MS = 3_000;
const CATCH_UP_READ_MS = INTERRUPT_MS;
/** How long a drive that was not stopped waits, at its end, for the host tool calls still running to settle, when the
 *  kernel gives it no deadline (DriveContext.deadline). Codex waits for its in-flight calls the same way
 *  (run-adapters-codex/src/harness.ts:815-819 and :1125-1128), bounded by its own invocation deadline, which is
 *  codex-internal (invocationDeadline: the World's runtime deadline, else 10 minutes); this is opencode's own bound. */
export const CALLS_SETTLE_MS = 30_000;

export interface OpenCodeHarnessOptions {
  /** The kernel's tools: exactly the host's (and `read_skill_file` with skills). */
  tools: HostTool[];
  /** The provider's model id. */
  model: string;
  /** The session's instructions: OpenCode's agent prompt, in place of OpenCode's own. */
  instructions?: string;
  /** The reasoning effort, when the session names one. */
  effort?: string;
  /** The session's own directory: its private directories, and each drive's working directory, are made in it. */
  dir: string;
  /** The host's workspace (absolute), which the model is told OpenCode works in: OpenCode itself works in a folder of
   *  each drive's own (./project-root.ts). */
  cwd?: string;
  /** OpenCode, or a test's stand-in for it. */
  command: { command: string; args: string[]; env?: Record<string, string> };
  confine?: ConfineChild;
  parentWatch?: ParentWatch;
  /** The provider the proxy forwards to and its credential, read per request. */
  provider: { origin: string; credential: () => Promise<string> | string; headers?: Readonly<Record<string, string>> };
  hooks: ModelProxyHooks;
  price?: ModelProxyOptions["price"];
  maxOutputTokens?: number;
  contextWindow: number;
  /** What the session's model can take of one tool result (its context window): the tool bridge holds every result to
   *  it (boundResult's budget). Absent: the host's bound alone (HOST_RESULT_MAX_CHARS). */
  resultBudget?: ResultBudget;
  /** How long one try of the event stream may take to open. Default EVENT_CONNECT_MS. */
  eventConnectMs?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** For tests: the fetch the model proxy forwards with. */
  fetch?: typeof fetch;
  /** For tests: the environment the child's allowlist reads. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The host's gate (SessionIO.gate), which the kernel's tool bridge asks about each call before anything of it is
   *  written: allow, a deny in the host's words, or a park. Absent: every call runs. */
  gate?: (call: GateCall) => Promise<GateAnswer>;
}

/** What the adapter holds of the drive in flight, to stop its turn. */
export interface DriveControl {
  /** Stop the turn in flight: OpenCode aborts it, and the drive ends once OpenCode's records of it are mirrored, with no
   *  end written for the turn (it stays open). Resolves true when that happened within `ms`, false when the drive must be
   *  halted instead. */
  interrupt(ms: number): Promise<boolean>;
}

/** How a turn ended. `stopReason` "length": its answer was cut at the model's output limit (OpenCode's finish "length"),
 *  with that answer's output tokens; the turn itself completed, and the run decides what a cut answer means. */
type Outcome = { status: "completed" | "interrupted" | "failed"; error?: string; stopReason?: "length"; outputTokens?: number };
type TurnFinish = { error?: string; cut?: ReturnType<typeof cutOf> };
type CatchUpFinish = TurnFinish & { afterAbort?: true };
type ActiveTurn = TurnFinish & {
  messageID: string;
  busy: boolean;
  idles: number;
  accepted: boolean;
  catchUpOwed?: boolean;
  pendingEnd?: TurnFinish;
  abortingCatchUp?: boolean;
  ended: boolean;
  text: Map<string, string>;
  finalText: string;
  end: (outcome: Outcome) => void;
};

const outcomeOf = ({ error, cut }: TurnFinish): Outcome => error ? { status: "failed", error } : { status: "completed", ...cut };

async function abortTurn(server: OpenCodeServer, id: string, signal: AbortSignal): Promise<boolean> {
  const reply = await server.request("POST", `/session/${id}/abort`, undefined, signal).catch(() => undefined);
  return reply !== undefined && reply.status < 300;
}

/** A turn's cut, from its newest answer's info as OpenCode records it: finish "length", and its output tokens. */
function cutOf(info: Record<string, unknown>): Pick<Outcome, "stopReason" | "outputTokens"> | undefined {
  if (info.role !== "assistant" || info.finish !== "length") return undefined;
  const output = isPlain(info.tokens) && typeof info.tokens.output === "number" ? info.tokens.output : undefined;
  return { stopReason: "length", ...(output === undefined ? {} : { outputTokens: output }) };
}
type SyncEvent = { id: string; aggregate_id: string; seq: number; type: string; data: Record<string, unknown> };

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** JSON text of `value` with every object's keys sorted: two argument objects that say the same are the same text. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isPlain(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastMs = 0;
let counter = 0;

/** A message id in OpenCode's own format (`msg_` + 12 hex of the time + 14 base62), which OpenCode orders messages by: it
 *  sorts after every id this process made before it. The random part comes from `seed` (the submission's id). */
export function messageId(seed: string, now = Date.now()): string {
  if (now <= lastMs) counter += 1;
  else {
    lastMs = now;
    counter = 0;
  }
  const at = BigInt(lastMs) * 0x1000n + BigInt(counter);
  const hex = (at & 0xffffffffffffn).toString(16).padStart(12, "0");
  const bytes = createHash("sha256").update(seed).update(randomBytes(8)).digest();
  let tail = "";
  for (let i = 0; i < 14; i++) tail += BASE62[bytes[i]! % 62];
  return `msg_${hex}${tail}`;
}

/** Calls the model made, as the proxy saw them before OpenCode did, to be matched to the MCP calls OpenCode makes: by the
 *  host tool's name and the arguments' canonical JSON, first in first out. A call the watch has not seen yet is waited
 *  for. */
class CallIds {
  private readonly seen = new Map<string, string[]>();
  private readonly waiting = new Map<string, ((id: string) => void)[]>();
  private readonly used = new Set<string>();

  add(call: WatchedCall): void {
    if (!call.name.startsWith(TOOL_PREFIX) || this.used.has(call.callId)) return;
    let args: unknown = {};
    try {
      args = call.arguments.trim() ? JSON.parse(call.arguments) : {};
    } catch {
      return; // OpenCode cannot call it either: its arguments are not JSON
    }
    const key = `${call.name.slice(TOOL_PREFIX.length)}\0${canonical(isPlain(args) ? args : {})}`;
    const waiter = this.waiting.get(key)?.shift();
    if (waiter) {
      this.used.add(call.callId);
      waiter(call.callId);
      return;
    }
    const list = this.seen.get(key) ?? [];
    if (!list.includes(call.callId)) list.push(call.callId);
    this.seen.set(key, list);
  }

  async take(name: string, args: Record<string, unknown>, signal: AbortSignal, ms = 30_000): Promise<string> {
    const key = `${name}\0${canonical(args)}`;
    const ready = this.seen.get(key)?.shift();
    if (ready) {
      this.used.add(ready);
      return ready;
    }
    return new Promise<string>((resolve, reject) => {
      const list = this.waiting.get(key) ?? [];
      const done = (id: string) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        resolve(id);
      };
      const stop = () => {
        clearTimeout(timer);
        const at = list.indexOf(done);
        if (at >= 0) list.splice(at, 1);
        reject(signal.reason instanceof Error ? signal.reason : new Error("the call was stopped"));
      };
      const timer = setTimeout(() => {
        const at = list.indexOf(done);
        if (at >= 0) list.splice(at, 1);
        signal.removeEventListener("abort", stop);
        reject(new Error(`opencode: no model call of ${name} with these arguments was seen, so the call has no id to run under`));
      }, ms);
      signal.addEventListener("abort", stop, { once: true });
      list.push(done);
      this.waiting.set(key, list);
    });
  }
}

/** The session's mirrored OpenCode events, as `/sync/replay` takes them back, each folder an earlier drive ran OpenCode in
 *  (the session's and its messages' directories) named as this drive's own, `dir`: OpenCode runs a session's requests in
 *  the directory its records hold (opencode/src/server/routes/instance/httpapi/middleware/workspace-routing.ts:182), and
 *  an earlier drive's folder is gone, so from there its walks would reach every folder above (./project-root.ts).
 *  Only those fields (`info.directory`, `info.path.cwd`, `info.path.root`) change: a message's text, a tool's arguments
 *  and its result keep every path they name, since the files they name have not moved. */
function replayEvents(events: readonly SyncEvent[], dir: string): { id: string; aggregateID: string; seq: number; type: string; data: Record<string, unknown> }[] {
  const earlier = new Set<string>();
  for (const e of events) {
    const info = e.data.info;
    if (!isPlain(info)) continue;
    const path = isPlain(info.path) ? info.path : {};
    for (const at of [info.directory, path.cwd, path.root]) if (typeof at === "string" && at !== "/" && at !== dir) earlier.add(at);
  }
  const moved = (at: unknown): unknown => {
    if (typeof at !== "string") return at;
    for (const from of earlier) if (at === from || at.startsWith(`${from}/`)) return dir + at.slice(from.length);
    return at;
  };
  return events.map((e) => {
    const info = e.data.info;
    if (!isPlain(info)) return { id: e.id, aggregateID: e.aggregate_id, seq: e.seq, type: e.type, data: e.data };
    const next: Record<string, unknown> = { ...info };
    if ("directory" in info) next.directory = moved(info.directory);
    if (isPlain(info.path)) next.path = { ...info.path, ...("cwd" in info.path ? { cwd: moved(info.path.cwd) } : {}), ...("root" in info.path ? { root: moved(info.path.root) } : {}) };
    return { id: e.id, aggregateID: e.aggregate_id, seq: e.seq, type: e.type, data: { ...e.data, info: next } };
  });
}

const isSyncEvent = (value: unknown): value is SyncEvent =>
  isPlain(value) && typeof value.id === "string" && typeof value.aggregate_id === "string" && typeof value.seq === "number" && typeof value.type === "string" && isPlain(value.data);

/** Whether the mirrored events hold the message `id` (it reached OpenCode, and its process recorded it). */
function holdsMessage(events: readonly SyncEvent[], id: string): boolean {
  return events.some((e) => {
    const info = e.data.info;
    return isPlain(info) && info.id === id;
  });
}

/** The OpenCode harness. `control` is told of each drive's stop hook while it runs. */
export function openCodeHarness(options: OpenCodeHarnessOptions, control?: (drive: DriveControl | undefined) => void) {
  const log = options.log ?? (() => {});
  const idle = (ctx: DriveContext) => !recoveryNote(ctx.state()) && ctx.pending().length === 0;
  return {
    name: "opencode",
    async drive(ctx: DriveContext): Promise<void> {
      if (idle(ctx)) return;
      await driveOnce(ctx);
    },
  };

  async function driveOnce(ctx: DriveContext): Promise<void> {
    const base = normalize(options.dir);
    if (!isAbsolute(base)) throw new Error("opencode: the session directory must be an absolute path");
    if (options.cwd !== undefined && !isAbsolute(options.cwd)) throw new Error("opencode: the working directory must be an absolute path");
    // The host's working directory: what the model is told OpenCode works in. OpenCode itself works in a folder of the
    // drive's own (`driveDir`), made below.
    const shown = options.cwd === undefined ? undefined : normalize(options.cwd);
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const dirs = Object.fromEntries(PRIVATE_DIRS.map((d) => [d, join(base, d)])) as Record<(typeof PRIVATE_DIRS)[number], string>;
    // Everything OpenCode kept goes: what it starts with is the session's records, never an earlier drive's files.
    for (const dir of Object.values(dirs)) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const configFile = join(dirs.config, "agentrun-opencode.json");

    const journal = new NativeJournal(ctx);
    // The turn's budget kept on this drive's journal: a resume answers the calls it left on its answer's facts.
    journalTurn(options.resultBudget?.turn, journal);
    const mirrored: SyncEvent[] = (await journal.read<unknown>(SYNC_STREAM)).map((r) => r.data).filter(isSyncEvent);
    const prompts = (await journal.read<{ submission?: string; messageID?: string; covers?: string[] }>(PROMPT_STREAM)).map((r) => r.data);
    let sessionID: string | undefined = mirrored[0]?.aggregate_id;
    let lastSeq = mirrored.reduce((max, e) => Math.max(max, e.seq), -1);

    const calls = new CallIds();
    // OpenCode's working directory, the drive's own folder (./project-root.ts), once it is made.
    let driveDir: string | undefined;
    const stopped = new AbortController();
    const signal = AbortSignal.any([ctx.signal, stopped.signal]);
    let server: OpenCodeServer | undefined;
    let serverStopping: Promise<unknown> | undefined;
    const stopServer = (child: OpenCodeServer) => serverStopping ??= (async () => {
      child.kill();
      await Promise.race([child.exited, sleep(5_000)]);
    })();

    // The mirror: OpenCode's events for the session since the last mirror, into the log. One at a time.
    let mirroring: Promise<void> = Promise.resolve();
    const mirror = (): Promise<void> => {
      const run = mirroring.then(async () => {
        if (!server || !sessionID || !server.alive()) return;
        const answer = await server.request("POST", "/sync/history", lastSeq < 0 ? {} : { [sessionID]: lastSeq }, signal);
        if (answer.status !== 200 || !Array.isArray(answer.body)) throw new Error(`opencode: OpenCode's event history answered ${answer.status}`);
        for (const event of answer.body) {
          if (!isSyncEvent(event) || event.aggregate_id !== sessionID || event.seq <= lastSeq) continue;
          journal.append(SYNC_STREAM, event, { id: event.id });
          mirrored.push(event);
          lastSeq = event.seq;
        }
        await journal.flush();
      });
      mirroring = run.catch(() => undefined);
      return run;
    };
    const barrier = async () => {
      await mirror();
      await journal.flush();
    };

    // The gate is asked once OpenCode's record of the call is in the log (its transcript, mirrored; nothing of the call's
    // own): a call the gate parks is then in the transcript a later process starts from, dangling under its own id.
    const gate = options.gate;
    const bridge = toolBridge(ctx, options.tools, {
      ...(gate ? { gate: async (call: GateCall) => (await barrier(), gate(call)) } : {}),
      beforeNever: () => barrier(),
      ...(options.resultBudget ? { budget: options.resultBudget } : {}),
    });
    // A resumed session: each call OpenCode started and never ended goes through the shared decision before OpenCode
    // starts again. A call that never reached its intent runs through the bridge under its own id (the gate, its intent,
    // the call and its result); each result is written into the transcript as OpenCode records a call's end, so
    // OpenCode starts on it with the call ended. A call with an intent is left to the recovery below, never run again.
    await resumeUnstartedCalls(ctx, bridge, danglingCalls(mirrored), async (call, outcome) => {
      const settled = settleCall(mirrored, call.callId, outcome);
      for (const event of settled.slice(mirrored.length)) {
        journal.append(SYNC_STREAM, event, { id: event.id });
        mirrored.push(event);
        lastSeq = Math.max(lastSeq, event.seq);
      }
      await journal.flush();
    });
    const hooks: ModelProxyHooks = {
      ...options.hooks,
      // No paid request runs ahead of the log: what OpenCode recorded before it is mirrored first.
      beforeRequest: async (request) => {
        await barrier();
        return options.hooks.beforeRequest(request);
      },
    };
    const proxyKey = randomBytes(32).toString("base64url");
    const proxy = await startModelProxy({
      policy: openCodePolicy({ model: options.model, tools: options.tools.map((t) => t.name), ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}), ...(shown === undefined ? {} : { directory: { opened: () => driveDir, shown } }), onCall: (call) => calls.add(call) }),
      hooks,
      // The turn budget the bridge's calls share: the proxy opens it with each answer's facts.
      ...(options.resultBudget?.turn ? { turn: options.resultBudget.turn } : {}),
      model: options.model,
      origin: options.provider.origin,
      credential: async () => (await options.provider.credential()) ?? "",
      ...(options.provider.headers ? { headers: options.provider.headers } : {}),
      ...(options.price ? { price: options.price } : {}),
      log,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      // The provider stopped the turn's answer on its content filter: no retry of it can pass, so the turn ends at once.
      onFiltered: (message) => ctx.halt?.(new Error(message)),
      // The proxy stopped a request the provider sent nothing on for its stall bound: the turn ends in its words.
      onFinal: (message) => ctx.halt?.(new Error(message)),
      // Its key is checked to come from OpenCode's own process (onSpawn, below), never from its children. Logged only,
      // unless the host's environment asks to enforce it (PEER_CHECK_ENV).
      peers: { mode: peerModeOf(process.env), session: ctx.runId },
    }, proxyKey);
    const mcpKey = randomBytes(32).toString("base64url");
    // A start that fails here closes the model proxy it opened: the drive's own close is the finally below.
    let mcp: Awaited<ReturnType<typeof startMcpServer>>;
    try {
      mcp = await startMcpServer({
        tools: bridge.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        key: mcpKey,
        log,
        call: async (name, args, callSignal) => {
          const callId = await calls.take(name, args, AbortSignal.any([callSignal, signal]));
          return bridge.call(name, args, callId, callSignal);
        },
      });
    } catch (error) {
      await proxy.close().catch(() => {});
      throw error;
    }

    // The turn in flight: what the event stream tells it.
    // `cut`: the newest finished answer's, when OpenCode records it as cut at the output limit (finish "length").
    let turn: ActiveTurn | undefined;
    const partKinds = new Map<string, string>();
    const roles = new Map<string, string>();
    let interrupting: (() => void) | undefined;
    let exitAfterTurn = false;

    control?.({
      async interrupt(ms) {
        if (!turn || !server || !sessionID) return false;
        const ended = new Promise<void>((resolve) => (interrupting = resolve));
        if (!await abortTurn(server, sessionID, AbortSignal.timeout(ms))) return false;
        return Promise.race([ended.then(() => true), sleep(ms).then(() => false)]);
      },
    });

    const streamEnd = (error = turn?.error) => {
      if (!turn || turn.ended) return;
      if (turn.catchUpOwed || turn.abortingCatchUp) {
        turn.pendingEnd = { error: turn.pendingEnd?.error ?? error, cut: turn.cut ?? turn.pendingEnd?.cut };
      } else turn.end(outcomeOf({ error, cut: turn.cut }));
    };

    const onEvent = (event: { type?: string; properties?: Record<string, unknown> }) => {
      const p = event.properties ?? {};
      if (event.type === "message.updated" && isPlain(p.info) && typeof p.info.id === "string" && typeof p.info.role === "string") {
        roles.set(p.info.id, p.info.role);
        // An answer that finished: the newest decides whether the turn's answer was cut.
        if (turn && p.info.role === "assistant" && typeof p.info.finish === "string" && (p.sessionID === undefined || p.sessionID === sessionID)) turn.cut = cutOf(p.info);
        return;
      }
      if (p.sessionID !== undefined && p.sessionID !== sessionID) return;
      if (event.type === "message.part.updated" && isPlain(p.part) && typeof p.part.id === "string" && typeof p.part.type === "string") {
        partKinds.set(p.part.id, p.part.type);
        if (turn && p.part.type === "text" && typeof p.part.text === "string" && roles.get(String(p.part.messageID)) !== "user") {
          turn.text.set(p.part.id, p.part.text);
          turn.finalText = p.part.text;
        }
        if (turn && p.part.type === "tool") turn.finalText = "";
        return;
      }
      if (event.type === "message.part.delta" && turn && p.field === "text" && typeof p.delta === "string" && typeof p.partID === "string") {
        if (partKinds.get(p.partID) !== "text" || roles.get(String(p.messageID)) === "user") return;
        const now = (turn.text.get(p.partID) ?? "") + p.delta;
        turn.text.set(p.partID, now);
        turn.finalText = now;
        ctx.live({ type: "text", delta: p.delta });
        return;
      }
      const status = event.type === "session.status" && isPlain(p.status) ? p.status.type : undefined;
      if (turn && (event.type === "session.idle" || status === "idle")) {
        turn.idles++;
        if (turn.busy) streamEnd();
        return;
      }
      if (turn && (status === "busy" || status === "retry")) {
        turn.busy = true;
        return;
      }
      if (event.type === "session.error" && turn) {
        const error = isPlain(p.error) ? p.error : {};
        if (error.name === "MessageAbortedError") turn.error = undefined;
        else turn.error = errorText(error);
        turn.busy = true;
      }
    };

    try {
      const password = randomBytes(24).toString("base64url");
      const config = openCodeConfig({
        model: options.model,
        modelUrl: `${proxy.url}/v1`,
        modelKey: proxyKey,
        mcpUrl: mcp.url,
        mcpKey,
        contextWindow: options.contextWindow,
        maxOutputTokens: options.maxOutputTokens ?? 32_000,
        ...(options.instructions ? { instructions: options.instructions } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
      });
      // The config, with the model proxy's and the MCP server's keys and the session's instructions, goes in a file only
      // this user reads, in the drive's private config directory, and OpenCode reads it from OPENCODE_CONFIG (the pinned
      // build loads that path as its custom config). Not in the environment: one environment string holds at most
      // 128 KiB on Linux (a longer one fails the spawn with E2BIG), and a process's environment is readable in
      // /proc/<pid>/environ.
      writeFileSync(configFile, JSON.stringify(config), { mode: 0o600, flag: "wx" });
      // OpenCode's working directory: a fresh folder of the drive's own with an empty repository in it, OpenCode's project
      // root, so none of its walks reaches a folder above it; and no folder above it may hold OpenCode config
      // (./project-root.ts).
      driveDir = layProjectRoot(base);
      refuseConfigAbove(driveDir);
      const env = {
        ...(options.command.env ?? {}),
        HOME: dirs.home,
        XDG_CONFIG_HOME: dirs.config,
        XDG_DATA_HOME: dirs.data,
        XDG_CACHE_HOME: dirs.cache,
        XDG_STATE_HOME: dirs.state,
        TMPDIR: dirs.tmp,
        // git (the drive's check, and each git OpenCode runs) looks for no repository above the working directory. It does
        // not bound OpenCode's own walk for a `.git` (core/src/git.ts:185): the drive's repository in the folder stops that.
        GIT_CEILING_DIRECTORIES: dirname(driveDir),
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_CONFIG: configFile,
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      };
      // git, as OpenCode will run it, takes the folder as its repository's top (the drive's stop ends the check), and the
      // folder holds only that repository.
      await checkProjectRoot(driveDir, childEnv(options.env ?? process.env, env), options.confine, signal);
      onlyRepository(driveDir);
      server = await startOpenCodeServer({
        command: options.command.command,
        args: options.command.args,
        cwd: driveDir,
        password,
        signal,
        log,
        ...(options.env ? { from: options.env } : {}),
        ...(options.confine ? { confine: options.confine } : {}),
        ...(options.parentWatch ? { parentWatch: options.parentWatch } : {}),
        // The model proxy's key is in a file of this user's, which every process of its user can read: the proxy checks
        // that it comes from this OpenCode's own process.
        onSpawn: (pid) => proxy.admitProcess(pid),
        env,
      });
      const live = server;
      log("opencode: OpenCode listens", { url: live.url, mcp: mcp.url });
      // Before any prompt, OpenCode's own word on the project it opened, from its v1 routes (`/path`) and its v2 routes
      // (`/api/location`, which resolve their project at their first request and keep it): the drive's folder, which still
      // holds only its repository; else the drive stops here.
      await openedAt(live, driveDir, signal);
      onlyRepository(driveDir);

      // The event stream, open before anything is asked of the session (no event of a turn is missed): each try gets
      // `connectMs` to say `server.connected`, and a stream that does not, or that ends while OpenCode still runs, is
      // opened again, at most EVENT_TRIES times in the drive. After a reopen, OpenCode's own status says whether the turn
      // in flight ended in the gap.
      const connectMs = options.eventConnectMs ?? EVENT_CONNECT_MS;
      // A turn whose end may have passed while the stream was being opened again: OpenCode's status says.
      const caughtUp = async (owed: boolean): Promise<CatchUpFinish | undefined> => {
        const current = turn;
        const id = sessionID;
        if (!current || current.ended || !id) return;
        if (!current.accepted) {
          current.catchUpOwed = true;
          return;
        }
        // Acceptance owns the owed read. Other reconnects must leave its pending outcome alone.
        if (current.catchUpOwed && !owed) return;
        const ownsTurn = () => turn === current && !current.ended && !signal.aborted;
        const active = () => ownsTurn() && !current.abortingCatchUp;
        const deadline = performance.now() + Math.min(connectMs, EVENT_CONNECT_MS);
        const read = async <T>(path: string, valid: (body: unknown) => body is T): Promise<T | undefined> => {
          let backoff = 25;
          while (active()) {
            const remaining = Math.ceil(deadline - performance.now());
            if (remaining <= 0) return;
            const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, CATCH_UP_READ_MS))]);
            const reply = await live.request("GET", path, undefined, requestSignal).catch(() => undefined);
            if (!active()) return;
            if (reply?.status === 200 && valid(reply.body)) return reply.body;
            const pause = Math.min(backoff, deadline - performance.now());
            if (pause > 0) await delay(pause, undefined, { signal }).catch(() => {});
            backoff = Math.min(1_000, backoff * 2);
          }
        };
        const unreadable = async (): Promise<CatchUpFinish | undefined> => {
          if (!active()) return;
          current.abortingCatchUp = true;
          const stopped = await abortTurn(live, id, AbortSignal.any([signal, AbortSignal.timeout(INTERRUPT_MS)]));
          if (!ownsTurn()) return;
          if (!stopped) {
            exitAfterTurn = true;
            await stopServer(live);
            if (!ownsTurn()) return;
          }
          return { error: "OpenCode's status could not be read after its event stream reconnected", afterAbort: true };
        };
        while (active()) {
          const idles = current.idles;
          const states = await read("/session/status", isPlain);
          if (!states) return unreadable();
          if (!active()) return;
          const mine = states[id];
          if (!isPlain(mine) || (mine.type !== "busy" && mine.type !== "retry")) break;
          // An idle on the stream can be newer than the busy snapshot returned by this request.
          if (current.idles !== idles) continue;
          if (current.pendingEnd) break;
          current.busy = true;
          return;
        }
        // The turn ended while no one listened: its answer and its error are what OpenCode recorded of it, read back, and
        // the text the session has not had yet is said before the turn ends.
        const listed = await read(`/session/${id}/message`, Array.isArray);
        if (!listed) return unreadable();
        if (!active()) return;
        const messages = listed.filter(isPlain);
        const asked = messages.findIndex((m) => isPlain(m.info) && m.info.id === current.messageID);
        // Idle with no finished answer to this turn's message: OpenCode took the prompt and has not started its turn yet
        // (or not recorded it), so nothing ended. The stream open now carries the turn's busy and idle, which end it.
        const replies = (asked < 0 ? [] : messages.slice(asked + 1)).filter((m) => isPlain(m.info) && m.info.role === "assistant");
        const finished = replies.some((m) => {
          const info = m.info as Record<string, unknown>;
          return (isPlain(info.time) && typeof info.time.completed === "number") || typeof info.finish === "string" || isPlain(info.error);
        });
        if (!finished) return;
        const finish: TurnFinish = { error: current.error, cut: current.cut };
        for (const m of replies) {
          const info = isPlain(m.info) ? m.info : {};
          for (const part of Array.isArray(m.parts) ? m.parts.filter(isPlain) : []) {
            if (part.type === "tool") current.finalText = "";
            if (part.type !== "text" || typeof part.id !== "string" || typeof part.text !== "string") continue;
            const had = current.text.get(part.id) ?? "";
            if (part.text.length > had.length && part.text.startsWith(had)) ctx.live({ type: "text", delta: part.text.slice(had.length) });
            current.text.set(part.id, part.text);
            current.finalText = part.text;
          }
          const error = isPlain(info.error) ? info.error : undefined;
          if (error && error.name !== "MessageAbortedError") finish.error = errorText(error);
          if (typeof info.finish === "string") finish.cut = cutOf(info);
        }
        return finish;
      };
      const catchUp = async (owed = false) => {
        const current = turn;
        const finish = await caughtUp(owed).catch((): CatchUpFinish => {
          log("opencode: event stream catch-up failed");
          return { error: "OpenCode's answer could not be recovered after its event stream reconnected" };
        });
        if (finish && !owed && current && turn === current && !signal.aborted && (!current.abortingCatchUp || finish.afterAbort)) {
          current.end(outcomeOf(finish));
        }
        return finish;
      };
      // The stream's end once it has no tries left, or once OpenCode stopped: a turn asked after it fails at once with it,
      // since no event of that turn could reach the drive (one in flight is ended by it here).
      let streamDown: string | undefined;
      let opened!: () => void;
      let refused!: (error: Error) => void;
      const open = new Promise<void>((resolve, reject) => {
        opened = resolve;
        refused = reject;
      });
      open.catch(() => {});
      void (async () => {
        for (let tries = 1; ; tries++) {
          const attempt = new AbortController();
          let connected = false;
          const timer = setTimeout(() => attempt.abort(new Error(`no server.connected within ${connectMs} ms`)), connectMs);
          let why = "it ended";
          try {
            for await (const event of live.events(AbortSignal.any([signal, attempt.signal]))) {
              if (event.type === "server.connected") {
                connected = true;
                clearTimeout(timer);
                opened();
                if (tries > 1) void catchUp();
                continue;
              }
              onEvent(event);
            }
          } catch (error) {
            why = attempt.signal.aborted ? String((attempt.signal.reason as Error)?.message ?? attempt.signal.reason) : String((error as Error)?.message ?? error);
          } finally {
            clearTimeout(timer);
          }
          // The drive is stopping: whatever waits for the stream to open stops waiting too.
          if (signal.aborted) {
            refused(signal.reason instanceof Error ? signal.reason : new Error("the drive was stopped before OpenCode's event stream opened"));
            return;
          }
          await Promise.race([live.exited, sleep(250)]);
          if (!live.alive()) {
            const error = `OpenCode stopped: ${live.stderrTail().trim().slice(-300) || "its process ended"}`;
            streamDown = error;
            refused(new Error(`opencode: ${error}`));
            streamEnd(error);
            return;
          }
          if (tries >= EVENT_TRIES) {
            const error = `OpenCode's event stream ${connected ? "ended" : "did not open"} ${EVENT_TRIES} times (${why})`;
            streamDown = error;
            refused(new Error(`opencode: ${error}`));
            streamEnd(error);
            return;
          }
          log("opencode: the event stream is opened again", { tries, why: why.slice(0, 200) });
        }
      })();
      await open;

      // The session: given back from the log, or new.
      if (mirrored.length) {
        const answer = await live.request("POST", "/sync/replay", { directory: driveDir, events: replayEvents(mirrored, driveDir) }, signal);
        const id = isPlain(answer.body) ? answer.body.sessionID : undefined;
        if (answer.status !== 200 || id !== sessionID) throw new Error(`opencode: OpenCode did not take its session back from the log (${answer.status}): ${answer.text.slice(0, 300)}`);
        // The session runs in the drive's folder, as OpenCode itself says, or the drive stops before any prompt.
        const session = await live.request("GET", `/session/${encodeURIComponent(sessionID)}`, undefined, signal);
        const at = isPlain(session.body) ? session.body.directory : undefined;
        if (session.status !== 200 || at !== driveDir) throw new Error(`opencode: OpenCode took its session back in ${JSON.stringify(at)} (${session.status}), not in the drive's folder ${driveDir}, so the drive stops before any prompt`);
      } else {
        // A title of its own: OpenCode asks the model for none.
        const answer = await live.request("POST", "/session", { title: "AgentRun session" }, signal);
        const id = isPlain(answer.body) ? answer.body.id : undefined;
        if (answer.status !== 200 || typeof id !== "string") throw new Error(`opencode: OpenCode did not open a session (${answer.status}): ${answer.text.slice(0, 300)}`);
        sessionID = id;
        await mirror();
      }

      const runTurn = async (text: string, submission: string, covers: readonly string[] = []): Promise<Outcome> => {
        const id = messageId(submission);
        // A stop that landed after the prompt was placed: it is never sent, and no mark says it was (the settle carries it).
        if (signal.aborted) throw signal.reason;
        // The id it is sent under, in the log first: a recovery knows whether OpenCode recorded it, and a settle that it was
        // sent (its send mark, sentSubmissions): a crash between the two reads "marked, maybe sent", never sent twice.
        // A recovery's send carries placed prompts' words (`covers`): marked with it, so no settle, and no later recovery
        // once OpenCode holds it, sends them again.
        journal.append(PROMPT_STREAM, { submission, messageID: id, ...(covers.length ? { covers: [...covers] } : {}) });
        await journal.flush();
        let finish!: (outcome: Outcome) => void;
        const ended = new Promise<Outcome>((resolve) => { finish = resolve; });
        const current: ActiveTurn = {
          messageID: id, busy: false, idles: 0, accepted: false, ended: false, text: new Map(), finalText: "",
          end(outcome) {
            if (current.ended) return;
            current.ended = true;
            finish(outcome);
          },
        };
        turn = current;
        // The stream is gone (read with the turn set and nothing awaited between, so a later end reaches the turn itself):
        // nothing is sent, and the turn ends here, in the records, with why.
        if (streamDown !== undefined) {
          turn = undefined;
          const gone: Outcome = { status: "failed", error: streamDown };
          journal.message({ type: "turn", ...gone } satisfies TranscriptEntry);
          await journal.flush();
          return gone;
        }
        const answer = await live.request("POST", `/session/${sessionID}/prompt_async`, {
          messageID: id,
          agent: AGENT,
          model: { providerID: "openai", modelID: options.model },
          parts: [{ type: "text", text }],
        }, signal);
        if (answer.status >= 300) {
          turn = undefined;
          // The turn ends here, in the records, saying why: OpenCode's status and its reason.
          const refusedTurn: Outcome = { status: "failed", error: `OpenCode refused the message (${answer.status}): ${answer.text.slice(0, 300)}` };
          journal.message({ type: "turn", ...refusedTurn } satisfies TranscriptEntry);
          await journal.flush();
          return refusedTurn;
        }
        const stop = new Promise<Outcome>((resolve) => {
          const interrupted = () => resolve({ status: "interrupted" });
          if (signal.aborted) interrupted();
          else signal.addEventListener("abort", interrupted, { once: true });
        });
        current.accepted = true;
        if (current.catchUpOwed) {
          const recovered = await Promise.race([catchUp(true), stop.then(() => undefined)]);
          current.catchUpOwed = false;
          const pending = current.pendingEnd;
          if (!signal.aborted && (recovered || pending)) {
            current.end(outcomeOf({
              error: recovered?.error ?? pending?.error ?? current.error,
              cut: recovered?.cut ?? pending?.cut ?? current.cut,
            }));
          }
        }
        let outcome = await Promise.race([ended, stop]);
        const said = turn?.finalText ?? "";
        turn = undefined;
        if (signal.aborted) throw signal.reason;
        await barrier();
        // Interrupted, by a person's stop or the server's own: no end is written, as codex's interrupt writes none. The
        // turn stays open in the session: its host settles a person's stop (settleOpenTurn), and the next open resumes a
        // turn the server's stop cut, which is no one's stop (#1578).
        if (interrupting) return { status: "interrupted" };
        if (said) journal.message({ type: "message", role: "assistant", text: said });
        journal.message({ type: "turn", ...outcome } satisfies TranscriptEntry);
        await journal.flush();
        return outcome;
      };

      // A turn a crash cut off: the kernel's note, as a user message, then, as codex's recovery does (its owed
      // submissions), the whole words of each placed message OpenCode never recorded: the restored session holds no
      // other copy, so they are never cut (the note's own quotes are).
      const note = recoveryNote(ctx.state());
      if (note) {
        // Each placed prompt by the message it went in: its own, or the last recovery's that carried it (`covers`), so a
        // recovery of a recovery maps back to the first placement.
        const sent = new Map(prompts.filter((p) => p.submission && p.messageID).flatMap((p) => [p.submission!, ...(p.covers ?? [])].map((id) => [id, p.messageID!] as const)));
        const state = ctx.state();
        const lost = note.turn.placed
          .filter((id) => !sent.has(id) || !holdsMessage(mirrored, sent.get(id)!))
          .map((id) => state.submissions.find((x) => x.id === id))
          .filter((x): x is NonNullable<typeof x> => !!x && (x.kind === "prompt" || x.kind === "steer" || x.kind === "followUp"));
        const text = lost.length ? `${note.text}\n\nMessages that may not have reached you before the interruption:\n${lost.map((x) => quote(x.text ?? "")).join("\n")}` : note.text;
        journal.message({ type: "message", role: "user", text, synthetic: "recovery" });
        await placeSubmissions(ctx, note.pending);
        const outcome = await runTurn(text, `recovery:${transcriptCount(ctx.state())}`, [...lost.map((x) => x.id), ...note.pending.map((x) => x.id)]);
        if (interrupting) return void interrupting();
        if (exitAfterTurn) return;
        void outcome;
      }
      // The inbox: one submission per turn.
      for (;;) {
        await ctx.refresh();
        const [s] = ctx.pending();
        if (!s) break;
        await placeSubmissions(ctx, [s]);
        await runTurn(s.text ?? "", s.id);
        if (interrupting) return void interrupting();
        if (exitAfterTurn) return;
      }
    } finally {
      control?.(undefined);
      stopped.abort(new Error("the drive ended"));
      if (server) await stopServer(server);
      // The host's tool calls still running settle before the drive ends, as codex's do: the next drive reads their real
      // outcome, and no retry runs beside them. Not on a stop, which aborts them (close() waits for those briefly).
      if (!ctx.signal.aborted) await mcp.settle(ctx.deadline !== undefined ? Math.max(0, ctx.deadline - Date.now()) : CALLS_SETTLE_MS);
      await mcp.close().catch(() => {});
      await proxy.close().catch(() => {});
      // The config held the drive's keys: it goes with the drive.
      rmSync(configFile, { force: true });
      // OpenCode's working directory goes whole with the drive.
      if (driveDir !== undefined) removeProjectRoot(driveDir);
    }
  }
}

/** Refuse the drive unless OpenCode says its working directory and its project's root are both `dir`: `/path` for its v1
 *  routes, `/api/location` for its v2 routes. */
async function openedAt(server: OpenCodeServer, dir: string, signal: AbortSignal): Promise<void> {
  const path = await server.request("GET", "/path", undefined, signal);
  const location = await server.request("GET", "/api/location", undefined, signal);
  const said = {
    worktree: isPlain(path.body) ? path.body.worktree : undefined,
    directory: isPlain(path.body) ? path.body.directory : undefined,
    project: isPlain(location.body) && isPlain(location.body.project) ? location.body.project.directory : undefined,
    location: isPlain(location.body) ? location.body.directory : undefined,
  };
  if (path.status !== 200 || location.status !== 200 || Object.values(said).some((value) => value !== dir)) {
    throw new Error(`opencode: OpenCode did not open its working directory ${dir} as its project (${path.status}, ${location.status}: ${JSON.stringify(said).slice(0, 600)}), so the drive stops before any prompt`);
  }
}

/** `text` as a quote, line by line, as codex's recovery quotes a message. */
const quote = (text: string): string => text.split("\n").map((line) => `> ${line}`).join("\n");

/** A turn's error as OpenCode recorded it, in the words a run's error takes. A provider's answer (an APIError) leads with
 *  its HTTP status, as codex's does ("unexpected status 401 …"), so a refused key reads in plain words wherever a run's
 *  error is shown (key-refusal.ts); the pinned build keeps the status in the error's `statusCode`, apart from its message. */
function errorText(error: Record<string, unknown>): string {
  const data = isPlain(error.data) ? error.data : {};
  const message = String(data.message ?? error.name ?? "OpenCode reported an error");
  const status = error.name === "APIError" && typeof data.statusCode === "number" ? `${data.statusCode} ` : "";
  return `${status}${message}`.slice(0, 500);
}

/** How many transcript entries the session has: a recovery turn's own id. */
function transcriptCount(state: SessionState): number {
  return transcriptOf(state).length;
}
