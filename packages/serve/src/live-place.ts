// Where a person is while the agent works: begun by their own answer to a question that asked for it (device-kinds `live`),
// sent by their device, read by the one run that asked. One row in the store's settings holds the newest point alone, so
// every server on the store reads the same. It goes when the agent is done, in that commit (TURN_OVER, store/), an hour
// after the answer, a quarter of an hour after the last point, when the person ends it, and with words from anybody else,
// in the write that keeps them for the run (endLiveOfOther, store/): nobody can ask an agent where another person is. Nor
// does it begin while such words wait to be read (waitsOfOther).
// Nothing brings it back but another answer. No number of a place is in any word made here but the tool's.
import { setTimeout as sleep } from "node:timers/promises";
import { offersLive } from "./device-answers.js";
import { type Given, kindSpec } from "./device-kinds/index.js";
import { ago, isExact, OLD_MS, ONE_PLACE, SHARED, WAIT_MOST_S, withinOf } from "./device-kinds/location.js";
import { ApiError, invalid, type InputIssue } from "./errors.js";
import { type Ended, liveByKey, liveKey, liveOverKey } from "./store/live-place-keys.js";
import { readLaunchBody } from "./run-launch.js";
import type { RunMoment } from "./run-view.js";
import type { Store } from "./store/index.js";
import { type Command, FINAL_STATES } from "./store/index.js";

const LONGEST_MS = 60 * 60_000;
const SILENT_MS = 15 * 60_000;
/** The least between two points: a device sends one every fifteen seconds at most. */
const APART_MS = 5_000;
/** How often each server looks for rows whose time is over, or whose run ended with no commit of a turn. */
const SWEEP_MS = 60_000;
/** The longest one point being taken holds back others of its sharer: a read of the run that hangs is waited for no longer. */
const TAKING_MS = 15_000;

/** `by`: the caller who gave the answer. `since`: when. `heard`: the last point's arrival, `put` the last one sent after
 *  the answer, `received` the kept one's: `since` as long as that is the answer's own. All by this server's clock but the
 *  point's own `at`. */
type Live = { by: string; exact: boolean; since: number; heard: number; put?: number; point: Given; received: number };
type Settings = Pick<Store, "settings">;
/** `ended_by`: why it is over, told to whoever shared one. */
export type Sharing = { readonly sharing: "on" | "held" } | { readonly sharing: "over"; readonly ended_by: Ended };

const timeOver = (live: Live, now: number): Ended | undefined => (now >= live.since + LONGEST_MS ? "hour" : now >= live.heard + SILENT_MS ? "other" : undefined);
const end = ({ settings }: Settings, runId: string, was: unknown, why: Ended): Promise<boolean> => settings.removeIf(liveKey(runId), was, { key: liveOverKey(runId), value: why });
const read = async ({ settings }: Settings, runId: string): Promise<Live | undefined> => (await settings.get(liveKey(runId))) as Live | undefined;
const sharers = async ({ settings }: Settings, runId: string): Promise<string[]> => ((await settings.get(liveByKey(runId))) as string[] | undefined) ?? [];

/** Whether run `id` was started with a tool that reads a place as it changes. */
export const takesLive = async (store: Pick<Store, "runs">, id: string): Promise<boolean> => offersLive(readLaunchBody((await store.runs.launch(id)).body));

/** The rows with which the answer that gave `given` begins it for run `runId`, written by the message's own commit
 *  (CommandWrite.settings): no answer that is refused leaves one. That write is refused too once another message came since
 *  the question was read, so of two answers at once one begins it and the sharers read here are all there are. */
export async function liveRows(store: Settings, runId: string, by: string, given: Given, now: number): Promise<Record<string, unknown>> {
  const { live: _, ...point } = given;
  const known = await sharers(store, runId);
  const live: Live = { by, exact: isExact(point), since: now, heard: now, point, received: now };
  return { [liveKey(runId)]: live, [liveByKey(runId)]: known.includes(by) ? known : [...known, by], [liveOverKey(runId)]: undefined };
}

const tooSoon = (wait: number): ApiError => {
  const seconds = Math.ceil(wait / 1000);
  return new ApiError("rate_limited", `Points come too fast: send the next in ${seconds} s.`, { retry_after_ms: wait }, { "retry-after": String(seconds) });
};

