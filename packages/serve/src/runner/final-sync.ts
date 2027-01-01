// The final sync of a run's folder in its computer: a synced folder's, made before the run's end or park is written (the
// spec's beforeRelease), and an Archil mount's own save, before the end alone (resolve-computer.ts). So it runs under
// the run's live claim: a failure, or a sync that did not finish within its deadline, is said on the run's root
// (FOLDER_SYNC_FAILED), where a release after the end could say it nowhere (the fence refuses every write once the claim
// is gone). The run goes on to its end or park whatever the sync answered: its outcome is the run's own. The release that
// lets the computer go after makes no second sync of a synced folder (resolve-computer.ts StartedComputer.final).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Result } from "@parcha/agentrun-computer";
import { type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { FOLDER_SYNC_FAILED, FOLDER_SYNC_LANDED, unlandedOf } from "../timeline/index.js";
import { MOUNT_LOST_NOTE } from "../computer-lost.js";
import type { CopyLostNote } from "../store/journal/storage.js";
import type { ClaimComputer } from "../workspace/computer-for-claim.js";
import { type StepMarks, stepNow } from "../step-marks.js";
import { keepCutCommands } from "./loop/cut-commands.js";
import type { ReleaseRoom, SettleHook } from "./loop/release.js";
import { COMMANDS_END_MS, FINAL_SYNC_MAX_MS, FINAL_SYNC_MS, finalSyncFailedLine, LATE, type LostCopy, lostOf, MOVED_EVERY_MS, unkeptWords } from "../workspace/synced-folder.js";
import { leftOutLine, type outputsOf } from "./machine-files.js";

/** How long the final sync may stand still, and the most it waits while it moves (workspace/synced-folder.ts, where a
 *  park's keep reads the first too). */
export { FINAL_SYNC_MAX_MS, FINAL_SYNC_MS };

/** What a claim's last copies have past their own deadlines while they move, in all. */
const SPARE_MS = FINAL_SYNC_MAX_MS - FINAL_SYNC_MS;
type FinalSync = NonNullable<ClaimComputer["finalSync"]>;
/** `redact`: the run's redactor, for the names a note says (lostNote). */
type Told = { readonly runId: string; readonly log: (line: string) => void; readonly redact: (text: string) => string; readonly deadlineMs?: number };
type ReleaseHook = (harness: Pick<Harness, "commit">, room?: ReleaseRoom) => Promise<void>;
/** What a claim's last copies may still wait past their own deadline while they move, in all: one a claim, both copies'. */
type Spare = { ms: number };
/** OpenCommands.quiet waits for tracked commands and then for the remaining programs. */
const QUIET_MS = 2 * COMMANDS_END_MS;
/** The most a run's end waits for its computer to be kept for the files its last copy left (ClaimComputer.finalSync.keepUnsaved):
 *  its programs' end (open-commands.ts OpenCommands.quiet) and its row. */
const KEEP_UNSAVED_MS = QUIET_MS + 2_000;

/** The most a run's end waits for its background programs to end before the last save of a copied folder
 *  (RunTools.endPrograms): they have 3 s after TERM, then 3 s after KILL. */
export const END_PROGRAMS_MS = 10_000;
/** How often that wait looks at the release it runs under. */
const END_LOOK_MS = 100;

/** Wait up to `limitMs` for programs to end before the last save, with the time
 *  used added to the release's bound. A close's cut does not move (ReleaseRoom.left), and the save keeps `saveMs` of what
 *  is left before it: where that holds not both, `end` is not asked, and where a close comes while it runs, it is left once
 *  only `saveMs` is left. One that fails or is left is said on the runner's log; the save is made all the same. */
async function endProgramsFirst(end: () => Promise<void | boolean>, scope: "background" | "all", saveMs: number, told: Told, room?: ReleaseRoom): Promise<void> {
  const limitMs = scope === "all" ? QUIET_MS : END_PROGRAMS_MS;
  const beside = (): number => (room?.left?.() ?? Infinity) - saveMs;
  if (room?.leaving?.() || beside() < limitMs) return;
  const began = performance.now();
  let used = 0;
  const book = (): void => {
    const now = Math.round(Math.min(performance.now() - began, limitMs));
    if (now > used) room?.extend(now - used);
    used = Math.max(used, now);
  };
  let timer: NodeJS.Timeout | undefined;
  const unended = await new Promise<string | undefined>((resolve) => {
    timer = setInterval(() => {
      book();
      if (performance.now() - began >= limitMs) resolve(`they did not end within ${limitMs / 1000} s`);
      else if (room?.leaving?.() || beside() <= 0) resolve("the runner's close leaves no more time for it");
    }, END_LOOK_MS);
    // A wait its release has left holds no process open.
    timer.unref?.();
    void Promise.resolve().then(end).then(ended => resolve(ended === false ? "some may still be running" : undefined), () => resolve("it failed"));
  });
  clearInterval(timer);
  book();
  if (unended !== undefined) told.log(`run ${told.runId}: its ${scope === "all" ? "programs" : "background programs"} may not have ended before the last save of its folder: ${unended}`);
}

/** What the run's root says of a final sync that did not land: never the provider's words. */
const finalSyncFailedWords = (timedOutAfterMs: number | undefined): string =>
  timedOutAfterMs === undefined
    ? "The run's final sync failed, so files written in its computer since the last sync may be missing from the run's folder."
    : `The run's final sync did not finish within ${Math.round(timedOutAfterMs / 1000)} s, so files written in its computer since the last sync may be missing from the run's folder.`;

/** What the run's root says of a last copy of a folder over a cap: how many entries stayed out, never which. The answer of
 *  the command that left them names their folders. */
const leftOutWords = (entries: number): string =>
  `The run's folder holds more than can be saved, so ${entries} ${entries === 1 ? "file or folder of it was" : "files and folders of it were"} not saved.`;

/** What it says last, of every other entry: saved, or not known (LostCopy.leftOut). */
const restWords = (lost: LostCopy): string => (lost.leftOut !== undefined ? "The rest is saved." : "Other files written since the last sync may be missing too.");

/** What `lost` says on the run's root (FOLDER_SYNC_FAILED). Entries that can't be kept are named, with why and what to do,
 *  through the run's `redact` (unkeptWords): a name is a program's own text. `left_out`: how many entries are missing,
 *  where all the rest is saved. */
export function lostNote(lost: LostCopy, provider: string, deadlineMs: number, redact: (text: string) => string, computer?: string): CopyLostNote {
  const timedOut = lost.late === true;
  const out = [
    ...(lost.packedNames ? [`The folder pack left out ${lost.left} ${lost.left === 1 ? "entry" : "entries"}, including ${redact(lost.packedNames)}.`]
      : lost.left === undefined || (lost.left === 0 && lost.packedPrevious) ? [] : [leftOutWords(lost.left)]),
    ...(lost.packedPrevious === "unreadable" ? ["The previous folder pack could not be read."]
      : lost.packedPrevious ? [`The pack keeps the previous copy of ${redact(lost.packedPrevious.kept)}.`] : []),
    ...(lost.unkept === undefined ? [] : [`Not saved in the run's folder: ${unkeptWords(lost.unkept, redact)}.`]),
  ];
  const words = lost.code === "stopped_at_once"
    ? "This run was stopped at once, so files written since its last save may be missing from the run's folder."
    : out.length === 0 ? finalSyncFailedWords(timedOut ? deadlineMs : undefined) : [...out, restWords(lost)].join(" ");
  return { words, code: lost.code, timed_out: timedOut, deadline_ms: deadlineMs, provider, at: Date.now(), ...(lost.leftOut === undefined ? {} : { left_out: lost.leftOut }), ...(computer === undefined ? {} : { computer }) };
}

/** The entry that takes back what the run's root says of a copy that did not land, where the claim took the same computer
 *  back and pulled its folder whole (`savedWhole`, ClaimComputer's); undefined where nothing stands of that computer. */
export function landedNote(entries: Parameters<typeof unlandedOf>[0], savedWhole: string | undefined): { readonly kind: string; readonly data: Record<string, string | number> } | undefined {
  if (savedWhole === undefined || !unlandedOf(entries).some((note) => note.computer === savedWhole)) return undefined;
  return { kind: FOLDER_SYNC_LANDED, data: { words: "The run's files that were still being saved when its runner stopped are saved now.", computer: savedWhole, at: Date.now() } };
}

/** What the run's root says of a last save that did not land, taken back at the final sync that landed out of the same
 *  computer (`beside`, ClaimComputer.savedBeside), under the claim. Nothing where the turn went on in another one since. */
async function sayLanded(beside: string, final: Pick<FinalSync, "computer">, harness: Pick<Harness, "commit">): Promise<void> {
  if ((await Promise.resolve().then(() => final.computer?.()).catch(() => undefined)) !== beside) return;
  const data = { words: "The run's folder is saved.", computer: beside, at: Date.now() };
  await harness.commit(async (tx) => void (await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: FOLDER_SYNC_LANDED, data })), BACKGROUND_CONTEXT);
}

