// Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, or rollout-*.jsonl.zst where Codex compressed an older one. A subagent's thread names its parent in its session_meta.
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { addRequest, setUsage } from "../counts.js";
import { type InternalReadOptions, REQUIRE_NEWLINE } from "../internal.js";
import { type FileCursor, type LineSource, LineTooLong, lineReader, type ReadContext, resumes } from "../lines.js";
import { entries, type Locator, type LocatorSize, type Reader, rememberUser } from "../reader.js";
import type { Shape } from "../scan.js";
import { COMPRESSED, isCompressed, openSession, plainName, sessionSize } from "../session-file.js";
import { argsOf, effortOf, isObject, str, textOf, timeOf } from "../text.js";
import type { Turn, Usage } from "../types.js";
import { normalizeUsage } from "../usage.js";

/** Whether the file has user_message events, and its user messages, each with its place among the turns, held to the
 *  file's end. `openAt`: the request the model's output items join, until a result of one of its calls (`openCalls`);
 *  `unpaidAt`, the latest request whose usage has not come (written after its calls' results at times), each by its index
 *  in the read's answers, or a totals read's counts; `records`, whether the file has token_usage_records, with the
 *  responses they counted, and `total`, the last token_count's total; `items`, whether each completed item failed, and
 *  `results`, each tool result by call id, with whether its output said; `provider`, the model provider its session_meta
 *  names; `forkedFrom`, the threads its session_meta says it forked or was spawned from; `replay`, the parent's history
 *  a fork copied in (forkReplay), null when there is none. */
type Own = {
  forkedFrom?: Set<string>;
  replay?: Replay | null;
  looked?: Looked;
  events: boolean;
  held: { index: number; turn: Turn }[];
  openAt?: number;
  unpaidAt?: number;
  openCalls?: string[];
  records: boolean;
  responses: Set<string>;
  total?: string;
  items: Map<string, boolean>;
  results: Map<string, { turn: Extract<Turn, { role: "toolResult" }>; stated: boolean }>;
  provider?: string;
};

// The blocks the Codex CLI adds to a user message, each one of its own elements whole, an AGENTS.md as a heading over its
// <INSTRUCTIONS>; and the bare tags around an image. Only these: a prompt the person wrote as a tagged element is theirs,
// and a block the CLI adds later reads as text until it is named here.
const CODEX_BLOCK = /^\s*(?:#[^\n]*\n\s*)?<([A-Za-z_]+)(?:\s[^>]*)?>[\s\S]*<\/\1>\s*$/;
const CODEX_BLOCKS = new Set(["environment_context", "user_instructions", "INSTRUCTIONS", "turn_aborted", "subagent_notification", "skill", "user_shell_command", "user_action", "recommended_plugins", "codex_internal_context"]);
const IMAGE_TAG = /^\s*<\/?image\b[^>]*>\s*$/;
const typed = (text: string): boolean => !CODEX_BLOCKS.has(CODEX_BLOCK.exec(text)?.[1] ?? "") && !IMAGE_TAG.test(text);
/** The person's words in a Codex user message: "" when the CLI wrote all of it. */
const wordsOf = (content: unknown): string => textOf(Array.isArray(content) ? content.filter((block) => !isObject(block) || typeof block.text !== "string" || typed(block.text)) : content);

// The response items of the model's own output: each of one request, until its usage comes.
const CODEX_OUTPUTS = new Set(["reasoning", "function_call", "custom_tool_call", "web_search_call", "tool_search_call"]);
const CODEX_HEAD = /^(?:Command|Chunk ID|Exit code): /;
const CODEX_EXIT = /^(?:Exit code: |Process exited with code )(-?\d+)$/;
/** Whether a Codex tool call failed, as its output says, else undefined: a structured output's success flag or
 *  metadata.exit_code, the exit code in a shell call's head (the lines before "Output:"), or how a script ended. */
function codexFailed(output: unknown): boolean | undefined {
  if (isObject(output) && typeof output.success === "boolean") return !output.success;
  const text = textOf(isObject(output) && "content" in output ? output.content : output);
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (isObject(parsed) && isObject(parsed.metadata) && typeof parsed.metadata.exit_code === "number") return parsed.metadata.exit_code !== 0;
    } catch {
      // Not JSON: read as text.
    }
  }
  const lines = text.split("\n", 64);
  if (/^Script failed\b/.test(lines[0]!)) return true;
  if (/^Script completed\b/.test(lines[0]!)) return false;
  if (!CODEX_HEAD.test(lines[0]!)) return undefined;
  for (const line of lines) {
    if (line === "Output:") break;
    const code = CODEX_EXIT.exec(line)?.[1];
    if (code !== undefined) return code !== "0";
  }
  return undefined;
}

