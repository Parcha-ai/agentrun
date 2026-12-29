// A pane run's conversation on its timeline: what its CLI (Codex, pi, Claude Code) wrote in its own transcript, read
// from the run's journal. The runner mirrors each transcript file there as it grows (runner/pane-loop.ts mirrorThreads:
// ROLLOUT entries, a file's path under the CLI's sessions folder and the whole lines it gained). The importer's reader
// of that CLI reads the file joined again (memoryFile: from memory, never written to a disk), and its turns become the
// same pi entries an imported run's journal holds (import-entries.ts), so a pane run's prompts, answers and tool calls
// read as a headless run's do. (The readers keep no thinking block, so a pane's thinking is not on its timeline.)
//
// What the server journaled itself stays the server's: a call of the pane's MCP servers is journaled by the runner
// (pane-mcp.ts, its input and output redacted, its status the gate's), so the transcript's copy of it is left out; a
// request's cost is the run's booking (runner.request and runner.turn), never the transcript's figure. The transcript's
// entries are placed among the journal's by time. An agy pane keeps its conversation in a SQLite store, not a
// transcript: the runner keeps a copy of agy's stores in the journal (PANE_STATE), read here (agy-conversation.ts).
//
// A sub-agent's transcript (a Codex child thread's rollout, a Claude Code subagents/ file) is a conversation of its own,
// nested under the parent's call that started it once that call has its result (paneChildren), as a pi sub-agent's is.
import { createHash } from "node:crypto";
import { memoryFile, readSession, type Turn } from "@parcha/agentrun-import";
import { AGY_CLI, CLAUDE_CLI, CODEX_CLI, PI_CLI } from "../attach-clis.js";
import { ByteLru } from "../byte-lru.js";
import { AGY_CONVERSATION, agyConversation, type Conversation } from "./agy-conversation.js";
import { entriesOf } from "../import-entries.js";
import { KINDS } from "../runner/journal-kinds.js";
import { PANE_STATE, ROLLOUT } from "../runner/pane-rollout.js";
import type { JournalReadOptions, Store } from "../store/store.js";
import type { EntryLike } from "../timeline/index.js";

/** The importer's source that reads each pane CLI's transcript. */
const SOURCE_OF: Readonly<Record<string, string>> = { [CODEX_CLI]: "codex", [PI_CLI]: "pi", [CLAUDE_CLI]: "claude-code" };

/** A transcript entry's id: above any id a journal gives (pi-durable counts from 1), one block per file in the order the
 *  journal first names it, then the turn's index in its file. A file only ever gains lines at its end, so each turn keeps
 *  its id (its timeline row its id) as the transcript grows. */
const ID_BASE = 2 ** 44;
const PER_FILE = 2 ** 24;

/** The conversation id a sub-agent's file is shown under: one per file, past any the journal gives, in the order the
 *  journal first names the file, so each child's rows keep their ids as the transcript grows. */
const CHILD_BASE = 2 ** 40;

/** One mirrored file: its path under the CLI's sessions folder, its whole text, and what its reader read of it. */
type PaneFile = { readonly path: string; readonly text: string; readonly session: Conversation | null };
/** A sub-agent's file (by its index), with the file and call that started it when they are found. */
/** A sub-agent's file's link: the file and call that started it, and whether that call's answer came as it started
 *  (`spawnOnly`: a Codex spawn, a Claude Code agent run in the background) rather than as it ended. */
/** `sameAs`: the file of the same child thread linked first (a Codex thread resumed in a later rollout), whose
 *  conversation this file's turns join. */
type ChildLink = { readonly parent?: number; readonly callId?: string; readonly spawnOnly?: boolean; readonly sameAs?: number };

const objectOf = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** A Codex rollout's thread, from its first line (session_meta): its id, and, for a sub-agent's thread, its parent thread
 *  (`source.subagent.thread_spawn.parent_thread_id`, or the older top-level `parent_thread_id`) and its task path (a
 *  multi-agent V2 thread's `agent_path`, which the parent's spawn_agent answered with as `task_name`). */
export function codexThreadOf(text: string): { id?: string; parent?: string; path?: string } {
  const first = text.slice(0, text.indexOf("\n") >= 0 ? text.indexOf("\n") : text.length);
  const meta = objectOf(jsonOf(first));
  const payload = meta?.type === "session_meta" ? objectOf(meta.payload) : undefined;
  if (!payload) return {};
  const spawn = objectOf(objectOf(objectOf(payload.source)?.subagent)?.thread_spawn);
  const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const parent = str(spawn?.parent_thread_id) ?? str(payload.parent_thread_id);
  const path = str(spawn?.agent_path);
  return { ...(str(payload.id) ? { id: str(payload.id)! } : {}), ...(parent ? { parent } : {}), ...(path ? { path } : {}) };
}