/** `lost` said on the run's root, in one commit under the claim (FOLDER_SYNC_FAILED). */
async function sayLost(lost: LostCopy, final: Pick<FinalSync, "provider" | "computer">, deadlineMs: number, redact: Told["redact"], harness: Pick<Harness, "commit">): Promise<void> {
  const computer = await Promise.resolve().then(() => final.computer?.()).catch(() => undefined);
  const data = lostNote(lost, final.provider, deadlineMs, redact, computer);
  await harness.commit(async (tx) => void (await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: FOLDER_SYNC_FAILED, data })), BACKGROUND_CONTEXT);
}

/** `lost` said where both its readers look: one alertable line on the runner's log, then the run's root. */
async function tellLost(lost: LostCopy, final: Pick<FinalSync, "provider" | "computer">, deadlineMs: number, told: Told, harness: Pick<Harness, "commit">): Promise<void> {
  told.log(finalSyncFailedLine({ run: told.runId, provider: final.provider, code: lost.code, deadlineMs, ...(lost.leftOut === undefined ? {} : { leftOut: lost.leftOut }), ...(lost.changing ? { changing: true } : {}) }));
  await sayLost(lost, final, deadlineMs, told.redact, harness);
}

/** `copy`, waited for while it works: `deadlineMs` whether it moves or not, and past it for as long as it moved (`moves`
 *  reads another number) within the last `deadlineMs` and `spare` has room, each stretch taken from `spare` and told to
 *  `room`. Undefined when it landed; else why not, and how long it was waited for. `left`: `room` took it over
 *  (ReleaseRoom.leaving), so its caller says nothing of it. A copy still running then is left, as
 *  lostWithin leaves one. With no `moves` or no `room`, `deadlineMs` is all it has. `moves` answers over the run's
 *  channel where the run has a process of its own (run-channel.ts), so its answer is waited for, never compared as it
 *  comes; one that does not answer, or answers no number, says no movement. */
