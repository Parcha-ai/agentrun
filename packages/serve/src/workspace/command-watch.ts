// A completed turn leaves its computer under a short lease. Only its runner has the
// open line and the cut for this turn. A sweeper can finish a lease, never renew it.
import { createHash, randomUUID } from "node:crypto";
import type { ComputerClient } from "@parcha/agentrun-computer";
import { armBackground, lookBackground, type Hands } from "@parcha/agentrun-kernel/kernel";
import { wakeTarget, wakeOf } from "../run-wakes.js";
import { RunKeyNeeded, type Claim, type RunRow, type Store } from "../store/store.js";
import type { FolderSyncFailed } from "../run-view.js";
import type { Redact } from "../runner/redact.js";
import { backgroundAhead, backgroundWords, BACKGROUND_LOOK_MS } from "../runner/loop/background-ended.js";
import { processesOf } from "./hands.js";
import { bounded, keptKeyOf, readKept, stillKept, type Kept, type KeptSettings, rowOf, unsavedKeepKeyOf } from "./computer-kept.js";

export const LEASE = BACKGROUND_LOOK_MS * 4;
const FINISH = 5000;
type Program = { id: string; startedAt: number; until: number };
export type Commands = {
  items: Program[];
  turn: number;
  owner: string;
  stop?: "stop" | "cancel";
  finishing?: string;
  told?: string[];
};
type Note = { id: string; epoch: number; for: Record<string, number> };
const reasons = (id: string) => "computer_reasons:" + id;
const match = (note: Note | undefined, row: Kept) => note?.id === row.id && note.epoch === row.epoch && note.for;
export async function reasonsFor(settings: Pick<KeptSettings, "get">, id: string, row: Kept) {
  return match(await settings.get(reasons(id)) as Note | undefined, row);
}
export async function clearReasons(settings: Pick<KeptSettings, "get" | "removeIf">, id: string, row: Kept) {
  const was = await settings.get(reasons(id)) as Note | undefined;
  if (match(was, row)) await settings.removeIf(reasons(id), was);
}
export async function noteReason(settings: KeptSettings, id: string, row: Kept, why: string, until: number, claim?: Claim) {
  const key = reasons(id);
  for (let i = 0; i < 3; i++) {
    const was = await settings.get(key) as Note | undefined;
    const note = { id: row.id, epoch: row.epoch, for: { ...match(was, row), [why]: until } };
    if (was === undefined ? JSON.stringify(await settings.putIfAbsent(key, note, undefined, claim)) === JSON.stringify(note)
      : await settings.replaceIf(key, was, note, claim)) return true;
  }
  return false;
}
async function removeReason(settings: KeptSettings, id: string, row: Kept, now: number, early?: "cancel" | "stop", saved = false) {
  const key = reasons(id);
  for (;;) {
    const was = await settings.get(key) as Note | undefined;
    if (!match(was, row)) return 0;
    const remains = Object.entries(was!.for).filter(([name, until]) => name !== "command" && !(saved && name === "files") && (!early || early === "stop" && name === "files") && until > now);
    if (remains.length ? await settings.replaceIf(key, was, { ...was, for: Object.fromEntries(remains) }) : await settings.removeIf(key, was))
      return Math.max(0, ...remains.map(([, until]) => until));
  }
}

export async function commandState(settings: Pick<KeptSettings, "get">, id: string, now?: () => Promise<number>) {
  const row = await readKept(settings, id);
  const commands = row?.commands;
  if (!row || !commands || row.ending || row.ended || row.taking !== undefined) return;
  const until = Math.max(...commands.items.map(p => p.until));
  return { files_writing: true, ...(!commands.finishing && !commands.stop && (!now || await now() < row.until) ? { command_running: { until: new Date(until).toISOString() } } : {}) };
}

