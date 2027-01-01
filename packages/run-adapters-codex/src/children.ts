// The sub-agents Codex starts itself, each a thread of its own beside the session's. Written for AgentRun.
//
// A sub-agent's thread is kept as the main one is: its rollout mirrored line by line into the session's records and written
// back before Codex starts again, its host tool calls through the same gate and effects under the model's own call ids, its
// scripts read by a code mode of its own (code-mode.ts). This module holds what is one thread's; the harness routes to it.
//  - `codex.child` records name each thread, the session's thread it belongs to and its file. A thread is known from the
//    first thing Codex says of it, and nothing it asks is answered until its record is in the log.
//  - A restart answers the calls each thread was cut in, from the log, before Codex starts. Codex starts none of them
//    again: the main thread is told once which were cut and that it may go on with them.
//  - A forked thread's file begins with its parent's history. The calls in it are the parent's: never answered or run here.
import type { GateAnswer, GateCall, OwnCalls } from '@parcha/agentrun-kernel';
import type { RpcNotification } from './app-server.js';
import { untilLogged } from './barrier.js';
import { CallLine } from './call-line.js';
import { codeMode, type CodeModeDeps, endedTurnSince, NESTED_STREAM } from './code-mode.js';
import { CUT_CALL_TEXT, repairOutput } from './harness.js';
import type { CutSpan } from '@parcha/agentrun-kernel';
import type { Drive } from '@parcha/agentrun-kernel/kernel';
import type { DriveContext, HostTool } from './host/kernel.js';
import { type ExtrasBridge, type MachineTail, Mutex, NativeJournal, recoveryNote, type ResultBudget, resumeUnstartedCalls, type SessionMachine, stoppedCalls, toolBridges, toolKey } from './host/process.js';
import { callIdOf, endsTurn, isRolloutPath, isSessionMeta, parseLine, RolloutMirror, rolloutPathIn, rolloutStream, rolloutText, summarizeRollout, THREAD_STREAM, type ThreadRecord } from './rollout.js';
import { completedNested, NESTED_CALL, type NestedTie, parkedKey } from './scripts.js';
import { danglingCalls, itemLine, lostTokenCount, nextRolloutOrdinal, settleCall } from './transcript.js';

/** The stream naming each sub-agent's thread: a `ChildRecord`, the last one of a thread wins. */
export const CHILD_STREAM = 'codex.child';
/** The turns of sub-agents the harness stopped (`stopped`), those the main thread was told of (`told`), and the work given to
 *  one, named by the call that gave it (`given`): it begins with a turn after `last`, the thread's last one then. */
const TURN_STREAM = 'codex.child-turn';
interface TurnMark { threadId: string; turn: string; stopped?: true; told?: true; given?: { path: string; last?: string } }
/** How long a sub-agent may take to begin the work it was given, once nothing else holds the turn open. */
export const BEGIN_MS = 30_000;
/** How long a sub-agent's turn may take to end once interrupted. */
const STOP_MS = 10_000;

export interface ChildRecord {
  /** The session's thread it belongs to: a thread started in place of that one has none of it. */
  root: string;
  threadId: string;
  path: string;
  /** The thread that started it, when it is not the session's own. */
  parent?: string;
  /** Codex's name for it (`/root/tests/unit`). */
  agentPath: string;
}

export interface Child {
  readonly record: ChildRecord;
  /** Its rollout as the log holds it. */
  readonly lines: string[];
  readonly logged: Set<string>;
  readonly bridge: ExtrasBridge;
  /** Its host tool calls, one at a time, beside every other thread's. */
  readonly slot: Mutex;
  /** Its calls wait here for their lines, in the order its model made them (harness.ts Lane.entry). */
  readonly entry: CallLine;
  readonly code: ReturnType<typeof codeMode>;
  tail?: MachineTail;
  mirror?: RolloutMirror;
}

export interface ChildrenDeps {
  ctx: DriveContext;
  machine: SessionMachine;
  journal: NativeJournal;
  tools: HostTool[];
  gate?: (call: GateCall) => Promise<GateAnswer>;
  budget?: ResultBudget;
  crosses?: CutSpan;
  /** The CODEX_HOMEs a rollout's path may be under. */
  homes(): readonly string[];
  rpc: CodeModeDeps['rpc'];
  guard: CodeModeDeps['guard'];
  waitMs(): number;
  declined: string;
  deadline?: number;
  /** The main thread's rollout read into the log: what started a sub-agent is there before anything the sub-agent does. */
  main(): Promise<void>;
  /** The calls of the main thread's rollout. */
  logged(): ReadonlySet<string>;
  /** A thread's rollout can no longer be kept: the drive stops, as it does on the main one's. */
  broken(err: unknown): void;
  /** A sub-agent's turn started or ended. */
  changed(): void;
  /** The code-mode host did not run a sub-agent's script (`silent`: it went quiet on it): the session's turn fails, as for
   *  one of the main thread's. */
  hostFailed(text: string, silent?: boolean): void;
  /** The host's record of a script, as the sub-agent's own. */
  ownCalls?: OwnCalls;
  /** A search the provider ran for the sub-agent `conversation` (Codex's `webSearch` item): kept at once, and its call
   *  and row written by what this returns. */
  searched(item: Record<string, any>, conversation: string): () => Promise<void>;
  log(message: string, fields?: Record<string, unknown>): void;
}