/** The sub-agents among a pane's files and the call that started each (CLI `cli`), by file index. Codex: a rollout whose
 *  session_meta names a parent thread, nested under that thread's spawn_agent call whose answer names it (V2: its
 *  `task_name` is the child's agent_path; V1: the child's thread id). Claude Code: a file under <session>/subagents/,
 *  nested under the Agent (or Task) call whose result names its agent id (`agentId: <id>`, the file's agent-<id>.jsonl),
 *  else the answered one whose prompt is the child's first message. Each found call has its result, not an error, which is what nests
 *  the child (timeline.ts adopt); a child with no such call yet (its call not answered, or none names it) has no
 *  `callId` and is left out of the timeline, as every sub-agent's file was before, never shown as the person's words. So
 *  is one whose call failed. */
export function paneChildren(cli: string, files: readonly PaneFile[]): Map<number, ChildLink> {
  const out = new Map<number, ChildLink>();
  const calls = (i: number) => (files[i]?.session?.turns ?? []).flatMap((turn) => (turn.role === "assistant" ? turn.calls : []));
  const answers = (i: number) => (files[i]?.session?.turns ?? []).flatMap((turn) => (turn.role === "toolResult" ? [turn] : []));
  // Only a call that succeeded starts a nested child: the timeline adopts a child under a result that is no error
  // (timeline.ts adopt), so a child linked to a failed one would show at the top. A failed spawn's child stays hidden.
  const results = (i: number) => answers(i).filter((result) => !result.isError);
  const taken = new Set<string>();
  const link = (child: number, parent: number | undefined, callId: string | undefined, spawnOnly = false) => {
    if (callId) taken.add(`${parent}:${callId}`);
    out.set(child, { ...(parent !== undefined ? { parent } : {}), ...(callId ? { callId } : {}), ...(spawnOnly ? { spawnOnly } : {}) });
  };
  if (cli === CODEX_CLI) {
    const threads = files.map((file) => codexThreadOf(file.text));
    const spawn = (name: string) => name === "spawn_agent" || name.endsWith(".spawn_agent");
    const linkedThread = new Map<string, number>();
    threads.forEach((thread, child) => {
      if (!thread.parent) return;
      // A child thread resumed in a later rollout: that file joins the first one's link and conversation.
      const first = thread.id === undefined ? undefined : linkedThread.get(thread.id);
      if (first !== undefined) return void out.set(child, { ...out.get(first)!, sameAs: first });
      // Every rollout of the parent thread: a thread resumed in a later rollout may spawn its child there.
      const parents = threads.flatMap((other, i) => (i !== child && other.id === thread.parent ? [i] : []));
      const named = (text: string) => {
        const answer = objectOf(jsonOf(text));
        return (thread.path !== undefined && answer?.task_name === thread.path) || (thread.id !== undefined && text.includes(thread.id));
      };
      for (const parent of parents) {
        const call = results(parent).find((result) => spawn(result.name) && !taken.has(`${parent}:${result.callId}`) && named(result.text));
        // A spawn's answer names the child as it starts, not as it ends (Codex's sub-agents run beside their parent).
        if (call) {
          if (thread.id !== undefined) linkedThread.set(thread.id, child);
          return link(child, parent, call.callId, true);
        }
      }
      link(child, parents[0], undefined);
    });
  } else if (cli === CLAUDE_CLI) {
    const agentCall = (name: string) => name === "Agent" || name === "Task";
    const children = files.flatMap((file, child) => {
      const at = file.path.indexOf("/subagents/");
      if (at < 0) return [];
      const session = file.path.slice(0, at);
      // The session's own file, then its other sub-agents' (a sub-agent's own Agent call is in its file).
      const candidates = files.flatMap((other, i) => (i !== child && (other.path === `${session}.jsonl` || other.path.startsWith(`${session}/subagents/`)) ? [i] : []));
      const agent = /(?:^|\/)agent-([A-Za-z0-9_-]+)\.jsonl$/.exec(file.path)?.[1];
      return [{ child, candidates, agent, prompt: file.session?.turns.find((turn) => turn.role === "user")?.text }];
    });
    const namedBy = (agent: string, text: string) => new RegExp(`agentId: ${agent}\\b`).test(text);
    // First every child its call names by agent id, so a prompt that matches two calls (a failed one and its retry) never
    // takes the call that names another child. A child a failed call names stays hidden.
    const left = children.filter(({ child, candidates, agent }) => {
      if (!agent) return true;
      for (const i of candidates) {
        const byId = answers(i).find((result) => agentCall(result.name) && !taken.has(`${i}:${result.callId}`) && namedBy(agent, result.text));
        if (!byId) continue;
        if (byId.isError) link(child, undefined, undefined);
        // An agent run in the background is answered as it starts ("Async agent launched"), not as it ends.
        else link(child, i, byId.callId, /^Async agent launched/.test(byId.text.trim()));
        return false;
      }
      return true;
    });
    for (const { child, candidates, prompt } of left) {
      let found: { i: number; id: string } | undefined;
      for (const i of candidates) {
        const answered = new Set(results(i).map((result) => result.callId));
        const byPrompt = prompt === undefined ? undefined : calls(i).find((call) => agentCall(call.name) && answered.has(call.id) && !taken.has(`${i}:${call.id}`) && typeof call.arguments.prompt === "string" && call.arguments.prompt.trim() === prompt.trim());
        if (byPrompt) { found = { i, id: byPrompt.id }; break; }
      }
      link(child, found?.i, found?.id);
    }
  }
  return out;
}

