// The row belongs to a run. Only the runner creates. The server handles recovery and deletion.
import { randomBytes, randomUUID } from "node:crypto";
import { boxDevImageRef, type ComputerClient, type ComputerProvider, type ComputerSpec, RUN_ROLE_LABEL, runLabels } from "@parcha/agentrun-computer";
import { asked, type HostVerdict, type KeepQuestion, type KeepTerms, openVerdict, readLearningJudge } from "../learning-judge.js";
import type { Keep } from "../offload-names.js";
import { OFFLOAD_YES_MS } from "../offload-check.js";
import { LAUNCH_HOOK_TIMEOUT_MS } from "../trigger-launch-hook.js";
import { type Settings, type Store, WAKE_OPENS } from "../store/store.js";
import type { ClaimLaunch, ComputerForClaimDeps } from "./computer-for-claim.js";

import { deleted, type LeftDeps, MISSED_TWICE_MS, OFFLOAD_CREATE_MS, OFFLOAD_LAND_MS, OFFLOAD_LET_GO_MS, type OffloadComputer, offloadProvider, within } from "./offload-computer.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PREFIX = "offload_keep:";
const LABEL = "agentrun.keep";
const key = (run: string) => PREFIX + run;
type Why = "agent" | "person" | "time" | "balance" | "limit" | "refused" | "archived" | "deleted" | "lost" | "failed";
type Context = { say?: (words: string) => void; data?: string; caller?: string; call_id: string; workspace: string | null };
type Deps = LeftDeps & { seenKeeps?: (runs: string[]) => void; store: Store; data?: string; now: () => number };
type Lease = { by: string; until: number };
type Active = { epoch: number; token: string; process?: string; stopping?: boolean };
type Row = Omit<Context, "data" | "say"> & {
  floor?: number; message_id?: string; wake_id?: string;
  id: string; run: string; name: string; because: string; provider: string; computer?: string; refName?: string;
  state: "making" | "living" | "ending" | "ended"; made_at: number; stood_at?: number; until: number; requested: number;
  latest: number; paid_to: number; alive_at: number; cpus: number; memory_mb: number; usd_per_hour?: number | string;
  why?: Why; ended_at?: number; told_grep?: number; noted?: boolean; piece: number; hosted: boolean;
  labels: Record<string, string>; network: ComputerSpec["network"]; issued?: number; missed?: number;
  look?: Lease; renewing?: Lease; active?: Active; interrupted?: boolean | string; denied?: Why; askedAt?: number;
};
export type KeptCall = OffloadComputer & {
  before(): Promise<boolean>;
  started(id: string): Promise<boolean>;
  finished(): Promise<void>;
  close(): Promise<void>;
};
export type TakeKept = (request: Keep, context: Context, signal?: AbortSignal) => Promise<{ ok: true; computer: KeptCall } | { ok: false; words: string }>;

const read = async (settings: Settings, run: string) => await settings.get(key(run)) as Row | undefined;
async function update(settings: Settings, run: string, change: (row: Row) => Row | undefined): Promise<Row | undefined> {
  for (;;) {
    const row = await read(settings, run);
    const next = row && change(row);
    if (!row || !next || next === row || await settings.replaceIf(key(run), row, next)) return next;
  }
}
const stopped = (row: Row, why: Why, now: number): Row => {
  const blank = why === "deleted" ? { name: "", because: "" } : {};
  if (row.state === "ended" || row.state === "ending") return why === "deleted" ? { ...row, ...blank } : row;
  return { ...row, ...blank, state: "ending", why, ended_at: Math.min(now, row.paid_to, row.until, row.latest) };
};
export const requestEnd = (settings: Settings, run: string, why: Why, id?: string, now = Date.now()) =>
  update(settings, run, row => id && id !== row.id ? undefined : stopped(row, why, now));

