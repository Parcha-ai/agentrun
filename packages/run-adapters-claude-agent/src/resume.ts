// Claude Code's part of a resume, for a host-tool call its transcript left dangling (a `tool_use` with no `tool_result`):
// which calls those are, read from the transcript the drive is about to resume, and how one's result is written into
// it. The decision (run it, settle it, or leave it to the CLI's own repair) is the shared one, `resumeUnstartedCalls`: a
// call with no effect of its own on the run's journal runs here, through the tool bridge (the host's gate first, then its
// intent, the call and its result), and only then is its result written here, before the CLI starts again. A call that
// ran to its end before the CLI wrote its result (a read beside the call a park held: the park let the CLI go first) gets
// the result the journal holds, never run again. A call cut off is left as before: the CLI answers it
// "[Tool call interrupted]", and the recovery note says what the log knows of it.
import type { GateAnswer, GateCall } from '@parcha/agentrun-kernel';
import { EDIT_HUNKS_META } from './attach.js';
import { askGate, type CallOutcome, type DanglingCall, resumeUnstartedCalls, stoppedCalls, type ToolBridge, unstartedCalls } from './host/process.js';
import type { DriveContext } from './host/kernel.js';
import { uuidFrom } from './ids.js';
import type { JournalSessionStore, TranscriptLine } from './store.js';
import { toolResultIds } from './store.js';
import { MCP_SERVER } from './transcript.js';

const BRIDGED = `mcp__${MCP_SERVER}__`;

interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input?: unknown;
}

