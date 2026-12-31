// Which code-mode script a host tool's nested call belongs to. Written for AgentRun.
//
// A host tool a code-mode model's script calls arrives on the app-server's stream as a call under an id of Codex's own
// (`exec-<uuid>`) that carries no parent, no cell and no `exec` id, and the rollout holds no line for it until after it is
// answered. So the call is tied to the one script that can be running, and that is read from places that cannot be ahead of
// Codex:
//  - the rollout: an `exec` call line opens a script, and it stays open until Codex's answer says it finished: its own, or,
//    when that says "Script running with cell ID N" (it yielded and went on), the output of the `wait` that finishes cell N.
//    What the script's `notify()` puts under the exec's call id (NOTIFIED) is the script's own words, never Codex's answer;
//  - the model proxy: the `exec` the latest answer carried, which it read before Codex had that part of the answer, so
//    before the `exec`'s line could be in the rollout.
// One script is live at a time, as a rule: the proxy asks for no parallel calls, and an `exec` the model writes once a cell
// has yielded reaches Codex as heldScript's words alone, so the script the model wrote never starts. Two can still be live
// (an answer carried two `exec`s, and one yielded). Which of them made a call is then read from a third place, Codex's log
// on app-server's stderr (codexCellLine): it names the cell of each nested call before it asks for it, and the cell of each
// `exec` once that yields or ends, as the rollout's "Script running with cell ID N" does. Where those do not settle it, the
// call is declined, never guessed.
import { HOST_RESULT_MAX_CHARS } from "@parcha/agentrun-kernel";
import type { DriveContext } from "@parcha/agentrun-kernel/kernel";
import type { CutSpan } from "@parcha/agentrun-kernel";
import { boundResult, type CutBudget, cutPlace, resultMaxChars, type ResultBound } from "./host/process.js";
import { parseLine } from "./rollout.js";

/** The id Codex gives a host tool called from a code-mode script. */
export const NESTED_CALL = /^exec-[0-9a-f-]{36}$/;

/** What the session is told when the proxy could not watch an answer to its end: the answer may carry an `exec` it did not see, so
 *  no script can be told from it. It counts as a script of its own, one that is never in the log. */
export const UNWATCHED = "(unwatched answer)";

/** What to do with a nested call: run it under `exec`; hold it until `exec`'s line is in the rollout; refuse it, as more than
 *  one live script could have made it (`open`: the cells of those that yielded and still run, as the model knows them); or hold
 *  it, as no script is known yet. */
export type Tie = { kind: "tied"; exec: string } | { kind: "held"; exec: string } | { kind: "ambiguous"; live: string[]; open: string[] } | { kind: "none" };

/** The app-server log targets that name a call's cell, added to its log filter (harness.ts CODEX_LOG_FILTER). Their lines are
 *  read for that and kept out of what app-server's stderr says (host/machine.ts). */
export const CODEX_CELL_LOG = "codex_otel.trace_safe=info,codex_code_mode::timing=info";
const CELL_TARGET = /^\d{4}-\d\d-\d\dT\S+\s+(?:TRACE|DEBUG|INFO|WARN|ERROR) codex_(?:otel\.trace_safe|code_mode::timing): /;
const NESTED_CELL = / call_id="(exec-[0-9a-f-]{36})" .*?tool_source="code_mode" cell\.id="([^"]+)"/;
const EXEC_CELL = / call_id=(\S+) cell_id="([^"]+)" tool_name="exec" /;

/** What a line of app-server's stderr names, as Codex 0.180.0 writes it: a call and its cell (a nested call's, or an `exec`'s);
 *  null for any other line of those targets; undefined for a line that is not of them. test/code-mode-open-script.test.mjs
 *  runs the pinned binary, so a release that rewords them fails there. */
export function codexCellLine(line: string): { id: string; cell: string } | null | undefined {
  if (!CELL_TARGET.test(line)) return undefined;
  const said = NESTED_CELL.exec(line) ?? EXEC_CELL.exec(line);
  return said ? { id: said[1]!, cell: said[2]! } : null;
}

/** What a rollout line says of a script: its `exec` line opened it (`input`, the script; `yieldMs`, how long Codex waits on
 *  it before it yields); it yielded (`cell`: its exec's output, or a `wait`'s, said "Script running with cell ID N"); a `wait`
 *  on its cell began (`yieldMs`, that wait's); or an output finished it (`output`, that output's text; `failed`, the script
 *  failed, as its status header says, or was lost with its runtime, LOST_SCRIPT; `unrun`, Codex's own words when no script
 *  status came back, SCRIPT_STATUS, and the script is not one lost that the model is told of). */
export type ScriptEvent =
  | { kind: "opened"; exec: string; input: string; yieldMs: number }
  | { kind: "yielded"; exec: string; cell: string }
  | { kind: "waiting"; exec: string; cell: string; yieldMs: number }
  | { kind: "finished"; exec: string; output: string; failed: boolean; unrun?: string; /** Its words are UNCLEAR_END's, and nothing is known yet of its host: the call id of Codex's answer. */ unclear?: string };

/** Codex's status header of an exec's or a wait's output: the text it starts with (its first part), never what the script printed after it. */
const statusOf = (output: unknown): string =>
  typeof output === "string" ? output : Array.isArray(output) && typeof (output[0] as { text?: unknown } | undefined)?.text === "string" ? (output[0] as { text: string }).text : "";
/**
 * Whether a rollout payload is what a script's `notify()` injected: one more `custom_tool_call_output` under its `exec`'s call
 * id, holding only the value the script passed, which Codex 0.164.0 names `exec`. Codex's own answer to an `exec` (its
 * status header, or its words when the host did not run the script) never carries a name. A script that notifies while it
 * runs past its yield puts these after the exec's "Script running" answer and after each `wait`'s, up to the one that
 * finishes it and past it; one that ends inside its yield puts them after its answer. Either way they say nothing of how the script went.
 * test/code-mode-host-down.test.mjs runs such scripts on the pinned binary.
 */
