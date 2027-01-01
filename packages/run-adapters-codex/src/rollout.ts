// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.
// From github.com/vercel-labs/durable-harness, packages/harness-codex/src/rollout.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).
// Changed by Parcha, and AgentRun's own since the port from upstream froze on 2026-11-07.
/**
 * Codex's rollout, as the run's log holds it. Pure functions, no Node
 * imports.
 *
 * A Codex thread persists as one append-only JSONL file, the rollout:
 * `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl`, one
 * `{timestamp, ordinal, type, payload}` object per paginated line (older
 * unnumbered journals omit `ordinal`). Its `response_item` lines are
 * the model-visible history (messages, `function_call`,
 * `function_call_output`, reasoning); its `event_msg` lines mark turns
 * (`task_started`, `task_complete`, `turn_aborted`) and carry the
 * `client_id` of every user message. Copied alone into an empty
 * `CODEX_HOME`, it is enough to resume the thread (`thread/resume` by id).
 *
 * The harness mirrors it into the session's native journal
 * (the process layer), one record per line, on the stream
 * `rollout:<threadId>`; the `codex.thread` stream records which thread is
 * the session's and where its file goes. Restoring is writing those lines
 * back, byte for byte, into a wiped `CODEX_HOME`.
 */

/** The journal stream naming the session's thread: `{ threadId, path }` records, the last one wins. */
export const THREAD_STREAM = 'codex.thread';

/** The journal stream of a thread's rollout lines. */
export const rolloutStream = (threadId: string) => `rollout:${threadId}`;

/** A `codex.thread` record. */
export interface ThreadRecord {
  threadId: string;
  /** The rollout file, relative to `CODEX_HOME` (`sessions/…/rollout-…-<threadId>.jsonl`). */
  path: string;
  /** The `withdrawable` digests the thread was started with (SessionSpec.withdrawable), when its session had any. */
  withdrawable?: string[];
  /** What its agent was told when the thread was started, by name (SessionSpec.conversation), once the host had changed it. */
  conversation?: string;
  /** The conversation had turns before the thread was started: it is given them once, as a note (harness.ts). */
  note?: true;
}

/** One rollout line, parsed. */
export interface RolloutLine {
  timestamp?: string;
  ordinal?: number;
  type: string;
  payload?: Record<string, unknown> & { type?: string };
}

/** A model tool call in the rollout, with its output if the rollout has one. */
export interface RolloutCall {
  callId: string;
  name: string;
  /** `function_call` (a model tool, or a host tool) or `custom_tool_call` (code mode's `exec`, Codex's `apply_patch`). */
  type: string;
  arguments: string;
  /** The namespace of Codex's own the tool is in (`collaboration`: its sub-agent tools), when it names one. */
  namespace?: string;
  /** Whether a `function_call_output` for it follows. */
  answered: boolean;
  /** Line index of the `function_call`. */
  line: number;
}

/** What the harness reads off a rollout. */
export interface RolloutSummary {
  /** The thread id `session_meta` names, if the first line is one. */
  threadId?: string;
  /** Every `function_call` of the model, in order. */
  calls: RolloutCall[];
  /** Calls with no output: what a crash left dangling. */
  dangling: RolloutCall[];
  /** The `client_id` of every user message (the harness sends submission ids). */
  clientIds: Set<string>;
  /** The user messages with no line that says whose they are (`client_id`), which Codex writes right after a message a
   *  client sent: those it writes by itself, and one whose naming line a crash kept out of the log. */
  unnamed: { line: number; text: string }[];
  /** Turns started (`task_started`) and ended (`task_complete` or `turn_aborted`). */
  turnsStarted: number;
  turnsEnded: number;
  /** The last turn has ended (or none started): its end is in the log, or its whole answer is and only the end is not. */
  idle: boolean;
  /** How the last turn that ended ended: `task_complete` (or its whole answer) or `turn_aborted`. */
  lastTurn?: 'completed' | 'aborted';
  /** The `client_id`s of the user messages in the last turn that started. */
  lastTurnClientIds: Set<string>;
  /** The last turn's answer, if it completed. */
  lastAgentMessage?: string;
}

/** How many of the last `most` messages of the person end the thread with nothing of the model's on them: no answer and no
 *  call; or 'work', when it ends with a call's result. Those before a host's note (hostNoteText) were spoken of where they
 *  stood, and those before a summary are in it. */