const programKey = (p: Pick<Program, "id" | "startedAt">) => p.id + "@" + p.startedAt;
const interrupted = (items: Program[]) => items.map(p => `Background process ${p.id} was cut off.`).join("\n");
const missing = "Files written since the last save may be missing.";
const missedKey = (id: string) => "command_copy_missing:" + id;
export async function missedCopy(store: Pick<Store, "runs" | "settings">, id: string): Promise<FolderSyncFailed | undefined> {
  const note = await store.settings.get(missedKey(id)) as { started: number; epoch: number; at: string } | undefined;
  if (!note) return;
  const run = await store.runs.get(id);
  if (run && run.startedAt === note.started && run.epoch === note.epoch)
    return { reason: "failed" as const, message: missing, at: note.at };
}
export const commandWake = (target: unknown) => Array.isArray((wakeOf(target) as { commands?: string[] } | undefined)?.commands);
/** A skipped firing already holds the cut output. Reuse that record until
 * the journal says its process keys were told, even after a lost claim. */
export async function missedCommands(store: Pick<Store, "triggers">, agent: string, run: string) {
  const notes: { commands: string[]; words: string }[] = [];
  for (const row of await store.triggers.list(agent)) {
    if (!commandWake(row.target) || (row.target as { run_id: string }).run_id !== run) continue;
    const skipped = (await store.triggers.firings(row.id)).some(f =>
      f.status === "skipped" && [true, false].some(wake => f.reason === new RunKeyNeeded(wake).message));
    if (skipped) {
      const wake = wakeOf(row.target) as { commands?: string[]; reason: string };
      if (wake.commands) notes.push({ commands: wake.commands, words: wake.reason });
    }
  }
  return notes;
}
async function notify(store: Store, run: RunRow, keys: string[], reason: string, now: number) {
  const id = "trg_" + createHash("sha256").update(JSON.stringify([run.id, run.startedAt, keys])).digest("hex").slice(0, 24);
  if (await store.triggers.get(id)) return;
  const wake = { by: "run" as const, reason, commands: keys };
  try {
    await store.triggers.create({ id, agentId: run.agentId, name: "wake " + id.slice(4, 16), enabled: true,
      source: { kind: "schedule", at: new Date(now).toISOString() }, target: wakeTarget(run.id, wake), nextAt: now, catchupWindowS: 3600 });
  } catch (error) {
    if (!await store.triggers.get(id)) throw error;
  }
}

function commandsOn(client: ComputerClient) {
  return processesOf({
    list: p => client.call("process.list", p), signal: p => client.call("process.signal", p),
    read: p => client.call("process.read", p), wait: p => client.call("process.wait", p),
    start: p => client.call("process.start", p), write: p => client.call("process.write", p),
  });
}
type Line = ReturnType<typeof commandsOn>;
const listed = async (line: Line) => (await line.list()).filter(p => p.argv[3] === "agentrun-background" && /^[1-9][0-9]*$/.test(p.argv[4] ?? ""))
  .map(p => ({ id: p.argv[4]!, startedAt: p.startedAt, handle: p.handle, running: p.running }));
export async function runningCommands(client: ComputerClient, now: number, seconds: number, previous?: Commands) {
  const programs = await listed(commandsOn(client));
  return programs.filter(p => p.running).map(({ id, startedAt }) => ({
    id, startedAt, until: previous?.items.find(p => p.id === id && p.startedAt === startedAt)?.until ?? now + seconds * 1000,
  }));
}

/** Only processes carried from an earlier turn have a deadline during
 * this claim. Match both the number and start time before signalling. */
export function carriedCommands(client: ComputerClient, commands: Commands, at: number, held: () => Promise<boolean>) {
  const expired = new Set<string>();
  let open = true;
  const line = commandsOn(client);
  const timers = commands.items.map(item => {
    const key = programKey(item);
    const end = async () => {
      const program = (await listed(line)).find(p => programKey(p) === key && p.running);
      if (program && await held() && open) {
        expired.add(key);
        await line.signal(program.handle, "KILL");
      }
    };
    return setTimeout(() => void end().catch(() => {}), Math.max(0, item.until - at)).unref();
  });
  return {
    stop: () => { open = false; timers.forEach(clearTimeout); },
    state: () => ({ expired: [...expired], told: commands.told ?? [] }),
  };
}