const NOTIFIED = (p: { type?: unknown; name?: unknown }): boolean => p.type === "custom_tool_call_output" && p.name === "exec";
/** A cell that yielded and still runs, as its status header says. */
const RUNNING = /^Script running with cell ID (\S+)/;
/** A script that failed (it threw, or its cell was gone), as its status header says. The rollout's output line has no
 *  status field of its own: this header is the only place Codex says how a script ended. */
const FAILED = /^Script failed\b/;
/**
 * The status headers Codex 0.164.0 puts first on an exec's or a wait's output when its code-mode host ran the script and
 * said how it went: it completed, failed (threw, or its cell was gone), was terminated (a `wait` with `terminate`), or still
 * runs (RUNNING). Each is followed by a line of its own ("Wall time ..."). An answer of Codex's (never what the script
 * notified, NOTIFIED) that starts with none of them is Codex's own words, not the script's: the host never ran it to an end
 * it could report (it was not there, did not start, answered outside its protocol, or died with the script in it). Codex hands those words to the model and ends the turn completed; the
 * session fails the turn instead (CodeModeDeps.hostFailed), a nested call of that script run first or not. Only the first text
 * of an output is read: what a script prints comes after Codex's header, never before it. test/code-mode-host-down.test.mjs,
 * which CI runs on the pinned binary under AGENTRUN_CODEX_REQUIRE_BINARY=1, finds each header in the pinned binary (Codex
 * builds "Script failed" at run time: a real script that throws holds that one), so a release that rewords one fails there.
 */
export const SCRIPT_STATUS: readonly string[] = Object.freeze(["Script completed", "Script failed", "Script terminated", "Script running with cell ID"]);
/**
 * Codex's answers to an `exec` the model wrote wrong (no script, or a bad first-line pragma), each by its fixed part (the words
 * before any detail Codex adds): the model's own mistake, which it reads and can put right in the same turn. No script status
 * comes with them, and none is owed: Codex answers them from the exec's text alone, before it starts or asks the host, so
 * they come back the same with no host beside Codex at all (the sweep and the live rows of test/code-mode-host-down.test.mjs).
 * Each is in the pinned binary (the same test).
 */
export const EXEC_MISTAKES: readonly string[] = Object.freeze([
  "exec expects raw JavaScript source text",
  "exec pragma must be valid JSON with supported fields `yield_time_ms` and `max_output_tokens`: ",
  "exec pragma must be a JSON object with supported fields `yield_time_ms` and `max_output_tokens`",
  "exec pragma must be followed by JavaScript source on subsequent lines",
  "exec pragma only supports `yield_time_ms` and `max_output_tokens`; got `",
  "exec pragma fields `yield_time_ms` and `max_output_tokens` must be non-negative safe integers: ",
  "exec pragma field `yield_time_ms` must be a non-negative safe integer",
  "exec pragma field `max_output_tokens` must be a non-negative safe integer",
]);
/** Whether an output's first text is a script status (a header, then its line's end) or Codex's answer to an exec the model
 *  wrote wrong: anything else, the host never reported the script. */
export const scriptStatusSaid = (status: string): boolean =>
  SCRIPT_STATUS.some((header) => status.startsWith(header) && /^(?:\s|$)/.test(status.slice(header.length))) || EXEC_MISTAKES.some((words) => status.startsWith(words));

/** Codex's answers when the host's process ended once its session was open, to the exec or to a wait on its cell: Codex reads the
 *  host on several streams at once, and the one that breaks first words it. One that never opened its session is none of them,
 *  and one that answers that it will not run the script is none. */
const HOST_ENDED = /^(?:gRPC code-mode (?:execution(?: starting event)? failed: .*(?:transport|h2 protocol|connection)|(?:execution outcome|wait|session lease|tool subscription) failed: |(?:session lease|tool subscription) closed unexpectedly|session closed)|exec runtime ended unexpectedly)/;
/** Codex's answer to the first exec or wait after the host's process ended: nothing of it ran, and the next exec has a new host. */
const HOST_REPLACED = /^The exec runtime was replaced\./;
/** Codex's answers when it gave up on a host that left it unanswered (0.180.0): the script did not finish, and the next one
 *  has a new runtime. The harness treats it as its own bound on a silent host passing (CodeModeDeps.hostFailed). */
const HOST_QUIET = /^gRPC code-mode host timed out waiting for /;
/** Whether Codex's answer is that it gave up on a silent host (HOST_QUIET). */
export const silentHost = (answer: string): boolean => HOST_QUIET.test(answer);
/** Codex's answers to an exec whose stream ended before the host said anything of it: a host that exited right there, or one that
 *  runs on and answered badly. The words are the same, so they count as a lost script only once the host is known to be gone
 *  (CodeModeDeps' machine, SessionMachine.hostGone). */
const UNCLEAR_END = /^gRPC code-mode execution omitted its (?:initial outcome|starting event)/;
/** Whether Codex's answer leaves open if the host's process ended (UNCLEAR_END). */
export const unclearEnd = (answer: string): boolean => UNCLEAR_END.test(answer);
/** What the model reads for HOST_ENDED, in place of a transport error it can do nothing with (host/policy.ts). */
export const LOST_SCRIPT = [
  "The script did not finish: its runtime ended first, most often because the script held too much data in memory at once (about 1 GB is the most).",
  "Stored values are gone. Tool calls the script had made may have completed: check their results before you make them again.",
  "To go on, send a new exec that works through the data in smaller parts and keeps only what it needs. The first exec after this may answer that the runtime was replaced: send it again.",
].join(" ");
/** The words the model reads for an answer of Codex's to an exec, or to a wait on one's cell, whose script was lost with its
 *  runtime: its own for the runtime it replaced, LOST_SCRIPT for the one that ended. Undefined for every other answer. */
