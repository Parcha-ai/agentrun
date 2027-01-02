// Code mode for the Codex harness: what a model's script does with host tools. Written for AgentRun.
//
// A code-mode model calls its tools from a JavaScript `exec` of Codex's, as nested calls under ids of Codex's own (`exec-<uuid>`)
// that no rollout line carries and that name no `exec`. This module holds everything the session does about that, so the copied
// harness takes only hooks: it
//  - ties each nested call to its script (scripts.ts: the one that is live, or the one whose cell Codex names for the call) and
//    holds a `never` tool's call until that script's `exec` line is in the log, declining it where its script cannot be known;
//  - writes the tie to the session's records before the call runs;
//  - answers, after a recovery, a `never` call the log already holds a completed outcome for from the log, one re-issue for each;
//  - answers a cut-off `exec` with a custom tool call output built from the nested calls the log holds for it, and runs nothing;
//  - gives the model the harness's note about an interrupted turn as a developer message, once per interrupted turn;
//  - tells the harness when the code-mode host did not run a script: Codex answered it with no script status, or the host
//    left an exec or a wait unanswered well past the time Codex waits before it yields. A silent host ends its script, not
//    the run: where the harness starts app-server anew for it, the model is told the script did not finish and what of it is
//    on record (SILENT_STREAM).
import type { CutSpan, OwnCalls } from "@parcha/agentrun-kernel";
import type { DriveContext, SessionState } from "./host/kernel.js";
import type { CutBudget, ResultBound, SessionMachine } from "./host/process.js";
import { boundKey, boundResult, failureText, openTurn, recoveryNote, recoverySystemNote, recoveryUserTurn, stoppedOpen, toolKey, transcriptOf } from "./host/process.js";
// cycle with harness.ts: read repairOutput only inside functions, never at module top level (pinned by "code mode and the harness
// load in either order and the repair reads repairOutput"). A host loads harness.js first, so at that point none of its const bindings is set.
import { repairOutput } from "./harness.js";
import { untilLogged } from "./barrier.js";
import { parseLine, type RolloutSummary, summarizeRollout, THREAD_STREAM } from "./rollout.js";
import { answeredCalls, callKey, completedNested, cutOffText, execRecovery, LOST_SCRIPT, NESTED_CALL, type NestedFact, openScriptText, outputTextOf, parkedKey, recoveredFailed, recoveredRowText, recoveryFacts, Scripts, settle, silentHost, silentScript, silentText, UNWATCHED, waitResumed } from "./scripts.js";

/** The stream that ties each nested call to the `exec` it ran under: `{ callId, exec, since }` (`since`: the turn it ran in), written before the call runs. */
export const NESTED_STREAM = "codex.nested";
/** The stream that records the interrupted turns whose recovery note was injected: `{ since }`, once per interrupted turn
 *  (`stopped`: the one told was the note about a person's stop). */
export const RECOVERY_NOTE_STREAM = "codex.recovery-note";
/** A yielded exec's nested call run on a resume (recoverItems), written before it runs: a later recovery of the same turn tells
 *  the model's `wait` its outcome from the session's record, never running it again. */
export const RESUMED_STREAM = "codex.nested-resumed";
/** The nested calls whose outcome a resume's recovered script output tells (recoverItems): `{ since, callIds, threadId }`, written
 *  before that output is injected into thread `threadId`, so the turn's recovery note on that thread says the outcome is there,
 *  after a crash between the two as well. A thread started in place of it holds none of that output; a record that names no
 *  thread counts for none. */
export const SHOWN_STREAM = "codex.nested-shown";
/** Each `exec` a recovery answered (recoverItems), directly or through the `wait` on its cell, and whether that answer tells a
 *  script that failed (recoveredFailed): `{ exec, failed }`, written before the answer is injected. That answer carries no status
 *  header for its rollout line to be read by, so the exec's end on the host's record, live or replayed after a later crash, reads this. */
export const RECOVERED_END_STREAM = "codex.exec-recovered-end";
/** The answers of Codex's to a script whose host was known to have exited, where the words alone leave it open: `{ answer }`, its call id. */
export const LOST_STREAM = "codex.exec-host-lost";

/** Each script ended for a host gone silent on it, written before app-server is started anew: `{ since, exec, cell?, clientId,
 *  threadId }` (`cell`: the one it yielded on, if it did; `clientId`: of the Codex turn it ran in). */
export const SILENT_STREAM = "codex.host-silent";
export interface SilentScript {
  since: number;
  exec: string;
  cell?: string;
  clientId: string;
  threadId: string;
}
/** How long a call whose script cannot be told yet waits for Codex's line naming its own cell: the line is written before the
 *  call is asked, on a pipe of its own. */
const CELL_LINE_MS = 2_000;

/** The scripts left running whose end the model was told of (tellCutOff): `{ exec, threadId }`, written once the words are in the log. */
export const CUT_OFF_STREAM = "codex.exec-cut-off-told";

interface Journal {
  append(stream: string, record: unknown): void;
  flush(): Promise<void>;
  /** `at`: the record's place in the session's log. */
  read<T>(stream: string): Promise<{ data: T; at?: number }[]>;
  /** The same, from the log as it is held: a record moved out of it for its size has no `data` here. */
  records?<T>(stream: string): { data: T | undefined }[];
}

export interface CodeModeDeps {
  ctx: DriveContext;
  machine: SessionMachine;
  journal: Journal;
  /** The calls whose line is in the log: the harness's barrier looks here, so a call admitted here passes it. */
  logged: Set<string>;
  /** Drain the rollout's tail into the log. */
  synced(): Promise<void>;
  /** The tool bridge; `take` gives a call's images and value once (host/process.ts), for the answer to Codex. */
  bridge: {
    get(name: string): { name: string; replay: string } | undefined;
    take?(callId: string): { images?: readonly { mimeType: string; data: string }[]; structured?: unknown } | undefined;
    /** A call through the bridge (gate, intent, call, result): a resumed nested call that never reached its intent (recoverItems). */
    call?(name: string, args: unknown, callId: string): Promise<{ text: string; isError: boolean; /** The gate refused it: it never ran. */ refused?: true }>;
  };
  log(message: string, fields?: Record<string, unknown>): void;
  /** The rollout lines restored from the log. */
  lines: readonly string[];
  rpc(): { request(method: string, params: Record<string, unknown>): Promise<unknown> };
  guard<T>(promise: Promise<T>): Promise<T>;
  threadId(): string;
  /** The host's gate is on (CodexHarnessOptions.gate): every fresh nested call is tied to its script's line before it runs. */
  gated?: boolean;
  /** How long the barrier looks for a script's line now (barrier.ts), and what a declined call is told. */
  waitMs(): number;
  declined: string;
  /** The host's record of each `exec` (SessionIO.ownCalls): its row from its rollout lines, and each nested call it makes
   *  named under it before the call reaches the gate. */
  ownCalls?: OwnCalls;
  /** `work` once every word of the thread's before it is on the live events. Absent: at once. */
  inOrder?(work: () => void): void;
  /** The bridge's budget (CodexHarnessOptions.resultBudget): a result handed Codex from the log is held to it as the
   *  bridge holds one it runs. */
  budget?: CutBudget;
  /** Told, live, when the code-mode host did not run a script to its end, and the turn fails on it: Codex answered its `exec`
   *  (or the `wait` on its cell) with no script status (ScriptEvent.unrun, Codex's words; scripts.ts SCRIPT_STATUS), whether or
   *  not a nested call of it ran first (a script that lost its host part way is no completed turn); or the host left the
   *  `exec` or `wait` unanswered for `ms` (HOST_SILENCE_MS past its yield), with no nested call of it running. Not for an
   *  output this drive wrote itself (a recovered exec's). `text`: what to say of it. `silent`: the host went silent on the
   *  script `exec` (the adapter's bound passed, or Codex gave up on it, scripts.ts silentHost), which the harness may answer
   *  by starting app-server anew rather than failing the turn. */
  hostFailed?(text: string, exec?: string, silent?: boolean): void;
  /** False: the host's silence is not timed, and only what Codex answers tells `hostFailed`. */
  timed?: false;
  /** When the drive must have let go, where its host names it: a script's wait is not bounded past it. */
  deadline?: number;
  /** What the host's silence is timed on (CodexHarnessOptions.clock). Default the real clock. */
  clock?: SilenceClock;
}