function readRecord(value: Record<string, unknown>, at: number, { state, keep, add, chain }: ReadContext<Own>): void {
  const { session, names, turns, own: codex, counts } = state;
  const payload = isObject(value.payload) ? value.payload : {};
  // One request's output items are one turn; its usage, when it comes, is that turn's. A usage with no request (a
  // compaction's, one whose output is no item read here) is a turn of its own. Each is held by its index: in the read's
  // answers, or a totals read's counts, each request its model, usage and time alone. A read's request is in the chain
  // too (a totals read keeps none).
  const answer = (): number => {
    if (counts) return addRequest(counts, session.model, undefined, at);
    add({ role: "assistant", text: "", calls: [], at, ...(session.model ? { model: session.model } : {}), ...(state.effort ? { effort: state.effort } : {}) });
    chain?.push({ request: state.answers.length - 1 });
    return state.answers.length - 1;
  };
  const request = (): number => {
    if (codex.openAt === undefined) {
      codex.openAt = codex.unpaidAt = answer();
      codex.openCalls = [];
    }
    return codex.openAt;
  };
  const usageOn = (i: number, tokens: Usage) => (counts ? setUsage(counts, i, tokens) : (state.answers[i]!.usage = tokens));
  // Each request's own counts (a token_count's last_token_usage), never the thread's running total.
  const answered = (usage: unknown, response?: string) => {
    const tokens = normalizeUsage("openai", usage);
    const i = codex.unpaidAt ?? answer();
    if (tokens) usageOn(i, tokens);
    if (response && !counts) state.answers[i]!.key = response;
    codex.openAt = codex.unpaidAt = undefined;
  };
  // A rollout's prompt only grows, but for a compaction, which replaces the history with its summary: the chain holds the
  // requests and the compactions, in their order, and no record ids (a rollout names none to rewind to).
  if (value.type === "compacted") {
    chain?.push({ compact: true });
    return;
  }
  if (value.type === "session_meta") {
    // A fork writes its parent's session_meta after its own (Codex 0.154): one whose id is the thread this rollout forked
    // from is that copy, and says nothing of this rollout. Any other later session_meta still counts, as Codex writes it.
    const id = str(payload.id);
    if (id && codex.forkedFrom?.has(id)) return;
    const parent = parentIn(payload);
    for (const from of [str(payload.forked_from_id), parent]) if (from && from !== id) (codex.forkedFrom ??= new Set()).add(from);
    if (id) session.id = id;
    if (str(payload.cwd)) session.cwd = payload.cwd as string;
    if (str(payload.model_provider)) codex.provider = payload.model_provider as string;
    if (str(payload.parent_thread_id) || (isObject(payload.source) && isObject(payload.source.subagent))) session.child = true;
    if (parent) session.parent = parent;
    return;
  }
  if (value.type === "turn_context") {
    const model = str(payload.model);
    if (model) session.model = model.includes("/") ? model : `${codex.provider ?? "openai"}/${model}`;
    if (!session.cwd && str(payload.cwd)) session.cwd = payload.cwd as string;
    state.effort = effortOf(payload.effort);
    // A new turn: a request left open (aborted) has no usage to come.
    codex.openAt = codex.unpaidAt = undefined;
    return;
  }
  // Each request's usage: a token_usage_record per response where the rollout has them (they also count requests no
  // token_count reports, such as a compaction's), else each token_count whose total moved (one that repeats the last
  // total is no new request).
  if (value.type === "token_usage_record") {
    codex.records = true;
    const id = str(payload.response_id);
    if (id && codex.responses.has(id)) return;
    if (id) codex.responses.add(id);
    return answered(payload.usage, id);
  }
  if (value.type === "event_msg") {
    if (payload.type === "user_message") {
      codex.events = true;
      if (str(payload.message)) add({ role: "user", text: payload.message as string, at });
    } else if (payload.type === "token_count") {
      const info = isObject(payload.info) ? payload.info : undefined;
      if (!info || codex.records) return;
      const total = isObject(info.total_token_usage) ? JSON.stringify(info.total_token_usage) : undefined;
      if (total !== undefined && total === codex.total) return;
      codex.total = total;
      answered(info.last_token_usage);
    } else if (payload.type === "item_completed" && isObject(payload.item) && str(payload.item.id)) {
      // Whether a call failed is its result's turn's: none is kept without turns.
      if (!keep) return;
      // An item's id is its call's in some Codex versions: its status then says whether the call failed.
      const { id, status, exit_code: code } = payload.item;
      const failed = status === "failed" || (typeof code === "number" && code !== 0) ? true : status === "completed" ? false : undefined;
      if (failed === undefined) return;
      codex.items.set(id as string, failed);
      const result = codex.results.get(id as string);
      if (result && !result.stated) result.turn.isError = failed;
    } else if (payload.type === "task_complete") session.state = "completed";
    else if (payload.type === "turn_aborted") session.state = "stopped";
    else if (payload.type === "error") session.state = "failed";
    return;
  }
  if (value.type !== "response_item") return;
  if (payload.type === "message" && payload.role === "user") {
    const text = wordsOf(payload.content);
    if (text) codex.held.push({ index: turns.length, turn: { role: "user", text, at } });
  } else if (payload.type === "message" && payload.role === "assistant") {
    const text = textOf(payload.content);
    if (!text) return;
    const i = request();
    if (keep) {
      const turn = state.answers[i]!;
      turn.text = [turn.text, text].filter(Boolean).join("\n");
    }
  } else if (typeof payload.type === "string" && CODEX_OUTPUTS.has(payload.type)) {
    const i = request();
    if (payload.type !== "function_call" && payload.type !== "custom_tool_call") return;
    const id = String(payload.call_id ?? payload.id ?? "");
    codex.openCalls!.push(id);
    // A totals read keeps no call: the request's counts are all it holds.
    if (counts) return;
    const name = String(payload.name ?? "");
    // A tool's name is for its result's turn: none is kept without turns.
    if (keep) names.set(id, name);
    state.answers[i]!.calls.push({
      type: "toolCall",
      id,
      name,
      arguments: keep ? argsOf(payload.type === "function_call" ? payload.arguments : payload.input) : {},
    });
  } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
    const id = String(payload.call_id ?? "");
    // The model saw a result: what it writes next is another request.
    if (codex.openAt !== undefined && codex.openCalls!.includes(id)) codex.openAt = undefined;
    // A result is a turn alone (no count): none is kept without turns.
    if (!keep) return;
    const output = isObject(payload.output) && "content" in payload.output ? payload.output.content : payload.output;
    const stated = codexFailed(payload.output);
    const turn = {
      role: "toolResult" as const,
      callId: id,
      name: names.get(id) ?? "",
      // Without turns, no output text: the result is kept for whether it failed, in the result and the cursor alike.
      text: keep ? textOf(output) : "",
      isError: stated ?? codex.items.get(id) ?? false,
      at,
    };
    codex.results.set(id, { turn, stated: stated !== undefined });
    add(turn);
  }
}

