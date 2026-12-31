// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.
// From github.com/vercel-labs/durable-harness, packages/harness-process/src/tools.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).
// Changed by Parcha, and AgentRun's own since the port from upstream froze on 2026-11-07.
import { type DriveContext, EffectFailure, type EffectError, type HostTool, hostToolIO, type ReplayPolicy, type SessionState, type ToolOutput } from '../kernel/index.js';
import { type CutSpan, type EditHunk, type GateAnswer, type GateCall, HOST_RESULT_MAX_CHARS, type HostTool as AdapterTool, type JsonValue, type NestedCalls, type ToolImage } from '../types.js';
import { hostToolDefs, keepsEnd } from '../kernel/registry/defs.js';
import { TurnBudget } from './turn-budget.js';

/**
 * The tool bridge: `HostTool`s as a harness-neutral list a port maps onto its
 * harness's own tool mechanism (Codex's dynamic tools).
 *
 * Each call runs the kernel's effect sandwich keyed by the harness's own
 * tool-call id, `tool:<callId>`, step name `tool.<name>`, with the tool's
 * replay policy: a call the log already finished returns its recorded
 * result without running (a resumed harness that re-issues a call gets the
 * same answer), a `replay: 'never'` call interrupted by a crash comes back
 * as an interrupted result, never a second run. With the harness's built-in
 * tools turned off, these are its only tools, so every side effect it can
 * cause has an intent in the log before it runs.
 *
 * Every result a harness gets passes here, so here it is held to the bound:
 * HOST_RESULT_MAX_CHARS, or less where the harness passes its model's context
 * window (`ToolBridgeOptions.budget`, `resultMaxChars`), and, with the budget's turn
 * (`ResultBudget.turn`), to the call's share of what the window has left this turn.
 * A longer text keeps its start and says where it was cut (`boundResult`), the
 * call's record keeping it whole; the cut is recorded by its lengths (`boundKey`).
 */

/** What a call returns to the harness. */
export interface ToolResult {
  text: string;
  /** The call failed (its recorded error) or was interrupted. */
  isError: boolean;
  /** The call's intent was committed and its outcome lost (see `EffectError.interrupted`). */
  interrupted?: boolean;
  /** Images the tool answered with, as it gave them (recorded with its outcome). */
  images?: readonly ToolImage[];
  /** The answer as a value, where the tool gives one (recorded with its outcome): what a script's nested call reads. */
  structured?: JsonValue;
  /** An edit's changed lines, for display (recorded with its outcome): never part of what a model or a script reads. */
  hunks?: EditHunk[];
  /** The text was cut at its bound, or refused for a window too small for any cut (`boundResult`); it says so. */
  truncated?: true;
  /** The gate refused the call: the text is its words, and nothing of the call was written or run. */
  refused?: true;
}

/** One tool, harness-neutral. */
export interface BridgedTool {
  name: string;
  description: string;
  /** JSON Schema for the input (`zodShapeFromJsonSchema` turns it into zod for SDKs that want that). */
  inputSchema: Record<string, unknown>;
  replay: ReplayPolicy;
  /**
   * Run the call. `callId` is the harness's id for this call (Codex's
   * call_id); it must be stable across a resume of
   * the harness's session, since it is the memo key. `signal` is the
   * harness's own cancellation, if it has one; the drive's is always applied.
   */
  call(args: unknown, callId: string, signal?: AbortSignal): Promise<ToolResult>;
}

export interface ToolBridgeOptions {
  /**
   * The host's gate (SessionIO.gate), asked about a call the log has not finished before anything of it: before
   * `beforeNever` and before its intent. "allow" runs it; a deny is the call's error result in the host's words,
   * nothing written and nothing run; a park holds the call, nothing written, until the drive's (or the harness's)
   * signal is aborted, and then rejects.
   */
  gate?: (call: GateCall) => Promise<GateAnswer>;
  /**
   * Runs before a `replay: 'never'` call that the log has not finished:
   * the place for `journal.flush()`, so the harness's record of the call is
   * in the log before the call's intent is.
   */
  beforeNever?: (call: { name: string; callId: string; args: unknown }) => Promise<void>;
  /** Serialize calls (a per-drive mutex). Default true: concurrent effects in one drive are not exercised yet. */
  serial?: boolean;
  /** Publish `tool_start` / `tool_end` on `ctx.live` for calls that run. Default true. */
  live?: boolean;
  /** How much of a partial output an interrupted result quotes. Default 2000 characters. */
  partialChars?: number;
  /** What the harness's model can take of one result (its context window): every result is held to `resultMaxChars` of
   *  it, and, with its turn, a call the model made to its share of what the turn has left. Absent: HOST_RESULT_MAX_CHARS alone. */
  budget?: ResultBudget;
  /** The host's finder of spans no cut of a result may stand inside (CutSpan): the values it keeps secret. */
  crosses?: CutSpan;
  /** The turn budget a call claims on, read at each call, in place of `budget.turn`: a sub-agent's own (ChildTurns), which
   *  comes with its first answer. None at a call: the per-result bound alone. */
  turnNow?: () => TurnBudget | undefined;
  /** A call whose result goes to something of the harness's own, not to the model (a code-mode script's call, which the
   *  script reads): held to the per-result bound alone, never a claim on the turn, whose split is the model's calls'. */
  outsideTurn?: (callId: string) => boolean;
  /** A call's own signal ends that call and nothing else: the drive, and what else runs in it, go on (a sub-agent a person
   *  stopped). Absent: a nesting call whose signal is aborted halts the drive, its harness having let go of both. */
  endsAlone?: boolean;
}