async function lostStill(copy: () => Promise<Result<void>>, deadlineMs: number, spare: Spare, moves?: () => number | Promise<number>, room?: ReleaseRoom): Promise<(LostCopy & { readonly waitedMs: number }) | "left" | undefined> {
  const began = performance.now();
  const elapsed = (): number => performance.now() - began;
  const answered = Promise.resolve().then(copy).then((synced) => (synced.ok ? undefined : lostOf(synced.error)), () => ({ code: "failed" }));
  /** `answered`, or "tick" once `ms` passed or `sooner` settled. */
  const orTick = async (ms: number, sooner?: Promise<void>): Promise<LostCopy | "tick" | undefined> => {
    let timer: NodeJS.Timeout | undefined;
    const tick = new Promise<"tick">((resolve) => void (timer = setTimeout(() => resolve("tick"), Math.max(1, Math.ceil(ms)))));
    // A wait its release has left holds no process open.
    timer?.unref?.();
    try {
      return await Promise.race([answered, tick, ...(sooner ? [sooner.then(() => "tick" as const)] : [])]);
    } finally {
      clearTimeout(timer);
    }
  };
  let seen: number | undefined;
  let [movedAt, held] = [0, 0];
  let reading: Promise<void> | undefined;
  /** `moves` read once, one read at a time: another number than the last is a movement, as of when it was asked. */
  const read = (): Promise<void> => {
    const at = elapsed();
    return (reading ??= Promise.resolve().then(() => moves?.()).then((now) => {
      if (typeof now !== "number" || now === seen) return;
      if (seen !== undefined) movedAt = at;
      seen = now;
    }, () => undefined).finally(() => void (reading = undefined)));
  };
  const done = (lost: LostCopy | undefined) => lost && { ...lost, waitedMs: Math.round(elapsed()) };
  for (;;) {
    if (moves) {
      const looked = await orTick(Math.min(MOVED_EVERY_MS, deadlineMs + held + spare.ms - elapsed()), read());
      if (looked !== "tick") return done(looked);
    }
    const waited = elapsed();
    if (room?.leaving?.()) return "left";
    if (waited >= deadlineMs) {
      const timeout = { ...LATE, waitedMs: Math.round(waited) };
      if (!room || waited - movedAt >= deadlineMs) return timeout;
      const more = Math.min(waited - deadlineMs - held, spare.ms);
      held += more;
      spare.ms -= more;
      if (more > 0) room.extend(more);
      if (spare.ms <= 0) return timeout;
    }
    const next = waited < deadlineMs ? Math.min(MOVED_EVERY_MS, deadlineMs - waited) : Math.min(MOVED_EVERY_MS, movedAt + deadlineMs - waited, spare.ms);
    const first = await orTick(next);
    if (first !== "tick") return done(first);
  }
}

