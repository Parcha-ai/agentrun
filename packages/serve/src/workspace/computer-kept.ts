// A desktop, a phone or a sandbox kept through its run's park. A run's own computer goes with its claim, and a park
// releases the claim; so a run that parked for a person (a tool's approval, a cap raise, a question) would resume on a new
// machine, with nothing the agent set up on the old one. Instead, the claim that parks keeps a desktop, a phone or a
// sandbox it made (or took back) for KEEP_MS: an answer within that time resumes the run on the same machine, its screen,
// files and programs as they were (computer-for-claim.ts: the claim's park, and the resumed claim's re-attach). After it,
// the kept computer is ended, and a later resume makes a new one, said as any replaced computer is, and why.
//
// One server setting per run holds it (`computer_kept:<run id>`): its provider, its kind, its ref, the claim epoch its
// labels carry, the Archil disk its mount credential is on (where it holds the run's folder there), and the time it is
// kept until. The claim that parks writes it; the claim that resumes in time takes it off and attaches the computer. At its time it is ended by the parking runner's own timer and, whatever became of
// that process (a server's restart), by the janitor (computer-janitor.ts), which reads every row at each sweep and wakes
// at the earliest time still ahead. Ending one marks its row ending (no claim takes it after), deletes the computer and
// removes the mount credential of a run folder it held on Archil, then marks the row ended, so the resume says why its
// computer is new; a row left ending (its process died, or its delete or remove failed or hung mid-way) is ended again at
// the janitor's next pass, with no remove once the credential's ttl is past its time. A row whose run is final is
// removed, its computer deleted first: by the run's end, once the row reads ended (forgetEnded), so a follow-up never
// says that lapse again, and otherwise by the janitor's pass (none runs under --faux).
//
// A sandbox's run folder is the run's either way (bound from this machine, or on Archil, as before); what the keep adds is
// the rest of the machine (its other files, its processes). A synced folder's delta lands on the disk at the park; what
// its programs write after it is read back whole by the claim that takes it back. One whose keep lapses is deleted, by
// the parking runner's own timer or the janitor, with no read-back: those writes are lost, as a runner lost loses an
// unanswered call's. A claim takes one back only to hold the run's folder the same way (its row's `folder`). An agent's
// own computer and a paired one outlive every claim already, and are never kept here; a runner lost or a crash still gives
// a new one. A runner's stop hands the run on (ParkCause "shutdown"): a computer any runner reaches is kept for the next
// claim, one that dials is handed to it where AGENTRUN_DIAL_HANDOVER is on (dial-handover.ts), and any other goes.
//
// While the run is parked, its owner's live view says what it waits for and that the computer is kept, until when, then
// that it wasn't kept once its time passed (parkedWords, lapsedWords): the viewer's page, as the claim's park closes it
// (computer-live.ts), and the console's Screen tab, until when from the park's row on the run's timeline
// (computerKeptWords) and its lapse from GET /v2/runs/{id}/computer (computer-view.ts lapsedOf).
//
// A machine only the runner that kept it can reach again is pinned to that runner (pinnedOf): a container on its Docker
// engine (a local provider), or a machine that dials this server, whose socket is in that runner's attach hub. Its row
// names the runner and its process (`runner`, `incarnation`: the presence incarnation, runner/presence.ts), and while
// that runner is there under that incarnation and the keep lasts, the claim rule gives the run to that runner alone
// (store KEPT_PREFIX: no other runner's poll picks it, nothing is claimed and given back), parked, or opened again by a
// message until its first claim. A stop or cancel is exempt:
// any runner claims the run at once and ends it with no loop, never taking the row (runner.ts claimMore). The run is
// final then, so its machine has no user: the run's end (run-end-computers.ts) or any janitor's provider sweep deletes it
// wherever its provider lists it, and the row's runner ends the row at its time or its janitor's pass, reading the
// machine gone where it is, as when it deletes it itself. Once it is gone (its row stale
// for RUNNER_STALE_MS, a new incarnation) or refusing claims, any runner claims the run; a claim that then can't reach
// the machine says why: its runner is gone (computerLostWords), or it is there and ends it (computerHeldWords). A
// refusing runner is still there (store KEPT_PREFIX). A claim takes a row back by marking it taking (takeKept), never
// by removing it: the mark comes off once the claim holds the machine (keptTaken), and turns ending when it goes on
// without it (restoreKept: the claim goes on on a new machine, so that one is the run's no more and no claim takes it
// back), whatever it then reads of that runner. No janitor but that runner's ends a row pinned to a runner still there
// (sweepKept): that runner's own timer (endKept finishes a row so marked, or one still marked taking) or janitor does;
// once it is gone, any janitor does. No park writes over a row pinned to another runner still there, or marked taking
// (keepKept): it keeps nothing then, and its machine goes as at the run's end. So a machine a claim took and could not
// reach, or a park did not keep, is never left with no row to end it: a give-back the store fails, or a claim's process
// that died mid-way, leaves the row marked taking, and it is ended at its time as any row. A machine any runner reaches
// by its id (an exec vendor's sandbox, a phone) is not pinned, and moves.
import { createHash, randomUUID } from "node:crypto";
import { type ComputerProvider, connectOf, DAEMON_METHODS, type MountKind, type ProviderEntry } from "@parcha/agentrun-computer";
import { ApiError } from "../errors.js";
import { type Claim, FINAL_STATES, KEPT_PREFIX, UNSAVED_PREFIX, besideNoteOf, atOnceKey, KEEP_FOR, KEEP_END, SAVE_TIME, type SaveTime, type KeepReasons, remaining, RUNNER_STALE_MS, type Runners, type RunRow, type Settings, type Store } from "../store/store.js";
import type { DialHandover } from "../dial-handover.js";
import { readLaunchBody } from "../run-launch.js";
import { logLine } from "../print.js";
import { type KeptEndDecision, keptEvents } from "./run-computer-event.js";

/** The daemon methods this server may call, as a kept row records them (Kept.methods). */
export const KEPT_METHODS = createHash("sha256").update(Object.keys(DAEMON_METHODS).sort().join("\n")).digest("hex").slice(0, 16);

/** How long a park keeps the run's computer for its resume: 10 minutes. */
export const KEEP_MS = 10 * 60_000;
/** KEEP_MS in words. */
export const KEEP_WORDS = `${KEEP_MS / 60_000} minutes`;

/** How long a claim that takes back a computer whose provider may still be pausing it (Archil) holds its row: the wait for
 *  the pause's end (the provider's parkedMs, 30 minutes) and a minute to reach the machine. */
export const TAKE_PAUSED_MS = 31 * 60_000;

/** How long a computer that dials waits for the run's next claim after its runner stopped (dial-handover.ts): 2 minutes,
 *  since nothing but that claim may use it, and any runner's janitor ends it then. */
export const HANDOVER_KEEP_MS = 2 * 60_000;

/** What a run parked for: a tool's approval, an answer to its question (ask_person), a raise of its spend cap, its turn
 *  ended at a refusal of the cap's (paused there), its learned workflow's call's approval, or a fal job's output its turn
 *  finished before (runner/fal-delivery.ts: the run wakes to collect it, no person waited on), nothing to do while held
 *  for its clients (idle-pause.ts), or its runner's shutdown
 *  (`shutdown`: the run handed back for another runner's claim, which takes the computer back with what runs on it; of
 *  the computers only this runner reaches, one that dials is handed over with its token (dial-handover.ts), where that is
 *  on, and no other is kept for it, computer-for-claim.ts park). */
export type ParkCause = "approval" | "answer" | "cap" | "refusal" | "stale" | "workflow" | "delivery" | "idle" | "shutdown";

/** The live view's end at a park: why it parked, and the time its computer is kept until (ms), on the parking process's
 *  own clock (the viewer counts down from it there), not the row's store-clock `until`. */
export type ParkedEnd = { readonly parked: ParkCause; readonly until: number };

/** A refusal's words, said of a `stale` park too (usage too old to admit a request): that one asks for no raise, so a
 *  stop keeps nothing for one. */
const REFUSED_WAIT = "Paused: the next step doesn't fit the spend cap. Waiting for you to raise it.";

/** What the person is waited for, by the park's cause. */
const WAITING: Record<ParkCause, string> = {
  approval: "Waiting for your approval.",
  answer: "Waiting for your answer.",
  cap: "Waiting for you to raise the spend cap.",
  refusal: REFUSED_WAIT,
  stale: REFUSED_WAIT,
  workflow: "Waiting for your approval of the workflow's step.",
  delivery: "Collecting fal output.",
  idle: "Paused with nothing to do.",
  shutdown: "Moving to another runner.",
};

/** The live view's words while the run is parked with its computer kept, such as "Waiting for your approval. The desktop
 *  is kept for 10 minutes." A delivery's park keeps it only until the delivery's wait ends (runner/fal-delivery.ts), often
 *  far less than KEEP_MS, so its words name no length: the viewer counts down the time actually left (keptMs). */
export const parkedWords = (kind: string, cause: ParkCause): string =>
  cause === "delivery" ? `${WAITING.delivery} The ${kind} is kept until the delivery's wait ends.` : `${WAITING[cause]} The ${kind} is kept for ${KEEP_WORDS}.`;

/** The live view's words once the kept computer's time passed, for a park whose cause keeps it KEEP_MS (lapsedWords). */
export const computerLapsedWords = (kind: string): string => `The ${kind} wasn't kept: ${KEEP_WORDS} passed.`;

/** That the kept computer's time passed, said where the park's cause is not known: the keep's row alone, whose `until`
 *  may be a delivery's wait, far under KEEP_MS (GET /computer, lapsedWords with no cause), and the run's resume on a new
 *  computer (computerReadyWords). Names no length. */
