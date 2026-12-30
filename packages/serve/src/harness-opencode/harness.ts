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
import { setTimeout as wait } from "node:timers/promises";
import { failingStep, STEP_CALLS_UNREAD, STEP_FAILED_CODE, type FailingStep } from "@parcha/agentrun-harness-acp";
import type { GateAnswer, GateCall, HostNotes, CutSpan } from "@parcha/agentrun-kernel";
import { SessionHalt, type Drive, type DriveContext, type HostTool, type SessionState } from "@parcha/agentrun-kernel/kernel";
import { hostNoteEntry, hostNoteText, journalRecords, journalTurn, NativeJournal, placeSubmissions, recoveryNote, resumeUnstartedCalls, stoppedCalls, toolBridge, transcriptOf, type ResultBudget, type TranscriptEntry } from "@parcha/agentrun-kernel/process";
import { peerModeOf, startModelProxy, type ModelProxyHooks, type ModelProxyOptions, type ParentWatch } from "@parcha/agentrun-kernel/host";
import { openCodeConfig } from "./config.js";
import { askedForSummary, ownMessage, stopAtSummary, unfinishedSummaries, danglingCalls, settleCall } from "./transcript.js";
import { startMcpServer } from "./host/mcp.js";
import { openCodePolicy, openCodeSteps, openCodeToolName, TOOL_PREFIX, UNRUN_CALLS, type WatchedCall } from "./host/policy.js";
import type { OpenCodeEgress } from "./host/egress.js";
import { GO_ENDS } from "./host/go.js";
import { childEnv, startOpenCodeServer, type ConfineChild, type OpenCodeServer } from "./host/server.js";
import { checkProjectRoot, layProjectRoot, onlyRepository, refuseConfigAbove, removeProjectRoot } from "./project-root.js";
import { evidenceOf, turnRouting, type Outcome, type ReadBack, type ReadScope, type RoutingTurn } from "./turn-routing.js";

/** The journal stream that holds OpenCode's own events for the session, as `/sync/history` gives them. */
export const SYNC_STREAM = "opencode.sync";
/** The journal stream that holds the message id each submission was sent under. */
export const PROMPT_STREAM = "opencode.prompt";
const TRIES_STREAM = "opencode.tries";
type StepTries = NonNullable<Parameters<FailingStep["begin"]>[0]> & { unrun?: true };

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
const READ_STALL_MS = 30_000;
/** How long a drive that was not stopped waits, at its end, for the host tool calls still running to settle, when the
 *  kernel gives it no deadline (DriveContext.deadline). Codex waits for its in-flight calls the same way
 *  (run-adapters-codex/src/harness.ts:815-819 and :1125-1128), bounded by its own invocation deadline, which is
 *  codex-internal (invocationDeadline: the World's runtime deadline, else 10 minutes); this is opencode's own bound. */
export const CALLS_SETTLE_MS = 30_000;

export interface OpenCodeHarnessOptions {
  /** What the host has to say to the model with the session's next message (SessionIO.hostNotes). */
  hostNotes?: HostNotes;
  /** The host signal can fence a managed close while its last history snapshot is in flight. */
  ownerSignal?: AbortSignal;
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
  /** Hold OpenCode's network to the drive's model proxy and MCP server, or start none (host/egress.ts). */
  egress?: OpenCodeEgress;
  parentWatch?: ParentWatch;
  /** The provider the proxy forwards to and its credential, read per request. */
  provider: { origin: string; credential: () => Promise<string> | string; headers?: Readonly<Record<string, string>>; gateway?: "litellm"; go?: boolean; refused?: ModelProxyOptions["credentialRefused"]; planRefused?: ModelProxyOptions["planRefused"] };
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
  /** The host's finder of spans no cut of a tool result may stand inside (SessionIO.crosses). */
  crosses?: CutSpan;
}

/** What the adapter holds of the drive in flight, to stop its turn. */
export interface DriveControl {
  /** Stop the turn in flight: OpenCode aborts it, and the drive ends once OpenCode's records of it are mirrored, with no
   *  end written for the turn (it stays open). Resolves true when that happened within `ms`, false when the drive must be
   *  halted instead. */
  interrupt(ms: number): Promise<boolean>;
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
 *  for. A name that is not offered but whose small letters are (`Hands_bash`) is that tool's, as OpenCode takes it. */
class CallIds {
  private readonly seen = new Map<string, string[]>();
  private readonly waiting = new Map<string, ((id: string) => void)[]>();
  private readonly used = new Set<string>();

  /** `offered`: the tools' names as the model is given them (`hands_<host tool>`). */
  constructor(private readonly offered: ReadonlySet<string>) {}