/** What record reads of a line in a totals read (LineSource.fields). A call's arguments and output, and an item's
 *  output, are left out: a totals read keeps no call's arguments nor result; so is everything of the records it reads
 *  nothing of (compacted, reasoning's encrypted content). */
const FIELDS = {
  type: true,
  payload: {
    type: true,
    id: true,
    cwd: true,
    model_provider: true,
    parent_thread_id: true,
    forked_from_id: true,
    source: true,
    model: true,
    effort: true,
    response_id: true,
    usage: true,
    message: true,
    info: true,
    rate_limits: true,
    item: { id: true },
    role: true,
    content: [{ type: true, text: true, content: true }],
    call_id: true,
  },
} as const satisfies Shape;

// A forked rollout (session_meta's forked_from_id, or a spawned subagent's thread_spawn parent) can begin with a copy of
// its parent's history, token_counts and all, written at the fork's time: Codex 0.130 and 0.145 do. Those requests are
// the parent's, counted where the parent's rollout is read; read again here they would count twice. Which of the fork's
// leading usages are copies is ccusage's rule (MIT; ryoppippi/ccusage rust/adapters/codex/src/parser/replay_filter.rs,
// replay.rs, README.md "Forked rollouts"), ported here, its code not copied:
// - The window: the fork's usages up to its own boundary, the first token_usage_record or thread_settings_applied that
//   names the fork's own thread (Codex 0.152 stamps them); a spawned subagent's first record naming no thread ends it
//   too, as spawned subagents never copy the parent's records. No boundary: the whole rollout.
// - The window's leading usages are matched against the parent's usages from before the fork's time: the longest run
//   equal to that stream's start, or to its end (the history a parent kept after it compacted), is copied. Beyond
//   ccusage: against each older ancestor's too, up the forked_from chain, as a fork of a fork can copy history its
//   parent's rollout never wrote but an older ancestor's holds (a subagent of a subagent, Codex 0.144–0.153, copies the
//   root thread's). The longest run against any of them is copied: every one is counted where that ancestor is read.
// - Usage between the first marker naming another thread and the boundary is copied as well, when the parent is read.
// - A parent whose rollout is not under the home has nothing to match: the usages count (ccusage warns and counts).
// - Beyond ccusage: siblings (two subagents of one parent, say) can each copy the same history their parent never wrote,
//   each copy the only record of it but the other. A usage in a fork's window that no ancestor holds is keyed by its root
//   thread (the top of its forked_from chain) and its token_count as written: its usage, the running total it left and
//   the rate limits read with it, which a copy repeats verbatim and two requests made apart do not; a key already read is
//   a copy, counted where it was first read: the earliest rollout, as the import reads rollouts in their paths' order,
//   which start with their time. Only the window's leading run, after any ancestor's copy: once a usage of the fork
//   counts, no later one is a sibling's copy. Found before the fork's lines are read, as an ancestor's copy is, so the
//   copied turns' answers open no requests of the fork's.
// A usage is a token_count whose total moved, by its last_token_usage; records with a response id are never copies here.

/** A fork's copy (forkReplay): the usages to skip, by ordinal, the last of them, the usages read so far, and the total
 *  the last skipped one left; `open`, whether the file ended before its copy's end could be known, so a read of more of it
 *  finds the copy again (codex.read). `root`, the thread its usages are keyed under for siblings' copies, and `end`, the
 *  ordinal its window ends at (none: the whole rollout). */
type Replay = { skip: [number, number][]; until: number; seen: number; total?: string; open: boolean; root?: string; end?: number; requireNewline?: true };

/** A usage's key under its root thread, as `seen` holds it: its token_count's counts and rate limits, hashed short, as a
 *  record index keeps each key whole. */
function sharedKey(root: string, value: Record<string, unknown>): string {
  const payload = isObject(value.payload) ? value.payload : {};
  const written = `${root}\n${JSON.stringify(payload.info ?? null)}\n${JSON.stringify(payload.rate_limits ?? null)}`;
  return `c:${createHash("sha256").update(written).digest("base64url").slice(0, 22)}`;
}

/** The parent a fork's read looked for, and the rollout it read for it: null when there was none to read; `up`, the
 *  same for each older ancestor it went on to (none on a cursor written before reads looked past the parent). */
type Ancestor = { parent: string; path: string | null; tailMark?: string };
type Looked = Ancestor & { up?: Ancestor[] };
/** How many ancestors a fork's copy is matched against, its parent first. */
const ANCESTORS = 8;

