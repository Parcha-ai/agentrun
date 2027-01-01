// A completed turn leaves its computer under a short lease. Only its runner has the
// open line and the cut for this turn. A sweeper can finish a lease, never renew it.
import { commandResultKey, missedCopyKey as missedKey } from "../store/command-keys.js";
import { createHash, randomUUID } from "node:crypto";
import type { ComputerClient, ComputerProvider } from "@parcha/agentrun-computer";
import { armBackground, lookBackground, type Hands } from "@parcha/agentrun-kernel/kernel";
import { wakeTarget, wakeOf } from "../run-wakes.js";
import { KEEP_FOR, type KeepReasons as Note, RunKeyNeeded, type Claim, type RunRow, type Store } from "../store/store.js";
import type { FolderSyncFailed } from "../run-view.js";
import type { Redact } from "../runner/redact.js";
import { backgroundAhead, backgroundWords, BACKGROUND_LOOK_MS } from "../runner/loop/background-ended.js";
import { processesOf } from "./hands.js";
import { askedAtOnce, bounded, dropUnsaved, keptKeyOf, readKept, stillKept, type Kept, type KeptSettings, rowOf, unsavedKeepKeyOf } from "./computer-kept.js";

export const LEASE = BACKGROUND_LOOK_MS * 4;
const FINISH = 5000;
type Program = { id: string; startedAt: number; until: number };
export type Commands = {
  items: Program[];
  turn: number;
  owner: string;
  stop?: "stop" | "host" | "cancel";
  retry?: boolean;
  saving?: string[];
  waiting?: number;
  finishing?: string;
  saved?: boolean;
  told?: string[];
  pending?: { keys: string[]; reason: string };
};
const reasons = (id: string) => KEEP_FOR + id;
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
  const running = commands.items.filter(p => !commands.saving?.includes(programKey(p)));
  const until = Math.max(...running.map(p => p.until));
  return { files_writing: true, ...(running.length && !commands.finishing && !commands.stop && (!now || await now() < row.until) ? { command_running: { until: new Date(until).toISOString() } } : {}) };
}

const programKey = (p: Pick<Program, "id" | "startedAt">) => p.id + "@" + p.startedAt;
const interrupted = (items: Program[]) => items.map(p => `Background process ${p.id} was cut off.`).join("\n");
const missing = "Files written since the last save may be missing.";
export function lostCommands(commands: Commands) {
  return { commands: commands.items.map(programKey), words: interrupted(commands.items) + " " + missing };
}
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