/** A hook that makes one copy of the claim's folder, waited for while it still moves (lostStill); a failure or a
 *  cut said on the runner's log as one alertable line (`final_sync_failed`: the run, the provider and a code), then on the
 *  run's root in one commit under the claim. A claim lost by then has that commit refused by its fence, as any write, and it is not tried again (the
 *  loop's release says the refusal). A copy that finds its computer gone already says nothing. */
function copyHook(copy: () => Promise<Result<void> | undefined>, final: Pick<FinalSync, "provider" | "moves" | "computer">, told: Told, spare: Spare = { ms: SPARE_MS }, givenUp?: () => void, say?: (lost: LostCopy, deadlineMs: number) => Promise<void>): ReleaseHook {
  return async (harness, room) => {
    const stillMs = told.deadlineMs ?? FINAL_SYNC_MS;
    const lost = await lostStill(async () => (await copy()) ?? { ok: true, value: undefined }, stillMs, spare, final.moves && (() => final.moves!()), room);
    if (!lost) return;
    if (lost === "left" || lost.late) givenUp?.();
    if (lost === "left") return;
    // What it was waited for where that is more than its own deadline: the note and the line say the time it had.
    const deadlineMs = lost.late && lost.waitedMs > stillMs + MOVED_EVERY_MS ? lost.waitedMs : stillMs;
    await (say ? say(lost, deadlineMs) : tellLost(lost, final, deadlineMs, told, harness));
  };
}

/** `final`'s holder told that its last copy is no longer waited for, so nothing asked beside it waits on. It may answer
 *  over the run's channel: one that is gone has nothing left to tell. */
const leftOf = (final: Pick<FinalSync, "copyLeft">) => (): void => void Promise.resolve().then(() => final.copyLeft?.()).catch(() => undefined);