export const lostScript = (answer: string): string | undefined => (HOST_ENDED.test(answer) ? LOST_SCRIPT : HOST_REPLACED.test(answer) ? answer : undefined);
/** The most of those answers in a row, with no script in between that the host ran to a status: the model is told each and goes
 *  on, and one more is a host that runs nothing (CodeModeDeps.hostFailed). Two scripts lost, each with the answer after it. */
export const LOST_IN_A_ROW = 4;

/** How long Codex waits on an `exec` before it yields when the script's first-line pragma names no `yield_time_ms` (the pinned
 *  Codex's default: a script that never ends yields at about 30 s), and on a `wait` that names none (its tool's description:
 *  10000 ms). */
export const EXEC_YIELD_MS = 30_000;
export const WAIT_YIELD_MS = 10_000;
/** The `yield_time_ms` an exec's first-line pragma (`// @exec: {...}`) names, if it names a valid one. */
export function execYieldMs(input: string): number {
  const pragma = /^\s*\/\/\s*@exec:(.*)$/.exec(input.split("\n", 1)[0] ?? "")?.[1];
  try {
    return pragma === undefined ? EXEC_YIELD_MS : yieldOf(JSON.parse(pragma), EXEC_YIELD_MS);
  } catch {
    return EXEC_YIELD_MS;
  }
}
const yieldOf = (args: unknown, fallback: number): number => {
  const ms = (args as { yield_time_ms?: unknown } | null)?.yield_time_ms;
  return typeof ms === "number" && Number.isSafeInteger(ms) && ms >= 0 ? ms : fallback;
};

/** What Codex is given in place of a script the model wrote while the one in `cell` still runs (host/policy.ts): a script that
 *  calls nothing and answers these words. */
export const heldScript = (cell: string): string =>
  `text(${JSON.stringify(`Not run: the script in cell ${cell} is still running, and one script runs at a time. Nothing of this script happened. Call wait with cell_id ${JSON.stringify(cell).slice(1, -1)} until that script ends, then send this one again if it is still needed.`)});`;