/** Refuses a point that is not as fine as it should be, or that came too soon after the last. */
function checkPoint(was: Live, body: Given, now: number): void {
  const wrong = kindSpec("location").check(body, was.exact ? { exact: true } : {});
  if (wrong) throw invalid([{ field: wrong.field || "body", reason: wrong.reason, message: "Send latitude, longitude, accuracy_m and at, as fine as the person's answer was." } as InputIssue]);
  const wait = (was.put ?? -Infinity) + APART_MS - now;
  if (wait > 0) throw tooSoon(wait);
}

/** What anybody gets who shares nothing with the run now and never did: the answer for a run there is none of. */
async function requireSharer(store: Settings, run: Pick<RunMoment, "id">, by: string | undefined): Promise<string> {
  if (by === undefined || !(await sharers(store, run.id)).includes(by)) throw new ApiError("not_found", `no run ${run.id}`);
  return by;
}

/** What one who shared before is told once the row (`was`) is gone or another person's: why theirs ended is not told then. */
async function overFor(store: Settings, runId: string, was: Live | undefined): Promise<Sharing> {
  if (was) return { sharing: "over", ended_by: "message" };
  return { sharing: "over", ended_by: (await sharers(store, runId)).length > 1 ? "other" : (((await store.settings.get(liveOverKey(runId))) as Ended | undefined) ?? "other") };
}

/** The newest point of `by`'s device for `run`, and whether it is still wanted. */
export async function putLive(store: Settings, run: RunMoment, by: string | undefined, body: Given, now: number): Promise<Sharing> {
  const caller = await requireSharer(store, run, by);
  for (;;) {
    const was = await read(store, run.id);
    if (was?.by !== caller) return overFor(store, run.id, was);
    const why = run.terminal || run.heldIdle ? "done" : run.paused ? "other" : timeOver(was, now);
    if (why) {
      if (await end(store, run.id, was, why)) return { sharing: "over", ended_by: why };
      continue;
    }
    checkPoint(was, body, now);
    const held = run.waitsOnPerson || run.awaitingAnswer || run.waitingApprovalId !== undefined;
    const newer = Date.parse(body.at as string) - Date.parse(was.point.at as string);
    // One older than the kept one says nothing of now. The kept one sent again is no new place, but the device is still there.
    const next = { ...was, put: now, ...(held || newer >= 0 ? { heard: now } : {}), ...(!held && newer > 0 ? { point: body, received: now } : {}) };
    if (await store.settings.replaceIf(liveKey(run.id), was, next)) return { sharing: held ? "held" : "on" };
  }
}

/** The points being taken on this server, by run and sharer: each reads its run whole, so one at a time does. */
const taking = new WeakMap<Settings, Map<string, object>>();

/** putLive for a request, with run `runId` read whole (`whole`) only for a point that may be taken: whoever does not share,
 *  a sharing that is over and a point that is refused are answered from the place's own rows. That it is over is told before
 *  a point is refused, however soon it came: where the run's row, as the request read it, says that its work is done
 *  (`ended`), it is read once more after the place's. `sees`: whether the caller's credential reaches the run at all. Which
 *  point is kept is the store's to say (putLive), whichever server takes it. */
export async function sendLive(store: Settings & Pick<Store, "runs">, runId: string, { sees, whole, ended }: { sees(): Promise<boolean>; whole(): Promise<RunMoment>; ended: boolean }, by: string | undefined, body: Given, now: () => number): Promise<Sharing> {
  const caller = (await sees()) ? by : undefined;
  let was = await read(store, runId);
  for (; ; was = await read(store, runId)) {
    if (caller === undefined || was?.by !== caller) {
      await requireSharer(store, { id: runId }, caller);
      return overFor(store, runId, was);
    }
    const time = timeOver(was, now());
    if (!time && !ended) break;
    const state = (await store.runs.get(runId))?.state;
    const why = (FINAL_STATES as readonly string[]).includes(state ?? "") ? "done" : time;
    if (!why) break;
    if (await end(store, runId, was, why)) return { sharing: "over", ended_by: why };
  }
  checkPoint(was, body, now());
  let here = taking.get(store);
  if (!here) taking.set(store, (here = new Map()));
  const [key, mine] = [`${runId} ${caller}`, {}];
  if (here.has(key)) throw tooSoon(APART_MS);
  here.set(key, mine);
  const done = () => void (here.get(key) === mine && here.delete(key));
  const timer = setTimeout(done, TAKING_MS).unref();
  try {
    // One taken since the row was read is in it now.
    const latest = await read(store, runId);
    if (latest?.by === caller) checkPoint(latest, body, now());
    return await putLive(store, await whole(), caller, body, now());
  } finally {
    clearTimeout(timer);
    done();
  }
}

