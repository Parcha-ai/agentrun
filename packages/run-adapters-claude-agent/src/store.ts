// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.
// From github.com/vercel-labs/durable-harness, packages/harness-claude-code/src/store.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).
// Changed by Parcha, and AgentRun's own since the port from upstream froze on 2026-11-07.
import { cutBody } from '@parcha/agentrun-kernel/host';
import type { JournalRecord, NativeJournal, TranscriptEntry } from './host/process.js';

/**
 * Claude Code's transcript, mirrored into the run's log.
 *
 * Claude Code writes its session as an append-only JSONL transcript. The
 * Agent SDK mirrors every line it writes to a `SessionStore` (`append`), and a
 * resume loads the session back from it (`load`) before the CLI starts. This
 * store is that adapter over the drive's `NativeJournal`: each entry is one
 * journal record (group-committed with everything else the drive writes),
 * deduped by the entry's `uuid`, so the transcript is a fold of the log and
 * any machine can resume it.
 *
 * The entries are opaque: their shape is CLI-internal. Two things are read
 * from them: an assistant entry's `tool_use` ids (for the barrier below), and
 * the `uuid` of a user message the drive sent (to tell whether a placed
 * prompt reached the transcript): a user entry's own `uuid`, one the CLI
 * joined into it (`joinedUuids`), or, for a message the CLI took in mid-turn
 * (a steer), the `source_uuid` of the `queued_command` attachment it became.
 */

/** The SDK's `SessionKey` (structurally; the SDK is a peer dependency). */
export interface SessionKey {
  projectKey: string;
  sessionId: string;
  subpath?: string;
}

/** One transcript line, as the SDK hands it over: JSON with a string `type`. */
export interface TranscriptLine {
  type: string;
  uuid?: string;
  [k: string]: unknown;
}

/** The journal stream of the main transcript. */
export const CLAUDE_STREAM = 'claude';
/** The journal stream of a subagent transcript (`subpath` like `subagents/agent-<id>`). */
export const subStream = (subpath: string) => `${CLAUDE_STREAM}/${subpath}`;
/** The transcript of the CLI's sub-agent `id` (children.ts); the main one's with none. */
const streamFor = (id?: string) => (id === undefined ? CLAUDE_STREAM : subStream(`subagents/agent-${id}`));
const streamOf = (key: SessionKey) => (key.subpath ? subStream(key.subpath) : CLAUDE_STREAM);

/** The messages a user entry holds beside the one it is named after: those that wait together for a turn the CLI hands the
 *  model as one message, under the last one's `uuid`, with the others' here, in the order they were sent. */
export function joinedUuids(entry: TranscriptLine): string[] {
  const joined = entry.type === 'user' ? entry.mergedSendUuids : undefined;
  return Array.isArray(joined) ? joined.filter((uuid): uuid is string => typeof uuid === 'string') : [];
}

/** The `tool_use` ids an assistant entry carries. */
export function toolUseIds(entry: TranscriptLine | undefined): string[] {
  if (entry?.type !== 'assistant') return [];
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  return content.filter((c) => c?.type === 'tool_use' && typeof c.id === 'string').map((c) => c.id as string);
}

/** The `tool_use_id`s a user entry answers (its `tool_result` blocks). */
export function toolResultIds(entry: TranscriptLine | undefined): string[] {
  if (entry?.type !== 'user') return [];
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  return content.filter((c) => c?.type === 'tool_result' && typeof c.tool_use_id === 'string').map((c) => c.tool_use_id as string);
}

/** The timers a barrier's wait runs on (the system's by default; a test passes a fake clock). */
export interface BarrierTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

export const BARRIER_MS = 10_000;
// Let the CLI report its own stream idle timeout first (600 s by default in 2.1.355).
const OPEN_MESSAGE_MS = 11 * 60_000;