type Watch = {
  store: Store; id: string; row: Kept; client: ComputerClient; redact: Redact;
  save(): Promise<boolean>; close(): Promise<void>; destroy(): Promise<void>;
  log?: (line: string) => void;
  timer?: NodeJS.Timeout; work?: Promise<void>;
  requests?: NodeJS.Timeout;
  stop?: "stop" | "cancel";
};
// A colocated server can have a different store handle from its runner.
// The unique row owner lets a stop find just that local watch.
const owners = new Map<string, Watch>();
const watches = new WeakMap<object, Map<string, Watch>>();
function drop(w: Watch) {
  clearTimeout(w.timer);
  clearTimeout(w.requests);
  const owner = w.row.commands!.owner;
  if (owners.get(owner) === w) owners.delete(owner);
  const map = watches.get(w.store.settings);
  if (map?.get(w.id) === w) map.delete(w.id);
}
export function watchKeptCommands(w: Watch) {
  const settings = w.store.settings;
  const map = watches.get(settings) ?? new Map<string, Watch>();
  const old = map.get(w.id);
  if (old) { drop(old); void old.close().catch(() => {}); }
  owners.set(w.row.commands!.owner, w);
  map.set(w.id, w);
  watches.set(settings, map);
  // A stop may be written by another process. Check its mark separately
  // from the slower process listing, without extending the lease.
  const requests = async () => {
    const current = await readKept(settings, w.id);
    if (current?.commands?.owner === w.row.commands!.owner && current.commands?.stop)
      await lookCommands(settings, w.id);
  };
  const poll = () => {
    if (map.get(w.id) !== w) return;
    w.requests = setTimeout(() => void requests().catch(() => {}).finally(poll), 500).unref();
  };
  poll();
  schedule(w);
}
function schedule(w: Watch, delay = BACKGROUND_LOOK_MS) {
  clearTimeout(w.timer);
  w.timer = setTimeout(() => void lookCommands(w.store.settings, w.id).catch(() => {}), delay);
  w.timer.unref();
}
export async function closeCommands(settings: object | undefined, by: number) {
  if (settings) await Promise.allSettled([...watches.get(settings)?.keys() ?? []].map(id => lookCommands(settings, id, by)));
}
export async function lookCommands(settings: object, id: string, by?: number): Promise<void> {
  const watch = watches.get(settings)?.get(id);
  if (!watch) return;
  if (watch.work) {
    await watch.work;
    if (by !== undefined) await lookCommands(settings, id, by);
    return;
  }
  clearTimeout(watch.timer);
  watch.work = tick(watch, by).catch(async () => {
    drop(watch);
    watch.log?.("The command watch was interrupted. Its lease is left for cleanup.");
    await watch.close().catch(() => {});
  }).finally(() => { watch.work = undefined; });
  return watch.work;
}

export async function stopCommands(store: Store, id: string, stop: "stop" | "cancel") {
  const { settings } = store;
  for (;;) {
    const row = await readKept(settings, id);
    if (!row?.commands || row.taking !== undefined || row.ended) return;
    const local = owners.get(row.commands.owner);
    if (local) {
      if (local.stop !== "cancel") local.stop = stop;
      await local.work;
      if (!owners.has(row.commands.owner)) return;
      await lookCommands(local.store.settings, id);
      if (!owners.has(row.commands.owner)) return;
      continue;
    }
    if (row.commands.stop === "cancel" || row.commands.stop === stop) break;
    const next = rowOf({ ...row, commands: { ...row.commands, stop } });
    if (await settings.replaceIf(keptKeyOf(id), row, next)) break;
  }
  await lookCommands(settings, id);
}