const HELD_CELL = /^text\("Not run: the script in cell ([\w-]+) is still running, /;
/** Whether an exec's input is heldScript's, whole: no script of the model's. */
export const isHeld = (input: unknown): boolean => {
  const cell = typeof input === "string" ? HELD_CELL.exec(input)?.[1] : undefined;
  return cell !== undefined && input === heldScript(cell);
};
/** How many scripts are held while one runs before the model is offered `wait` alone until it ends. */
export const HELD_MOST = 3;

const textOf = (output: unknown): string =>
  typeof output === "string" ? output : Array.isArray(output) ? output.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("\n") : "";

export class Scripts {
  private readonly open: { exec: string; cell?: string; input: string; gone?: true }[] = [];
  /** The `exec` calls whose script finished. */
  private readonly done = new Set<string>();
  /** The cell each `wait` call in the rollout resumes. */
  private readonly waitsOn = new Map<string, string>();
  /** The cell each `exec` of this Codex yielded on, kept once it has finished. */
  private readonly cells = new Map<string, string>();

  /** `gone`: whether the host of the answer with this call id is known to have exited (UNCLEAR_END); undefined, not looked at yet. */
  constructor(private readonly gone: (answer: string) => boolean | undefined = () => false) {}

  /** The answers of lostScript since a script last had a status, or a Codex turn began. */
  private lost = 0;

  /** Reads one rollout line: what it says of a script, if anything. A script opened (its `exec` line, with its input, the
   *  script) or finished (Codex's answer that ended it: its own, or the `wait`'s on its cell). What it notified says nothing. */
  note(line: string): ScriptEvent | undefined {
    if (line.includes("task_started") && parseLine(line)?.payload?.type === "task_started") this.lost = 0;
    if (!line.includes("call_id")) return undefined;
    const p = parseLine(line)?.payload;
    if (!p || typeof p.call_id !== "string") return undefined;
    const id: string = p.call_id;
    const running = RUNNING.exec(statusOf(p.output));
    if (p.type === "custom_tool_call" && p.name === "exec") {
      if (this.open.some((x) => x.exec === id)) return undefined;
      const input = typeof p.input === "string" ? p.input : "";
      if (isHeld(input)) return undefined;
      this.open.push({ exec: id, input });
      return { kind: "opened", exec: id, input, yieldMs: execYieldMs(input) };
    } else if (p.type === "custom_tool_call_output") {
      if (NOTIFIED(p)) return undefined;
      const at = this.open.findIndex((x) => x.exec === id);
      if (at < 0) return undefined;
      if (!running) return this.finish(at, p.output, id);
      this.open[at]!.cell = running[1]!;
      this.cells.set(id, running[1]!);
      return { kind: "yielded", exec: id, cell: running[1]! };
    } else if (p.type === "function_call" && p.name === "wait") {
      try {
        const args = JSON.parse(String(p.arguments)) as { cell_id?: unknown; yield_time_ms?: unknown };
        if (args?.cell_id === undefined) return undefined;
        const cell = String(args.cell_id);
        this.waitsOn.set(id, cell);
        const exec = this.execOn(cell);
        if (exec !== undefined) return { kind: "waiting", exec, cell, yieldMs: yieldOf(args, WAIT_YIELD_MS) };
      } catch {}
    } else if (p.type === "function_call_output" && this.waitsOn.has(id)) {
      const at = this.open.findLastIndex((x) => x.cell === this.waitsOn.get(id));
      if (at < 0) return undefined;
      if (!running) return this.finish(at, p.output, id);
      this.open[at]!.cell = running[1]!;
      return { kind: "yielded", exec: this.open[at]!.exec, cell: running[1]! };
    }
    return undefined;
  }

  /** An extra output may arrive even after the script has finished. Ordinary tools also have output lines. */
  isScriptOutput(id: string, item: { type?: string; name?: unknown }): boolean {
    if (item.type === "custom_tool_call_output") return NOTIFIED(item) || this.done.has(id) || this.inputOf(id) !== undefined;
    return item.type === "function_call_output" && (item.name === "wait" || this.waitsOn.has(id));
  }

  private finish(at: number, output: unknown, answer: string): ScriptEvent {
    const exec = this.open.splice(at, 1)[0]!.exec;
    this.done.add(exec);
    const status = statusOf(output);
    if (scriptStatusSaid(status)) {
      if (SCRIPT_STATUS.some((header) => status.startsWith(header))) this.lost = 0;
      return { kind: "finished", exec, output: textOf(output), failed: FAILED.test(status) };
    }
    const known = unclearEnd(status) ? this.gone(answer) : undefined;
    const words = known ? LOST_SCRIPT : lostScript(status);
    if (words !== undefined && this.lostOne()) return { kind: "finished", exec, output: words, failed: true };
    return { kind: "finished", exec, output: textOf(output), failed: silentHost(status), unrun: status, ...(unclearEnd(status) && known === undefined ? { unclear: answer } : {}) };
  }

  /** One more script lost with its host: whether the turn may go on (LOST_IN_A_ROW). */
  lostOne(): boolean {
    return (this.lost += 1) <= LOST_IN_A_ROW;
  }

  /** The lines read so far are an earlier Codex's: a script that yielded there runs no more, so no nested call is its, though
   *  its end is still to be told (a `wait` finds its cell gone). One that never yielded is answered by the recovery. */
  restored(): void {
    // The next Codex counts its cells from 1 again.
    this.cells.clear();
    for (const script of this.open) if (script.cell !== undefined) script.gone = true;
  }

  /** The scripts that yielded under an earlier Codex and were never answered since: they went with it, and the thread still
   *  says that each is running. */
  cutOff(): { exec: string; cell: string }[] {
    return this.open.flatMap(({ exec, cell, gone }) => (gone && cell !== undefined ? [{ exec, cell }] : []));
  }

  /** The unfinished `exec` that yielded on cell `cell`, if any: the last one, as each Codex counts its cells from 1. */
  execOn(cell: string): string | undefined {
    return this.open.findLast((x) => x.cell === cell)?.exec;
  }

  /** The cell this Codex's `exec` yielded on, if it did. */
  yieldedOn(exec: string): string | undefined {
    return this.cells.get(exec);
  }

  /** The script of an unfinished `exec` whose line the rollout holds; none for any other. */
  inputOf(exec: string): string | undefined {
    return this.open.find((x) => x.exec === exec)?.input;
  }

  /** The scripts that may call a host tool now: the rollout's unfinished ones, and the `exec` the proxy's latest answer carried
   *  if it is not among them and has not finished (its line may not be in the rollout yet). */
  live(announced?: string): string[] {
    const live = this.open.filter((x) => !x.gone).map((x) => x.exec);
    if (announced && !this.done.has(announced) && !live.includes(announced)) live.push(announced);
    return live;
  }

  /** What to do with a nested call now, given the exec the proxy announced, whether a call id is in the rollout, and, when
   *  `call` is the nested call's id, the cell Codex has named for it or for an `exec` (`cellOf`). A call with a cell is the
   *  script's on that cell; with none known there, the only live script that has no cell yet. */
  tie(announced: string | undefined, logged: (callId: string) => boolean, call?: string, cellOf?: (id: string) => string | undefined): Tie {
    const live = this.live(announced);
    const known = (exec: string) => this.cells.get(exec) ?? cellOf?.(exec);
    const to = (exec: string): Tie => (logged(exec) ? { kind: "tied", exec } : { kind: "held", exec });
    const ambiguous = (): Tie => ({ kind: "ambiguous", live, open: this.open.flatMap(({ cell, gone }) => (cell !== undefined && !gone ? [cell] : [])) });
    const cell = call === undefined ? undefined : cellOf?.(call);
    if (cell === undefined) return live.length > 1 ? ambiguous() : live.length === 0 ? { kind: "none" } : to(live[0]!);
    const named = [...new Set([...live, ...this.done])].filter((exec) => known(exec) === cell);
    if (named.length) return named.length === 1 ? to(named[0]!) : ambiguous();
    const untold = live.filter((exec) => known(exec) === undefined);
    if (untold.length === 0) return { kind: "none" };
    // An answer not watched to its end (UNWATCHED) may have carried the script that called.
    return untold.length === 1 && (live.length === 1 || !live.includes(UNWATCHED)) ? to(untold[0]!) : ambiguous();
  }
}

/** What the rollout's `item_completed` line says of a nested call: Codex writes it after the call was answered, so a crash
 *  before it leaves none. */
export interface RolloutNested {
  tool: string;
  ok: boolean;
  text: string;
}

/** The nested calls the rollout's lines hold a completion for, by their `exec-<uuid>` id. */
export function completedNested(lines: readonly string[]): Map<string, RolloutNested> {
  const out = new Map<string, RolloutNested>();
  for (const raw of lines) {
    if (!raw.includes("DynamicToolCall")) continue;
    const line = parseLine(raw);
    const p = line?.payload as { type?: unknown; item?: { type?: unknown; id?: unknown; tool?: unknown; status?: unknown; success?: unknown; content_items?: unknown } } | undefined;
    const item = p?.item;
    if (line?.type !== "event_msg" || p?.type !== "item_completed" || item?.type !== "DynamicToolCall" || typeof item.id !== "string") continue;
    if (item.status !== "completed" && item.status !== "failed") continue;
    out.set(item.id, { tool: String(item.tool ?? ""), ok: item.success !== false && item.status === "completed", text: textOf(item.content_items) });
  }
  return out;
}

/** The calls whose output the conversation of these rollout lines still holds: those answered since its last summary. */
export function answeredCalls(lines: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of lines) {
    if (!raw.includes("_call_output") && !raw.includes('"compacted"')) continue;
    const line = parseLine(raw);
    if (line?.type === "compacted") out.clear();
    const p = line?.payload as { type?: unknown; call_id?: unknown } | undefined;
    if (line?.type === "response_item" && (p?.type === "function_call_output" || p?.type === "custom_tool_call_output") && typeof p.call_id === "string") out.add(p.call_id);
  }
  return out;
}

