// GET /runs/{id}/export: an ended run as the `agentrun.share/1` bundle, the one document a share page renders and a share
// host stores (tl-share's share-design.md §1-§3). Split as #3431's agent package is: `exportBundle` is pure (allowlist,
// caps, scrub, digest) over plain data, and `gatherRunExport` reads that data through the server's own served functions
// (the run view, its served Timeline rows, a workflow's graph, its files) and the run's cut, read last.
//
// Every string the bundle carries from the run is cut by the scrubber (secret-cut.ts scrub, cut mode) with the run's held
// values, and again holding what a dump it cut printed (dumpedValues); object keys are structure and are not cut. The
// document is then read back: a count-mode scrub of its own bytes that finds a value no restore declared fails the export
// closed. So does any scrub that answers `{ok:false}` or throws: `ExportFailed`, which the route answers 500 with no body,
// its log line naming what threw by its class (never its words). A scrub past its time budget is the run's size, the same
// every time: 413 export_too_large, as a bundle over its cap is. The server makes the bundle in its export worker
// (export-pool.ts exportOffLoop), never on its own event loop: `bundleOf` is the work, on plain data alone.
//
// A cut record carries where the cut is (an RFC 6901 pointer, the span in the cut string), its rule, kind, whether it may
// be restored and its shape, and an id made of the run, the pointer, the rule and its ordinal there: never of the value.
// `restore` names cut ids to keep in place (the scrubber's `keep`, asked of restorable cuts alone): a restored cut moves
// to `restored`. An id of a cut that is not restorable, or of no cut, refuses the export (400): nothing is restored then.
import { createHash } from "node:crypto";
import { packageSha256 } from "./agent-package.js";
import { ApiError } from "./errors.js";
import { type Cut, type ScrubCount, SCRUB_BUDGET_MS, SCRUB_RULES, scrubFailure, ScrubOverBudget, scrubWith, type ScrubLimits, type ScrubOptions, type ScrubResult } from "./secret-cut.js";
import { type CommandFacts, commandFacts, isPlaceholder } from "./secret-rules.js";
import { type CallContext, callContexts, effectContext, rowOutput } from "./share-context.js";
import { WITHHELD_SIGN_IN } from "./run-view.js";
import { GIVEN } from "./question-answers.js";
import { cutFileText } from "./run-file-cut.js";
import { UNREAD_FILES } from "./run-manifest.js";
import { INPUTS_DIR } from "./inputs-dir.js";
import { CALL_RESULT_CHARS } from "./timeline/index.js";
import { keyShaped } from "./secret-name.js";
import { stable } from "./validate.js";

/** The run view's fields a share carries (share-design §1, the `run` allowlist, store-view.ts viewOfRun); every other
 *  field is dropped. `imported_from` carries its `source` alone. */
export const SHARE_RUN_FIELDS = ["kind", "status", "state", "title", "created_at", "ended_at", "result", "error", "review", "cost", "stopped_for", "budget_refused_calls", "effort", "approvals"] as const;

export const SHARE_FORMAT = "agentrun.share/1";
/** The scrubber's version as the bundle names it: its interface (tl-share's CONTRACT-scrub-beta1.md). */
export const SCRUBBER_VERSION = 1;

/** The caps: the whole document as an imported package's (template-source.ts IMPORT_LIMITS.packageBytes); each text
 *  file as an import's (import.ts MAX_FILE_BYTES), their total, and how many. */
export const EXPORT_CAPS = Object.freeze({ documentBytes: 8 * 1024 * 1024, fileBytes: 256 * 1024, filesBytes: 4 * 1024 * 1024, files: 200 });
export type ExportCaps = typeof EXPORT_CAPS;

/** The scrubber's rules, named: sha256 over each rule's `id:kind`, one a line. A host reads which rules cut a bundle. */
export const SCRUB_RULES_DIGEST = createHash("sha256").update(SCRUB_RULES.map((rule) => `${rule.id}:${rule.kind}`).join("\n")).digest("hex");

/** A cut of the bundle: where it is, its rule and kind, whether a preview may restore it, its shape. Never its value. */
export type CutRecord = { id: string; at: string; start: number; end: number; rule: string; kind: Cut["kind"]; restorable: boolean; shape: string };
/** A restored cut: its value is in place again, at `start`-`end` of the string at `at`. */
export type RestoredRecord = { id: string; at: string; start: number; end: number; rule: string; kind: Cut["kind"] };
export type Omitted = { what: "file"; path: string; why: "binary" | "too_large" | "over_total" | "over_count" | "unreadable" } | { what: "files"; why: "list_truncated" | "uncounted" } | { what: "recordings"; why: "never" };

/** A run's file the export may carry: its path, its size as listed, and its bytes up to `limit` (read only when it fits). */
export type ExportFile = { readonly path: string; readonly size: number; readonly unreadable?: boolean; read(limit: number): Promise<Uint8Array> };

/** The scrubber in cut mode: `scrub` itself, or a test's stand-in. */
export type CutScrub = (text: string, opts: ScrubOptions & { mode: "cut" }) => Promise<ScrubResult>;

