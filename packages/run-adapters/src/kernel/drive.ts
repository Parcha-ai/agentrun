// A session's drive over its records: the kernel the copied harness code runs on. Written for AgentRun.
//
// An effect is an intent (`kernel.start`), then at most one outcome (`kernel.end`), both durable before the code that
// follows them goes on: a completed or failed key is answered from its records and never run again. One drive holds a
// session at a time, and the store enforces it: a drive writes through the session's writer, which a newer open of the
// session fences, so a stale drive's next write is refused and it gets a `Restart`, never a result. So when a drive
// opens, an intent with no outcome was cut off by the process that wrote it: a `safe` one is released to run again (`kernel.retry`), a `never` one is recorded failed and interrupted
// ("it may or may not have taken effect") and is never run again. Input is a `kernel.submission` record; an effect that
// names submissions in `placed` takes them out of `pending()` at its intent, and a withdraw written before that wins:
// that placement places nothing and its effect throws `Restart`.
import { Buffer } from "node:buffer";
import { SessionFenced } from "../errors.js";
import type { SessionRecord, SessionWriter } from "../types.js";
import { JOURNAL, journalKey, type JournalBatch } from "../process/records.js";
import { BLOB_RECORD, writeBlob } from "./blobs.js";
import { EffectFailure, EffectInterrupted, Fatal, Restart } from "./errors.js";
import type { DriveContext, EffectIO, EffectOptions, EffectRecord, HostToolIO, SessionState, Submission } from "./types.js";

export const KERNEL_RECORDS = {
  submission: "kernel.submission",
  start: "kernel.start",
  end: "kernel.end",
  retry: "kernel.retry",
} as const;

/** What an interrupted `never` effect's error says. */
export const INTERRUPTED_TEXT = "interrupted: the process running it stopped before it reported an outcome; it may or may not have taken effect";

/** Why a host tool's call is aborted when the agent's MCP client goes before its answer: for the log, never a row's words. */
export const CLIENT_GONE = "the MCP client went away before the answer";

type StartData = { key: string; stepId: string; name: string; replay: EffectRecord["replay"]; input: unknown; placed: string[]; attempt: number; startedAt: string };
type EndData = { stepId: string; status: "completed" | "failed"; output?: unknown; error?: EffectRecord["error"] };
type SubmissionData = Omit<Submission, "receivedAt"> & { receivedAt: string };

/** The state a session's records fold to. */
export function foldSession(runId: string, records: readonly SessionRecord[]): SessionState {
  const fold = sessionFold(runId);
  fold.add(records);
  return fold.state;
}

/** A fold kept open: `add` folds more records into `state` in place, so a drive's append costs the records it wrote,
 *  not the whole log again. Records added in order fold to what `foldSession` gives for all of them. */