/** One nested call of a cut-off `exec`, as the two sources have it. */
export interface NestedFact {
  callId: string;
  tool: string;
  /** The session's own record (the effect of `tool:<id>`): none when the call never started. */
  store?: { status: "completed" | "failed" | "started"; text?: string; interrupted?: boolean; /** What a script's nested call was sent for a tool with a value (scriptAnswer: the value as JSON, its images' data in it), which the rollout holds instead of `text`. */ sent?: string; /** How the bridge cut the result it handed Codex (its record, `boundKey`): the characters kept and the whole length. */ bound?: Omit<ResultBound, "max"> & { max?: number } };
  /** What the harness's recovery note of the same turn calls it (the kernel's one rule, packages/run-adapters/src/process/recovery.ts): `retryable` is a
   *  safe tool's call that a crash cut off, which the note tells the model is safe to repeat. */
  told?: "completed" | "failed" | "interrupted" | "retryable" | "running";
  /** What the host knows of the end of a call that has no result (SessionIO.cutWords), in the host's own words, as the
   *  recovery note says them. */
  known?: string;
  rollout?: RolloutNested;
  /** The host parked the call for a person's approval (`parkedKey`'s record): it did not run, whatever its record says. */
  parked?: true;
  /** Asked again on this resume (code-mode.ts recoverItems): it never reached its intent before, as a park at the host's gate
   *  leaves a call, and went through the gate now, the person's answer on it: what it answered, and whether it ran (a refusal
   *  never does). */
  resumed?: { text: string; isError: boolean; ran: boolean };
}

export type Settled = { kind: "completed"; text: string } | { kind: "failed"; text: string } | { kind: "interrupted" } | { kind: "parked" };

/** The session's record that the host parked the call `callId` for a person's approval, so it did not run: what the call
 *  was answered (the host's waiting text) reads as its outcome, and is none. */
export const parkedKey = (callId: string): string => `parked:${callId}`;

/** Records that the host parked `callId` (a host tool's or a remote MCP server's), before its answer is recorded: a parked
 *  call is never told as completed, after a crash either. */
export const markParked = (ctx: DriveContext, callId: string): Promise<unknown> => ctx.effect(parkedKey(callId), { name: "parked", replay: "safe", input: null }, async () => true);

/** What a nested call came to. A call the host parked is `parked`, whatever else holds: it never ran. Else the store's record first, the rollout's completion second: both complete and agreeing, or
 *  one of them, is that outcome; both complete and disagreeing, or a call that started and has no end in either, is
 *  interrupted (its effect is unknown), and a failure the store marks interrupted is interrupted. They agree when the
 *  rollout holds what the bridge handed Codex for the stored text: the stored text itself; or, where the bridge recorded
 *  its cut (`store.bound`), a text that starts with the stored text's kept characters, the stored text as long as the
 *  record says, compared on those lengths and never on the cut's note, whose words are free to change; or the stored
 *  text cut at the host's bound, as a session written before the record (a release before it) holds it. Any other cut
 *  with no record is no proof the two are one call's. */
export function settle(fact: NestedFact): Settled {
  if (fact.parked) return { kind: "parked" };
  const { store, rollout } = fact;
  const stored = store?.status === "completed" ? ({ kind: "completed", text: store.text ?? "" } as const) : store?.status === "failed" && !store.interrupted ? ({ kind: "failed", text: store.text ?? "" } as const) : undefined;
  // Codex ends a call it no longer waits for as failed, with no words: that says nothing of what the call came to.
  const rolled = rollout && (rollout.ok || rollout.text !== "") ? ({ kind: rollout.ok ? "completed" : "failed", text: rollout.text } as const) : undefined;
  if (stored && rolled) return stored.kind === rolled.kind && (rolled.text === stored.text || cutOf(rolled.text, stored.text, store?.bound) || rolled.text === boundResult(stored.text).text || (store?.sent !== undefined && rolled.text === store.sent)) ? stored : { kind: "interrupted" };
  return stored ?? rolled ?? { kind: "interrupted" };
}

/** Whether `text` is the cut of `whole` the bridge recorded (`bound`): `whole` as long as the record says, and `text`
 *  starting, or for a cut that keeps the end ending, with its kept characters. */
const cutOf = (text: string, whole: string, bound: { kept: number; whole: number; end?: true } | undefined): boolean =>
  bound !== undefined && whole.length === bound.whole && bound.kept <= whole.length && (bound.end ? text.endsWith(whole.slice(whole.length - bound.kept)) : text.startsWith(whole.slice(0, bound.kept)));

/** The most a recovered script's output holds (a cut-off `exec`'s, or the `wait` on its cell): one result at the host's bound, as
 *  the script was handed it, and the words that tell each call's outcome around it. It stands in for the script's own output,
 *  which the model reads as one tool result. Past it, every result it quotes is cut to the same share, each keeping its start
 *  and its last line (a filed answer's says where the whole is) and saying where it was cut (`cut`): never silently, and every
 *  call's outcome is still told. Only when the lines alone pass it is the output itself cut, with its note: the calls past
 *  the cut are not in it, and the recovery note does not say they are (`Recovered.shown`). */
export const EXEC_RECOVERY_MAX_CHARS = HOST_RESULT_MAX_CHARS + 2_000;

/** The most a recovered output holds for a model of `budget` (the session's window): EXEC_RECOVERY_MAX_CHARS with none, or
 *  one too large to bind (as it always was); else the per-model bound itself (the kernel's resultMaxChars), words and all,
 *  since the output is one tool result the model reads. */