const SYSTEM_TIMERS: BarrierTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export interface JournalSessionStoreOptions {
  /** The journal's records as of the drive's start, blobs resolved (`journal.read()`). */
  records: JournalRecord[];
  /** The timers `barrier` and `resultBarrier` wait on. Default the system's. */
  timers?: BarrierTimers;
  /**
   * Hold appended entries this long before they go to the journal, so the
   * SDK's frames (one `append` per line with eager flushing) ride in fewer
   * batches. `barrier` and `flush` send them at once. Default 0.
   */
  coalesceMs?: number;
  /** How long the CLI waits on a silent stream, when the host sets it. A wait on an open message outlasts it. */
  streamIdleMs?: number;
  /**
   * The host's cut of every value it keeps secret (ModelPort.cutRequest):
   * each entry, its every string and name, is cut by it before it goes to the
   * journal, so the transcript the run's log keeps holds none of them. What
   * this drive reads back (`load`, the barriers) is the entry as the SDK
   * gave it. A cut that throws fails the append, or the flush or barrier
   * that sends the entries: nothing held goes to the journal, and every
   * later append, flush and barrier fails with the same error
   * (`onFailure` hears it once). None: entries go as given.
   */
  cut?: (text: string) => string;
  /**
   * The host's cut of a value said over several entries of one message
   * (ModelPort.cutRecords): the CLI writes an entry per block. The entries of
   * each release go through it together, before `cut`; one that throws fails
   * as `cut` does.
   */
  cutRecords?: <T>(records: readonly T[]) => readonly T[];
  /**
   * Told once, when `cut` throws: the drive's failure path (`ctx.halt`), so
   * a cut that fails on the coalescing timer, where no caller awaits it,
   * still stops the drive.
   */
  onFailure?: (error: Error) => void;
  /**
   * Told of each summary a sub-agent's transcript records as the CLI writes it (its `compact_boundary` line), with the
   * sub-agent's id: the CLI says nothing else of one (its `compact_result` is of the main conversation alone). A line
   * the log already held is not told again.
   */
  onChildSummary?: (child: string) => void;
}

type Held = { stream: string; entry: TranscriptLine } | { message: TranscriptEntry; of?: string };

/** `held` through the host's cut of records, in order. An entry of the normalized transcript goes as a record of its text
 *  under its message's id, marked: the CLI's own lines of that message say the same words, and are read apart. */
function joinedCut(held: readonly Held[], cutRecords: NonNullable<JournalSessionStoreOptions['cutRecords']>): readonly Held[] {
  const textOf = (item: Held) => ('message' in item && item.of !== undefined && 'text' in item.message && typeof item.message.text === 'string' ? item.message.text : undefined);
  const records = cutRecords(held.map((item): unknown => {
    if (!('message' in item)) return item.entry;
    const text = textOf(item);
    return text === undefined ? null : { type: 'assistant', message: { id: `said:${item.of}`, role: 'assistant', content: [{ type: 'text', text }] } };
  }));
  return held.map((item, at) => {
    if (!('message' in item)) return { ...item, entry: records[at] as TranscriptLine };
    if (textOf(item) === undefined) return item;
    const { text } = (records[at] as { message: { content: { text: string }[] } }).message.content[0]!;
    return { ...item, message: { ...item.message, text } as TranscriptEntry };
  });
}

/**
 * A `SessionStore` (the SDK's `@alpha` mirror interface) whose storage is the
 * drive's journal.
 *
 * - `append` queues the entries on the journal and returns: the journal is
 *   the durable writer (one batch in flight, the rest in the next), so the
 *   SDK's own retries and timeouts never come into play. A journal that
 *   failed has already halted the drive.
 * - `load` returns what the log holds, as of the drive's start. Every
 *   session's key is the run, so `projectKey` (the CLI's cwd, which differs
 *   from machine to machine) is ignored.
 * - `barrier(toolUseId)` resolves once the assistant entry that made that
 *   call is committed: before a `replay: 'never'` tool runs, the call that
 *   asked for it is in the log. The SDK mirrors a message's lines only once
 *   the message ends, while the CLI runs each call as its block ends, so the
 *   longer idle bound applies while that message streams. Its end starts
 *   the short wait for the mirror.
 */