async function earlyEnd(store: Store, run: RunRow | undefined) {
  if (!run || run.purgedAt != null || run.outcome === "cancelled") return "cancel";
  const agent = await store.agents.get(run.agentId);
  if (!agent || agent.purgedAt != null) return "cancel";
  if (agent.archivedAt != null || run.archivedAt != null || run.state === "stopped" || run.state === "failed") return "stop";
  return undefined;
}

// A mark is an exclusive, expiring right to finish. It survives a crash between
// the delete and the wake. The same process keys always give the same trigger.
async function take(store: Store, id: string, row: Kept, now: number) {
  const next = rowOf({ ...row, until: now + FINISH, commands: { ...row.commands!, finishing: randomUUID() } });
  return await store.settings.replaceIf(keptKeyOf(id), row, next) ? next : undefined;
}
async function finish(store: Store, id: string, row: Kept, destroy: () => Promise<void>, reason: string, now: number, saved = false) {
  const { settings } = store;
  const key = keptKeyOf(id);
  const current = await readKept(settings, id);
  if (!current?.commands || current.commands.finishing !== row.commands!.finishing || current.taking !== undefined) return;
  const commands = current.commands;
  const run = await store.runs.get(id);
  const stop = commands.stop ?? await earlyEnd(store, run);
  if (run && !saved && stop !== "cancel" && run.runner === null && run.state === "ended") {
    await settings.put(missedKey(id), { started: run.startedAt, epoch: run.epoch, at: new Date(now).toISOString() });
  }
  const until = await removeReason(settings, id, row, now, stop, saved);
  if ((saved || stop === "cancel") && run) {
    const index = unsavedKeepKeyOf(run.agentId, id);
    const note = await settings.get(index) as Partial<Kept> | undefined;
    if (note?.id === row.id && note.epoch === row.epoch) await settings.removeIf(index, note);
  }
  if (await store.sealedKeys.clock() >= current.until || !await stillKept(settings, id, current)) return;
  if (!until) await destroy();
  const after = await readKept(settings, id);
  if (!after?.commands || after.commands.finishing !== commands.finishing || after.taking !== undefined ||
      await store.sealedKeys.clock() >= after.until) return;
  if (!stop && !after.commands.stop && run && run.state === "ended" && !await earlyEnd(store, await store.runs.get(id)))
    await notify(store, run, commands.items.map(programKey), reason, now);
  if (until) await settings.replaceIf(key, after, rowOf({ ...after, until, commands: undefined }));
  else await settings.removeIf(key, after);
}
export async function recoverCommands(store: Store, id: string, row: Kept, now: number, destroy: () => Promise<void>) {
  if (row.taking !== undefined || row.until > now) return false;
  const marked = await take(store, id, row, now);
  if (!marked) return false;
  await finish(store, id, marked, destroy, interrupted(row.commands!.items) + " " + missing, now);
  return true;
}