function sessionFold(runId: string): { state: SessionState; add(records: readonly SessionRecord[]): void } {
  const state: SessionState = { runId, status: "running", submissions: [], placed: new Set(), withdrawn: new Set(), effects: new Map(), effectOrder: [] };
  const byStep = new Map<string, EffectRecord>();
  const carry = carrying();
  return {
    state,
    add: (records) => {
      for (const record of records) {
        if (record.kind === KERNEL_RECORDS.submission) {
          const data = record.data as unknown as SubmissionData;
          if (state.submissions.some((s) => s.id === data.id)) continue;
          // A withdraw lands only while its target is not placed yet.
          if (data.kind === "withdraw" && data.target && !state.placed.has(data.target)) state.withdrawn.add(data.target);
          const text = carry(state, data);
          state.submissions.push({ ...data, ...(text === undefined ? {} : { text }), receivedAt: new Date(data.receivedAt) });
        } else if (record.kind === KERNEL_RECORDS.start) {
          const data = record.data as unknown as StartData;
          const existing = state.effects.get(data.key);
          // A key's first intent wins; a later one is the same key run again after a release.
          if (existing && existing.status !== "pending") continue;
          // A placement a withdraw beat places nothing, not even its other submissions: the effect that wrote it is
          // refused (`Restart`), and the next drive places what is still pending.
          const placed = data.placed.some((id) => state.withdrawn.has(id)) ? [] : data.placed;
          const effect: EffectRecord = { key: data.key, stepId: data.stepId, name: data.name, replay: data.replay, input: data.input, status: "running", attempt: data.attempt, startedAt: new Date(data.startedAt), placed };
          if (existing) Object.assign(existing, effect, { output: undefined, error: undefined });
          else { state.effects.set(data.key, effect); state.effectOrder.push(effect); }
          byStep.set(data.stepId, existing ?? effect);
          for (const id of placed) state.placed.add(id);
        } else if (record.kind === KERNEL_RECORDS.end) {
          const data = record.data as unknown as EndData;
          const effect = byStep.get(data.stepId);
          // An outcome applies only to an effect that is running under that step.
          if (!effect || effect.status !== "running" || effect.stepId !== data.stepId) continue;
          effect.status = data.status;
          if (data.status === "completed") effect.output = data.output;
          else effect.error = data.error ?? { message: "failed" };
        } else if (record.kind === KERNEL_RECORDS.retry) {
          const effect = byStep.get((record.data as { stepId: string }).stepId);
          if (effect && effect.status === "running") effect.status = "pending";
        }
      }
    },
  };
}

/** What the next prompt or follow-up says of the ones a stop withdrew before any work on them began (`carry`). */
export const stoppedLine = (count: number): string =>
  count === 1 ? "(The message above was stopped before any work on it began.)" : "(The messages above were stopped before any work on them began.)";

/** The carry, as the fold meets each submission: a prompt or follow-up after withdraws with `carry` of prompts and
 *  follow-ups (those since the one before it, in order, with whatever each of them carried, so several stops before a
 *  message all reach it) holds their texts first, then `stoppedLine`, then its own. A steer carries nothing, and is
 *  carried only where a client's stop withdrew it (process/settle.ts withdrawStopped). It is the submission's text in the
 *  session's state, so every reader of it, pending or placed (the harness's send, and a crash's recovery of a placed
 *  message its CLI never recorded), has the stopped words. */
function carrying(): (state: SessionState, data: SubmissionData) => string | undefined {
  // Each prompt's and follow-up's own words, and the words it carried.
  const own = new Map<string, { kind: Submission["kind"]; text?: string }>();
  const carried = new Map<string, string[]>();
  let waiting: string[] = [];
  return (state, data) => {
    if (data.kind === "withdraw") {
      // A withdraw that landed (its target unplaced), or one of a placed target its CLI was never sent (`unsent`).
      const landed = data.target !== undefined && (state.withdrawn.has(data.target) || (data.unsent === true && state.placed.has(data.target)));
      const target = data.carry && !data.unquoted && landed ? own.get(data.target!) : undefined;
      if (target) {
        waiting.push(...(carried.get(data.target!) ?? []), ...(target.text ? [target.text] : []));
        carried.delete(data.target!);
      }
      return data.text;
    }
    own.set(data.id, { kind: data.kind, text: data.text });
    if (data.kind === "steer" || !waiting.length) return data.text;
    const before = waiting;
    waiting = [];
    carried.set(data.id, before);
    return `${before.join("\n\n")}\n\n${stoppedLine(before.length)}\n\n${data.text ?? ""}`;
  };
}

/** The submissions the harness has yet to place, oldest first, each with its text as the fold made it: a prompt or
 *  follow-up after a stop's withdraw carries the stopped text first (`carrying`), so the person's earlier words stay in
 *  the conversation, and the stopped turn never runs on its own. */
export function pendingSubmissions(state: SessionState): Submission[] {
  return state.submissions.filter((s) => s.kind !== "withdraw" && !state.placed.has(s.id) && !state.withdrawn.has(s.id));
}

/** Whether the session holds the submission of this id, placed or still to be placed, and not withdrawn before it was. */
export const holdsSubmission = (state: SessionState, id: string): boolean => !state.withdrawn.has(id) && state.submissions.some((s) => s.id === id);