export async function extendKept(settings: Settings, run: string, id: string, until: number) {
  const row = await update(settings, run, one => {
    if (one.id !== id || one.state === "ending" || one.state === "ended") return;
    const floor = Math.min(until, one.made_at + DAY);
    if (floor <= Math.max(one.until, one.floor ?? 0)) return one;
    const latest = one.hosted ? one.latest : Math.max(one.latest, floor);
    const requested = Math.max(one.requested ?? one.until, floor);
    return { ...one, floor, latest, requested, until: Math.min(latest, requested), paid_to: one.hosted ? one.paid_to : latest };
  });
  return row && publicRow(row);
}
const publicRow = ({ id, name, because, state, made_at, until, usd_per_hour, why, ended_at, cpus, memory_mb }: Row) =>
  ({ id, name, because, state, made_at, until, cpus, memory_mb, usd_per_hour: usd_per_hour == null ? null : Number(usd_per_hour), ...(why ? { why, ended_at } : {}) });
export async function keptRead(settings: Settings, run: string) {
  const row = await read(settings, run);
  return row ? publicRow(row) : null;
}
export async function keptEnd(settings: Settings, run: string, id: string) {
  const row = await requestEnd(settings, run, "person", id);
  return row && publicRow(row);
}
async function rows(settings: Settings) {
  return (await settings.all({ prefix: PREFIX })).map(one => one.value as Row);
}
export async function keptList(settings: Settings, workspace?: string) {
  return (await rows(settings)).filter(row => row.state !== "ended" && (workspace === undefined || workspace === row.workspace))
    .map(row => ({ ...publicRow(row), run_id: row.run }));
}
function price(row: Row) {
  if (row.usd_per_hour == null) return "";
  const rate = Number(row.usd_per_hour);
  const cents = rate.toFixed(2);
  return "$" + (Number(cents) === rate ? cents : rate) + " an hour, ";
}
const terms = (row: Row) => "Kept computer " + row.name + ": 2 processors, 4 GB, " + price(row) + "until " + new Date(row.until).toISOString().slice(11, 16) + " UTC.";
const endReason: Record<Why, string> = {
  agent: "you asked to end it", person: "a person asked to end it", time: "its time was up",
  balance: "the balance ran out", limit: "the limit was reached", refused: "refused by the host",
  archived: "the run or its agent was archived", deleted: "the run or its agent was deleted",
  lost: "the computer could no longer be reached", failed: "the computer could not start",
};
const endedWords = (name: string, why: Why) => "Kept computer " + name + " ended: " + endReason[why] + ".";
const refusal = (name: string, why: Why) => why === "refused" ? endReason.refused : endedWords(name, why);