export interface ExportInput {
  readonly runId: string;
  /** The run's agent: its name (its id, revision and definition never travel). */
  readonly agent: { readonly name: string };
  /** The run as GET /runs/{id} serves it (store-view.ts viewOverStore): the allowlist is taken of it. */
  readonly view: Readonly<Record<string, unknown>>;
  /** Its Timeline rows as served (run-timeline-served.ts servedTimelineRows). */
  readonly rows: readonly unknown[];
  /** Output strings inherit the call context indexed by tool_use_id. Without this map, rows supply no context. */
  readonly contexts?: ReadonlyMap<string, CallContext>;
  /** A workflow run's graph as GET /runs/{id}/graph serves it; null for an agentic run. */
  readonly graph: Readonly<Record<string, unknown>> | null;
  readonly files: readonly ExportFile[];
  /** Whether the run's file list was cut at its cap (run-reads-over-store.ts listRunFiles `truncated`). */
  readonly filesTruncated: boolean;
  /** Whether the run's cut is its census's (run-cut.ts `censusDigest`): its end erased what its caller handed it, so its
   *  cut set no longer holds those values. Its census says where they sat in a file's text, never in a name, so no file is
   *  carried or named (as listRunFiles under `cut=run` names none): `files` is never read, and `omitted` says "uncounted". */
  readonly filesUncounted?: boolean;
  /** The run's cut set (run-cut.ts runCutValues), read after everything above. */
  readonly held: readonly string[];
  /** Cut ids to keep in place. */
  readonly restore: readonly string[];
  /** This server's version. */
  readonly version: string;
  readonly scrub?: CutScrub;
  readonly caps?: Partial<ExportCaps>;
  /** Each scrub's time budget, in ms (secret-cut.ts SCRUB_BUDGET_MS when not given): a test's. */
  readonly budgetMs?: number;
}

/** What `bundleOf` makes the bundle of: the input with its files read (filesOf), plain data alone, so a worker can take it.
 *  `scrub`, a function, is a test's and stays on the thread that holds it. */
export type BundleInput = Omit<ExportInput, "files" | "filesTruncated" | "filesUncounted"> & { readonly listed: Listed };
/** The files the caps let through, as text, and every other one in `omitted`. */
export type Listed = { readonly carried: readonly { path: string; content: string }[]; readonly omitted: readonly Omitted[] };

/** The export failed closed: a scrub answered `{ok:false}` or threw, or the read-back found a value. No bundle. */
export class ExportFailed extends Error {
  /** Why, in this module's words (and what threw, by its class). */
  readonly why: string;
  constructor(why: string) {
    super(`the export failed closed: ${why}`);
    this.name = "ExportFailed";
    this.why = why;
  }
}

/** A scrub past its time budget: this run is too large to export, and it would be the next time too. */
const overBudget = (): ApiError =>
  new ApiError("export_too_large", `This run's bundle takes the scrubber longer than its time budget (${SCRUB_BUDGET_MS / 1000} s a scrub) to cut and read back; nothing of it is sent, so it does not export.`);

/** `why` and what threw (secret-cut.ts scrubFailure) as the export's failure: export_too_large for a scrub past its
 *  budget, else ExportFailed. */
const failedOn = (why: string, error: unknown): Error => (error instanceof ScrubOverBudget ? overBudget() : new ExportFailed(`${why} (${scrubFailure(error)})`));

const RESTORE_ID = /^c_[0-9a-f]{16}$/;
/** The most ids one `restore=` may name. */
const RESTORE_MAX = 1000;

/** The cut ids `?restore=` names: comma-separated, the parameter repeated or not, each once. Anything that is not an id is
 *  a 400, its text never quoted (a person may paste a value there). */
export function restoreIdsOf(url: URL): string[] {
  const ids = url.searchParams.getAll("restore").flatMap((value) => value.split(",")).map((id) => id.trim()).filter((id) => id !== "");
  if (ids.some((id) => !RESTORE_ID.test(id))) throw new ApiError("bad_request", "restore takes cut ids (c_ and 16 hex digits), comma-separated, as the bundle's cuts name them");
  const unique = [...new Set(ids)];
  if (unique.length > RESTORE_MAX) throw new ApiError("bad_request", `restore names at most ${RESTORE_MAX} cut ids`);
  return unique;
}

/** A cut's id: the run, the string's pointer, the rule and the ordinal of that rule's cuts in that string. */
const cutId = (runId: string, at: string, rule: string, ordinal: number): string =>
  `c_${createHash("sha256").update(`${runId}\u0000${at}\u0000${rule}\u0000${ordinal}`).digest("hex").slice(0, 16)}`;

/** An RFC 6901 pointer's token for `key`. */
const token = (key: string | number): string => String(key).replace(/~/g, "~0").replace(/\//g, "~1");

/** What a string is cut knowing: its call's (CallContext), and whether it is lines flattened onto one (the run's title). */
type CutContext = CallContext & { readonly flattened?: true };

/** The run's allowlisted view: SHARE_RUN_FIELDS (those it has), and `imported_from` with its `source` alone. */
function runOf(view: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const run: Record<string, unknown> = {};
  for (const field of SHARE_RUN_FIELDS) if (Object.hasOwn(view, field)) run[field] = view[field];
  const imported = view.imported_from as { source?: unknown } | null | undefined;
  run.imported_from = imported && typeof imported.source === "string" ? { source: imported.source } : null;
  return run;
}

/** The fields of the graph's `run` a share carries: its status, pause and times. Its id, agent and revision are dropped,
 *  as the run allowlist drops them. */
const GRAPH_RUN_FIELDS = ["status", "paused", "startedAt", "endedAt"] as const;

/** A workflow run's graph as its route serves it, but for its `read_at` (the read's own time: it would make two exports
 *  of one run differ) and its run's ids. */
function graphOf(graph: Readonly<Record<string, unknown>> | null): Record<string, unknown> | null {
  if (!graph) return null;
  const { read_at: _readAt, run, ...rest } = graph;
  if (run === null || typeof run !== "object") return rest;
  const kept: Record<string, unknown> = {};
  for (const field of GRAPH_RUN_FIELDS) if (Object.hasOwn(run, field)) kept[field] = (run as Record<string, unknown>)[field];
  return { ...rest, run: kept };
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });
/** `bytes` as text when they are UTF-8 with no NUL byte (a text file), else undefined. */
function textOf(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}