export interface ToolBridge {
  tools: BridgedTool[];
  get(name: string): BridgedTool | undefined;
  /** Run a call by tool name. An unknown name is an error result, not a throw. */
  call(name: string, args: unknown, callId: string, signal?: AbortSignal): Promise<ToolResult>;
}

/** A promise-chain mutex. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => {});
    return run;
  }
}

/** The memo key of a tool call. */
export const toolKey = (callId: string) => `tool:${callId}`;

/** The key of the record of a call's cut (`ResultBound`): written when the bridge hands a call's result cut or refused. */
export const boundKey = (callId: string) => `bound:${callId}`;

/** How a call's result was cut, as recorded (`boundKey`): the characters of it kept (0 when only the notice was given), its whole length,
 *  and the bound it was held to, from which the same cut is made again. */
export interface ResultBound {
  kept: number;
  whole: number;
  max: number;
  /** Absent on character cuts, including records from before line paging. */
  firstLine?: number;
  /** The kept characters are the result's last ones. Absent: its first. */
  end?: true;
}

// The host binds each definition's parameters directly as inputSchema. A custom tool can share its name.
const lineSchemas = new Set(hostToolDefs({ shell: 'none', maxExecS: 0 }).filter((tool) => tool.lineOffset).map((tool) => tool.parameters));

/** What of a result its tool says must outlive a cut: the line of the file it starts at (read's), so the note can name the
 *  next one; or its end (bash's), so the last lines and the path of the whole output stay. */
export interface CutRule {
  firstLine?: number;
  end?: true;
  /** The host's finder of spans no cut may stand inside (CutSpan). */
  crosses?: CutSpan;
}

/** A budget with the host's finder of spans no cut may stand inside: what a result told again from the log is cut by. */
export type CutBudget = ResultBudget & { crosses?: CutSpan };

/** The most spans a cut is moved past before that side's piece is dropped. */
const CUT_MOVES = 8;

const inPair = (text: string, at: number): boolean => (text.charCodeAt(at - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(at) & 0xfc00) === 0xdc00;

/** `at`, or the nearest place from it that shows less and stands inside no span of `crosses`: earlier for a kept start,
 *  later for a kept `end`. Each new place is asked about again; past CUT_MOVES, or unread, the piece is dropped whole. */
function freeAt(text: string, at: number, crosses: CutSpan | undefined, end?: true): number {
  if (!crosses) return at;
  for (let moves = 0; at > 0 && at < text.length; moves++) {
    const span = crosses(text, at);
    if (span === undefined) break;
    const next = span === 'unread' || moves === CUT_MOVES ? undefined : span[end ? 1 : 0];
    if (next === undefined || (end ? next <= at : next >= at)) return end ? text.length : 0;
    at = next;
  }
  return at;
}

/** freeAt, then off the middle of a surrogate pair, until the place is both. */
export function cutPlace(text: string, at: number, crosses: CutSpan | undefined, end?: true): number {
  for (;;) {
    const free = freeAt(text, at, crosses, end);
    if (!inPair(text, free)) return free;
    at = free + (end ? 1 : -1);
  }
}

export function cutRuleOf(schema: object | undefined, args: unknown): CutRule {
  if (!schema) return {};
  if (keepsEnd(schema)) return { end: true };
  if (!lineSchemas.has(schema)) return {};
  const offset = (args as { offset?: number } | null)?.offset ?? 1;
  return Number.isSafeInteger(offset) && offset > 0 ? { firstLine: offset } : {};
}

const isBound = (value: unknown): value is ResultBound => {
  const v = value as Partial<ResultBound> | null;
  return typeof v === 'object' && v !== null && (v.end === undefined || v.end === true) && (v.firstLine === undefined || (Number.isSafeInteger(v.firstLine) && v.firstLine > 0))
    && [v.kept, v.whole, v.max].every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0);
};

/** A call the gate parked: held, never answered here, until `signal` is aborted (the run parked and this process lets
 *  go of it); then it rejects, so the harness is never handed a result for it. */
function parkedUntilAborted(signal: AbortSignal, tool: string): Promise<never> {
  return new Promise<never>((_, reject) => {
    const parked = () => reject(new Error(`${tool} was parked: the run waits for a person's answer`));
    if (signal.aborted) return parked();
    signal.addEventListener('abort', parked, { once: true });
  });
}

/**
 * The host's gate, asked about a call before anything of it is written: the first step of every harness's tool bridge
 * (this one's, and the faux harness's, run-adapters/testing). Undefined when it allows the call; the refusal for a deny,
 * whose words are the call's answer; a park holds the call until `signal` is aborted (the run parked and this process
 * lets go of it), then rejects, so the harness is never handed a result for it. With `signal` aborted already it rejects
 * and the gate is not asked.
 */