export const keptExpiredWords = (kind: string): string => `The time to keep the ${kind} has expired.`;

/** The run's timeline line while its claim waits for the kept computer's pause to end before it takes it back. */
export const returningWords = (kind: string): string => `Getting your ${kind} back…`;

/** Why the run's computer at its resume is a new one: the one kept at its park was pinned to the runner that kept it
 *  (pinnedOf), that runner was gone by the resume, and the claiming runner could not reach it. Never names the runner:
 *  a runner's name carries its host's. */
export const computerLostWords = (kind: string): string => `The ${kind} wasn't kept: the runner that kept it is gone.`;

/** Why the run's computer at its resume is a new one: the one kept at its park was pinned to the runner that kept it,
 *  that runner was still there but could not take the run back (refusing claims, or its word late), and the claiming
 *  runner could not reach the machine, so it went on on a new one and that runner ends the kept one (restoreKept). Never
 *  names the runner. */
export const computerHeldWords = (kind: string): string => `The ${kind} wasn't kept: another runner kept it and couldn't take the run, so that runner ends it.`;

/** Why the run's computer at its resume is a new one: the one kept at its park was found, but its provider refused to
 *  attach it again (it no longer matches how the provider makes one here). The provider's own words name host paths and
 *  its settings, so they go to the runner's log alone (computer-for-claim.ts reattach), never to the person. */
export const computerRefusedWords = (kind: string): string => `The ${kind} wasn't kept: it couldn't be taken back.`;

/** The live view's words once the kept computer's time passed, the run still parked. With its park's cause known (the live
 *  view), they name it: the delivery's wait, or KEEP_WORDS. Without it (GET /computer reads only the keep's row, whose
 *  `until` may be a delivery's, far under KEEP_MS), they name no length. */
export const lapsedWords = (kind: string, cause?: ParkCause): string =>
  `${cause === undefined ? keptExpiredWords(kind) : cause === "delivery" ? `The ${kind} wasn't kept: the delivery's wait ended.` : computerLapsedWords(kind)} A new one starts when the run goes on.`;

/** The live view's words, the run still parked, for a kept computer whose end began before its time: a claim that could
 *  not reach it went on without it (restoreKept), or a later park kept nothing beside another runner's row (keepKept).
 *  Its time did not pass, and nothing happens at it for this run, so no reason is given. */
export const unkeptWords = (kind: string): string => `The ${kind} wasn't kept. A new one starts when the run goes on.`;
/** The settings key of `runId`'s kept computer (the store's KEPT_PREFIX, which its claim rule reads). */
export const keptKeyOf = (runId: string): string => `${KEPT_PREFIX}${runId}`;

/** The settings key of the note a park at the run's spend cap leaves beside its kept row. Its own key, so a runner that
 *  does not know it reads the row as before, and ends the computer at the run's stop. */
export const capKeepKeyOf = (runId: string): string => `computer_cap_keep:${runId}`;
/** The note: which keep it is about. */
export const capKeepOf = (kept: Pick<Kept, "id" | "epoch" | "until">) => ({ id: kept.id, epoch: kept.epoch, until: kept.until });

/** Whether the run parked at its spend cap on `kept` (the note its park left). A read that fails answers false. */
export async function parkedAtCap(settings: Pick<KeptSettings, "get">, runId: string, kept: Kept): Promise<boolean> {
  const note = await settings.get(capKeepKeyOf(runId)).catch(() => undefined);
  return JSON.stringify(note) === JSON.stringify(capKeepOf(kept));
}

/** How many computers an agent's ended runs keep at once for files that were not saved. */
export const UNSAVED_KEEPS = 3;
export const UNSAVED_KEEPS_IN_WORKSPACE = 10, UNSAVED_GPU_KEEP_MS = 2 * 60_000;
const unsavedKeepsOf = (agentId: string): string => `${UNSAVED_PREFIX}${agentId}:`;
export const unsavedKeepKeyOf = (agentId: string, runId: string): string => `${unsavedKeepsOf(agentId)}${runId}`;
type RunOf = { readonly agentId: string; readonly runId: string };

/** The place a kept computer takes of its workspace's (UNSAVED_KEEPS_IN_WORKSPACE); `workspace` null: the server's own. */
const PLACE_PREFIX = "computer_unsaved_place:";
const placesOf = (workspace: string | null): string => `${PLACE_PREFIX}${createHash("sha256").update(workspace ?? "").digest("hex").slice(0, 32)}:`;
/** `sealed`: what the run's launch held sealed as its turn ended (base64, "" for nothing), which the end then erases: a
 *  save made later is cut of it as the run's own were. It goes with the note. */
export type UnsavedNote = { readonly edited?: boolean; readonly id: string; readonly epoch: number; readonly until: number; readonly since: number; readonly place: string; readonly sealed: string };

async function reserveSlot(settings: Pick<KeptSettings, "all" | "putIfAbsent" | "removeIf">, prefix: string, key: string, note: Partial<UnsavedNote>, limit: number, now: number, claim?: Claim) {
  for (const row of await settings.all({ prefix })) {
    const until = (row.value as { until?: unknown } | null)?.until;
    if (row.key === key || typeof until !== "number" || until <= now) await settings.removeIf(row.key, row.value);
  }
  return JSON.stringify(await settings.putIfAbsent(key, note, { prefix, limit }, claim)) === JSON.stringify(note);
}
export async function noteUnsaved(settings: Pick<KeptSettings, "all" | "putIfAbsent" | "removeIf" | "replaceIf" | "get">, { agentId, runId, workspace, sealed }: RunOf & { readonly workspace: string | null; readonly sealed: Uint8Array | null | undefined }, kept: Kept, now: number, claim?: Claim): Promise<"agent" | "workspace" | undefined> {
  const places = placesOf(workspace), place = capKeepOf(kept);
  const note = { ...place, place: `${places}${runId}`, ...(sealed === undefined ? {} : { since: now, sealed: Buffer.from(sealed ?? []).toString("base64") }) };
  if (!(await reserveSlot(settings, places, note.place, place, UNSAVED_KEEPS_IN_WORKSPACE, now, claim))) return "workspace";
  if (await reserveSlot(settings, unsavedKeepsOf(agentId), unsavedKeepKeyOf(agentId, runId), note, UNSAVED_KEEPS, now, claim)) {
    const { id, epoch, until } = place, time = SAVE_TIME + runId, was = await settings.putIfAbsent(time, [], undefined, claim) as SaveTime[];
    if (!await settings.replaceIf(time, was, [...was, { id, provider: kept.provider, since: kept.mountSave?.since ?? now }], claim)) throw new Error("The interval changed.");
    if (sealed === undefined) return undefined;
    const key = KEEP_FOR + runId, reasons = { id, epoch, for: { files: until } };
    const previous = await settings.putIfAbsent(key, reasons, undefined, claim) as KeepReasons;
    if (previous.id !== id || previous.epoch !== epoch || previous.for.files !== until) {
      const value = previous.id === id && previous.epoch === epoch ? { ...previous, for: { ...previous.for, files: until } } : reasons;
      if (!await settings.replaceIf(key, previous, value, claim)) throw new Error("The keep changed.");
    }
    return undefined;
  }
  await settings.removeIf(note.place, place);
  return "agent";
}

/** The runs whose computer is kept for files that were not saved, the one that goes first at the front. */
export async function unsavedRuns(settings: Pick<KeptSettings, "all">): Promise<Map<string, boolean>> {
  const rows = await settings.all({ prefix: UNSAVED_PREFIX });
  const until = (value: unknown): number => Number((value as { until?: unknown } | null)?.until ?? 0);
  return new Map(rows.sort((a, b) => until(a.value) - until(b.value)).map(({ key, value }) =>
    [key.slice(key.lastIndexOf(":") + 1), (value as UnsavedNote | null)?.edited === true]));
}

/** Since when `kept` is kept for unsaved files, by the note at `key`; from its end where the note says none. */
export async function unsavedSince(settings: Pick<KeptSettings, "get">, key: string, kept: Pick<Kept, "until">): Promise<number> {
  const note = (await settings.get(key).catch(() => undefined)) as Partial<UnsavedNote> | null | undefined;
  return typeof note?.since === "number" ? note.since : kept.until - KEEP_MS;
}

/** What the run was handed, sealed as its launch held it (UnsavedNote.sealed), by the note at `key`: null for nothing,
 *  undefined where the note doesn't say. */
export async function unsavedSealed(settings: Pick<KeptSettings, "get">, key: string): Promise<Uint8Array | null | undefined> {
  const { sealed } = ((await settings.get(key)) ?? {}) as Partial<UnsavedNote>;
  return typeof sealed !== "string" ? undefined : sealed === "" ? null : Uint8Array.from(Buffer.from(sealed, "base64"));
}

/** What is kept beside that note, each under its own key: a path of the folder a person wrote or removed on the disk
 *  since (leftToPerson). */
const LEFT = "left:";