/** The `server.tool` a transcript's call of an MCP tool names, as the runner journals it (pane-mcp.ts): Claude Code and
 *  pi name it `mcp__server__tool`, Codex `server__tool` or `server.tool`. undefined for a name of no such shape. */
export function mcpCallName(name: string): string | undefined {
  const named = /^mcp__(.+?)__(.+)$/.exec(name) ?? /^([A-Za-z0-9_-]+?)__(.+)$/.exec(name) ?? /^([A-Za-z0-9_-]+)\.(.+)$/.exec(name);
  return named ? `${named[1]}.${named[2]}` : undefined;
}

/** A `server.tool` name with every character but a letter or digit as `_`: how a CLI may rename a server's or tool's
 *  punctuation (pi names `github-tools`' tool `mcp__github_tools__create_issue`), so a transcript's name and the one the
 *  runner journaled compare alike. */
export const mcpCallKey = (name: string): string => name.replace(/[^A-Za-z0-9]/g, "_");

/** The key (mcpCallKey) of the `server.tool` a transcript's call names, as mcpCallName reads it; undefined for a name of
 *  no such shape. */
export const mcpCallKeyOf = (name: string): string | undefined => {
  const named = mcpCallName(name);
  return named === undefined ? undefined : mcpCallKey(named);
};

/** The key of the `server.tool` an agy call names: agy names a server's tool `mcp_<server>_<tool>`, its server and tool
 *  joined with `_`, so it compares with the runner's only as a key. Read as agy's alone: a tool's own `__`
 *  (`mcp_github_find__issue`) is no Codex `server__tool`. undefined for a name of no such shape. */
export const agyCallKey = (name: string): string | undefined => {
  const agy = /^mcp_([A-Za-z0-9].*)$/.exec(name);
  return agy ? mcpCallKey(agy[1]!) : undefined;
};

/** `turns` without the calls the runner journaled itself (`journaled`, by `server.tool`, compared as mcpCallKey, each
 *  call's key as `keyOf` reads its name: its CLI's way of naming them), their results, and an answer left with nothing to
 *  show. (A request's cost is never read from here: a pane's run reads its booking, journal.ts.) */
export function ownTurns(turns: readonly Turn[], journaled: ReadonlySet<string>, keyOf: (name: string) => string | undefined = mcpCallKeyOf): Turn[] {
  const keys = new Set([...journaled].map(mcpCallKey));
  const dropped = new Set<string>();
  const out: Turn[] = [];
  for (const turn of turns) {
    if (turn.role === "toolResult") {
      if (!dropped.has(turn.callId)) out.push(turn);
      continue;
    }
    if (turn.role !== "assistant") {
      out.push(turn);
      continue;
    }
    const calls = turn.calls.filter((call) => {
      const key = keyOf(call.name);
      if (key === undefined || !keys.has(key)) return true;
      dropped.add(call.id);
      return false;
    });
    if (!turn.text && calls.length === 0 && turn.error === undefined && turn.calls.length > 0) continue;
    out.push({ ...turn, calls });
  }
  return out;
}