const toolUses = (line: TranscriptLine): ToolUseBlock[] => {
  if (line.type !== 'assistant') return [];
  const content = (line.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? content.filter((c): c is ToolUseBlock => c?.type === 'tool_use' && typeof c.id === 'string' && typeof c.name === 'string') : [];
};

/** A user line that is a prompt (the user's words, a recovery's), not a tool result the CLI wrote. */
const isPrompt = (line: TranscriptLine) => line.type === 'user' && toolResultIds(line).length === 0;

/** The lines of one conversation: the main one's, or in a sub-agent's own transcript, the sub-agent's. */
const linesOf = (lines: readonly TranscriptLine[], child?: string) => lines.filter((line) => (line.isSidechain === true) === (child !== undefined));

/**
 * The host-tool calls the transcript's last turn left without a result, in the order the model made them: the
 * `tool_use` blocks after its last prompt that no `tool_result` answers. A call before that prompt is the CLI's to
 * have answered when it resumed then; it is never taken up here, turns later. Built-ins (no `mcp__hands__` prefix)
 * are the CLI's own.
 */
export function danglingCalls(lines: readonly TranscriptLine[], child?: string): DanglingCall[] {
  return danglingOf(lines, (name) => (name.startsWith(BRIDGED) ? name.slice(BRIDGED.length) : undefined), child);
}

/** The CLI's own WebSearch calls the transcript's last turn left without a result, as `danglingCalls` finds host-tool
 *  ones (tool: `WebSearch`). */
export function danglingSearches(lines: readonly TranscriptLine[], child?: string): DanglingCall[] {
  return danglingOf(lines, (name) => (name === WEB_SEARCH ? name : undefined), child);
}

/** Before the CLI resumes: each `Agent` call that waited for a sub-agent the lost process cut is answered with which one it
 *  was (`words`, Children.interruptedBy), so the model goes on with it. The CLI's own repair does not name it. */
export async function answerCutAgents(store: JournalSessionStore, words: (callId: string) => string | undefined, child?: string): Promise<void> {
  for (const call of danglingOf(store.lines(child), (name) => (name === 'Agent' ? name : undefined), child)) {
    const text = words(call.callId);
    if (text) store.extend(resultLine(store.lines(child), call, { text, isError: true }, child), child);
  }
  await store.flush();
}

/** The CLI's name for its own web search. */
export const WEB_SEARCH = 'WebSearch';

/** The answer a held WebSearch gets on the resume once the host's gate lets it run: the CLI ran nothing of it, and the
 *  model's next search with the same input runs on that answer (resumeDanglingSearches, releasedSearches). */
export const SEARCH_RELEASED = 'Not searched yet: this search was held before it ran, and it may run now. Search again with the same query to run it.';

/**
 * Before the CLI resumes the transcript: each dangling WebSearch that never started (the host's gate held it: its run
 * parked on a person) is put to the gate again, under the id the model gave it. A deny answers it in the gate's words; an
 * allow answers it SEARCH_RELEASED, since the provider runs a search only inside the CLI's own model request: the
 * model's next search with the same input is then put to the gate under this call's id (releasedSearches), which the
 * person's answer covers, so it asks no second card. A gate that parks again rejects out of here; what it wrote is the
 * same lines again on the next resume.
 */
export async function resumeDanglingSearches(ctx: DriveContext, store: JournalSessionStore, gate: (call: GateCall) => Promise<GateAnswer>, child?: string): Promise<void> {
  const held = unstartedCalls(ctx, danglingSearches(store.lines(child), child));
  for (const call of held) {
    const refused = await askGate(gate, { callId: call.callId, tool: call.tool, args: (call.args ?? {}) as Record<string, unknown> }, ctx.signal);
    store.extend(resultLine(store.lines(child), call, refused ? { text: refused.deny, isError: true } : { text: SEARCH_RELEASED, isError: true }, child), child);
  }
  if (held.length) await store.flush();
}

/** The key a WebSearch's input is matched by: the model's next search "with the same query" is one with this input. */
export const searchKey = (input: unknown): string => JSON.stringify(input ?? {});

/**
 * The WebSearch calls the transcript answered SEARCH_RELEASED that no later WebSearch with the same input has taken up
 * yet, oldest first: each `{ callId, key }`, so the model's next search with that input is put to the gate under the held
 * call's id. Read from the transcript, so a release survives a restart between its answer and the model's search.
 */
export function releasedSearches(lines: readonly TranscriptLine[], child?: string): { callId: string; key: string }[] {
  const inputs = new Map<string, string>();
  const pending: { callId: string; key: string }[] = [];
  for (const line of linesOf(lines, child)) {
    for (const block of toolUses(line)) {
      if (block.name !== WEB_SEARCH) continue;
      const key = searchKey(block.input);
      inputs.set(block.id, key);
      const taken = pending.findIndex((one) => one.key === key);
      if (taken >= 0) pending.splice(taken, 1);
    }
    for (const id of toolResultIds(line)) if (inputs.has(id) && resultText(line, id) === SEARCH_RELEASED) pending.push({ callId: id, key: inputs.get(id)! });
  }
  return pending;
}

/** The text of the result `line` gives the call `id`. */
function resultText(line: TranscriptLine, id: string): string | undefined {
  const content = (line.message as { content?: unknown } | undefined)?.content;
  const result = Array.isArray(content) ? content.find((c) => c?.type === 'tool_result' && c.tool_use_id === id) : undefined;
  const body = result?.content;
  return typeof body === 'string' ? body : Array.isArray(body) ? body.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('') : undefined;
}

/** The tool uses after the last prompt that no result answers, each named by `named` (undefined: not one of these). */
function danglingOf(all: readonly TranscriptLine[], named: (name: string) => string | undefined, child?: string): DanglingCall[] {
  const lines = linesOf(all, child);
  const tail = lines.slice(lines.findLastIndex(isPrompt) + 1);
  const answered = new Set(tail.flatMap((line) => toolResultIds(line)));
  return tail.flatMap(toolUses).flatMap((block) => {
    const tool = answered.has(block.id) ? undefined : named(block.name);
    return tool === undefined ? [] : [{ callId: block.id, tool, args: block.input ?? {} }];
  });
}

/**
 * The user line that answers `call` with its outcome, as Claude Code writes an MCP tool's result: after the
 * transcript's last line, with the session fields of the assistant line that made the call. Its `uuid` is the call's,
 * so writing it again (a crash before the CLI started) is the same line.
 */
export function resultLine(lines: readonly TranscriptLine[], call: DanglingCall, outcome: CallOutcome, child?: string): TranscriptLine {
  const asked = lines.findLast((line) => toolUses(line).some((block) => block.id === call.callId));
  const parent = lines.findLast((line) => typeof line.uuid === 'string');
  const session: Record<string, unknown> = {};
  for (const field of ['sessionId', 'cwd', 'version', 'userType', 'gitBranch'] as const) if (asked?.[field] !== undefined) session[field] = asked[field];
  return {
    parentUuid: parent?.uuid ?? null,
    isSidechain: child !== undefined,
    ...(child === undefined ? {} : { agentId: child }),
    ...session,
    type: 'user',
    ...(outcome.hunks ? { mcpMeta: { _meta: { [EDIT_HUNKS_META]: outcome.hunks } } } : {}),
    message: { role: 'user', content: [{ tool_use_id: call.callId, type: 'tool_result', content: [{ type: 'text', text: outcome.text }], ...(outcome.isError ? { is_error: true } : {}) }] },
    uuid: uuidFrom(`result:${call.callId}`),
    timestamp: new Date().toISOString(),
    ...(asked?.uuid ? { sourceToolAssistantUUID: asked.uuid } : {}),
  };
}

/**
 * Before the CLI resumes the transcript: each dangling host-tool call that never started runs through `bridge`, and each
 * one that ended before the CLI wrote its result is read back through it (the journal's result: nothing runs again);
 * either result is written into the transcript and committed, so the CLI starts again past it. A gate that parks rejects
 * out of here with nothing written, and the call keeps the id the model gave it. `child`: the sub-agent whose own
 * transcript and bridge these are (children.ts), as in every function here; without it, the main conversation's.
 */
export async function resumeDanglingCalls(ctx: DriveContext, bridge: ToolBridge, store: JournalSessionStore, child?: string): Promise<void> {
  const dangling = danglingCalls(store.lines(child), child);
  if (dangling.length === 0) return;
  await resumeUnstartedCalls(ctx, bridge, dangling, async (call, outcome) => {
    store.extend(resultLine(store.lines(child), call, outcome, child), child);
  });
  await store.flush();
}

/**
 * A turn a person stopped: each call it left without a result, in the main conversation or the sub-agent `child`'s, is
 * answered as stopped, so the next turn's CLI starts past it and runs none (stoppedCalls). A WebSearch that never
 * started is one too; one that had is left to the CLI, which never runs it again.
 */
export async function answerStoppedCalls(ctx: Pick<DriveContext, 'state'>, store: JournalSessionStore, child?: string): Promise<TranscriptLine[]> {
  const [calls, searches] = [danglingCalls(store.lines(child), child), danglingSearches(store.lines(child), child)];
  const answers = stoppedCalls(ctx, [...calls, ...unstartedCalls(ctx, searches)]);
  const lines: TranscriptLine[] = [];
  for (const { call, outcome } of answers) {
    const line = resultLine(store.lines(child), call, outcome, child);
    store.extend(line, child);
    lines.push(line);
  }
  if (lines.length > 0) await store.flush();
  return lines;
}

/** The tool uses whose result the transcript holds, by id: what the model reads when the CLI loads it. A compaction
 *  replaces everything before its boundary with a summary, so only the results after the last boundary count. */
export function answeredCalls(lines: readonly TranscriptLine[]): Set<string> {
  const main = lines.filter((line) => line.isSidechain !== true);
  const from = main.findLastIndex(isCompactBoundary) + 1;
  return new Set(main.slice(from).flatMap((line) => toolResultIds(line)));
}

/** The line the CLI writes where a compaction starts the conversation again from a summary. */
const isCompactBoundary = (line: TranscriptLine): boolean => line.type === 'system' && line.subtype === 'compact_boundary';