/** Takes the note off, and what is beside it: that keep is over. */
export async function dropUnsaved(settings: Pick<KeptSettings, "all" | "get" | "remove" | "removeIf">, runId: string, note: string, expected?: Kept): Promise<void> {
  const old = await settings.get(note) as UnsavedNote | undefined, place = old?.place;
  if (expected && (old?.id !== expected.id || old.epoch !== expected.epoch)) return;
  const reasons = await settings.get(KEEP_FOR + runId) as KeepReasons | undefined;
  if (reasons && reasons.id === old?.id && reasons.epoch === old.epoch && reasons.for.files !== undefined) await settings.removeIf(KEEP_FOR + runId, reasons);
  const beside = await settings.all({ prefix: besideNoteOf(runId) });
  if (old && !await settings.removeIf(note, old)) return;
  if (old && typeof place === "string" && place.startsWith(PLACE_PREFIX)) await settings.removeIf(place, capKeepOf(old));
  for (const { key, value } of beside) await settings.removeIf(key, value);
}
const EDIT_MS = 60_000;
export async function leftPaths(settings: Pick<KeptSettings, "all">, runId: string, mode?: "pickup" | { now: number; until: number }, removed?: Set<string>): Promise<ReadonlySet<string>> {
  const rows = await settings.all({ prefix: `${besideNoteOf(runId)}${LEFT}` });
  return new Set(rows.flatMap(({ value, updatedAt }) => {
    if (typeof value === "string") return [value];
    const { path, deleted } = value as { path: string; deleted?: boolean };
    if (deleted === true) removed?.add(`runs/${runId}/work/${path}`);
    else if (!mode) return [];
    else if (mode !== "pickup" && updatedAt + EDIT_MS > mode.now && mode.until - mode.now > EDIT_MS) throw new Error("Disk edit pending");
    return [path];
  }));
}
/** Reserve before touching the disk. Only the matching acknowledgement can publish a path or roll it back. */
export async function leftToPerson({ settings, runs, sealedKeys }: Pick<Store, "settings" | "runs" | "sealedKeys">, run: RunRow, path: string) {
  const runId = run.id, key = keptKeyOf(runId), was = await settings.get(key), kept = keptOf(was);
  if (kept?.mountSave && !kept.ended) return "kept";
  if (!kept || kept.ending || kept.ended || kept.started !== run.startedAt) return "free";
  // Pickup pulls a private copy whole, even when the last save succeeded.
  if (kept.folder === "sync") {
    if (kept.taking === undefined && kept.until <= await sealedKeys.clock()) return "free";
    const launch = await runs.launch(runId).then(row => readLaunchBody(row.body)).catch(() => undefined);
    if (!launch?.oneFileSystem) return "kept";
  }
  if (!await keptUnsaved(settings, { agentId: run.agentId, runId }, kept)) return "free";
  if (kept.taker?.saving && run.runner === null) return "saving";
  const edit = besideNoteOf(runId) + LEFT + createHash("sha256").update(path).digest("hex"), prior = await settings.get(edit);
  const pending = { path, id: randomUUID() };
  const previous = prior as { path?: string; deleted?: boolean } | undefined;
  if (prior !== undefined && prior !== path && !(previous?.deleted === true && previous.path === path)) return "saving";
  if (!await settings.replaceManyIf([{ key, was, value: was }, { key: edit, was: prior, value: pending }])) return "saving";
  return (landed: boolean | "removed") => {
    const next = landed === "removed" ? { path, deleted: true } : landed ? path : prior;
    return next === undefined ? settings.removeIf(edit, pending) : settings.replaceIf(edit, pending, next);
  };
}

export async function keptUnsaved(settings: Pick<KeptSettings, "get">, { agentId, runId }: RunOf, kept: Pick<Kept, "id" | "epoch">): Promise<boolean> {
  const note = (await settings.get(unsavedKeepKeyOf(agentId, runId))) as { id?: unknown; epoch?: unknown } | null | undefined;
  return note?.id === kept.id && note.epoch === kept.epoch;
}

export async function savesSince(settings: Pick<KeptSettings, "get">, run: RunRow, now: number): Promise<number | undefined> {
  if (run.purgedAt != null) return undefined;
  const kept = await readKept(settings, run.id).catch(() => undefined);
  if (kept?.mountSave && !kept.ended && kept.started === run.startedAt) {
    const note = await settings.get(unsavedKeepKeyOf(run.agentId, run.id)) as UnsavedNote | undefined;
    return note?.edited || kept.mountSave.saved ? undefined : kept.mountSave.since;
  }
  if (run.runner !== null) return undefined;
  if (!kept || !(await keptPastEnd(settings, run, run.id, kept, now)).files) return undefined;
  const note = await settings.get(unsavedKeepKeyOf(run.agentId, run.id)) as UnsavedNote | undefined;
  return note?.id === kept.id && note.epoch === kept.epoch && !note.edited ? note.since : undefined;
}

/** The key of the note beside `kept`, where its run's end kept it for files its last save left. A run deleted outright names
 *  its agent no more, so its note is looked for by the run's id. */
async function unsavedNoteOf(settings: Pick<KeptSettings, "get" | "all">, run: Pick<RunRow, "agentId"> | undefined, runId: string, kept: Kept): Promise<string | undefined> {
  if (run) return (await keptUnsaved(settings, { agentId: run.agentId, runId }, kept)) ? unsavedKeepKeyOf(run.agentId, runId) : undefined;
  return (await settings.all({ prefix: UNSAVED_PREFIX })).find(({ key }) => key.endsWith(`:${runId}`))?.key;
}

/** Unknown reasons survive ordinary expiry of a shorter reason, never an early end. */
export async function keptPastEnd(settings: Pick<KeptSettings, "get">, run: RunRow | undefined, runId: string, kept: Kept, now: number) {
  const none = { until: 0, files: 0 };
  if (!run || run.purgedAt != null || run.startedAt !== kept.started || kept.ending || kept.ended) return none;
  if (kept.mountSave) return kept.until > now ? { until: kept.until, files: kept.until } : none;
  const note = await settings.get(KEEP_FOR + runId) as KeepReasons | undefined;
  if (!note && ownUntil(kept) > now) {
    const old = await settings.get(unsavedKeepKeyOf(run.agentId, runId)) as Partial<UnsavedNote> | undefined;
    if (old?.id === kept.id && old.epoch === kept.epoch && old.since === undefined && typeof old.until === "number" && old.until > now) return { until: old.until, files: 0 };
  }
  const early = await settings.get(KEEP_END + runId);
  const cap = (run.state === "parked" || run.outcome === "stopped" || (run.state === "running" && run.runner === null)) && await parkedAtCap(settings, runId, kept);
  const parked = run.state === "parked" || cap;
  const active = note?.id === kept.id && note.epoch === kept.epoch && note.for
    ? remaining(note, now, !!early || run.state === "stopped" || run.archivedAt != null || cap) : {};
  if (active.files) active.files = ownUntil(kept) > now ? Math.min(active.files, ownUntil(kept)) : 0;
  return { until: Math.max(parked ? kept.until : 0, ...Object.values(active)), files: active.files ?? 0 };
}

/** Whether a runner saves the run's folder out of `kept` with no claim of the run: the claim that kept it
 *  is over, and none took it back. */
export const savedByRunner = (kept: Kept): boolean => kept.taking === kept.epoch && kept.taker?.saving === true;

export const askAtOnce = (run: Pick<RunRow, "id" | "startedAt">) => ({ [atOnceKey(run.id)]: { started: run.startedAt } });
export const endsAtOnce = async (settings: Pick<KeptSettings, "get">, runId: string, startedAt: number | undefined): Promise<boolean> =>
  ((await settings.get(atOnceKey(runId))) as { started?: unknown } | null | undefined)?.started === startedAt && startedAt !== undefined;
export const forgetAtOnce = (settings: Pick<KeptSettings, "remove">, runId: string): Promise<unknown> => settings.remove(atOnceKey(runId));
export async function endUnsavedNow(settings: Pick<KeptSettings, "get" | "replaceIf">, run: Pick<RunRow, "agentId" | "id" | "epoch" | "startedAt">): Promise<void> {
  const kept = await readKept(settings, run.id);
  if (!kept || (kept.taking !== undefined && !savedByRunner(kept)) || !(await keptUnsaved(settings, { agentId: run.agentId, runId: run.id }, kept))) return;
  const marked = await markEnding(settings, run.id, row => row?.id === kept.id && row.epoch === kept.epoch && (row.taking === undefined || savedByRunner(row))
    ? keptEvents.endRun(row, run.epoch, run.startedAt) : "leave");
  if (marked.kind === "unmarked") throw new Error(`the kept computer of run ${run.id} could not be marked ending: ${marked.why}`);
}
/** The log line of a computer kept for files its run's last save left, once that keep is over: how it ended and how long it
 *  was kept, by the store's clock. */
export const unsavedKeepOver = (run: string, kept: Pick<Kept, "provider" | "ending" | "taker">, how: "taken_back" | "saved" | "gone", { since, now }: { readonly since: number; readonly now: number }): string =>
  logLine("unsaved_files_keep_over", { run, provider: kept.provider, how, ...(how === "gone" ? { while: kept.ending ? "told_to" : kept.taker?.saving ? "saving" : "waiting" } : {}), seconds: Math.max(0, Math.round((now - since) / 1000)) });

/** One conversation of the run (a sub-agent by its id; none: the main one) that worked on a computer lost since and
 *  replaced, and was not told: serve's `words` for that loss, which its next call is answered. */
export type Untold = { readonly conversation?: string; readonly words: string };

export type MountSave = {
  agent: string; path: string; since: number; next: number; workspace: string | null;
  overlap?: true;
  deadline?: number;
  warned?: true;
  busyUntil?: number; owner?: string;
  how?: "expired" | "saved" | "deleted" | "message" | "another_run";
  saved?: true;
  revoked?: true;
  released?: true;
};

/** A computer kept at a park: its provider (by id), its kind, its ref, the claim epoch its labels carry (a later claim
 *  reads its mount back under that epoch), and the time it is kept until (ms). `until` is on the store's clock (the
 *  deadlines': the database's on Postgres, Store.sealedKeys.clock), stamped from it at the park, and every reader judges
 *  it on that clock: the claim rule's pin (in SQL), a claim's take-back, the janitor's pass, the run's computer view and
 *  the run read's `computer.released` (computer-held-routes.ts releasedAtPark).
 *  The parking runner's own timer counts KEEP_MS from the stamp on its own clock. `ending`: its delete has begun and may
 *  not have finished, or a later claim went on without it and left it to its runner to end (restoreKept, keepKept);
 *  `ended`: it is gone. Either way no claim takes it. */