/** The files the caps let through, path-sorted, as text; every other one in `omitted` with why. A file over a cap is never
 *  read; one read is read no further than its cap. */
export async function filesOf(files: readonly ExportFile[], truncated: boolean, uncounted: boolean, caps: ExportCaps): Promise<{ carried: { path: string; content: string }[]; omitted: Omitted[] }> {
  const carried: { path: string; content: string }[] = [];
  const omitted: Omitted[] = [];
  if (uncounted) return { carried, omitted: [{ what: "files", why: "uncounted" }, { what: "recordings", why: "never" }] };
  let total = 0;
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const skip = (why: Extract<Omitted, { what: "file" }>["why"]) => void omitted.push({ what: "file", path: file.path, why });
    if (file.unreadable) skip("unreadable");
    else if (file.size > caps.fileBytes) skip("too_large");
    else if (total + file.size > caps.filesBytes) skip("over_total");
    else if (carried.length >= caps.files) skip("over_count");
    else {
      // A file a tool made private, or swapped for a link, since it was listed is left out, as the listing leaves it.
      const bytes = await file.read(caps.fileBytes + 1).catch(() => undefined);
      const text = bytes && textOf(bytes);
      if (bytes === undefined) skip("unreadable");
      else if (bytes.length > caps.fileBytes) skip("too_large");
      else if (total + bytes.length > caps.filesBytes) skip("over_total");
      else if (text === undefined) skip("binary");
      else {
        total += bytes.length;
        carried.push({ path: file.path, content: text });
      }
    }
  }
  if (truncated) omitted.push({ what: "files", why: "list_truncated" });
  omitted.push({ what: "recordings", why: "never" });
  return { carried, omitted };
}

/** A NAME=value a dump printed, its value quoted or bare, read two ways, and both held: bare to the end of its line, its
 *  trailing blanks left out (an env listing prints a value with spaces as it is: APP_TOKEN=abc def=ghi), and bare to the
 *  next blank and NAME= on the line (a process listing, `ps eww`, and a listing flattened onto one line, a run's title,
 *  print their assignments one after another). Holding both only holds more. */