/** The person ends it. Nothing here waits for a point being taken: that one finds the sharing over. */
export async function endLive(store: Settings, run: Pick<RunMoment, "id">, by: string | undefined): Promise<void> {
  const caller = await requireSharer(store, run, by);
  for (let was = await read(store, run.id); was?.by === caller; was = await read(store, run.id)) if (await end(store, run.id, was, "stop")) return;
}

/** Ends run `runId`'s sharing on a runner where nobody can read it (it is not told that its server offers that). */
export async function endUnread(store: Settings, runId: string): Promise<void> {
  for (let was = await read(store, runId); was && !(await end(store, runId, was, "other")); was = await read(store, runId));
}

/** `command` as a runner hands it to run `runId` there: an answer that shares gives its one place, and the sharing ends as it is
 *  taken. */
export async function asOnePlace(store: Settings, runId: string, command: Command): Promise<Command> {
  const body = command.body as { text?: unknown; answers?: unknown } | null;
  if (command.kind !== "steer" || !Array.isArray(body?.answers) || !body.answers.some((one) => one?.given?.live)) return command;
  await endUnread(store, runId);
  return { ...command, body: { ...body, ...(typeof body.text === "string" ? { text: body.text.replaceAll(SHARED, ONE_PLACE) } : {}) } };
}

/** Words of `by` that the run's model reads and no command keeps (a terminal's `!command`): anybody's but the sharer's end
 *  it (Store.wroteBeside). `unread`: its record goes to the model now, so no other person's sharing begins before its next message. */
export async function otherWrote(store: Pick<Store, "runs" | "wroteBeside">, runId: string, by: string | undefined, unread = false): Promise<void> {
  if (await takesLive(store, runId)) await store.wroteBeside(runId, by, unread);
}

/** What the agent of run `runId` reads. A place is as old as its own time says, never younger than its arrival does. One
 *  that was old when the answer gave it is their last known place, until a new one has come. `off`: the server does not
 *  offer this any more, or this runner is not told that it does, so what is still kept is read by nobody. */
export async function liveWords(store: Settings, runId: string, now: number, off = false): Promise<string> {
  return wordsOf(store, runId, off ? undefined : await read(store, runId), now);
}

async function wordsOf(store: Settings, runId: string, live: Live | undefined, now: number): Promise<string> {
  if (!live || timeOver(live, now)) {
    return `${(await sharers(store, runId)).length ? "The person no longer shares where they are" : "The person does not share where they are"}, so their place now is not known. Go on without it, or ask for it again with ask_person if your answer needs it. Don't tell anybody else a place you read before.`;
  }
  const at = Date.parse(live.point.at as string);
  const age = now - Math.min(at, live.received);
  const place = kindSpec("location").line(live.point, {});
  if (live.received === live.since && live.since - at > OLD_MS) return `Their last known place, from ${ago(age)}; no new one has come since they began to share, so they may be elsewhere now. ${place}`;
  return age > OLD_MS ? `This is old: it is from ${ago(age)} and nothing newer has come, so they may be elsewhere now. ${place}` : `The newest, from ${ago(age)}: ${place}`;
}

/** What a call that waits asks for (live-place-tool.ts), either alone or both; with neither it does not wait. */
export type LiveAsk = { readonly moved_m?: unknown; readonly wait_s?: unknown };
/** The place one claim's agent counts a move from, in its runner's memory alone: a runner after it begins anew. `of`: which
 *  sharing that is of. `told`: the last message a wait came back for. */
export type StartingPlace = { of?: string; point?: Given; told?: number };

/** Less is no move, whatever was asked for: a phone may call a place exact to the metre, and one that stands still would end every wait. */
const MOVE_LEAST_M = 1;
const amount = (value: unknown, most: number): number | undefined => (typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(value, 0), most) : undefined);
/** The metres between two places. */
function metres(a: Given, b: Given): number {
  const [lat1, lon1, lat2, lon2] = [a.latitude, a.longitude, b.latitude, b.longitude].map((one) => ((one as number) * Math.PI) / 180) as [number, number, number, number];
  const half = Math.sin((lat2 - lat1) / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(half)));
}