const usageFields = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"] as const;

/** A token_count's usage as a key, when the count is a usage (its total moved from `last.total`, which it moves on), else
 *  undefined. Two requests with the same counts are the same key: as ccusage compares them. */
function usageOf(value: Record<string, unknown>, last: { total?: string }): string | undefined {
  const payload = isObject(value.payload) ? value.payload : undefined;
  if (value.type !== "event_msg" || payload?.type !== "token_count" || !isObject(payload.info)) return undefined;
  const { info } = payload;
  const total = isObject(info.total_token_usage) ? JSON.stringify(info.total_token_usage) : undefined;
  if (total !== undefined && total === last.total) return undefined;
  last.total = total;
  const use = isObject(info.last_token_usage) ? info.last_token_usage : undefined;
  const counts = usageFields.map((field) => {
    const n = use?.[field];
    return typeof n === "number" ? n : 0;
  });
  // No usage when every count but the total is 0, as ccusage's CodexRawUsage::is_empty has it: a fork's first
  // token_count can carry only a total_tokens, and that is no request of the parent's to match.
  return counts.slice(0, -1).some((n) => n > 0) ? counts.join(",") : undefined;
}

/** The longest run at the start of `child` equal to the start of `parent`, or to its end. */
function copiedLength(parent: string[], child: string[]): number {
  const pattern = child.slice(0, parent.length);
  let prefix = 0;
  while (prefix < pattern.length && pattern[prefix] === parent[prefix]) prefix += 1;
  if (!pattern.length) return 0;
  // The longest start of `pattern` that `parent` ends with: a prefix function over it, run along the parent's end.
  const fail = new Array<number>(pattern.length).fill(0);
  for (let i = 1, k = 0; i < pattern.length; i += 1) {
    while (k > 0 && pattern[i] !== pattern[k]) k = fail[k - 1]!;
    if (pattern[i] === pattern[k]) k += 1;
    fail[i] = k;
  }
  let matched = 0;
  for (const use of parent.slice(parent.length - pattern.length)) {
    while (matched > 0 && use !== pattern[matched]) matched = fail[matched - 1]!;
    if (use === pattern[matched]) matched += 1;
    if (matched === pattern.length) break;
  }
  return Math.max(prefix, matched);
}

/** A rollout's lines, parsed, each record that is a JSON object. A line longer than `maxLine` bytes ends the reading with
 *  LineTooLong before it is decoded, as the line reader's does (a read pool's worker bounds its heap so). Its file is
 *  closed however the reading stops. */
async function* recordsOf(file: string, maxLine = Number.POSITIVE_INFINITY, requireNewline = false, onTail?: () => void): AsyncGenerator<Record<string, unknown>> {
  const handle = await openSession(file);
  const parsed = (bytes: Buffer): Record<string, unknown> | undefined => {
    try {
      const value: unknown = JSON.parse(bytes.toString("utf8"));
      return isObject(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    let rest: Buffer[] = [];
    let restBytes = 0;
    let offset = 0;
    for (let at = 0; ; ) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, at);
      if (!bytesRead) break;
      at += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      let from = 0;
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, from)) {
        if (restBytes + nl - from > maxLine) throw new LineTooLong(file, offset, restBytes + nl - from, maxLine);
        const whole = rest.length ? Buffer.concat([...rest, chunk.subarray(from, nl)]) : chunk.subarray(from, nl);
        rest = [];
        restBytes = 0;
        offset += whole.length + 1;
        from = nl + 1;
        const value = parsed(whole);
        if (value) yield value;
      }
      if (from < chunk.length) {
        restBytes += chunk.length - from;
        if (restBytes > maxLine) throw new LineTooLong(file, offset, restBytes, maxLine);
        // A copy: the buffer is read into again.
        rest.push(Buffer.from(chunk.subarray(from)));
      }
    }
    if (rest.length) {
      if (requireNewline) onTail?.();
      else {
        const last = parsed(Buffer.concat(rest));
        if (last) yield last;
      }
    }
  } finally {
    await handle.close();
  }
}

/** A rollout's first line as a JSON object, read alone (up to 16 MiB), so a rollout that is no fork is not streamed for
 *  it. Longer than `maxLine` bytes, it ends the read with LineTooLong before it is decoded. */
async function firstRecord(file: string, maxLine = Number.POSITIVE_INFINITY): Promise<Record<string, unknown> | undefined> {
  const handle = await openSession(file);
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for (let position = 0; position < 16 * 1024 * 1024; ) {
      const chunk = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      const end = chunk.subarray(0, bytesRead).indexOf(10);
      chunks.push(chunk.subarray(0, end === -1 ? bytesRead : end));
      bytes += end === -1 ? bytesRead : end;
      if (bytes > maxLine) throw new LineTooLong(file, 0, bytes, maxLine);
      if (end !== -1) break;
      position += bytesRead;
    }
    try {
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return isObject(value) ? value : undefined;
    } catch {
      return undefined;
    }
  } finally {
    await handle.close();
  }
}

/** An ancestor's usages, each with its time, as its rollout holds them: as many kept as a fork has ancestors, as forks
 *  under one chain are read one after another, each going up the whole of it. */
type AncestorUsages = { mark: string; requireNewline: boolean; uses: string[]; ats: (number | undefined)[]; tailMark?: string };
const parentUsages = new Map<string, AncestorUsages>();
const fileMark = ({ dev, ino, size, mtimeMs }: Stats): string => `${dev}:${ino}:${size}:${mtimeMs}`;