const ASSIGNMENTS = [
  /(?<![A-Za-z0-9_$])([A-Za-z_][A-Za-z0-9_]{0,127})=("[^"\n]*"|'[^'\n]*'|[^\s"'](?:[^\n]*\S)?)/g,
  /(?<![A-Za-z0-9_$])([A-Za-z_][A-Za-z0-9_]{0,127})=("[^"\n]*"|'[^'\n]*'|[^\s"'](?:[^\n]*?\S)??(?=\s+[A-Za-z_][A-Za-z0-9_]{0,127}=|[^\S\n]*(?:\n|$)))/g,
] as const;
const QUOTED = /^(["'])([^]*)\1$/;

/** What the dumps a pass cut held, to hold when the bundle is cut again: each assignment whole, as it was printed, and its
 *  value alone where its name is a key's (secret-name.ts keyShaped) and the value is no placeholder (isPlaceholder, a
 *  value in no code). The scrubber drops a held value under MIN_SECRET, as it drops any. */
function dumpedValues(dumped: readonly string[]): string[] {
  const values = new Set<string>();
  for (const text of dumped) {
    for (const assignment of ASSIGNMENTS) {
      for (const [whole, name, printed] of text.matchAll(assignment)) {
        values.add(whole);
        const value = QUOTED.exec(printed!)?.[2] ?? printed!;
        if (keyShaped(name!) && !isPlaceholder(value, { name: name!, code: false })) values.add(value);
      }
    }
  }
  return [...values];
}

/** The two Timeline sentences that name a runner (runner/adapter-loop.ts claimedByEntry, timeline.ts's RUN_RESUMED row).
 *  A runner's name is its machine's hostname, its process id and a nonce (runner/runner.ts runnerName), and a laptop's
 *  hostname often names its owner, which no scrub rule reads as personal: a share says a runner ran the run, and its build,
 *  never which runner. The owner's own Timeline keeps the name. */
const RUNNER_NAMED: readonly (readonly [RegExp, string])[] = [
  [/^Run by runner [^]* \(agentrun ([^()]*)\)$/, "Run by a runner (agentrun $1)"],
  [/^Resumed after its runner \([^]*\) was lost$/, "Resumed after its runner was lost"],
];

function rowsShared(rows: readonly unknown[]): unknown[] {
  return rows.flatMap((row) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return [row];
    const { kind, summary } = row as Record<string, unknown>;
    if (kind !== "phase" || typeof summary !== "string") return [row];
    const named = RUNNER_NAMED.find(([pattern]) => pattern.test(summary));
    // Sandbox policy is for the owner. Keep the anonymized claim row and omit standalone
    // policy phases, whose summaries also describe the runner's settings.
    if (named) {
      const { sandbox, ...shared } = row as Record<string, unknown>;
      return [{ ...shared, summary: summary.replace(named[0], named[1]) }];
    }
    return "sandbox" in row ? [] : [row];
  });
}

/** What a person gave to a run from their device as an answer, as the run's own messages keep it (run-export-store.ts):
 *  the folder of each such message; `unknown`, whether one of them names none. */
export type Given = { readonly folders: readonly string[]; readonly unknown: boolean };

/** The folder of a run's given files as a path, in a call's arguments: `inputs/...`, or `inputs` as a word of its own. */
const IN_ARGUMENTS = /(?:^|\\[nrt]|[^\w.-])inputs(?![\w.-])/i;
/** The same in what a call printed, where the bare word is prose unless a line holds nothing else. */
const IN_OUTPUT = /(?:^|\\[nrt]|[^\w.-])inputs[\\/]|^\s*inputs\s*$/im;
const says = (value: unknown, what: RegExp): boolean =>
  typeof value === "string" ? what.test(value) : value !== null && typeof value === "object" && Object.entries(value).some(([key, item]) => IN_OUTPUT.test(key) || says(item, what));
/** The rows that are somebody's words: a person's, and the agent's own. Every other row tells of a call or of the server. */
const WORDS = new Set(["user_message", "text_block", "thinking", "final_answer"]);
/** What a row of a call that touched a given file keeps: where it stands, which tool it was, how it ended and what it cost. */
const CALL_KEEPS = ["id", "timestamp", "created_at", "kind", "agent_label", "tool_name", "tool_use_id", "tool_status", "seq", "conversation_id", "round", "parent_tool_use_id", "origin", "source", "phase", "refused", "interrupted", "usage"] as const;
const NOT_SHARED = "not shared: it touched files given to this run";
/** A message's line that lists its files. Ours, and never a person's answer: each of those is quoted after a start of our
 *  own (answerText). */
const FILES_LINE = (line: string) => line.startsWith("Files for this message") || line.startsWith(UNREAD_FILES);

/** What a share carries of a run where a person gave something from their device as an answer (device-answers.ts), without it:
 *  the files of its message's folder, the line that lists them, and the arguments and output of every call that touched
 *  the folder of given files. The row says that something was given and is not shared. What the agent wrote of it stays. */
export function withoutGiven<T extends { rows: readonly unknown[]; files: readonly ExportFile[]; contexts: ReadonlyMap<string, CallContext> }>(shared: T, calls: readonly unknown[], given: Given): T {
  type Row = Record<string, unknown>;
  const isRow = (row: unknown): row is Row => row !== null && typeof row === "object" && !Array.isArray(row);
  const gave = (row: Row) => Array.isArray(row.answers) && row.answers.some((one) => one?.given);
  const { folders } = given;
  // A row that says something was given, in a run whose messages name no folder for it: nothing given to the run is shared.
  const every = given.unknown || (!folders.length && shared.rows.some((row) => isRow(row) && gave(row)));
  if (!every && !folders.length) return shared;
  const theirs = (path: string) => path.startsWith(`${INPUTS_DIR}/`) && (every || folders.some((folder) => path.startsWith(`${folder}/`)));

  // The calls that touched the folder, by either their arguments or their output. One whose arguments can't be read did, and so did the
  // call that made one that did: its output may hold the other's.
  const touched = new Set<string>();
  const parents = new Map<string, Set<string>>();
  const touches = (row: Row) => says([row.tool_input, row.tool_input_preview], IN_ARGUMENTS) || says([row.tool_result_text, row.tool_result_preview, row.text, row.summary, row.path], IN_OUTPUT);
  for (const row of [...calls, ...shared.rows]) {
    if (!isRow(row) || typeof row.tool_use_id !== "string") continue;
    const { tool_use_id: id, parent_tool_use_id: parent } = row;
    if (typeof parent === "string") parents.set(id, (parents.get(id) ?? new Set()).add(parent));
    if (touches(row)) touched.add(id);
  }
  for (const row of calls) if (isRow(row) && row.kind === "tool_use" && typeof row.tool_use_id === "string" && unread(row.tool_input)) touched.add(row.tool_use_id);
  for (const id of touched) for (const parent of parents.get(id) ?? []) touched.add(parent);

  const callOf = (row: Row) => (typeof row.tool_use_id === "string" ? row.tool_use_id : typeof row.id === "string" ? /^approval:(.+?)(?::after)?(?::outcome)?$/.exec(row.id)?.[1] : undefined);
  const rows = shared.rows.map((row) => {
    if (!isRow(row)) return row;
    if (row.kind === "user_message") return messageShared(row, gave(row), folders, every);
    if (WORDS.has(String(row.kind))) return row;
    const call = callOf(row);
    if (!(call !== undefined && touched.has(call)) && !touches(row)) return row;
    const kept: Row = Object.fromEntries(Object.keys(row).filter((key) => row[key] === null).map((key) => [key, null]));
    for (const key of CALL_KEEPS) if (key in row) kept[key] = row[key];
    return { ...kept, summary: `${typeof row.tool_name === "string" ? row.tool_name : "A step"}: ${NOT_SHARED}`, text: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null };
  });
  return { ...shared, rows, files: shared.files.filter((one) => !theirs(one.path)), contexts: new Map([...shared.contexts].filter(([id]) => !touched.has(id))) };
}

/** Whether a call's arguments were withheld, or are long enough to have been cut before their end (timeline.ts inputShown). */
const unread = (input: unknown): boolean => input === undefined || JSON.stringify(input).length >= CALL_RESULT_CHARS;

/** A person's message in a share: without the line that lists its files, unless every folder it names is another message's
 *  (a message cut short may end inside the name), and with no more than that something was given. */
function messageShared(row: Record<string, unknown>, gave: boolean, folders: readonly string[], every: boolean): unknown {
  const named = (line: string) => [...line.matchAll(/"(inputs\/[^"/]+)\//g)].map((one) => one[1]!);
  const listed = (line: string) => FILES_LINE(line) && (gave || every || !named(line).length || named(line).some((folder) => folders.includes(folder)));
  const clean = (text: unknown) => (typeof text !== "string" ? text : text.split("\n").filter((line) => !listed(line)).map((line) => (gave && line.startsWith(GIVEN) ? `${GIVEN}something from their device, not shared` : line)).join("\n").trimEnd());
  const answers = gave ? { answers: (row.answers as Record<string, unknown>[]).map(({ given: _given, ...one }) => one) } : {};
  return { ...row, ...answers, ...("text" in row ? { text: clean(row.text) } : {}), ...("summary" in row ? { summary: clean(row.summary) } : {}) };
}

/** The bundle of one ended run: its body (canonical JSON, byte-identical for the same run) and its sha256. Throws
 *  ExportFailed when any scrub fails or the read-back finds a value, ApiError 400 for a restore id it can't honour, and
 *  ApiError 413 for a document over its cap. */
export async function exportBundle(input: ExportInput): Promise<{ body: string; sha256: string }> {
  const { files, filesTruncated, filesUncounted, ...rest } = input;
  const listed = await filesOf(files, filesTruncated, filesUncounted === true, { ...EXPORT_CAPS, ...input.caps });
  return bundleOf({ ...rest, listed });
}

/** exportBundle's work once its files are read: every scrub, the digest and the read-back. */
export async function bundleOf(input: BundleInput): Promise<{ body: string; sha256: string }> {
  const caps: ExportCaps = { ...EXPORT_CAPS, ...input.caps };
  const limits: ScrubLimits = input.budgetMs === undefined ? {} : { budgetMs: input.budgetMs };
  const cutPass: CutScrub = input.scrub ?? ((text, opts) => scrubWith(SCRUB_RULES, text, opts, limits));
  const restore = new Set(input.restore);
  // Each file's path and text as the served cut read shows them (listRunFiles' `name` under cut=run, cutRunFile's text),
  // before the scrubber reads them: a held value the scrubber's own reading misses (wrapped over line breaks, re-encoded)
  // is withheld there. A census-cut run carries no file at all (filesOf), so no census applies here.
  const { listed } = input;
  // One pass cuts every string the bundle carries with the run's held values and `more`. A dump's cut (an env listing, a
  // .env file's text) drops its output whole by its command, so the values it held are known only once it fires: each
  // NAME=value it printed, and the bare value where the name is a key's (dumpedValues). Those values said again elsewhere
  // (the answer that quotes them, the message that wrote them, a file) are cut only by holding them, so a pass that found a
  // dump is run again holding them too, from the start: what comes before the dump in the body is cut as what comes after
  // it. A run with no dump is cut once. A string the first pass found a dump in holds, the second time, only those of them it
  // says outside its dumps (`outside`, by pointer, found as the read-back finds them: saidOutside): a held value inside a
  // dump would label the cut as held. The command still causes the entire dump to be cut.
  // A call's command read once (commandFacts) for every string of its output: each row's or effect's context is one
  // object for all of its strings, and this export's alone, so its facts go when the export does (both passes share it).
  const facts = new WeakMap<CutContext, CommandFacts>();
  const factsOf = (context: CutContext, command: string): CommandFacts => {
    let made = facts.get(context);
    if (made === undefined) facts.set(context, (made = commandFacts(command)));
    return made;
  };
  const cutWith = async (more: readonly string[], outside?: ReadonlyMap<string, readonly string[]>) => {
    const held = [...input.held, ...more];
    const dumped: string[] = [];
    const outsides = new Map<string, string[]>();
    // `source` is the path as the run wrote it, never written into the bundle: the scrubber reads a file's content knowing
    // it (a `.env.<held value>` file is still an env file, cut whole), and the bundle carries the cut path alone.
    const carried = listed.carried.map((file) => ({ path: cutFileText(file.path, held), source: file.path, content: cutFileText(file.content, held) }));
    const omitted = listed.omitted.map((one) => (one.what === "file" ? { ...one, path: cutFileText(one.path, held) } : one));
    const kind = String(input.view.kind);
    // What is cut: everything that came from the run. The format and source are this server's own words.
    const parts: Record<string, unknown> = {
      agent: { name: input.agent.name, kind },
      run: runOf(input.view),
      rows: rowsShared(input.rows),
      graph: graphOf(input.graph),
      files: carried.map((file) => ({ path: file.path, content: file.content })),
      omitted,
    };

    const cuts: CutRecord[] = [];
    const restored: RestoredRecord[] = [];
    const seen = new Map<string, boolean>(); // every cut's id: whether it is restorable
    // `restoring` false: every cut stays cut, whatever the restore names (the files' choice, below).
    const cutString = async (text: string, at: string, context?: CutContext, restoring = true): Promise<string> => {
      // keep() is asked of restorable cuts alone, in the order of the string's cuts; a rule's cuts are all of one kind, so
      // counting a rule's cuts here gives the ordinals the records below are named by.
      const asked = new Map<string, number>();
      const keep = (cut: Readonly<Cut>): boolean => {
        const ordinal = asked.get(cut.rule) ?? 0;
        asked.set(cut.rule, ordinal + 1);
        return restoring && restore.has(cutId(input.runId, at, cut.rule, ordinal));
      };
      let result: ScrubResult;
      try {
        const said = outside?.get(at);
        const heldHere = said === undefined ? held : [...input.held, ...(await saidOutside(said, more, limits))];
        result = await cutPass(text, { mode: "cut", held: heldHere, keep, ...(context?.path !== undefined ? { path: context.path } : {}), ...(context?.command !== undefined ? { command: context.command, commandFacts: factsOf(context, context.command) } : {}), ...(context?.flattened ? { flattened: true } : {}) });
      } catch (error) {
        throw failedOn("a scrub threw", error);
      }
      // A test's stand-in may answer no `why`.
      if (!result.ok) throw result.overBudget ? overBudget() : new ExportFailed(result.why ? `a scrub failed (${result.why})` : "a scrub failed");
      // The dumps the scrubber found, whatever kind names the cut each falls in: a held value printed in a listing names
      // its cut held. The other assignments in the same listing still contribute values to hold.
      const { dumps } = result;
      if (dumps.length) {
        dumped.push(...dumps.map((span) => text.slice(span.start, span.end)));
        // The string's text between its dumps (in order and apart), each piece on its own.
        const pieces: string[] = [];
        let from = 0;
        for (const span of dumps) {
          pieces.push(text.slice(from, span.start));
          from = span.end;
        }
        outsides.set(at, [...pieces, text.slice(from)]);
      }
      const ordinals = new Map<string, number>();
      for (const cut of result.cuts) {
        const ordinal = ordinals.get(cut.rule) ?? 0;
        ordinals.set(cut.rule, ordinal + 1);
        const id = cutId(input.runId, at, cut.rule, ordinal);
        if (cut.outStart === undefined || cut.outEnd === undefined) throw new ExportFailed("a cut has no span in its output");
        seen.set(id, cut.restorable);
        if (cut.kept) {
          if (!cut.restorable || !restore.has(id)) throw new ExportFailed("a cut was kept that no restore named");
          restored.push({ id, at, start: cut.outStart, end: cut.outEnd, rule: cut.rule, kind: cut.kind });
        } else cuts.push({ id, at, start: cut.outStart, end: cut.outEnd, rule: cut.rule, kind: cut.kind, restorable: cut.restorable, shape: cut.shape });
      }
      return result.text;
    };
    // Walk keys in canonical order. Every nested string inherits the context of the call that produced the output.
    const walk = async (value: unknown, at: string, context?: CallContext): Promise<unknown> =>
      typeof value === "string" ? cutString(value, at, context) : each(value, at, (item, here) => walk(item, here, context));
    // An array's items or an object's fields, each walked by `child` with its key; anything else as walk takes it.
    const each = async (value: unknown, at: string, child: (item: unknown, at: string, key: string) => Promise<unknown>): Promise<unknown> => {
      if (Array.isArray(value)) {
        const out: unknown[] = [];
        for (const [index, item] of value.entries()) out.push(await child(item, `${at}/${index}`, String(index)));
        return out;
      }
      if (value !== null && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value).sort()) out[key] = await child((value as Record<string, unknown>)[key], `${at}/${token(key)}`, key);
        return out;
      }
      return typeof value === "string" ? walk(value, at) : value;
    };
    // A row whose fields hold a call's output (a result's preview and summary, an approval outcome's text: share-context.ts
    // rowOutput): those fields cut with the call's context, its other fields without. The pointers are the same either way.
    const contexts = input.contexts ?? new Map<string, CallContext>();
    const walkRow = (row: unknown, at: string): Promise<unknown> => {
      const output = rowOutput(row, contexts);
      return output === undefined ? walk(row, at) : each(row, at, (item, here, key) => walk(item, here, (output.fields as readonly string[]).includes(key) ? output.context : undefined));
    };
    // A workflow's call (graph `effects[i]`): its output cut with its own tool's and input's context, the rest without.
    const walkEffect = (effect: unknown, at: string): Promise<unknown> => {
      const context = effectContext(effect);
      return context === undefined ? walk(effect, at) : each(effect, at, (item, here, key) => walk(item, here, key === "output" ? context : undefined));
    };
    // The run's title is its first message flattened onto one line (runs-over-store.ts prepareLaunch): it is cut as such,
    // so a transcript's env command and its output, one line there, is still a dump (secret-cut.ts ScrubOptions.flattened).
    const walkPart = (key: string, value: unknown, at: string): Promise<unknown> =>
      key === "run" ? each(value, at, (item, here, field) => (field === "title" && typeof item === "string" ? cutString(item, here, { flattened: true }) : walk(item, here)))
        : key === "rows" ? each(value, at, walkRow)
        : key === "graph" ? each(value, at, (item, here, field) => (field === "effects" ? each(item, here, walkEffect) : walk(item, here)))
        : walk(value, at);
    // A file's content is cut knowing its path (a .env* file or one under ~/.ssh is dropped whole); then its bytes and digest
    // are the carried text's. The caps hold for those bytes, as a share host checks them: a cut can make a file longer than it
    // was read (a marker longer than the value), so one whose cut text is over the file cap, or the files' total, is left out
    // as filesOf leaves one out, its cuts with it. Which files are carried, and so each one's index (in its cut ids), is
    // decided with every cut in place, never with a restore: a restore can make a file shorter or longer, and if it moved a
    // file in or out, a cut id the owner picked would name another file's value. A restore that then puts a carried file
    // over a cap is refused. Files are cut first so their omissions are cut with the rest of `omitted`; their records still
    // follow every other part's, in the order the body is written in.
    const cutFile = async (file: { path: string; source: string; content: string }, index: number, restoring: boolean) => {
      const before = { cuts: cuts.length, restored: restored.length, seen: new Set(seen.keys()) };
      const path = await cutString(file.path, `/files/${index}/path`, undefined, restoring);
      const content = await cutString(file.content, `/files/${index}/content`, { path: file.source }, restoring);
      const undo = () => {
        cuts.splice(before.cuts);
        restored.splice(before.restored);
        for (const id of [...seen.keys()]) if (!before.seen.has(id)) seen.delete(id);
      };
      return { path, content, bytes: Buffer.byteLength(content), undo };
    };
    const files: Record<string, unknown>[] = [];
    const fileOf = (cut: { path: string; content: string; bytes: number }) => ({ path: cut.path, bytes: cut.bytes, sha256: packageSha256([{ path: cut.path, encoding: "utf8", content: cut.content }]), encoding: "utf8", content: cut.content });
    const chosen: { path: string; source: string; content: string }[] = [];
    let total = 0;
    for (const file of carried) {
      const cut = await cutFile(file, chosen.length, false);
      const over = cut.bytes > caps.fileBytes ? "too_large" : total + cut.bytes > caps.filesBytes ? "over_total" : undefined;
      if (over || restore.size) cut.undo();
      if (over) {
        omitted.push({ what: "file", path: file.path, why: over });
        continue;
      }
      total += cut.bytes;
      chosen.push(file);
      if (!restore.size) files.push(fileOf(cut));
    }
    if (restore.size) {
      total = 0;
      for (const [index, file] of chosen.entries()) {
        const cut = await cutFile(file, index, true);
        total += cut.bytes;
        if (cut.bytes > caps.fileBytes || total > caps.filesBytes) throw new ApiError("bad_request", `With these cuts restored, a file this run's bundle carries is over the share caps (${caps.fileBytes} bytes a file, ${caps.filesBytes} in all). Nothing was restored.`);
        files.push(fileOf(cut));
      }
    }
    const fileCuts = cuts.splice(0);
    const fileRestored = restored.splice(0);
    // The omissions in their order: files by path, then the listing's and the recordings'.
    const byPath = (a: Omitted, b: Omitted) => (a.what !== "file" || b.what !== "file" ? 0 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    parts.omitted = [...omitted.filter((one) => one.what === "file").sort(byPath), ...omitted.filter((one) => one.what !== "file")];
    const cutParts: Record<string, unknown> = {};
    for (const key of Object.keys(parts).sort()) {
      if (key !== "files") cutParts[key] = await walkPart(key, parts[key], `/${key}`);
    }
    cuts.push(...fileCuts);
    restored.push(...fileRestored);
    return { cutParts, files, cuts, restored, seen, dumped, outsides };
  };
  let pass = await cutWith([]);
  const more = dumpedValues(pass.dumped).filter((value) => !input.held.includes(value));
  if (more.length) pass = await cutWith(more, pass.outsides);
  const holding = [...input.held, ...more];
  const { cutParts, files, cuts, restored, seen } = pass;

  // Every id the restore named must be a restorable cut's: the scrubber kept those, and only those.
  const refused = input.restore.filter((id) => seen.get(id) !== true);
  if (refused.length) {
    const unrestorable = refused.filter((id) => seen.get(id) === false);
    throw new ApiError("bad_request", unrestorable.length
      ? `${unrestorable.join(", ")} ${unrestorable.length === 1 ? "is a cut" : "are cuts"} of a known key format, a value this server holds, or a dump: not restorable. Nothing was restored.`
      : `This run's bundle has no cut ${refused.join(", ")}. Nothing was restored.`);
  }

  const doc: Record<string, unknown> = {
    format: SHARE_FORMAT,
    source: { agentrun: input.version, scrubber: { version: SCRUBBER_VERSION, rules: SCRUB_RULES_DIGEST } },
    ...cutParts,
    files,
    cuts,
    restored,
  };
  const sha256 = createHash("sha256").update(stable(doc)).digest("hex");
  const body = stable({ ...doc, sha256 });
  if (Buffer.byteLength(body) > caps.documentBytes) throw new ApiError("export_too_large", `This run's bundle is over ${caps.documentBytes} bytes; nothing of it is cut short, so it does not export.`);
  await readBack(restored.length ? stable(maskedOf(doc, restored)) : body, holding, limits);
  return { body, sha256 };
}