  add(call: WatchedCall): void {
    const name = openCodeToolName(call.name, this.offered);
    if (!name.startsWith(TOOL_PREFIX) || this.used.has(call.callId)) return;
    let args: unknown = {};
    try {
      args = call.arguments.trim() ? JSON.parse(call.arguments) : {};
    } catch {
      return; // OpenCode cannot call it either: its arguments are not JSON
    }
    const key = `${name.slice(TOOL_PREFIX.length)}\0${canonical(isPlain(args) ? args : {})}`;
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

/** Each call the session's record left with no end, ended as stopped: no later drive runs it (AdapterSession.stopCalls). */
export async function answerStoppedCalls(drive: Drive): Promise<void> {
  const journal = new NativeJournal(drive);
  let mirrored: readonly SyncEvent[] = (await journal.read<unknown>(SYNC_STREAM)).map((r) => r.data).filter(isSyncEvent);
  for (const { call, outcome } of stoppedCalls(drive, danglingCalls(mirrored))) {
    const settled = settleCall(mirrored, call.callId, outcome);
    for (const event of settled.slice(mirrored.length)) journal.append(SYNC_STREAM, event, { id: event.id });
    mirrored = settled;
  }
  await journal.flush();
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
    async drive(ctx: DriveContext): Promise<"interrupted" | void> {
      if (idle(ctx)) return;
      return driveOnce(ctx);
    },
  };

  async function driveOnce(ctx: DriveContext): Promise<"interrupted" | void> {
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

    const calls = new CallIds(new Set(options.tools.map((t) => `${TOOL_PREFIX}${t.name}`)));
    // OpenCode's working directory, the drive's own folder (./project-root.ts), once it is made.
    let driveDir: string | undefined;
    const stopped = new AbortController();
    const signal = AbortSignal.any([ctx.signal, stopped.signal]);
    const ownerSignal = options.ownerSignal ?? ctx.signal;
    const childStop = new AbortController();
    const childSignal = AbortSignal.any([ownerSignal, childStop.signal]);
    let server: OpenCodeServer | undefined;
    let sessionReady = false;
    type CloseCheckpoint = { signal: AbortSignal; deadline: number };
    let closeCheckpoint: CloseCheckpoint | undefined;
    const stopChildAtDeadline = () => childStop.abort(closeCheckpoint?.signal.reason);
    const stopChild = () => {
      const reason = signal.reason;
      if (sessionReady && !ownerSignal.aborted && server?.alive() && reason instanceof SessionHalt && reason.kind === "closed") {
        const now = Date.now();
        const deadline = Math.min(now + INTERRUPT_MS, ctx.deadline ?? Infinity);
        if (deadline > now) {
          closeCheckpoint = { signal: AbortSignal.any([ownerSignal, AbortSignal.timeout(deadline - now)]), deadline };
          closeCheckpoint.signal.addEventListener("abort", stopChildAtDeadline, { once: true });
          journal.checkpointOnClose(closeCheckpoint);
          return;
        }
      }
      childStop.abort(reason);
    };
    if (signal.aborted) stopChild();
    else signal.addEventListener("abort", stopChild, { once: true });

    // The mirror: OpenCode's events for the session since the last mirror, into the log. One at a time.
    let mirroring: Promise<void> = Promise.resolve();
    const mirror = (readSignal = signal): Promise<void> => {
      const run = mirroring.then(async () => {
        if (!server || !sessionID || !server.alive()) return;
        readSignal.throwIfAborted();
        const answer = await server.request("POST", "/sync/history", lastSeq < 0 ? {} : { [sessionID]: lastSeq }, readSignal);
        readSignal.throwIfAborted();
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
    const barrier = async (readSignal = signal) => {
      await mirror(readSignal);
      await journal.flush();
    };
    const checkpoint = async (window: AbortSignal, driveSignal = signal): Promise<boolean> => {
      const cleanup = AbortSignal.any([driveSignal, window]);
      if (cleanup.aborted || !server?.alive() || !sessionID) return false;
      let stop!: () => void;
      const expired = new Promise<false>((resolve) => { stop = () => resolve(false); });
      cleanup.addEventListener("abort", stop, { once: true });
      try {
        return await Promise.race([barrier(cleanup).then(() => !cleanup.aborted, () => false), expired]);
      } finally {
        cleanup.removeEventListener("abort", stop);
      }
    };

    // The gate is asked once OpenCode's record of the call is in the log (its transcript, mirrored; nothing of the call's
    // own): a call the gate parks is then in the transcript a later process starts from, dangling under its own id.
    const gate = options.gate;
    const bridge = toolBridge(ctx, options.tools, {
      ...(gate ? { gate: async (call: GateCall) => (await barrier(), gate(call)) } : {}),
      beforeNever: () => barrier(),
      ...(options.resultBudget ? { budget: options.resultBudget } : {}),
      ...(options.crosses ? { crosses: options.crosses } : {}),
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
    /** The host's notes sent with a message, until the log holds that message. */
    let noted: { readonly messageID: string; readonly words: readonly string[] } | undefined;
    const notesHeld = async () => {
      const held = noted;
      if (!held || !holdsMessage(mirrored, held.messageID)) return;
      noted = undefined;
      await options.hostNotes!.told(held.words);
    };
    // The mirror before admission tells a summary apart even in a session with no tools.
    let summary = false;
    // A reader belongs to one request. Later steps and turns never inherit its refusal.
    let answer: { refusal?: string } = {};
    // One of the row's calls named an unavailable tool. Keep its distinct refusal across recovery.
    let unrun = false;
    // The last answer ended cleanly with no words and no call. OpenCode ends its turn on it, and the turn completes with
    // nothing said: whether the model is asked to go on is the server's to decide.
    let blank = false;
    const steps: FailingStep = failingStep({
      api: openCodeSteps(() => summary, (kind) => {
        if (kind === "unrun") unrun = true;
        steps.call(kind === "whole");
      }, () => answer, () => { blank = true; }),
      told: {
        asked() {},
        waiting() {},
        tries(count) {
          if (!count.tries) unrun = false;
          journal.append(TRIES_STREAM, unrun ? { ...count, unrun: true } : count);
        },
      },
    });
    const hooks: ModelProxyHooks = {
      ...options.hooks,
      // No paid request runs ahead of the log: what OpenCode recorded before it is mirrored first.
      beforeRequest: async (request) => {
        await barrier();
        await notesHeld();
        // The turn's last answer filled the window: OpenCode would sum up at once and have the model answer again, over the
        // answer it gave. The turn ends on that answer, unpaid from here; the next message begins with the summary.
        // A summary that came cut or empty ends the turn too, or the model would go on without what came before it; so do
        // requests that go on being refused for length however often the conversation is summed up.
        const turn = turns.current();
        if (interrupted || turn?.phase.kind === "aborting") throw new SessionHalt("interrupted");
        const stop = turn && stopAtSummary(mirrored, turn.messageID);
        if (stop) {
          const outcome: Outcome = "answered" in stop
            ? { status: "completed", ...cutOf(stop.answered) }
            : "refused" in stop
              ? { status: "failed", error: `${turn.error.kind === "present" ? turn.error.value : "The provider refused the request as too long."} (refused for length again after the conversation was summed up ${stop.refused} times)` }
              : { status: "failed", error: `The conversation outgrew the model's window and its summary came ${stop.unwritten === "cut" ? "cut at the model's output limit" : "back empty"}, so the turn ends here.` };
          void abort(turn, outcome);
          throw new Error("the turn ends at its summary: nothing more is asked before the next message");
        }
        const last = mirrored.findLast((event) => isPlain(event.data.info) && event.data.info.role === "assistant");
        answer = {};
        summary = isPlain(last?.data.info) && last.data.info.summary === true;
        const words = steps.refused({ model: request.model });
        if (words !== undefined) {
          // OpenCode can retry even a local refusal. End this turn while the request is still unsent.
          const failure = words === STEP_CALLS_UNREAD && unrun ? `${STEP_FAILED_CODE}: ${UNRUN_CALLS}` : steps.failed() ?? words;
          failTurn(failure);
          throw new Error(failure);
        }
        // Only here: a turn that ends at its summary, above, still ends on the answer before it.
        blank = false;
        return options.hooks.beforeRequest(request);
      },
    };
    const proxyKey = randomBytes(32).toString("base64url");
    const proxy = await startModelProxy({
      policy: {
        ...openCodePolicy({ model: options.model, tools: options.tools.map((t) => t.name), ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}), ...(shown === undefined ? {} : { directory: { opened: () => driveDir, shown } }), ...(options.provider.go ? { go: true } : {}), onCall: (call) => calls.add(call) }),
        // The step already counts answers whose calls were all unread, including mixed rows.
        brokenCalls: undefined,
      },
      hooks,
      // The turn budget the bridge's calls share: the proxy opens it with each answer's facts.
      ...(options.resultBudget?.turn ? { turn: options.resultBudget.turn } : {}),
      model: options.model,
      origin: options.provider.origin,
      credential: async () => (await options.provider.credential()) ?? "",
      ...(options.provider.headers ? { headers: options.provider.headers } : {}),
      ...(options.provider.gateway ? { gateway: options.provider.gateway } : {}),
      ...(options.provider.refused ? { credentialRefused: options.provider.refused } : {}),
      ...(options.provider.planRefused ? { planRefused: options.provider.planRefused } : {}),
      ...(options.price ? { price: options.price } : {}),
      log,
      fetch: steps.fetch(options.fetch),
      // The provider stopped the turn's answer on its content filter: no retry of it can pass, so the turn ends at once.
      onFiltered: (message) => ctx.halt?.(new Error(message)),
      // The proxy stopped a request the provider sent nothing on for its stall bound: the turn ends in its words. On a
      // person's plan, one it refused or stopped paying for ends the turn for good (failTurn).
      onFinal: (message, code) => (options.provider.go && GO_ENDS.has(code) ? failTurn(message) : ctx.halt?.(new Error(message))),
      // Its key is checked to come from OpenCode's own process (onSpawn, below), never from its children. Enforced,
      // unless the host's environment asks for log only or off (PEER_CHECK_ENV).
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

    const say = (delta: string) => ctx.live({ type: "text", delta });
    // Live deltas cannot be taken back. Hold only trailing whitespace until the next
    // words or tool, in case a refusal needs to replace it with a paragraph break.
    let trailing = "";
    const flushText = (words = "") => {
      if (trailing || words) say(trailing + words);
      trailing = "";
    };
    const turns = turnRouting((delta) => {
      const words = delta.trimEnd();
      if (words) flushText(words);
      trailing += delta.slice(words.length);
    });
    const partKinds = new Map<string, string>();
    const roles = new Map<string, string>();
    /** OpenCode's summaries of the conversation, by message id. */
    const summaries = new Set<string>();
    const answers = (messageID: unknown) => roles.get(String(messageID)) !== "user" && !summaries.has(String(messageID));
    let retiring = false;
    let closingChild: Promise<unknown> | undefined;
    const closeChild = (child: OpenCodeServer) => closingChild ??= (async () => {
      if (!childSignal.aborted) child.kill();
      await Promise.race([child.exited, sleep(5_000)]);
    })();
    const abort = (current: RoutingTurn, outcome: Outcome, ms = INTERRUPT_MS): Promise<void> => {
      if (current.phase.kind === "aborting") return current.phase.done;
      if (current.phase.kind === "ended") return Promise.resolve();
      const child = server;
      const id = sessionID;
      if (!child || !id || signal.aborted || !child.alive()) {
        turns.dispatch(current.token, { kind: "finish", outcome });
        return Promise.resolve();
      }
      turns.dispatch(current.token, { kind: "abort", run: async (phase, idle) => {
        const left = ctx.deadline === undefined ? ms : Math.min(ms, Math.max(0, ctx.deadline - Date.now()));
        const window = AbortSignal.any([signal, AbortSignal.timeout(left)]);
        const saved = checkpoint(window);
        const response = await child.request("POST", `/session/${id}/abort`, undefined, window).catch(() => undefined);
        if (response && response.status < 300) await Promise.race([idle, child.exited, wait(left, undefined, { signal: window }).catch(() => {})]);
        const beforeAbort = await saved;
        // Read updates written during the abort wait, including when idle was never confirmed.
        const reachable = child.alive() && !signal.aborted;
        if (reachable) {
          const saved = await checkpoint(window.aborted ? AbortSignal.timeout(INTERRUPT_MS) : window);
          turns.dispatch(current.token, { kind: "abort-mirrored", saved });
        }
        const mirrored = beforeAbort && (!reachable || current.abortMirrored);
        if (child.alive() && !signal.aborted && !phase.idle) {
          retiring = true;
          await closeChild(child);
        }
        if (!mirrored) retiring = true;
        turns.dispatch(current.token, { kind: "finish", outcome: mirrored ? outcome : { status: "interrupted" } });
      } });
      const phase = turns.current()?.phase;
      return phase?.kind === "aborting" ? phase.done : Promise.resolve();
    };

    /** The words the running turn ends in when the proxy ends it. */
    let refusal: string | undefined;
    /** Ends the turn as OpenCode's own failed turn ends, with its end in the records: a halt would leave it open, and the
     *  next message, or the next open, would take up a refused turn. */
    const failTurn = (message: string): void => {
      const turn = turns.current();
      if (!turn || turn.phase.kind === "ended") return ctx.halt?.(new Error(message));
      if (turn.phase.kind !== "aborting") refusal = message;
      void abort(turn, { status: "failed", error: message });
    };

    // The host's interrupt stopped this drive's turn (OpenCode ended it, so the drive is not halted): its end goes straight
    // to close(), which stops the calls still running and lets one go at HOST_CALL_STOP_MS, as a halted drive's does.
    let interrupted = false;
    control?.({
      async interrupt(ms) {
        const turn = turns.current();
        if (!turn || turn.phase.kind === "ended") return false;
        interrupted = true;
        await abort(turn, { status: "interrupted" }, ms);
        return true;
      },
    });

    const onEvent = (event: { type?: string; properties?: Record<string, unknown> }) => {
      const turn = turns.current();
      if (turn?.phase.kind === "ended") return;
      const p = event.properties ?? {};
      if (event.type === "message.updated" && isPlain(p.info) && typeof p.info.id === "string" && typeof p.info.role === "string") {
        roles.set(p.info.id, p.info.role);
        // OpenCode's summary of a long conversation is written for the model: none of it is the turn's answer.
        if (p.info.summary === true) {
          summaries.add(p.info.id);
          return;
        }
        // An answer that finished: the newest decides whether the turn's answer was cut.
        if (turn && p.info.role === "assistant" && typeof p.info.finish === "string" && (p.sessionID === undefined || p.sessionID === sessionID)) {
          turns.dispatch(turn.token, { kind: "finished-answer", cut: evidenceOf(cutOf(p.info)), ends: p.info.finish !== "tool-calls" && !p.info.error });
        }
        return;
      }
      if (p.sessionID !== undefined && p.sessionID !== sessionID) return;
      if (event.type === "message.part.updated" && isPlain(p.part) && typeof p.part.id === "string" && typeof p.part.type === "string") {
        partKinds.set(p.part.id, p.part.type);
        if (turn && p.part.type === "text" && typeof p.part.text === "string" && answers(p.part.messageID)) {
          turns.dispatch(turn.token, { kind: "text", part: { id: p.part.id, text: p.part.text } });
        }
        if (turn && p.part.type === "tool") {
          flushText();
          turns.dispatch(turn.token, { kind: "tool" });
        }
        return;
      }
      if (event.type === "message.part.delta" && turn && p.field === "text" && typeof p.delta === "string" && typeof p.partID === "string") {
        if (partKinds.get(p.partID) !== "text" || !answers(p.messageID)) return;
        turns.dispatch(turn.token, { kind: "delta", part: { id: p.partID, text: p.delta } });
        return;
      }
      if (!turn) return;
      const status = event.type === "session.status" && isPlain(p.status) ? p.status.type : undefined;
      if (status === "busy" || status === "retry") turns.dispatch(turn.token, { kind: "busy" });
      else if (status === "idle" || event.type === "session.idle") turns.dispatch(turn.token, { kind: "idle" });
      else if (event.type === "session.error") {
        const error = isPlain(p.error) ? p.error : {};
        turns.dispatch(turn.token, { kind: "error", error: evidenceOf(error.name === "MessageAbortedError" ? undefined : errorText(error)) });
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
        // OpenCode installs its plugin package into its config directory at every start and has no switch against it. npm's
        // security audit of that install holds OpenCode's one thread for about two minutes. Offline, the install fails at
        // once, which OpenCode logs and goes on from: no session loads a plugin.
        npm_config_offline: "true",
      };
      // git, as OpenCode will run it, takes the folder as its repository's top (the drive's stop ends the check), and the
      // folder holds only that repository.
      await checkProjectRoot(driveDir, childEnv(options.env ?? process.env, env), options.confine, signal);
      onlyRepository(driveDir);
      const started = await startOpenCodeServer({
        command: options.command.command,
        args: options.command.args,
        cwd: driveDir,
        password,
        signal: childSignal,
        log,
        ...(options.env ? { from: options.env } : {}),
        ...(options.confine ? { confine: options.confine } : {}),
        ...(options.egress ? { egress: { ...options.egress, ports: [proxy.url, mcp.url].map((url) => Number(new URL(url).port)) } } : {}),
        ...(options.parentWatch ? { parentWatch: options.parentWatch } : {}),
        // The model proxy's key is in a file of this user's, which every process of its user can read: the proxy checks
        // that it comes from this OpenCode's own process.
        onSpawn: (pid) => proxy.admitProcess(pid),
        env,
      });
      if (started.kind === "failed") throw started.error;
      const live = server = started.server;
      log("opencode: OpenCode listens", { url: live.url, mcp: mcp.url });
      // Before any prompt, OpenCode's own word on the project it opened, from its v1 routes (`/path`) and its v2 routes
      // (`/api/location`, which resolve their project at their first request and keep it): the drive's folder, which still
      // holds only its repository; else the drive stops here.
      const project = await openedAt(live, driveDir, signal);
      onlyRepository(driveDir);

      // The event stream, open before anything is asked of the session (no event of a turn is missed): each try gets
      // `connectMs` to say `server.connected`, and a stream that does not, or that ends while OpenCode still runs, is
      // opened again, at most EVENT_TRIES times in the drive. After a reopen, OpenCode's own status says whether the turn
      // in flight ended in the gap.
      const connectMs = options.eventConnectMs ?? EVENT_CONNECT_MS;
      const readBack = (messageID: string, listed: unknown[]): ReadBack | undefined => {
        const messages = listed.filter(isPlain);
        const asked = messages.findIndex((m) => isPlain(m.info) && m.info.id === messageID);
        if (asked < 0) return;
        const replies = [];
        for (const [i, m] of messages.entries()) {
          if (i <= asked) continue;
          // OpenCode's own messages around a summary are no new question.
          if (isPlain(m.info) && m.info.role === "user") {
            if (ownMessage(messages, i)) continue;
            break;
          }
          if (isPlain(m.info) && m.info.role === "assistant") replies.push({ info: m.info, parts: m.parts });
        }
        const last = replies.at(-1)?.info;
        // A summary is never the turn's end: OpenCode goes on after it.
        if (last?.summary === true && !isPlain(last.error)) return;
        if (!last || last.finish === "tool-calls" || !(typeof last.finish === "string" || isPlain(last.error) || (isPlain(last.time) && typeof last.time.completed === "number"))) return;
        const recovered: ReadBack["parts"][number][] = [];
        for (const { info, parts } of replies) {
          if (info.summary === true) continue;
          for (const part of Array.isArray(parts) ? parts.filter(isPlain) : []) {
            if (part.type === "tool") recovered.push({ kind: "tool" });
            else if (part.type === "text" && typeof part.id === "string" && typeof part.text === "string") {
              recovered.push({ kind: "text", id: part.id, text: part.text });
            }
          }
        }
        const error = isPlain(last.error) && last.error.name !== "MessageAbortedError" ? errorText(last.error) : undefined;
        return { parts: recovered, error: evidenceOf(error), cut: typeof last.finish === "string" ? evidenceOf(cutOf(last)) : { kind: "unknown" } };
      };
      const reconcile = async (current: RoutingTurn, id: string, scope: ReadScope) => {
        const reading = AbortSignal.any([signal, scope.signal]);
        const owns = () => turns.ownsRead(current.token, scope.id) && !reading.aborted;
        const read = async <T>(path: string, valid: (body: unknown) => body is T): Promise<T | undefined> => {
          let backoff = 100;
          while (owns()) {
            const stalled = new AbortController();
            let timer: ReturnType<typeof setTimeout>;
            const progress = () => {
              clearTimeout(timer);
              timer = setTimeout(() => stalled.abort(), READ_STALL_MS);
              timer.unref?.();
            };
            progress();
            const answer = await live.request("GET", path, undefined, AbortSignal.any([reading, stalled.signal]), progress)
              .catch(() => undefined).finally(() => clearTimeout(timer));
            if (!owns()) return;
            if (answer?.status === 200 && valid(answer.body)) return answer.body;
            if (answer?.status === 401 || answer?.status === 403) {
              await abort(current, { status: "failed", error: `OpenCode refused to read its session after reconnecting (${answer.status})` });
              return;
            }
            await wait(backoff, undefined, { signal: reading }).catch(() => {});
            backoff = Math.min(backoff * 2, 1_000);
          }
        };
        while (owns()) {
          const { idles, busies } = current;
          const states = await read("/session/status", isPlain);
          if (!states || !owns()) return;
          const mine = states[id];
          if (isPlain(mine) && (mine.type === "busy" || mine.type === "retry")) {
            if (current.idles !== idles) continue;
            turns.dispatch(current.token, { kind: "read-busy", read: scope.id });
            break;
          }
          if (current.busies !== busies && !current.pendingEnd) continue;
          const messages = await read(`/session/${id}/message`, Array.isArray);
          if (!messages || !owns()) return;
          if (current.busies !== busies && !current.pendingEnd) continue;
          const recovered = readBack(current.messageID, messages);
          turns.dispatch(current.token, { kind: "read-back", read: scope.id, recovered });
          break;
        }
        if (owns()) turns.dispatch(current.token, { kind: "read-release", read: scope.id });
      };
      const catchUp = (current: RoutingTurn) => {
        const id = sessionID;
        if (!id) return;
        turns.dispatch(current.token, {
          kind: "read-start",
          run: (read) => reconcile(current, id, read),
          failed: (owned) => {
            log("opencode: event stream catch-up failed");
            if (owned) void abort(current, { status: "interrupted" });
          },
        });
      };
      // The stream's end once it has no tries left, or once OpenCode stopped: a turn asked after it fails at once with it,
      // since no event of that turn could reach the drive (one in flight is ended by it here).
      let streamDown: string | undefined;
      type Readiness = { kind: "ready"; server: OpenCodeServer; project: string } | { kind: "failed"; error: Error };
      let publishReadiness!: (result: Readiness) => void;
      const readiness = new Promise<Readiness>((resolve) => { publishReadiness = resolve; });
      const ready = { kind: "ready", server: live, project } as const;
      const refuseStartup = (error: Error) => publishReadiness({ kind: "failed", error });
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
                publishReadiness(ready);
                const turn = turns.current();
                if (tries > 1 && turn) turns.dispatch(turn.token, { kind: "reconnected", catchUp: () => catchUp(turn) });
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
            refuseStartup(signal.reason instanceof Error ? signal.reason : new Error("the drive was stopped before OpenCode's event stream opened"));
            return;
          }
          const disconnected = turns.current();
          if (disconnected) turns.dispatch(disconnected.token, { kind: "disconnected" });
          await Promise.race([live.exited, sleep(250)]);
          if (!live.alive()) {
            const error = `OpenCode stopped: ${live.stderrTail().trim().slice(-300) || "its process ended"}`;
            streamDown = error;
            refuseStartup(new Error(`opencode: ${error}`));
            retiring = true;
            const turn = turns.current();
            if (turn && turn.phase.kind !== "aborting") turns.dispatch(turn.token, { kind: "finish", outcome: { status: "failed", error } });
            return;
          }
          if (tries >= EVENT_TRIES) {
            const error = `OpenCode's event stream ${connected ? "ended" : "did not open"} ${EVENT_TRIES} times (${why})`;
            streamDown = error;
            refuseStartup(new Error(`opencode: ${error}`));
            const turn = turns.current();
            if (turn) void abort(turn, { status: "failed", error });
            return;
          }
          log("opencode: the event stream is opened again", { tries, why: why.slice(0, 200) });
        }
      })();
      const startup = await readiness;
      if (startup.kind === "failed") throw startup.error;

      // The session: given back from the log, or new.
      if (mirrored.length) {
        const answer = await startup.server.request("POST", "/sync/replay", { directory: startup.project, events: replayEvents(mirrored, startup.project) }, signal);
        const id = isPlain(answer.body) ? answer.body.sessionID : undefined;
        if (answer.status !== 200 || id !== sessionID) throw new Error(`opencode: OpenCode did not take its session back from the log (${answer.status}): ${answer.text.slice(0, 300)}`);
        // The session runs in the drive's folder, as OpenCode itself says, or the drive stops before any prompt.
        const session = await startup.server.request("GET", `/session/${encodeURIComponent(sessionID)}`, undefined, signal);
        const at = isPlain(session.body) ? session.body.directory : undefined;
        if (session.status !== 200 || at !== startup.project) throw new Error(`opencode: OpenCode took its session back in ${JSON.stringify(at)} (${session.status}), not in the drive's folder ${startup.project}, so the drive stops before any prompt`);
      } else {
        // A title of its own: OpenCode asks the model for none.
        const answer = await startup.server.request("POST", "/session", { title: "AgentRun session" }, signal);
        const id = isPlain(answer.body) ? answer.body.id : undefined;
        if (answer.status !== 200 || typeof id !== "string") throw new Error(`opencode: OpenCode did not open a session (${answer.status}): ${answer.text.slice(0, 300)}`);
        sessionID = id;
        await mirror();
      }
      sessionReady = true;

      // A summary that failed or was cut short is taken out before the next message, so the model reads the whole
      // conversation again and OpenCode sums it up anew.
      const dropUnfinishedSummaries = async () => {
        if (!askedForSummary(mirrored)) return;
        const path = `/session/${encodeURIComponent(sessionID!)}/message`;
        const listed = await live.request("GET", path, undefined, signal);
        if (listed.status !== 200 || !Array.isArray(listed.body)) throw new Error(`opencode: OpenCode did not list its session's messages (${listed.status}): ${listed.text.slice(0, 300)}`);
        for (const id of unfinishedSummaries(listed.body)) {
          const removed = await live.request("DELETE", `${path}/${encodeURIComponent(id)}`, undefined, signal);
          if (removed.status >= 300) throw new Error(`opencode: OpenCode did not remove an unfinished summary (${removed.status}): ${removed.text.slice(0, 300)}`);
          log("opencode: an unfinished summary is removed", { message: id });
        }
      };
      const runTurn = async (text: string, submission: string, covers?: readonly string[]): Promise<Outcome> => {
        const id = messageId(submission);
        // A stop that landed after the prompt was placed: it is never sent, and no mark says it was (the settle carries it).
        if (signal.aborted) throw signal.reason;
        await dropUnfinishedSummaries();
        // The id it is sent under, in the log first: a recovery knows whether OpenCode recorded it, and a settle that it was
        // sent (its send mark, sentSubmissions): a crash between the two reads "marked, maybe sent", never sent twice.
        // A recovery's send carries placed prompts' words (`covers`): marked with it, so no settle, and no later recovery
        // once OpenCode holds it, sends them again.
        journal.append(PROMPT_STREAM, { submission, messageID: id, ...(covers?.length ? { covers: [...covers] } : {}) });
        // The host's notes go as parts of their own that OpenCode marks as no person's (`synthetic`).
        const words = options.hostNotes?.due() ?? [];
        for (const said of words) journal.message(hostNoteEntry(said));
        noted = words.length ? { messageID: id, words } : undefined;
        // Only a recovery carries prior submissions and their unanswered tries across drives.
        const kept = journal.records<StepTries>(TRIES_STREAM).at(-1)?.data;
        if (!covers && kept?.tries) journal.append(TRIES_STREAM, { tries: 0 });
        await journal.flush();
        steps.begin(covers ? kept : undefined);
        summary = false;
        answer = {};
        unrun = !!covers && kept?.unrun === true;
        const current = turns.open(id);
        refusal = undefined;
        if (options.provider.go) proxy.openTurn();
        // The stream is gone (read with the turn set and nothing awaited between, so a later end reaches the turn itself):
        // nothing is sent, and the turn ends here, in the records, with why.
        if (streamDown !== undefined) {
          turns.dispatch(current.token, { kind: "release" });
          const gone: Outcome = { status: "failed", error: streamDown };
          journal.message({ type: "turn", ...gone } satisfies TranscriptEntry);
          await journal.flush();
          return gone;
        }
        let promptFailure: { error: unknown } | undefined;
        const stop = () => { void abort(current, { status: "interrupted" }); };
        signal.addEventListener("abort", stop, { once: true });
        proxy.message();
        void live.request("POST", `/session/${sessionID}/prompt_async`, {
          messageID: id,
          agent: AGENT,
          model: { providerID: "openai", modelID: options.model },
          parts: [...words.map((said) => ({ type: "text", text: hostNoteText(said), synthetic: true })), { type: "text", text }],
        }, signal).then((answer) => {
          if (answer.status >= 300) {
            const refused: Outcome = { status: "failed", error: `OpenCode refused the message (${answer.status}): ${answer.text.slice(0, 300)}` };
            turns.dispatch(current.token, {
              kind: "refused", outcome: refused,
              ...(answer.status === 409 ? { conflict: () => { void abort(current, refused); } } : {}),
            });
          } else turns.dispatch(current.token, { kind: "accepted", catchUp: () => catchUp(current) });
        }, (error: unknown) => {
          if (turns.current()?.token !== current.token || current.phase.kind === "ended" || current.phase.kind === "aborting") return;
          promptFailure = { error };
          void abort(current, { status: "interrupted" });
        });
        if (signal.aborted) stop();
        const ended = await current.ended;
        steps.close();
        const failure = ended.status === "completed" && !ended.stopReason && !summary && !blank ? steps.nothing() : undefined;
        const outcome: Outcome = failure ? { status: "failed", error: failure } : ended;
        signal.removeEventListener("abort", stop);
        turns.dispatch(current.token, { kind: "release" });
        const record = !failure && !refusal && !current.refused;
        const declined = record && outcome.status === "completed" && !outcome.stopReason && !summary
          && answer.refusal && !current.finalText.endsWith(answer.refusal) ? answer.refusal : undefined;
        if (!declined) flushText();
        if (signal.aborted) throw signal.reason;
        if (promptFailure) throw promptFailure.error;
        // Interrupted, by a person's stop or the server's own: no end is written, as codex's interrupt writes none. The
        // turn stays open in the session: its host settles a person's stop (settleOpenTurn), and the next open resumes a
        // turn the server's stop cut, which is no one's stop (#1578).
        if (outcome.status === "interrupted") {
          // Ended by the proxy, and OpenCode's records of it did not come back in time: failed in its words, still open.
          if (refusal !== undefined && !interrupted) throw new Error(refusal);
          return outcome;
        }
        if (!current.refused && !current.abortMirrored) await barrier();
        if (record) {
          let text = current.finalText;
          // OpenCode drops refusal parts. Wait for its last text (including any reconnect read)
          // before filling the gap, and deliver the words together even when a secret spans deltas.
          if (declined) {
            trailing = "";
            text = text.trimEnd();
            const refused = declined.trimStart();
            const delta = text ? "\n\n" + refused : refused;
            say(delta);
            text += delta;
          }
          if (text) journal.message({ type: "message", role: "assistant", text });
        }
        journal.message({ type: "turn", ...outcome } satisfies TranscriptEntry);
        await journal.flush();
        return outcome;
      };

      // A turn a crash cut off: the kernel's note, as a user message, then, as codex's recovery does (its owed
      // submissions), the whole words of each placed message OpenCode never recorded: the restored session holds no
      // other copy, so they are never cut (the note's own quotes are).
      const note = recoveryNote(ctx.state(), options.crosses ? { crosses: options.crosses } : {});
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
        if (outcome.status === "interrupted") return "interrupted";
        if (retiring) return;
      }
      // The inbox: one submission per turn.
      for (;;) {
        await ctx.refresh();
        const [s] = ctx.pending();
        if (!s) break;
        await placeSubmissions(ctx, [s]);
        const outcome = await runTurn(s.text ?? "", s.id);
        if (outcome.status === "interrupted") return "interrupted";
        if (retiring) return;
      }
    } finally {
      steps.close();
      control?.(undefined);
      if (closeCheckpoint) {
        await checkpoint(closeCheckpoint.signal, ownerSignal);
        closeCheckpoint.signal.removeEventListener("abort", stopChildAtDeadline);
      }
      stopped.abort(new Error("the drive ended"));
      signal.removeEventListener("abort", stopChild);
      if (server) await closeChild(server);
      // The host's tool calls still running settle before the drive ends, as codex's do: the next drive reads their real
      // outcome, and no retry runs beside them. Not on a stop or an interrupt, which close() aborts and waits for, at most
      // HOST_CALL_STOP_MS: OpenCode ended the turn, so nothing of it waits on them.
      if (!ctx.signal.aborted && !interrupted) await mcp.settle(ctx.deadline !== undefined ? Math.max(0, ctx.deadline - Date.now()) : CALLS_SETTLE_MS);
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
async function openedAt(server: OpenCodeServer, dir: string, signal: AbortSignal): Promise<string> {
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
  return dir;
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