export type KeepNote = { words: string; id: string; ended: boolean; interruption?: string | boolean };
export async function keepNote(settings: Settings, run: string): Promise<KeepNote | undefined> {
  const row = await read(settings, run);
  if (!row) return;
  const { id, name, why, interrupted } = row;
  if (row.state === "ended" && !row.noted) return { id, ended: true, words: endedWords(name, why!) };
  if (row.state !== "living") return;
  const quote = JSON.stringify(row.because).replace(/[<>\u0085\u2028\u2029]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  const words = "Kept computer " + name + " since " + new Date(row.stood_at!).toISOString() + ", " + price(row) + "until " + new Date(row.until).toISOString() + ". You wrote: " + quote +
    (interrupted ? " The runner was lost. The command was interrupted and was not run again." : "");
  return { id, ended: false, words, interruption: interrupted };
}
export async function keepNoted(settings: Settings, run: string, note: KeepNote) {
  await update(settings, run, row => {
    if (row.id !== note.id) return;
    if (note.ended && row.state === "ended") return { ...row, noted: true };
    if (note.interruption && note.interruption === row.interrupted) return { ...row, interrupted: false };
  });
}

async function host(deps: Deps, question: KeepQuestion): Promise<HostVerdict> {
  const ask = { ...question, event_id: "computer_" + randomUUID().replaceAll("-", "") };
  const answer = await asked(deps.store.settings, deps.data, ask, Date.now() + LAUNCH_HOOK_TIMEOUT_MS, {});
  return openVerdict(answer, ask, deps.sealKey);
}
const identity = (row: Row) => ({ keep_id: row.id, run_id: row.run, workspace: row.workspace });
async function check(deps: Deps, row: Row): Promise<KeepTerms | Why | undefined> {
  const { name, because, caller, call_id, cpus, memory_mb, provider, made_at, stood_at, alive_at } = row;
  const piece = row.piece + 1;
  const answer = await host(deps, { kind: "computer_keep", ...identity(row), name, because, call_id, message_id: row.message_id, wake_id: row.wake_id, ...(caller ? { caller } : {}),
    provider, cpus, memory_mb, piece, made_at, until: row.requested, ...(piece > 1 ? { stood_at, alive_at } : {}) });
  if ("refused" in answer) return answer.category as Why;
  if ("keep" in answer && answer.terms && answer.terms.paid_to > deps.now()) return answer.terms;
}
function allowed(row: Row, terms: KeepTerms): Row {
  const latest = Math.min(terms.latest, row.made_at + DAY);
  return { ...row, ...terms, denied: undefined, latest, until: Math.min(row.requested, latest), piece: row.piece + 1 };
}

// Only a delivered message identifies the turn. A wake never moves the four-hour limit.
async function turnOf(store: Store, launch: ClaimLaunch) {
  let turn: { message_id?: string; wake_id?: string } | undefined;
  let last: number | undefined;
  for (const command of (await store.commands(launch.runId, 0)).reverse()) {
    if ((command.kind !== "steer" && command.kind !== "deny") || command.refused) continue;
    const body = command.body as { message_id?: string; origin?: { trigger_id?: string }; text?: string };
    const id = body?.origin?.trigger_id;
    const trigger = id && await store.triggers.get(id);
    const wake = id && (trigger ? (trigger.target as { wake?: { by?: string } })?.wake?.by === "run" : body.text?.startsWith(WAKE_OPENS));
    if (!turn && command.takenAt != null && (command.kind === "steer" || body?.message_id))
      turn = { message_id: wake ? undefined : body?.message_id, wake_id: wake ? id : undefined };
    if (!wake && (command.kind === "steer" || body?.message_id)) last ??= command.createdAt;
    if (turn && last !== undefined) break;
  }
  return { turn: turn ?? {}, latest: (last ?? launch.startedAt) + 240 * MINUTE };
}
const no = (words: string) => ({ ok: false as const, words });
const busy = "The kept computer is busy or ending. Try again later.";
const due = (row: Row) => Math.min(row.paid_to, row.latest, row.until);

export async function takeKept(deps: Deps, launch: ClaimLaunch, specOf: ComputerForClaimDeps["spec"], request: Keep, context: Context, signal?: AbortSignal): ReturnType<TakeKept> {
  const { store, now } = deps;
  const { settings } = store;
  const { runId: run, epoch, startedAt } = launch;
  const holds = async () => {
    const runRow = await store.runs.get(run);
    if (!runRow || runRow.archivedAt || runRow.purgedAt) return false;
    const agent = await store.agents.get(runRow.agentId);
    return !!agent && !agent.archivedAt && !agent.purgedAt && await store.runs.heldAt(run) === epoch;
  };
  const from = now();
  const current = await read(settings, run);
  if (current?.state === "ended" && current.told_grep === undefined) {
    if (current.hosted && current.piece === 0 && current.why && ["refused", "balance", "time", "limit"].includes(current.why)) return no(refusal(current.name, current.why));
    return no(busy);
  }
  if (current && current.state !== "ended") {
    if (current.name !== request.name) return no("This run already keeps " + current.name + ". End it first.");
    if (current.state !== "living" || current.active || from >= due(current)) return no(busy);
  }
  if (signal?.aborted || !await holds()) return no(busy);
  const found = await offloadProvider(deps, [], { claim: { runId: run, epoch }, boxAllow: launch.boxAllow ?? "none" });
  if (typeof found === "string") return no("No provider is available for a kept computer.");
  const { provider, entry } = found;
  const networks = provider.capabilities().network;
  let spec: ComputerSpec;
  try {
    const base = specOf(entry, "sandbox", { boxAllow: launch.boxAllow ?? "none", boxAllowSet: true, egress: launch.egress, networks });
    spec = { image: base.image ?? boxDevImageRef(), network: base.network, cpus: 2, memoryMb: 4096, lifetimeMs: DAY };
    if (networks && !networks.includes(typeof spec.network === "string" ? spec.network : "allow")) throw Error();
  } catch {
    return no("The provider cannot enforce this run's network rule.");
  }
  const judge = await readLearningJudge(settings);
  if (judge === "unreadable") return no(busy);
  const hosted = !!judge?.relay;
  const { turn, latest: local } = await turnOf(store, launch);
  const floor = current?.state === "living" ? current.floor ?? 0 : 0;
  const until = Math.max(floor, from + request.minutes * MINUTE);
  const latest = hosted ? from + DAY : Math.max(local, floor);
  if (latest <= from) return no("The time to keep a computer has passed.");
  const active = { epoch, token: randomUUID() };
  const { call_id, caller, workspace } = context;
  let row: Row;
  if (current?.state === "living") {
    if (current.provider !== entry.id || current.hosted !== hosted || JSON.stringify(current.network) !== JSON.stringify(spec.network)) return no("The kept computer has a different network or host.");
    const limit = hosted ? current.latest : Math.min(latest, current.made_at + DAY);
    // A longer request goes to the host on renewal. Reuse alone grants no more time.
    const granted = hosted ? Math.max(floor, current.until, current.paid_to) : limit;
    row = { ...current, message_id: undefined, wake_id: undefined, ...turn, call_id, caller, active, because: request.because,
      latest: limit, requested: until, until: Math.min(until, limit, granted), paid_to: hosted ? current.paid_to : limit };
    if (!await settings.replaceIf(key(run), current, row)) return no(busy);
  } else {
    const id = "keep_" + randomBytes(13).toString("hex");
    const labels = { ...runLabels(run, epoch, launch.server, startedAt), [RUN_ROLE_LABEL]: "keep", [LABEL]: id };
    row = { id, labels, run, workspace, caller, call_id, ...turn, name: request.name, because: request.because, provider: entry.id,
      state: "making", made_at: from, requested: until, until: Math.min(until, latest), latest, paid_to: latest, alive_at: from,
      cpus: 2, memory_mb: 4096, piece: 0, hosted, network: spec.network };
    if (!await settings.replaceManyIf([{ key: key(run), was: current, value: row }])) return no(busy);
    const fail = async (why: Why, words: string) => {
      await update(settings, run, one => one.id === id && one.state === "making" ?
        { ...stopped(one, why, now()), state: "ended", ...(!hosted ? { told_grep: now() } : {}) } : undefined);
      return no(words);
    };
    let yes = now();
    if (hosted) {
      const grant = await check(deps, row).catch(() => undefined);
      if (!grant || typeof grant === "string") return fail(grant ?? "failed", grant ? refusal(row.name, grant) : "The host did not answer.");
      yes = now();
      const next = await update(settings, run, one => one.id === id && one.state === "making" ? allowed(one, grant) : undefined);
      if (!next) return no(busy);
      row = next;
    }
    const issued = await update(settings, run, one => one.id === id && one.state === "making" && !one.issued ? { ...one, issued: now() } : undefined);
    if (!issued) return no(busy);
    row = issued;
    const reserved = await read(settings, run);
    if (reserved?.id !== id || reserved.state !== "making" || signal?.aborted || !await holds() || now() >= Math.min(due(row), yes + OFFLOAD_YES_MS)) return fail("failed", busy);
    context.say?.("Waiting for the kept computer " + row.name + " to start…");
    const bound = AbortSignal.timeout(OFFLOAD_CREATE_MS);
    const creating = provider.create({ ...spec, labels }, { requestId: id, signal: signal ? AbortSignal.any([signal, bound]) : bound });
    const made = await within(OFFLOAD_CREATE_MS, creating);
    if (!made.ok) {
      // A timeout settles our wait alone. A later success is never handed to a command.
      if (made.error.code === "timeout") void creating.then(async late => {
        if (late.ok) await deleted(provider, late.value.id, labels);
      }).catch(() => deps.log?.("Could not check a late create."));
      if (made.error.noImage || !made.error.left && ["invalid", "unsupported", "refused", "denied", "limit", "unauthorized", "no_daemon"].includes(made.error.code)) {
        return fail("failed", "The provider could not make the kept computer.");
      }
      return no("The kept computer did not start. Its name is reserved until cleanup.");
    }
    const at = now();
    const named = await update(settings, run, one => one.id !== id || one.state === "ended" ? undefined : {
      ...one, computer: made.value.id, refName: made.value.name, stood_at: at, alive_at: at,
      ...(one.state === "making" ? { state: "living", active } : {}),
    });
    if (!named) {
      await deleted(provider, made.value.id, labels);
      return no(busy);
    }
    if (named.state !== "living") return no(busy);
    if (at >= due(named)) {
      await requestEnd(settings, run, "time", id, at);
      return no("The time to keep a computer has passed.");
    }
    context.say?.(terms(named));
    row = named;
  }
  return connect(deps, row, provider, holds, signal);
}

const ref = (row: Row) => ({ id: row.computer!, name: row.refName ?? row.computer! });
async function connect(deps: Deps, row: Row, provider: ComputerProvider, holds: () => Promise<boolean>, signal?: AbortSignal): ReturnType<TakeKept> {
  const { settings } = deps.store;
  const gone = new AbortController();
  const mine = (one?: Row) => one?.id === row.id && one.active?.token === row.active!.token;
  const before = async () => {
    const one = await read(settings, row.run);
    return !!one && mine(one) && one.state === "living" && deps.now() < due(one) && !signal?.aborted && await holds();
  };
  const clear = () => update(settings, row.run, one => mine(one) ? { ...one, active: undefined } : undefined);
  const connected = await within(OFFLOAD_CREATE_MS, provider.connect(ref(row)));
  if (!connected.ok) {
    await clear();
    return no("Could not connect to the kept computer.");
  }
  const { client } = connected.value;
  let failedAt: number | undefined;
  let checking = false;
  const watch = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      if (!await before()) gone.abort(Error("The command was interrupted."));
      failedAt = undefined;
    } catch {
      failedAt ??= deps.now();
      if (deps.now() - failedAt >= 30_000) gone.abort(Error("The claim could not be checked for thirty seconds."));
    } finally { checking = false; }
  }, 2000).unref();
  let running: string | undefined;
  return { ok: true, computer: {
    client, gone: gone.signal, note: terms(row), before,
    async started(id) {
      running = id;
      return !!await update(settings, row.run, one => mine(one) && one.state === "living" ? { ...one, active: { ...row.active!, process: id } } : undefined);
    },
    async finished() { running = undefined; },
    async close() {
      clearInterval(watch);
      try {
        if (!running || await kill(client, running).catch(() => false)) await clear();
        else await update(settings, row.run, one => mine(one) ? { ...one, active: { ...one.active!, stopping: true } } : undefined);
      } finally {
        await connected.value.close();
      }
    },
  } };
}