/** `doc` with each restored value cut again, in a copy (its rule's marker in its place, as the cut pass writes it: a label or
 *  personal cut is never a dump, so never a line count): what the read-back reads when a restore put
 *  values back. Each restored span alone is let through, never every restorable find of the document (a value the cut
 *  pass never cuts, an object key, still fails it). */
function maskedOf(doc: Record<string, unknown>, restored: readonly RestoredRecord[]): Record<string, unknown> {
  const copy = structuredClone(doc);
  const byAt = new Map<string, RestoredRecord[]>();
  for (const record of restored) byAt.set(record.at, [...(byAt.get(record.at) ?? []), record]);
  for (const [at, records] of byAt) {
    const parts = at.split("/").slice(1).map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
    const last = parts.pop();
    const parent = parts.reduce<unknown>((into, part) => (into as Record<string, unknown> | undefined)?.[part], copy) as Record<string, unknown> | undefined;
    const text = last === undefined ? undefined : parent?.[last];
    if (typeof text !== "string" || last === undefined || parent === undefined) throw new ExportFailed("a restored record names no string");
    let masked = text;
    for (const record of [...records].sort((a, b) => b.start - a.start)) {
      const marker = SCRUB_RULES.find((rule) => rule.id === record.rule)?.replacement ?? `[redacted:${record.rule}]`;
      masked = `${masked.slice(0, record.start)}${marker}${masked.slice(record.end)}`;
    }
    parent[last] = masked;
  }
  return copy;
}

