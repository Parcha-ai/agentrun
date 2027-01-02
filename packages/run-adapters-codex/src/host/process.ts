// The process-harness names the copied Codex harness imports: the copied layer from @parcha/agentrun-kernel/process,
// and, written for AgentRun, the session machine's types (a local machine, machine.ts), its brand, the model route the
// harness describes for its model proxy (the policy), and model-step tracking (nothing to track locally).
import { toolBridge as kernelToolBridge, type ToolBridge, type ToolBridgeOptions } from "@parcha/agentrun-kernel/process";
import type { CapCut, JsonValue, ToolImage } from "@parcha/agentrun-kernel";
import type { TomlValue } from "../config.js";
import type { DriveContext } from "./kernel.js";

export {
  boundKey, boundResult, BuiltinCalls, contextNote, failureText, lastStop, hostNoteEntry, hostNoteText, cutPlace, journalRecords, journalTurn, Mutex, NativeJournal, NOTE_HEAD, openTurn, placeSubmissions, recoveryNote, recoverySystemNote, recoveryUserTurn, restartEvent, resultMaxChars, resumeUnstartedCalls, STOPPED_ANSWER, STOPPED_CALL, stoppedCalls, stoppedOpen, toolKey, transcriptOf, unstartedCalls, withoutHunks,
} from "@parcha/agentrun-kernel/process";
export type { BuiltinStart, CutBudget, ResultBound, ResultBudget, ToolResult, TranscriptEntry, TurnBudget } from "@parcha/agentrun-kernel/process";

/** What a call answered beside its text: its images, and its value (a computer tool's, its images' data left out). */
export type CallExtras = { readonly images?: readonly ToolImage[]; readonly structured?: JsonValue };

/** The kernel's tool bridge, keeping each call's images and value by its call id until the answer to Codex takes them
 *  (`take`, code-mode.ts): the harness answers Codex with a result's text, and code mode's request handler adds the
 *  images as `inputImage` items, or, for a script's nested call of a tool with a value, answers the value. */
export interface ExtrasBridge extends ToolBridge {
  take(callId: string): CallExtras | undefined;
}

export function toolBridge(ctx: Parameters<typeof kernelToolBridge>[0], tools: Parameters<typeof kernelToolBridge>[1], options?: ToolBridgeOptions, extras = new Map<string, CallExtras>()): ExtrasBridge {
  const bridge = kernelToolBridge(ctx, tools, options);
  return {
    ...bridge,
    call: async (name, args, callId, signal) => {
      const result = await bridge.call(name, args, callId, signal);
      if (callId && (result.images?.length || result.structured !== undefined)) extras.set(callId, { ...(result.images?.length ? { images: result.images } : {}), ...(result.structured !== undefined ? { structured: result.structured } : {}) });
      return result;
    },
    take: (callId) => {
      const taken = extras.get(callId);
      extras.delete(callId);
      return taken;
    },
  };
}

/** `toolBridge`'s, and the same tools unserialized beside it (`fan`): each call's images and value are taken from either
 *  (one `take`). The caller bounds the unserialized one's calls itself. */
export function toolBridges(ctx: Parameters<typeof kernelToolBridge>[0], tools: Parameters<typeof kernelToolBridge>[1], options: ToolBridgeOptions = {}): { serial: ExtrasBridge; fan: ExtrasBridge } {
  const extras = new Map<string, CallExtras>();
  return { serial: toolBridge(ctx, tools, options, extras), fan: toolBridge(ctx, tools, { ...options, serial: false }, extras) };
}

/** A child's line protocol: one JSON value per line out, lines in. */
export interface LineChannel {
  send(line: unknown): boolean;
  end(): void;
  lines(): AsyncIterable<string>;
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  stderrTail(): string;
}

export type KillSignal = "SIGTERM" | "SIGKILL" | "SIGINT";

export interface SessionProcess extends LineChannel {
  alive(): boolean;
  kill(signal?: KillSignal): void;
}

/** A session machine's private directories. */
export type CacheDir = "home" | "config" | "codex-home" | "tmp" | "cache";

export interface CacheFile {
  path: string;
  bytes: Uint8Array;
  mode?: number;
}