export class JournalSessionStore {
  private readonly loaded = new Map<string, TranscriptLine[]>();
  private readonly calls = new Set<string>();
  private readonly users = new Set<string>();
  /** Those of `users` the CLI took into a running turn. */
  private readonly intoTurn = new Set<string>();
  private readonly userWaiters = new Map<string, (() => void)[]>();
  private readonly waiters = new Map<string, (() => void)[]>();
  private readonly results = new Set<string>();
  private readonly resultWaiters = new Map<string, (() => void)[]>();
  private readonly notifications = new Set<string>();
  /** The message stream each call was made in (its `parent_tool_use_id`, `''` for the main thread), from the SDK's live
   *  blocks, until its message ends. */
  private readonly callScopes = new Map<string, string>();
  /** The clocks of the waits on each call, by its id: each one restarts its wait. */
  private readonly clocks = new Map<string, Set<() => void>>();
  private held: Held[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly coalesceMs: number;
  private readonly timers: BarrierTimers;
  private readonly openMessageMs: number;
  private readonly cut: ((text: string) => string) | undefined;
  private readonly cutRecords: JournalSessionStoreOptions['cutRecords'];
  private readonly onFailure: ((error: Error) => void) | undefined;
  /** The cut's failure, once it threw: every later release fails with it, and nothing held is sent. */
  private failure: Error | undefined;
  private readonly onChildSummary: ((child: string) => void) | undefined;
  /** The summaries' lines the sub-agents' transcripts hold, by `uuid`. */
  private readonly childSummaries = new Set<string>();
  /** Entries this drive appended (for tests and diagnostics). */
  appended = 0;

  constructor(
    private readonly journal: NativeJournal,
    options: JournalSessionStoreOptions
  ) {
    this.coalesceMs = options.coalesceMs ?? 0;
    this.timers = options.timers ?? SYSTEM_TIMERS;
    this.openMessageMs = Math.max(OPEN_MESSAGE_MS, (options.streamIdleMs ?? 0) + 60_000);
    this.cut = options.cut;
    this.cutRecords = options.cutRecords;
    this.onFailure = options.onFailure;
    this.onChildSummary = options.onChildSummary;
    for (const r of options.records) {
      if (r.stream !== CLAUDE_STREAM && !r.stream.startsWith(`${CLAUDE_STREAM}/`)) continue;
      const entry = r.data as TranscriptLine | undefined;
      // An offloaded entry read without its blob (`journalRecords`, not `journal.read()`): nothing to note.
      if (!entry) continue;
      const list = this.loaded.get(r.stream) ?? [];
      list.push(entry);
      this.loaded.set(r.stream, list);
      if (entry.uuid && entry.subtype === 'compact_boundary') this.childSummaries.add(entry.uuid);
      this.note(entry);
    }
  }

  /**
   * Whether the log holds a transcript to resume: one with a message in it.
   * Lines committed before a crash may be only queue operations, and the CLI
   * refuses to resume those ("No conversation found"), every time: such a
   * session starts again as a new one, under the same id.
   */
  get hasSession(): boolean {
    return (this.loaded.get(CLAUDE_STREAM) ?? []).some((e) => (e.type === 'user' || e.type === 'assistant') && !!e.uuid);
  }

  /**
   * Whether the user message sent with this `uuid` is in the transcript (the
   * log's, or appended since): as its own user entry, in the entry it was
   * joined into, or as the `queued_command` attachment a mid-turn message
   * becomes.
   */
  hasUser(uuid: string): boolean {
    return this.users.has(uuid);
  }

  /**
   * Resolve once the user message sent with this `uuid` is in the transcript (`hasUser`): the CLI took it, as a turn's
   * own message or, mid-turn, as a `queued_command` attachment. Never rejects; it waits as long as the store lives.
   */
  whenUser(uuid: string): Promise<void> {
    if (this.users.has(uuid)) return Promise.resolve();
    return new Promise<void>((resolve) => this.userWaiters.set(uuid, [...(this.userWaiters.get(uuid) ?? []), resolve]));
  }

  /** Whether the CLI took the message of this `uuid` into a running turn: the request it makes next holds it. */
  tookIntoTurn(uuid: string): boolean {
    return this.intoTurn.has(uuid);
  }

  /** Whether a transcript holds the CLI's word that this run of a sub-agent ended (its answer, handed to who started it). */
  notified(run: string): boolean {
    return this.notifications.has(run);
  }

  /** Whether an assistant entry that made this tool call is in the transcript. */
  hasCall(toolUseId: string): boolean {
    return this.calls.has(toolUseId);
  }

  async append(key: SessionKey, entries: TranscriptLine[]): Promise<void> {
    // A cut that threw (release): nothing more is taken.
    if (this.failure) throw this.failure;
    const stream = streamOf(key);
    for (const entry of entries) {
      this.held.push({ stream, entry });
      this.appended++;
      this.note(entry);
      this.childSummary(stream, entry);
    }
    if (this.coalesceMs <= 0) this.release();
    else this.timer ??= setTimeout(() => this.releaseLater(), this.coalesceMs);
  }

  private childSummary(stream: string, entry: TranscriptLine): void {
    const child = stream.startsWith(subStream('subagents/agent-')) ? stream.slice(subStream('subagents/agent-').length) : undefined;
    if (child === undefined || entry.type !== 'system' || entry.subtype !== 'compact_boundary' || !entry.uuid || this.childSummaries.has(entry.uuid)) return;
    this.childSummaries.add(entry.uuid);
    this.onChildSummary?.(child);
  }

  /** An entry of the normalized transcript, held and committed with the lines around it. `of`: the id of the model's
   *  message its text begins in (TranscriptSink), for the cut of a value said over a message's texts (`cutRecords`). */
  message(entry: TranscriptEntry, of?: string): void {
    // A cut that threw (release): nothing more is taken.
    if (this.failure) throw this.failure;
    this.held.push({ message: entry, ...(of === undefined ? {} : { of }) });
    if (this.coalesceMs <= 0) this.release();
    else this.timer ??= setTimeout(() => this.releaseLater(), this.coalesceMs);
  }

  /** Everything appended so far is committed. */
  async flush(): Promise<void> {
    this.release();
    await this.journal.flush();
  }

  /** Hand the held entries to the journal (which group-commits them), each cut first. A cut that throws sends none of
   *  them, keeps them held, and fails this release and every later one with its error, told to `onFailure` once. */
  private release(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.failure) throw this.failure;
    const cut = this.cut;
    let ready: ({ message: TranscriptEntry } | { stream: string; entry: TranscriptLine; id: string | undefined })[];
    try {
      const held = this.cutRecords ? joinedCut(this.held, this.cutRecords) : this.held;
      ready = held.map((item) =>
        'message' in item
          ? { message: cut ? (cutBody(item.message, cut) as TranscriptEntry) : item.message }
          : { stream: item.stream, entry: cut ? (cutBody(item.entry, cut) as TranscriptLine) : item.entry, id: item.entry.uuid }
      );
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error(String(error));
      this.onFailure?.(this.failure);
      throw this.failure;
    }
    this.held = [];
    for (const item of ready) {
      if ('message' in item) this.journal.message(item.message);
      // Entries without a uuid (titles, mode markers, queue operations) are appended as they come.
      else this.journal.append(item.stream, item.entry, item.id ? { id: item.id } : {});
    }
  }