async function kill(client: ComputerClient, id: string) {
  const result = await within(5000, client.call("process.signal", { id, signal: "KILL" }));
  if (result.ok || result.error.code === "not_found") return true;
  const status = await within(5000, client.call("process.wait", { id, timeoutMs: 0 }));
  return status.ok && !status.value.running;
}

// Until the process id is saved the shell cannot run the command.
async function cutLeft(row: Row, provider: ComputerProvider) {
  const id = row.active?.process;
  if (!id) return true;
  const connection = await within(OFFLOAD_LET_GO_MS, provider.connect(ref(row)));
  if (!connection.ok) return false;
  try {
    return await kill(connection.value.client, id);
  } finally {
    await connection.value.close();
  }
}

async function look(deps: Deps, initial: Row, renew: boolean) {
  const { store, now } = deps;
  const { settings } = store;
  const { run, id } = initial;
  const by = randomUUID();
  const lease = renew ? "renewing" : "look";
  if ((initial[lease]?.until ?? 0) > now()) return;
  if (initial.state === "ended" && initial.told_grep !== undefined) {
    if (now() >= initial.told_grep + DAY) await settings.removeIf(key(run), initial);
    return;
  }
  if (initial.state === "making" && now() < (initial.issued ?? initial.made_at) + OFFLOAD_LAND_MS) return;
  let row: Row = { ...initial, [lease]: { by, until: now() + 55_000 } };
  if (!await settings.replaceIf(key(run), initial, row)) return;
  const save = async (change: (one: Row) => Row) => {
    const next = await update(settings, run, one => one.id === id && one[lease]?.by === by && one[lease]!.until > now() ? change(one) : undefined);
    if (!next) throw Error("The kept computer is being checked elsewhere.");
    row = next;
    return next;
  };
  const stop = (why: Why, at = now()) => save(one => stopped(one, why, at));
  try {
    if (row.state === "living") {
      const runRow = await store.runs.get(run);
      const agent = runRow && await store.agents.get(runRow.agentId);
      if (!runRow || runRow.purgedAt || !agent || agent.purgedAt) await stop("deleted");
      else if (runRow.archivedAt || agent.archivedAt) await stop("archived");
      else if (now() >= due(row)) await stop(row.denied ?? "time");
    }
    // A missing provider is permanent here. A failed connection or list still needs deletion proof.
    const available = deps.computers.kinds.PROVIDERS.find(entry => entry.secondComputer)?.id === row.provider &&
      typeof deps.computers.providers[row.provider] === "function";
    if (renew) {
      if (row.state !== "living" || !available) return;
      await save(one => ({ ...one, askedAt: now() }));
      const answer = await check(deps, row);
      if (answer === "refused") await stop(answer);
      else if (typeof answer === "string") await save(one => ({ ...one, denied: answer }));
      else if (answer && now() < row.paid_to) await save(one => one.state === "living" ? allowed(one, answer) : one);
      return;
    }
    if (row.state !== "ended" && !row.computer && !row.issued) {
      await save(one => ({ ...stopped(one, "failed", now()), state: "ended" }));
    }
    if (row.state !== "ended" && !available) {
      if (now() < due(row)) return;
      await save(one => ({ ...one, state: "ended", why: "lost", active: undefined,
        ended_at: Math.min(one.alive_at, one.ended_at ?? Infinity, due(one)) }));
    }
    if (row.state !== "ended") {
      const found = await offloadProvider(deps, []);
      if (typeof found === "string" || found.entry.id !== row.provider) return;
      const { provider } = found;
      if (row.state === "living" || !row.computer) {
        if (!row.computer && now() < row.issued! + OFFLOAD_LAND_MS) return;
        const at = now();
        const listed = await within(OFFLOAD_LET_GO_MS, provider.list(row.labels, { starting: true }));
        const found = listed.ok && listed.value.find(info => (!row.computer || info.ref.id === row.computer) &&
          Object.entries(row.labels).every(([k, v]) => info.labels[k] === v));
        if (found === false) {
          // A failed list proves nothing. Renew from the last proof of life.
          if (!row.computer) return;
        } else if (!found) {
          if (row.missed === undefined) await save(one => ({ ...one, missed: at }));
          else if (at >= row.missed + MISSED_TWICE_MS) {
            await stop(row.computer ? "lost" : "failed", row.alive_at);
            if (!row.computer) await save(one => ({ ...one, state: "ended" }));
          }
        } else if (!row.computer) {
          await save(one => ({ ...stopped(one, "failed", at), computer: found.ref.id, refName: found.ref.name }));
        } else if (found.state === "stopped") await stop("lost", row.alive_at);
        else if (found.state === "running") await save(one => ({ ...one, missed: undefined, alive_at: at }));
      }
      if (row.state === "living" && row.active) {
        if (row.active.stopping || await store.runs.heldAt(run) !== row.active.epoch) {
          const token = row.active.token;
          if (await cutLeft(row, provider)) await save(one => one.active?.token !== token ? one : { ...one, active: undefined, interrupted: one.active.stopping ? false : token });
        }
      }
      if (row.state === "living" && now() >= due(row)) {
        await save(one => now() >= due(one) ? stopped(one, one.denied ?? "time", now()) : one);
      }
      if (row.state === "ending" && row.computer) {
        await save(one => ({ ...one, look: { by, until: now() + 55_000 } }));
        const result = await deleted(provider, row.computer, row.labels);
        if (!result.ok) return;
        await save(one => ({ ...one, state: "ended", active: undefined }));
      }
    }
    if ((row as Row).state === "ended") {
      if (row.hosted) {
        await save(one => ({ ...one, look: { by, until: now() + 55_000 } }));
        const sent = await host(deps, { kind: "computer_kept_ended", ...identity(row), stood_at: row.stood_at ?? null, ended_at: row.stood_at !== undefined ? row.ended_at! : null, why: row.why! });
        if (!("keep" in sent)) return;
      }
      await save(one => ({ ...one, told_grep: now() }));
    }
  } finally {
    await update(settings, run, one => one[lease]?.by === by ? { ...one, [lease]: undefined } : undefined);
  }
}

