// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.
// From github.com/vercel-labs/durable-harness, packages/harness-process/src/recovery.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).
// Changed by Parcha, and AgentRun's own since the port from upstream froze on 2026-11-07.
import { type EffectRecord, pendingSubmissions, type ReplayPolicy, type SessionState, type Submission } from '../kernel/index.js';
import { NOTE_MESSAGE_BYTES, wholeMessages, writerOf } from './context-note.js';
import { type OpenTurn, openTurn, stoppedOpen } from './records.js';
import type { CutSpan } from '../types.js';
import { clip, clipAnswer, withoutHunks } from './tools.js';

export { type OpenTurn, openTurn };

/**
 * The recovery note: what a process harness tells its model when it resumes
 * a turn a crash cut off. A CLI harness resumes its own session natively,
 * but it never knows what happened to the calls that were in flight (Codex
 * needs an output injected for a dangling call), and a resumed session needs a new
 * user message to move. The note is that message, built from the log: the
 * calls since the turn began, each with what the log knows about it.
 */

export interface RecoveryCall {
  callId: string;
  name: string;
  input: unknown;
  replay: ReplayPolicy;
  /**
   * - `completed`: the result is recorded (`output`);
   * - `failed`: the tool failed and said so (`error`);
   * - `interrupted`: a `replay: 'never'` call whose outcome was lost: it may
   *   have taken effect;
   * - `retryable`: a `replay: 'safe'` call that was interrupted: safe to repeat;
   * - `running`: still open in the log (build the note after the kernel's
   *   recovery has resolved intents; a drive's own context always has).
   */
  status: 'completed' | 'failed' | 'interrupted' | 'retryable' | 'running';
  output?: string;
  error?: string;
  /** What the host knows of an `interrupted` call (OpenDriveOptions.cutWords), in the host's own words: a note says these
   *  in place of its own for an outcome not known. */
  known?: string;
}

export interface RecoveryOptions {
  /** Pending submissions to fold into the note. Default: every pending one. Pass `[]` to place them separately. */
  pending?: Submission[];
  /**
   * Quote the prompts placed in the interrupted turn. For a harness whose
   * native session may have lost them (the crash came before the record of
   * the message was in the log).
   */
  prompts?: boolean;
  /** The most bytes (UTF-8) the note takes in all, but for the messages it carries (`pending`). Its prompts are quoted
   *  within three quarters of it (promptLines), then its newest calls; of the older ones, those that ended are counted, not told.
   *  Absent: every call is told, and each prompt within `clipChars`. */
  maxBytes?: number;
  /** How much of a tool's output, input or error to quote. Default 1500 characters. */
  clipChars?: number;
  /** The agent runs tools of its own, whose calls the log does not hold: the note says so, and that one may have run. */
  ownTools?: boolean;
  /** The host's finder of spans no cut may stand inside (SessionIO.crosses). */
  crosses?: CutSpan;
}

export interface RecoveryNote {
  /** The message to send the harness, as a user message. */
  text: string;
  calls: RecoveryCall[];
  /** The pending submissions the note carries: place these with it (`placeSubmissions`). */
  pending: Submission[];
  turn: OpenTurn;
}

/** Whether the user wrote every one of `given`. */
const allTheirs = (given: readonly Submission[]): boolean => given.every((s) => writerOf(s.origin) === 'user');
/** The line above each of `given`: whose it is, the user's own too, so none reads as the writer's above it. None when all are the user's. */
const writerLines = (given: readonly Submission[]): string[][] => {
  const unnamed = allTheirs(given);
  return given.map((s) => {
    if (unnamed) return [];
    const writer = writerOf(s.origin);
    return [`(${writer === 'user' ? 'from the user' : writer}:)`];
  });
};

/** The most bytes of a line that says how many messages are left out in a place (`promptLines`): at most one follows each told. */
const LEFT_OUT_BYTES = 70;

/** `given` (messages with text) as the note quotes them, each under its writer's line: with `maxBytes`, whole within half of it
 *  (wholeMessages), then the others in part within a quarter, the user's own first and the newer before the older; how many are
 *  left out is said in their place. */