export function unworkedAtEnd(lines: readonly string[], most: number): number | 'work' {
  let messages = 0;
  for (const raw of most ? lines.toReversed() : []) {
    const line = parseLine(raw);
    const p = line?.payload;
    if (line?.type === 'compacted') break;
    if (line?.type === 'event_msg' && p?.type === 'item_completed' && (p.item as { type?: unknown } | undefined)?.type === 'UserMessage' && ++messages === most) break;
    if (line?.type !== 'response_item' || p?.type === 'reasoning') continue;
    if (!messages && String(p?.type).endsWith('_output')) return 'work';
    if (p?.type !== 'message' || p.role === 'assistant' || textOf(p.content).startsWith('<system-reminder>')) break;
  }
  return messages;
}

export function parseLine(line: string): RolloutLine | undefined {
  try {
    const value = JSON.parse(line) as RolloutLine;
    return value && typeof value === 'object' && typeof value.type === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A read can stop between a user item and its receipt. Keep just that item until the next
 *  nonempty line so both appends run synchronously in the same journal batch. One per thread. */
export class RolloutMirror {
  private pending: string | undefined;

  constructor(private readonly write: (line: string, client?: string) => void) {}

  push(lines: readonly string[]): void {
    for (const line of lines) {
      if (!line) continue;
      if (this.pending) {
        this.write(this.pending, userReceipt(line));
        this.pending = undefined;
      }
      const item = line.includes('"user"') ? parseLine(line) : undefined;
      if (item?.type === 'response_item' && item.payload?.type === 'message' && item.payload.role === 'user') this.pending = line;
      else this.write(line);
    }
  }

  /** Keep an unreceipted message at a turn boundary or stop. After a crash recovery will send it again. */
  flush(): void {
    if (!this.pending) return;
    this.write(this.pending);
    this.pending = undefined;
  }
}

function userReceipt(next: string): string | undefined {
  if (!next.includes('client_id')) return;
  const receipt = parseLine(next);
  if (receipt?.type !== 'event_msg' || receipt.payload?.type !== 'item_completed') return;
  const item = receipt.payload.item as { type?: unknown; client_id?: unknown } | undefined;
  if (item?.type === 'UserMessage' && typeof item.client_id === 'string') return item.client_id;
}

/** Whether a line is the rollout's `session_meta` (its first line: without it there is no thread to resume). */
export function isSessionMeta(line: string | undefined): boolean {
  return !!line && parseLine(line)?.type === 'session_meta';
}

const textOf = (content: unknown): string => (Array.isArray(content) ? content.map((part: { text?: unknown }) => (typeof part?.text === 'string' ? part.text : '')).join('') : '');

export function summarizeRollout(lines: readonly string[]): RolloutSummary {
  const calls: RolloutCall[] = [];
  const outputs = new Set<string>();
  const clientIds = new Set<string>();
  const unnamed: RolloutSummary['unnamed'] = [];
  let threadId: string | undefined;
  let started = 0;
  let ended = 0;
  // Not the two counts compared: a turn that a crash cut off never gets its end in the log.
  let idle = true;
  let lastTurn: RolloutSummary['lastTurn'];
  let lastTurnClientIds = new Set<string>();
  let lastAgentMessage: string | undefined;
  // The answer Codex marked as the turn's last (`phase`, which not every model gives), while no item came after it; `whole`
  // once its response was booked. Codex writes the turn's end just after, so a crash can come between the two.
  let final: { text: string; whole: boolean } | undefined;
  lines.forEach((raw, i) => {
    const line = parseLine(raw);
    if (!line) return;
    const p = line.payload ?? {};
    if (line.type === 'session_meta' && i === 0) {
      const id = (p as { id?: unknown }).id ?? (p as { meta?: { id?: unknown } }).meta?.id;
      if (typeof id === 'string') threadId = id;
    } else if (line.type === 'token_usage_record') {
      if (final) final.whole = true;
    } else if (line.type === 'response_item') {
      final = p.type === 'message' && p.role === 'assistant' && p.phase === 'final_answer' ? { text: textOf(p.content), whole: false } : undefined;
      if ((p.type === 'function_call' || p.type === 'custom_tool_call') && typeof p.call_id === 'string') {
        calls.push({ callId: p.call_id, name: String(p.name ?? ''), type: p.type, arguments: String(p.arguments ?? p.input ?? ''), ...(typeof p.namespace === 'string' ? { namespace: p.namespace } : {}), answered: false, line: i });
      } else if ((p.type === 'function_call_output' || p.type === 'custom_tool_call_output') && typeof p.call_id === 'string') {
        outputs.add(p.call_id);
      } else if (p.type === 'message' && p.role === 'user' && Array.isArray(p.content)) {
        unnamed.push({ line: i, text: textOf(p.content) });
      }
    } else if (line.type === 'event_msg') {
      if (p.type === 'task_started') {
        started++;
        idle = false;
        final = undefined;
        lastTurnClientIds = new Set();
        lastAgentMessage = undefined;
      } else if (p.type === 'task_complete') {
        ended++;
        idle = true;
        lastTurn = 'completed';
        lastAgentMessage = typeof p.last_agent_message === 'string' ? p.last_agent_message : undefined;
      } else if (p.type === 'turn_aborted') {
        ended++;
        idle = true;
        lastTurn = 'aborted';
        lastAgentMessage = undefined;
      } else if (p.type === 'item_completed') {
        const item = (p as { item?: { type?: unknown; client_id?: unknown } }).item;
        if (item?.type === 'UserMessage') unnamed.pop();
        if (item?.type === 'UserMessage' && typeof item.client_id === 'string') {
          clientIds.add(item.client_id);
          lastTurnClientIds.add(item.client_id);
        }
      }
    }
  });
  if (!idle && final?.whole) {
    idle = true;
    lastTurn = 'completed';
    lastAgentMessage = final.text;
  }
  for (const c of calls) c.answered = outputs.has(c.callId);
  return {
    ...(threadId ? { threadId } : {}),
    calls,
    dangling: calls.filter((c) => !c.answered),
    clientIds,
    unnamed,
    turnsStarted: started,
    turnsEnded: ended,
    idle,
    ...(lastTurn ? { lastTurn } : {}),
    lastTurnClientIds,
    ...(idle && lastAgentMessage !== undefined ? { lastAgentMessage } : {}),
  };
}

/** The call id of a `function_call` or `custom_tool_call` line, if the line is one. */
export function callIdOf(line: string): string | undefined {
  if (!line.includes('call_id') || (!line.includes('function_call') && !line.includes('custom_tool_call'))) return undefined;
  const l = parseLine(line);
  const p = l?.payload;
  return l?.type === 'response_item' && p && (p.type === 'function_call' || p.type === 'custom_tool_call') && typeof p.call_id === 'string' ? p.call_id : undefined;
}

/** Whether the rollout has a `function_call` line for this call. */
export function hasCall(lines: readonly string[], callId: string): boolean {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (!l.includes(callId)) continue;
    const p = parseLine(l)?.payload;
    if (p && (p.type === 'function_call' || p.type === 'custom_tool_call') && p.call_id === callId) return true;
  }
  return false;
}

/** Whether a line ends a turn (`task_complete` or `turn_aborted`). */
export function endsTurn(line: string): boolean {
  if (!line.includes('task_complete') && !line.includes('turn_aborted')) return false;
  const l = parseLine(line);
  return l?.type === 'event_msg' && (l.payload?.type === 'task_complete' || l.payload?.type === 'turn_aborted');
}

/** The file a set of mirrored lines restores to: each line and its newline. */
export function rolloutText(lines: readonly string[]): string {
  let out = '';
  for (const l of lines) out += `${l}\n`;
  return out;
}

/** A thread id as the harness accepts it from app-server (untrusted: it names a file to tail). */
const THREAD_ID = /^[0-9A-Za-z-]{8,64}$/;

/** Whether `rel` is a rollout path the driver itself would derive for `threadId`: `sessions/[YYYY/MM/DD/]rollout-<ts>-<threadId>.jsonl`, nothing else. */
export function isRolloutPath(rel: string, threadId: string): boolean {
  if (!THREAD_ID.test(threadId)) return false;
  const m = /^sessions\/(?:\d{4}\/\d{2}\/\d{2}\/)?rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9A-Za-z-]+)\.jsonl$/.exec(rel);
  return !!m && m[1] === threadId;
}

/**
 * The rollout path relative to `CODEX_HOME` comes from the absolute path the app-server reports.
 * The driver tails that path only if it is a rollout beneath one of the supplied `homes`:
 * the path the harness set and the one the app-server's
 * `initialize` reports, which may be its canonical form. Throws for a path
 * outside them or not of the form `isRolloutPath` accepts.
 */
export function rolloutPathIn(homes: readonly string[], absolute: string, threadId: string): string {
  for (const home of homes) {
    const prefix = `${home.replace(/\/+$/, '')}/`;
    if (!home || !absolute.startsWith(prefix)) continue;
    const rel = absolute.slice(prefix.length);
    if (isRolloutPath(rel, threadId)) return rel;
  }
  throw new Error('agentrun-harness-codex: app-server named a rollout file the driver would not derive for the thread (outside CODEX_HOME, or not sessions/…/rollout-<ts>-<threadId>.jsonl)');
}