  /** The coalescing timer's release: no caller awaits it, so a failure is kept and told (`onFailure`), never thrown. */
  private releaseLater(): void {
    try {
      this.release();
    } catch {
      // Kept in `failure`; the next append, flush or barrier fails with it.
    }
  }

  /** The main transcript, or the sub-agent `child`'s, as a resume loads it: the log's lines as of the drive's start, and
   *  those `extend` added. */
  lines(child?: string): readonly TranscriptLine[] {
    return this.loaded.get(streamFor(child)) ?? [];
  }

  /**
   * A line the harness writes into the main transcript, or the sub-agent `child`'s, before the CLI loads it (a dangling call's result on a resume):
   * on the log, deduped by its `uuid` like the CLI's own, and in what `load` returns, after the lines before it.
   */
  extend(entry: TranscriptLine, child?: string): void {
    // A cut that threw (release): nothing more is taken.
    if (this.failure) throw this.failure;
    this.loaded.set(streamFor(child), [...this.lines(child), entry]);
    this.held.push({ stream: streamFor(child), entry });
    this.note(entry);
    this.release();
  }

  async load(key: SessionKey): Promise<TranscriptLine[] | null> {
    const entries = this.loaded.get(streamOf(key));
    if (!entries?.length) return null;
    if (key.subpath) return entries;
    // The CLI renders queued commands after the next prompt. When the request that would have read
    // them failed (including a turn limit), restore those words as user lines in their original positions.
    // Keep the journal and its source ids intact for placement, attachment and recovery.
    let restored: TranscriptLine[] | undefined;
    for (let i = 0; i < entries.length; i++) {
      const end = entries[i]!;
      if (end.type !== 'assistant' || end.isApiErrorMessage !== true || end.isSidechain) continue;
      for (let j = i - 1; j >= 0; j--) {
        const { attachment, ...line } = entries[j]!;
        if (line.type === 'user' || line.type === 'assistant') break;
        // CLI notes can separate the queued messages from the error. Leave them in place and keep looking.
        if (line.type !== 'attachment' || line.isMeta || line.isSidechain) continue;
        const queued = attachment as { type?: unknown; source_uuid?: unknown; prompt?: unknown; isMeta?: unknown; origin?: unknown } | undefined;
        if (queued?.type !== 'queued_command' || queued.isMeta || queued.origin || typeof queued.source_uuid !== 'string') continue;
        if (typeof queued.prompt !== 'string' && !Array.isArray(queued.prompt)) continue;
        (restored ??= entries.slice())[j] = { ...line, type: 'user', message: { role: 'user', content: queued.prompt } };
      }
    }
    return restored ?? entries;
  }