/** The beforeRelease hook of a claim's final sync. */
export const finalSyncRelease = (final: Pick<FinalSync, "provider" | "sync" | "moves" | "copyLeft" | "computer">, told: Told, spare?: Spare): ReleaseHook => copyHook(() => final.sync(), final, told, spare, leftOf(final));

/** The final sync's hook, and what the release does at its cut (HostLifecycle.releaseCut). A release cut while the copy is
 *  still waited for (a close's window ends before the copy's own limit) leaves the hook before it said anything, so the
 *  cut says it, as a copy given up at the time it had: once, under the claim, before the journal seals. What the copy
 *  answers after that is not said, and its wait ends. One that landed, or was said, before the cut is not said again; a
 *  note being written at the cut is waited for, within the cut's margin. */
function finalSyncHooks(final: Pick<FinalSync, "provider" | "mounted" | "lostMount" | "sync" | "moves" | "copyLeft" | "computer" | "keepUnsaved">, told: Told, spare: Spare, beside: string | undefined, beforeSave: (saveMs: number, room: ReleaseRoom) => Promise<void>): { release: ReleaseHook; cut(harness: Pick<Harness, "commit">): Promise<void> } {
  let waiting: { began: number; cut: boolean; saying?: Promise<void> } | undefined;
  let standing = beside;
  let reported: string | undefined;
  return {
    async release(harness, room) {
      const how = room?.ending ? { last: true as const, ...(room.cancelled ? { cancelled: true as const } : {}) } : undefined;
      const mine: { began: number; cut: boolean; saying?: Promise<void> } = (waiting = { began: performance.now(), cut: false });
      const say = async (lost: LostCopy, deadlineMs: number): Promise<void> => {
        if (mine.cut) return;
        await (mine.saying = tellLost(lost, final, deadlineMs, told, harness));
        // At the run's end the computer holds the only copy of those files, so it is kept for the run's next message. Not
        // where all is saved but what the folder's cap left out and what no save can keep (LostCopy.leftOut): no later copy
        // takes those either.
        if (!how || lost.leftOut !== undefined || !final.keepUnsaved) return;
        room?.extend(KEEP_UNSAVED_MS);
        await final.keepUnsaved().catch(() => false);
      };
      const under = room && { ...room, extend: (ms: number) => room.extend(ms), leaving: () => mine.cut || room.leaving?.() === true, left: () => room.left?.() ?? Infinity };
      try {
        // A replacement can only save its own changes. Record the earlier loss
        // under the old computer's id, even if the replacement's save lands.
        if (final.lostMount) {
          const lost = await final.lostMount();
          if (mine.cut) return;
          if (lost && lost.id !== reported) {
            const data = { ...lostNote({ code: "mount_lost" }, final.provider, told.deadlineMs ?? FINAL_SYNC_MS, told.redact, lost.id), words: MOUNT_LOST_NOTE };
            await (mine.saying = harness.commit(async tx => void (await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: FOLDER_SYNC_FAILED, data })), BACKGROUND_CONTEXT));
            reported = lost.id;
            delete mine.saying;
          }
          if (lost && !lost.replaced) return;
        }
        if (under?.ending && !final.mounted) {
          await beforeSave((told.deadlineMs ?? FINAL_SYNC_MS) + spare.ms, under);
          // The save's own time starts now, as its cut says it.
          mine.began = performance.now();
        }
        let landed = false;
        const copy = async () => {
          const synced = await final.sync(how);
          landed = synced?.ok === true;
          return synced;
        };
        await copyHook(copy, final, told, spare, leftOf(final), say)(harness, under);
        if (!landed || mine.cut || mine.saying || standing === undefined) return;
        const saved = standing;
        standing = undefined;
        await (mine.saying = sayLanded(saved, final, harness));
      } finally {
        if (waiting === mine) waiting = undefined;
      }
    },
    async cut(harness) {
      const left = waiting;
      if (!left) return;
      if (left.saying) return left.saying;
      left.cut = true;
      leftOf(final)();
      await tellLost(LATE, final, Math.round(performance.now() - left.began), told, harness);
    },
  };
}