export async function askGate(gate: (call: GateCall) => Promise<GateAnswer>, call: GateCall, signal: AbortSignal): Promise<{ deny: string } | undefined> {
  // Its turn was stopped while it waited for another call: nobody is asked about a call that will not run.
  if (signal.aborted) throw new Error(`${call.tool} was not asked about: its turn was stopped`);
  const answer = await gate(call);
  if (answer === 'allow') return undefined;
  if ('deny' in answer) return answer;
  return parkedUntilAborted(signal, call.tool);
}

/**
 * Build the bridge for one drive. The calls' effects are this drive's: build
 * a new bridge per `drive(ctx)`.
 *
 * A call whose effect throws anything but a committed failure (the drive was
 * preempted, a recovery resolved the call first, the World refused a write)
 * halts the drive (`ctx.halt`) and rethrows: the harness must not be handed
 * a result the log does not have, and its runtime must stop.
 */
export function toolBridge(ctx: DriveContext, tools: HostTool[], options: ToolBridgeOptions = {}): ToolBridge {
  const mutex = new Mutex();
  const serial = options.serial ?? true;
  const live = options.live ?? true;
  const turn = options.budget?.turn;
  // What every request carries of the bridge's tools (their schemas), for a turn whose answer the host never reads.
  turn?.fixed('tools', JSON.stringify(tools.filter((t) => !t.deferred).map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))));
  /**
   * `whole` as call `callId`'s result reaches the harness: held to the budget's bound, and, for a call the model made
   * (not one nested in a tool's), to its claim on the turn. A cut is recorded by its lengths (`boundKey`), once; a call
   * whose cut is recorded is cut again by that record, so a replay hands the harness what the first run did.
   */
  const deliver = async (callId: string, whole: string, nested?: true, error?: true, rule: CutRule = {}): Promise<{ text: string; truncated?: true }> => {
    const key = boundKey(callId);
    const recorded = ctx.state().effects.get(key);
    const known = recorded?.status === 'completed' && isBound(recorded.output) ? recorded.output : undefined;
    // A call a script made (nested in a tool's, or one the harness says is outside the model's turn): what it is handed is
    // the script's to compute on, not the model's to read.
    const script = Boolean(nested || options.outsideTurn?.(callId));
    const keep: CutRule = known ?? rule;
    const claims = known || script ? undefined : options.turnNow ? options.turnNow() : turn;
    if (claims) await claims.ready();
    const max = known ? known.max : Math.min(resultMaxChars(options.budget), script ? Infinity : charsWithin(whole, options.budget?.maxBytes, keep.end), claims ? claims.claim(callId, options.budget?.contextWindow) : HOST_RESULT_MAX_CHARS);
    const { text, truncated, bound } = boundTo(whole, max, { script, error: Boolean(error), firstLine: keep.firstLine, end: keep.end, crosses: options.crosses, most: known?.kept });
    claims?.settle(callId, text.length);
    await claims?.kept();
    if (bound && !known) await ctx.effect(key, { name: 'bound', replay: 'safe', input: null }, async () => bound);
    return truncated ? { text, truncated } : { text };
  };
  // Each tool's run by name, outside the mutex: a nested call runs inside the call that made it, which holds the mutex.
  const runs = new Map<string, (args: unknown, callId: string, signal?: AbortSignal, nested?: true) => Promise<ToolResult>>();
  /** The session's tools as calls nested in `outer` (NestedCalls): each through its own run, gate first, keyed
   *  `tool:<outer>/<key>`, so a rerun of `outer` gets a recorded one's answer and never runs it twice. */
  const nestedIn = (outer: string, signal: AbortSignal): NestedCalls => ({
    async call(name, args, key, own) {
      const run = runs.get(name);
      if (!run) return { text: `unknown tool: ${name}`, isError: true, refused: true, fresh: true };
      const callId = `${outer}/${key}`;
      const fresh = !ctx.isMemoized(toolKey(callId));
      const { interrupted, hunks: _shown, ...result } = await run(args, callId, own ? AbortSignal.any([signal, own]) : signal, true);
      return { ...result, ...(interrupted ? { interrupted: true as const } : {}), fresh };
    },
    // A value the call's first run fixed, as a replay-safe effect of its own: its rerun reads the first one. A value given
    // as a function is called only while none is recorded, and outside the effect, so a throw of its (a cap's refusal, a
    // stop) is never recorded as the memo's outcome: the next run calls it again.
    async memo<T extends JsonValue>(key: string, value: T | (() => T | Promise<T>)): Promise<T> {
      const memoKey = `nested:${outer}/${key}`;
      const options = { name: 'nested.memo', replay: 'safe', input: null } as const;
      if (typeof value !== 'function' || ctx.isMemoized(memoKey)) return ctx.effect(memoKey, options, async () => value as T);
      const fixed = await value();
      return ctx.effect(memoKey, options, async () => fixed);
    },
  });
  const bridged = tools.map((tool): BridgedTool => {
    const run = async (args: unknown, callId: string, signal?: AbortSignal, nested?: true): Promise<ToolResult> => {
      if (!callId) throw new TypeError(`agentrun-kernel: a call to ${tool.name} has no call id; derive a stable one`);
      const key = toolKey(callId);
      // A tool that only nests calls writes nothing of its own: it runs, each nested call recorded as itself.
      if (tool.nests) return runNesting(args, callId, signal, nested);
      const fresh = !ctx.isMemoized(key);
      // The gate first: before the flush and the intent, so a refused or parked call leaves nothing in the log.
      if (fresh && options.gate) {
        // An earlier attempt's start in the log (a replay-safe call a crash cut): it may have been sent, and the gate says so.
        const replayed = ctx.state().effects.has(key);
        const refused = await askGate(options.gate, { callId, tool: tool.name, args: (args ?? {}) as Record<string, unknown>, ...(replayed ? { replayed: true as const } : {}), ...(nested ? { nested } : {}) }, signal ? AbortSignal.any([signal, ctx.signal]) : ctx.signal);
        if (refused) return { text: refused.deny, isError: true, refused: true };
      }
      if (fresh && tool.replay === 'never') await options.beforeNever?.({ name: tool.name, callId, args });
      if (fresh && live) ctx.live({ type: 'tool_start', name: tool.name, args, callId, ...(nested ? { parent: callId.slice(0, callId.lastIndexOf('/')) } : {}) });
      try {
        const output = await ctx.effect(
          key,
          {
            name: `tool.${tool.name}`,
            replay: tool.replay,
            input: args,
          },
          (io) => tool.execute(args, hostToolIO(io, ctx, { signal: signal ? AbortSignal.any([signal, io.signal]) : io.signal }))
        );
        // A tool answers in text, or in text with images (a screenshot) and its value: they come back as recorded.
        const { text: whole, images, structured, hunks } = typeof output === 'object' && output !== null ? (output as ToolOutput) : ({ text: String(output) } as ToolOutput);
        const { text, truncated } = await deliver(callId, String(whole), nested, undefined, cutRuleOf(tool.inputSchema, args));
        if (fresh && live) ctx.live({ type: 'tool_end', name: tool.name, callId, result: text, ...(truncated ? { truncated } : {}) });
        return { text, isError: false, ...(images?.length ? { images } : {}), ...(structured !== undefined ? { structured } : {}), ...(hunks ? { hunks } : {}), ...(truncated ? { truncated } : {}) };
      } catch (err) {
        if (err instanceof EffectFailure) {
          let bounded: { text: string; truncated?: true };
          try {
            bounded = await deliver(callId, failureText(err.error, options.partialChars, options.crosses), nested, true, cutRuleOf(tool.inputSchema, args));
          } catch (error) {
            ctx.halt?.(error);
            throw error;
          }
          const { text, truncated } = bounded;
          if (fresh && live) ctx.live({ type: 'tool_end', name: tool.name, callId, isError: true, result: text, ...(truncated ? { truncated } : {}) });
          return { text, isError: true, ...(err.error.interrupted ? { interrupted: true } : {}), ...(truncated ? { truncated } : {}) };
        }
        ctx.halt?.(err);
        throw err;
      }
    };
    /** A tool that `nests`: asked at the gate as itself, then run with the session's tools as its nested calls, no effect
     *  of its own written. Its error result is its answer; a throw while the drive or the call is aborted (a nested call
     *  parked, the session let go) halts the drive, as an effect's does, so the harness is never handed a result. Where a
     *  call `endsAlone`, one cut by its own signal ends with an error, as a tool that nests nothing does. Asked
     *  as `replayed` when the log holds an effect of an earlier attempt's (a value it fixed, a call nested in it), as a
     *  call whose own start is in the log is: that attempt was let go and may have spent. */
    const runNesting = async (args: unknown, callId: string, signal?: AbortSignal, nested?: true): Promise<ToolResult> => {
      const aborted = signal ? AbortSignal.any([signal, ctx.signal]) : ctx.signal;
      if (options.gate) {
        const under = [`nested:${callId}/`, `${toolKey(callId)}/`];
        const replayed = [...ctx.state().effects.keys()].some((key) => under.some((prefix) => key.startsWith(prefix)));
        const refused = await askGate(options.gate, { callId, tool: tool.name, args: (args ?? {}) as Record<string, unknown>, ...(replayed ? { replayed: true as const } : {}), ...(nested ? { nested } : {}) }, aborted);
        if (refused) return { text: refused.deny, isError: true, refused: true };
      }
      if (live) ctx.live({ type: 'tool_start', name: tool.name, args, callId });
      // Its result as the harness gets it (deliver): one that cannot be handed (its length not kept) halts the drive, as an
      // effect's failure does, so the harness is never handed it.
      const handed = async (whole: string, error?: true): Promise<{ text: string; truncated?: true }> => {
        try {
          return await deliver(callId, whole, nested, error, cutRuleOf(tool.inputSchema, args));
        } catch (err) {
          ctx.halt?.(err);
          throw err;
        }
      };
      let output: string | ToolOutput;
      try {
        output = await tool.execute(args, { signal: aborted, progress: () => {}, ctx, stepId: `${toolKey(callId)}#0`, nested: nestedIn(callId, aborted) });
      } catch (err) {
        if (ctx.signal.aborted || (aborted.aborted && !options.endsAlone)) {
          ctx.halt?.(err);
          throw err;
        }
        const { text, truncated } = await handed(err instanceof Error ? err.message : String(err), true);
        if (live) ctx.live({ type: 'tool_end', name: tool.name, callId, isError: true, result: text, ...(truncated ? { truncated } : {}) });
        return { text, isError: true, ...(truncated ? { truncated } : {}) };
      }
      const { text: whole, images, structured } = typeof output === 'object' && output !== null ? output : { text: String(output), images: undefined, structured: undefined };
      const { text, truncated } = await handed(String(whole));
      if (live) ctx.live({ type: 'tool_end', name: tool.name, callId, result: text, ...(truncated ? { truncated } : {}) });
      return { text, isError: false, ...(images?.length ? { images } : {}), ...(structured !== undefined ? { structured } : {}), ...(truncated ? { truncated } : {}) };
    };
    runs.set(tool.name, run);
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as Record<string, unknown>,
      replay: tool.replay,
      call: (args, callId, signal) => (serial ? mutex.run(() => run(args, callId, signal)) : run(args, callId, signal)),
    };
  });
  const byName = new Map(bridged.map((t) => [t.name, t]));
  return {
    // What is listed to the model: a deferred tool is run by name (a nested call, `get`, `call`) and never listed.
    tools: bridged.filter((_, index) => !tools[index]!.deferred),
    get: (name) => byName.get(name),
    call: async (name, args, callId, signal) => {
      const tool = byName.get(name);
      if (!tool) return { text: `unknown tool: ${name}`, isError: true };
      return tool.call(args, callId, signal);
    },
  };
}

