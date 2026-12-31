// Whether a run holds what a person gave from their device and what stays with it, as where they are: it was given it
// (device-kinds `stays`), or a run of its team was. A lead hands
// its workers what it knows and reads what they answer, so what one was given all of them hold. Each of them is marked,
// as the message that gave it goes when its run is deleted, and what the others read of it does not.
import { type DeviceKind, holdsWhatStays, STAYING } from "./device-kinds/index.js";
import type { Store } from "./store/index.js";
import { type Labels, workerOf } from "./team-proof.js";
import { WORKER_LABEL } from "./team.js";
import { type Workers, workersOf } from "./team-workers.js";

type Places = Workers & Pick<Store, "settings">;
const markOf = (runId: string) => `run_holds_place:${runId}`;
/** The kind a run's mark names. A mark that names none this server knows still closes the run; one from before there was a
 *  second kind is `true`. */
async function marked(store: Pick<Store, "settings">, runId: string): Promise<DeviceKind | undefined> {
  const mark = await store.settings.get(markOf(runId));
  return mark === undefined ? undefined : STAYING.find((kind) => kind === mark) ?? "location";
}

/** Run `runId`, the leads over it, then every other run under the topmost one. */
export async function* teamOf(store: Workers, runId: string): AsyncGenerator<string> {
  let top = runId;
  const seen = new Set<string>();
  while (!seen.has(top)) {
    seen.add(top);
    yield top;
    top = (await workerOf(store, top, (await store.runs.get(top))?.labels ?? {}))?.lead ?? top;
  }
  const next = [top];
  const down = new Set(next);
  for (let lead = next.pop(); lead !== undefined; lead = next.pop()) {
    for (const { run } of (await workersOf(store, lead)).values()) {
      if (!run || down.has(run.id)) continue;
      if (!seen.has(run.id)) yield run.id;
      down.add(run.id);
      next.push(run.id);
    }
  }
}

/** The kind such a run holds, the first one found: it is not exported, and nothing is learned from it. */
export async function holdsPlace(store: Places, runId: string): Promise<DeviceKind | undefined> {
  for await (const id of teamOf(store, runId)) {
    const kind = (await marked(store, id)) ?? holdsWhatStays(await store.commands(id, 0));
    if (kind) return kind;
  }
  return undefined;
}

/** What run `runId`'s view says of it. Asked at each read of a run, so one with no team that could not ask for a place is
 *  told by its own mark alone. */
export const showsPlace = async (store: Places, runId: string, labels: Labels, asks: boolean): Promise<DeviceKind | undefined> =>
  asks || labels?.[WORKER_LABEL] !== undefined ? holdsPlace(store, runId) : marked(store, runId);

/** Marks run `runId` and its whole team, and says which had no mark yet. */
async function markPlace(store: Places, runId: string, kind: DeviceKind, made: string[] = []): Promise<void> {
  for await (const id of teamOf(store, runId)) {
    if ((await store.settings.get(markOf(id))) !== undefined) continue;
    made.push(id);
    await store.settings.put(markOf(id), kind);
  }
}

/** Writes with `write` the message that gives run `runId` a `kind` that stays, its team marked before it. A message that is refused
 *  gave nothing, and the marks made for it go again. */
export async function givePlace<T>(store: Places, runId: string, kind: DeviceKind, write: () => Promise<T>): Promise<T> {
  const made: string[] = [];
  try {
    await markPlace(store, runId, kind, made);
    return await write();
  } catch (error) {
    // Written after all, or not to be told: they stay. Another run of the team given one meanwhile holds it in its own message.
    const given = await store.commands(runId, 0).then((all) => holdsWhatStays(all) !== undefined, () => true);
    if (!given) for (const id of made) await forgetPlace(store, id).catch(() => undefined);
    throw error;
  }
}

/** Marks run `runId`, which has files of a run that holds a `kind` that stays (runner/earlier-folder.ts), as that one is. */
export const holdsToo = (store: Pick<Store, "settings">, runId: string, kind: DeviceKind): Promise<void> => store.settings.put(markOf(runId), kind);

/** Before run `runId` is deleted: a run its lead started since the place was given is marked too. */
export async function keepPlace(store: Places, runId: string): Promise<void> {
  const kind = await holdsPlace(store, runId);
  if (kind) await markPlace(store, runId, kind);
}

/** Run `runId`'s own mark, once the run is deleted. */
export const forgetPlace = (store: Pick<Store, "settings">, runId: string): Promise<void> => store.settings.remove(markOf(runId));