export type Kept = {
  readonly mountSave?: MountSave;
  readonly provider: string;
  readonly kind: "desktop" | "phone" | "sandbox";
  readonly id: string;
  readonly name: string;
  readonly epoch: number;
  readonly until: number;
  /** The kind of the run's folder it holds (a bind, an Archil mount or a synced folder); none: it holds none. A claim
   *  takes it back only to hold the folder the same way (computer-for-claim.ts reattach). */
  readonly folder?: MountKind;
  /** The Archil disk the run's mount credential is on, where `folder` is archil: the janitor that ends the row removes
   *  the credential there, whatever became of the run's row or its agent's disk since. Absent: none is removed, and the
   *  credential ends at its ttl. */
  readonly disk?: string;
  /** The Archil box or mount's region. Older rows use the server's default account. */
  readonly region?: string;
  /** A sandbox's: the daemon version the runner that made it put in it, and the daemon methods that server called
   *  (KEPT_METHODS), written by the server, never read from the box. A later version's claim takes it back expecting
   *  exactly that version, where it calls the same methods (computer-for-claim.ts recordedDaemon). Absent: only this
   *  server's own version. */
  readonly daemon?: string;
  readonly methods?: string;
  /** The runner that kept it and that runner's process (its presence incarnation), where only that runner can reach it
   *  again (pinnedOf): both or neither. Absent: any runner takes it back. */
  readonly runner?: string;
  readonly incarnation?: string;
  /** A computer that dials, let go by its runner's shutdown for the run's next runner (dial-handover.ts): the runner and
   *  the process its token names now. It pins the run to no runner: the claim that takes the row moves the token to its
   *  own runner in the same transaction. Absent: not handed over. An earlier build reads the row without it, so its
   *  compare fails and it takes nothing. */
  readonly from?: KeptHolder;
  /** The start of the run that kept it (its row's started_at, computer-for-claim.ts ClaimIdentity): a claim takes it
   *  back only for that run, never for a run made again under its id once that one was deleted. Absent (a row from
   *  before runs' computers carried it): no claim takes it back; it ends at its time. */
  readonly started?: number;
  /** Who is still to be told that the computer before this one was lost: the claim that takes it back tells each. An
   *  earlier build takes nothing of a row that has it, as with `from`: its claim starts a new computer and says so. */
  readonly untold?: readonly Untold[];
  /** The epoch of the claim taking it back (takeKept): that claim is reaching it, or could not write what came of that.
   *  No claim takes it, no park writes over it, and at its time it is ended as any row (endKept, sweepKept), so a
   *  take-back that never wrote its end (its process died, the store failed it) leaves the machine a row to end it. */
  readonly taking?: number;
  /** Beside `taking`, where the claim may have to wait for the computer (takeKept's `until`), or saves the run's folder
   *  out of it (savingKept): the runner that claim runs in, the row's own end (`until` is later while it is taken), whether
   *  the claim still waits for a pause to end, so it has sent the computer nothing, and whether it holds the computer and
   *  is still saving the folder. A later claim takes the row over while it reads waiting or saving, or once that runner is
   *  gone (takenOver). An earlier build reads the row without it: taking, so it goes on on a new computer. */
  readonly taker?: KeptTaker;
  readonly ending?: true;
  readonly ended?: true;
};

/** The claim taking a kept computer back (Kept.taker). */
export type KeptTaker = { readonly by?: KeptHolder; readonly until: number; readonly waiting?: true; readonly saving?: true };

/** The runner a claim runs in: its name (the claim's runner) and its process's presence incarnation. */
export type KeptHolder = { readonly runner: string; readonly incarnation: string };

/** Whether a computer of `entry`, made with `options` (its settings' options under the configuration's, as the claim makes
 *  its provider), can be reached again only by the runner that kept it: a local provider's (a container on that
 *  runner's Docker engine), or one whose machines dial this server (the computer package's connectOf "dial": its socket
 *  is in that runner's attach hub, its token names that runner). A connect the computer package refuses reads as exec,
 *  as resolve-computer.ts reads it. */
export function pinnedOf(entry: Pick<ProviderEntry, "label" | "connect" | "local">, options: Readonly<Record<string, unknown>> = {}): boolean {
  if (entry.local === true) return true;
  try {
    return connectOf(entry, options) === "dial";
  } catch {
    return false;
  }
}

/** Whether `kept` names `holder` as the runner that keeps it (the same name and the same process). */
export const keptBy = (kept: Pick<Kept, "runner" | "incarnation">, holder: KeptHolder | undefined): boolean =>
  holder !== undefined && kept.runner === holder.runner && kept.incarnation === holder.incarnation;

/** Who holds what, for one janitor pass: the runners there now (Runners.live) and the runner the pass runs in (`self`). */
export type KeptHolders = {
  /** Absent: none is read, and no row counts as held elsewhere. */
  readonly runners?: Pick<Runners, "live">;
  readonly self?: KeptHolder;
};

/** The one rule the janitor's kept pass leaves a kept row by (sweepKept), a park leaves another's row by (keepKept), and a
 *  claim gives a row back by (computer-for-claim.ts reattach): its row is pinned to a runner other than `self` that is
 *  still there under the row's incarnation (seen within RUNNER_STALE_MS, refusing claims or not: store KEPT_PREFIX
 *  states the one meaning, and why the claim rule alone also asks that it claims). Only that runner's engine or hub has
 *  the machine, so a delete from here either finds nothing (and marks the row ended, leaking it) or, where both runners
 *  list it (a dial vendor's account, a shared Docker engine), ends a machine its runner still keeps. The provider sweep
 *  asks nothing of this: it ends only a machine past its deadline or whose run is final, which has no user. The runners
 *  are read once per maker's call. A read that fails counts every pinned row as held elsewhere: ending another runner's
 *  machine blind would leak it or take it. */
export function heldElsewhere(holders: KeptHolders): (kept: Pick<Kept, "runner" | "incarnation">) => Promise<boolean> {
  let there: Promise<Set<string> | "unknown"> | undefined;
  return async (kept) => {
    const { runners } = holders;
    if (kept.runner === undefined || keptBy(kept, holders.self) || !runners) return false;
    there ??= runners.live(RUNNER_STALE_MS).then((live) => new Set(live.map((one) => `${one.runner}\n${one.incarnation}`)), () => "unknown" as const);
    const live = await there;
    return live === "unknown" || live.has(`${kept.runner}\n${kept.incarnation}`);
  };
}

/** How long one delete of a kept computer may take at the janitor's pass: past it the pass goes on, the row is left
 *  ending, and the next pass deletes it again (a Docker command has no timeout of its own). */
export const KEPT_DELETE_MS = 60_000;
/** The settings the kept rows live in. */
export type KeptSettings = Pick<Settings, "get" | "put" | "putIfAbsent" | "replaceIf" | "removeIf" | "remove" | "all">;

/** A row's value as a Kept, or undefined for anything else. */
export function keptOf(value: unknown): Kept | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { provider, kind, id, name, epoch, until, folder, disk, mountSave, region, daemon, methods, runner, incarnation, from, started, untold, taking, taker, ending, ended } = value as Record<string, unknown>;
  if (typeof provider !== "string" || (kind !== "desktop" && kind !== "phone" && kind !== "sandbox") || typeof id !== "string" || typeof name !== "string") return undefined;
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || typeof until !== "number" || !Number.isFinite(until)) return undefined;
  if (folder !== undefined && folder !== "bind" && folder !== "archil" && folder !== "sync") return undefined;
  if (disk !== undefined && typeof disk !== "string") return undefined;
  if (region !== undefined && (typeof region !== "string" || !region.trim())) return undefined;
  if ((daemon !== undefined && typeof daemon !== "string") || (methods !== undefined && typeof methods !== "string")) return undefined;
  // Its runner and incarnation together, or neither.
  if ((runner === undefined) !== (incarnation === undefined)) return undefined;
  if (runner !== undefined && (typeof runner !== "string" || typeof incarnation !== "string")) return undefined;
  const holder = from as { runner?: unknown; incarnation?: unknown } | null | undefined;
  if (holder !== undefined && (typeof holder !== "object" || holder === null || typeof holder.runner !== "string" || typeof holder.incarnation !== "string" || runner !== undefined)) return undefined;
  if (taking !== undefined && (typeof taking !== "number" || !Number.isSafeInteger(taking))) return undefined;
  if (taker !== undefined && (taking === undefined || !takerOk(taker))) return undefined;
  if (started !== undefined && (typeof started !== "number" || !Number.isSafeInteger(started))) return undefined;
  if (untold !== undefined && !(Array.isArray(untold) && untold.every((one) => typeof one?.words === "string" && (one.conversation === undefined || typeof one.conversation === "string")))) return undefined;
  const save = mountSave as MountSave | undefined;
  if (save !== undefined && (!save || folder !== "archil" || !disk || typeof save.agent !== "string" ||
      typeof save.path !== "string" || !Number.isFinite(save.since) || !Number.isFinite(save.next))) return undefined;
  // In the order rowOf writes them: a row read back compares as the text written.
  const held = { ...(save && { mountSave: save }), ...(typeof started === "number" ? { started } : {}), ...(folder === undefined ? {} : { folder: folder as MountKind }), ...(typeof disk === "string" ? { disk } : {}), ...(typeof region === "string" ? { region } : {}), ...(typeof daemon === "string" ? { daemon } : {}), ...(typeof methods === "string" ? { methods } : {}), ...(typeof runner === "string" && typeof incarnation === "string" ? { runner, incarnation } : {}), ...(holder ? { from: { runner: holder.runner as string, incarnation: holder.incarnation as string } } : {}), ...(untold === undefined ? {} : { untold: untoldOf(untold) }) };
  if (ended === true) return { provider, kind, id, name, epoch, until, ...held, ended: true };
  if (ending === true) return { provider, kind, id, name, epoch, until, ...held, ending: true };
  return { provider, kind, id, name, epoch, until, ...held, ...(typeof taking === "number" ? { taking } : {}), ...(taker === undefined ? {} : { taker: takerOf(taker as KeptTaker) }) };
}