/** What a sub-agent is called on the host's record: Codex's path for it, less the main thread's part. */
const titleOf = (agentPath: string) => agentPath.replace(/^\/root\//, '');

/** The call a rollout line records, when it leaves a sub-agent a message and gives it no work. */
function messageCall(raw: string): string | undefined {
  const line = raw.includes('"send_message"') ? parseLine(raw) : undefined;
  return line?.type === 'response_item' && line.payload?.type === 'function_call' && line.payload.name === 'send_message' ? String(line.payload.call_id) : undefined;
}

/** The answer or the task from one agent to another a rollout line records as read, by their paths. Not a message an agent
 *  left while it works (Codex heads that one `MESSAGE`): it answers nothing. */
function messageIn(raw: string): { from: string; to: string; at: string } | undefined {
  const line = raw.includes('agent_message') ? parseLine(raw) : undefined;
  if (line?.type !== 'response_item' || line.payload?.type !== 'agent_message') return undefined;
  if (/^Message Type: MESSAGE\n/.test(String((line.payload.content as { text?: string }[] | undefined)?.[0]?.text ?? ''))) return undefined;
  return { from: String(line.payload.author), to: String(line.payload.recipient), at: line.timestamp ?? '' };
}

/** The last turn a rollout holds: its id, and how it ended, if it did. */
function lastTurn(lines: readonly string[], not?: ReadonlySet<string>): { id: string; start: number; ended?: 'completed' | 'aborted'; at: string } | undefined {
  for (let i = lines.length - 1, ended: 'completed' | 'aborted' | undefined, at = ''; i >= 0; i--) {
    const line = parseLine(lines[i]!);
    if (line?.type !== 'event_msg') continue;
    const type = line.payload?.type;
    if (!ended && (type === 'task_complete' || type === 'turn_aborted')) {
      ended = type === 'task_complete' ? 'completed' : 'aborted';
      at = line.timestamp ?? '';
    } else if (type === 'task_started') {
      const id = String(line.payload?.turn_id ?? i);
      return not?.has(id) ? undefined : { id, start: i, ...(ended ? { ended } : {}), at };
    }
  }
  return undefined;
}

/** How each line that tells the main thread of its sub-agents (tell) begins. */
const NOTICE = 'These sub-agents ';
/** Whether the main thread was told of its sub-agents (tell) and no turn has begun since: a session lost right after it. */
function noticeUnread(lines: readonly string[]): boolean {
  for (let i = lines.length - 1; i >= 0; i--) {
    const { type, payload } = parseLine(lines[i]!) ?? {};
    if (type === 'event_msg' && payload?.type === 'task_started') return false;
    if (type === 'response_item' && payload?.type === 'message' && payload.role === 'developer' && String((payload.content as { text?: string }[] | undefined)?.[0]?.text ?? '').startsWith(NOTICE)) return true;
  }
  return false;
}

/** The turns `lines` hold. A sub-agent started with its parent's history has the parent's in its own file, first. */
const turnsIn = (lines: readonly string[]) => new Set(lines.flatMap((raw) => {
  const line = raw.includes('"task_started"') ? parseLine(raw) : undefined;
  return line?.type === 'event_msg' && line.payload?.type === 'task_started' ? [String(line.payload.turn_id)] : [];
}));

/** When each sub-agent was last interrupted by the thread that gave it work, as the threads' `rollouts` hold it. */
const interruptions = (rollouts: readonly (readonly string[])[]) => new Map(rollouts.flat().flatMap((raw) => {
  const line = raw.includes('"interrupted"') ? parseLine(raw) : undefined;
  const item = line?.type === 'event_msg' && line.payload?.type === 'item_completed' ? (line.payload.item as { type?: string; kind?: string; agent_thread_id?: string } | undefined) : undefined;
  return item?.type === 'SubAgentActivity' && item.kind === 'interrupted' && item.agent_thread_id ? [[item.agent_thread_id, line!.timestamp ?? ''] as const] : [];
}).sort(([, a], [, b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** When the last turn `lines` hold began. */
const lastBegan = (lines: readonly string[]) => lines.reduce((at, raw) => {
  const line = raw.includes('"task_started"') ? parseLine(raw) : undefined;
  return line?.type === 'event_msg' && line.payload?.type === 'task_started' ? (line.timestamp ?? at) : at;
}, '');

/** Whether `lines`, the thread's that gave the sub-agent `agentPath` work, hold a call of its to interrupt it at `since` or later. */
const interruptCalled = (lines: readonly string[], { threadId, agentPath }: ChildRecord, since: string) => lines.some((raw) => {
  const line = raw.includes('"interrupt_agent"') ? parseLine(raw) : undefined;
  if (line?.type !== 'response_item' || line.payload?.type !== 'function_call' || line.payload.name !== 'interrupt_agent' || (line.timestamp ?? '') < since) return false;
  const target = /"target"\s*:\s*"([^"]+)"/.exec(String(line.payload.arguments))?.[1];
  return target !== undefined && (target === threadId || `/${agentPath}`.endsWith(`/${target}`));
});

/** The ids of a sub-agent's turns that were stopped, and of their calls: each turn another came after that did not complete,
 *  and its last one when `last` or when it ended as aborted (its parent's word on that may not have reached the log). A turn whose
 *  call waits for an approval has no such end: the drive that parks it ends Codex before it can write one. The log may lack
 *  the outputs of a stopped turn's calls. */
function stoppedTurnsCalls(lines: readonly string[], last: boolean): Set<string> {
  const stopped = new Set<string>();
  let ids: string[] = [];
  let completed = false;
  let aborted = false;
  for (const raw of lines) {
    const id = callIdOf(raw);
    if (id) ids.push(id);
    const line = raw.includes('"task_started"') || raw.includes('"task_complete"') || raw.includes('"turn_aborted"') ? parseLine(raw) : undefined;
    if (line?.type !== 'event_msg') continue;
    if (line.payload?.type === 'task_complete') completed = true;
    else if (line.payload?.type === 'turn_aborted') aborted = true;
    else if (line.payload?.type === 'task_started') {
      if (!completed) for (const one of ids) stopped.add(one);
      [ids, completed, aborted] = [[String(line.payload.turn_id)], false, false];
    }
  }
  if (last || aborted) for (const one of ids) stopped.add(one);
  return stopped;
}

/** `ctx` for the sub-agent `id`: its live events say whose they are. */
export const childContext = (ctx: DriveContext, id: string): DriveContext => Object.create(ctx, { live: { value: (event: object) => ctx.live({ ...event, conversation: id }) } });

export class Children {
  private readonly all = new Map<string, Promise<Child>>();
  private readonly known = new Map<string, Child>();
  /** Each thread's turn that runs now. */
  private readonly turns = new Map<string, string>();
  /** The work given to a thread that has not begun it: and by which calls. Codex says so in the turn of the
   *  thread that gave it, before the sub-agent's own turn starts. */
  private readonly given = new Map<string, { calls: Set<string>; path: string }>();
  /** The calls that only leave a message: no turn starts for one. */
  private readonly messages = new Set<string>();
  /** The threads whose work was given up on before it began: a turn of theirs that starts after all is stopped. */
  private readonly dropped = new Set<string>();
  /** The turns that were interrupted: a call of one still waiting to run is not run. */
  private readonly interrupted = new Set<string>();
  /** What Codex says a thread was started by, and on: said in the thread's events. */
  private readonly facts = new Map<string, { callId?: string; model?: string; effort?: string }>();
  /** Each thread's events, in order, once the thread is known. */
  private readonly said = new Map<string, Promise<void>>();
  private root = '';
  /** The threads whose turn ended and whose parent has not read its answer yet: Codex wakes the parent for it. */
  private readonly unread = new Map<string, number>();
  /** The threads whose running turn took such an answer: Codex writes that down before it asks the model with it. */
  private readonly reading = new Set<string>();

  constructor(private readonly deps: ChildrenDeps) {}

  /** Whether a sub-agent works now, or is about to: its turn runs, or it was given work it has not begun. */
  get running(): boolean {
    return this.turns.size + this.given.size > 0;
  }

  /** The sub-agents given work they have not begun, while no turn of any runs. */
  get unbegun(): string[] {
    return this.turns.size > 0 ? [] : [...this.given.values()].map((one) => one.path);
  }

  /** Every sub-agent's thread, and whether its turn runs now. */
  threads(): Map<string, boolean> {
    return new Map([...this.known.keys(), ...this.facts.keys(), ...this.turns.keys()].map((id) => [id, this.turns.has(id) || this.given.has(id)]));
  }

  /** Whether a sub-agent's answer still waits for its parent to read it, or the turn that reads it has not ended. */
  get waking(): boolean {
    return this.unread.size + this.reading.size > 0;
  }

  /** No answer is waited for any more: Codex woke nobody for those still unread. */
  unwoken(): void {
    this.unread.clear();
  }

  /** A line of the rollout of `thread`: a sub-agent's message it now has, or the end of its turn. */
  readLine(line: string, thread = this.root): void {
    if (this.reading.has(thread) && endsTurn(line)) this.reading.delete(thread);
    const left = messageCall(line);
    if (left !== undefined) {
      this.messages.add(left);
      for (const id of this.given.keys()) this.nothing(id, left);
    }
    if (this.unread.size === 0) return;
    const message = messageIn(line);
    for (const [id, answers] of message ? this.unread : []) {
      const path = this.known.get(id)?.record.agentPath;
      if (path !== message!.from || message!.to !== path.slice(0, path.lastIndexOf('/'))) continue;
      // One message is one answer: the line of an earlier one may be read only after the sub-agent's next turn has ended.
      if (answers > 1) this.unread.set(id, answers - 1);
      else this.unread.delete(id);
      this.reading.add(thread);
    }
  }

  setRoot(threadId: string): void {
    this.root = threadId;
  }

  /** The thread a message of app-server's is about, when it is a sub-agent's. */
  of(params: Record<string, any> | undefined): string | undefined {
    const id = params?.threadId ?? params?.conversationId ?? params?.thread?.id;
    return typeof id === 'string' && id !== '' && this.root !== '' && id !== this.root ? id : undefined;
  }

  private make(record: ChildRecord, lines: string[]): Child {
    const { deps } = this;
    const id = record.threadId;
    // Its calls carry whose they are, to the gate and on the live events.
    const ctx = childContext(deps.ctx, id);
    const bridge = toolBridges(ctx, deps.tools, {
      beforeNever: () => deps.journal.flush(),
      ...(deps.gate ? { gate: async (call: GateCall) => {
        const turn = this.turns.get(id);
        const answer = await deps.gate!({ ...call, conversation: id });
        // Interrupted while the gate looked at it.
        return answer === 'allow' && this.cut(turn) ? { deny: CUT_CALL_TEXT } : answer;
      } } : {}),
      ...(deps.budget ? { budget: deps.budget } : {}),
      ...(deps.crosses ? { crosses: deps.crosses } : {}),
      outsideTurn: (callId) => NESTED_CALL.test(callId),
    }).fan;
    const logged = new Set(lines.flatMap((line) => callIdOf(line) ?? []));
    // A script or a call in the history it was started with is its parent's: its row and its end are the parent's to say.
    const inherited = (exec: string) => (record.parent === undefined ? deps.logged() : this.known.get(record.parent)?.logged)?.has(exec) ?? false;
    const own = deps.ownCalls;
    const child: Child = {
      record,
      lines,
      logged,
      bridge,
      slot: new Mutex(),
      entry: new CallLine((name, callId) => Boolean(bridge.get(name)) && !inherited(callId), AbortSignal.any([ctx.signal, deps.machine.signal])),
      code: codeMode({
        ctx,
        machine: deps.machine.thread!(id),
        // Which script made a call is read thread by thread.
        journal: { append: (stream, data) => void deps.journal.append(`${stream}:${id}`, data), flush: () => deps.journal.flush(), read: (stream) => deps.journal.read(`${stream}:${id}`), records: (stream) => deps.journal.records(`${stream}:${id}`) },
        logged,
        synced: () => this.saved(),
        bridge,
        log: deps.log,
        lines,
        rpc: deps.rpc,
        guard: deps.guard,
        threadId: () => id,
        ...(deps.gate ? { gated: true } : {}),
        waitMs: deps.waitMs,
        declined: deps.declined,
        budget: { ...deps.budget, ...(deps.crosses ? { crosses: deps.crosses } : {}) },
        ...(deps.deadline === undefined ? {} : { deadline: deps.deadline }),
        ...(own ? { ownCalls: {
          opened: async (exec, name, input) => (inherited(exec) ? undefined : own.opened(exec, name, input, id)),
          nestedIn: (callId, exec) => own.nestedIn(callId, exec),
          ended: async (exec, output, failed) => (inherited(exec) ? undefined : own.ended(exec, output, failed)),
        } } : {}),
        // What Codex writes for a script whose sub-agent was interrupted is the stop's, not the host's. An inherited one
        // was answered by its parent (a restart's answer to one has no status either).
        hostFailed: (text, exec, silent) => {
          if (!text.includes(': aborted by user') && !inherited(exec!)) deps.hostFailed(text, silent);
        },
        // Its rollout may open with a script of its parent's, whose end it never holds: Codex's own bound on a quiet host serves.
        timed: false,
      }),
    };
    return child;
  }

  /** The sub-agents the log holds for the session's thread `root`, their unanswered calls answered (`settle`) or left for
   *  the drive that takes the turn. True: calls were left. */
  async restore(root: string, settle: boolean, parentLines: readonly string[]): Promise<boolean> {
    const { ctx, journal } = this.deps;
    this.root = root;
    for await (const { record, lines } of childLogs(journal, root)) {
      const child = this.make(record, lines);
      this.known.set(record.threadId, child);
      this.all.set(record.threadId, Promise.resolve(child));
    }
    let left = false;
    const since = recoveryNote(ctx.state())?.turn.since;
    const interrupted = interruptions([parentLines, ...[...this.known.values()].map((child) => child.lines)]);
    for (const child of this.known.values()) {
      const { record, lines } = child;
      const inherited = new Set((record.parent === undefined ? parentLines : (this.known.get(record.parent)?.lines ?? [])).flatMap((line) => callIdOf(line) ?? []));
      const own = <T extends { callId: string }>(calls: readonly T[]) => calls.filter((call) => !inherited.has(call.callId));
      if (!settle) {
        left ||= own(danglingCalls(lines)).length > 0;
        continue;
      }
      nextRolloutOrdinal(lines);
      const keep = async (line: string) => {
        lines.push(line);
        // It is followed from after this line: a script it ends is read as ended here.
        child.code.readLine(line);
        journal.append(rolloutStream(record.threadId), line);
        await journal.flush();
      };
      // The calls of its turns that were stopped, by the thread that gave it work or before it had new work, whose ends the log
      // lacks: they are answered as a person's stop answers them, and none is run.
      const stopped = stoppedTurnsCalls(lines, (interrupted.get(record.threadId) ?? '') > lastBegan(lines));
      for (const id of inherited) stopped.delete(id);
      for (const { call, outcome } of stoppedCalls(ctx, own(danglingCalls(lines)).filter((one) => stopped.has(one.callId)))) await keep(settleCall(lines, call.callId, outcome).at(-1)!);
      await resumeUnstartedCalls(ctx, child.bridge, own(danglingCalls(lines)), async (call, outcome) => keep(settleCall(lines, call.callId, outcome).at(-1)!));
      const open = own(summarizeRollout(lines).dangling);
      for (const over of [true, false]) {
        const dangling = open.filter((call) => stopped.has(call.callId) === over);
        if (dangling.length === 0) continue;
        const items: Record<string, unknown>[] = dangling.map((call) => ({ type: 'function_call_output', call_id: call.callId, output: repairOutput(ctx.state(), call, this.deps.crosses) }));
        await child.code.recoverItems(items, dangling, lines, since ?? endedTurnSince(ctx.state()), since !== undefined && !over, stopped);
        for (const item of items) await keep(itemLine(lines, item));
      }
      const count = lostTokenCount(lines);
      if (count) await keep(count);
      if (since !== undefined) await child.code.arm(since);
    }
    return left;
  }

  /** The restored rollouts, as files of CODEX_HOME. */
  files(): { path: string; bytes: Uint8Array }[] {
    return [...this.known.values()].map(({ record, lines }) => ({ path: record.path, bytes: new TextEncoder().encode(rolloutText(lines)) }));
  }

  /** Follow the restored rollouts from where they were written to. */
  async follow(): Promise<void> {
    for (const child of this.known.values()) await this.tail(child, new TextEncoder().encode(rolloutText(child.lines)).length);
  }

  private async tail(child: Child, offset: number): Promise<void> {
    child.tail = await this.deps.machine.tail('codex-home', child.record.path, { offset, thread: child.record.threadId });
  }

  /** The sub-agent of thread `id`, its record in the log. */
  get(id: string): Promise<Child> {
    let child = this.all.get(id);
    if (!child) {
      child = this.learn(id);
      this.all.set(id, child);
      child.catch((err) => {
        if (!this.deps.ctx.signal.aborted) this.deps.broken(err);
      });
    }
    return child;
  }

  private async learn(id: string): Promise<Child> {
    const { deps } = this;
    const { thread } = (await deps.guard(deps.rpc().request('thread/read', { threadId: id }))) as { thread?: Record<string, any> };
    const parent = String(thread?.parentThreadId ?? '');
    const agentPath = String(thread?.source?.subAgent?.thread_spawn?.agent_path ?? '');
    if (!parent || !agentPath) throw new Error('agentrun-harness-codex: a thread Codex started is no sub-agent of the session');
    // Its parent first: every sub-agent of the session hangs from the session's own thread.
    if (parent !== this.root) await this.get(parent);
    const facts = this.facts.get(id);
    this.facts.set(id, { ...facts, ...(facts?.model === undefined && typeof thread?.model === 'string' ? { model: thread.model } : {}) });
    const record: ChildRecord = { root: this.root, threadId: id, path: rolloutPathIn(deps.homes(), String(thread?.path ?? ''), id), ...(parent === this.root ? {} : { parent }), agentPath };
    deps.journal.append(CHILD_STREAM, record);
    const child = this.make(record, []);
    await this.tail(child, 0);
    this.known.set(id, child);
    await this.saved();
    await deps.journal.flush();
    return child;
  }

  /** `work` of a thread, after everything said of it before. */
  private after(id: string, work: (child: Child) => unknown): Promise<void> {
    const next = (this.said.get(id) ?? Promise.resolve()).then(async () => void (await work(await this.get(id)))).catch(() => {});
    this.said.set(id, next);
    return next;
  }

  private say(id: string, event: (child: Child) => object): Promise<void> {
    return this.after(id, (child) => this.deps.ctx.live(event(child)));
  }

  private sayState(id: string, state: 'running' | 'idle' | 'unknown', failed?: boolean): void {
    void this.say(id, ({ record }) => ({ type: 'child', id, ...(record.parent ? { parent: record.parent } : {}), title: titleOf(record.agentPath), ...this.facts.get(id), state, ...(failed === undefined ? {} : { failed }) }));
  }

  /** Everything said of the sub-agents so far is on the live events. */
  async settled(): Promise<void> {
    await Promise.all(this.said.values());
  }

  /** A thread was given work, as the call `item` says. One whose turn runs takes it in that turn: it is not waited for, and
   *  is marked all the same until that turn is in the log, as its start can be heard of before the call. */
  private give(item: Record<string, any>): void {
    const id: string = item.agentThreadId;
    const call = String(item.id);
    if (this.messages.has(call) || this.given.get(id)?.calls.has(call)) return;
    const path = String(item.agentPath ?? '');
    const last = lastTurn(this.known.get(id)?.lines ?? [])?.id;
    const running = this.turns.get(id);
    if (running !== undefined && running === last) return;
    if (running === undefined) {
      this.dropped.delete(id);
      // More said to one that has not begun adds to what it was given: a message then takes none of its work away.
      const one = this.given.get(id) ?? { calls: new Set<string>(), path };
      this.given.set(id, { calls: one.calls.add(call), path });
    }
    this.deps.journal.append(TURN_STREAM, { threadId: id, turn: call, given: { path, ...(last === undefined ? {} : { last }) } } satisfies TurnMark);
    // Whether the call gives work or only leaves a message is in its own line: read now, so none is waited for.
    if (item.kind === 'interacted') void this.saved().catch(() => {});
  }

  /** Nothing is to begin of what a thread was given, by `call` or by any: a restart tells of none of it. */
  private nothing(id: string, call?: string): void {
    const calls = this.given.get(id)?.calls;
    if (!calls || (call !== undefined && !calls.has(call))) return;
    for (const one of call === undefined ? calls : [call]) {
      calls.delete(one);
      this.deps.journal.append(TURN_STREAM, { threadId: id, turn: one, told: true } satisfies TurnMark);
    }
    if (calls.size > 0) return;
    this.given.delete(id);
    this.deps.changed();
  }

  /** What any thread's notification says of a sub-agent it started. */
  started(n: RpcNotification): void {
    const item = n.params?.item;
    if (n.method === 'item/started' && item?.type === 'subAgentActivity' && typeof item.agentThreadId === 'string') {
      if (item.kind === 'started' || item.kind === 'interacted') this.give(item);
      else if (item.kind === 'interrupted') this.nothing(item.agentThreadId);
    }
    if (item?.type !== 'subAgentActivity' || item.kind !== 'started' || typeof item.agentThreadId !== 'string' || this.facts.get(item.agentThreadId)?.callId !== undefined) return;
    const id = item.agentThreadId;
    this.facts.set(id, { callId: String(item.id), ...(item.model ? { model: String(item.model) } : {}), ...(item.reasoningEffort ? { effort: String(item.reasoningEffort) } : {}) });
    this.sayState(id, this.turns.has(id) || !this.known.has(id) ? 'running' : 'idle');
  }

  /** A notification of thread `id`'s own. */
  note(id: string, n: RpcNotification): void {
    const p = n.params ?? {};
    // A script's row waits for the thread's own words before it (code-mode.ts note), in the order they go out.
    if (n.method === 'turn/completed' || p.item?.type === 'agentMessage') void this.after(id, (child) => child.code.note(n));
    if (n.method === 'turn/started') {
      this.turns.set(id, String(p.turn?.id ?? ''));
      this.given.delete(id);
      if (this.dropped.delete(id)) void this.interrupt(id, String(p.turn?.id ?? '')).catch(() => {});
      this.sayState(id, 'running');
      this.deps.changed();
    } else if (n.method === 'turn/completed') {
      void this.after(id, async (child) => {
        await this.synced(child);
        child.mirror?.flush();
      });
      this.turns.delete(id);
      this.given.delete(id);
      // An interrupted one has no answer, and wakes nothing.
      if (p.turn?.status === 'interrupted') {
        this.interrupted.add(String(p.turn.id));
        // Its calls end in the log now (Codex wrote them as aborted): a restart runs none of them. A read that fails has
        // stopped the drive already (synced).
        void this.saved().then(() => this.deps.journal.flush()).catch(() => {});
      } else this.unread.set(id, (this.unread.get(id) ?? 0) + 1);
      this.sayState(id, 'idle', p.turn?.status !== 'completed');
      this.deps.changed();
    } else if (n.method === 'item/agentMessage/delta' && typeof p.delta === 'string') void this.say(id, () => ({ type: 'text', delta: p.delta, conversation: id }));
    else if (n.method === 'item/completed' && p.item?.type === 'agentMessage') void this.say(id, () => ({ type: 'text_end', conversation: id }));
    else if (n.method === 'item/completed' && p.item?.type === 'webSearch' && p.item.id) void this.after(id, this.deps.searched(p.item, id));
    this.started(n);
  }

  /** Whether a sub-agent's turn was interrupted. */
  cut(turn: unknown): boolean {
    return this.interrupted.has(String(turn));
  }

  /** The thread's calls wait here until it is known and what it said before them is out. */
  async ready(id: string): Promise<Child> {
    const child = await this.get(id);
    await this.said.get(id);
    return child;
  }

  /** A call's own line is in the log, flushed (the main thread's barrier, on this thread's rollout). */
  async barrier(child: Child, callId: string): Promise<boolean> {
    const look = async () => {
      await this.saved();
      return child.logged.has(callId) || undefined;
    };
    if (!(await untilLogged(look, this.deps.waitMs(), this.deps.machine.signal))) return false;
    await this.deps.journal.flush();
    return true;
  }

  /** What Codex wrote to every thread's rollout since the last read, into the journal. */
  mirror(): void {
    for (const child of this.known.values()) this.read(child);
  }

  private read(child: Child): void {
    if (!child.tail) return;
    child.mirror ??= new RolloutMirror((line) => {
      child.lines.push(line);
      this.readLine(line, child.record.threadId);
      this.deps.journal.append(rolloutStream(child.record.threadId), line);
      const callId = callIdOf(line);
      if (callId) child.logged.add(callId);
      child.entry.wrote(line);
    });
    child.mirror.push(child.tail.read());
  }

  flushPending(): void {
    for (const child of this.known.values()) child.mirror?.flush();
  }

  private async synced(child: Child): Promise<void> {
    try {
      await child.tail?.sync();
      this.read(child);
    } catch (err) {
      if (!this.deps.machine.signal.aborted) this.deps.broken(err);
      throw err;
    }
  }

  /** Every thread's rollout read into the log, the main one's first: a sub-agent's call goes in only with what led to it. */
  private async saved(): Promise<void> {
    await this.deps.main();
    await this.syncAll();
  }

  async syncAll(): Promise<void> {
    for (const child of this.known.values()) await this.synced(child);
  }

  /** The rollout streams of the sub-agents. */
  streams(): string[] {
    return [...this.known.keys()].map(rolloutStream);
  }

  private async interrupt(threadId: string, turnId: string): Promise<void> {
    const { deps } = this;
    deps.journal.append(TURN_STREAM, { threadId, turn: turnId, stopped: true } satisfies TurnMark);
    await deps.guard(deps.rpc().request('turn/interrupt', { threadId, turnId })).catch((err) => {
      if (deps.ctx.signal.aborted || deps.machine.signal.aborted) throw err;
      deps.log('codex: a sub-agent could not be interrupted', { error: String((err as Error)?.message ?? err).slice(0, 200) });
    });
  }

  /** Interrupt every sub-agent's turn that runs and wait for its end: nothing of theirs runs, or asks the model, after. */
  async stop(): Promise<void> {
    const { deps } = this;
    const until = Date.now() + STOP_MS;
    const asked = new Set<string>();
    // One that has not begun its work has no turn to interrupt yet: it is, should it start after all.
    for (const id of this.given.keys()) {
      this.dropped.add(id);
      this.sayState(id, 'idle', true);
    }
    this.given.clear();
    while (this.turns.size > 0) {
      for (const [threadId, turnId] of this.turns) {
        if (asked.has(turnId)) continue;
        asked.add(turnId);
        await this.interrupt(threadId, turnId);
      }
      if (Date.now() >= until) throw new Error('agentrun-harness-codex: a sub-agent went on past its turn and could not be stopped');
      await deps.guard(new Promise((resolve) => setTimeout(resolve, 50)));
    }
  }

  notice(): ChildNotice {
    return new ChildNotice(this.deps, this.root, this.known, { cutOff: (id) => this.sayState(id, 'unknown') });
  }

  /** The session's turn is over: no script's row waits for its thread's words any longer. */
  wordsOver(): void {
    for (const child of this.known.values()) child.code.wordsOver();
  }

  async waitForEnds(): Promise<void> {
    await Promise.all([...this.known.values()].map((child) => child.code.waitForEnds()));
  }

  /** The session's turn ended: what a restart armed was for it alone. */
  turnEnded(): void {
    for (const child of this.known.values()) child.code.turnEnded();
  }

  /** No sub-agent's file is read from here on: what the log holds of each is what its next runner goes on from. */
  close(): void {
    for (const child of this.known.values()) {
      child.tail?.close();
      child.tail = undefined;
    }
  }
}

type ChildLog = Pick<Child, 'record' | 'lines'>;

async function* childLogs(journal: NativeJournal, root: string): AsyncGenerator<ChildLog> {
  const records = new Map(journal.records<ChildRecord>(CHILD_STREAM).filter((r) => r.data.root === root).map((r) => [r.data.threadId, r.data] as const));
  for (const record of records.values()) {
    const lines = (await journal.read<string>(rolloutStream(record.threadId))).map((r) => r.data);
    // One whose first line never reached the log did nothing the log holds: Codex has no thread to go on with.
    if (!isSessionMeta(lines[0]) || !isRolloutPath(record.path, record.threadId)) continue;
    yield { record, lines };
  }
}

type NoticeDeps = Pick<ChildrenDeps, 'ctx' | 'journal' | 'guard' | 'rpc'>;

const CUT_OUTCOME = 'interrupted and may have taken effect';
/** A tool's name comes from the log, where a model may have written any text as one: only a plain name goes into the note. */
const PLAIN_NAME = /^[A-Za-z0-9.:_-]{1,64}$/;

/** The same accounting with or without live children. Only a live session can offer to continue their work. */
export class ChildNotice {
  constructor(
    private readonly deps: NoticeDeps,
    private readonly root: string,
    private readonly known: ReadonlyMap<string, ChildLog>,
    private readonly live?: { cutOff(id: string): void },
  ) {}

  /** With sub-agents off, read only the log. No child files, tool bridges or call recovery. */
  static async fromLog(deps: NoticeDeps, root: string): Promise<ChildNotice | undefined> {
    if (!deps.journal.length(CHILD_STREAM) && !deps.journal.length(TURN_STREAM)) return undefined;
    const known = new Map<string, ChildLog>();
    for await (const child of childLogs(deps.journal, root)) known.set(child.record.threadId, child);
    return new ChildNotice(deps, root, known);
  }

  /** Only names and outcomes belong in a developer message. A script's host calls are tied to its exec in the child's journal. */
  private async outcomes(children: ChildLog[]): Promise<string[]> {
    const { ctx, journal } = this.deps;
    const effects = ctx.state().effects;
    const out = new Map<string, number>();
    for (const { record, lines } of children) {
      const turn = lastTurn(lines)!;
      const own = lines.slice(turn.start);
      const { calls } = summarizeRollout(own);
      const finished = completedNested(own);
      const report = (id: string, name: string, answered = false) => {
        const effect = effects.get(toolKey(id));
        const outcome = effects.has(parkedKey(id)) ? CUT_OUTCOME
          : effect?.status === 'completed' ? 'completed'
          : effect?.status === 'failed' && !effect.error?.interrupted ? 'failed'
          // A refused call leaves no effect, only its answer.
          : !effect && answered ? 'answered, but it may have been refused or have failed; its result is not here'
          : CUT_OUTCOME;
        const line = `${record.agentPath} — ${PLAIN_NAME.test(name) ? name : 'a tool'}: ${outcome}`;
        out.set(line, (out.get(line) ?? 0) + 1);
      };
      const scripts = new Set(calls.filter((c) => c.name === 'exec' && c.type === 'custom_tool_call').map((c) => c.callId));
      const nested = await journal.read<NestedTie & { turn?: string; tool?: string }>(`${NESTED_STREAM}:${record.threadId}`);
      const covered = new Set<string>();
      for (const { data } of nested) {
        if (data.exec === null ? data.turn !== turn.id : !scripts.has(data.exec)) continue;
        const name = data.tool ?? effects.get(toolKey(data.callId))?.name.replace(/^tool\./, '');
        if (!name) continue;
        report(data.callId, name, finished.has(data.callId));
        if (data.exec) covered.add(data.exec);
      }
      // For a script with host calls, report those calls instead of the wrapper's output (which may only be a yield).
      for (const call of calls) if (!covered.has(call.callId)) report(call.callId, call.name, call.answered);
    }
    // Equal ones share a line, so a long turn makes no long note.
    return [...out].map(([line, n]) => (n === 1 ? `${line}.` : `${line} (${n} calls).`));
  }

  /** The sub-agents' last turns that ended with the session and not by themselves, those interrupted with nothing of that in
   *  the log of the thread that gave them work, and those whose answer the main thread has not read: what it is told once. */
  private async owed(rootLines: readonly string[]): Promise<{ cut: ChildLog[]; unread: ChildLog[]; idle: string[]; lost: string[]; turns: Map<string, string> }> {
    const marks = (await this.deps.journal.read<TurnMark>(TURN_STREAM)).map((r) => r.data);
    const marked = (kind: 'stopped' | 'told', threadId: string, turn: string) => marks.some((m) => m[kind] && m.threadId === threadId && m.turn === turn);
    // When the main thread last read a message of each.
    const heard = new Map<string, string>();
    for (const raw of rootLines) {
      const message = messageIn(raw);
      if (message) heard.set(message.from, message.at);
    }
    const out = { cut: [] as ChildLog[], unread: [] as ChildLog[], idle: [] as string[], lost: [] as string[], turns: new Map<string, string>() };
    const ofRoot = turnsIn(rootLines);
    const inherited = (child: ChildLog) => {
      const parent = child.record.parent === undefined ? undefined : this.known.get(child.record.parent);
      return parent ? turnsIn(parent.lines) : ofRoot;
    };
    // The calls that only left a message, whether or not that was marked before the session was lost.
    const messages = new Set([rootLines, ...[...this.known.values()].map((child) => child.lines)].flatMap((lines) => lines.flatMap((raw) => messageCall(raw) ?? [])));
    // Work given last to each that the log holds no start of: the thread has no turn of its own after the one it had then.
    // Its model may have been asked by then; none of its calls ran, as each waits for its line in the log (barrier).
    for (const { threadId, turn, given } of new Map(marks.filter((m) => m.given && !messages.has(m.turn)).map((m) => [m.threadId, m])).values()) {
      const child = this.known.get(threadId);
      const theirs = child ? inherited(child) : ofRoot;
      const last = given!.last !== undefined && theirs.has(given!.last) ? undefined : given!.last;
      if (marked('told', threadId, turn) || lastTurn(child?.lines ?? [], theirs)?.id !== last) continue;
      // Codex has no thread to go on with for one whose rollout never reached the log.
      (child ? out.idle : out.lost).push(given!.path);
      out.turns.set(threadId, turn);
    }
    const interrupted = interruptions([rootLines, ...[...this.known.values()].map((child) => child.lines)]);
    // Codex's word of the interrupt, or the call for it (a restart answers that one itself), tells the thread that gave the work.
    const unheard = ({ record, lines }: ChildLog) => {
      const began = lastBegan(lines);
      return (interrupted.get(record.threadId) ?? '') < began && !interruptCalled(record.parent === undefined ? rootLines : (this.known.get(record.parent)?.lines ?? []), record, began);
    };
    for (const child of this.known.values()) {
      const { threadId, parent, agentPath } = child.record;
      const turn = lastTurn(child.lines, inherited(child));
      if (!turn || out.turns.has(threadId) || marked('told', threadId, turn.id)) continue;
      if (!turn.ended || marked('stopped', threadId, turn.id) || (turn.ended === 'aborted' && unheard(child))) out.cut.push(child);
      else if (turn.ended === 'completed' && parent === undefined && (heard.get(agentPath) ?? '') < turn.at) out.unread.push(child);
      else continue;
      out.turns.set(threadId, turn.id);
    }
    return out;
  }

  /** Whether the main thread is to be told of a sub-agent's turn (tell). */
  async owes(rootLines: readonly string[]): Promise<boolean> {
    return noticeUnread(rootLines) || (await this.owed(rootLines)).turns.size > 0;
  }

  /** Tell the main thread, once, which sub-agents were cut off and which finished unread. */
  async tell(rootLines: readonly string[], synced: () => Promise<void>): Promise<void> {
    const { deps } = this;
    const { cut, unread, idle, lost, turns } = await this.owed(rootLines);
    for (const child of cut) this.live?.cutOff(child.record.threadId);
    if (turns.size === 0) return;
    const names = (children: ChildLog[]) => children.map((child) => child.record.agentPath).join(', ');
    const text = this.live ? [
      ...(cut.length ? [`${NOTICE}were interrupted before they finished, and are not running now: ${names(cut)}. Each keeps its conversation, with the outcome of every call it had made.`] : []),
      ...(unread.length ? [`${NOTICE}finished, and their last answer did not reach you: ${names(unread)}.`] : []),
      ...(idle.length ? [`${NOTICE}are not running now, and nothing is kept of the work you last gave them: ${idle.join(', ')}. It may have run in part.`] : []),
      ...(cut.length + unread.length + idle.length ? ['To go on with one, or to ask for its answer, send it a followup_task by that name; do not spawn it again.'] : []),
      ...(lost.length ? [`${NOTICE}are not running now, and there is nothing of them to go on with: ${lost.join(', ')}. Their work may have run in part. Spawn one again if it is still needed.`] : []),
    ].join('\n') : [
      ...(cut.length ? [`${NOTICE}were interrupted before they finished: ${names(cut)}.`] : []),
      ...(unread.length ? [`${NOTICE}finished, and their last answer did not reach you: ${names(unread)}.`] : []),
      ...(idle.length + lost.length ? [`${NOTICE}did not report back: ${[...idle, ...lost].join(', ')}. Their work may have run in part.`] : []),
      'Sub-agents cannot be continued here.',
      ...await this.outcomes([...cut, ...unread]),
      'Check the actual state before repeating anything.',
    ].join('\n');
    await deps.guard(deps.rpc().request('thread/inject_items', { threadId: this.root, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }] }));
    // In the log before it is recorded as told, so a crash between the two tells it again and never leaves it out.
    await deps.guard(synced());
    for (const [threadId, turn] of turns) deps.journal.append(TURN_STREAM, { threadId, turn, told: true });
    await deps.guard(deps.journal.flush());
  }
}

/**
 * A turn a person stopped: each host call it left with no output, in the session's thread (`main`: its rollout as the
 * next Codex resumes it) and in each of its sub-agents', is answered as stopped, so the next turn runs none (stoppedCalls).
 * A script's own calls need no answer here: an ended turn's repair tells of them and runs nothing (code-mode.ts).
 */
export async function answerStoppedCalls(drive: Drive, main: readonly string[]): Promise<void> {
  const journal = new NativeJournal(drive);
  const root = journal.records<ThreadRecord>(THREAD_STREAM).at(-1)?.data.threadId;
  if (root === undefined || main.length === 0) return;
  const answer = (threadId: string, lines: readonly string[], inherited: ReadonlySet<string>) => {
    let settled = lines;
    for (const { call, outcome } of stoppedCalls(drive, danglingCalls(lines).filter((one) => !inherited.has(one.callId)))) {
      settled = settleCall(settled, call.callId, outcome);
      journal.append(rolloutStream(threadId), settled.at(-1)!);
    }
  };
  const records = new Map(journal.records<ChildRecord>(CHILD_STREAM).filter((r) => r.data.root === root).map((r) => [r.data.threadId, r.data] as const));
  const rollouts = new Map([[root, main]]);
  for (const id of records.keys()) rollouts.set(id, (await journal.read<string>(rolloutStream(id))).map((r) => r.data));
  answer(root, main, new Set());
  for (const { threadId, path, parent } of records.values()) {
    const lines = rollouts.get(threadId)!;
    // As a restart reads them (restore): one with no first line is no thread, and a parent's own calls are the parent's.
    if (!isSessionMeta(lines[0]) || !isRolloutPath(path, threadId)) continue;
    answer(threadId, lines, new Set((rollouts.get(parent ?? root) ?? []).flatMap((line) => callIdOf(line) ?? [])));
  }
  await journal.flush();
}