export interface MachineSpawn {
  command: string;
  args?: string[];
  /** The child's environment beyond the machine's allowlist (PATH, LANG, TZ). Nothing else is inherited. */
  env?: Record<string, string>;
  cwd?: string;
  signal?: AbortSignal;
  isolatedCommands?: boolean;
  /** The child is not ended by the stop signals a platform sends every process of a container it stops (TERM, INT, HUP):
   *  they are blocked as it starts, where this machine can (GNU env), and its kill() sends SIGKILL. For a child whose
   *  turn goes on while its host drains. */
  holdStops?: boolean;
}

/** A line-complete tail of a file in one of the machine's directories. */
export interface MachineTail {
  readonly offset: number;
  read(): string[];
  sync(): Promise<void>;
  close(): void;
}

/** Where a session's harness runs: here, a local machine with private directories and a loopback model proxy. */
export interface SessionMachine {
  readonly sessionId: string;
  readonly root: string;
  readonly dirs: Readonly<Record<CacheDir, string>>;
  readonly signal: AbortSignal;
  /** The model proxy's base URL (loopback), and the per-session key it admits. */
  readonly modelUrl: string;
  readonly modelKey: string;
  /** What the model must hear about this machine (none locally), and its acknowledgement key. */
  readonly notes: readonly string[];
  readonly notesKey?: string;
  spawn(options: MachineSpawn): Promise<SessionProcess>;
  readonly files: {
    upload(dir: CacheDir, files: readonly CacheFile[]): Promise<void>;
    wipe(): Promise<void>;
  };
  /** `thread`: the sub-agent's thread the file is the rollout of; absent, the main one's. */
  tail(dir: CacheDir, path: string, options?: { offset?: number; thread?: string }): Promise<MachineTail>;
  /** This machine as a sub-agent's thread `id` reads it: its own announced scripts, answers and rollout lines. */
  thread?(id: string): SessionMachine;
  /** Per acquire: a machine re-attached for a later drive announces nothing until its proxy has seen an answer.
   *  The code-mode `exec` call the model proxy's latest answer carried, read before Codex could act on it (none when that
   *  answer held none): what a nested call of a script is tied to, even before the `exec`'s line is in the rollout. */
  announcedExec?(): string | undefined;
  /** The script of the `exec` the proxy announced last, by its call id: none for any other id. */
  announcedInput?(callId: string): string | undefined;
  /** Told as the model proxy reads an answer of the model's: `undefined` when an answer starts, the call id of a code-mode
   *  `exec` the answer carries as it passes, both before Codex has them. The harness tells the model's words of one answer
   *  from the next by it. */
  onAnswer?(listener: (exec?: string) => void): void;
  /** `true`: the model proxy's latest answer broke off before its end event having made no call, told before Codex knows,
   *  and its request is to be sent again. `false`: Codex's next request is another one, which goes on from that answer's
   *  words (Announce.askedAgain). */
  onAskedAgain?(listener: (again: boolean) => void): void;
  /** Told as the model proxy reads a message with words in an answer, before Codex has it: the id Codex's own message item
   *  carries too. */
  onWords?(listener: (id: string) => void): void;
  /** Told as the model proxy reads one of Codex's requests, before it goes on: the call ids of the custom tool outputs it
   *  carries, each a call Codex answered before it asked the model again. */
  onAnswered?(listener: (callIds: readonly string[]) => void): void;
  /** The code-mode cell of the call `id` (a script's nested call, or an `exec`), as Codex's log on app-server's stderr has
   *  named it: a nested call's before Codex asks for it, an `exec`'s once it yields or ends. Absent: never known here. */
  cellOf?(id: string): string | undefined;
  /** Whether Codex's code-mode host is known to have exited: the Codex this machine runs has no process under it any more.
   *  False when one still runs or it cannot be told. Absent: never known here. */
  hostGone?(): Promise<boolean>;
  /** Asked by the model proxy, before it sends a request on, of each answer in it that leaves open whether its host exited
   *  (scripts.ts unclearEnd), by the answer's call id: true, the script was lost with its host, and the model is told so. */
  onUnclear?(ask: (answer: string) => Promise<boolean>): void;
  /** Told each line the rollout's tail reads, as it reads it: the harness's view of code mode follows the log from here. */
  onRolloutLine?(listener: (line: string) => void): void;
  /** Told how many of Codex's requests the model proxy has forwarded and not yet finished, each time that changes: the
   *  harness counts a request the model is still on as Codex at work, never as its silence (CODEX_IDLE_MS). `own`: how many
   *  are the main thread's, which a `turn/steer` would stop (`CodexHarnessOptions.waits`). */
  onModelInflight?(listener: (open: number, own: number) => void): void;
  /** Told when the model proxy reads that the provider cut the turn's answer at its output limit, before Codex has the
   *  piece that carries the stop (its output tokens, when the answer said them): the harness ends the turn there. */
  onCut?(listener: (stop: { outputTokens?: number; capCut?: CapCut }) => void): void;
  /** The harness opens a turn: the model proxy, which refuses answer requests once it has told the harness a turn's answer
   *  stopped, admits them again (ModelProxy.openTurn). */
  openTurn?(): void;
  /** The harness gave Codex a message in the turn it is in (ModelProxy.message). */
  message?(): void;
  /** Given Codex's `config.toml` settings before the harness writes them, to set what the session's own options decide
   *  and the harness does not (its web search, a key reserved from callers). */
  configure?(config: Record<string, TomlValue>): void;
  fsync(): Promise<void>;
  close(): Promise<void>;
}