/** Whether a stop withdrew the submission of this id before the harness had it, its words carried into the next prompt:
 *  nothing sends it again. Without an id, whether that is the last thing that came: the turn before it was stopped too. */
export const stoppedUnread = (state: SessionState, id?: string): boolean => (id === undefined ? state.submissions.slice(-1) : state.submissions).some((s) => s.kind === "withdraw" && s.carry === true && (id === undefined || s.target === id));

export function hostToolIO(io: EffectIO, ctx: DriveContext, overrides: { signal?: AbortSignal; progress?: (chunk: unknown) => void } = {}): HostToolIO {
  return { signal: overrides.signal ?? io.signal, progress: overrides.progress ?? io.progress, ctx, stepId: io.stepId };
}

export interface OpenDriveOptions {
  /** The session's writer (`SessionStore.open`): the drive writes only through it, and its key is the session's. */
  writer: SessionWriter;
  signal: AbortSignal;
  attempt?: number;
  deadline?: number;
  live?: (event: unknown) => void;
  halt?: (reason: unknown) => void;
  /** What the host knows of tool call `callId`, which an earlier process of the run left with no outcome: the words its
   *  error says in place of INTERRUPTED_TEXT. Undefined, or absent: nothing is known. */
  cutWords?: (callId: string) => string | undefined;
}

export interface Drive extends DriveContext {
  /** Record new input for the session (the door's accepted submission, or a withdraw). Resolves once it is durable. */
  submit(submission: Omit<Submission, "receivedAt"> & { receivedAt?: Date }): Promise<void>;
}

export type JournalCheckpoint = { readonly signal: AbortSignal; readonly deadline: number };
type CheckpointWriter = {
  blob(text: string, hash: string, pieceChars: number): Promise<string>;
  batch(input: JournalBatch, records: number, writer: string): Promise<{ writer: string }>;
};
const checkpointWriters = new WeakMap<DriveContext, (window: JournalCheckpoint) => CheckpointWriter>();

/** A native journal may checkpoint during local close while the same writer owns the session. */
export function journalCheckpoint(ctx: DriveContext, window: JournalCheckpoint): CheckpointWriter {
  const writer = checkpointWriters.get(ctx);
  if (!writer) throw new Fatal("agentrun-kernel: this drive cannot checkpoint its journal");
  return writer(window);
}

/** The most records, and the most bytes of their JSON, that the appends queued behind one commit put in the next: a burst
 *  of large outputs stays within what one store transaction takes. An append larger than either goes as a commit of its
 *  own, as every append did before appends were grouped. */
const GROUP_RECORDS = 64;
const GROUP_BYTES = 1024 * 1024;

/** The record kinds that fold the same written once or twice in a row: a submission counts once by its id, a start or a
 *  retry only while its step is running, an end only for the running step it names, and a blob piece once per layout. */
const SHARED_KINDS: ReadonlySet<string> = new Set([...Object.values(KERNEL_RECORDS), BLOB_RECORD]);

/** The record kinds that tell what already happened (an effect's outcome, a blob an effect wrote), which hold whatever
 *  else the log has: a drive whose state may lack records the store holds still writes these. */
const OUTCOME_KINDS: ReadonlySet<string> = new Set([KERNEL_RECORDS.end, BLOB_RECORD]);

function outcomes(records: readonly SessionRecord[]): boolean {
  return records.every((record) => OUTCOME_KINDS.has(record.kind));
}

function shareable(records: readonly SessionRecord[]): boolean {
  return records.every((record) => SHARED_KINDS.has(record.kind));
}

/** An append's size as JSON, measured only when it could join a group (a lone append is never measured), and once. A
 *  record that cannot be serialized counts as too large to share a commit. */
function bytesOf(part: { readonly records: readonly SessionRecord[]; bytes?: number }): number {
  if (part.bytes === undefined) {
    try {
      part.bytes = part.records.reduce((total, record) => total + Buffer.byteLength(JSON.stringify(record) ?? ""), 0);
    } catch {
      part.bytes = Number.POSITIVE_INFINITY;
    }
  }
  return part.bytes;
}