/** The clock the host's silence (HOST_SILENCE_MS) is timed on. A test passes one it moves itself, so a quiet host's turn
 *  fails without the test waiting out the minute. */
export interface SilenceClock {
  now(): number;
  setTimeout(fire: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

/** The longest a timer waits: Node fires one set past this at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** The real clock. Its timer is unref'd: a host's silence never holds the process open. */
export const REAL_CLOCK: SilenceClock = {
  now: () => Date.now(),
  setTimeout: (fire, ms) => {
    const timer = setTimeout(fire, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/** How long past its yield (the time Codex waits on an `exec` or a `wait` before it answers "Script running") the code-mode host
 *  may leave one unanswered, no nested call of it running, before the turn fails. The first `exec` of a session also starts
 *  the host: Codex gives up on its handshake by itself at about 30 s, inside this. Codex 0.164.0 waited on the host without
 *  bound once it took the session (a quiet host held the turn open until the invocation was stopped); 0.174.0 gives up on
 *  a quiet host by itself at about a minute (test/code-mode-host-down.test.mjs), which this check still bounds. */
export const HOST_SILENCE_MS = 60_000;

interface Dangling {
  callId: string;
  name: string;
  /** `function_call` or `custom_tool_call` (code mode's `exec`, Codex's own `apply_patch`). */
  type: string;
  arguments?: string;
}

/** Only a custom tool call named `exec` is code mode's: a host tool that happens to be called `exec` is a function call. */
const isExec = (d: Dangling) => d.type === "custom_tool_call" && d.name === "exec";

/** The item that answers a dangling call that is not an `exec`: of the kind the call asks for (the Responses API refuses an output of the
 *  wrong kind), a custom tool call output for a custom tool call such as `apply_patch`, a function call output for any other. */
export function withOutputKind<T extends { call_id?: unknown; output?: unknown }>(item: T, call: Dangling): T & { type: string } {
  return { ...item, type: call.type === "custom_tool_call" ? "custom_tool_call_output" : "function_call_output" };
}

/** Where the turn that ended last began, as `openTurn` gave it while that turn was open: the end before its own (a `turn` entry, or a turn the
 *  harness could not run), or -1. With no open turn, the calls whose script could not be told that ran in it are tied to this. */
export function endedTurnSince(state: SessionState): number {
  const ends = [...transcriptOf(state).filter((r) => r.data?.type === "turn").map((r) => r.at), ...state.effectOrder.flatMap((e, i) => (e.name === "unavailable" ? [i] : []))];
  ends.sort((a, b) => a - b);
  return ends.length >= 2 ? ends[ends.length - 2]! : -1;
}

/** What a dangling `wait` of code mode is told: it had started, on the cell named, when the session stopped and took the cell's script with it. */
export const waitStoppedText = (cell: string) =>
  `The session stopped while waiting on cell ${cell}; that cell's script was cut off, and nothing was run again. Check the actual state before relying on it.`;

/** A nested call's tie record: its exec, the turn it ran in (`since` the session's, `turn` Codex's), and the call itself (Codex's name for its tool, its arguments), so a
 *  resume can run a call that never reached its intent (a park held it at the host's gate) under its own id. */
type Tie = { callId: string; exec: string | null; since?: number; turn?: string; tool?: string; args?: unknown };

/** What the log holds of one nested call: the session's record, the rollout's completion line, and what the turn's recovery note
 *  calls it (`told`, by call id). */
/** What a script's nested call of a tool with a value was sent (scriptAnswer's text), from the tool's stored answer: the rollout
 *  holds that text, not the words the store keeps, so recovery compares the two. None for a tool with no value. */
function sentOf(output: unknown): { sent: string } | Record<string, never> {
  const kept = output as { structured?: unknown; images?: readonly Image[] } | null;
  if (kept === null || typeof kept !== "object" || kept.structured === undefined) return {};
  return { sent: JSON.stringify(withImageData(kept.structured, kept.images ?? [])) };
}

/** A failed call's error as the bridge handed it (`failureText`: its message, or words saying it had none). */
const failedText = (error: Parameters<typeof failureText>[0] | undefined, crosses: CutSpan | undefined): string => (error ? failureText(error, undefined, crosses) : "");

/** The bridge's record of the cut it handed Codex of a call's result, if it cut it. */
function boundOf(state: SessionState, callId: string): NonNullable<NestedFact["store"]>["bound"] {
  const cut = state.effects.get(boundKey(callId));
  const bound = cut?.status === "completed" ? (cut.output as Partial<ResultBound> | null) : undefined;
  if (typeof bound?.kept !== "number" || typeof bound.whole !== "number") return undefined;
  return {
    kept: bound.kept, whole: bound.whole, ...(typeof bound.max === "number" ? { max: bound.max } : {}),
    ...(typeof bound.firstLine === "number" ? { firstLine: bound.firstLine } : {}), ...(bound.end === true ? { end: true as const } : {}),
  };
}

function factOf(state: SessionState, rolled: ReturnType<typeof completedNested>, tie: { callId: string; tool?: string }, crosses: CutSpan | undefined, told: ReadonlyMap<string, NestedFact["told"]> = new Map()): NestedFact {
  const e = state.effects.get(toolKey(tie.callId));
  const status = told.get(tie.callId);
  // What settle compares the two records on.
  const bound = boundOf(state, tie.callId);
  return {
    callId: tie.callId,
    tool: e ? e.name.replace(/^tool\./, "") : (rolled.get(tie.callId)?.tool ?? tie.tool ?? "a tool"),
    ...(e ? { store: { status: e.status === "completed" ? "completed" : e.status === "failed" ? "failed" : "started", text: e.status === "failed" ? failedText(e.error, crosses) : outputTextOf(e.output), ...(e.status === "completed" ? sentOf(e.output) : {}), ...(e.error?.interrupted ? { interrupted: true } : {}), ...(bound ? { bound } : {}) } as NonNullable<NestedFact["store"]> } : {}),
    ...(rolled.has(tie.callId) ? { rollout: rolled.get(tie.callId)! } : {}),
    ...(status ? { told: status } : {}),
    ...(e?.status === "failed" && e.error?.interrupted && e.error.known ? { known: e.error.message } : {}),
    ...(state.effects.get(parkedKey(tie.callId))?.status === "completed" ? { parked: true as const } : {}),
  };
}

/** A recorded result that held images (bridgeTool's `{ text, images }`) as its text and a line saying how many, which are not
 *  shown again after the interruption; undefined for a result with none, whose repaired output stays as it is. */
export function imagesNoted(output: unknown): string | undefined {
  const images = (output as { images?: unknown } | null)?.images;
  const count = Array.isArray(images) ? images.length : 0;
  if (!count) return undefined;
  return `${outputTextOf(output)}\n\nIt also returned ${count} image${count === 1 ? "" : "s"} (not shown again after the interruption).`;
}

type Image = { mimeType: string; data: string };

/** `value` with `images`' data put back, in order, into its image objects (`{ type: "image", mimeType }` with no data,
 *  as a computer tool's value leaves them): the value whole, as serve's own script isolate gives a script. */
export function withImageData(value: unknown, images: readonly Image[]): unknown {
  let next = 0;
  const fill = (part: unknown): unknown => {
    if (Array.isArray(part)) return part.map(fill);
    if (part === null || typeof part !== "object") return part;
    const record = part as Record<string, unknown>;
    if (record.type === "image" && record.data === undefined && next < images.length) return { ...record, data: images[next++]!.data };
    return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, fill(entry)]));
  };
  return fill(value);
}

/** A nested call's answer from a tool with no value: its items, then a line saying how many images the tool returned,
 *  which are not sent (Codex gives a script an image as its data: URL in the result's text, so a script that prints the
 *  result would send the model the base64 as words); an answer of any other shape, or no images, as it is. */
export function withImagesHeld(answer: unknown, images: readonly unknown[] | undefined): unknown {
  const items = (answer as { contentItems?: unknown } | null)?.contentItems;
  if (!images?.length || !Array.isArray(items)) return answer;
  const count = images.length;
  return { ...(answer as object), contentItems: [...items, { type: "inputText", text: `${count} image${count === 1 ? "" : "s"} it returned ${count === 1 ? "was" : "were"} not sent: in code mode a tool's image reaches the script only as text.` }] };
}

/** A code-mode script's nested call's answer. A tool with a value (a computer tool's) answers the value as JSON text,
 *  its images' data back in it, so the script reads it with JSON.parse and holds each image whole, to compute on or
 *  pass on; any other tool answers its words and a line on its images, which are not sent (`withImagesHeld`). A failed
 *  call's answer, or one of any other shape, as it is. */
export function scriptAnswer(answer: unknown, extras: { images?: readonly Image[]; structured?: unknown } | undefined): unknown {
  const shaped = answer as { contentItems?: unknown; success?: unknown } | null;
  if (extras?.structured === undefined || !Array.isArray(shaped?.contentItems) || shaped.success === false) return withImagesHeld(answer, extras?.images);
  return { ...shaped, contentItems: [{ type: "inputText", text: JSON.stringify(withImageData(extras.structured, extras.images ?? [])) }] };
}

/** A dynamic tool call's answer with `images` after its items, each `{ type: "inputImage", imageUrl }` with a data: URL
 *  (Codex 0.164's DynamicToolCallOutputContentItem); an answer of any other shape, or no images, as it is. */
export function withImages(answer: unknown, images: readonly { mimeType: string; data: string }[] | undefined): unknown {
  const items = (answer as { contentItems?: unknown } | null)?.contentItems;
  if (!images?.length || !Array.isArray(items)) return answer;
  return { ...(answer as object), contentItems: [...items, ...images.map((image) => ({ type: "inputImage", imageUrl: `data:${image.mimeType};base64,${image.data}` }))] };
}

export function codeMode(deps: CodeModeDeps) {
  const { ctx, machine, journal, logged, synced } = deps;
  /** Codex's answers that leave open whether the host exited (scripts.ts unclearEnd), by call id: whether it is known to have.
   *  One of the log restored was settled by the drive that read it live: its record says so, and none is "not known". */
  const lostKnown = new Map<string, boolean>((journal.records?.<{ answer: string }>(LOST_STREAM) ?? []).flatMap((r) => (r.data ? [[r.data.answer, true] as const] : [])));
  const lostAsked = new Map<string, Promise<boolean>>();
  const scripts = new Scripts((answer) => lostKnown.get(answer));
  /** Looked at once per answer, by whichever comes first, its line or the model's next request, which waits for it: the record
   *  is in the log before the model can read that its script was lost, so a restart says the same. */
  const hostLost = (answer: string): Promise<boolean> => {
    const known = lostKnown.get(answer);
    if (known !== undefined) return Promise.resolve(known);
    let asked = lostAsked.get(answer);
    if (!asked) lostAsked.set(answer, (asked = (async () => {
      const gone = (await machine.hostGone?.().catch(() => false)) ?? false;
      if (gone) {
        journal.append(LOST_STREAM, { answer });
        await journal.flush();
      }
      lostKnown.set(answer, gone);
      return gone;
    })()));
    return asked;
  };
  machine.onUnclear?.(hostLost);
  /** The exec each nested call was admitted under. */
  const execOf = new Map<string, string>();
  /** The execs this drive answered itself (recoverItems): their output is the session's words, with no script status. */
  const answeredHere = new Set<string>();
  /** The execs whose script has ended, as the rollout says (completed, failed, or ended by the model's `wait` with
   *  `terminate`): a nested call of one still queued for the session's tool slot is not run (endedScript). */
  const ended = new Set<string>();
  /** The execs one of whose nested calls has come: the model's words before the script are that call's (callWords). */
  const called = new Set<string>();
  /** The `exec` or `wait` waiting on the code-mode host now (its script, and how long Codex waits before it yields), the
   *  nested calls of a script running now, and the timer on the host's silence (HOST_SILENCE_MS). */
  let awaited: { exec: string; yieldMs: number } | undefined;
  let nestedLive = 0;
  /** The turns ended: what is learned of a script after its turn did fails no later one. */
  let turns = 0;
  const clock = deps.clock ?? REAL_CLOCK;
  let silence: unknown;
  /** Times the host's silence again: from now, while an `exec` or `wait` waits on it and no nested call runs. */
  const watch = () => {
    if (silence !== undefined) clock.clearTimeout(silence);
    silence = undefined;
    if (!awaited || nestedLive > 0 || !deps.hostFailed || deps.timed === false) return;
    const left = deps.deadline === undefined ? Infinity : Math.max(0, deps.deadline - clock.now());
    // The model names the yield, as long as it likes.
    const ms = Math.min(Math.min(awaited.yieldMs, left) + HOST_SILENCE_MS, MAX_TIMER_MS);
    const { exec } = awaited;
    silence = clock.setTimeout(() => {
      silence = undefined;
      deps.hostFailed?.(`the host left it unanswered for ${Math.round(ms / 1000)} s`, exec, true);
    }, ms);
  };
  machine.signal?.addEventListener?.("abort", () => {
    awaited = undefined;
    watch();
  }, { once: true });
  /** After a recovery: the `never` calls the log holds a completed outcome for, by tool and arguments, until the turn ends. Each answers one re-issue. */
  const recovered = new Map<string, { tool: string; text: string; sent?: string; bound?: NonNullable<NestedFact["store"]>["bound"] }[]>();
  /** Each `exec` whose row this drive opened on the host's record (SessionIO.ownCalls): its end waits for that write. */
  const rows = new Map<string, Promise<void>>();
  const pendingEnds = new Set<Promise<void>>();
  /** The host's record of `exec`'s end, once its row is written: `output`, failed as a recovery recorded it (RECOVERED_END_STREAM)
   *  or else as its status header says (`failed`). A crash leaves an exec open on the record (its start is marked as one its
   *  harness answers), so its end is always one of these. A recovered exec that ended ok shows its calls' outcomes without
   *  the words telling the model its script was cut short (recoveredRowText): on the record, those are a failed exec's. */
  const endRow = (exec: string, output: string, failed: boolean): void => {
    const own = deps.ownCalls;
    if (!own) return;
    const write = (rows.get(exec) ?? Promise.resolve())
      .then(() => journal.read<{ exec: string; failed: boolean }>(RECOVERED_END_STREAM))
      .then((kept) => {
        const recovered = kept.findLast((r) => r.data.exec === exec)?.data;
        return recovered ? own.ended(exec, recoveredRowText(output, recovered.failed), recovered.failed) : own.ended(exec, output, failed);
      })
      .catch((error) => deps.log("codex: an exec's end was not written", { exec, error: String(error) }))
      .finally(() => pendingEnds.delete(write));
    pendingEnds.add(write);
  };
  // An `exec` of the log restored that Codex finished before the session stopped: its end, which a crash may have kept off
  // the host's record (a call ended there already says nothing).
  for (const line of deps.lines) {
    const said = scripts.note(line);
    if (said?.kind === "finished" && said.unclear !== undefined) lostKnown.set(said.unclear, false);
    if (said?.kind === "finished") endRow(said.exec, said.output, said.failed);
  }
  scripts.restored();
  /** The host's row of the `exec` `exec`, opened once with its script (`{ script }`, as codemode's own input is held), from
   *  its rollout line or, before that line is in the rollout, from the proxy's announcement. */
  const openRow = (exec: string, input: string | undefined): Promise<void> => {
    const own = deps.ownCalls;
    if (!own) return Promise.resolve();
    let row = rows.get(exec);
    if (!row) {
      const open = () => own.opened(exec, "exec", input === undefined ? {} : { script: input });
      row = wordsBefore.get(exec)?.size ? new Promise<void>((resolve) => held.set(exec, () => resolve(open()))) : open();
      rows.set(exec, row);
    }
    return row;
  };
  /** The words before a script and the script itself reach the host by two paths, the app-server's notifications and the model
   *  proxy or the rollout, so either can come first. A script's row waits for every message the model said before it: those
   *  the proxy read that Codex has not told of yet (`toCome`), as they were at the script (`wordsBefore`), and what opens the
   *  rows waiting (`held`). So a later script's row waits for all an earlier one's does, and they open in their order. */
  const toCome = new Set<string>();
  const wordsBefore = new Map<string, Set<string>>();
  const held = new Map<string, () => void>();
  const release = (exec: string): void => {
    wordsBefore.delete(exec);
    const open = held.get(exec);
    held.delete(exec);
    if (open) (deps.inOrder ?? ((work: () => void) => work()))(open);
  };
  /** Words no longer to come: no row waits for them. */
  const past = (ids: readonly string[]): void => {
    for (const id of ids) toCome.delete(id);
    for (const [exec, before] of [...wordsBefore]) {
      for (const id of ids) before.delete(id);
      if (!before.size) release(exec);
    }
  };
  /** Words that were to come and never will. */
  const lost = (ids: readonly string[]): void => {
    const execs = [...held.keys()].filter((exec) => ids.some((id) => wordsBefore.get(exec)?.has(id)));
    if (execs.length) deps.log("codex: an exec's row did not wait for the words before it", { execs });
    past(ids);
  };
  const wordsOver = (): void => lost([...toCome]);
  // The lines read live open an `exec`'s row and end it. An `exec` of the log restored is on the host's record already; a
  // cut-off one ends here too, when its recovered output (recoverItems) reaches the rollout: after the rows of the calls the
  // recovery ran or found cut off, failed as the recovery recorded (RECOVERED_END_STREAM).
  const readLine = (line: string): void => {
    const said = scripts.note(line);
    if (!said) {
      // A notification shares the exec's id but is neither its status nor a wait's answer.
      if (deps.ownCalls?.scriptPart && line.includes("_call_output")) {
        const entry = parseLine(line);
        const item = entry?.payload;
        if (entry?.type === "response_item" && typeof item?.call_id === "string" && scripts.isScriptOutput(item.call_id, item)) {
          deps.ownCalls.scriptPart(undefined, item.call_id, "extra");
        }
      }
      return;
    }
    // The recorded row ends once, with only the final output. Report each live answer separately,
    // before the record flattens images or replaces a recovered answer with its display text.
    if (deps.ownCalls?.scriptPart) {
      const item = parseLine(line)?.payload;
      if (typeof item?.call_id === "string") {
        if (said.kind === "opened" || said.kind === "waiting") deps.ownCalls.scriptPart(said.exec, item.call_id, "start");
        else {
          const output = item.output;
          const replaced = said.kind === "finished" && (said.unclear !== undefined || said.output === LOST_SCRIPT);
          let bytes: number | undefined;
          if (typeof output === "string") bytes = Buffer.byteLength(output);
          else if (Array.isArray(output) && output.length && output.every((part) => part?.type === "input_text" && typeof part.text === "string")) {
            bytes = output.reduce((sum, part) => sum + Buffer.byteLength(part.text), 0);
          }
          deps.ownCalls.scriptPart(said.exec, item.call_id, replaced || bytes === undefined ? {} : { bytes });
        }
      }
    }
    // Codex waits on the host from an exec's line or a wait's on its cell, until an output answers it.
    awaited = said.kind === "opened" || said.kind === "waiting" ? { exec: said.exec, yieldMs: said.yieldMs } : awaited?.exec === said.exec ? undefined : awaited;
    watch();
    if (said.kind === "finished") ended.add(said.exec);
    if (said.kind === "finished" && said.unclear !== undefined && !answeredHere.has(said.exec)) {
      const { exec, output, unrun, unclear } = said;
      const at = turns;
      void hostLost(unclear).catch(() => false).then((lost) => {
        const goesOn = lost && scripts.lostOne();
        endRow(exec, goesOn ? LOST_SCRIPT : output, goesOn);
        if (!goesOn && at === turns) deps.hostFailed?.(`Codex answered it with no script status: ${unrun}`, exec);
      });
      return;
    }
    if (said.kind === "finished" && said.unrun !== undefined && !answeredHere.has(said.exec)) deps.hostFailed?.(`Codex answered it with no script status: ${said.unrun}`, said.exec, silentHost(said.unrun));
    if (!deps.ownCalls) return;
    if (said.kind === "opened") void openRow(said.exec, said.input).catch((error) => deps.log("codex: an exec's row was not written", { exec: said.exec, error: String(error) }));
    else if (said.kind === "finished") endRow(said.exec, said.output, said.failed);
  };
  machine.onRolloutLine?.(readLine);

  /** Each `exec` an answer of the model's carried (the proxy's announcement, before Codex has it), with its script, until
   *  Codex answers it. */
  const unanswered = new Map<string, string | undefined>();
  machine.onWords?.((id) => void toCome.add(id));
  machine.onAnswer?.((exec) => {
    if (exec === undefined || !deps.ownCalls) return;
    // The proxy can see the call before the rollout does, even for a script that uses no host tool.
    deps.ownCalls.scriptPart?.(exec, exec, "start");
    unanswered.set(exec, machine.announcedInput?.(exec));
    if (toCome.size) wordsBefore.set(exec, new Set(toCome));
  });
  // Codex answered an `exec` (the model's next request carries its output): its row is written now, when no line or
  // nested call of it wrote one yet, before the answer after it can say anything. A script that calls no host tool has no
  // nested call to write it, and its line is read from the rollout on a timer and at the turn's end, after the words the
  // model said past it: written then, the row would follow those words on the host's record, and the turn would read as one
  // that said nothing after its last call.
  machine.onAnswered?.((callIds) => {
    for (const exec of callIds) {
      if (!unanswered.has(exec)) continue;
      const input = unanswered.get(exec);
      unanswered.delete(exec);
      void openRow(exec, scripts.inputOf(exec) ?? input).catch((error) => deps.log("codex: an exec's row was not written", { exec, error: String(error) }));
    }
  });

  /** The script a nested call is tied to now, as the log, the proxy's latest answer and Codex's own log have it. */
  const tieNow = (callId: string) => scripts.tie(machine.announcedExec?.(), (id) => logged.has(id), callId, machine.cellOf?.bind(machine));

  /** A nested call: wait for its script's line, as the harness's barrier waits for a call's own, and, where more than one live
   *  script could have made it, for the lines of Codex's log that say which. True: admitted. Else what the model is told: a
   *  `never` call is declined with it, a replay-safe one runs untied. */
  const admit = async (callId: string, never: boolean): Promise<true | string> => {
    let tie: ReturnType<typeof tieNow> | undefined;
    const started = Date.now();
    const look = async () => {
      await synced();
      tie = tieNow(callId);
      if (tie.kind === "ambiguous") {
        // Codex's line naming this call's cell may be a moment behind the call; the scripts' own cells come as they yield.
        return machine.cellOf && (machine.cellOf(callId) !== undefined || Date.now() - started < CELL_LINE_MS) ? undefined : false;
      }
      if (tie.kind !== "tied") return undefined;
      execOf.set(callId, tie.exec);
      logged.add(callId);
      await journal.flush();
      return true;
    };
    if (await untilLogged(look, deps.waitMs(), machine.signal)) return true;
    if (tie?.kind === "ambiguous") {
      deps.log(never ? "codex: declined a nested call whose script cannot be told among the live ones" : "codex: a nested call runs untied: its script cannot be told among the live ones", { callId, live: tie.live });
      return tie.open.length ? openScriptText(tie.open) : deps.declined;
    }
    deps.log(never ? "codex: declined a call whose function_call line is not in the log" : "codex: a nested call runs untied: its script's line is not in the log", { callId });
    return deps.declined;
  };

  /** After a recovery: every `never` call of the interrupted turn the log holds a completed outcome for (the session's record or, when it
   *  lost the end, the rollout's: Codex writes that line only after our tool answered, so the effect happened), each answering one
   *  re-issue. Read from the turn's tie records, not from the outputs a recovery repairs: a turn recovered once already has its exec
   *  answered, and a script that yielded has its exec answered by the running-cell output, yet their calls ran. */
  const arm = async (since: number): Promise<void> => {
    recovered.clear();
    const state: SessionState = ctx.state();
    const rolled = completedNested(deps.lines);
    for (const tie of (await journal.read<Tie>(NESTED_STREAM)).map((r) => r.data)) {
      if (tie.since !== since) continue;
      const e = state.effects.get(toolKey(tie.callId));
      if (e?.replay !== "never") continue;
      const fact = factOf(state, rolled, tie, deps.budget?.crosses);
      const settled = settle(fact);
      if (settled.kind !== "completed") continue;
      const key = callKey(fact.tool, e.input);
      recovered.set(key, [...(recovered.get(key) ?? []), { tool: fact.tool, text: settled.text, ...(fact.store?.bound ? { bound: fact.store.bound } : {}), ...(fact.store?.sent !== undefined ? { sent: fact.store.sent } : {}) }]);
    }
  };

  /** A `never` call the log holds a completed outcome for, re-issued after a recovery: its answer from the log, taken once. Held
   *  to the host's bound as the bridge holds a call's result (`boundResult`): the log keeps the result whole. */
  function answeredAgain(tool: string, args: unknown, callId?: string): string | undefined {
    const again = recovered.get(callKey(tool, args))?.shift();
    if (!again) return undefined;
    deps.log("codex: answered a never call from the log: it completed before the interruption", { ...(callId ? { callId } : {}), tool: again.tool });
    // A script's call of a tool with a value gets that value's JSON again, as the first call did (scriptAnswer): the script
    // parses it, so no words go before it.
    if (callId !== undefined && NESTED_CALL.test(callId) && again.sent !== undefined) return again.sent;
    const text = again.bound?.whole === again.text.length ? boundResult(again.text, deps.budget, again.bound).text : again.text;
    return boundResult(`Recorded earlier in this turn, not run again: ${text}`, deps.budget).text;
  }

  /** The cell a dangling call waited on, when it is code mode's `wait` (a function call named `wait` with a `cell_id`, and no host tool of
   *  that name); otherwise `undefined`. */
  const waitedCell = (c: Dangling): string | undefined => {
    if (c.type !== "function_call" || c.name !== "wait" || deps.bridge.get("wait")) return undefined;
    try {
      const cell = (JSON.parse(c.arguments ?? "") as { cell_id?: unknown }).cell_id;
      return typeof cell === "string" || typeof cell === "number" ? String(cell) : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    /** `never` calls the interrupted turn completed answer their re-issue from the log until the turn ends (a sub-agent's
     *  thread, whose turn no recovery note resumes: children.ts). */
    arm,
    async waitForEnds(): Promise<void> {
      await Promise.all(pendingEnds);
    },
    /** A line of the rollout written here, that no tail of it reads (a sub-agent's repair: children.ts). */
    readLine,
    /** A notification of the thread's: an `exec`'s row waits for the words before it (openRow). Codex tells of its messages in
     *  order, so once one starts, none before it is still to come (Codex dropped that answer and asked again); one the proxy
     *  did not read, or the turn's end, says so of them all. */
    note(n: { method: string; params?: Record<string, any> }): void {
      if (n.method === "turn/completed") return wordsOver();
      const item = n.params?.item;
      if (item?.type !== "agentMessage") return;
      if (n.method === "item/completed") return past([item.id]);
      if (n.method !== "item/started") return;
      const ids = [...toCome];
      lost(toCome.has(item.id) ? ids.slice(0, ids.indexOf(item.id)) : ids);
    },
    /** The thread's turn is over, however it ended: no row waits for words any longer. */
    wordsOver,
    /** Whether a script is out with the code-mode host now: an `exec` or `wait` waits on it, or a nested call of a script runs.
     *  The host's own silence bound (HOST_SILENCE_MS) times that wait; the harness's bound on Codex's silence does not. */
    withHost(): boolean {
      return awaited !== undefined || nestedLive > 0;
    },
    /** Whether `callId` is a nested call of a script that has ended: Codex has answered its exec or the `wait` on its cell, so
     *  nothing reads the call's answer. The harness asks it as the call's turn in the session's one tool slot comes, and runs
     *  no such call: a script the model ended while hundreds of its calls queued would otherwise run them all, one at a
     *  time, after it, and hold the next script's calls behind them. */
    endedScript(callId: string): boolean {
      const exec = execOf.get(callId);
      return exec !== undefined && exec !== UNWATCHED && ended.has(exec);
    },
    /** Which of the model's words go with `callId` in the transcript: `all` for a call of the model's own; `none` for a
     *  script's later call, which comes whenever the script makes it, after words
     *  the model said since (beside a `wait` on the script, or its answer): kept as the model's own, they stay its answer
     *  when the turn ends on them; and for a script's first call, its exec's id: it takes only the words of the answer that
     *  carried the script and those before it, never a later answer's, however late the script makes the call. A script's
     *  call tied to no exec yet (its exec's line not read, the latest answer carrying none) names none: it takes the words
     *  of the latest answer that carried an exec and earlier ones, as no script comes from a later answer. */
    callWords(callId: string): "all" | "none" | { exec?: string } {
      if (!NESTED_CALL.test(callId)) return "all";
      const exec = execOf.get(callId);
      if (exec === undefined || exec === UNWATCHED) return {};
      if (called.has(exec)) return "none";
      called.add(exec);
      return { exec };
    },
    /** The app-server's request handler, with a code-mode host tool call handled before the harness's own. */
    request<R extends { method: string; params?: Record<string, unknown> }>(next: (req: R) => Promise<unknown>) {
      return async (req: R): Promise<unknown> => {
        if (req.method === "item/tool/call") {
          const p = req.params ?? {};
          const callId = String(p.callId ?? "");
          const tool = deps.bridge.get(String(p.tool));
          // After a recovery, a `never` call the log already holds a completed outcome for, called again (a script that was cut short and
          // written again re-issues every call it made): answered from the log, run no more.
          const again = tool?.replay === "never" ? answeredAgain(tool.name, p.arguments, callId) : undefined;
          if (again !== undefined) return { contentItems: [{ type: "inputText", text: again }], success: true };
          if (NESTED_CALL.test(callId)) {
            // A fresh call is tied to its script's line first when it may run at most once and, with the host's gate, always:
            // a park seals the log, and a resume settles a parked call from its script's tie. A `never` call left untied is
            // declined; a replay-safe one runs, as a replay-safe call of the model's own whose line lags does.
            const never = tool?.replay === "never";
            if ((never || deps.gated) && !ctx.isMemoized(toolKey(callId))) {
              const admitted = await admit(callId, never);
              if (admitted !== true && never) return { contentItems: [{ type: "inputText", text: admitted }], success: false };
            }
            const tie = tieNow(callId);
            const exec = execOf.get(callId) ?? (tie.kind === "tied" || tie.kind === "held" ? tie.exec : undefined);
            if (exec) execOf.set(callId, exec);
            // On the host's record the call sits under its exec's row, written first (from the proxy's announcement when the
            // exec's line is not in the rollout yet), as a codemode script's calls sit under its call on every other harness.
            // A call tied to no known exec names none: no parent is made up.
            if (exec && exec !== UNWATCHED && deps.ownCalls) {
              // Codex asks for the call where it tells of its words, in order: none before its script is still to come.
              lost([...(wordsBefore.get(exec) ?? [])]);
              await openRow(exec, scripts.inputOf(exec) ?? machine.announcedInput?.(exec)).catch((error) => deps.log("codex: an exec's row was not written", { exec, error: String(error) }));
              deps.ownCalls.nestedIn(callId, exec);
            }
            // Never the unwatched-answer marker: a call tied to no known exec is journaled with none.
            journal.append(NESTED_STREAM, { callId, exec: exec === undefined || exec === UNWATCHED ? null : exec, since: openTurn(ctx.state())?.since ?? -1, ...(typeof p.turnId === "string" ? { turn: p.turnId } : {}), tool: String(p.tool), args: p.arguments ?? {} } satisfies Tie);
            // The tie is in the log before the call goes on to the host's gate or runs: a park seals the log, and a resume
            // finishes a parked call only from its tie (the harness's barrier, which flushes a call of the model's own, is
            // not run for a nested call).
            if (never || deps.gated) await journal.flush();
          }
          // The harness answers with the result's text; its images follow as `inputImage` items, which Codex 0.164's
          // dynamic tool output takes (DynamicToolCallResponse.contentItems, its app-server schema), each a data: URL.
          // The call runs first (`next`): its images and value are kept by the bridge as it answers, and taken after,
          // whether or not the answer was built, so a call whose answer throws leaves none in the bridge for the session's life.
          let extras: { images?: readonly Image[]; structured?: unknown } | undefined;
          let answer: unknown;
          // A script's nested call running is no silence of the host's: its timer starts again once the call is answered.
          const nested = NESTED_CALL.test(callId);
          if (nested) {
            nestedLive += 1;
            watch();
          }
          try {
            answer = await next(req);
          } finally {
            extras = deps.bridge.take?.(callId);
            if (nested) {
              nestedLive -= 1;
              watch();
            }
          }
          // A script's nested call gets the tool's value, images and all, to compute on (scriptAnswer); the model's own
          // call gets the words and the images to look at.
          return NESTED_CALL.test(callId) ? scriptAnswer(answer, extras) : withImages(answer, extras?.images);
        }
        return next(req);
      };
    },

    /** The outputs injected for the calls the rollout left dangling: a cut-off `exec` gets a custom tool call output from the log, in place of `items`';
     *  any other call keeps its generic output, as an item of its own kind, and code mode's `wait` is told that it had started. `since`: the
     *  turn the dangling calls ran in: the interrupted one a recovery note resumes, or with none, the turn that ended last. Every output is then
     *  held to the host's bound as the tool bridge holds a call's result (`boundResult`): these come from the log, not through the bridge, and
     *  both repairs (with a recovery note and without) inject what this leaves. A recovered script's output (a cut-off exec's, a resumed
     *  `wait`'s) quotes each finished call's result as the script was handed it and holds its whole to its own bound
     *  (scripts.ts recoveryMaxChars, at the session's window); on a resume, the calls it tells the outcome of are recorded for the note (SHOWN_STREAM). `resume`: the open turn a recovery note resumes, whose
     *  parked nested calls run now; the repair of an ended turn (repairUnnoted) only tells, and runs nothing. `stopped`: the ids of
     *  turns that were stopped, and of their calls: nothing of their scripts runs, nor, with any, a call that names neither. */
    async recoverItems(items: Record<string, unknown>[], dangling: readonly Dangling[], lines: readonly string[], since: number, resume = false, stopped: ReadonlySet<string> = new Set()): Promise<void> {
      // The scripts of the turn ended for a silent host: nothing of them runs, and their outputs say so.
      const silent = new Map((await journal.read<SilentScript>(SILENT_STREAM)).flatMap((r) => (r.data.since === since ? [[r.data.exec, r.data] as const] : [])));
      const ties = (await journal.read<Tie>(NESTED_STREAM)).map((r) => r.data);
      const execs = dangling.filter(isExec).map((d) => d.callId);
      const rolled = completedNested(lines);
      // A nested call of a cut-off exec that never reached its intent and that Codex was never answered (its script went with
      // the session: the host's gate parked it for a person's approval, or a crash came before its intent) runs now, through
      // the bridge under its own id, the gate first, so the person's answer on it holds, as a dangling call of the model's own
      // does (resumeUnstartedCalls): its outcome is the exec's output, and nothing runs it again. A gate that parks again
      // rejects out of here, nothing written. Only on the resume of the open turn: an ended turn's repair runs nothing, so a call a
      // person may never have answered does not run on a later turn. A script whose exec had yielded ("Script running") made
      // its call in this turn while the model waited on its cell: that call runs too, and the dangling `wait` tells its
      // outcome (with none dangling there is nowhere to tell it, and it does not run).
      const resumed = new Map<string, NonNullable<NestedFact["resumed"]>>();
      const cut = new Set(execs);
      const carrier = dangling.findIndex((c) => !isExec(c) && waitedCell(c) !== undefined);
      const yieldedTies: Tie[] = [];
      const ranBefore = resume ? new Set((await journal.read<{ callId: string }>(RESUMED_STREAM)).map((r) => r.data.callId)) : new Set<string>();
      for (const tie of resume ? ties : []) {
        const from = tie.exec ?? tie.turn;
        if (from === undefined ? stopped.size > 0 : stopped.has(from)) continue;
        // Nor a call of this turn whose script could not be told: it may be a silent one's.
        if (tie.exec === null ? tie.since === since && silent.size > 0 : silent.has(tie.exec)) continue;
        const cutOff = tie.exec === null ? tie.since === since && execs.length > 0 : cut.has(tie.exec);
        const yielded = !cutOff && carrier >= 0 && tie.since === since;
        const done = ctx.state().effects.get(toolKey(tie.callId));
        // Run on an earlier recovery of this turn that stopped before the wait was answered: told from its record.
        if (yielded && ranBefore.has(tie.callId) && (done?.status === "completed" || done?.status === "failed") && !rolled.has(tie.callId)) {
          resumed.set(tie.callId, { text: done.status === "failed" ? failedText(done.error, deps.budget?.crosses) : outputTextOf(done.output), isError: done.status === "failed", ran: true });
          yieldedTies.push(tie);
          continue;
        }
        if ((!cutOff && !yielded) || tie.tool === undefined || done || rolled.has(tie.callId)) continue;
        if (!deps.bridge.call || !deps.bridge.get(tie.tool)) continue;
        if (yielded) {
          journal.append(RESUMED_STREAM, { callId: tie.callId });
          await journal.flush();
        }
        const result = await deps.bridge.call(tie.tool, tie.args ?? {}, tie.callId);
        // Whether it ran is the gate's answer, not its record: a tool that `nests` (a learned workflow) leaves no effect of its own.
        resumed.set(tie.callId, { text: result.text, isError: result.isError, ran: !result.refused });
        if (yielded) yieldedTies.push(tie);
      }
      const state: SessionState = ctx.state();
      // Each cut-off exec lists its own calls. A call whose script could not be told when it ran (an answer the proxy did not see to its end)
      // is listed once, apart, in the LAST cut-off exec's output, if it ran in this interrupted turn.
      const told = new Map((recoveryNote(state)?.calls ?? []).map((c) => [c.callId, c.status] as const));
      const fact = (tie: Tie): NestedFact => ({ ...factOf(state, rolled, tie, deps.budget?.crosses, told), ...(resumed.has(tie.callId) ? { resumed: resumed.get(tie.callId)! } : {}) });
      const listed = recoveryFacts(execs, ties, since, fact);
      // The exec each dangling `wait`'s cell belongs to, as the rollout has it.
      const yielders = new Scripts();
      for (const line of lines) yielders.note(line);
      // The outputs built here hold their quoted results to their own bound (scripts.ts recoveryMaxChars, at the session's window): every other is
      // held to the host's below. The calls whose outcome they tell, for the turn's recovery note.
      const built = new Set<number>();
      const shown: string[] = [];
      dangling.forEach((c, i) => {
        if (!isExec(c)) {
          // Code mode's `wait` on a cell had started: the generic answer, that the call never started, would be false.
          const cell = waitedCell(c);
          const item = items[i] as { call_id?: unknown; output?: unknown };
          // A completed call whose result held images (bridgeTool records { text, images }): repairOutput gives the record
          // as JSON, so the model would read their base64 as text. Its text and a line on them instead; they are not sent.
          const done = state.effects.get(toolKey(c.callId));
          const pictured = cell === undefined && done?.status === "completed" ? imagesNoted(done.output) : undefined;
          const answered = cell !== undefined && i === carrier && yieldedTies.length > 0 ? yieldedTies.map((tie) => ({ ...factOf(state, rolled, tie, deps.budget?.crosses, told), resumed: resumed.get(tie.callId)! })) : undefined;
          // This output finishes the cell's exec, and it carries no status header: that exec ends as its last call says, or
          // failed, its host gone silent.
          const exec = cell === undefined ? undefined : yielders.execOn(cell);
          const quiet = exec !== undefined && silent.has(exec);
          const recovered = quiet ? silentScript(cell, ties.filter((tie) => tie.exec === exec).map(fact), [], deps.budget) : answered && cell !== undefined ? waitResumed(cell, answered, deps.budget) : undefined;
          const waited = cell === undefined ? undefined : recovered ? recovered.output : waitStoppedText(cell);
          if (recovered) {
            built.add(i);
            shown.push(...recovered.shown);
          }
          if (exec !== undefined) {
            journal.append(RECOVERED_END_STREAM, { exec, failed: quiet || recoveredFailed(ties.filter((tie) => tie.exec === exec).map(fact)) });
            answeredHere.add(exec);
          }
          items[i] = withOutputKind(waited !== undefined ? { ...item, output: waited } : pictured !== undefined ? { ...item, output: pictured } : item, c);
          return;
        }
        const { own, loose } = listed.get(c.callId)!;
        // Only the calls the output still tells after its bound: a call cut from it is not said to be above.
        const quiet = silent.get(c.callId);
        const recovered = quiet ? silentScript(quiet.cell, own, loose, deps.budget) : execRecovery(own, loose, deps.budget);
        items[i] = { type: "custom_tool_call_output", call_id: c.callId, output: recovered.output };
        journal.append(RECOVERED_END_STREAM, { exec: c.callId, failed: quiet !== undefined || recoveredFailed(own) });
        answeredHere.add(c.callId);
        built.add(i);
        shown.push(...recovered.shown);
      });
      items.forEach((item, i) => {
        if (!built.has(i) && typeof item.output === "string") item.output = boundResult(item.output, deps.budget, boundOf(state, dangling[i]!.callId)).text;
      });
      if (resume && shown.length > 0) journal.append(SHOWN_STREAM, { since, callIds: shown, threadId: deps.threadId() });
      // Every record above is in the log before the outputs are injected.
      await journal.flush();
    },

    /** With no recovery note, the calls the rollout has no output for get theirs from the log before any turn is sent: a turn that ended without
     *  them (one interrupted mid-call, or settled instead of resumed) left them dangling, and the provider refuses a history with a call unanswered.
     *  Nothing is armed here: a new turn that calls a `never` call the ended turn completed runs it. */
    async repairUnnoted(lines: readonly string[]): Promise<void> {
      const dangling = summarizeRollout(lines).dangling;
      if (dangling.length === 0) return;
      const items: Record<string, unknown>[] = dangling.map((c) => ({ type: "function_call_output", call_id: c.callId, output: repairOutput(ctx.state(), c, deps.budget?.crosses) }));
      // A cut-off exec of the ended turn still lists the calls of that turn whose script could not be told: they ran.
      await this.recoverItems(items, dangling, lines, endedTurnSince(ctx.state()));
      await deps.guard(deps.rpc().request("thread/inject_items", { threadId: deps.threadId(), items }));
      await deps.guard(synced());
    },

    /** Before the turn that resumes one whose script a silent host ended: where Codex had answered that script in its own
     *  words, so no output of the session's says what became of it, the model is told once, with its calls on record. */
    async tellSilent(lines: readonly string[], since: number): Promise<void> {
      const thread = deps.threadId();
      const answered = new Set((await journal.read<{ exec: string }>(RECOVERED_END_STREAM)).map((r) => r.data.exec));
      const told = new Set((await journal.read<{ exec: string; threadId: string }>(CUT_OFF_STREAM)).flatMap((r) => (r.data.threadId === thread ? [r.data.exec] : [])));
      const owed = (await journal.read<SilentScript>(SILENT_STREAM)).map((r) => r.data).filter((one) => one.since === since && !answered.has(one.exec) && !told.has(one.exec));
      if (owed.length === 0) return;
      const ties = (await journal.read<Tie>(NESTED_STREAM)).map((r) => r.data);
      const rolled = completedNested(lines);
      const text = `The harness, not the user, adds this: ${silentText(owed.map(({ exec, cell }) => ({ ...(cell === undefined ? {} : { cell }), facts: ties.filter((tie) => tie.exec === exec).map((tie) => factOf(ctx.state(), rolled, tie, deps.budget?.crosses)) })), deps.budget)}`;
      await deps.guard(deps.rpc().request("thread/inject_items", { threadId: thread, items: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }] }));
      await deps.guard(synced());
      for (const { exec } of owed) journal.append(CUT_OFF_STREAM, { exec, threadId: thread });
      await deps.guard(journal.flush());
    },

    /** The cell the script `exec` yielded on, as the model knows it: none for one that has not yielded. */
    yieldedOn(exec: string): string | undefined {
      return scripts.yieldedOn(exec);
    },

    /** Before a turn is sent on a resumed thread: a script the model left running went with the Codex that ran it, and the thread says
     *  only "Script running". The model is told once that it ended, with how each of its calls ended (cutOffText). */
    async tellCutOff(lines: readonly string[]): Promise<void> {
      const thread = deps.threadId();
      const cut = scripts.cutOff().filter(({ exec }) => !answeredHere.has(exec));
      if (cut.length === 0) return;
      const told = new Set((await journal.read<{ exec: string; threadId: string }>(CUT_OFF_STREAM)).flatMap((r) => (r.data.threadId === thread ? [r.data.exec] : [])));
      const owed = cut.filter(({ exec }) => !told.has(exec));
      if (owed.length === 0) return;
      const ties = (await journal.read<Tie>(NESTED_STREAM)).map((r) => r.data);
      const rolled = completedNested(lines);
      const text = cutOffText(owed.map(({ exec, cell }) => ({ cell, facts: ties.filter((tie) => tie.exec === exec).map((tie) => factOf(ctx.state(), rolled, tie, deps.budget?.crosses)) })), deps.budget);
      await deps.guard(deps.rpc().request("thread/inject_items", { threadId: thread, items: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }] }));
      // In the log before it is recorded as told: a crash between the two tells it again and never leaves it out.
      await deps.guard(synced());
      for (const { exec } of owed) journal.append(CUT_OFF_STREAM, { exec, threadId: thread });
      await deps.guard(journal.flush());
    },