/** What each store's timeline keeps of the sessions it read from pane transcripts, in bytes: a live pane's timeline is
 *  rendered again at each mirror (2 s), and a file that did not grow is not read again. One entry per run's file, its
 *  newest read alone (a grown file replaces its read), the least recently used going first past the budget. */
export const transcriptBudget = { bytes: 32 * 2 ** 20 };
type Read = { readonly digest: string; readonly session: Conversation | null; readonly chars: number };
const sessionsRead = new WeakMap<Store, ByteLru<Read>>();
/** The kept reads a read-ahead found (paneStoresAhead), by its store: its build shows these even when the budget drops one
 *  before it runs, for its pieces were not read. */
const foundAhead = new WeakMap<Store, Map<string, Read>>();
/** A read's cost: its transcript's text as UTF-16, its parsed session counted as about as much again. */
const readCost = (key: string, read: Read): number => 2 * key.length + 4 * read.chars;
/** How many times each store's pane transcripts were forgotten (forgetPaneTranscripts): a read begun before a purge
 *  keeps what it read only while this is unchanged, so it never puts a purged run's conversation back. */
const forgets = new WeakMap<Store, number>();

/** Run `runId`'s sessions dropped from what the timeline of `store` keeps (store-reads/journal.ts forgetServedAnswers): a
 *  purged or deleted run's conversation kept in no memory of this process. The keys it dropped. */
export function forgetPaneTranscripts(store: Store, runId: string): string[] {
  forgets.set(store.origin, (forgets.get(store.origin) ?? 0) + 1);
  const kept = sessionsRead.get(store.origin);
  const dropped = [...(kept?.keys() ?? [])].filter((key) => key.startsWith(`${runId}\0`));
  for (const key of dropped) kept!.delete(key);
  return dropped;
}

/** For tests: the keys (run, NUL, file) of the sessions the timeline of `store` keeps now. */
export const paneTranscriptsKept = (store: Store): string[] => [...(sessionsRead.get(store.origin)?.keys() ?? [])];

/** The session of run `runId`'s file at `path`, whose content's digest is `digest` and size `chars`: the one kept when
 *  the file did not change since, else `read`'s. A file its reader can't read shows nothing of itself, never a timeline
 *  that fails. */
async function sessionOf(store: Store, runId: string, path: string, digest: string, chars: number, read: () => Promise<Conversation | null>): Promise<Conversation | null> {
  const since = forgets.get(store.origin) ?? 0;
  const key = `${runId}\0${path}`;
  for (const hit of [sessionsRead.get(store.origin)?.get(key), foundAhead.get(store)?.get(key)]) if (hit?.digest === digest) return hit.session;
  const session = await read().catch(() => null);
  if ((forgets.get(store.origin) ?? 0) === since) {
    let kept = sessionsRead.get(store.origin);
    if (!kept) sessionsRead.set(store.origin, (kept = new ByteLru<Read>(() => transcriptBudget.bytes, readCost)));
    kept.set(key, { digest, session, chars });
  }
  return session;
}

/** A transcript's session, as the importer's reader of `source` reads its text. */
function transcriptSession(store: Store, runId: string, source: string, path: string, text: string): Promise<Conversation | null> {
  const digest = createHash("sha256").update(`${source}\0`).update(text).digest("hex");
  return sessionOf(store, runId, path, digest, text.length, async () => {
    const file = memoryFile(path, Buffer.from(text, "utf8"));
    try {
      return await readSession(file.file, source);
    } finally {
      file.drop();
    }
  });
}

/** How its pieces are read: the read of the journal they were left out of, so a read-ahead keys them alike. */
const SERVED: JournalReadOptions = { withoutState: true };
type StateRecord = Readonly<Record<string, unknown>>;
/** What a store's piece is counted at in what the timeline keeps (readCost): a folded store's piece is 16 KiB
 *  (PANE_SQLITE_PIECE), its session much less than its pages. */
const AGY_PIECE_CHARS = 4 * 1024;
/** A state record with its entry's id, to read a piece's bytes by. */
type StateEntry = { readonly id: number; readonly data: StateRecord };
/** `own` with the bytes of each piece, read from the journal: the timeline's journal is read without them
 *  (store/journal/state-record.ts), so only the pieces of a store that changed since the last read are fetched. */