async function usagesOf(file: string, maxLine: number | undefined, requireNewline: boolean): Promise<AncestorUsages> {
  const mark = fileMark(await stat(file));
  const kept = parentUsages.get(file);
  if (kept?.mark === mark && kept.requireNewline === requireNewline) return kept;
  const out: AncestorUsages = { mark, requireNewline, uses: [], ats: [] };
  const last: { total?: string } = {};
  for await (const value of recordsOf(file, maxLine, requireNewline, () => { out.tailMark = mark; })) {
    const use = usageOf(value, last);
    if (use === undefined) continue;
    out.uses.push(use);
    out.ats.push(timeOf(value.timestamp));
  }
  parentUsages.delete(file);
  parentUsages.set(file, out);
  if (parentUsages.size > ANCESTORS) parentUsages.delete(parentUsages.keys().next().value!);
  return out;
}

/** A rollout's thread id, from its name: rollout-<time>-<id>.jsonl, or .jsonl.zst compressed. */
const ROLLOUT_ID = /-([0-9a-f-]{36})\.jsonl(?:\.zst)?$/i;

/** Every rollout under a sessions directory by the thread id its name ends with, in the order a walk of its
 *  year/month/day directories meets them. */
async function rolloutsUnder(sessions: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const year of await entries(sessions)) {
    if (!year.isDirectory()) continue;
    for (const month of await entries(join(sessions, year.name))) {
      if (!month.isDirectory()) continue;
      for (const day of await entries(join(sessions, year.name, month.name))) {
        if (!day.isDirectory()) continue;
        const dir = join(sessions, year.name, month.name, day.name);
        for (const entry of await entries(dir)) {
          const id = entry.isFile() && entry.name.startsWith("rollout-") ? ROLLOUT_ID.exec(entry.name)?.[1] : undefined;
          if (id) (out.get(id) ?? out.set(id, []).get(id)!).push(join(dir, entry.name));
        }
      }
    }
  }
  // The plain rollout first where Codex left both (compressing it): the one it writes, as the listing reads it.
  for (const paths of out.values()) paths.sort((a, b) => Number(isCompressed(a)) - Number(isCompressed(b)));
  return out;
}

/** The parent's rollout: in the sessions directory `file` is under, named by the parent's id, on its UUIDv7 date (a
 *  day either side, as the directories are local dates) else anywhere there. Anywhere is one walk of the directory per
 *  import (`lookups`), however many forks look there, found or not. Not archived_sessions: the import reads no rollout
 *  there, and a copy of a parent it does not read is the only count of that history. */
async function parentFile(file: string, parent: string, lookups?: Map<string, unknown>): Promise<string | undefined> {
  const sessions = dirname(dirname(dirname(dirname(file))));
  const ms = /^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(parent) ? Number.parseInt(parent.replace(/-/g, "").slice(0, 12), 16) : Number.NaN;
  if (Number.isFinite(ms)) {
    for (const shift of [0, -1, 1]) {
      const dir = join(sessions, ...new Date(ms + shift * 86_400_000).toISOString().slice(0, 10).split("-"));
      const names = (await entries(dir)).filter((entry) => entry.isFile() && entry.name.startsWith("rollout-") && join(dir, entry.name) !== file).map((entry) => entry.name);
      const name = names.find((n) => n.endsWith(`-${parent}.jsonl`)) ?? names.find((n) => n.endsWith(`-${parent}.jsonl${COMPRESSED}`));
      if (name) return join(dir, name);
    }
  }
  const key = `codex:rollouts:${sessions}`;
  let index = lookups?.get(key) as Promise<Map<string, string[]>> | undefined;
  if (!index) {
    index = rolloutsUnder(sessions);
    lookups?.set(key, index);
  }
  // As the tree was when listed: a parent archived or deleted since is found missing when read (forkReplay).
  return (await index).get(parent)?.find((path) => path !== file);
}

/** The rollout parentFile finds for `parent` now, when it is there to read; else null. */
async function parentNow(file: string, parent: string, lookups?: Map<string, unknown>): Promise<string | null> {
  const path = await parentFile(file, parent, lookups);
  return path ? stat(path).then(() => path, () => null) : null;
}

/** The thread a session_meta payload says its rollout forked, or was spawned, from. */
function forkedFromIn(payload: Record<string, unknown>): string | undefined {
  const spawn = isObject(payload.source) && isObject(payload.source.subagent) && isObject(payload.source.subagent.thread_spawn) ? payload.source.subagent.thread_spawn : undefined;
  return str(payload.forked_from_id) ?? str(spawn?.parent_thread_id);
}

/** Whether each ancestor a fork's last read looked for is still where that read found it, or still missing. A cursor
 *  from before reads looked past the parent (no `up`) is not: a read from the start finds a copy of an older ancestor's
 *  history, which that cursor's counts hold twice. */
async function sameAncestors(file: string, looked: Looked, lookups?: Map<string, unknown>): Promise<boolean> {
  if (!looked.up) return false;
  for (const { parent, path, tailMark } of [looked, ...looked.up]) {
    if ((await parentNow(file, parent, lookups)) !== path) return false;
    // A parent can acquire a count when it finishes its line. Match the fork's copy against the parent again.
    if (path && tailMark !== undefined && (await stat(path).then(fileMark, () => undefined)) !== tailMark) return false;
  }
  return true;
}