const takerOk = (value: unknown): boolean => {
  const { by, until, waiting, saving } = (value ?? {}) as { by?: { runner?: unknown; incarnation?: unknown } | null; until?: unknown; waiting?: unknown; saving?: unknown };
  return typeof until === "number" && Number.isFinite(until) && (waiting === undefined || waiting === true) && (saving === undefined || saving === true) && (by === undefined || (typeof by?.runner === "string" && typeof by.incarnation === "string"));
};

const takerOf = ({ by, until, waiting, saving }: KeptTaker): KeptTaker => ({ ...(by === undefined ? {} : { by: { runner: by.runner, incarnation: by.incarnation } }), until, ...(waiting ? { waiting } : {}), ...(saving ? { saving } : {}) });

const untoldOf = (untold: readonly Untold[]): readonly Untold[] => untold.map(({ conversation, words }) => ({ ...(conversation === undefined ? {} : { conversation }), words }));

/** The row as written: its fields in one order, so a compare-and-set reads the same text. Marked ending or ended, it
 *  is no claim's take any more. */
const rowOf = (kept: Kept, state?: "ending" | "ended"): Kept => ({
  provider: kept.provider, kind: kept.kind, id: kept.id, name: kept.name, epoch: kept.epoch, until: kept.until,
  ...(kept.mountSave && { mountSave: kept.mountSave }),
  ...(kept.started === undefined ? {} : { started: kept.started }),
  ...(kept.folder === undefined ? {} : { folder: kept.folder }),
  ...(kept.disk === undefined ? {} : { disk: kept.disk }),
  ...(kept.region === undefined ? {} : { region: kept.region }),
  ...(kept.daemon === undefined ? {} : { daemon: kept.daemon }),
  ...(kept.methods === undefined ? {} : { methods: kept.methods }),
  ...(kept.runner === undefined || kept.incarnation === undefined ? {} : { runner: kept.runner, incarnation: kept.incarnation }),
  ...(kept.from === undefined ? {} : { from: { runner: kept.from.runner, incarnation: kept.from.incarnation } }),
  ...(kept.untold === undefined ? {} : { untold: untoldOf(kept.untold) }),
  ...(state === undefined && kept.taking !== undefined ? { taking: kept.taking, ...(kept.taker === undefined ? {} : { taker: takerOf(kept.taker) }) } : {}),
  ...(state === "ending" ? { ending: true as const } : state === "ended" ? { ended: true as const } : {}),
});

export const endingSave = (row: Kept): Kept => rowOf(row, "ending");
/** Whether `row` is `kept`'s keep, whoever is taking it back (a row a park wrote, the same once marked taking). */
const sameKeep = (row: Kept | undefined, kept: Kept): boolean => row !== undefined && JSON.stringify(rowOf({ ...row, taking: undefined } as Kept)) === JSON.stringify(rowOf({ ...kept, taking: undefined } as Kept));

/** `runId`'s kept computer, as its row reads now; undefined when there is none. */
export async function readKept(settings: Pick<KeptSettings, "get">, runId: string): Promise<Kept | undefined> {
  return keptOf(await settings.get(keptKeyOf(runId)));
}

/** How many times a park reads the row again after a write that lost to another between its read and its write. */
const KEEP_TRIES = 3;

/**
 * Writes `kept` as `runId`'s kept computer at the claim's park, by compare-and-set: from no row (putIfAbsent), or from the
 * row as read (replaceIf). Its row as written, or undefined when the park keeps nothing.
 *
 * A row not yet ended that is pinned to another runner still there (`holders`, heldElsewhere: store KEPT_PREFIX's one
 * meaning of there), that a claim is taking back (Kept.taking: it may be reaching the machine, or could not write what
 * came of that), or that reads ending (its end begun, a claim that gave it back, a stop: whoever kept it, there or not)
 * is never written over. Its end at its time (endKept) compares the row with the one its park wrote, and a janitor ends
 * an ending row of a runner gone, so a row written over would leave its machine running with nothing to end it. The park
 * keeps nothing then. Its row is marked ending where it is not yet: this claim went on without that machine, so no claim
 * may take it back as the run's (a claim still reaching it then never uses it), and its end still finishes a row so
 * marked. Any other row is replaced, as before: no runner, this claim's own runner, a runner gone (its row as its park
 * wrote it), or one ended. A write that lost reads again, up to KEEP_TRIES times; past them the park keeps nothing.
 * Throws where the store throws.
 *
 * Every write is under `claim`, the parking claim (Settings.putIfAbsent's and replaceIf's claim: the fence checked in the
 * write's own transaction). A park runs before its claim's park commit, so a claim that lost the run by then (its lease
 * ran out, and another claim may have parked and kept since) is refused (Fenced, thrown) and writes and marks nothing:
 * the row the run's current claim wrote stays as it wrote it.
 */
export async function keepKept(settings: Pick<KeptSettings, "get" | "putIfAbsent" | "replaceIf">, runId: string, kept: Kept, holders: KeptHolders, claim?: Claim): Promise<Kept | undefined> {
  const key = keptKeyOf(runId);
  const row = rowOf(kept);
  const elsewhere = heldElsewhere(holders);
  for (let tries = 0; tries < KEEP_TRIES; tries += 1) {
    const was = await settings.get(key);
    if (was === undefined) {
      if (JSON.stringify(await settings.putIfAbsent(key, row, undefined, claim)) === JSON.stringify(row)) return row;
      continue;
    }
    const existing = keptOf(was);
    if (existing?.mountSave && !existing.ended) return undefined;
    const park = keptEvents.park(existing, kept.started);
    if (park.action === "leave") return undefined;
    if (park.action === "end" || (park.action === "check-holder" && await elsewhere(park.row))) {
      await settings.replaceIf(key, was, rowOf(park.row, "ending"), claim);
      return undefined;
    }
    if (await settings.replaceIf(key, was, row, claim)) return row;
  }
  return undefined;
}

/** What came of marking a kept row ending before its machine's delete (endingKept): `marked`, the row reads ending or
 *  ended now (or holds no keep the delete could take from a claim), so the delete may go on, and `kept` is the row as it
 *  reads ending, for finishedKept once that delete took its machine; `left`, the row is a later claim's keep, or a claim
 *  is taking it back, so its machine `id` is that claim's and is not deleted; `unmarked`, no try marked it (`why`), so
 *  its machine `id`, where the row was read, is not deleted either: it is left for the row's own time (its keeper's end,
 *  or a janitor's pass). */
export type KeptEnding =
  | { readonly kind: "marked"; readonly kept?: Kept }
  | { readonly kind: "left"; readonly id?: string }
  | { readonly kind: "unmarked"; readonly id?: string; readonly why: string };

/** The compare-and-set every ending mark goes by: the row read, judged ("go": the delete may go on as it reads;
 *  "leave": its machine is not this delete's; "mark": marked ending, only while it still reads so), read again after a
 *  write that lost, up to KEEP_TRIES times. A read or write the store fails is tried again, up to GIVE_BACK_TRIES times
 *  in all; past them it is `unmarked` in the store's words. Never throws. */
async function markEnding(settings: Pick<KeptSettings, "get" | "replaceIf">, runId: string, judge: (kept: Kept | undefined, was: unknown) => KeptEndDecision): Promise<KeptEnding> {
  const key = keptKeyOf(runId);
  let id: string | undefined;
  try {
    return await tried(async (): Promise<KeptEnding> => {
      for (let tries = 0; tries < KEEP_TRIES; tries += 1) {
        const was = await settings.get(key);
        const kept = keptOf(was);
        id = kept?.id ?? id;
        const verdict = judge(kept, was);
        if (verdict === "go") return { kind: "marked", ...(kept?.ending ? { kept: rowOf(kept, "ending") } : {}) };
        if (verdict === "leave") return { kind: "left", ...(kept ? { id: kept.id } : {}) };
        const ending = rowOf(kept!, "ending");
        if (await settings.replaceIf(key, was, ending)) return { kind: "marked", kept: ending };
      }
      return { kind: "unmarked", ...(id === undefined ? {} : { id }), why: "the row kept changing" };
    });
  } catch (error) {
    return { kind: "unmarked", ...(id === undefined ? {} : { id }), why: words(error) };
  }
}

/** Marks `runId`'s kept row ending at the run's end (run-end-computers.ts), for the claim at `epoch` that ended the run:
 *  the run is final, so a machine kept at or before that claim has no user, whichever runner kept it or older claim is
 *  taking it back. No claim takes it back after, so the run's end deleting it and its keeper's end agree; the keeper's
 *  end at its time, or any janitor's pass, finishes the row. A row of a later claim (its machine made at a later epoch,
 *  or a later claim taking it back: a follow-up that queued the run again while this end waited on the store) is left
 *  as that claim wrote it, and so is its machine (`left`). A store that fails the mark is asked again (markEnding);
 *  `unmarked` past every try, and the run's end then deletes no machine the row names. */
export async function endingKept(settings: Pick<KeptSettings, "get" | "replaceIf">, runId: string, epoch: number, startedAt?: number): Promise<KeptEnding> {
  return markEnding(settings, runId, (kept) => keptEvents.endRun(kept, epoch, startedAt));
}