/** Which of `values` a string says in `pieces` (its text between its dumps, each read on its own), found as the
 *  read-back finds a value: the scrubber's count holding it, so a value said split by a blank, or written in an escape,
 *  is said. A piece that holds none of them is read once. */
async function saidOutside(pieces: readonly string[], values: readonly string[], limits: ScrubLimits): Promise<string[]> {
  const heldIn = async (text: string, held: readonly string[]) => (await scrubWith(SCRUB_RULES, text, { mode: "count", held }, limits)).cuts.some((cut) => cut.kind === "held");
  const said = new Set<string>();
  for (const piece of pieces) {
    if (!(await heldIn(piece, values))) continue;
    for (const value of values) if (!said.has(value) && (await heldIn(piece, [value]))) said.add(value);
  }
  return values.filter((value) => said.has(value));
}

/** The bundle read back as a host reads it: the scrubber's count over its whole text, each restored value masked again
 *  (maskedOf). Any find fails the export: the cut pass left a value. */
async function readBack(body: string, held: readonly string[], limits: ScrubLimits): Promise<void> {
  let result: ScrubCount;
  try {
    result = await scrubWith(SCRUB_RULES, body, { mode: "count", held }, limits);
  } catch (error) {
    throw failedOn("its read-back threw", error);
  }
  if (result.blocked !== false) throw new ExportFailed("its read-back did not clear the bundle");
  if (result.cuts.length) throw new ExportFailed("its read-back found a value the cut pass left");
}