/** The ancestors' history `file` copied in, when it is a fork that did: read before the fork's own lines, so its
 *  records read as copies (record). And the ancestors it looked for, when it did, so a read going on from its cursor can
 *  tell whether one has come or gone since. With the import's `seen`, the leading usages after that copy whose keys an
 *  earlier rollout under the same root holds are copies too (siblings'). Lines past `maxLine` bytes, in the fork or an
 *  ancestor, end it with LineTooLong. */
async function forkReplay(file: string, { lookups, maxLine, seen, [REQUIRE_NEWLINE]: requireNewline = false }: InternalReadOptions = {}): Promise<{ replay: Replay | null; looked?: Looked }> {
  const first = await firstRecord(file, maxLine);
  const payload = isObject(first?.payload) ? first.payload : undefined;
  if (first?.type !== "session_meta" || !payload) return { replay: null };
  const own = str(payload.id)?.trim() || undefined;
  const spawn = isObject(payload.source) && isObject(payload.source.subagent) && isObject(payload.source.subagent.thread_spawn) ? payload.source.subagent.thread_spawn : undefined;
  const spawnedBy = str(spawn?.parent_thread_id);
  const parent = forkedFromIn(payload);
  // A rollout that names its history's base reads it by reference, copying none; one named <thread>_<rollout> whose
  // id is the thread goes on with that thread, as no fork.
  if (!parent || payload.history_base !== undefined) return { replay: null };
  const named = /-([0-9a-f-]{36})_([0-9a-f-]{36})\.jsonl$/i.exec(basename(plainName(file)));
  if (named && named[1] !== named[2] && own === named[1]) return { replay: null };
  const records = recordsOf(file, maxLine, requireNewline);
  let looked: Looked | undefined;
  try {
    await records.next();
    const forkedAt = timeOf(first.timestamp);
    let streams: string[][] | undefined;
    let root: string | undefined;
    // Each ancestor's usages from before the fork's time, its parent first: up the chain while an ancestor's rollout is
    // read and names the thread it forked from, each thread once.
    const ancestorStreams = async () => {
      if (streams) return streams;
      const found: string[][] = [];
      const up: Ancestor[] = [];
      const seen = new Set<string | undefined>([own, parent]);
      for (let thread: string | undefined = parent; thread && up.length < ANCESTORS; ) {
        const path = await parentFile(file, thread, lookups);
        // An ancestor gone or unreadable by the time it is read (the walk's index is the import's, listed once) is one
        // the import does not count: the fork's copy is the only count of that history, as when there is none.
        const unread = (error: unknown) => {
          if (error instanceof LineTooLong) throw error;
          return undefined;
        };
        const read = path ? await usagesOf(path, maxLine, requireNewline).catch(unread) : undefined;
        up.push({ parent: thread, path: read ? path! : null, ...(read?.tailMark === undefined ? {} : { tailMark: read.tailMark }) });
        if (!read) break;
        const { uses, ats } = read;
        const cut = forkedAt === undefined ? -1 : ats.findIndex((t) => t !== undefined && t > forkedAt);
        found.push(cut === -1 ? uses : uses.slice(0, cut));
        const head = await firstRecord(path!, maxLine).catch(unread);
        const next = head?.type === "session_meta" && isObject(head.payload) ? forkedFromIn(head.payload) : undefined;
        thread = seen.has(next) ? undefined : next;
        seen.add(next);
      }
      looked = { ...up[0]!, up: up.slice(1) };
      root = up.at(-1)!.parent;
      return (streams = found);
    };
    const uses: string[] = [];
    const last: { total?: string } = {};
    let foreign: number | undefined;
    let boundary: number | undefined;
    // Where the fork's window ends, when the read saw it: its own marker, or a spawned subagent's first record.
    let end: number | undefined;
    let marked = false;
    // Whether each usage's key under the root is one an earlier rollout's read holds; none once the fork's
    // token_usage_records count in place of its token_counts.
    const held: boolean[] = [];
    let recorded = false;
    // Whether the read reached the file's end with the copy's end unknown: no own marker, and the run could still grow.
    let ended = true;
    // For each ancestor, whether the usages so far are its first ones, and where in its usages they could start a run
    // that ends at its end: while either holds for any ancestor the usages so far are a copied run, so the read goes on,
    // to the usage after the longest such run ends (a sibling's copy can follow one).
    const runs: { prefix: boolean; starts: number[] }[] = [];
    const matches = (ancestors: string[][], use: string): boolean => {
      const i = uses.length - 1;
      let any = false;
      ancestors.forEach((stream, a) => {
        const run = (runs[a] ??= { prefix: true, starts: [] });
        run.prefix &&= stream[i] === use;
        run.starts = i === 0 ? stream.flatMap((u, j) => (u === use ? [j] : [])) : run.starts.filter((j) => j + i < stream.length && stream[j + i] === use);
        any ||= run.prefix || run.starts.length > 0;
      });
      return any;
    };
    for await (const value of records) {
      const p = isObject(value.payload) ? value.payload : undefined;
      const marker = value.type === "token_usage_record" ? "record" : value.type === "event_msg" && p?.type === "thread_settings_applied" ? "settings" : undefined;
      if (marker) {
        const thread = str(p?.thread_id)?.trim() || undefined;
        if (thread) marked = true;
        if (marker === "record") recorded = true;
        if (thread && thread === own) {
          boundary = end = uses.length;
          ended = false;
          break;
        }
        if (marker === "record" && !thread && spawnedBy) {
          end = uses.length;
          ended = false;
          break;
        }
        if (thread && own) foreign ??= uses.length;
        continue;
      }
      const use = usageOf(value, last);
      if (use === undefined) continue;
      uses.push(use);
      const copy = matches(await ancestorStreams(), use);
      held.push(!recorded && seen !== undefined && seen.has(sharedKey(root!, value)));
      // Read on only while the usages may still be copies (an ancestor's or a sibling's), or while a thread's marker may
      // yet bound them.
      if (!copy && !held.at(-1) && !marked) {
        ended = false;
        break;
      }
    }
    const window = uses.slice(0, boundary ?? uses.length);
    const skip: [number, number][] = [];
    if (window.length) {
      const copied = Math.max(0, ...(await ancestorStreams()).map((stream) => copiedLength(stream, window)));
      let shared = copied;
      while (shared < window.length && held[shared]) shared += 1;
      if (shared) skip.push([0, shared]);
    }
    if (foreign !== undefined && boundary !== undefined && boundary > foreign && looked?.path) {
      let copiedThrough = boundary;
      const unsealed = looked.tailMark !== undefined || looked.up?.some(({ tailMark }) => tailMark !== undefined);
      if (unsealed) {
        // An unfinished ancestor may still owe usage in this stamped part. Match against sealed history.
        const stamped = uses.slice(foreign, boundary);
        copiedThrough = foreign + Math.max(0, ...(await ancestorStreams()).map((stream) => copiedLength(stream, stamped)));
      }
      if (copiedThrough > foreign) skip.push([foreign, copiedThrough]);
    }
    // Every fork keeps a replay: its usages are keyed under its root, against its siblings' copies.
    await ancestorStreams();
    return {
      replay: { skip, until: skip.length ? Math.max(...skip.map(([, to]) => to)) - 1 : -1, seen: 0, open: ended, root, ...(requireNewline ? { requireNewline } : {}), ...(end !== undefined ? { end } : {}) },
      ...(looked ? { looked } : {}),
    };
  } finally {
    await records.return(undefined);
  }
}