function promptLines(given: readonly Submission[], max: number, options: RecoveryOptions): string[] {
  const texts = given.map((s) => s.text!);
  const writers = writerLines(given);
  const part = (at: number) => [...writers[at]!, quote(clip(texts[at]!, max, options.crosses))];
  if (options.maxBytes === undefined) return texts.flatMap((_, at) => part(at));
  const size = (some: readonly string[]) => some.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
  const frame = 3 + (texts.length > 1 ? LEFT_OUT_BYTES : 0) + Math.max(0, ...writers.map(size));
  const whole = wholeMessages(texts, Math.min(NOTE_MESSAGE_BYTES, Math.floor(options.maxBytes / 2)), options.crosses, 2, frame);
  const told = new Map([...whole].map(([at, text]) => [at, [...writers[at]!, quote(text)]]));
  let room = Math.floor(options.maxBytes / 4);
  const rest = [...texts.keys()].reverse().filter((at) => !told.has(at));
  const own = (at: number) => writerOf(given[at]!.origin) === 'user';
  for (const at of [...rest.filter(own), ...rest.filter((at) => !own(at))]) {
    const some = part(at);
    if ((room -= size(some) + LEFT_OUT_BYTES) < 0) break;
    told.set(at, some);
  }
  const lines: string[] = [];
  let left = 0;
  for (const at of texts.keys()) {
    const some = told.get(at);
    if (some === undefined) { left += 1; continue; }
    if (left > 0) lines.push(`(${left} ${left === 1 ? 'message' : 'messages'} of that turn left out here)`);
    left = 0;
    lines.push(...some);
  }
  return lines;
}

/** The note for the open turn, or `undefined` if no turn is open. Of one a person stopped (`stoppedOpen`) it says so, and leaves
 *  what comes next to them: no process was lost, and the agent is not to carry on with it. */
export function recoveryNote(state: SessionState, options: RecoveryOptions = {}): RecoveryNote | undefined {
  const turn = openTurn(state);
  if (!turn) return undefined;
  const max = options.clipChars ?? 1500;
  const calls = turn.calls.map((e) => recoveryCall(state, e, max, options.crosses));
  const pending = options.pending ?? pendingSubmissions(state);
  const stopped = stoppedOpen(state) !== undefined;
  const lines: string[] = [
    stopped ? '[Stopped] The user stopped your previous turn.' : '[Recovery] Your previous turn was interrupted: the process running it stopped, and this session was resumed from its durable log.',
  ];
  if (options.prompts) {
    const given = turn.placed.flatMap((id) => state.submissions.find((s) => s.id === id && s.text) ?? []);
    if (given.length) lines.push('', allTheirs(given) ? 'The user\'s message in that turn:' : 'The messages in that turn:', ...promptLines(given, max, options));
  }
  lines.push('');
  if (calls.length === 0) lines.push(options.ownTools ? 'The log records no tool call in that turn.' : 'No tool call had started in that turn.');
  else {
    const told = calls.map((c) => describe(c, options.crosses));
    const size = (some: readonly string[]) => some.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    // A call that never ended is always told: whether it took effect is the agent's to look at.
    const open = (c: RecoveryCall) => c.status !== 'completed' && c.status !== 'failed';
    let room = options.maxBytes === undefined ? Infinity : options.maxBytes - size(lines) - told.reduce((sum, some, at) => sum + (open(calls[at]!) ? size(some) : 0), 0);
    let from = calls.length;
    for (; from > 0; from -= 1) if (!open(calls[from - 1]!) && (room -= size(told[from - 1]!)) < 0) break;
    const left = calls.slice(0, from).filter((c) => !open(c)).length;
    lines.push('What the log records about the tool calls since that turn began:');
    if (left > 0) lines.push(`- (${left} earlier ${left === 1 ? 'call' : 'calls'} of that turn that ended ${left === 1 ? 'is' : 'are'} left out here: look at what is there before you do any of it again)`);
    for (const [at, some] of told.entries()) if (at >= from || open(calls[at]!)) lines.push(...some);
  }
  if (options.ownTools) lines.push('', 'The log does not hold the calls of your own tools: one you made in that turn may have taken effect.');
  lines.push('', stopped
    ? 'Do not go on with that turn unless the user asks you to. Check the actual state before repeating anything that may have taken effect.'
    : 'Check the actual state before repeating anything that may have taken effect, then carry on with the task.');
  if (pending.length) {
    lines.push('', 'New messages since then:');
    const writers = writerLines(pending);
    for (const [at, s] of pending.entries()) lines.push(...writers[at]!, quote(s.text ?? ''));
  }
  return { text: lines.join('\n'), calls, pending, turn };
}

