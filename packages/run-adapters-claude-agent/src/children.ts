// The sub-agents Claude Code starts itself, each a conversation of its own beside the session's main one. Written for AgentRun.
//
// The CLI keeps a sub-agent's transcript as it keeps the main one, and the session store mirrors and restores both
// (store.ts). This module holds what else is one sub-agent's: who it is, whether it works, and what is owed of it.
//  - The CLI says a sub-agent's start and end (`task_*`). `claude-child` records keep both, so a restart knows which it cut.
//  - The tool server is not told whose a call is. The CLI's PreToolUse hook is, and comes first: the two are joined by the
//    call's id. A call no hook named, or one of a sub-agent the CLI never said it started, runs nothing.
//  - A restart answers the calls each was cut in, in its own transcript (resume.ts). The CLI starts none of them again: the
//    main conversation is told which were cut, and goes on with one by SendMessage.
import { SERVER_NOTE_LABEL } from '@parcha/agentrun-kernel/kernel/cap';
import { agentTitle, type AttachTap } from './attach.js';
import type { DriveContext, HostTool } from './host/kernel.js';
import { hostNoteText, type NativeJournal } from './host/process.js';
import type { JournalSessionStore } from './store.js';
import { SYNTHETIC_MODEL } from './transcript.js';

/** The CLI's own tools for its sub-agents: they start one, send it more work and stop it. */
export const AGENT_TOOLS: readonly string[] = Object.freeze(['Agent', 'SendMessage', 'TaskStop']);
/** Older names the CLI still takes for two of them: one of these turned off turns its tool off. */
export const AGENT_TOOLS_WERE: readonly string[] = Object.freeze(['Task', 'KillShell']);

/** The CLI's own limits for its sub-agents: how many work at once, and how deep they nest. */
export interface SubagentsOption {
  maxThreads: number;
  maxDepth: number;
  /** The host's words to each as it starts: the CLI gives a sub-agent a system prompt of its own, without the session's. */
  startNote?: string;
  /** The host's words to each started before this session opened, once, with the next work it is sent. */
  resumeNote?: string;
}

/** The harness's `subagents`: the limits, and the host's tools for one sub-agent, which say whose calls they are. */
export interface HarnessSubagents extends Omit<SubagentsOption, 'resumeNote'> {
  tools(conversation: string): HostTool[];
  /** `resumeNote`, once: the first drive of the session takes it. */
  takeResumeNote?(): string | undefined;
}

const CHILD_STREAM = 'claude-child';
/** The sub-agents the log holds, each once. */
export const childIds = (journal: NativeJournal): string[] => [...new Set(journal.records<ChildRecord>(CHILD_STREAM).map((r) => r.data.id))];
/** How long the CLI may take to hand an ended sub-agent's answer on. */
const WAKE_MS = 10_000;

/** What the log holds of a sub-agent, written at its start and at its end: the last one wins. */
interface ChildRecord {
  id: string;
  /** The CLI's id for this stretch of its work: another once it is sent more. */
  run: string;
  working: boolean;
  parent?: string;
  callId?: string;
  title?: string;
  /** What its caller named it: a message may be sent to it by this too. */
  name?: string;
  /** It ended with an answer the CLI hands on as a message of its own, not as its call's result. */
  unread?: true;
  /** The main conversation was told that it was cut, or that its answer never came. */
  told?: true;
  /** What it is still to be told (SubagentsOption.resumeNote): until its model answers after it. */
  owed?: string;
}

interface Child<T> {
  record: ChildRecord;
  readonly talk: T;
  state: 'running' | 'idle' | 'unknown';
  background: boolean;
  model?: string;
  effort?: string;
  /** The sub-agent's owed note was already emitted as a notice in this session. */
  noticed?: boolean;
}