/** What the export reads of a run, each through the function that serves it (the switch wires the server's own). */
export interface ExportReads {
  /** The run as GET /runs/{id} serves it, or undefined for no such run. */
  view(): Promise<Readonly<Record<string, unknown>> | undefined>;
  /** Whether the run is withheld: this server can't read back the sign-in it was handed. */
  withheld(): Promise<boolean>;
  /** Its Timeline rows as served. */
  rows(): Promise<readonly unknown[]>;
  /** Its Timeline rows read with their calls' arguments (calls=true): read only for each call's context
   *  (share-context.ts callContexts). Never carried: they hold a call's whole input and a longer head of its result. */
  calls(): Promise<readonly unknown[]>;
  /** A workflow run's graph as served. */
  graph(): Promise<Readonly<Record<string, unknown>>>;
  /** Its files as listed, each readable, and whether the list was cut at its cap. */
  files(): Promise<{ files: readonly ExportFile[]; truncated: boolean }>;
  /** What a person gave to the run from their device, as its messages keep it. */
  given(): Promise<Given>;
  /** Agent `agentId`'s name. */
  agentName(agentId: string): Promise<string | undefined>;
  /** The run's cut set (run-cut.ts runCutValues). */
  cut(): Promise<{ values: string[]; censusDigest?: string } | "unreadable">;
}

