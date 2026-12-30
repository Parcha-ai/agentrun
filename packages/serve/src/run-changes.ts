// What a run changed in files (GET /runs/{id}/changes), so a client draws every step's change from one read and needs no
// timeline with each call whole. Nothing is read from the raw record: a change is a served Timeline row's own arguments
// (run-timeline-served.ts, cut by the run's one cut), compared after the cut. What can't be known is said, never made up:
// a text cut or withheld gives no numbers, and a run that also ran commands is `partial`.
import type { Context } from "@earendil-works/chord/context";
import { diffLines } from "diff";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ApiError } from "./errors.js";
import { runCutValues } from "./run-cut.js";
import { type ServedTimelineDeps, servedTimelineRows } from "./run-timeline-served.js";
import { WITHHELD_SIGN_IN } from "./run-view.js";
import { FINAL_STATES, type Store } from "./store/index.js";
import type { TimelineEvent } from "./timeline/index.js";
import { editArguments } from "./workspace/edit-arguments.js";

/** One step's change of one file. `whole`: the file was written whole, or its texts are not there to compare. */
export interface StepChange { tool_use_id: string; added: number | null; removed: number | null; whole: boolean; patch?: string }
export interface FileChanges { path: string; added: number | null; removed: number | null; steps: StepChange[] }
export interface RunChanges { run_id: string; files: FileChanges[]; partial: boolean; more: number; final: boolean }

/** The most files one read serves, and the most characters of patch for a step and for the answer. Past the last two a
 *  step keeps its numbers and loses its patch. */
export const CHANGED_FILES_MAX = 200;
export const STEP_PATCH_CHARS = 100_000;
export const PATCH_CHARS = 1_000_000;
/** How long comparing two texts may take, for a step and for the run (ms): it is done on the server's one loop. */
export const COMPARE_MS = { step: 50, run: 500 };

/** Calls that change no file of the run's. Any other call may have, so the answer is `partial`. */
const READS: ReadonlySet<string> = new Set(["read", "grep", "glob", "find", "ls", "web_search", "web_fetch", "websearch", "webfetch", "ask_person", "todowrite"]);
const EDITS: ReadonlySet<string> = new Set(["edit", "multiedit"]);
/** A call's tool by its own name: a harness serves the engine's tools as `mcp__hands__edit` or `hands_edit`. Another
 *  server's `edit` is not one of a file here and keeps its whole name. */
const toolOf = (name: string | null): string => (name ?? "").replace(/^(mcp__hands__|hands_)/, "").toLowerCase();

/** A text as the row has all of it. A cut one ends in "..." (timeline/util.ts cut, key-refusal.ts redactedCall), and so may
 *  a whole one: that one is not compared either, since half a change must not look like all of it. */