export function recoveryMaxChars(budget?: CutBudget): number {
  const max = resultMaxChars(budget);
  return max < HOST_RESULT_MAX_CHARS ? max : EXEC_RECOVERY_MAX_CHARS;
}

/** A last line longer than this is not kept when a result is cut: it is the result's own text, not a pointer to the rest. */
const LAST_LINE_MAX = 1_000;

/** `text` within `cap` characters: whole when it fits; else its start, a line saying where it was cut (as `boundResult`'s
 *  does), and its last line when that is short (a filed answer's, which says where the whole is), never splitting a
 *  character written as a surrogate pair, nor cut inside a span of `crosses`. Whole, too, when the cut would be no shorter (a short result is never swapped
 *  for a longer line saying it was cut). `kept`: how much of the start of `text` is there. */
function cut(text: string, cap: number, crosses?: CutSpan): { text: string; kept: number } {
  if (text.length <= cap) return { text, kept: text.length };
  const at = text.lastIndexOf("\n");
  const last = at >= 0 && text.length - at <= LAST_LINE_MAX && cutPlace(text, at, crosses, true) === at ? text.slice(at) : "";
  const note = (kept: number) => `\n[cut at ${kept} of ${text.length} characters]`;
  const kept = cutPlace(text, Math.max(0, cap - note(cap).length - last.length), crosses);
  const short = `${text.slice(0, kept)}${note(kept)}${last}`;
  return short.length < text.length ? { text: short, kept } : { text, kept: text.length };
}

/** One call's line in a recovered output: its words, and the result or error it quotes (`text`, as JSON) between them.
 *  `callId` and `shows`: the call, and whether the line tells its outcome (`outcomeShown`). */
type Told = { head: string; text?: string; tail: string; callId?: string; shows?: boolean };

/** A told call's line, the text it quotes held to `cap`. */
const lineOf = (told: Told, cap: number, crosses?: CutSpan): string => (told.text === undefined ? `${told.head}${told.tail}` : `${told.head}${JSON.stringify(cut(told.text, cap, crosses).text)}${told.tail}`);

/** A recovered output, and the calls whose outcome it tells (`shown`): each whose line is whole in it and quotes some of its
 *  result or error (all of it, or its start with the line saying where it was cut). */
export interface Recovered {
  output: string;
  shown: string[];
}

/** A recovered output built by `build` from its calls' lines (`told`, in the order `build` writes them) at a cap on each
 *  quoted text: whole when it fits in recoveryMaxChars(budget); else at the largest cap that fits (the same for every quoted
 *  text); else, the lines alone passing the bound, the output cut to the bound with its note, and the calls past the cut
 *  not in it. */
function fitted(told: readonly Told[], build: (cap: number) => string, budget?: CutBudget): Recovered {
  const max = recoveryMaxChars(budget);
  const at = (cap: number, output: string, limit = output.length): Recovered => {
    const shown: string[] = [];
    let from = 0;
    for (const t of told) {
      const line = lineOf(t, cap, budget?.crosses);
      const pos = output.indexOf(line, from);
      if (pos < 0 || pos + line.length > limit) break;
      from = pos + line.length;
      if (t.shows && t.callId !== undefined && (t.text === undefined || t.text === "" || cut(t.text, cap, budget?.crosses).kept > 0)) shown.push(t.callId);
    }
    return { output, shown };
  };
  const whole = build(Number.POSITIVE_INFINITY);
  if (whole.length <= max) return at(Number.POSITIVE_INFINITY, whole);
  const least = build(0);
  if (least.length > max) {
    const { text, kept } = cut(least, max, budget?.crosses);
    // A window too small for even the lines, where cut keeps a short last line past its cap: held to the kernel's bound
    // (which refuses it in words), and then it tells no call's outcome. With no window binding this is never taken, and
    // the output and the calls it tells are exactly as they always were.
    if (max < EXEC_RECOVERY_MAX_CHARS && text.length > max) return { output: boundResult(text, budget).text, shown: [] };
    return at(0, text, kept);
  }
  let lo = 0;
  let hi = whole.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (build(mid).length <= max) lo = mid;
    else hi = mid - 1;
  }
  return at(lo, build(lo));
}

/** A tie record of a nested call: the `exec` it ran under (none when the answer that wrote the script could not be read to its end,
 *  so which script it was cannot be told) and the turn it ran in. */
export interface NestedTie {
  callId: string;
  exec: string | null;
  since?: number;
}

/** The nested calls to list for each cut-off `exec` of the interrupted turn `since`: its own, in order; and the calls whose
 *  script could not be told, which ran in that turn, under the LAST cut-off exec only, apart from its own, so each is listed once. */
export function recoveryFacts<T>(execs: readonly string[], ties: readonly NestedTie[], since: number, factOf: (tie: NestedTie) => T): Map<string, { own: T[]; loose: T[] }> {
  const out = new Map<string, { own: T[]; loose: T[] }>();
  const last = execs.at(-1);
  const loose = ties.filter((t) => t.exec === null && t.since === since).map(factOf);
  for (const exec of execs) out.set(exec, { own: ties.filter((t) => t.exec === exec).map(factOf), loose: exec === last ? loose : [] });
  return out;
}

/** What a call of a recovered script came to, as its line tells it. A result or an error it quotes is the one the script was
 *  handed live: held to the bound for the session's model as the bridge holds it (`boundResult` at `budget`); the
 *  session's record keeps it whole. */