/** The park's keep as a spec hands it to the loop (AdapterRunSpec.keep): the computer's own (ClaimComputer.keepRow), and
 *  when the copy it makes of a synced folder did not land, that said on the run's root under the claim, before the park's
 *  seal: the computer goes, and with it what was written there since the final sync. Its log line is the keep's own. A
 *  keep refused for any other reason says nothing. Undefined where the computer keeps nothing. `redact` as Told's. */
export function keepOf(computer: Pick<ClaimComputer, "keeps" | "keepRow" | "finalSync">, redact: Told["redact"]): ((deadline: number | undefined, harness: Pick<Harness, "commit">) => Promise<boolean>) | undefined {
  if (!computer.keeps || !computer.keepRow) return undefined;
  return async (deadline, harness) => {
    if (await computer.keepRow!(deadline)) return true;
    const lost = await computer.finalSync?.lostAtKeep();
    if (lost) await sayLost(lost, computer.finalSync!, FINAL_SYNC_MS, redact, harness);
    return false;
  };
}

/** The outputs/ of a run on a machine's own disk (machine-files.ts outputsOf) copied where another computer's folder has its
 *  last copy: before its job's end is kept for a look-back, and before each end and park. One still under way past
 *  FINAL_SYNC_MS moves the release's bound along with it: it ends by itself, by its own limit. The turn waits for it, so
 *  each says on the runner's log how long it took and how much it brought (`mark`). What it left out is said on the run's
 *  root as a copy that did not land is, once for the same files, as one that took too long where its time was up. One the
 *  release takes over (ReleaseRoom.leaving) ends there and says nothing. A lost claim's copies nothing (`signal`): the
 *  next claim's does. */
export function registerMachineOutputs(register: { beforeRelease(hook: ReleaseHook): void; beforeJobEnd(hook: ReleaseHook): void }, copy: ReturnType<typeof outputsOf>, told: { readonly provider: string; readonly redact: (text: string) => string; readonly log: (line: string) => void; readonly mark: StepMarks; readonly signal?: AbortSignal }): void {
  let said: string | undefined;
  const hook: ReleaseHook = async (harness, room) => {
    if (told.signal?.aborted) return;
    const began = stepNow();
    const taken = new AbortController();
    const moving = setInterval(() => {
      if (room?.leaving?.()) taken.abort();
      else if (stepNow() - began > FINAL_SYNC_MS) room?.extend(MOVED_EVERY_MS);
    }, MOVED_EVERY_MS);
    const done = await copy(AbortSignal.any([taken.signal, ...(told.signal ? [told.signal] : [])])).catch((error: unknown) => {
      if (!taken.signal.aborted) throw error;
    }).finally(() => clearInterval(moving));
    if (!done) return;
    const { copied, bytes, left, late } = done;
    told.mark("computer.copy_out", began, { files: copied.length, bytes, left: left.length });
    const line = leftOutLine(left);
    if (line === undefined || line === said) return;
    said = line;
    told.log(`${left.length} of the run's outputs could not be saved from the machine it works on`);
    const data: CopyLostNote = { words: told.redact(line), code: late ? "timeout" : "left_out", timed_out: late, deadline_ms: MACHINE_OUTPUTS_MS, provider: told.provider, at: Date.now() };
    await harness.commit(async (tx) => void (await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: FOLDER_SYNC_FAILED, data })), BACKGROUND_CONTEXT);
  };
  register.beforeJobEnd(hook);
  register.beforeRelease(hook);
}
/** How long one copy of a machine's outputs/ may take: as long as another computer's last copy may, however it moves. */
export const MACHINE_OUTPUTS_MS = FINAL_SYNC_MAX_MS;