const known = (value: unknown): value is string => typeof value === "string" && !value.endsWith("...") && value !== "[redacted]";
const linesIn = (text: string): string[] => (text === "" ? [] : (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n"));
const plain = (text: string): string => text.replaceAll("\r\n", "\n");
/** The last line of a piece says nothing of the file's end: with and without its line break it is the same line. */
const ended = (text: string): string => (text === "" || text.endsWith("\n") ? text : `${text}\n`);

/** One place's old and new text as one hunk with its numbers; undefined when there was no time for it. */
function hunkOf(before: string, after: string, ms: number): { added: number; removed: number; patch: string } | undefined {
  const pieces = ms > 0 ? diffLines(ended(plain(before)), ended(plain(after)), { timeout: ms }) : undefined;
  if (!pieces) return undefined;
  const lines: string[] = [];
  let [added, removed, same] = [0, 0, 0];
  for (const piece of pieces) {
    const texts = linesIn(piece.value);
    if (piece.added) added += texts.length;
    else if (piece.removed) removed += texts.length;
    else same += texts.length;
    const mark = piece.added ? "+" : piece.removed ? "-" : " ";
    for (const text of texts) lines.push(`${mark}${text}\n`);
  }
  const span = (count: number) => `${count ? 1 : 0},${count}`;
  return { added, removed, patch: `@@ -${span(same + removed)} +${span(same + added)} @@\n${lines.join("")}` };
}

/** The replacements an edit call makes, in the tool's order: its `edits`, then a lone pair beside them. None when `edits`
 *  is there and can't be read, since the pair alone would be half the change. */
function replacementsOf(input: Record<string, unknown>): unknown[] {
  const { edits = [], oldText, newText } = editArguments(input) as Record<string, unknown>;
  const list = Array.isArray(edits) ? edits : typeof edits === "object" && edits ? [edits] : undefined;
  if (!list) return [];
  return typeof oldText === "string" && typeof newText === "string" ? [...list, { oldText, newText }] : list;
}

/** What a call changed, by its arguments as served: undefined for one whose file is not told. `left`: ms to compare. */
function changeOf(tool: string, input: Record<string, unknown>, left: number): ({ path: string } & Omit<StepChange, "tool_use_id">) | undefined {
  const path = input.file_path ?? input.path;
  if (!known(path) || !path) return undefined;
  const unknown = { path, added: null, removed: null, whole: true };
  if (tool === "write") return known(input.content) ? { ...unknown, added: linesIn(plain(input.content)).length } : unknown;
  const until = performance.now() + Math.min(left, COMPARE_MS.step);
  const parts = replacementsOf(input);
  let [added, removed, patch] = [0, 0, ""];
  for (const part of parts) {
    const { oldText, newText } = (part ?? {}) as Record<string, unknown>;
    const hunk = known(oldText) && known(newText) ? hunkOf(oldText, newText, until - performance.now()) : undefined;
    if (!hunk) return unknown;
    added += hunk.added;
    removed += hunk.removed;
    patch += hunk.patch;
  }
  return parts.length ? { path, added, removed, whole: false, patch } : unknown;
}

const sum = (counts: readonly (number | null)[]): number | null => counts.reduce((all, one) => (one === null ? all : (all ?? 0) + one), null);

/** The changes in `rows`, a run's served Timeline read with each call whole. */
export async function changesIn(rows: readonly TimelineEvent[], ms: number = COMPARE_MS.run): Promise<Omit<RunChanges, "run_id" | "final">> {
  const of = (row: TimelineEvent) => `${row.conversation_id ?? 0}:${row.tool_use_id}`;
  const results = new Map(rows.filter((row) => row.kind === "tool_result").map((row) => [of(row), row]));
  const files = new Map<string, StepChange[]>();
  const left = new Set<string>();
  let [partial, room, time] = [false, PATCH_CHARS, ms];
  for (const row of rows) {
    if (row.kind !== "tool_use" || !row.tool_use_id) continue;
    const tool = toolOf(row.tool_name);
    const result = results.get(of(row));
    if (READS.has(tool) || result?.refused) continue;
    if (tool !== "write" && !EDITS.has(tool)) {
      partial = true;
      continue;
    }
    // One that failed changed nothing; one cut off, or with no result yet, may have.
    if (result?.tool_status !== "success") {
      if (result?.tool_status !== "failed" || result.interrupted) partial = true;
      continue;
    }
    const began = performance.now();
    const change = changeOf(tool, row.tool_input ?? {}, time);
    time -= performance.now() - began;
    if (!change) {
      partial = true;
      continue;
    }
    const { path, patch, ...counts } = change;
    if (!files.has(path)) {
      if (files.size >= CHANGED_FILES_MAX) {
        left.add(path);
        continue;
      }
      files.set(path, []);
    }
    const fits = patch !== undefined && patch.length <= Math.min(room, STEP_PATCH_CHARS);
    if (fits) room -= patch.length;
    files.get(path)!.push({ tool_use_id: row.tool_use_id, ...counts, ...(fits ? { patch } : {}) });
    // Other requests get their turn between two comparisons.
    await nextTurn();
  }
  return {
    files: [...files].map(([path, steps]) => ({ path, added: sum(steps.map((step) => step.added)), removed: sum(steps.map((step) => step.removed)), steps })),
    partial, more: left.size,
  };
}

/** Run `runId`'s changes as served. A run withheld is refused (403), as its trace is. */
export async function servedRunChanges(deps: ServedTimelineDeps, store: Store, runId: string, context: Context): Promise<RunChanges> {
  if ((await runCutValues(deps, store, runId)) === "unreadable") throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  // Before the rows: a run that ends meanwhile is said to go on, and is read once more.
  const run = await store.runs.get(runId);
  const rows = await servedTimelineRows(deps, store, runId, context, "inputs");
  if ((await runCutValues(deps, store, runId)) === "unreadable") throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  return { run_id: runId, ...(await changesIn(rows)), final: run ? FINAL_STATES.includes(run.state) : false };
}