async function tick(w: Watch, by?: number) {
  const { store, id } = w;
  const { settings } = store;
  const key = keptKeyOf(id);
  const lost = async () => { drop(w); await w.close(); };
  let row = await readKept(settings, id);
  const now = await store.sealedKeys.clock();
  if (!row?.commands || row.ending || row.ended || row.taking !== undefined || row.commands.finishing ||
    row.id !== w.row.id || row.epoch !== w.row.epoch || row.commands.owner !== w.row.commands!.owner || now > row.until) return lost();
  const run = await store.runs.get(id);
  if (run && (run.runner !== null || run.state === "running" || run.state === "queued")) return lost();
  const stop = w.stop ?? row.commands.stop ?? await earlyEnd(store, run);
  const items = row.commands.items;
  const deadline = Math.min(...items.map(p => p.until));
  const next = rowOf({ ...row, until: Math.min(deadline, now + LEASE) });
  if (!await settings.replaceIf(key, row, next)) return lost();
  w.row = row = next;
  const line = commandsOn(w.client);
  const hands = { processes: line } as Hands;
  const programs = await listed(line);
  const checked = await store.sealedKeys.clock();
  if (checked > row.until) return lost();
  const live = programs.filter(p => p.running && items.some(item => programKey(item) === programKey(p)));
  // A timer dispatched at the exact deadline usually runs a few milliseconds
  // late. Take the finishing mark just before it and wait out the remainder.
  const ending = stop || by !== undefined || deadline - checked <= 300;
  if (!ending && live.length === items.length) return schedule(w, Math.min(BACKGROUND_LOOK_MS, deadline - checked - 200));
  const marked = await take(store, id, row, checked);
  if (!marked) return lost();
  w.row = marked;
  if (!stop && by === undefined && ending && deadline > checked) {
    await new Promise(resolve => setTimeout(resolve, deadline - checked));
    if (!await stillKept(settings, id, marked)) return lost();
  }
  const killed = live.filter(p => stop || by !== undefined || (ending && items.some(item => programKey(item) === programKey(p) && item.until <= deadline)));
  const limit = Math.max(1, Math.min(FINISH - 250, (by ?? Infinity) - Date.now() - 100));
  const settledBy = Date.now() + Math.min(1000, Math.floor(limit / 2));
  const cut = new Set(killed.map(programKey));
  const remaining = items.filter(p => !cut.has(programKey(p)) && live.some(q => programKey(p) === programKey(q)));
  const done = items.filter(p => !remaining.includes(p));
  if (killed.length) await bounded(limit, (async () => {
    await Promise.all(killed.map(p => line.signal(p.handle, "KILL")));
    // The signal's acknowledgement can precede the last write to the log.
    while ((await listed(line)).some(p => p.running && cut.has(programKey(p)))) {
      await new Promise(resolve => setTimeout(resolve, 25));
      if (Date.now() >= settledBy) break;
    }
  })());
  armBackground(hands);
  const ends = stop || by !== undefined ? [] : await lookBackground(hands, new Set(row.commands!.told), backgroundAhead(w.redact.heldValues?.() ?? []), now);
  const said = ends?.filter(end => done.some(p => programKey(p) === end.key)).map(end =>
    cut.has(end.key) ? { ...end, how: "stopped at its time limit" } : end);
  const words = said?.length ? backgroundWords(said, w.redact)
    : !stop && by === undefined && cut.size ? done.map(p => `Background process ${p.id} stopped at its time limit.`).join("\n")
    : interrupted(done);
  const beforeSave = await store.sealedKeys.clock();
  if (beforeSave >= marked.until || !await stillKept(settings, id, marked)) return lost();
  let saved = false;
  if ((w.stop ?? stop) !== "cancel") await bounded(Math.max(1, Math.min(limit, marked.until - beforeSave - 150, (by ?? Infinity) - Date.now() - 100)),
    w.save().then(ok => { saved = ok; })).catch(() => {});
  if (await store.sealedKeys.clock() >= marked.until) return lost();
  if (w.stop && !marked.commands?.stop) {
    const stopped = rowOf({ ...marked, commands: { ...marked.commands!, stop: w.stop } });
    if (!await settings.replaceIf(key, marked, stopped)) return lost();
    w.row = stopped;
  }
  const reason = words + (saved ? "" : " " + missing);
  if (remaining.length && run && !w.stop && !stop && by === undefined) {
    const more = rowOf({ ...row, until: Math.min(now + LEASE, ...remaining.map(p => p.until)),
      commands: { ...row.commands!, items: remaining, told: [...row.commands!.told ?? [], ...done.map(programKey)] } });
    if (!await settings.replaceIf(key, marked, more)) return lost();
    w.row = more;
    if (await stillKept(settings, id, more)) await notify(store, run, done.map(programKey), reason, now);
    return schedule(w, Math.min(BACKGROUND_LOOK_MS, Math.max(0, more.until - now - 200)));
  }
  drop(w);
  await w.close();
  await finish(store, id, w.row, w.destroy, reason, now, saved);
}