const describeCall = (fact: NestedFact, label: string, budget?: CutBudget): Told => {
  const settled = settle(fact);
  const shows = outcomeShown(fact);
  const told = (head: string, text: string, tail: string): Told => ({ head, text: boundResult(text, budget, fact.store?.bound).text, tail, callId: fact.callId, shows });
  if (settled.kind === "parked") return { head: `${label} was waiting for a person's approval and did not run; it was not run again.`, tail: "" };
  const again = fact.resumed;
  if (again && !again.ran) return told(`${label} waited for a person's approval, then: `, again.text, ". It did not run.");
  if (again && again.isError) return told(`${label} waited for a person's approval, then ran and failed: `, again.text, ". It was not run again.");
  if (again) return told(`${label} waited for a person's approval, then ran: `, again.text, ". Its effect is done; it was not run again.");
  if (settled.kind === "completed") return told(`${label} completed: `, settled.text, ". Its effect is done; it was not run again.");
  if (settled.kind === "failed") return told(`${label} failed: `, settled.text, ". It was not run again.");
  if (fact.known !== undefined) return { head: `${label}: ${fact.known} It was not run again.`, tail: "" };
  // Told as the recovery note of the same turn tells it, which reaches the model with this output: a safe tool's call a crash cut off.
  if (fact.told === "retryable") return { head: `${label} was started and did not report a result. It is safe to repeat. It was not run again.`, tail: "" };
  return { head: `${label} was started and did not report a result, so it may have taken effect: check before calling it again. It was not run again.`, tail: "" };
};

/** Whether a recovered script's output tells what the call came to, its result or its error (a call that waited for a person's
 *  approval, then was answered, included): the recovery note then says the outcome is there, not that it is not shown. */
export function outcomeShown(fact: NestedFact): boolean {
  if (fact.resumed) return true;
  const kind = settle(fact).kind;
  return kind === "completed" || kind === "failed";
}

/** The output a cut-off `exec` is answered with: its nested calls, in order, each with what it came to, and that nothing was run
 *  again. A completed call's effect is done, a never tool's included; a call with no end is interrupted. `loose`: calls of this turn
 *  whose script could not be told (given to the last cut-off exec only), listed apart under their own heading. */
/** What a dangling `wait` on a yielded exec's cell is told when calls of that script that waited for a person's approval
 *  were answered on this resume (code-mode.ts recoverItems): each call's outcome, in order. */
export function waitResumedText(cell: string, resumed: readonly NestedFact[], budget?: CutBudget): string {
  return waitResumed(cell, resumed, budget).output;
}

/** waitResumedText, and the calls whose outcome it tells. */
export function waitResumed(cell: string, resumed: readonly NestedFact[], budget?: CutBudget): Recovered {
  const told = resumed.map((fact, i) => describeCall(fact, `${i + 1}. ${fact.tool}`, budget));
  return fitted(told, (cap) => `${waitCutOpener(cell)}${told.map((t) => lineOf(t, cap, budget?.crosses)).join("\n")}\nNothing else of the script was run again. Check the actual state before relying on it.${declinedTail(resumed)}`, budget);
}

/** What follows the outcomes when a person declined one of the calls: their answer, not a failure to work around. Without
 *  it, a model told its script was cut off read the refusal as the stop's and made the same call again, asking the person
 *  the same question until they cancelled. */
const DECLINED_TAIL = "\nA refused call (a person declined it, or a setting on this server denies it) is an answer, not a failure: don't make it again. Finish without it, or say what you needed it for.";
const declinedTail = (facts: readonly NestedFact[]): string => (facts.some((fact) => fact.resumed && !fact.resumed.ran) ? DECLINED_TAIL : "");

/** The words a resumed `wait`'s output opens with (waitResumed): the model is told its cell's script went with the session. */
const waitCutOpener = (cell: string): string => `The session stopped while waiting on cell ${cell}; that cell's script was cut off. Its calls that waited for a person's approval were answered since, each once:\n`;
/** The words a cut-off `exec`'s output opens with when it lists its own calls (execRecovery). */
const EXEC_CUT_OPENER = "The exec was cut short after these calls (the session stopped), and nothing was run again. Their outcomes, in order:\n";
/** The words a recovered `exec`'s output opens with when the session stopped for a person's approval of one of its calls
 *  (a call of it was resumed): the stop was the wait for their answer, never a crash to retry past. */
const EXEC_ANSWERED_OPENER = "The exec stopped at a call that waited for a person's approval, and its script did not go on after their answer; nothing was run again. Its calls' outcomes, in order:\n";

/** What the host's row of an `exec` a recovery answered shows: the model is told its script was cut short, but on the record
 *  those words belong to an exec that failed (recoveredFailed). One that ended ok shows its calls' outcomes alone. */
export function recoveredRowText(output: string, failed: boolean): string {
  if (failed) return output;
  const cell = /^The session stopped while waiting on cell (\S+);/.exec(output)?.[1];
  const openers = cell === undefined ? [EXEC_ANSWERED_OPENER, EXEC_CUT_OPENER] : [waitCutOpener(cell)];
  const opener = openers.find((o) => output.startsWith(o));
  return opener ? output.slice(opener.length) : output;
}

/** Whether a cut-off `exec` answered with its recovered output (execRecovery) failed, by the rule a codemode script stopped
 *  and run again follows on every other harness (serve's packages/serve/src/runner/meta-tools.ts endedWith): it failed when its last call did
 *  not run (a person refused it, or a park was never answered), was cut off before it reported, or failed; or when it made
 *  no call of its own. A script whose last call ran and answered (one that parked and was allowed, too) was stopped and
 *  resumed, not failed. `own`: its calls, in order. */
export function recoveredFailed(own: readonly NestedFact[]): boolean {
  const last = own.at(-1);
  if (!last) return true;
  if (last.resumed) return !last.resumed.ran || last.resumed.isError;
  return settle(last).kind !== "completed";
}

export function execRecoveryOutput(facts: readonly NestedFact[], loose: readonly NestedFact[] = [], budget?: CutBudget): string {
  return execRecovery(facts, loose, budget).output;
}