/** Marks `runId`'s kept row ending before a janitor's provider sweep deletes `machine`, the one the row kept when the
 *  sweep listed it (computer-janitor.ts thisServers). The sweep ends only a machine past its deadline or whose run is final, but the row's
 *  runner may still be there and its row unmarked (that runner died before its run's end ran, or the end could not mark
 *  it): marked first, no claim takes the machine back mid-delete. A row a claim is taking back, or one gone since the
 *  read (a claim took it), is a claim's: `left`, and the sweep leaves the machine. A row that keeps another machine
 *  now, or already reads ending or ended, needs no mark. Terminal recovery and Archil supply the exact observed value
 *  so a replacement keep for the same machine is left even after a compare-and-set retry. */
export async function endingKeptMachine(settings: Pick<KeptSettings, "get" | "replaceIf">, runId: string, machine: { readonly provider: string; readonly id: string }, expected?: unknown): Promise<KeptEnding> {
  return markEnding(settings, runId, (kept, was) => keptEvents.endMachine(kept, machine, was, expected));
}

/** Takes `row` off `runId`'s row, only while it still reads so: a keep written for a park that never followed. */
export async function dropKept(settings: Pick<KeptSettings, "removeIf">, runId: string, row: Kept): Promise<boolean> {
  return settings.removeIf(keptKeyOf(runId), row);
}

/** How many times a claim's take-back writes what came of it (keptTaken, restoreKept) when the store fails the write. */
const GIVE_BACK_TRIES = 3;

/** `work` again while it throws, up to GIVE_BACK_TRIES times in all; the last throw is thrown. */
async function tried<T>(work: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await work();
    } catch (error) {
      if (tries >= GIVE_BACK_TRIES) throw error;
    }
  }
}

/** Marks `kept` taking on its row for the claim at `epoch` that resumes in time (Kept.taking), under `claim` (the store's
 *  fence: a claim that lost the run takes nothing): the row as marked when this call took it, undefined when its end (or
 *  another claim) had it first. The row stays while the claim reaches the machine: it holds it once keptTaken takes the
 *  mark off, and goes on without it through restoreKept. `until`: the row's end while it is taken, where that is later
 *  than its own, so nobody ends the machine while the claim waits for it; the row then says who takes it (Kept.taker:
 *  `by`, this claim's runner). A row another claim is taking is taken over only where takenOver allows it. */
export async function takeKept(settings: Pick<KeptSettings, "replaceIf">, runId: string, kept: Kept, epoch: number, claim?: Claim, until?: number, by?: KeptHolder): Promise<Kept | undefined> {
  const taker = until === undefined ? undefined : { ...(by === undefined ? {} : { by }), until: ownUntil(kept) };
  const taking = rowOf(keptEvents.take({ ...kept, until: Math.max(kept.until, until ?? kept.until), taker } as Kept, epoch));
  return (await settings.replaceIf(keptKeyOf(runId), rowOf(kept), taking, claim)) ? taking : undefined;
}

export async function takeForSave(settings: Pick<KeptSettings, "replaceIf">, runId: string, kept: Kept, by?: KeptHolder): Promise<Kept | undefined> {
  const taker = { ...(by ? { by } : {}), until: ownUntil(kept), saving: true as const };
  const row = rowOf(keptEvents.take({ ...kept, taker }, kept.epoch));
  return await settings.replaceIf(keptKeyOf(runId), rowOf(kept), row) ? row : undefined;
}
/** The end `kept`'s park stamped, also while a claim taking it back has put its row's later (takeKept). */
export const ownUntil = (kept: Kept): number => kept.taker?.until ?? kept.until;

/** Whether a later claim may take `kept` from the claim that marked it taking: that claim still waits for the pause, so
 *  it has sent the computer nothing and asks the row before it does (wakingKept); it only reads the folder out of it
 *  (savingKept), and is over, since a later claim has the run; or its runner is gone. One whose runner
 *  is there, is this very process, or can't be read may be at the computer: left to it. */
export async function takenOver(kept: Kept, { runners, self }: KeptHolders): Promise<boolean> {
  if (kept.taking === undefined || kept.taker === undefined) return false;
  const { by, waiting, saving } = kept.taker;
  if (waiting || saving) return true;
  if (by === undefined || !runners || keptBy(by, self)) return false;
  return runners.live(RUNNER_STALE_MS).then((live) => !live.some((one) => keptBy(one, by)), () => false);
}

/** The claim that marked `taking` waits for the computer's pause to end: said on its row, so a later claim may take it
 *  over. The row as it reads after; `taking` itself where it could not be said. */
export async function waitingKept(settings: Pick<KeptSettings, "replaceIf">, runId: string, taking: Kept, claim?: Claim): Promise<Kept> {
  if (taking.taker === undefined) return taking;
  const waiting = rowOf({ ...taking, taker: { ...taking.taker, waiting: true } });
  return (await settings.replaceIf(keptKeyOf(runId), taking, waiting, claim)) ? waiting : taking;
}

/** Whether `runId`'s row still reads `row`, as this claim wrote it: asked before a stopped claim sends the computer
 *  anything. False also where it can't be read, since a later claim may have the computer by then (takenOver). */
export async function stillKept(settings: Pick<KeptSettings, "get">, runId: string, row: Kept): Promise<boolean> {
  return settings.get(keptKeyOf(runId)).then((was) => JSON.stringify(was) === JSON.stringify(row), () => false);
}

/** That pause ended: the row marked taking again, under `claim`, before the computer is sent anything. This write and a
 *  later claim's (takeKept) are compared with the same row, so one of them wins. The row as marked, or undefined when it
 *  is no longer this claim's. */
export async function wakingKept(settings: Pick<KeptSettings, "replaceIf">, runId: string, taking: Kept, claim?: Claim): Promise<Kept | undefined> {
  if (taking.taker === undefined) return taking;
  const { waiting: _, ...taker } = taking.taker;
  const waking = rowOf({ ...taking, taker });
  const key = keptKeyOf(runId);
  // Either text is this claim's: the mark that said it waits may have landed though its answer was lost.
  return tried(async () => ((await settings.replaceIf(key, rowOf({ ...taking, taker: { ...taker, waiting: true } }), waking, claim)) || (await settings.replaceIf(key, waking, waking, claim)) ? waking : undefined));
}

/** takeKept for a computer its runner handed over (Kept.from): the row marked taking and the machine's token moved to
 *  the claiming runner, both or neither (MintedTokens.move). The row as marked, naming that runner; undefined when either had
 *  changed. */
export async function takeHandedOver(handover: Pick<DialHandover, "holder" | "take">, runId: string, kept: Kept, claim: Claim): Promise<Kept | undefined> {
  if (kept.from === undefined) return undefined;
  const taking = rowOf(keptEvents.take({ ...kept, from: handover.holder }, claim.epoch));
  return (await handover.take({ key: keptKeyOf(runId), was: rowOf(kept), value: taking, machine: kept.name, from: kept.from }, claim)) ? taking : undefined;
}

/** The claim that marked `taking` (takeKept) was cut before it reached its machine: the mark taken off, only while the
 *  row still reads so, so the run's next claim takes the machine back. Under `claim` (the store's fence): a claim that
 *  lost the run leaves the row marked, since the next claim may have read it so and gone on on a new machine, and the old
 *  one then ends at its time. `until`: the row's own end, put back where takeKept moved it. */
export async function untakeKept(settings: Pick<KeptSettings, "replaceIf">, runId: string, taking: Kept, claim: Claim | undefined, until: number = taking.until): Promise<boolean> {
  return tried(() => settings.replaceIf(keptKeyOf(runId), taking, rowOf({ ...taking, until, taking: undefined } as unknown as Kept), claim));
}

/** How long a claim may take to save a kept computer's folder whole before the row's end: far more than a large folder
 *  needs, since the computer may hold the only copy. Counted again every SAVE_STAMP_MS while the copy gets further, so no
 *  folder is too large for it, and a claim whose runner is gone leaves no more than this. */
export const SAVE_KEPT_MS = 60 * 60_000;
export const SAVE_STAMP_MS = 5 * 60_000;

/** The claim that marked `taking` (takeKept) reached its machine, and saves the run's folder out of it before it uses it:
 *  the row stays, saying so, until that is done (keptTaken). So a claim cut meanwhile, or its runner gone, leaves the
 *  machine to the run's next claim. The row as marked, under `claim`; undefined when it changed since, as keptTaken's false. */
export async function savingKept(settings: Pick<KeptSettings, "replaceIf">, runId: string, taking: Kept, until: number, claim?: Claim, by?: KeptHolder): Promise<Kept | undefined> {
  const saving = rowOf({ ...taking, until: Math.max(taking.until, until), taker: { ...(by === undefined ? {} : { by }), until: ownUntil(taking), saving: true } });
  return tried(async () => ((await settings.replaceIf(keptKeyOf(runId), taking, saving, claim)) || (await settings.replaceIf(keptKeyOf(runId), saving, saving, claim)) ? saving : undefined));
}

/** Whether the computer of `row`, a keep this claim wrote, is still this claim's to let go: the row taken off, or its end
 *  begun already. False where a later claim has it (taking it back, or its row taken off by it), and where the row can't
 *  be read: its machine is not deleted then, and ends with that claim or at the row's time. */
export async function keepWithdrawn(settings: Pick<KeptSettings, "get" | "removeIf">, runId: string, row: Kept): Promise<boolean> {
  try {
    if (await tried(() => dropKept(settings, runId, row))) return true;
    const now = keptOf(await settings.get(keptKeyOf(runId)));
    return now?.provider === row.provider && now.id === row.id && (now.ending === true || now.ended === true);
  } catch {
    return false;
  }
}