/** What a harness's drive asks its machine factory for: the drive, the model route its proxy serves, and its deadline. */
export interface AcquireMachineRequest {
  ctx: DriveContext;
  model?: GatewayHandler;
  deadline?: number;
}
export type AcquireMachine = (request: AcquireMachineRequest) => Promise<SessionMachine>;

const BRAND = Symbol.for("agentrun.codex.session-machine");
/** Mark a machine as made by this package's factory. */
export function brandMachine<T extends object>(machine: T): T {
  Object.defineProperty(machine, BRAND, { value: true });
  return machine;
}
/** Whether a machine was made by this package's factory: the harness refuses any other. */
export const isBrandedMachine = (machine: unknown): machine is SessionMachine =>
  typeof machine === "object" && machine !== null && (machine as Record<symbol, unknown>)[BRAND] === true;

/** One route the model proxy forwards. */
export interface GatewayRoute {
  method: string;
  path: string;
  /** Request headers passed on to the provider. */
  headers?: readonly string[];
}
/** Codex's one route: the Responses API. */
export const CODEX_ROUTES: readonly GatewayRoute[] = Object.freeze([{ method: "POST", path: "/v1/responses", headers: ["originator", "x-client-request-id"] }]);

/** What the harness says about its model route; the machine's proxy serves it (machine.ts). */
export interface GatewayHandlerOptions {
  routes: readonly GatewayRoute[];
  models: { model: string };
  network?: string;
  credential: () => Promise<string | undefined> | string | undefined;
  target: string;
  track?: unknown;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}
export interface GatewayHandler {
  readonly kind: "agentrun-model-route";
  readonly options: GatewayHandlerOptions;
}
export const gatewayHandler = (options: GatewayHandlerOptions): GatewayHandler => ({ kind: "agentrun-model-route", options });

/** The provider credential when the harness is given none: the adapter always gives one, so this refuses. */
export const gatewayCredential = async (): Promise<string> => {
  throw new Error("agentrun-harness-codex: no provider credential was given to the Codex harness");
};
/** The provider's base URL when the harness is given none: the adapter always gives one. */
export const gatewayUrl = (): string => {
  throw new Error("agentrun-harness-codex: no provider URL was given to the Codex harness");
};

/** Model steps: a sandbox's tracing of each request. A local session reports usage through its proxy instead. */
export class ModelSteps {
  constructor(_ctx: DriveContext, _options: { log?: (message: string, fields?: Record<string, unknown>) => void } = {}) {}
  readonly request = (): void => {};
  async settleAbandoned(): Promise<void> {}
  async close(): Promise<void> {}
}
export async function settleAbandonedModelSteps(_ctx: DriveContext): Promise<void> {}