/** A claim's computer's part of the run's release: the wait for the syncs behind commands answered early (beforeEnd,
 *  before any of the copies below, whose bounds then start), the end of the commands still running in it where this runner
 *  closes (endCommands, first: the copy then waits on nothing they still write), its synced folder's final sync on the
 *  spec's beforeRelease, a copy of that folder before a job's end is kept for the run's look-back (beforeJobEnd: every
 *  reader serves the run as ended from then, and its final sync comes only after the look-back, so a run read as ended
 *  says a copy that failed), the note of a final sync the release's cut left (releaseCut), and its
 *  time booked up to now on its settle (`settle`, compute-cost.ts), registered after the final sync and run after it,
 *  so the booking holds the sync's time. At the run's end the settle comes after the project capture, still before the
 *  end's cost is read, so the capture's time is the run's too; the meter's stretches stop when the end begins
 *  (`ending`), so a refused stretch never pauses a run that is ending (adapter-loop.ts HostLifecycle.settle).
 *  The returned hook saves a copied folder after shutdown of programs that could not continue past the turn. */
export function registerComputerRelease(register: { beforeEnd?(wait: () => Promise<void>): void; beforeRelease(hook: (harness: Harness, room?: ReleaseRoom) => void | Promise<void>): void; beforeJobEnd(hook: (harness: Harness, room?: ReleaseRoom) => void | Promise<void>): void; releaseCut(hook: (harness: Harness) => void | Promise<void>): void; settle(hook: SettleHook): void }, computer: Pick<ClaimComputer, "quietBeforePack" | "keepCommands" | "copyAfterCommands" | "endCommands" | "finalSync" | "settle" | "ending" | "savedBeside">, told: Told, endPrograms?: () => Promise<void>): ReleaseHook | undefined {
  const { endCommands, finalSync, settle, ending } = computer;
  if (endCommands) register.beforeRelease(async (harness, room) => {
    // At a run end the keep decision follows the final sync. A park or
    // runner shutdown still needs its ordinary command cleanup.
    if (room?.ending && computer.keepCommands) return;
    const cut = await endCommands();
    if (cut.length > 0) told.log(`run ${told.runId}: its runner stops: ${cut.filter(({ ended }) => ended).length} of the ${cut.length} commands it had running in its computer ended before the computer is let go of`);
    await keepCutCommands(harness, cut);
  });
  let cancelledPack = false;
  if (finalSync) {
    if (finalSync.open) register.beforeEnd?.(() => finalSync.open!());
    const spare: Spare = { ms: SPARE_MS };
    // A copy that left only files refused until they change says nothing: the final sync comes after it, and tries them.
    const copy = async () => {
      const copied = await finalSync.copy();
      return copied && !copied.ok && copied.error.unsaved ? { ok: true as const, value: undefined } : copied;
    };
    register.beforeJobEnd(copyHook(copy, finalSync, told, spare, leftOf(finalSync)));
    const final = finalSyncHooks(finalSync, told, spare, computer.savedBeside, async (saveMs, room) => {
      // A cancelled turn cannot keep its commands. Let background programs write their last files
      // before quiet shuts the client to new starts and ends the remaining writers.
      const quiet = room.cancelled && computer.quietBeforePack;
      cancelledPack = !!quiet;
      if (endPrograms && (!computer.keepCommands || quiet)) await endProgramsFirst(endPrograms, "background", saveMs, told, room);
      if (quiet) await endProgramsFirst(quiet, "all", saveMs, told, room);
    });
    register.beforeRelease(final.release);
    register.releaseCut(final.cut);
  }
  if (settle) register.settle({ ending: () => ending?.(), settle: () => settle() });
  const copy = computer.copyAfterCommands;
  if (copy && finalSync) return async harness => {
    // A cancellation already handled the writers before the pack, including the decision to skip it.
    if (cancelledPack) return;
    const began = performance.now();
    const saved = await copy().catch(() => false);
    if (typeof saved === "object") return sayLanded(saved.recovered, finalSync, harness);
    if (saved !== true) await tellLost(saved === "abandoned" ? LATE : { code: "failed" }, finalSync, Math.round(performance.now() - began), told, harness);
  };
}