/** `row`, a keep this claim wrote, with another end: as written, or `row` itself where it changed since. */
export async function restampKept(settings: Pick<KeptSettings, "replaceIf">, runId: string, row: Kept, until: number, claim?: Claim): Promise<Kept> {
  const next = rowOf({ ...row, until });
  // Either text is this claim's: the new end may have landed though its answer was lost.
  return tried(async () => ((await settings.replaceIf(keptKeyOf(runId), row, next, claim)) || (await settings.replaceIf(keptKeyOf(runId), next, next, claim)) ? next : row));
}

/** The claim that marked `taking` (takeKept) reached its machine: the row taken off, only while it still reads so. True
 *  when the machine is the claim's; false when the row changed since (its end began at its time, a park or a stop marked
 *  it ending), and the claim must not use it. A write the store fails is tried again; past GIVE_BACK_TRIES it throws. */
export async function keptTaken(settings: Pick<KeptSettings, "removeIf">, runId: string, taking: Kept): Promise<boolean> {
  return tried(() => settings.removeIf(keptKeyOf(runId), taking));
}

/** The claim that marked `taking` (takeKept) goes on without its machine (it could not reach it, or could not say it
 *  holds it): the row turned ending, whoever kept it and whether that runner is there or not, so no claim takes that
 *  machine back as the run's (nor does the claim rule pin the run to it). Its runner's end at its time (endKept, which
 *  finishes a row its park wrote that reads ending) or its janitor's next pass deletes it; once it is gone, or where any
 *  runner reaches it, any janitor's pass does. Where the claim's own launch deletes it (its provider lists it: an
 *  attach it refused, a Docker engine both runners share), that delete marks the row ended (finishedKept,
 *  computer-for-claim.ts keptDeletes), and the run's end removes it. A row this claim took the mark off (it reached the machine, then failed
 *  before it could use it) is put back so, only while the key has none; with `tookOff` false (this claim never took it
 *  off), a key that has none is left so: a later claim took the row over, and has the machine. A write the store fails is tried again. True when
 *  the row reads ending (or ended) after; false when it does not (the store failed every try, and the row is left marked
 *  taking, which is ended at its time all the same). */
export async function restoreKept(settings: Pick<KeptSettings, "get" | "putIfAbsent" | "replaceIf">, runId: string, taking: Kept, tookOff = true): Promise<boolean> {
  const key = keptKeyOf(runId);
  const ending = rowOf(taking, "ending");
  try {
    return await tried(async () => {
      if (await settings.replaceIf(key, taking, ending)) return true;
      // No row: this claim took the mark off (keptTaken) and then could not go on with the machine. Put back so.
      const was = await settings.get(key);
      if (was === undefined && !tookOff) return false;
      const now = keptOf(was === undefined ? await settings.putIfAbsent(key, ending) : was);
      return keptEvents.restored(now, sameKeep(now, taking));
    });
  } catch {
    return false;
  }
}

/** Ends a kept computer at its time: its row marked ending, only while it still reads `kept`, or `kept` marked taking by
 *  a claim (one that is reaching it, or could not write what came of that: its time is over all the same, and the claim
 *  never uses it once the mark is gone, keptTaken), whatever a later build wrote on it that this one can't read, then
 *  `end` (its delete), then the row marked ended. A row that reads ended by now is done, and a claim that took it since
 *  (the row gone) or a park that wrote another has it. A row already ending (a process that died mid-way, a
 *  delete that failed, a claim that gave it back, a park that kept nothing else or a stop: restoreKept, keepKept,
 *  endingKept) is deleted again. A delete that fails leaves the row ending, for the janitor's next pass, and throws its
 *  words. With `claim` (a claim letting the computer go before its time) every mark of the row as ending is made under
 *  it, so one that lost the run is refused (Fenced, thrown) and deletes nothing. `untouched` (a reclaim changing
 *  regions): only a row no claim is taking or ending. True when this call ended it. */
export async function endKept(settings: Pick<KeptSettings, "get" | "replaceIf">, runId: string, kept: Kept, end: () => Promise<void>, claim?: Claim, untouched = false): Promise<boolean> {
  const key = keptKeyOf(runId);
  const ending = rowOf(kept, "ending");
  if (untouched && (kept.ending || kept.ended || kept.taking !== undefined)) return false;
  // A row already ending is written over itself by a claim: its fence, before the delete.
  if ((!kept.ending || claim) && !(await settings.replaceIf(key, rowOf(kept), ending, claim))) {
    if (untouched) return false;
    const was = await settings.get(key);
    const now = keptOf(was);
    if (JSON.stringify(was) !== JSON.stringify(ending) && !(!now?.ended && sameKeep(now, kept) && (await settings.replaceIf(key, was, ending, claim)))) return false;
  }
  await end();
  return settings.replaceIf(key, ending, rowOf(kept, "ended"));
}

/** Marks `runId`'s kept row ended once a delete that marked it ending (a run's end, a janitor's provider sweep: the
 *  `kept` of KeptEnding's `marked`) took its machine: only while the row still reads that ending row, so a row changed
 *  since is left. A row left ending refuses every later park of the run (keepKept) until a janitor's pass ends it, so a
 *  follow-up to a stopped run would keep nothing; ended, the next park writes over it. The delete's caller says only
 *  where its provider answered ok for that very machine, so a machine its list never showed (another runner's engine)
 *  keeps its row ending for its keeper to end. A row whose machine held the run's folder on Archil, its credential's
 *  disk named (Kept.disk), is marked ended only once `revokeMount` removed that credential: an ended row is one no
 *  janitor pass removes a credential for, so one marked ended first would leave it valid for its ttl with no machine.
 *  Without `revokeMount`, or with one that throws, the row is left ending, and the janitor's kept pass (sweepKept)
 *  removes the credential and ends it. Never throws: a row left ending is still ended at its time. */
export async function finishedKept(settings: Pick<KeptSettings, "replaceIf">, runId: string, kept: Kept, revokeMount?: KeptMountRevoke): Promise<boolean> {
  if (keptEvents.finish(kept) === "revoke") {
    if (!revokeMount) return false;
    try {
      await revokeMount(runId, kept);
    } catch {
      return false;
    }
  }
  return settings.replaceIf(keptKeyOf(runId), rowOf(kept, "ending"), rowOf(kept, "ended")).catch(() => false);
}

/** Removes `runId`'s kept row at the run's end (run-end-computers.ts: the claim at `epoch` ended the run), after its
 *  deletes answered or its bound passed: one read of the row, then a remove only while it still reads as read. Removed
 *  only where it reads ended (its machine gone: this end's delete marked it so, finishedKept, or its keeper's end at its
 *  time or a janitor's pass did before) and was kept at or before `epoch`. Whoever ended it, the run is final, so no
 *  resume of this run is left to read it and say why its computer is new; removed, a follow-up that queues the run again
 *  reads no keep and never says that lapse. A row that reads ending (a delete not done or not proven), none, and a later
 *  claim's keep are left. True when removed; false when left, or when the read or the remove failed. Never throws. */
export async function forgetEnded(settings: Pick<KeptSettings, "get" | "removeIf">, runId: string, epoch: number, startedAt: number): Promise<boolean> {
  try {
    const was = await settings.get(keptKeyOf(runId));
    const kept = keptOf(was);
    if (!keptEvents.forget(kept, epoch, startedAt)) return false;
    return await settings.removeIf(keptKeyOf(runId), was);
  } catch {
    return false;
  }
}

/** Removes run `runId`'s Archil mount credentials of `kept`'s claim epoch and earlier, by their names, on the disk its
 *  row names (computer-janitor.ts keptMountRevoke): what every end of a row kept on Archil asks before it marks the row
 *  ended (sweepKept, finishedKept). Throws where the remove failed. `signal`: aborted to cut its calls to Archil (the
 *  janitor's bound passed). */
export type KeptMountRevoke = (runId: string, kept: Kept, signal?: AbortSignal) => Promise<void>;

/** What the janitor's pass over the kept computers did: the names it ended, the failures in words, and the earliest
 *  time still ahead (its next wake), if any. */
export type KeptSweep = { readonly ended: readonly string[]; readonly failed: readonly string[]; readonly next?: number };

/**
 * The janitor's pass over every kept row: one whose run is final in the store, or no longer there, has its computer
 * deleted (unless its time already ended it) and the row removed; one past its time, or left ending, is ended (endKept),
 * each delete bounded by `deleteMs` (KEPT_DELETE_MS), and one on Archil has its mount credentials removed (`revokeMount`).
 * The rest are left, the earliest of their times answered as `next`.
 * `providerOf`: the provider a row names, made with this server's keys, or undefined when this server can't make it (its
 * keys gone): that row is left and said. A row pinned to a runner other than this one (`self`) that is still there under
 * the row's incarnation (`runners`, seen within RUNNER_STALE_MS) is left whatever its time or its run: only that
 * runner's engine or hub has its machine, so a delete from here would find nothing, mark it ended and leak the machine.
 * That runner's own timer, or its janitor, ends it; once it is gone the row is ended here as any other. Never throws.
 */