// Renew before calling the provider. A slow sweep must leave the next minute's renewals free.
export async function keepPass(deps: Deps, renewOnly = false) {
  const checkRows = async (queue: Row[], renew: boolean) => {
    const remaining = queue.values();
    const work = async () => {
      for (const row of remaining) {
        try { await look(deps, row, renew); }
        catch { deps.log?.("Could not check a kept computer. Will try again."); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, queue.length) }, work));
  };
  const all = await rows(deps.store.settings);
  deps.seenKeeps?.(all.map(row => row.run));
  const now = deps.now();
  const dueSoon = all.filter(row => row.state === "living" && row.hosted && row.paid_to < row.requested &&
    row.paid_to <= now + 3 * MINUTE && row.paid_to > now && (!row.askedAt || row.askedAt <= now - 55_000));
  await checkRows(dueSoon.sort((a, b) => a.paid_to - b.paid_to), true);
  if (!renewOnly) await checkRows(dueSoon.length ? await rows(deps.store.settings) : all, false);
}

export async function teardownKeeps(deps: Deps) {
  for (const row of await rows(deps.store.settings)) await requestEnd(deps.store.settings, row.run, "deleted", row.id, deps.now());
  await keepPass(deps);
}

export function startKeepPass(deps: Deps) {
  const pending = new Set<Promise<void>>();
  const tick = () => {
    const pass = keepPass(deps, pending.size > 0).catch(() => { deps.log?.("Could not read kept computers."); }).finally(() => pending.delete(pass));
    pending.add(pass);
  };
  tick();
  const timer = setInterval(tick, MINUTE).unref();
  return async () => { clearInterval(timer); await Promise.all(pending); };
}