/**
 * The text a harness gets for a failed call: the error, or for an
 * interrupted one, what the kernel recorded ("may or may not have taken
 * effect") plus the last progress it reported.
 */
export function failureText(error: EffectError, partialChars = 2000, crosses?: CutSpan): string {
  const message = error.message || 'the tool failed with no message';
  if (!error.interrupted) return message;
  const last = error.partial?.at(-1);
  if (last === undefined) return message;
  const text = typeof last === 'string' ? last : JSON.stringify(last);
  return `${message}\nPartial output before the interruption:\n${clip(text, partialChars, crosses)}`;
}

/** What a harness's model can take of one tool result: its context window, and what every request of the session already
 *  spends of it. Either may be absent; with no usable window the host's fixed bound (HOST_RESULT_MAX_CHARS) alone holds. */
export interface ResultBudget {
  /** The model's context window, in tokens. Not a positive finite number (absent, 0, NaN, Infinity): unknown. */
  contextWindow?: number;
  /** Tokens of the window each request spends before any tool result (its system prompt, its tool list), when the
   *  harness knows them. Default 0: the share below leaves room for them. */
  baseInputTokens?: number;
  /** The session's turn budget (turn-budget.ts): what the window has left this turn, which a bridge's calls share. */
  turn?: TurnBudget;
  /** The most UTF-8 bytes the harness itself hands its model of one result (Grok Build writes a longer one to a file):
   *  the bridge cuts a result past it, its note counted. Absent: no bound in bytes. */
  maxBytes?: number;
}