export async function sweepKept(deps: {
  readonly settings: KeptSettings;
  readonly runs: Pick<Store["runs"], "get"> & Partial<Pick<Store["runs"], "folderSavedAfterEnd">>;
  /** Now on the store's clock, the one each row's `until` is stamped on (Kept.until). */
  readonly now: number;
  readonly providerOf: (id: string, region?: string) => Promise<ComputerProvider | undefined>;
  readonly deleteMs?: number;
  /** Told of the end of each kept for files its run's last save left (unsavedKeepOver). */
  readonly log?: (line: string) => void;
  /** The one run whose row is read, as a run's end asks (run-end-computers.ts). Absent: every row. */
  readonly only?: string;
  /** Told of each kept computer whose delete answered ok, by its provider and id (its interval's end,
   *  computer-intervals.ts). Never throws. */
  readonly deleted?: (provider: string, id: string) => Promise<void>;
  /** The runners there now (Runners.live): a row pinned to one of them, not `self`, is left. Absent: none is read, and
   *  every row is swept as before. */
  readonly runners?: Pick<Runners, "live">;
  /** The runner this sweep runs in (its name and presence incarnation): the rows pinned to it are its own to end. */
  readonly self?: KeptHolder;
  /** Removes run `runId`'s Archil mount credentials of the row's claim epoch and earlier, by their names: asked after
   *  the delete of a row whose computer held the run's folder on Archil, one that failed too, within a bound of its
   *  own. No claim removes that credential once the janitor ends the row (a stop takes no row; a resume that starts no
   *  computer never reads it).
   *  One that throws leaves the row ending, for the next pass. Handed a signal aborted once that bound passes, cutting its
   *  calls to Archil. */
  readonly revokeMount?: KeptMountRevoke;
}): Promise<KeptSweep> {
  const ended: string[] = [];
  const failed: string[] = [];
  let next: number | undefined;
  let rows: Awaited<ReturnType<KeptSettings["all"]>>;
  try {
    rows = await deps.settings.all({ prefix: deps.only === undefined ? KEPT_PREFIX : keptKeyOf(deps.only) });
  } catch (error) {
    return { ended, failed: [`the kept computers could not be read: ${words(error)}`] };
  }
  // The runners there now, read once for the pass, only where a row is pinned to another runner (heldElsewhere).
  const othersThere = heldElsewhere(deps);
  for (const row of rows) {
    const runId = row.key.slice(KEPT_PREFIX.length);
    const kept = keptOf(row.value);
    try {
      if (!kept) {
        await deps.settings.removeIf(row.key, row.value);
        continue;
      }
      const run = await deps.runs.get(runId);
      if (kept.mountSave && !kept.ended) {
        const { sweepMounted } = await import("./kept-save.js");
        const result = await sweepMounted(deps, runId, kept, run);
        if (result === "not_confirmed") continue;
        if (result === "ended") ended.push(kept.name);
        else if (typeof result === "number") next = Math.min(next ?? result, result);
        else failed.push(kept.name + ": " + result);
        continue;
      }
      const stay = await keptPastEnd(deps.settings, run, runId, kept, deps.now);
      const over = !run || run.purgedAt != null || ((FINAL_STATES as readonly string[]).includes(run.state) && !stay.until);
      const until = stay.until || kept.until;
      const unsaved = await unsavedNoteOf(deps.settings, run, runId, kept);
      if (unsaved && (kept.ending || kept.ended || deps.now >= kept.until || (stay.until && !stay.files))) {
        // Even an unreachable provider must not extend the lifetime of the sealed launch.
        const value = await deps.settings.get(unsaved) as Partial<UnsavedNote> | undefined;
        if (value?.sealed !== undefined && value.id === kept.id && value.epoch === kept.epoch) {
          const { sealed, ...rest } = value;
          await deps.settings.replaceIf(unsaved, value, rest);
        }
      }
      if (kept.ended) {
        if (unsaved) await dropUnsaved(deps.settings, runId, unsaved, kept);
        if (over && (await deps.settings.removeIf(row.key, kept))) await deps.settings.remove(capKeepKeyOf(runId));
        continue;
      }
      if (await othersThere(kept)) {
        // Its runner's own: woken again at its time while that is ahead, by then that runner may be gone.
        if (!kept.ending && deps.now < until) next = Math.min(next ?? until, until);
        continue;
      }
      if (!over && !kept.ending && deps.now < until) {
        next = Math.min(next ?? until, until);
        continue;
      }
      const provider = await deps.providerOf(kept.provider, kept.region);
      if (!provider) {
        failed.push(`${kept.name} of run ${runId}: this server can't reach ${kept.provider} to end it`);
        continue;
      }
      const deleteMs = deps.deleteMs ?? KEPT_DELETE_MS;
      const deleted = await endKept(deps.settings, runId, kept, () => endedOrRevoked(
        () => bounded(deleteMs, (async () => {
          if (await deleteKept(provider, kept)) await deps.deleted?.(kept.provider, kept.id);
        })()),
        async () => {
          if (kept.folder !== "archil") return;
          const cut = new AbortController();
          await bounded(deleteMs, Promise.resolve(deps.revokeMount?.(runId, kept, cut.signal))).finally(() => cut.abort(new Error("the janitor's bound on the remove passed")));
        },
      ));
      if (deleted) ended.push(kept.name);
      if (deleted && unsaved !== undefined) {
        deps.log?.(unsavedKeepOver(runId, kept, "gone", { since: await unsavedSince(deps.settings, unsaved, kept), now: deps.now }));
        await dropUnsaved(deps.settings, runId, unsaved, kept);
      }
      if (deleted && over && !(unsaved && kept.ending && run && run.purgedAt == null && deps.now < kept.until) && (await deps.settings.removeIf(row.key, rowOf(kept, "ended")))) await deps.settings.remove(capKeepKeyOf(runId));
    } catch (error) {
      failed.push(`${kept?.name ?? row.key} of run ${runId}: ${words(error)}`);
    }
  }
  return { ended, failed, ...(next === undefined ? {} : { next }) };
}

/** Deletes the kept computer through its provider; one already gone (its run's end let it go, run-end-computers.ts, or
 *  its vendor ended it) is as good as deleted. Throws the provider's words on any other failure. True when the
 *  provider's delete answered ok, the one answer that proves its end now (its interval's, computer-intervals.ts); false
 *  for one already gone, whose end is not known. */
export async function deleteKept(provider: Pick<ComputerProvider, "release">, kept: Pick<Kept, "id" | "name">): Promise<boolean> {
  const released = await provider.release({ id: kept.id, name: kept.name }, "delete");
  if (!released.ok && released.error.code !== "not_found" && released.error.code !== "gone") throw new Error(released.error.message);
  return released.ok;
}

/** `provider`, told the daemon version the server recorded putting in the computer `id` (Kept.daemon): its attach and
 *  connect of that computer expect exactly that version. Every other computer is held to the provider's own. */
export function recordedDaemon(provider: ComputerProvider, id: string, daemonVersion: string | undefined): ComputerProvider {
  if (daemonVersion === undefined) return provider;
  const attach: ComputerProvider["attach"] = (target, context) => provider.attach(target, "id" in target && target.id === id ? { ...context, daemonVersion } : context);
  const connect: ComputerProvider["connect"] = (ref, context) => provider.connect(ref, ref.id === id ? { ...context, daemonVersion } : context);
  return new Proxy(provider, {
    get(target, name) {
      if (name === "attach") return attach;
      if (name === "connect") return connect;
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A kept computer's delete, then its mount credential's remove. The credential ends with the keep, whether or not the
 *  delete worked: the row reads ending by now, so no claim takes the computer back. Throws the delete's failure first, so
 *  the row stays ending for the next pass. */
export async function endedOrRevoked(end: () => Promise<void>, revoke: () => Promise<void>): Promise<void> {
  const [failed] = await end().then(() => [], (error: unknown) => [{ error }]);
  try {
    await revoke();
  } catch (error) {
    if (!failed) throw error;
  }
  if (failed) throw failed.error;
}

/** `work`, or its timeout in words after `ms`, or `signal`'s abort, whichever is first: a delete that hangs is left to
 *  finish on its own. */
export async function bounded(ms: number, work: Promise<void>, signal?: AbortSignal): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  let stopped: (() => void) | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`its delete did not answer within ${ms / 1000} s; the next pass tries again`)), ms);
    stopped = () => reject(new Error("its delete was left at the run's stop; the next pass tries again"));
    if (signal?.aborted) stopped();
    else signal?.addEventListener("abort", stopped, { once: true });
  });
  try {
    await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
    if (stopped) signal?.removeEventListener("abort", stopped);
  }
}

const words = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A folder is mounted again once the computer kept for it has ended. */
export async function mountedKeeps(settings: Pick<KeptSettings, "all">, disk: string, path: string) {
  const rows = await settings.all({ prefix: KEPT_PREFIX });
  return rows.flatMap(({ key, value }) => {
    const kept = keptOf(value);
    return kept && !kept.ended && kept.disk === disk && kept.mountSave && intersect(path, kept.mountSave.path)
      ? [{ runId: key.slice(KEPT_PREFIX.length), kept }] : [];
  });
}
export const KEPT_FILE_WORDS = "You can change this file once the run continues or its computer is no longer kept.";
export async function requireFreeFolder(settings: Pick<KeptSettings, "all">, disk: string, path: string) {
  if ((await mountedKeeps(settings, disk, path)).length) throw new ApiError("home_busy", KEPT_FILE_WORDS);
}
export const intersect = (a: string, b: string) => !a || !b || a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
export const activeMount = (agent: string) => "computer_mounted:" + agent + ":";
const warningKey = (run: string) => "computer_mount_warning:" + run;
export async function warnOverlap(settings: Pick<KeptSettings, "put">, run: string, started: number, own: boolean) {
  await settings.put(warningKey(run), { started, own });
}
export async function mountWarning(settings: Pick<KeptSettings, "get">, run: Pick<RunRow, "id" | "startedAt">) {
  const warning = await settings.get(warningKey(run.id)) as { started: number; own: boolean } | undefined;
  if (warning && warning.started === run.startedAt) return warning.own
    ? "Files this run saved late may have replaced newer ones of the same name."
    : "Files another run of this agent saved late may have replaced newer ones of the same name.";
}