/** Whether a fork's usage numbered `ordinal` is in its window, keyed against its siblings' copies. */
const keyed = (replay: Replay, ordinal: number): boolean => replay.root !== undefined && (replay.end === undefined || ordinal < replay.end);

/** One record: a fork's copy of its parent's history is read as a copy (forkReplay); a turn_context in it still sets
 *  the model and effort, and a usage in it that is no copy counts. A usage in its window that counts is keyed under its
 *  root, so a later sibling's copy of it is found. */
function record(value: Record<string, unknown>, at: number, context: ReadContext<Own>): boolean | void {
  const { own } = context.state;
  const replay = own.replay;
  if (!replay || value.type === "session_meta" || (replay.seen > replay.until && !keyed(replay, replay.seen))) return readRecord(value, at, context);
  const use = usageOf(value, replay);
  if (use !== undefined) {
    const ordinal = replay.seen;
    replay.seen += 1;
    if (!replay.skip.some(([from, to]) => ordinal >= from && ordinal < to)) {
      // A rollout with token_usage_records counts those, not its token_counts: none of its usages is keyed.
      if (keyed(replay, ordinal) && !own.records) {
        const key = sharedKey(replay.root!, value);
        if (!context.seen.has(key)) context.seen.add(key);
      }
      return readRecord(value, at, context);
    }
    own.total = replay.total;
    own.openAt = own.unpaidAt = undefined;
    return false;
  }
  if (replay.seen > replay.until) return readRecord(value, at, context);
  if (value.type === "turn_context") readRecord(value, at, context);
  else if (value.type === "token_usage_record") own.records = true;
  own.openAt = own.unpaidAt = undefined;
  return false;
}

const spec: LineSource<"codex", Own> = {
  source: "codex",
  name: "Codex",
  harness: "codex",
  async files(home, env, progress) {
    const out: string[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
      for (const entry of await entries(dir)) {
        if (entry.isDirectory() && depth < 3) await walk(join(dir, entry.name), depth + 1);
        else if (entry.isFile() && depth === 3 && /^rollout-.*\.jsonl(\.zst)?$/.test(entry.name)) out.push(join(dir, entry.name));
        progress?.();
      }
    };
    // CODEX_HOME where the environment names it, else ~/.codex.
    await walk(join(env?.CODEX_HOME || join(home, ".codex"), "sessions"), 0);
    // A rollout once: where Codex left it both plain and compressed (compressing it), the plain one, which it writes.
    const plain = new Set(out.filter((file) => !isCompressed(file)));
    return out.filter((file) => !isCompressed(file) || !plain.has(plainName(file)));
  },
  start: () => ({ events: false, held: [], records: false, responses: new Set(), items: new Map(), results: new Map() }),
  record,
  totals: true,
  fields: FIELDS,
  // 2: a fork's copy of its parent's history (replay, looked, forkedFrom). 1 (never released): the open and unpaid
  // requests by their index (openAt, unpaidAt). 0.1.0-beta.59 or before held them as Answers (open, unpaid), which this
  // record never reads. A cursor of another shape goes on from nothing.
  stateVersion: 2,
  // Older Codex writes each of the person's turns twice, as a user_message event and as a user message; current Codex
  // writes the user message alone. One source per file, so no turn counts twice.
  finish(out, turns, { state: { own }, keep }) {
    if (own.events || !own.held.length) return turns;
    // Held indexes refer to the non-user turns as read. Merge both ordered lists once: inserting each user into the middle
    // of the transcript shifts its remaining turns again and again on a long current-Codex session.
    const ordered: Turn[] = [];
    let next = 0;
    for (const { index, turn } of own.held) {
      rememberUser(out, turn);
      if (keep) {
        while (next < index) ordered.push(turns[next++]!);
        ordered.push(turn);
      }
    }
    if (!keep) return turns;
    while (next < turns.length) ordered.push(turns[next++]!);
    return ordered;
  },
  idOf: (file) => basename(plainName(file), ".jsonl"),
  // A turns: false cursor keeps each held prompt for its count alone: a read resumed from it gives no first prompt.
  forget: (own) => ({ ...own, held: own.held.map(({ index, turn }) => ({ index, turn: { ...turn, text: "" } as Turn })) }),
};