  async listSubkeys(_key: { projectKey: string; sessionId: string }): Promise<string[]> {
    return [...this.loaded.keys()].filter((s) => s !== CLAUDE_STREAM).map((s) => s.slice(CLAUDE_STREAM.length + 1));
  }

  /**
   * Wait for the assistant line and commit it before the caller runs the tool.
   * A missing line gets timeoutMs after the message ends or if no stream names it.
   */
  async barrier(toolUseId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (!this.calls.has(toolUseId)) await this.wait(toolUseId, timeoutMs, this.waiters, signal);
    await this.flush();
  }

  /** Each stream names its own calls. A new message also ends a predecessor cut off without a stop. */
  heard(m: { type: string; parent_tool_use_id?: string | null; message?: unknown; event?: unknown }): void {
    const scope = m.parent_tool_use_id ?? '';
    if (m.type === 'assistant') for (const id of toolUseIds(m as TranscriptLine)) this.callScopes.set(id, scope);
    else if (m.type !== 'stream_event') return;
    const event = (m.event as { type?: unknown } | undefined)?.type;
    for (const [id, parent] of this.callScopes) {
      if (parent !== scope) continue;
      // Detach first so the restarted wait uses the short mirror timeout.
      if (event === 'message_stop' || event === 'message_start') this.callScopes.delete(id);
      for (const restart of this.clocks.get(id) ?? []) restart();
    }
  }

  private wait(id: string, timeoutMs: number, waiters: Map<string, (() => void)[]>, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const clock = this.timers;
      const entry = waiters === this.waiters ? 'for' : 'answering';
      let timer: unknown;
      const restart = () => {
        clock.clearTimeout(timer);
        const ms = this.callScopes.has(id) ? this.openMessageMs : timeoutMs;
        timer = clock.setTimeout(() => fail(new Error(`the transcript entry ${entry} tool call ${id} did not reach the log within ${ms} ms`)), ms);
      };
      const stop = () => {
        clock.clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        const restarts = this.clocks.get(id);
        restarts?.delete(restart);
        if (!restarts?.size) this.clocks.delete(id);
      };
      const done = () => {
        stop();
        resolve();
      };
      const fail = (error: Error) => {
        stop();
        const list = waiters.get(id)?.filter((w) => w !== done) ?? [];
        if (list.length) waiters.set(id, list);
        else waiters.delete(id);
        reject(error);
      };
      const abort = () => fail(new Error(`the turn ended before the transcript entry ${entry} tool call ${id} reached the log`));
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
      waiters.set(id, [...(waiters.get(id) ?? []), done]);
      this.clocks.set(id, (this.clocks.get(id) ?? new Set()).add(restart));
      restart();
    });
  }

  private note(entry: TranscriptLine): void {
    for (const uuid of joinedUuids(entry)) this.user(uuid);
    if (entry.type === 'user' && entry.uuid) this.user(entry.uuid);
    const attachment = entry.type === 'attachment' ? (entry.attachment as { type?: unknown; source_uuid?: unknown; origin?: unknown } | undefined) : undefined;
    const run = ((entry.type === 'user' ? entry.origin : attachment?.origin) as { runId?: unknown } | undefined)?.runId;
    if (typeof run === 'string') this.notifications.add(run);
    if (attachment?.type === 'queued_command' && typeof attachment.source_uuid === 'string') {
      this.intoTurn.add(attachment.source_uuid);
      this.user(attachment.source_uuid);
    }
    for (const id of toolUseIds(entry)) {
      this.calls.add(id);
      for (const w of this.waiters.get(id) ?? []) w();
      this.waiters.delete(id);
    }
    for (const id of toolResultIds(entry)) {
      this.results.add(id);
      for (const w of this.resultWaiters.get(id) ?? []) w();
      this.resultWaiters.delete(id);
    }
  }

  private user(uuid: string): void {
    this.users.add(uuid);
    for (const w of this.userWaiters.get(uuid) ?? []) w();
    this.userWaiters.delete(uuid);
  }

  /**
   * Resolve once the user entry that answers `toolUseId` (its `tool_result`) is committed: a call the CLI answered
   * itself (a refusal) is told to the host only once the log holds the answer. Uses the same clock as `barrier`.
   */
  async resultBarrier(toolUseId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (!this.results.has(toolUseId)) await this.wait(toolUseId, timeoutMs, this.resultWaiters, signal);
    await this.flush();
  }
}