/** The most characters `text` may be cut to so that the cut, its note included, is within `bytes` of UTF-8: those of its
 *  longest start within them, or, for a cut that keeps the `end`, of its longest end (a note's characters are one byte
 *  each, and none is less). No bound where it fits whole. */
function charsWithin(text: string, bytes: number | undefined, end?: true): number {
  if (bytes === undefined || Buffer.byteLength(text, 'utf8') <= bytes) return Number.POSITIVE_INFINITY;
  if (end) {
    const utf8 = Buffer.from(text, 'utf8');
    let from = utf8.length - bytes;
    while (from < utf8.length && (utf8[from]! & 0xc0) === 0x80) from++;
    return utf8.toString('utf8', from).length;
  }
  return new TextEncoder().encodeInto(text, new Uint8Array(bytes)).read;
}

/** The most of a model's context window one tool result may take: a quarter, so a turn has room for its prompt, a few
 *  results and the answer. Conservative on purpose: a result past it is cut, never handed to a model it would fill. */
export const RESULT_WINDOW_SHARE = 0.25;

/** Characters per token when a window becomes characters: 3, under the 4 English prose averages, so code, JSON and
 *  non-Latin text (fewer characters a token) still fit. */
export const RESULT_CHARS_PER_TOKEN = 3;

/** The least of a result a cut keeps: below it (a window too small for its note and this much text) the result is refused
 *  in words instead, never passed through. */
export const RESULT_LEAST_KEPT_CHARS = 200;

/** A result at most this long is never cut or refused, however small the window: a refusal's words (under 300 characters)
 *  would cost the window about as much. It also makes the bound idempotent: a cut or a refusal, bound again under the same
 *  budget, is unchanged (pi bounds a host tool's answer, then again in its afterTool hook). */
export const RESULT_ALWAYS_WHOLE_CHARS = 400;