/** The thread a session_meta payload names as the one it ran under. */
function parentIn(payload: Record<string, unknown>): string | undefined {
  const spawn = isObject(payload.source) && isObject(payload.source.subagent) && isObject(payload.source.subagent.thread_spawn) ? payload.source.subagent.thread_spawn : undefined;
  return str(payload.parent_thread_id) ?? str(spawn?.parent_thread_id);
}

/** How much of a rollout parentOf reads at most: its first line, session_meta, holds the instructions the thread ran
 *  with (some 20 KB, more with its tools), read to its end within this. */
const FIRST_LINE_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;

/** The thread a rollout ran under, from its first line alone (session_meta), read to its end but never past
 *  FIRST_LINE_BYTES: what ties a file no one reads whole (over a caller's cap) to its parent, so the parent's run waits
 *  for it. None when that line does not end within it. */
async function parentOf({ file }: Locator): Promise<string | undefined> {
  const handle = await openSession(file);
  try {
    const line: Buffer[] = [];
    for (let at = 0; ; ) {
      if (at >= FIRST_LINE_BYTES) return undefined;
      const chunk = Buffer.alloc(CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, CHUNK_BYTES, at);
      const end = chunk.subarray(0, bytesRead).indexOf(10);
      line.push(chunk.subarray(0, end < 0 ? bytesRead : end));
      at += bytesRead;
      if (end >= 0 || bytesRead < CHUNK_BYTES) break;
    }
    const value: unknown = JSON.parse(Buffer.concat(line).toString("utf8"));
    return isObject(value) && value.type === "session_meta" && isObject(value.payload) ? parentIn(value.payload) : undefined;
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/** A rollout's size as its readers read it, and its last write: a compressed one's decompressed length, so a caller's
 *  size caps (the import's) go by what a read takes. One whose length cannot be had (it does not decompress) keeps its
 *  file's size: its read fails, and it counts as unread, not gone. */
async function sizeOf({ file }: Locator): Promise<LocatorSize | null> {
  const stats = await stat(file).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw error;
  });
  if (!stats) return null;
  return { bytes: isCompressed(file) ? await sessionSize(file).catch(() => stats.size) : stats.size, mtimeMs: stats.mtimeMs };
}

/** Codex's reader over `source` (spec, or a test's variant of it): a read from a rollout's start first finds the parent's
 *  history a fork copied in (forkReplay); a read going on from a cursor has it in the cursor's state. Whether a read goes
 *  on is decided before reading, so each read reads the file once: a rollout the line reader would start over (rewritten
 *  in place), and a fork whose copy was still open where the last read ended and that has grown since, are read from
 *  their start with the copy found again. */
export function codexReader(source: LineSource<"codex", Own>): Reader<"codex", FileCursor> {
  const lines = lineReader(source);
  return {
    ...lines,
    parentOf,
    stat: sizeOf,
    async read(locator, cursor, options: InternalReadOptions = {}) {
      const fresh = async () => {
        const { replay, looked } = await forkReplay(locator.file, options);
        return replay || looked ? lineReader({ ...source, start: () => ({ ...source.start(), replay, ...(looked ? { looked } : {}) }) }).read(locator, undefined, options) : lines.read(locator, undefined, options);
      };
      if (!cursor || !(await resumes(source, locator.file, cursor, options))) return fresh();
      const own = (cursor.state as { own?: Own }).own;
      // A fork cursor keeps the history match it was read with.
      if (own?.replay && Boolean(own.replay.requireNewline) !== Boolean(options[REQUIRE_NEWLINE])) return fresh();
      if (own?.replay?.open === true && (await sessionSize(locator.file)) > cursor.offset) return fresh();
      // An ancestor its last read looked for come or gone since (restored from an archive, archived): what the fork copied
      // counts in one place again, as a read from its start would have it.
      // A fork's cursor whose replay has no root is from before forks keyed their usages for their siblings: read again.
      if (own?.looked && (!own.replay?.root || !(await sameAncestors(locator.file, own.looked, options?.lookups)))) return fresh();
      // Rewritten between the check and this read, the line reader starts over without the copy and says so (resumed
      // false): the caller reads again from nothing (parseHome), and that read is fresh.
      return lines.read(locator, cursor, options);
    },
  };
}

export const codex = codexReader(spec);
/** The source as lineReader takes it (a test reads with it, its fields or not). */
export const codexLines = spec;