/** execRecoveryOutput, and the calls whose outcome it tells: only those the recovery note may say are above. */
export function execRecovery(facts: readonly NestedFact[], loose: readonly NestedFact[] = [], budget?: CutBudget): Recovered {
  if (facts.length === 0 && loose.length === 0) return { output: `The exec was cut short before any tool call of it was recorded; it ran none. Run it again if it is still needed.`, shown: [] };
  const own = facts.map((fact, i) => describeCall(fact, `${i + 1}. ${fact.tool}`, budget));
  const others = loose.map((fact, i) => describeCall(fact, `${i + 1}. ${fact.tool}`, budget));
  return fitted([...own, ...others], (cap) => {
    const apart = others.length
      ? `\n${others.length} ${others.length === 1 ? "call" : "calls"} ran whose script could not be told (an answer of the model's could not be read to its end):\n${others.map((t) => lineOf(t, cap, budget?.crosses)).join("\n")}`
      : "";
    if (own.length === 0) return `The exec was cut short, and no call of its own was recorded; the calls below ran, though which script made them could not be told, so do not run it again to find out.${apart}${declinedTail(loose)}`;
    return `${facts.some((fact) => fact.resumed) ? EXEC_ANSWERED_OPENER : EXEC_CUT_OPENER}${own.map((t) => lineOf(t, cap, budget?.crosses)).join("\n")}${apart}${declinedTail([...facts, ...loose])}`;
  }, budget);
}

/** A told call's line without the result or the error it quotes. */
const withoutText = ({ head, text, tail }: Told): Told => ({ head: text === undefined ? head : head.replace(/: $/, ""), tail });

/** What the model is told, before its next turn, of the scripts it left running (Scripts.cutOff): each ended with its Codex, with
 *  how every call it had made ended. A call it had not come to by then was never made, and nothing else says so. In the harness's own
 *  words, as recoverySystemNote's: what a call answered, or its error, is data the agent asked for, not something the harness may speak for. */
export function cutOffText(scripts: readonly { cell: string; facts: readonly NestedFact[] }[], budget?: CutBudget): string {
  const each = scripts.map(({ cell, facts }) => ({ cell, told: facts.map((fact, i) => withoutText(describeCall(fact, `${i + 1}. ${fact.tool}`))) }));
  return fitted(each.flatMap((one) => one.told), (cap) => [
    ...each.map(({ cell, told }) => `The script you left running in cell ${cell} is not running now, and wait cannot reach it. ${told.length ? `The tool calls it had made, in order:\n${told.map((t) => lineOf(t, cap, budget?.crosses)).join("\n")}\nNo later call of it was made.` : "No tool call it made is on record."}`),
    "What those calls answered is not shown here. If something of the work is still to be done, send a new exec for that part alone, and never make a completed call again that changed something.",
  ].join("\n\n"), budget).output;
}

/** What the model reads of a script whose runtime stopped answering (CodeModeDeps.hostFailed), `cell` the cell it yielded on,
 *  if it did: that it did not finish, and its calls on record, each with what it came to. None is made again. `loose`: as
 *  execRecovery's. */
export function silentScript(cell: string | undefined, facts: readonly NestedFact[], loose: readonly NestedFact[] = [], budget?: CutBudget): Recovered {
  const told = [...facts, ...loose].map((fact, i) => describeCall(fact, `${i + 1}. ${fact.tool}`, budget));
  return fitted(told, (cap) => (told.length
    ? `${silentOpener(cell)} Its tool calls on record, in order:\n${told.map((t) => lineOf(t, cap, budget?.crosses)).join("\n")}\nNever make a completed call again if it changed something. To go on, send a new exec for what is left.`
    : `${silentOpener(cell)} No tool call of it is on record. To go on, send a new exec for what is left.`), budget);
}
const silentOpener = (cell: string | undefined): string =>
  `The script${cell === undefined ? "" : ` in cell ${cell}`} did not finish: its runtime stopped answering and was started anew. Stored values and running cells are gone, and nothing was run again.`;

/** The same, for a script Codex had already answered in its own words: in the harness's, with no result or error quoted
 *  (cutOffText). */
export function silentText(scripts: readonly { cell?: string; facts: readonly NestedFact[] }[], budget?: CutBudget): string {
  const each = scripts.map(({ cell, facts }) => ({ cell, told: facts.map((fact, i) => withoutText(describeCall(fact, `${i + 1}. ${fact.tool}`))) }));
  return fitted(each.flatMap((one) => one.told), (cap) => [
    ...each.map(({ cell, told }) => `${silentOpener(cell)} ${told.length ? `Its tool calls on record, in order:\n${told.map((t) => lineOf(t, cap, budget?.crosses)).join("\n")}` : "No tool call of it is on record."}`),
    "Never make a completed call again if it changed something. To go on, send a new exec for what is left.",
  ].join("\n\n"), budget).output;
}

/** What the model is answered for a nested call that could not be tied while scripts it knows by cell stay open: the call did
 *  not run, and ending them leaves one script, whose calls can be told. */
export function openScriptText(cells: readonly string[]): string {
  const names = cells.map((cell) => JSON.stringify(cell));
  const [which, them] = cells.length > 1 ? [`the scripts in cells ${cells.join(" and ")} are`, "them"] : [`the script in cell ${cells[0]} is`, "it"];
  return `Not run: ${which} still open, and which script made this call cannot be told, so nothing of it happened. End the open ${cells.length > 1 ? "scripts" : "script"} first: call wait with cell_id ${names.join(", then ")} until ${cells.length > 1 ? "each ends" : "it ends"}, or with terminate set to true to stop ${them}. Then make this call again.`;
}

/** The text of a tool's recorded output (a string, or `{ text }` with images). */
export function outputTextOf(output: unknown): string {
  if (typeof output === "string") return output;
  if (output && typeof output === "object" && typeof (output as { text?: unknown }).text === "string") return (output as { text: string }).text;
  return JSON.stringify(output ?? null);
}

const canonical = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(canonical) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value as object).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, canonical(v)])) : value;

/** A call by its tool and arguments, whatever the order of the arguments' keys: what a `never` tool's call is matched on. */
export const callKey = (tool: string, args: unknown): string => `${tool}\0${JSON.stringify(canonical(args ?? {}))}`;