/**
 * The note as a harness carries it outside the user's turn (a system prompt, a developer item): from the harness, about the
 * turn before, in the harness's own words only. It names each call and says how it ended, and never quotes what a tool was
 * given or answered with (that is data the agent read, not something the harness may speak for), a prompt, or a pending message.
 * `shown`: the calls whose result or error the conversation already carries, in the recovered output of the script that made
 * them (Codex's code mode): for a completed or failed one the note says it is there, never that it is not shown.
 * `above`: the other calls whose output the conversation holds, their own or that of the script that made them. The completed
 * ones are counted, not listed: the note stays in the conversation, so each line of it is paid for on every request after.
 * With neither, each call's output is not shown here, as it says.
 * `undefined` when no turn is open, or a person stopped the open one: no process was lost, its calls are answered as stopped
 * in the conversation, and the agent is not to carry on with it. `afresh`: the conversation was started after that stop and
 * holds nothing of the turn, so the note tells the stop and the calls, and leaves the rest to the person's next message.
 */
export function recoverySystemNote(state: SessionState, shown: ReadonlySet<string> = new Set(), above: ReadonlyMap<string, 'own' | 'script'> = new Map(), afresh = false): string | undefined {
  const turn = openTurn(state);
  const stopped = stoppedOpen(state) !== undefined;
  if (!turn || (stopped && !afresh)) return undefined;
  const calls = turn.calls.map((e) => recoveryCall(state, e, 0));
  const words = (c: RecoveryCall): string | undefined => {
    if (c.status !== 'completed' && c.status !== 'failed') return undefined;
    if (shown.has(c.callId)) return endedShown(c);
    const where = above.get(c.callId);
    return where && (where === 'own' ? 'failed. Its error is in the conversation above.' : 'failed in a script whose output is in the conversation above.');
  };
  const counted = calls.filter((c) => c.status === 'completed' && !shown.has(c.callId) && above.has(c.callId));
  const listed = calls.filter((c) => !counted.includes(c));
  const lines: string[] = [
    'The harness, not the user, adds this about the turn before this one:',
    stopped
      ? '[Stopped] The user stopped your previous turn, and this conversation was started after that: it does not hold what you did in that turn.'
      : '[Recovery] Your previous turn was interrupted: the process running it stopped, and this session was resumed from its durable log.',
    '',
  ];
  if (calls.length === 0) lines.push('No tool call had started in that turn.');
  if (counted.length > 0) {
    const inScript = counted.some((c) => above.get(c.callId) === 'script') ? ' (the output of a script may not include what each of its calls answered)' : '';
    lines.push(`${counted.length === 1 ? '1 tool call' : `${counted.length} tool calls`} of that turn completed, with the output in the conversation above${inScript}. What was done there is done: do not run it again.`);
    if (listed.length > 0) lines.push('');
  }
  if (listed.length > 0) {
    lines.push(`What the log records about ${counted.length > 0 ? 'the other' : 'the'} tool calls since that turn began (none was run again):`);
    for (const c of listed) lines.push(`- ${c.name}, call ${c.callId}: ${words(c) ?? ended(c)}`);
    const unshown = listed.filter((c) => words(c) === undefined).length;
    if (unshown === calls.length) lines.push('', 'The output of those calls is not shown here. Check the actual state before relying on it.');
    else if (unshown > 0) lines.push('', `The output of the ${unshown === listed.length ? 'listed' : 'other'} calls is not shown here. Check the actual state before relying on it.`);
  }
  lines.push('', stopped
    ? 'What you were asked in that turn may stand again before what the user says now. Do not go on with it unless they ask you to. Check the actual state before repeating anything that may have taken effect.'
    : 'Check the actual state before repeating anything that may have taken effect, then carry on with the task.');
  return lines.join('\n');
}