/**
 * The most characters one tool result reaches a model with, for `budget`: HOST_RESULT_MAX_CHARS, or less, a
 * RESULT_WINDOW_SHARE of the window left after the base input at RESULT_CHARS_PER_TOKEN, when that is smaller. No usable
 * window: HOST_RESULT_MAX_CHARS. A base input at or past the window: 0 (every result past its refusal's words is refused).
 */
export function resultMaxChars(budget?: ResultBudget): number {
  const window = budget?.contextWindow;
  if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0) return HOST_RESULT_MAX_CHARS;
  const base = budget?.baseInputTokens;
  const room = Math.max(0, window - (typeof base === 'number' && Number.isFinite(base) && base > 0 ? base : 0));
  return Math.min(HOST_RESULT_MAX_CHARS, Math.floor(room * RESULT_WINDOW_SHARE * RESULT_CHARS_PER_TOKEN));
}

/** A harness's `resultBudget` option for a model of `contextWindow`, with the session's turn budget (its fixed text,
 *  `system`, counted while no answer is read), or none when no window is known (the host's bound alone): what each
 *  adapter spreads into its harness's options, the session's window or its own. Its `turn` is what the adapter hands
 *  the session's model proxy (ModelProxyOptions.turn), which reads each answer's facts into it. `share`: the part of what is
 *  left that one turn's results may take (TurnBudget); default all. */
export const windowBudget = (contextWindow: number | undefined, system: readonly string[] = [], share?: number): { resultBudget?: ResultBudget } => (contextWindow ? { resultBudget: { contextWindow, turn: new TurnBudget(system, share) } } : {});

/** A harness's `resultBudget` option where each result has its own bound alone (resultMaxChars) and a turn's results
 *  together have none: for a program that sums its conversation up by itself when its window fills. */
export const eachResultBudget = (contextWindow: number | undefined): { resultBudget?: ResultBudget } => (contextWindow ? { resultBudget: { contextWindow } } : {});

/** The line a cut result ends with: the host's bound's, as it always read, or the window's, which says why and how to go on. */
function cutNote(kept: number, total: number, windowed: boolean): string {
  return windowed
    ? `\n[kept ${kept} of ${total} characters: the result was cut to fit this model's context window. Ask for less, or read on from character ${kept} where the tool takes an offset.]`
    : `\n[cut at ${kept} of ${total} characters]`;
}

/** The line a result cut at its start begins with. */
function endNote(kept: number, total: number, windowed: boolean): string {
  return windowed
    ? `[the last ${kept} of ${total} characters: the start was cut to fit this model's context window. Ask for less.]\n`
    : `[the last ${kept} of ${total} characters: the start was cut]\n`;
}

/** What a result too large for a window too small to cut it in reads as: none of it. */
function refusedNote(total: number, max: number): string {
  return `[not shown: this result is ${total} characters, and this model's context window leaves room for at most ${max} characters of a tool result. Ask for much less: a narrower query, or a small range where the tool takes an offset.]`;
}

/**
 * `text` within `resultMaxChars(budget)` characters, as a harness gets a call's result. Within it: whole. Past it: its
 * start, cut before a character written as a surrogate pair rather than between its halves, then a line saying so,
 * counted in the bound: `[cut at N of M characters]` at the host's bound (no budget, or a window too large to bind: as it
 * always read), or the window's note (kept N of M, cut to fit this model's context window; ask for less, or read on where
 * the tool takes an offset). Where the bound leaves less than RESULT_LEAST_KEPT_CHARS beside its note, the result is
 * refused in a short line of words instead (which may itself pass a bound that small; it carries none of the result).
 * A text of at most RESULT_ALWAYS_WHOLE_CHARS is whole under any budget, so bounding a bound changes nothing. The
 * original oversized text is never returned. `truncated` when cut or refused. `budget.crosses`: no cut stands inside a span
 * it names. `known`: the cut recorded of this result (`boundKey`), which it keeps no more than.
 */
export function boundResult(text: string, budget?: CutBudget, known?: Omit<ResultBound, 'max'> & { max?: number }): { text: string; truncated?: true } {
  const { text: bounded, truncated } = known?.whole === text.length
    ? boundTo(text, Math.min(resultMaxChars(budget), known.max ?? Infinity), { firstLine: known.firstLine, end: known.end, crosses: budget?.crosses, most: known.kept })
    : boundTo(text, resultMaxChars(budget), { crosses: budget?.crosses });
  return truncated ? { text: bounded, truncated } : { text: bounded };
}

/** What a failed call's error too large for a window too small to cut it in reads as: its first line (what went wrong),
 *  as much of it as fits beside the note in RESULT_ALWAYS_WHOLE_CHARS, then that the rest is not shown. Within that
 *  length, so bounding it again (pi bounds a result twice) leaves it as it is. */
function errorRefusedNote(text: string, max: number, crosses?: CutSpan, most = Number.POSITIVE_INFINITY): { text: string; kept: number } {
  const rest = `\n[the rest of this error (${text.length} characters in all) is not shown: this model's context window leaves room for at most ${max} characters of a tool result.]`;
  const line = text.split('\n', 1)[0] ?? '';
  const room = RESULT_ALWAYS_WHOLE_CHARS - rest.length;
  if (line.length <= Math.min(room, most) && cutPlace(text, line.length, crosses) === line.length) return { text: `${line}${rest}`, kept: line.length };
  // Cut before a character written as a surrogate pair rather than between its halves, and mark the cut.
  const kept = cutPlace(text, Math.min(line.length, room - 1, most), crosses);
  return { text: `${line.slice(0, kept)}…${rest}`, kept };
}