async function withPieces(store: Store, runId: string, own: readonly StateEntry[]): Promise<StateRecord[]> {
  const bare = own.filter(({ data }) => typeof data.piece === "string" && data.data === undefined).map(({ id }) => id).sort((a, b) => a - b);
  if (bare.length === 0) return own.map(({ data }) => data);
  const whole = new Map((await store.readJournal(runId, SERVED).wholeEntries(bare)).map((entry) => [Number(entry.id), entry.data as StateRecord]));
  return own.map(({ id, data }) => whole.get(id) ?? data);
}

/** One of an agy pane's conversation stores: its path, its content's digest, how many pieces hold it, and the records
 *  that say it. */
type AgyStore = { readonly path: string; readonly digest: string; readonly chars: number; readonly own: readonly StateEntry[] };

/** An agy pane's conversation stores, as the runner's copy of agy's home in the journal (`entries`, the ACP state
 *  mirror's) has them last: each store's last record that names its pieces. In the order the records first name them. */
function agyStores(entries: readonly StateEntry[]): AgyStore[] {
  const files = new Map<string, { sha256: string; pieces: readonly string[] }>();
  for (const { data: record } of entries) {
    const { path, sha256, pieces, deleted } = record as { path?: unknown; sha256?: unknown; pieces?: unknown; deleted?: unknown };
    if (typeof path !== "string" || !AGY_CONVERSATION.test(path)) continue;
    if (deleted === true) files.delete(path);
    else if (typeof sha256 === "string" && Array.isArray(pieces)) files.set(path, { sha256, pieces: pieces as string[] });
  }
  return [...files].map(([path, file]) => {
    const wanted = new Set(file.pieces);
    const own = entries.filter(({ data: record }) => (typeof record.piece === "string" ? wanted.has(record.piece) : record.path === undefined || record.path === path));
    return { path, digest: `agy\0${file.sha256}`, chars: AGY_PIECE_CHARS * file.pieces.length, own };
  });
}

/** The state records among a run's entries, each with its id. */
const statesOf = (entries: readonly Pick<EntryLike, "id" | "kind" | "data">[]): StateEntry[] => entries.filter((entry) => entry.kind === PANE_STATE).map((entry) => ({ id: Number(entry.id), data: (entry.data ?? {}) as StateRecord }));

/** The reads withPaneTranscripts makes of run `runId`'s journal for the pane CLI `cli` beside `entries`, made in a
 *  read-ahead (read-ahead.ts): the pieces of each agy store whose session is not kept as it is now. */
export async function paneStoresAhead(store: Store, runId: string, entries: readonly Pick<EntryLike, "id" | "kind" | "data">[], cli: unknown): Promise<void> {
  if (String(cli) !== AGY_CLI) return;
  for (const { path, digest, own } of agyStores(statesOf(entries))) {
    const key = `${runId}\0${path}`;
    const hit = sessionsRead.get(store.origin)?.get(key);
    if (hit?.digest !== digest) {
      await withPieces(store, runId, own);
      continue;
    }
    const found = foundAhead.get(store) ?? new Map<string, Read>();
    foundAhead.set(store, found.set(key, hit));
  }
}

/** The sessions of an agy pane's conversation stores (agyStores), each store's pieces read whole (the package's
 *  stateFiles, as a claim restores them, its last good set when the mirror stopped). */
async function agySessions(store: Store, runId: string, entries: readonly StateEntry[]): Promise<[string, Conversation | null][]> {
  const stores = agyStores(entries);
  if (stores.length === 0) return [];
  // A serve without the ACP package (an older install) reads no store.
  const acp = await import("@parcha/agentrun-harness-acp").catch(() => undefined);
  if (!acp) return [];
  const out: [string, Conversation | null][] = [];
  for (const { path, digest, chars, own } of stores) {
    const session = await sessionOf(store, runId, path, digest, chars, async () => {
      const bytes = acp.stateFiles(await withPieces(store, runId, own), { lastGood: true }).get(path);
      return bytes ? agyConversation(bytes) : null;
    });
    out.push([path, session]);
  }
  return out;
}

/** The sessions the pane's CLI `cli` wrote, each file's (null where its reader read nothing), in the order the journal
 *  first names them, and the conversation of the journal's first entry that holds them. */
