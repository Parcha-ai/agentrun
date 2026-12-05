// A pane run's conversation on its timeline: what its CLI (Codex, pi, Claude Code) wrote in its own transcript, read
// from the run's journal. The runner mirrors each transcript file there as it grows (runner/pane-loop.ts mirrorThreads:
// ROLLOUT entries, a file's path under the CLI's sessions folder and the whole lines it gained). The importer's reader
// of that CLI reads the file joined again (memoryFile: from memory, never written to a disk), and its turns become the
// same pi entries an imported run's journal holds (import-entries.ts), so a pane run's prompts, answers, thinking and
// tool calls read as a headless run's do.
//
// What the server journaled itself stays the server's: a call of the pane's MCP servers is journaled by the runner
// (pane-mcp.ts, its input and output redacted, its status the gate's), so the transcript's copy of it is left out; a
// request's cost is the run's booking (runner.request and runner.turn), never the transcript's figure. The transcript's
// entries are placed among the journal's by time. An agy pane keeps its state in a database, not a transcript: no
// reader reads it yet, and its run shows what it showed.
import { createHash } from "node:crypto";
import { memoryFile, readSession, type Session, type Turn } from "@parcha/agentrun-import";
import { CLAUDE_CLI, CODEX_CLI, PI_CLI } from "../attach-clis.js";
import { entriesOf } from "../import-entries.js";
import { KINDS } from "../runner/journal-kinds.js";
import { ROLLOUT } from "../runner/pane-rollout.js";
import type { EntryLike } from "../timeline/index.js";

/** The importer's source that reads each pane CLI's transcript. */
const SOURCE_OF: Readonly<Record<string, string>> = { [CODEX_CLI]: "codex", [PI_CLI]: "pi", [CLAUDE_CLI]: "claude-code" };

/** A transcript entry's id: above any id a journal gives (pi-durable counts from 1), one block per file in the order the
 *  journal first names it, then the turn's index in its file. A file only ever gains lines at its end, so each turn keeps
 *  its id (its timeline row its id) as the transcript grows. */
const ID_BASE = 2 ** 44;
const PER_FILE = 2 ** 24;

/** Whether the file at `path` (under the CLI's sessions folder) is a conversation the run's timeline shows: a Claude Code
 *  subagent's (<session>/subagents/...) is not, as its parent's call that started it shows it. */
const shown = (cli: string, path: string): boolean => cli !== CLAUDE_CLI || !path.includes("/subagents/");

/** The `server.tool` a transcript's call of an MCP tool names, as the runner journals it (pane-mcp.ts): Claude Code and
 *  pi name it `mcp__server__tool`, Codex `server__tool` or `server.tool`. undefined for a name of no such shape. */
export function mcpCallName(name: string): string | undefined {
  const named = /^mcp__(.+?)__(.+)$/.exec(name) ?? /^([A-Za-z0-9_-]+?)__(.+)$/.exec(name) ?? /^([A-Za-z0-9_-]+)\.(.+)$/.exec(name);
  return named ? `${named[1]}.${named[2]}` : undefined;
}

/** `turns` without the calls the runner journaled itself (`journaled`, by `server.tool`), their results, and an answer
 *  left with nothing to show. (A request's cost is never read from here: a pane's run reads its booking, journal.ts.) */
export function ownTurns(turns: readonly Turn[], journaled: ReadonlySet<string>): Turn[] {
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
      const name = mcpCallName(call.name);
      if (name === undefined || !journaled.has(name)) return true;
      dropped.add(call.id);
      return false;
    });
    if (!turn.text && calls.length === 0 && turn.error === undefined && turn.calls.length > 0) continue;
    out.push({ ...turn, calls });
  }
  return out;
}

/** Sessions read, by their transcript's bytes: a live pane's timeline is rendered again at each mirror (2 s), and a file
 *  that did not grow is not read again. */
const read = new Map<string, Session | null>();
const READ_KEPT = 64;

async function sessionOf(source: string, path: string, text: string): Promise<Session | null> {
  const key = createHash("sha256").update(`${source}\0${path}\0`).update(text).digest("hex");
  if (read.has(key)) return read.get(key)!;
  const file = memoryFile(path, Buffer.from(text, "utf8"));
  // A transcript its reader can't read shows nothing of itself, never a timeline that fails.
  const session = await readSession(file.file, source).catch(() => null);
  file.drop();
  read.set(key, session);
  if (read.size > READ_KEPT) read.delete(read.keys().next().value!);
  return session;
}

/** When `entry` was written (ms), as the entry says (`data.at`, a model message's timestamp); undefined when it says none. */
const atOf = (entry: EntryLike): number | undefined => {
  const at = (entry.data as { at?: unknown } | undefined)?.at ?? entry.model?.[0]?.timestamp;
  return typeof at === "number" ? at : undefined;
};

/** `entries` (a run's journal, in log order) with the conversation the pane's CLI `cli` wrote, read from its mirrored
 *  transcripts, placed among them by time: each of its entries before the first of the journal's written after it.
 *  `entries` as they are for a run that mirrored none, or a CLI whose transcript no reader reads. */
export async function withPaneTranscripts(entries: readonly EntryLike[], cli: unknown): Promise<readonly EntryLike[]> {
  const source = SOURCE_OF[String(cli)];
  const rollouts = entries.filter((entry) => entry.kind === ROLLOUT);
  if (source === undefined || rollouts.length === 0) return entries;
  const files = new Map<string, string[]>();
  for (const entry of rollouts) {
    const { path, text } = (entry.data ?? {}) as { path?: unknown; text?: unknown };
    if (typeof path !== "string" || typeof text !== "string" || !shown(String(cli), path)) continue;
    const pieces = files.get(path) ?? [];
    pieces.push(text);
    files.set(path, pieces);
  }
  const journaled = new Set(entries.flatMap((entry) => (entry.kind === KINDS.callStart && typeof (entry.data as { tool?: unknown } | undefined)?.tool === "string" ? [(entry.data as { tool: string }).tool] : [])));
  const conversationId = rollouts[0]!.conversationId;
  const said: EntryLike[] = [];
  let file = 0;
  for (const [path, pieces] of files) {
    const session = await sessionOf(source, path, pieces.join(""));
    const base = ID_BASE + file++ * PER_FILE;
    if (!session) continue;
    entriesOf({ ...session, turns: ownTurns(session.turns, journaled) }).forEach((entry, i) => said.push({ ...entry, id: base + i, ...(conversationId !== undefined ? { conversationId } : {}) }));
  }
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