// The same trigger id settles a partial exit whether the watch, a claim
// taking its row or a sweep gets to the write first.
export async function sendPending(store: Store, id: string, row: Kept, now: number) {
  const pending = row.commands?.pending;
  if (!pending || row.commands?.stop) return;
  const run = await store.runs.get(id);
  if (run && run.startedAt === row.started && !await earlyEnd(store, run))
    await notify(store, run, pending.keys, pending.reason, now);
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
  .map(p => ({ id: p.argv[4]!, startedAt: p.startedAt, handle: p.handle, running: p.running, signal: p.signal, exitCode: p.exitCode }));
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
  packed?: boolean;
  store: Store; id: string; row: Kept; client: ComputerClient; redact: Redact;
  save(began: number): Promise<boolean | "abandoned">;
  closeBy?: number;
  cut?: () => void; close(): Promise<void>; destroy(): Promise<void>;
  log?: (line: string) => void;
  timer?: NodeJS.Timeout; work?: Promise<void>;
  requests?: NodeJS.Timeout;
  stop?: Commands["stop"];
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
export function watchKeptCommands(w: Watch, now: number) {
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
  schedule(w, now);
}
function schedule(w: Watch, now: number) {
  const delay = Math.min(BACKGROUND_LOOK_MS, Math.max(0, w.row.until - now - 200));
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
  if (by !== undefined) watch.closeBy = Math.min(watch.closeBy ?? Infinity, by);
  if (watch.work) {
    if (by !== undefined) watch.cut?.();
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

// An ordinary cancel finishes a pack just like a stop. An explicit immediate cancel
// must also cut a copy which was already running when the request arrived.
async function skipCancelled(w: Watch) {
  if (!w.packed) return true;
  const run = await w.store.runs.get(w.id);
  return !!run && w.row.started !== undefined && await askedAtOnce(w.store.settings, w.id, w.row.started, run.epoch);
}

export async function stopCommands(store: Store, id: string, stop: NonNullable<Commands["stop"]>) {
  const { settings } = store;
  for (;;) {
    const row = await readKept(settings, id);
    if (!row?.commands || row.taking !== undefined || row.ended) return;
    const local = owners.get(row.commands.owner);
    if (local) {
      local.stop = stopOf(local.stop, stop);
      if (stop === "cancel" && await skipCancelled(local)) local.cut?.();
      await local.work;
      if (!owners.has(row.commands.owner)) return;
      await lookCommands(local.store.settings, id);
      if (!owners.has(row.commands.owner)) return;
      continue;
    }
    if (stopOf(row.commands.stop, stop) === row.commands.stop) break;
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

// A waiting claim and a remote stop can both write while the watch still
// owns the line. Rebuild the transition on their row, never on a new lease.
async function changeWatch(store: Store, id: string, row: Kept, now: number,
  change: (current: Kept, commands: Commands, at: number) => Kept) {
  const key = keptKeyOf(id);
  let current = row;
  for (let attempt = 0; attempt < 4; attempt++) {
    const next = rowOf(change(current, current.commands!, now));
    if (await store.settings.replaceIf(key, current, next)) return next;
    const fresh = await readKept(store.settings, id);
    now = await store.sealedKeys.clock();
    if (!fresh?.commands || fresh.commands.owner !== row.commands!.owner || fresh.id !== row.id ||
        fresh.epoch !== row.epoch || fresh.taking !== undefined || fresh.ending || fresh.ended ||
        fresh.commands.finishing || fresh.until <= now) return;
    current = fresh;
  }
}

function stopOf(a: Commands["stop"], b: Commands["stop"]): Commands["stop"] {
  if (a === "cancel" || b === "cancel") return "cancel";
  if (a === "stop" || b === "stop") return "stop";
  return a ?? b;
}

// A mark is an exclusive, expiring right to finish. Recovery competes for
// the exact expired row only. It must never follow a renewed lease.
async function take(store: Store, id: string, row: Kept, now: number, saved?: boolean, stop?: Commands["stop"]) {
  const mark = (current: Kept, commands: Commands, at: number) => ({
    ...current, until: at + FINISH + (current.taking !== undefined && current.folder === "archil" ? LEASE : 0),
    commands: { ...commands, finishing: randomUUID(), saved: saved ?? commands.saved, stop: stopOf(stop, commands.stop) },
  });
  if (saved !== undefined) return changeWatch(store, id, row, now, mark);
  const next = rowOf({ ...mark(row, row.commands!, now), taking: undefined });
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
  if (saved && commands.retry && run?.startedAt === row.started) {
    await store.runs.folderSavedAfterEnd({ runId: id, epoch: commands.turn },
      { words: "The run's folder is saved.", computer: row.id, at: now });
  }
  let early = stop === "host" ? "stop" as const : stop;
  let until = await removeReason(settings, id, row, now, early, saved);
  if (run && (saved || !until)) await dropUnsaved(settings, id, unsavedKeepKeyOf(run.agentId, id), row);
  if (await store.sealedKeys.clock() >= current.until || !await stillKept(settings, id, current)) return;
  if (!until) await destroy();
  const owned = async () => {
    const fresh = await readKept(settings, id);
    if (fresh?.commands && fresh.commands.finishing === commands.finishing && fresh.taking === undefined &&
        !fresh.ended && await store.sealedKeys.clock() < fresh.until) return fresh;
  };
  let after = await owned();
  if (!after) return;
  await sendPending(store, id, after, now);
  const latest = await store.runs.get(id);
  let result;
  if (latest && latest.startedAt === row.started) {
    const host = after.commands!.stop === "host";
    if (host || (!stop && !after.commands!.stop && !await earlyEnd(store, latest))) {
      const keys = commands.items.map(programKey);
      if (!host && latest.state === "ended" && latest.runner === null) await notify(store, latest, keys, reason, now);
      else {
        result = { started: latest.startedAt, commands: keys, words: reason };
        await settings.put(commandResultKey(id), result);
      }
    }
  }

  // A remote stop can still strengthen the request after the watch is gone.
  // Retry just the release, keeping the exact result we can retract.
  for (let attempt = 0; attempt < 4 && after; attempt++) {
    const request = after.commands!.stop;
    if (request === "stop" || request === "cancel") {
      if (result) {
        await settings.removeIf(commandResultKey(id), result);
        result = undefined;
      }
      if (until && request !== early) {
        early = request;
        until = await removeReason(settings, id, row, now, early, saved);
        if (!until) {
          if (run && !saved) await dropUnsaved(settings, id, unsavedKeepKeyOf(run.agentId, id), row);
          if (await store.sealedKeys.clock() >= after.until || !await stillKept(settings, id, after)) return;
          await destroy();
        }
      }
    }
    if (await store.sealedKeys.clock() >= after.until) return;
    const next = until ? rowOf({ ...after, until, commands: undefined }) : rowOf({ ...after, commands: undefined }, "ended");
    if (await settings.replaceIf(key, after, next)) {
      if (!until) await settings.removeIf(key, next);
      return;
    }
    after = await owned();
  }
}
// An abandoned mount can flush to its own disk without opening the run's
// launch or reading any output. Only signal the processes recorded on this row.
async function flushMount(provider: ComputerProvider, row: Kept) {
  const cut = new AbortController();
  const { signal } = cut;
  let saved = false;
  await bounded(LEASE, (async () => {
    if (!(await provider.attach({ id: row.id }, { signal })).ok || signal.aborted) return;
    const connected = await provider.connect({ id: row.id, name: row.name });
    if (!connected.ok) return;
    const { client } = connected.value;
    try {
      const line = commandsOn(client);
      const keys = new Set(row.commands!.items.map(programKey));
      const live = async () => (await listed(line)).filter(p => p.running && keys.has(programKey(p)));
      if (signal.aborted) return;
      for (const p of await live()) {
        signal.throwIfAborted();
        await line.signal(p.handle, "KILL");
      }
      while (!signal.aborted && (await live()).length) await new Promise(resolve => setTimeout(resolve, 25));
      signal.throwIfAborted();
      const synced = await client.call("mount.sync", {}, { signal });
      saved = synced.ok && synced.value.exitCode === 0;
    } finally { await connected.value.close(); }
  })()).catch(() => {}).finally(() => cut.abort());
  return saved;
}

export async function recoverCommands(store: Store, id: string, row: Kept, now: number, destroy: () => Promise<void>, provider: ComputerProvider) {
  if (!row.ending && row.until > now) return false;
  const run = row.taking === undefined ? undefined : await store.runs.get(id);
  if (run && run.epoch === row.taking && run.runner !== null && (run.claimedUntil ?? Infinity) >= now) return false;
  const marked = await take(store, id, row, now);
  if (!marked) return false;
  const saved = row.commands?.saved === true || (row.folder === "archil" && run !== undefined && run.epoch === row.taking &&
    run.startedAt === row.started && row.commands?.stop !== "cancel" && await earlyEnd(store, run) !== "cancel" &&
    await flushMount(provider, marked));
  let ended = false;
  await finish(store, id, marked, async () => { await destroy(); ended = true; }, interrupted(row.commands!.items) + (saved ? "" : " " + missing), now, saved);
  return ended;
}

// During the copy a claim can still take the computer. Renew only the
// watching runner's lease, independently of the copy's progress timer.
async function copyCommands(w: Watch, began: number) {
  // A close during either kill has no active copy to cut.
  const leftMs = () => (w.closeBy ?? Infinity) - Date.now() - 100;
  if (leftMs() <= 0) return "abandoned" as const;
  const { store, id } = w;
  const cut = new Promise<"abandoned">(resolve => { w.cut = () => resolve("abandoned"); });
  try {
    const saved = Promise.race([w.save(began).catch(() => false), cut]);
    for (;;) {
      const left = leftMs();
      if (left <= 0) return "abandoned" as const;
      let timer: NodeJS.Timeout | undefined;
      const pulse = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), Math.min(left, BACKGROUND_LOOK_MS)); });
      const result = await Promise.race([saved, pulse]).finally(() => clearTimeout(timer));
      const row = await readKept(store.settings, id);
      const now = await store.sealedKeys.clock();
      if (!row?.commands?.saving || row.commands.owner !== w.row.commands!.owner || row.taking !== undefined ||
          row.commands.finishing || row.ending || row.ended || now >= row.until) return;
      w.row = row;
      if (row.commands.stop === "cancel" && await skipCancelled(w)) return false;
      if (result !== undefined) return result;
      const next = await changeWatch(store, id, row, now, (current, _, at) => ({ ...current, until: at + LEASE }));
      if (!next) return;
      w.row = next;
      if (next.commands!.stop === "cancel" && await skipCancelled(w)) return false;
    }
  } finally { w.cut = undefined; }
}

async function tick(w: Watch, by?: number) {
  const { store, id } = w;
  const { settings } = store;
  const lost = async () => { drop(w); await w.close(); };
  let row = await readKept(settings, id);
  const now = await store.sealedKeys.clock();
  if (!row?.commands || row.ending || row.ended || row.taking !== undefined || row.commands.finishing ||
    row.id !== w.row.id || row.epoch !== w.row.epoch || row.commands.owner !== w.row.commands!.owner || now > row.until) return lost();
  const run = await store.runs.get(id);
  if (run && (run.runner !== null || run.state === "running" || run.state === "queued")) return lost();
  const early = await earlyEnd(store, run);
  if (!w.stop) await sendPending(store, id, row, now);
  const items = row.commands.items;
  const deadline = Math.min(...items.map(p => p.until));
  const next = await changeWatch(store, id, row, now, (current, commands, at) => ({
    ...current, until: Math.min(deadline, at + LEASE), commands: { ...commands, pending: undefined },
  }));
  if (!next) return lost();
  w.row = row = next;
  let stop = stopOf(early, stopOf(w.stop, next.commands!.stop));
  const line = commandsOn(w.client);
  const hands = { processes: line } as Hands;
  const live = (await listed(line)).filter(p => p.running && items.some(item => programKey(item) === programKey(p)));
  const checked = await store.sealedKeys.clock();
  if (checked > row.until) return lost();
  const waitUntil = performance.now() + (deadline - checked);
  // A timer dispatched at the exact deadline usually runs a few milliseconds
  // late. Reserve the save just before it and wait out the remainder.
  const ending = stop || by !== undefined || deadline - checked <= 300;
  if (!ending && live.length === items.length) return schedule(w, checked);
  const marked = await changeWatch(store, id, row, checked, (current, commands, at) => {
    const request = stopOf(stop, commands.stop);
    const saving = items.filter(item => request || by !== undefined || (ending && item.until <= deadline) ||
      !live.some(p => programKey(p) === programKey(item))).map(programKey);
    return { ...current, until: at + LEASE, commands: { ...commands, saving, stop: request } };
  });
  if (!marked) return lost();
  w.row = marked;
  stop = marked.commands!.stop;
  const saving = new Set(marked.commands!.saving);
  const remaining = items.filter(p => !saving.has(programKey(p)));
  const done = items.filter(p => saving.has(programKey(p)));
  if (!stop && by === undefined && ending && deadline > checked) {
    while (performance.now() < waitUntil) await new Promise(resolve => setTimeout(resolve, waitUntil - performance.now()));
    const confirmed = await changeWatch(store, id, marked, checked, current => current);
    if (!confirmed) return lost();
    w.row = confirmed;
    stop = confirmed.commands!.stop;
  }
  const limit = Math.max(1, Math.min(FINISH - 250, (by ?? Infinity) - Date.now() - 100));
  const kill = async (targets: typeof live) => {
    const keys = new Set(targets.map(programKey));
    if (!keys.size) return keys;
    const settledBy = Date.now() + Math.min(1000, Math.floor(limit / 2));
    await bounded(limit, (async () => {
      await Promise.all(targets.map(p => line.signal(p.handle, "KILL")));
      // KILL also succeeds on an already exited program. Keep an unreadable end among the targets.
      for (;;) {
        const after = await listed(line).catch(() => undefined);
        for (const p of after ?? []) {
          if (!p.running && (p.signal ? p.signal !== "KILL" : p.exitCode != null && p.exitCode !== 137)) keys.delete(programKey(p));
        }
        if ((after && !after.some(p => p.running && keys.has(programKey(p)))) || Date.now() >= settledBy) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    })());
    return keys;
  };
  const cut = await kill(live.filter(p => saving.has(programKey(p))));
  armBackground(hands);
  const told = new Set(row.commands!.told);
  const exits = async (group: Program[]) => (await lookBackground(hands, told, backgroundAhead(w.redact.heldValues?.() ?? []), now))
    ?.filter(end => group.some(p => programKey(p) === end.key));
  const hostWords = async (group: Program[], stopped: Set<string>) => {
    for (const key of stopped) told.add(key);
    const ended = group.filter(p => !told.has(programKey(p)));
    const own = ended.length ? await exits(ended) : [];
    return [own?.length ? backgroundWords(own, w.redact) : interrupted(ended),
      ...group.filter(p => stopped.has(programKey(p))).map(p => `Background process ${p.id} was stopped by the host.`)].filter(Boolean).join("\n");
  };
  const report = !stop && by === undefined;
  const said = (report ? await exits(done) : [])?.map(end => cut.has(end.key) ? { ...end, how: "stopped at its time limit" } : end);
  const unread = report ? done.filter(p => !said?.some(end => end.key === programKey(p))) : [];
  const words = stop === "host" ? await hostWords(done, cut)
    : [said?.length ? backgroundWords(said, w.redact) : "", ...unread.map(p =>
      cut.has(programKey(p)) ? `Background process ${p.id} stopped at its time limit.` : interrupted([p]))].filter(Boolean).join("\n") || interrupted(done);
  const beforeSave = await store.sealedKeys.clock();
  const current = await readKept(settings, id);
  if (beforeSave >= marked.until || current?.commands?.owner !== marked.commands!.owner ||
      current.taking !== undefined || !current.commands.saving || current.commands.finishing || current.ending || current.ended) return lost();
  w.row = current;
  const began = performance.now();
  const first = stopOf(w.stop, current.commands.stop) === "cancel" && await skipCancelled(w) ? false : await copyCommands(w, began);
  if (first === undefined) return lost();
  let saved = first === true;
  let at = await store.sealedKeys.clock();
  if (at >= w.row.until) return lost();
  let reason = words + (saved ? "" : " " + missing);
  const stopped = stopOf(w.stop, w.row.commands?.stop);
  if (remaining.length && run && !stopped && w.closeBy === undefined) {
    const more = await changeWatch(store, id, w.row, at, (current, commands, clock) => {
      // A stop or a waiting replacement needs this computer released.
      if (commands.stop || commands.waiting !== undefined) return current;
      return { ...current, until: Math.min(clock + LEASE, ...remaining.map(p => p.until)),
        commands: { ...commands, saving: undefined, items: remaining, told: [...commands.told ?? [], ...done.map(programKey)],
          pending: { keys: done.map(programKey), reason } } };
    });
    if (!more) return lost();
    w.row = more;
    if (!more.commands!.stop && more.commands!.waiting === undefined) {
      // A failed write leaves the redacted exit on the row for the next look.
      if (await stillKept(settings, id, more)) {
        try {
          await sendPending(store, id, more, at);
          await settings.replaceIf(keptKeyOf(id), more, rowOf({ ...more, commands: { ...more.commands!, pending: undefined } }));
        } catch {
          // The claim taking this exact row also retries the same trigger id.
        }
      }
      return schedule(w, await store.sealedKeys.clock());
    }
  }
  if (remaining.length) {
    // The other command could write to a file already copied. Stop it
    // before the last pass, sharing the first copy's time allowance.
    const host = stopOf(w.stop, w.row.commands?.stop) === "host";
    const targets = (host ? await listed(line) : live).filter(p => p.running && remaining.some(item => programKey(item) === programKey(p)));
    const stoppedKeys = await kill(targets);
    const rest = host ? await hostWords(remaining, stoppedKeys) : interrupted(remaining);
    at = await store.sealedKeys.clock();
    if (at >= w.row.until) return lost();
    const last = await changeWatch(store, id, w.row, at, (current, commands) =>
      ({ ...current, commands: { ...commands, saving: items.map(programKey) } }));
    if (!last) return lost();
    w.row = last;
    const again = first === "abandoned" || (stopOf(w.stop, last.commands?.stop) === "cancel" && await skipCancelled(w)) ? false : await copyCommands(w, began);
    at = await store.sealedKeys.clock();
    if (again === undefined || at >= w.row.until) return lost();
    saved = again === true;
    reason = words + "\n" + rest + (saved ? "" : " " + missing);
  }
  const going = await take(store, id, w.row, at, saved, w.stop);
  if (!going) return lost();
  w.row = going;
  drop(w);
  await w.close();
  await finish(store, id, going, w.destroy, reason, at, saved);
}