const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const ended = (status: unknown) => status === 'completed' || status === 'failed' || status === 'killed' || status === 'stopped';
/** What a sub-agent is told, as its timeline row says it: after SERVER_NOTE_LABEL if it begins with one, leading with a capital. */
const noticeWords = (told: string): string => {
  const words = told.startsWith(SERVER_NOTE_LABEL) ? told.slice(SERVER_NOTE_LABEL.length) : told;
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export interface ChildrenDeps<T> {
  /** A sub-agent was stopped at work: its calls still running are to end, for nobody waits for their answers. */
  stopped?: ((talk: T) => void) | undefined;
  attach?: Pick<AttachTap, 'said'> | undefined;
  ctx: DriveContext;
  journal: NativeJournal;
  store: Pick<JournalSessionStore, 'notified'>;
  /** What one sub-agent's calls run through (the harness's Talk). */
  open(id: string): T;
  waitMs: number;
  /** What each the log holds is told with its next work (SubagentsOption.resumeNote). */
  resumeNote?: string;
  /** The sub-agent `id` ended, or was stopped. */
  ended?(id: string): void;
}

export class Children<T> {
  private readonly known = new Map<string, Child<T>>();
  private readonly waiting = new Map<string, Set<() => void>>();
  /** Whose each call is, as the CLI's hook said: a sub-agent's id and the run it came in, or undefined for the main conversation. */
  private readonly callers = new Map<string, { id: string; run?: string } | undefined>();
  /** What each `Agent` call asked for beside its work. */
  private readonly asked = new Map<string, { name?: string; effort?: string }>();
  /** The sub-agents the last process was lost under, and those whose answer it never handed on. */
  readonly cut: string[] = [];
  private readonly unheard: string[] = [];

  constructor(private readonly deps: ChildrenDeps<T>) {
    const records = new Map(deps.journal.records<ChildRecord>(CHILD_STREAM).map((r) => [r.data.id, r.data] as const));
    for (const record of records.values()) {
      this.known.set(record.id, { record, talk: deps.open(record.id), state: record.working ? 'unknown' : 'idle', background: false });
      if (record.working) this.say(record.id);
      if (deps.resumeNote !== undefined) this.keep(this.known.get(record.id)!, { owed: deps.resumeNote });
      if (record.told) continue;
      if (record.working) this.cut.push(record.id);
      else if (record.unread && record.parent === undefined && !deps.store.notified(record.run)) this.unheard.push(record.id);
    }
  }

  /** Every sub-agent whose work a lost process cut, with what its calls run through. */
  restored(): { id: string; talk: T }[] {
    return [...this.known].filter(([, child]) => child.state === 'unknown').map(([id, { talk }]) => ({ id, talk }));
  }

  talks(): T[] {
    return [...this.known.values()].map((child) => child.talk);
  }

  /** The hook of a call: whose it is. */
  async join(callId: string, agentId: string | undefined): Promise<T | undefined> {
    if (agentId === undefined) return void this.callers.set(callId, undefined);
    // Read before any wait. One that does not work now was stopped already: no request of new work leaves before its start
    // is known (`recorded`).
    const now = this.known.has(agentId) ? this.running(agentId) ?? 'stopped' : undefined;
    const talk = await this.talk(agentId);
    this.callers.set(callId, { id: agentId, run: now ?? this.running(agentId) ?? 'stopped' });
    return talk;
  }

  /** What the call `callId` runs through: undefined for the main conversation's. Rejects for one no hook named. */
  async caller(callId: string): Promise<T | undefined> {
    if (!this.callers.has(callId)) throw new Error('The harness did not say which agent the call is from. The main agent may call it again');
    const id = this.callers.get(callId)?.id;
    return id === undefined ? undefined : this.talk(id);
  }

  /** The run the call `callId` of the sub-agent `id` came in: a call a tool makes inside its own came with that one, and
   *  one a restart asks about again, which no hook names, comes in the run there is now, if any. */
  cameIn(id: string, callId: string): string | undefined {
    return this.callers.get(callId.split('/')[0]!)?.run ?? this.running(id);
  }

  /** Whether the call `callId` is of a sub-agent that was stopped since, also when it has new work. */
  stopped(callId: string): boolean {
    const caller = this.callers.get(callId);
    return caller !== undefined && caller.run !== this.running(caller.id);
  }

  /** Before a request of the sub-agent `id` goes to the model: its start is in the log, so a stop or a restart from here
   *  on names it to the main conversation. */
  async recorded(id: string): Promise<void> {
    await this.talk(id, true);
    await this.deps.journal.flush();
  }

  /** The sub-agent `id`, once the CLI said it started: `working`, for the work it does now. */
  private async talk(id: string, working = false): Promise<T> {
    if (working ? this.known.get(id)?.state !== 'running' : !this.known.has(id)) {
      await new Promise<void>((resolve) => {
        const waiters = this.waiting.get(id) ?? new Set();
        this.waiting.set(id, waiters.add(resolve));
        setTimeout(resolve, this.deps.waitMs).unref();
      });
    }
    const child = this.known.get(id);
    if (!child || (working && child.state !== 'running')) throw new Error('The harness did not say it started the sub-agent this is from');
    return child.talk;
  }

  /** Why a call to one of AGENT_TOOLS is not run, if it is not. A message goes to this session's own sub-agents alone:
   *  the CLI's SendMessage also reaches other sessions on its machine. */
  refusal(tool: string, callId: string, input: Record<string, unknown>): string | undefined {
    if (tool === 'Agent') {
      if (input.isolation !== undefined) return 'Not run: a sub-agent works in this session\'s own workspace. Start it without `isolation`.';
      const name = str(input.name);
      this.asked.set(callId, { ...(name ? { name } : {}), ...(str(input.effort) ? { effort: str(input.effort)! } : {}) });
      return undefined;
    }
    if (tool !== 'SendMessage') return undefined;
    const to = str(input.to);
    return to !== undefined && (to === 'main' || this.named(to) !== undefined) ? undefined : `Not run: ${JSON.stringify((to ?? '').slice(0, 80))} is not a sub-agent of this session.`;
  }

  /** The sub-agent `to` names, by its id or the name it was started with. */
  named(to: string): string | undefined {
    return this.known.has(to) ? to : [...this.known].find(([, { record }]) => record.name === to)?.[0];
  }

  private say(id: string, failed?: boolean): void {
    const { record, state, model, effort } = this.known.get(id)!;
    this.deps.ctx.live({ type: 'child', id, ...(record.parent ? { parent: record.parent } : {}), ...(record.callId ? { callId: record.callId } : {}), ...(record.title ? { title: record.title } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), state, ...(failed === undefined ? {} : { failed }) });
  }

  /** A SendMessage's input with what the sub-agent it goes to is still to be told before it. The CLI hands a start hook's
   *  words to a new sub-agent only, so one that goes on reads them in its message. */
  message(to: string, input: Record<string, unknown>): Record<string, unknown> | undefined {
    const child = this.known.get(to);
    const owed = child?.record.owed;
    if (owed === undefined || typeof input.message !== 'string') return undefined;
    if (!child!.noticed) {
      child!.noticed = true;
      if (!this.deps.ctx.signal.aborted) this.deps.ctx.live({ type: 'notice', text: noticeWords(owed), conversation: to });
    }
    return { ...input, message: `${hostNoteText(owed)}\n\n${input.message}` };
  }

  /** The run of a sub-agent that works now (the CLI's id, a new one each time it is sent work). */
  running(id: string): string | undefined {
    const child = this.known.get(id);
    return child?.state === 'running' ? child.record.run : undefined;
  }

  private keep(child: Child<T>, change: Partial<ChildRecord>): void {
    child.record = { ...child.record, ...change };
    this.deps.journal.append(CHILD_STREAM, child.record);
  }

  /** One message of the CLI's: a sub-agent's start, end or words. */
  observe(m: { type: string; subtype?: string; [k: string]: unknown }): void {
    const id = str(m.type === 'assistant' ? m.agent_id : m.task_id);
    if (id === undefined) return;
    const child = this.known.get(id);
    if (m.type === 'assistant') {
      const message = m.message as { model?: unknown; content?: unknown } | undefined;
      if (!child || message?.model === SYNTHETIC_MODEL) return;
      if (child.record.owed !== undefined) this.keep(child, { owed: undefined });
      if (str(message?.model) && child.model !== message!.model) {
        child.model = message!.model as string;
        this.say(id);
      }
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        if (block?.type !== 'text' || !block.text) continue;
        this.deps.ctx.live({ type: 'text', delta: block.text, conversation: id });
        this.deps.ctx.live({ type: 'text_end', conversation: id });
      }
    } else if (m.subtype === 'task_started' && m.task_type === 'local_agent') this.started(id, m);
    else if (!child || child.record.run !== str(m.run_id)) return;
    else if (m.subtype === 'task_updated') {
      const patch = (m.patch ?? {}) as { status?: unknown; is_backgrounded?: unknown };
      if (patch.is_backgrounded === true) child.background = true;
      if (ended(patch.status)) this.end(id, child, patch.status);
    } else if (m.subtype === 'task_notification' && m.reason === undefined) this.end(id, child, m.status);
  }

  private started(id: string, m: Record<string, unknown>): void {
    const callId = str(m.tool_use_id);
    const asked = callId === undefined ? undefined : this.asked.get(callId);
    const parent = str(m.parent_task_id);
    let child = this.known.get(id);
    // Sent more work, it keeps who started it, by which call, and as what.
    if (!child) this.known.set(id, (child = { record: { id, run: '', working: true, ...(parent ? { parent } : {}), ...(callId ? { callId } : {}), ...(str(m.description) ? { title: str(m.description)! } : {}), ...(asked?.name ? { name: asked.name } : {}) }, talk: this.deps.open(id), state: 'running', background: false, ...(asked?.effort ? { effort: asked.effort } : {}) }));
    const { unread: _unread, told: _told, ...kept } = child.record;
    child.record = kept;
    child.state = 'running';
    // One its caller waits for answers as its call's result.
    child.background = m.is_backgrounded === true && m.awaited !== true;
    this.keep(child, { run: str(m.run_id) ?? '', working: true });
    this.say(id);
    for (const wake of this.waiting.get(id) ?? []) wake();
    this.waiting.delete(id);
  }

  private end(id: string, child: Child<T>, status: unknown): void {
    if (child.state !== 'running') return;
    child.state = 'idle';
    this.deps.ended?.(id);
    if (status !== 'completed' && status !== 'failed') this.deps.stopped?.(child.talk);
    // A stopped one has no answer.
    this.keep(child, { working: false, ...(child.background && (status === 'completed' || status === 'failed') ? { unread: true as const } : {}) });
    this.say(id, status !== 'completed');
    if (child.background) {
      const outcome = status === 'completed' ? 'has finished' : status === 'failed' ? 'failed' : 'was stopped';
      this.deps.attach?.said(`The agent ${agentTitle(id, child.record.title)} ${outcome}.`);
    }
  }

  /**
   * The CLI's turn of the main conversation ended: whether the session's turn goes on, because a sub-agent works still, or
   * one ended whose answer the CLI hands on in a turn it starts itself. The Agent SDK gives the store a turn's transcript
   * before its result, so an answer the transcript lacks here is one no turn has read.
   */
  async goesOn(): Promise<boolean> {
    const until = Date.now() + WAKE_MS;
    const owed = this.owed();
    for (;;) {
      if (this.working) return true;
      if (owed.length === 0 || this.deps.ctx.signal.aborted || Date.now() >= until) return false;
      if (owed.some(({ record }) => this.deps.store.notified(record.run))) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** Whether `goesOn` may still answer true: known at once, where that waits for the CLI. */
  get mayGoOn(): boolean {
    return this.working || this.owed().length > 0;
  }

  private get working(): boolean {
    return [...this.known.values()].some((child) => child.state === 'running');
  }

  /** The sub-agents that ended and whose answer the CLI has still to hand on. */
  private owed(): Child<T>[] {
    return [...this.known.values()].filter(({ state, record }) => state === 'idle' && record.unread && !record.told && !this.unheard.includes(record.id) && !this.deps.store.notified(record.run));
  }

  /** What the main conversation is told, in the harness's own words, of the sub-agents a restart cut and those whose answer
   *  it never read: by id alone, since a title is the model's. */
  note(): string | undefined {
    if (this.cut.length + this.unheard.length === 0) return undefined;
    return [
      'The harness, not the user, adds this about the sub-agents you started earlier:',
      ...(this.cut.length ? [`These were interrupted before they finished, and are not running now: ${this.cut.join(', ')}. Each keeps its conversation, with the outcome of every call it had made.`] : []),
      ...(this.unheard.length ? [`These finished, and their last answer did not reach you: ${this.unheard.join(', ')}.`] : []),
      'To go on with one, or to ask for its answer, use SendMessage with that id. Do not start it again with Agent.',
    ].join('\n');
  }

  /** The turn that was told (`note`) ended. */
  told(): void {
    for (const id of [...this.cut.splice(0), ...this.unheard.splice(0)]) {
      const child = this.known.get(id)!;
      if (child.state !== 'running' && !child.record.told && (child.record.working || child.record.unread)) this.keep(child, { told: true });
    }
  }

  /** What answers the `Agent` call a sub-agent a restart cut was started by, when its caller waited for it. */
  interruptedBy(callId: string): string | undefined {
    const id = this.restored().find((one) => this.known.get(one.id)!.record.callId === callId)?.id;
    return id && `This sub-agent (agentId: ${id}) was interrupted before it finished, and is not running now. It keeps its conversation. To go on with it, use SendMessage with that id; do not start it again.`;
  }
}