/** Open the session's drive: fold its records and resolve whatever a dead process left open. */
export async function openDrive(options: OpenDriveOptions): Promise<Drive> {
  const { writer } = options;
  const key = writer.key;
  // This drive's own copy of the log: appends push onto it (a writer's read may hand back its own array).
  const records = [...(await writer.read())];
  let fold = sessionFold(key);
  fold.add(records);
  let state = fold.state;
  // A record the fold could not read, once it threw partway through a batch: the state holds part of that batch, so
  // every later append and refresh throws it again, as a fold of the whole log (which holds the record) would.
  let broken: { error: unknown } | undefined;
  const appendNow = async (written: SessionRecord[]) => {
    if (broken) throw broken.error;
    try {
      await writer.append(written);
    } catch (error) {
      // A newer drive holds the session: this one must rebuild from the log, and nothing it was writing counts.
      if (error instanceof SessionFenced) throw new Restart(`agentrun-kernel: ${error.message}`);
      throw error;
    }
    records.push(...written);
    try {
      fold.add(written);
    } catch (error) {
      broken = { error };
      throw error;
    }
  };
  // Appends go to the writer one commit at a time, in call order, so the state folds records in the order the log holds
  // them even when a submit's input and an effect's intent are written at once and a writer resolves them out of order.
  // The appends of the kernel's own records that arrive while a commit is in flight join the next one, up to
  // GROUP_RECORDS records and GROUP_BYTES of JSON: calls running side by side share a round trip instead of each waiting
  // for its own. A shared commit the writer refuses (not a fence) is written again one append at a time, so an append
  // fails only for its own records, as it did when each append was a commit of its own. The store may hold the refused
  // commit (an answer lost after it wrote it), so the records are then in the log twice; only records that fold the same
  // once or twice share a commit (SHARED_KINDS). Each checkpoint append and each unshareable append commits on its own.
  // The owner fence applies to the whole commit. A close checkpoint can write after local halt within its deadline.
  const controller = new AbortController();
  type Part = { readonly records: SessionRecord[]; readonly checkpoint?: JournalCheckpoint; bytes?: number; readonly resolve: () => void; readonly reject: (error: unknown) => void };
  type Group = { readonly parts: Part[]; readonly shared: boolean };
  let queue: Promise<unknown> = Promise.resolve();
  let open: Group | undefined;
  const halted = () => controller.signal.aborted || options.signal.aborted;
  type Written = { readonly ok: true } | { readonly ok: false; readonly error: unknown };
  const write = async (parts: readonly Part[]): Promise<Written> => {
    try {
      const checkpoint = parts[0]?.checkpoint;
      if (checkpoint) {
        options.signal.throwIfAborted();
        checkpoint.signal.throwIfAborted();
        if (Date.now() >= checkpoint.deadline) throw new Error("agentrun-kernel: journal checkpoint expired");
      }
      await appendNow(parts.flatMap((part) => part.records));
      return { ok: true };
    } catch (error) {
      return { ok: false, error };
    }
  };
  // Set once an append of a refused shared commit is refused again on its own: the store may hold that commit (its
  // answer lost) and so records this drive's state lacks, such as a withdraw that beat a placement. From then on the
  // drive writes only outcomes (OUTCOME_KINDS: what already ran, true whatever the log says), and every other append
  // gets `Restart`, so the session is rebuilt from what the store holds before anything else is decided.
  let stale: Restart | undefined;
  const commit = async (group: Group): Promise<void> => {
    if (open === group) open = undefined;
    let parts = group.parts;
    if (stale) {
      for (const part of parts) if (!outcomes(part.records)) part.reject(stale);
      parts = parts.filter((part) => outcomes(part.records));
      if (!parts.length) return;
    }
    const shared = await write(parts);
    if (shared.ok) return void parts.forEach((part) => part.resolve());
    if (parts.length === 1 || shared.error instanceof Restart) return void parts.forEach((part) => part.reject(shared.error));
    let stop: Restart | undefined;
    for (const part of parts) {
      if (!stop && halted()) stop = new Restart("agentrun-kernel: the drive stopped before a refused shared commit was written again; its records may or may not be in the log");
      if (stop || (stale && !outcomes(part.records))) {
        part.reject(stop ?? stale);
        continue;
      }
      const alone = await write([part]);
      if (alone.ok) {
        part.resolve();
        continue;
      }
      part.reject(alone.error);
      if (alone.error instanceof Restart) stop = alone.error;
      else stale ??= new Restart("agentrun-kernel: a refused shared commit may be in the log although this drive's state lacks it; the drive must be rebuilt from the log");
    }
  };
  const joins = (group: Group, part: Part): boolean => {
    if (!group.shared || part.checkpoint || !shareable(part.records)) return false;
    if (group.parts.reduce((n, p) => n + p.records.length, 0) + part.records.length > GROUP_RECORDS) return false;
    return group.parts.reduce((n, p) => n + bytesOf(p), 0) + bytesOf(part) <= GROUP_BYTES;
  };
  const append = (written: SessionRecord[], checkpoint?: JournalCheckpoint): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const part: Part = { records: [...written], resolve, reject, ...(checkpoint ? { checkpoint } : {}) };
      if (open && joins(open, part)) return void open.parts.push(part);
      const group: Group = (open = { parts: [part], shared: !checkpoint && shareable(part.records) });
      queue = queue.then(() => commit(group)).catch((error: unknown) => {
        // commit settles every part itself; this is only for a throw it did not expect, so no caller waits forever and
        // the queue still serves the appends after it.
        for (const p of group.parts) p.reject(error);
      });
    });
  // One drive holds the session: an intent with no outcome belongs to a process that is gone.
  const abandoned = state.effectOrder.filter((e) => e.status === "running");
  if (abandoned.length) {
    const cut = (key: string) => {
      const known = key.startsWith("tool:") ? options.cutWords?.(key.slice("tool:".length)) : undefined;
      return { message: known ?? INTERRUPTED_TEXT, interrupted: true, ...(known === undefined ? {} : { known: true }) };
    };
    await append(abandoned.map((e): SessionRecord => e.replay === "safe"
      ? { kind: KERNEL_RECORDS.retry, data: { stepId: e.stepId } }
      : { kind: KERNEL_RECORDS.end, data: { stepId: e.stepId, status: "failed", error: cut(e.key) } }));
  }
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const hints = new Set<(hint: { eventType: "hook_received" | "reconnect" }) => void>();

  // Keys this drive has begun and not finished, reserved before the first await: two calls issued together cannot both
  // pass the checks below and dispatch one effect twice.
  const inflight = new Set<string>();
  const drive: Drive = {
    runId: key,
    // The copied code's own writes (a journal's blobs) go through the same queue as the drive's.
    world: { store: { key: writer.key, read: () => writer.read(), append: (written) => append([...written]), sync: () => queue.then(() => writer.sync()) } },
    attempt: options.attempt ?? 0,
    ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
    ...(writer.cut ? { cut: (data: unknown) => writer.cut!(data) } : {}),
    signal,
    state: () => state,
    isMemoized: (k) => {
      const status = state.effects.get(k)?.status;
      return status === "completed" || status === "failed";
    },
    pending: () => pendingSubmissions(state),
    // No read: this drive is the session's only writer, so its records are the whole log, and a read that resolved
    // after a newer append would put older state back.
    async refresh() {
      if (broken) throw broken.error;
      const next = sessionFold(key);
      next.add(records);
      fold = next;
      state = fold.state;
    },
    live: (event) => options.live?.(event),
    onHint(listener) {
      hints.add(listener);
      return () => { hints.delete(listener); };
    },
    halt(reason) {
      if (!controller.signal.aborted) controller.abort(reason);
      options.halt?.(reason);
    },
    async submit(submission) {
      const { receivedAt, ...rest } = submission;
      await append([{ kind: KERNEL_RECORDS.submission, data: { ...rest, receivedAt: (receivedAt ?? new Date()).toISOString() } as never }]);
      for (const listener of [...hints]) listener({ eventType: "hook_received" });
    },
    effect: (k, effectOptions, fn) => runEffect(k, effectOptions, fn),
  };
  checkpointWriters.set(drive, (window) => {
    const world = { store: { ...drive.world.store, append: (rows: readonly SessionRecord[]) => append([...rows], window) } };
    return {
      blob: (text, hash, pieceChars) => writeBlob(world, key, text, { hash, pieceChars }),
      batch: (input, records, writer) => runEffect(journalKey(input.n), { name: JOURNAL, replay: "safe", input },
        async () => ({ n: input.n, records, writer }), window),
    };
  });
  return drive;

  async function runEffect<T>(k: string, effectOptions: EffectOptions, fn: (io: EffectIO) => Promise<T>, checkpoint?: JournalCheckpoint): Promise<T> {
    const effectSignal = checkpoint ? AbortSignal.any([options.signal, checkpoint.signal]) : signal;
    const known = state.effects.get(k);
    if (known?.status === "completed") return known.output as T;
    if (known?.status === "failed") throw new EffectFailure(known.error ?? { message: "failed" });
    if (known?.status === "running" || inflight.has(k)) throw new Fatal(`agentrun-kernel: effect ${k} is already running in this drive`);
    // A writer with no sync cannot make the start of an effect that may not run twice durable: refused before its
    // start is written, so no intent is left without an outcome.
    if (effectOptions.replay !== "safe" && typeof writer.sync !== "function") throw new Fatal(`agentrun-kernel: effect ${k} may not run twice, and the session's writer has no sync to make its start durable`);
    effectSignal.throwIfAborted();
    const placing = effectOptions.placed ?? [];
    // A withdraw already in the log beat this placement: refuse before writing anything, so no intent is left for
    // recovery to report. One appended but not folded yet is caught after the intent, below.
    if (placing.some((id) => state.withdrawn.has(id))) throw new Restart(`agentrun-kernel: effect ${k} would place a withdrawn submission; the drive must be rebuilt`);
    inflight.add(k);
    try {
      const attempt = known ? known.attempt + 1 : 0;
      const stepId = `${k}#${attempt}`;
      await append([{ kind: KERNEL_RECORDS.start, data: { key: k, stepId, name: effectOptions.name, replay: effectOptions.replay, input: effectOptions.input as never, placed: placing, attempt, startedAt: new Date().toISOString() } }], checkpoint);
      // A withdraw appended while this intent was being written beat the placement: what the caller would send next
      // is not what the log placed, so it must rebuild instead of running.
      if (placing.length && state.effects.get(k)?.placed.length !== placing.length) throw new Restart(`agentrun-kernel: effect ${k} placed a withdrawn submission; the drive must be rebuilt`);
      // An effect that may not run twice runs only once its start is durable: after a lost box the next drive finds
      // the start with no end and reports it interrupted, rather than finding nothing and running it again.
      if (effectOptions.replay !== "safe") await writer.sync();
      const partial: unknown[] = [];
      let output: T;
      try {
        output = await fn({ signal: effectSignal, stepId, progress: (chunk) => { partial.push(chunk); } });
      } catch (error) {
        // The drive is stopping, or must be rebuilt: no outcome is written; the next drive resolves the intent.
        if (effectSignal.aborted || error instanceof Restart || error instanceof Fatal) throw error;
        const failed = { message: String((error as Error)?.message ?? error), ...(error instanceof EffectInterrupted ? { interrupted: true } : {}), ...(partial.length ? { partial } : {}) };
        await append([{ kind: KERNEL_RECORDS.end, data: { stepId, status: "failed", error: failed as never } }], checkpoint);
        throw new EffectFailure(failed);
      }
      await append([{ kind: KERNEL_RECORDS.end, data: { stepId, status: "completed", output: (output === undefined ? null : output) as never } }], checkpoint);
      return output;
    } finally {
      inflight.delete(k);
    }
  }
}