/** Run `runId`'s bundle, gathered: its view, rows, graph (a workflow's) and files, then its cut set, read last (the cut
 *  only grows, so the last read holds every value an earlier read cut by). 409 run_not_final while it is not settled, 403
 *  while it is withheld (before anything else of it is read, and again if its cut can't be read at the end). */
export async function runExport(runId: string, reads: ExportReads, options: Pick<ExportInput, "restore" | "version" | "scrub" | "caps"> & { make?: (input: ExportInput) => Promise<{ body: string; sha256: string }> }): Promise<{ body: string; sha256: string }> {
  const view = await reads.view();
  if (!view) throw new ApiError("not_found", `There is no run ${runId}.`);
  // Settled: terminal, its end in the store, and nothing more of it in flight (its view's poll_after_ms is 0).
  if (view.poll_after_ms !== 0) throw new ApiError("run_not_final", `The run ${runId} has not ended: a run exports once it has.`);
  if (await reads.withheld()) throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  const rows = await reads.rows();
  const calls = await reads.calls();
  const contexts = callContexts(calls);
  const graph = view.kind === "workflow" ? await reads.graph() : null;
  const { files, truncated } = await reads.files();
  const shared = withoutGiven({ rows, files, contexts }, calls, await reads.given());
  const name = (typeof view.agent_id === "string" ? await reads.agentName(view.agent_id) : undefined) ?? "";
  const cut = await reads.cut();
  if (cut === "unreadable") throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  // `make`: the server's export worker (export-pool.ts exportOffLoop); exportBundle on this thread where none is given.
  const { make = exportBundle, ...rest } = options;
  return make({ runId, agent: { name }, view, ...shared, graph, filesTruncated: truncated, filesUncounted: cut.censusDigest !== undefined, held: cut.values, ...rest });
}