/** liveWords, held back until the person is `ask.moved_m` metres from the starting place (`last`), or until `ask.wait_s`
 *  seconds are over; what ended the wait is said first. Each place told is the next starting place, but for one told by a
 *  call with `moved_m` before they were that far: so the steps of somebody slow add up. A move counts only once it is at
 *  least what either place is uncertain by. At once, as liveWords: where nothing is asked for, where the agent has read no
 *  place of this sharing yet, and where it is over or not offered (`off`). It comes back early when the sharing ends or a
 *  message comes, for the agent reads one only after its call, and throws once `signal` is aborted. Between two looks it
 *  holds nothing of the store. */
export async function waitLive(store: Settings & Pick<Store, "commands">, runId: string, ask: LiveAsk, last: StartingPlace, { off = () => false, signal, now = Date.now, lookMs = APART_MS }: { off?: () => boolean; signal?: AbortSignal; now?: () => number; lookMs?: number } = {}): Promise<string> {
  const [moved, seconds] = [amount(ask.moved_m, Infinity), amount(ask.wait_s, WAIT_MOST_S)];
  const waits = moved !== undefined || seconds !== undefined;
  const until = now() + (seconds ?? WAIT_MOST_S) * 1000;
  // Of two calls at once each counts from the place that stood as it began: the same move, or message, answers both.
  const from = { ...last };
  // The newest command the wait began with: of those only a message not read yet counts, and each once; of later ones any.
  let seen: number | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const rows = waits ? await store.commands(runId, seen ?? from.told ?? 0) : [];
    const message = rows.findLast((row) => row.kind === "steer" && row.refused === null && (seen !== undefined || row.takenAt === null));
    seen = rows.at(-1)?.id ?? seen ?? from.told ?? 0;
    if (message) last.told = message.id;
    const wrote = message ? "A message has come for you: go by that before you wait again. " : "";
    const live = off() ? undefined : await read(store, runId);
    if (!live || timeOver(live, now())) {
      delete last.point;
      return wrote + (await wordsOf(store, runId, undefined, now()));
    }
    const of = `${live.by} ${live.since}`;
    const far = from.of === of && from.point ? metres(from.point, live.point) : undefined;
    const there = far !== undefined && moved !== undefined && far >= Math.max(moved, MOVE_LEAST_M, withinOf(from.point!), withinOf(live.point));
    const why = far === undefined || wrote || !waits ? wrote
      : there ? `They have moved: about ${Math.round(far)} m from the starting place, and counting starts again from here. `
      : now() < until ? undefined
      : moved === undefined ? "The time is over. " : "The time ran out: they are not that far from the starting place yet, as far as can be told. ";
    if (why !== undefined) {
      if (far === undefined || moved === undefined || (there && !wrote)) [last.of, last.point] = [of, live.point];
      return why + (await wordsOf(store, runId, live, now()));
    }
    await sleep(Math.min(until - now(), lookMs), undefined, signal ? { signal } : {});
  }
}

/** Removes every row whose time is over or whose run is; all of them where the server does not offer this (`off`). */
export async function sweepLive(store: Settings & Pick<Store, "runs">, now: number, off = false): Promise<void> {
  for (const { key, value } of await store.settings.all({ prefix: liveKey("") })) {
    const runId = key.slice(liveKey("").length);
    const why = off ? "other" : timeOver(value as Live, now);
    const state = why ? undefined : (await store.runs.get(runId))?.state;
    if (state === undefined || (FINAL_STATES as readonly string[]).includes(state)) await end(store, runId, value, why ?? "other");
  }
}

/** sweepLive now and every minute, until the answer is called. Also where the server does not offer this (`on` false): one
 *  shared through another server on the store can come at any time. */
export function startLiveSweep(store: Parameters<typeof sweepLive>[0], on: boolean): () => Promise<void> {
  let at: Promise<void> = Promise.resolve();
  const sweep = () => void (at = at.then(() => sweepLive(store, Date.now(), !on)).catch(() => undefined));
  const timer = setInterval(sweep, SWEEP_MS).unref();
  sweep();
  return async () => {
    clearInterval(timer);
    await at;
  };
}