async function paneSessions(store: Store, runId: string, entries: readonly EntryLike[], cli: string): Promise<{ files: PaneFile[]; conversationId?: number }> {
  if (cli === AGY_CLI) {
    const first = entries.find((entry) => entry.kind === PANE_STATE);
    if (first === undefined) return { files: [] };
    const read = await agySessions(store, runId, statesOf(entries));
    return { files: read.map(([path, session]) => ({ path, text: "", session })), conversationId: first.conversationId };
  }
  const source = SOURCE_OF[cli];
  const rollouts = entries.filter((entry) => entry.kind === ROLLOUT);
  if (source === undefined || rollouts.length === 0) return { files: [] };
  const files = new Map<string, string[]>();
  for (const entry of rollouts) {
    const { path, text } = (entry.data ?? {}) as { path?: unknown; text?: unknown };
    if (typeof path !== "string" || typeof text !== "string") continue;
    const pieces = files.get(path) ?? [];
    pieces.push(text);
    files.set(path, pieces);
  }
  const read: PaneFile[] = [];
  for (const [path, pieces] of files) {
    const text = pieces.join("");
    read.push({ path, text, session: await transcriptSession(store, runId, source, path, text) });
  }
  return { files: read, conversationId: rollouts[0]!.conversationId };
}

/** When `entry` was written (ms), as the entry says (`data.at`, a model message's timestamp); undefined when it says none. */
const atOf = (entry: EntryLike): number | undefined => {
  const at = (entry.data as { at?: unknown } | undefined)?.at ?? entry.model?.[0]?.timestamp;
  return typeof at === "number" ? at : undefined;
};

/** `entries` (run `runId`'s journal in `store`, in log order) with the conversation the pane's CLI `cli` wrote, read from
 *  its mirrored transcripts, placed among them by time: each of its entries before the first of the journal's written
 *  after it. `entries` as they are for a run that mirrored none, or a CLI whose transcript no reader reads. */
export async function withPaneTranscripts(store: Store, runId: string, entries: readonly EntryLike[], cli: unknown): Promise<readonly EntryLike[]> {
  const sessions = await paneSessions(store, runId, entries, String(cli));
  if (sessions.files.length === 0) return entries;
  const journaled = new Set(entries.flatMap((entry) => (entry.kind === KINDS.callStart && typeof (entry.data as { tool?: unknown } | undefined)?.tool === "string" ? [(entry.data as { tool: string }).tool] : [])));
  const conversationId = sessions.conversationId;
  // A sub-agent's file is a conversation of its own, its rows nested under the call that started it: that call's result
  // names the child's conversation (`details.conversationId`), which the timeline adopts as a subagent's (timeline.ts),
  // and says when it answered as the child started (`details.spawnOnly`): the timeline then says no "Subagent done".
  const children = paneChildren(String(cli), sessions.files);
  const conversationOf = (file: number) => (children.has(file) ? CHILD_BASE + (children.get(file)!.sameAs ?? file) : conversationId);
  const spawned = new Map<string, { readonly conversationId: number; readonly spawnOnly?: true }>();
  for (const [child, link] of children) if (link.parent !== undefined && link.callId && link.sameAs === undefined) spawned.set(`${link.parent}:${link.callId}`, { conversationId: CHILD_BASE + child, ...(link.spawnOnly ? { spawnOnly: true } : {}) });
  const said: EntryLike[] = [];
  sessions.files.forEach(({ session }, file) => {
    const base = ID_BASE + file * PER_FILE;
    if (!session || (children.has(file) && !children.get(file)!.callId)) return;
    const conv = conversationOf(file);
    entriesOf({ ...session, turns: ownTurns(session.turns, journaled, String(cli) === AGY_CLI ? agyCallKey : mcpCallKeyOf) }).forEach((entry, i) => {
      const message = entry.model?.[0] as { role?: string; toolCallId?: string; details?: unknown } | undefined;
      const child = message?.role === "toolResult" && message.toolCallId ? spawned.get(`${file}:${message.toolCallId}`) : undefined;
      const model = child === undefined ? entry.model : [{ ...message, details: { ...objectOf(message!.details), ...child } }, ...(entry.model ?? []).slice(1)];
      said.push({ ...entry, ...(model ? { model: model as EntryLike["model"] } : {}), id: base + i, ...(conv !== undefined ? { conversationId: conv } : {}) });
    });
  });
  if (said.length === 0) return entries;
  // By time, each file's in its own order where two say the same time.
  const pending = said.map((entry, i) => ({ entry, i, at: atOf(entry) ?? 0 })).sort((a, b) => a.at - b.at || a.i - b.i);
  const out: EntryLike[] = [];
  let next = 0;
  for (const entry of entries) {
    const at = atOf(entry);
    if (at !== undefined) while (next < pending.length && pending[next]!.at <= at) out.push(pending[next++]!.entry);
    out.push(entry);
  }
  while (next < pending.length) out.push(pending[next++]!.entry);
  return out;
}