/** How a call whose outcome the conversation carries ended (`shown`, recoverySystemNote): where that outcome is. */
function endedShown(c: RecoveryCall): string {
  return c.status === 'failed' ? 'failed. Its error is in the output of the script that made the call, above.' : 'completed. Its result is in the output of the script that made the call, above.';
}

function ended(c: RecoveryCall): string {
  switch (c.status) {
    case 'completed':
      return 'completed.';
    case 'failed':
      return 'failed.';
    case 'interrupted':
      return c.known ?? 'interrupted before it reported a result. It is not safe to repeat, and it may have taken effect.';
    case 'retryable':
      return 'interrupted before it reported a result. It is safe to repeat.';
    case 'running':
      return 'interrupted, and it may still be running. It may have taken effect.';
  }
}

/** The user's turn that resumes a cut-off turn: only the user's words (the prompts the session never got, then the messages sent since), or a bare nudge. */
export function recoveryUserTurn(lost: string[], pending: string[]): string {
  const words = [...lost, ...pending].filter((t) => t !== '');
  return words.length ? words.join('\n\n') : 'Continue.';
}

function recoveryCall(state: SessionState, e: EffectRecord, max: number, crosses?: CutSpan): RecoveryCall {
  const base = {
    callId: e.key.startsWith('tool:') ? e.key.slice(5) : e.key,
    name: e.name.slice('tool.'.length),
    input: e.input,
    replay: e.replay,
  };
  if (e.status === 'completed') return { ...base, status: 'completed', output: clipAnswer(state, base.callId, e.output, text(withoutHunks(e.output)), max, crosses) };
  if (e.status === 'pending') return { ...base, status: 'retryable' };
  if (e.status === 'running') return { ...base, status: 'running' };
  if (e.error?.interrupted && e.replay !== 'safe') return { ...base, status: 'interrupted', ...(e.error.known ? { known: e.error.message } : {}) };
  if (e.error?.interrupted) return { ...base, status: 'retryable' };
  return { ...base, status: 'failed', error: clipAnswer(state, base.callId, undefined, e.error?.message ?? 'failed', max, crosses) };
}

function describe(c: RecoveryCall, crosses?: CutSpan): string[] {
  const head = `- ${c.name}(${clip(text(c.input), 300, crosses)}), call ${c.callId}:`;
  switch (c.status) {
    case 'completed':
      return [`${head} completed. Its result:`, ...indent(c.output ?? '')];
    case 'failed':
      return [`${head} failed: ${c.error}`];
    case 'interrupted':
      return [`${head} ${c.known ?? 'interrupted before it reported a result. It is not safe to repeat, and it may have taken effect: check before repeating it.'}`];
    case 'retryable':
      return [`${head} interrupted before it reported a result. It is safe to repeat.`];
    case 'running':
      return [`${head} interrupted, and it may still be running. It may have taken effect: check before repeating it.`];
  }
}

const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v) ?? String(v));
const quote = (t: string) => t.split('\n').map((l) => `> ${l}`).join('\n');
const indent = (t: string) => t.split('\n').map((l) => `    ${l}`);

/**
 * The live event a harness sends as it resumes a turn a crash cut off,
 * before the model answers again: the model starts the step the crash
 * interrupted over, so what a reader saw of its reply is replaced.
 * `text` is the turn's text as the log kept it (the assistant text of its
 * finished steps, and the text before each tool call); a reader shows it in
 * place of what it showed of the turn so far (everything since the last
 * `idle`), and appends what streams after it. `parts` is the same text, one
 * entry per kept step, for a reader that shows tool calls between them: a
 * turn on screen with more text than `parts` has a cut-off reply last.
 */
export function restartEvent(turn: OpenTurn): { type: 'restart'; text: string; parts: string[] } {
  const parts = turn.entries.flatMap((r) => (r.data?.type === 'message' && r.data.role === 'assistant' && r.data.text ? [r.data.text] : []));
  return { type: 'restart', text: parts.join('\n\n'), parts };
}