/** What a script's JSON read too large for its bound reads as: none of it, since part of a JSON document does not parse,
 *  and a note a script's parse fails on by name (`Unexpected token 'r', "[read cut:"...`), which a script that prints it
 *  shows the model. */
function scriptCutNote(total: number, max: number, windowed: boolean): string {
  return `[read cut: this result is ${total} characters of JSON, past the ${max} characters ${windowed ? "this model's context window leaves a tool result" : 'a tool result may have'}. Part of a JSON document does not parse, so none of it was handed. Ask for less: a narrower query, or a small range where the tool takes an offset.]`;
}

/** Whether `text` is a whole JSON object or array (what a script parses). */
function isJsonDocument(text: string): boolean {
  if (!/^\s*[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** `text` held to `max` characters as `boundResult` holds it to its budget's bound, with how it was cut (`ResultBound`)
 *  when it was. The window's note wherever `max` is under HOST_RESULT_MAX_CHARS. `script`: a code-mode script's read,
 *  which computes on what it is handed: a JSON document past the bound is handed as a note alone (scriptCutNote).
 *  `end`: the result keeps its end, its note before it.
 *  `error`: a failed call's error, which a refusal never hides whole: its first line stays (errorRefusedNote).
 *  `crosses`: no cut stands inside a span it names; it moves so that less is kept (cutPlace).
 *  `most`: a recorded cut made again keeps no more than this. */
export function boundTo(text: string, max: number, how: { script?: boolean; error?: boolean; most?: number } & CutRule = {}): { text: string; truncated?: true; bound?: ResultBound } {
  if (text.length <= max || text.length <= RESULT_ALWAYS_WHOLE_CHARS) return { text };
  if (how.script && !how.error && isJsonDocument(text)) return { text: scriptCutNote(text.length, max, max < HOST_RESULT_MAX_CHARS), truncated: true, bound: { kept: 0, whole: text.length, max } };
  const windowed = max < HOST_RESULT_MAX_CHARS;
  const { firstLine, crosses, most = Number.POSITIVE_INFINITY } = how;
  if (how.end) {
    const kept = max - endNote(max, text.length, windowed).length;
    if (kept >= RESULT_LEAST_KEPT_CHARS) {
      let from = cutPlace(text, text.length - Math.min(kept, most), crosses, true);
      // From the start of a line where one begins in the first half, so no word of the text is read by its end alone. A
      // recorded cut keeps its recorded place.
      const line = text.indexOf('\n', from - 1) + 1;
      if (how.most === undefined && line > from && line <= from + (text.length - from) / 2) from = cutPlace(text, line, crosses, true);
      const last = text.length - from;
      return { text: `${endNote(last, text.length, windowed)}${text.slice(from)}`, truncated: true, bound: { kept: last, whole: text.length, max, end: true } };
    }
  }
  // The line end paging keeps to with no span: what is kept instead of it is never longer.
  let lineEnd = Number.POSITIVE_INFINITY;
  if (firstLine !== undefined && !how.error) {
    const why = windowed ? " to fit this model's context window" : '';
    const prefix = text.slice(0, max);
    let next = firstLine + (prefix.match(/\n/g)?.length ?? 0);
    let passed = 0;
    for (let end = prefix.lastIndexOf('\n'); end >= 0 && passed <= CUT_MOVES; end = prefix.lastIndexOf('\n', end - 1)) {
      const note = `[kept lines ${firstLine}-${next - 1}: the rest was cut${why}. Use offset=${next} to continue.]`;
      // A line end inside a span is passed over for an earlier one.
      if (end + 1 + note.length <= max && end + 1 <= most) {
        if (crosses?.(text, end + 1) === undefined) return { text: prefix.slice(0, end + 1) + note, truncated: true, bound: { kept: end + 1, whole: text.length, max, firstLine } };
        if (passed++ === 0) lineEnd = end + 1;
      }
      if (end === 0) break;
      next--;
    }
  }
  // The note's own length counted at the bound: what is kept is never longer than that, so neither is its note.
  let kept = max - cutNote(max, text.length, windowed).length;
  if (kept < RESULT_LEAST_KEPT_CHARS) {
    const result = how.error ? errorRefusedNote(text, max, crosses, most) : { text: refusedNote(text.length, max), kept: 0 };
    return { text: result.text, truncated: true, bound: { kept: result.kept, whole: text.length, max } };
  }
  // A piece the move leaves short is kept short, with its note.
  kept = cutPlace(text, Math.min(kept, most, lineEnd), crosses);
  return { text: `${text.slice(0, kept)}${cutNote(kept, text.length, windowed)}`, truncated: true, bound: { kept, whole: text.length, max } };
}

/** At most `max` characters, with a marker when cut: before a character written as a surrogate pair, never between its
 *  halves, and inside no span of `crosses`. */
export function clip(text: string, max: number, crosses?: CutSpan): string {
  if (text.length <= max) return text;
  const kept = cutPlace(text, max, crosses);
  return `${text.slice(0, kept)}… [${text.length - kept} more characters]`;
}

/** At most `max` characters of what call `callId` answered (`shown`, its record `output` as a note words it), for a note a
 *  session is told: where the bridge recorded a cut of it (`boundKey`), nothing beside what that cut kept. */
export function clipAnswer(state: SessionState, callId: string, output: unknown, shown: string, max: number, crosses?: CutSpan): string {
  const recorded = state.effects.get(boundKey(callId));
  const bound = recorded?.status === 'completed' && isBound(recorded.output) ? recorded.output : undefined;
  if (!bound) return clip(shown, max, crosses);
  // The record measures the text the bridge handed on: an output's own, where the note words more of it.
  const own = (output as { text?: unknown } | null | undefined)?.text;
  const whole = [shown, own].find((one): one is string => typeof one === 'string' && one.length === bound.whole);
  if (whole === undefined || bound.kept === 0) return `[${bound.whole} characters, left out here]`;
  if (bound.end) return `[${bound.whole - bound.kept} characters before this, left out here]\n${clip(whole.slice(bound.whole - bound.kept), max, crosses)}`;
  return clip(whole, Math.min(max, bound.kept), crosses);
}

/** A call's recorded output as a model may be told it: without an edit's hunks (display only), and so the text alone, as
 *  the record held it before, where nothing else is beside it. */
export function withoutHunks(output: unknown): unknown {
  if (typeof output !== 'object' || output === null || !('hunks' in output)) return output;
  const { hunks: _shown, ...rest } = output as ToolOutput;
  return Object.keys(rest).length === 1 ? rest.text : rest;
}

/** What a harness adds to the one conversion of a host tool into the bridge's (`bridgeTool`): each is absent where it has none. */
export interface BridgeHooks {
  /** The name the harness gives the tool (Codex's `mcp_` form for an MCP tool); with `nestedName` its inverse for a nested call. */
  name?: string;
  description?: string;
  /** A tool that nests calls names them by the host's names; the bridge holds them by the harness's: this maps one to the other. */
  nestedName?(name: string): string;
  /** Run once the call's intent is in the records, before the tool runs: the harness's live `tool_start`, its pause check. A throw is the call's error. */
  start?(call: { callId: string; attempt: number; args: unknown }): void;
  /** The problem with a result's images for this harness's model, or undefined: the call's error, by the tool's name and the image. */
  imageProblems?(images: readonly ToolImage[]): string | undefined;
  /** The tool parked the call for a person's approval: recorded so, before its answer. */
  parked?(ctx: DriveContext, callId: string): Promise<unknown>;
}

/** A host tool (`call(args, context)`) as the bridge's tool (`execute(input, io)`), once for every harness: the same name,
 *  schema, replay policy, `nests` and `deferred`; the call runs as a kernel effect, whose intent is durable in the session's
 *  records before `execute` is entered, so a crash inside a `never` tool is always reported, never repeated. The effect's
 *  step is `tool:<the harness's call id>#<attempt>`, so the host sees the harness's call id and the attempt (above 0 when
 *  a crash cut an earlier one and the kernel runs the call again). A result that is an error is the call's failure; its
 *  value and images are recorded with the outcome (a script's nested call is answered them). */
export function bridgeTool(tool: AdapterTool, hooks: BridgeHooks = {}): HostTool {
  return {
    name: hooks.name ?? tool.name,
    description: hooks.description ?? tool.description,
    inputSchema: tool.inputSchema,
    replay: tool.replay,
    ...(tool.nests ? { nests: true as const } : {}),
    ...(tool.deferred ? { deferred: true as const } : {}),
    async execute(input, io) {
      const callId = (io.stepId ?? '').replace(/^tool:/, '').replace(/#\d+$/, '');
      const attempt = Number(/#(\d+)$/.exec(io.stepId ?? '')?.[1] ?? 0);
      hooks.start?.({ callId, attempt, args: input });
      const nested = io.nested && hooks.nestedName ? { call: (name: string, args: Record<string, unknown>, key: string, signal?: AbortSignal) => io.nested!.call(hooks.nestedName!(name), args, key, signal), memo: io.nested.memo } : io.nested;
      const result = await tool.call(input, { callId, signal: io.signal, reportsModelText: true, attempt, ...(nested ? { nested } : {}) });
      if (result.parked && hooks.parked) await hooks.parked(io.ctx, callId);
      if (result.isError) throw new Error(result.text);
      const beside = { ...(result.structured !== undefined ? { structured: result.structured } : {}), ...(result.hunks ? { hunks: result.hunks } : {}) };
      if (!result.images?.length) return Object.keys(beside).length ? { text: result.text, ...beside } : result.text;
      const wrong = hooks.imageProblems?.(result.images);
      if (wrong) throw new Error(wrong);
      return { text: result.text, images: result.images.map((image) => ({ mimeType: image.mimeType, data: image.data })), ...beside };
    },
  };
}