    /** The user's turn that resumes an interrupted one: only the user's own words, or a bare nudge. The harness's note about the turn goes to
     *  the model as a developer message, injected once for this interrupted turn on each thread (every turn opens with `thread/resume`, so
     *  injecting on each would repeat it; a thread started in place of the one told, harness.ts CONVERSATION_RESTARTED, holds none of it and is
     *  told again). Of a turn a person stopped, only a thread started after the stop is told: the one it ran on holds it.
     *  A record that names no thread counts for none. With no statuses-only note to give, nothing is injected: the full note
     *  carries tool outputs and goes in no slot of the model's. `lines`: the rollout the thread resumed from, none for a new thread. */
    async resumeTurn(note: { turn: { since: number }; pending: { text?: string }[] }, owed: { text?: string }[], lines: readonly string[] = []): Promise<string> {
      await arm(note.turn.since);
      const thread = deps.threadId();
      // The calls whose outcome a recovered script output of this turn tells, on this thread: the note says it is there, not that
      // it is not shown.
      const shown = new Set((await journal.read<{ since: number; callIds: string[]; threadId?: string }>(SHOWN_STREAM)).filter((r) => r.data.since === note.turn.since && r.data.threadId === thread).flatMap((r) => r.data.callIds));
      // The other calls whose output the thread holds. A script that yielded and went with its Codex has told only what came before.
      const above = new Map<string, "own" | "script">([...answeredCalls(lines)].map((id) => [id, "own"]));
      const cut = new Set(scripts.cutOff().map(({ exec }) => exec));
      for (const { callId, exec } of (await journal.read<Tie>(NESTED_STREAM)).map((r) => r.data)) if (typeof exec === "string" && above.has(exec) && !cut.has(exec)) above.set(callId, "script");
      const stoppedAt = stoppedOpen(ctx.state());
      // A thread this drive started may still be on its way to the log.
      if (stoppedAt !== undefined) await deps.guard(journal.flush());
      const startedAt = (await journal.read<{ threadId: string }>(THREAD_STREAM)).findLast((r) => r.data.threadId === thread)?.at;
      const afresh = stoppedAt !== undefined && startedAt !== undefined && startedAt > stoppedAt;
      const system = recoverySystemNote(ctx.state(), shown, above, afresh);
      // A thread told of the stop is told as well when a process is lost later in that turn.
      const noted = (await journal.read<{ since: number; threadId?: string; stopped?: true }>(RECOVERY_NOTE_STREAM)).some((r) => r.data.since === note.turn.since && r.data.threadId === thread && (r.data.stopped === true) === afresh);
      if (system !== undefined && !noted) {
        await deps.guard(deps.rpc().request("thread/inject_items", { threadId: thread, items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: system }] }] }));
        // The injected item is in the log before it is recorded as injected: a record without it would leave the note out of every later resume.
        await deps.guard(synced());
        journal.append(RECOVERY_NOTE_STREAM, { since: note.turn.since, threadId: thread, ...(afresh ? { stopped: true as const } : {}) });
        await deps.guard(journal.flush());
      }
      return recoveryUserTurn(owed.map((s) => s.text ?? ""), note.pending.map((s) => s.text ?? ""));
    },

    /** After a crash, in a turn Codex ended completed: what is said of the first `exec` of its last Codex turn that Codex answered
     *  with no script status (as hostFailed says it live), if one is there and no recovery answered it (RECOVERED_END_STREAM: that
     *  answer is the adapter's, with no header of its own). Codex can end its turn completed before the harness's interrupt
     *  reaches it, and its end line is in the log before the turn's failed end is written: a crash between the two must not
     *  leave the recovery to end completed a turn whose script the host never ran. */
    async unrunInLastTurn(lines: readonly string[]): Promise<string | undefined> {
      // Nor one ended for a silent host: the model is told of it, and the turn went on.
      const answered = new Set([...(await journal.read<{ exec: string }>(RECOVERED_END_STREAM)), ...(await journal.read<{ exec: string }>(SILENT_STREAM))].map((r) => r.data.exec));
      const read = new Scripts((answer) => lostKnown.get(answer) ?? false);
      let unrun: string | undefined;
      for (const line of lines) {
        const l = parseLine(line);
        if (l?.type === "event_msg" && l.payload?.type === "task_started") unrun = undefined;
        const said = read.note(line);
        if (unrun === undefined && said?.kind === "finished" && said.unrun !== undefined && !answered.has(said.exec)) unrun = `Codex answered it with no script status: ${said.unrun}`;
      }
      return unrun;
    },

    /** A turn ended: the calls answered from the log were for it alone. */
    turnEnded(): void {
      turns += 1;
      recovered.clear();
      unanswered.clear();
      awaited = undefined;
      watch();
    },
  };
}

export type { RolloutSummary };
