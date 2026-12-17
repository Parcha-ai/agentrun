// An agent's own computer: the one its computer setting asks for with `persistent: true`, kept between its runs. The
// provider keeps it under an owner (the computer package's spec.owner: this server's id and the agent's), and this
// server keeps one record per agent in its store's settings (agent_computer:<agent id>): the provider, the
// configuration's image, the size its setting asked, the computer, and whether a run holds it. The claim writes the record (computer-for-claim.ts),
// the agent's view shows it (GET /agents/{agent_id}'s own_computer), and reconcileAgentComputer deletes the computer
// once the agent has no use for it: archived, persistent turned off, or a setting on another provider, image or size. The
// janitor asks the same question of an owner it lists (ownerGoneOf). Nothing here knows a vendor: a provider is made by the caller.
import { randomBytes } from "node:crypto";
import { type ComputerOwner, type ComputerProvider, type ComputerSettingKind, configurationOf, PROVIDERS, type Result, serves } from "@parcha/agentrun-computer";
import { agentComputerEvents } from "./agent-computer-event.js";
import { agentComputerHoldKey as holdKey, agentComputerRecordKey as recordKey, type AgentComputerRecordChange, type Store } from "../store/store.js";
import { asOwnWords, ownWords } from "./provider-error-words.js";

/** The settings key of this server's id. */
export const SERVER_ID_KEY = "server_id";

/** This server's id: 12 hex digits, made once and kept in its store (the first writer wins a race), so its agents'
 *  computers keep their owner across restarts and are told apart from another server's on one vendor account. */
export async function serverIdOf(store: { settings: Pick<Store["settings"], "putIfAbsent"> }): Promise<string> {
  const kept = await store.settings.putIfAbsent(SERVER_ID_KEY, { v: 1, id: randomBytes(6).toString("hex") });
  const id = (kept as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || !/^[0-9a-f]{12}$/.test(id)) throw new Error(`this server's store keeps a ${SERVER_ID_KEY} that does not read as one`);
  return id;
}

/** Where an agent's computer is: held by a run, detached between runs, or being deleted (with why it is not yet, when a
 *  delete failed). */
export type AgentComputerState = "held" | "detached" | "deleting";

/** The size an agent's computer setting asks for (its cpus and memory_mb), each absent where it names none. */
export interface AgentComputerSize {
  readonly cpus?: number;
  readonly memory_mb?: number;
}

/** An agent's computer as this server records it. `image`: the configuration's, absent for the provider's default.
 *  `cpus` and `memory_mb`: the size its setting asked for, absent where it asked none. */
export interface AgentComputerRecord extends AgentComputerSize {
  readonly v: 1;
  readonly provider: string;
  readonly image?: string;
  readonly id: string;
  readonly name: string;
  readonly state: AgentComputerState;
  /** The run that holds it, while held. */
  readonly run?: string;
  /** When it took this state, ISO time. */
  readonly at: string;
  /** Why a delete has not happened yet, in the provider's words. */
  readonly why?: string;
}

const STATES: readonly AgentComputerState[] = ["held", "detached", "deleting"];

/** The agent's computer as recorded, or undefined when it has none (or the row does not read as one). */
export async function agentComputerOf(store: { settings: Pick<Store["settings"], "get"> }, agentId: string): Promise<AgentComputerRecord | undefined> {
  return readRecord(await store.settings.get(recordKey(agentId)));
}

function readRecord(value: unknown): AgentComputerRecord | undefined {
  const row = value as Partial<AgentComputerRecord> | null | undefined;
  if (typeof row !== "object" || row === null || row.v !== 1) return undefined;
  if (typeof row.provider !== "string" || typeof row.id !== "string" || typeof row.name !== "string" || typeof row.at !== "string" || !STATES.includes(row.state as AgentComputerState)) return undefined;
  return row as AgentComputerRecord;
}

type AgentEvidence = {
  hold: string | null;
  // why contains unredacted provider words: redact before any reader shows it
  record: string | null;
};

function instant(value: unknown): value is string {
  if (typeof value !== "string" || !value.endsWith("Z")) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/(:\d\d)Z$/, "$1.000Z");
}

function readHold(value: unknown): HoldRow | undefined {
  const row = value as Partial<HoldRow> | null;
  if (!row || row.v !== 1 || !instant(row.at) || typeof row.run !== "string" || !row.run ||
      (row.run.startsWith(DELETER) && (row.run === DELETER || !row.until)) ||
      typeof row.id !== "string" || !row.id || (row.until !== undefined && !instant(row.until)) ||
      (row.epoch !== undefined && !Number.isSafeInteger(row.epoch)) ||
      (row.started !== undefined && !Number.isSafeInteger(row.started)) ||
      Object.keys(row).some(k => !["v", "run", "epoch", "started", "id", "at", "until"].includes(k))) return undefined;
  return row as HoldRow;
}

// The hold describes intent. A simultaneous machine record can belong to an earlier
// take, so keep both exact settings without attributing that machine to the holder.
export function agentLease(hold: string | null, record: string | null) {
  if (hold === null && record === null) return undefined;
  const imported: AgentEvidence = { hold, record };
  let owner, machine;
  try {
    owner = hold === null ? undefined : readHold(JSON.parse(hold));
    machine = record === null ? undefined : readRecord(JSON.parse(record));
  } catch { return undefined; }
  if (hold !== null && !owner) return undefined;
  if (record !== null && (!machine || !machine.id || !machine.provider || !instant(machine.at) ||
      [machine.run, machine.image, machine.why].some(v => v !== undefined && typeof v !== "string") ||
      [machine.cpus, machine.memory_mb].some(v => v !== undefined && !Number.isFinite(v)) ||
      Object.keys(machine).some(k => !["v", "provider", "image", "cpus", "memory_mb", "id", "name", "state", "run", "at", "why"].includes(k)))) return undefined;
  const deadlineMs = owner?.until ? Date.parse(owner.until) : null;
  if (owner) {
    const state = owner.run.startsWith(DELETER) ? "deleting" : deadlineMs === null ? "held" : "releasing";
    return { state, deadlineMs, record: { imported } };
  }
  if (machine?.state === "deleting") return { state: "deleting", deadlineMs, record: { imported } };
  const detach = machine?.state === "detached" ? "detached" : "uncertain";
  return { state: "unheld", deadlineMs, record: { imported, detach } };
}

type Computer = AgentComputerSize & { readonly provider: string; readonly image?: string | undefined; readonly id: string; readonly name: string };

/** The record of `computer` in `state` now: held by `run`, or detached or deleting with none. */
function recordOf(computer: Computer, state: AgentComputerState, extra: { readonly run?: string; readonly why?: string } = {}): AgentComputerRecord {
  return {
    v: 1,
    provider: computer.provider,
    ...(computer.image === undefined ? {} : { image: computer.image }),
    ...(computer.cpus === undefined ? {} : { cpus: computer.cpus }),
    ...(computer.memory_mb === undefined ? {} : { memory_mb: computer.memory_mb }),
    id: computer.id,
    name: computer.name,
    state,
    ...(state === "held" && extra.run !== undefined ? { run: extra.run } : {}),
    at: new Date().toISOString(),
    ...(extra.why === undefined ? {} : { why: extra.why }),
  };
}

type RecordReader = { settings: Pick<Store["settings"], "agentComputerRecordText"> };
type RecordWriter = (change: AgentComputerRecordChange) => Promise<boolean>;

/** Capture the matching record before provider deletion. The returned action forgets it after a successful delete
 *  if that record and its hold still match. */
export async function prepareAgentComputerForget(store: RecordReader, agentId: string, id: string, write: RecordWriter): Promise<(() => Promise<boolean>) | undefined> {
  const expected = await store.settings.agentComputerRecordText(agentId);
  if (expected === undefined || readRecord(JSON.parse(expected))?.id !== id) return undefined;
  return () => write({ kind: "remove", expected });
}

type Holding = RecordReader & { settings: Pick<Store["settings"], "get" | "putIfAbsent" | "replaceIf" | "removeIf" | "moveAgentComputerRecord"> };

/** How long a hold that is letting go (its run detaching the computer at its end, or this server deleting it) keeps every
 *  other run off: the most a provider's detach or delete is waited on. A holder that died while letting go is taken over
 *  after it. */
export const HOLD_RELEASE_MS = 15 * 60_000;

/** The holder a delete of this server's takes the hold under (reconcileAgentComputer, the janitor): no run's id. */
const DELETER = "delete:";

/** A run state in which the run still holds what it claimed. */
const LIVE_RUN = new Set(["queued", "running", "parked"]);

/** Whether a holder is a run still going, by the store's run rows. With no run rows to read, every run is: never two runs
 *  on one agent's computer. A delete's hold is no run's: its letting-go time alone keeps others off. */
export function liveHolderOf(store: { readonly runs?: Pick<Store["runs"], "get"> | undefined }): (holder: string) => Promise<boolean> {
  const { runs } = store;
  return async (holder) => !holder.startsWith(DELETER) && (!runs || LIVE_RUN.has((await runs.get(holder))?.state ?? ""));
}

/** The hold row: its holder, the claim's epoch and its run's start (a run's), this take of it (`id`, so no two takes are
 *  one row), when it took it, and while it is letting go, until when it keeps others off. */
export type HoldRow = { readonly v: 1; readonly run: string; readonly epoch?: number; readonly started?: number; readonly id: string; readonly at: string; readonly until?: string };

/** Why a run cannot have the agent's computer: another run, still going, holds it, a holder is letting it go, or a later
 *  claim of the same run holds it. Serve's own words (provider-error-words.ts), which name the run and the fix. */
class HeldComputer extends Error {
  constructor(message: string) {
    super(message);
    asOwnWords(this);
  }
}
const heldBy = (holder: string): Error => new HeldComputer(`this agent's own computer is held by run ${holder}, which is still going: an agent's own computer serves one run at a time. Start this run again once that one ends`);
const lettingGo = (holder: string): Error =>
  new HeldComputer(`this agent's own computer is being ${holder.startsWith(DELETER) ? "deleted by this server" : `detached by run ${holder}`}: start this run again in a moment`);
const fencedBy = (run: string, epoch: number, mine: number): Error =>
  new HeldComputer(`fenced: this agent's own computer is held by run ${run}'s claim at epoch ${epoch}, above this claim's ${mine}; nothing changed`);

/** A run's hold on the agent's computer (holdAgentComputer). */
export interface AgentComputerHold {
  readonly run: string;
  /** Captures the exact hold for an operation that may finish after the provider answers. */
  recordWriter(): RecordWriter;
  recordHeld(computer: Computer): Promise<boolean>;
  /** Starts the detach grace period and binds both writers to the releasing row. */
  releasing(): Promise<{ recordDetached(computer: Computer): Promise<boolean>; write: RecordWriter } | undefined>;
  /** The hold row goes, where it is still this one, so the agent's next run takes the computer at once. */
  letGo(): Promise<void>;
}

/**
 * Takes the agent's computer for `run`'s claim at `epoch`, before anything is listed or made, so two runs of one agent
 * that claim at once never both make one. The hold is one settings row per agent naming its holder and the claim's
 * epoch, taken with the store's putIfAbsent (of two writers the first wins). A hold of another run still going
 * (`isLive`), or any hold letting go (until its time: its holder is detaching or deleting the computer), refuses this
 * one in words naming it. A hold of `run`'s own at a higher epoch refuses this claim (fenced), including when a start is
 * absent during a rolling upgrade. The run's hold at this epoch or below can be taken over. The same applies to a hold
 * of an ended run or of `run`'s ID under a different known start. A takeover uses the
 * store's replaceIf on the
 * row as read, so of two that find the same holder only one replaces it, and one that finds the row changed (taken, or
 * let go) reads it again. Each take is its own row, so a hold taken over is no longer the old take's: its cleanup
 * (releasing, letGo) finds the row changed and does nothing. `until`: a hold that keeps others off until then from
 * the start (a delete's, which has no epoch).
 */
export async function holdAgentComputer(
  store: Holding,
  agentId: string,
  run: string,
  isLive: (holder: string) => Promise<boolean>,
  { epoch, started, until }: { readonly epoch?: number; readonly started?: number; readonly until?: number } = {},
): Promise<AgentComputerHold> {
  const key = holdKey(agentId);
  let mine: HoldRow = {
    v: 1,
    run,
    ...(epoch === undefined ? {} : { epoch }),
    ...(started === undefined ? {} : { started }),
    id: randomBytes(6).toString("hex"),
    at: new Date().toISOString(),
    ...(until === undefined ? {} : { until: new Date(until).toISOString() }),
  };
  // JSON.stringify of the hold this take wrote matches the stored text on both backends.
  const writeUnder = (row: HoldRow): RecordWriter => {
    const expected = JSON.stringify(row);
    return (change) => store.settings.moveAgentComputerRecord(agentId, expected, change);
  };
  const hold: AgentComputerHold = {
    run,
    recordWriter: () => writeUnder(mine),
    recordHeld: (computer) => writeUnder(mine)({ kind: "publish", value: recordOf(computer, "held", { run }) }),
    async releasing() {
      const next: HoldRow = { ...mine, until: new Date(Date.now() + HOLD_RELEASE_MS).toISOString() };
      if (!(await store.settings.replaceIf(key, mine, next))) return undefined;
      mine = next;
      const write = writeUnder(next);
      return { write, recordDetached: (computer) => write({ kind: "publish", value: recordOf(computer, "detached") }) };
    },
    async letGo() {
      await store.settings.removeIf(key, mine);
    },
  };
  for (let tries = 0; tries < 3; tries++) {
    const held = (await store.settings.putIfAbsent(key, mine)) as Partial<HoldRow> | null | undefined;
    const decision = agentComputerEvents.take(held, mine, Date.now);
    if (decision.action === "mine") return hold;
    if (decision.action === "fenced") throw fencedBy(run, decision.epoch, decision.mine);
    if (decision.action === "releasing") throw lettingGo(decision.holder);
    if (decision.action === "check-live" && (await isLive(decision.holder))) throw heldBy(decision.holder);
    // An ended run's hold (a removed run's of this id too), an earlier claim's of this run (or a row that names none):
    // replaced only while it is still the row read.
    if (await store.settings.replaceIf(key, held ?? null, mine)) return hold;
  }
  throw ownWords("this agent's own computer changed hands three times while this run claimed it: start this run again");
}

/**
 * `remove` (a provider's delete of the agent's computer `id`) under the agent's hold, taken as a delete of this server's,
 * so no run attaches the computer while it goes and none has it deleted from under it; then the agent's record goes,
 * where it still names that computer. Not taken (a run holds it): refused in words, and nothing is deleted. `due` is
 * asked again under the hold, since what decided the delete was read before it: an agent that wants its computer again
 * meanwhile (unarchived, persistent turned back on) keeps it, refused in words.
 */
export async function deleteUnderHold(
  store: Holding & { readonly runs?: Pick<Store["runs"], "get"> | undefined },
  agentId: string,
  id: string,
  due: () => Promise<boolean>,
  remove: () => Promise<Result<void>>,
): Promise<Result<void>> {
  let hold: AgentComputerHold;
  try {
    hold = await holdAgentComputer(store, agentId, `${DELETER}${randomBytes(6).toString("hex")}`, liveHolderOf(store), { until: Date.now() + HOLD_RELEASE_MS });
  } catch (error) {
    if (error instanceof HeldComputer) return { ok: false, error: { code: "refused", message: error.message } };
    throw error;
  }
  try {
    const forget = await prepareAgentComputerForget(store, agentId, id, hold.recordWriter());
    if (!(await due())) return { ok: false, error: { code: "refused", message: `the agent ${agentId} wants its computer again, so it is kept` } };
    const removed = await remove();
    if (removed.ok) await forget?.();
    return removed;
  } finally {
    await hold.letGo();
  }
}

/** The agent's computer as GET /agents/{agent_id} shows it, or null when it has none. */
export function agentComputerView(record: AgentComputerRecord | undefined): Record<string, unknown> | null {
  if (!record) return null;
  return {
    provider: record.provider,
    ...(record.image === undefined ? {} : { image: record.image }),
    id: record.id,
    name: record.name,
    state: record.state,
    ...(record.run === undefined ? {} : { run_id: record.run }),
    since: record.at,
    ...(record.why === undefined ? {} : { why: record.why }),
  };
}

type Agents = { agents: Pick<Store["agents"], "get" | "revision"> };

/** The image of the configuration a setting of `kind` on `provider` selects with `image` (the default one where it names
 *  none), as the claim records it: two settings that select one configuration are one computer. */
function configurationImage(provider: string, kind: string, image: string | undefined): string | undefined {
  const entry = PROVIDERS.find((one) => one.id === provider);
  if (!entry) return image;
  const settingKind = kind as ComputerSettingKind;
  return configurationOf(entry.capabilities.filter((one) => serves(one, settingKind)), image, entry.defaultImage?.[settingKind])?.image ?? image;
}

/** The size a computer setting asks for, as the claim records it (AgentComputerSize). */
export function agentComputerSize(computer: { readonly cpus?: unknown; readonly memory_mb?: unknown }): AgentComputerSize {
  return { ...(typeof computer.cpus === "number" ? { cpus: computer.cpus } : {}), ...(typeof computer.memory_mb === "number" ? { memory_mb: computer.memory_mb } : {}) };
}

/** The persistent setting the agent's current revision asks for (its provider, the image of the configuration it
 *  selects, and its size), or undefined when it asks for none (or the agent is archived, or this store has no such
 *  agent). */
async function wantedSetting(store: Agents, agentId: string): Promise<({ readonly provider: string; readonly image?: string } & AgentComputerSize) | undefined> {
  const agent = await store.agents.get(agentId);
  if (!agent || agent.archivedAt != null || agent.currentRevision === null) return undefined;
  const body = (await store.agents.revision(agent.currentRevision))?.body as { computer?: { kind?: string; provider?: string; image?: string; persistent?: boolean; cpus?: number; memory_mb?: number } } | undefined;
  const computer = body?.computer;
  if (computer?.persistent !== true || typeof computer.provider !== "string" || typeof computer.kind !== "string" || computer.kind === "none") return undefined;
  const image = configurationImage(computer.provider, computer.kind, computer.image);
  return { provider: computer.provider, ...(image === undefined ? {} : { image }), ...agentComputerSize(computer) };
}

/** Whether the agent still has a use for `computer` (its provider, image and size): it is here, not archived, and its
 *  current setting is persistent on that provider and image, at that size. */
export async function wantsComputer(store: Agents, agentId: string, computer: Pick<AgentComputerRecord, "provider" | "image" | "cpus" | "memory_mb">): Promise<boolean> {
  const wanted = await wantedSetting(store, agentId);
  return wanted !== undefined && wanted.provider === computer.provider && wanted.image === computer.image && wanted.cpus === computer.cpus && wanted.memory_mb === computer.memory_mb;
}

type Runs = { readonly runs?: Pick<Store["runs"], "get"> | undefined };

/** Whether the agent's hold keeps others off now: a run still going holds it, or a holder is letting it go. */
async function heldNow(store: Holding & Runs, agentId: string): Promise<boolean> {
  const held = (await store.settings.get(holdKey(agentId))) as Partial<HoldRow> | null | undefined;
  const decision = agentComputerEvents.holder(held, Date.now);
  if (decision.action === "free") return false;
  return decision.action === "releasing" || (await liveHolderOf(store)(decision.holder));
}

/**
 * The janitor's ownerGone for this server and one provider: an owner another server names is never gone to this one; one
 * of this server's is gone when its agent has no use for a computer of this provider (gone from the store, archived, or
 * its setting not persistent here) and no run holds its computer now (heldNow): a run's computer is never deleted from
 * under it, and that run's end deletes it. An owner with no server is no agent's of this server's, so never gone here.
 */
export function ownerGoneOf(store: Agents & Holding & Runs, serverId: string, provider: string): (owner: ComputerOwner) => Promise<boolean> {
  return async (owner) => {
    if (owner.server !== serverId) return false;
    if (await wantsOn(store, owner.agent, provider)) return false;
    return !(await heldNow(store, owner.agent));
  };
}

/** Whether the agent still has a use for a computer of `provider`: it is here, not archived, and persistent there. */
export async function wantsOn(store: Agents, agentId: string, provider: string): Promise<boolean> {
  return (await wantedSetting(store, agentId))?.provider === provider;
}

/**
 * Deletes an unwanted computer under an existing hold's writer or a delete hold taken here. The mark, removal and
 * failure update compare both the hold and the record. A failed delete keeps the record deleting with the provider's
 * words so reconcile or the janitor can retry.
 */
export async function reconcileAgentComputer(
  store: Agents & Holding & Runs,
  agentId: string,
  makeProvider: MakeProvider,
  write?: RecordWriter,
): Promise<Reconciled | undefined> {
  if (write) return deleteUnwanted(store, agentId, makeProvider, write);
  if (!(await unwantedRecord(store, agentId))) return undefined;
  let own: AgentComputerHold;
  try {
    own = await holdAgentComputer(store, agentId, `${DELETER}${randomBytes(6).toString("hex")}`, liveHolderOf(store), { until: Date.now() + HOLD_RELEASE_MS });
  } catch (error) {
    if (error instanceof HeldComputer) return undefined;
    throw error;
  }
  try {
    return await deleteUnwanted(store, agentId, makeProvider, own.recordWriter());
  } finally {
    await own.letGo();
  }
}

type MakeProvider = (provider: string, image: string | undefined) => Promise<Pick<ComputerProvider, "release">>;
type Reconciled = { readonly deleted: string } | { readonly failed: string };

/** The agent's record, where the agent has no use for its computer any more; else undefined. */
async function unwantedRecord(store: RecordReader & Agents, agentId: string) {
  const expected = await store.settings.agentComputerRecordText(agentId);
  if (expected === undefined) return undefined;
  const record = readRecord(JSON.parse(expected));
  return record && !(await wantsComputer(store, agentId, record)) ? { expected, record } : undefined;
}

/** Reconcile under the caller's hold, with the record read again after taking it. */
async function deleteUnwanted(store: RecordReader & Agents, agentId: string, makeProvider: MakeProvider, write: RecordWriter): Promise<Reconciled | undefined> {
  const found = await unwantedRecord(store, agentId);
  if (!found) return undefined;
  const { record, expected } = found;
  const deleting = recordOf(record, "deleting");
  if (!(await write({ kind: "replace", expected, value: deleting }))) return undefined;
  const marked = JSON.stringify(deleting);
  let why: string;
  try {
    const provider = await makeProvider(record.provider, record.image);
    const released = await provider.release({ id: record.id, name: record.name }, "delete");
    if (released.ok) {
      await write({ kind: "remove", expected: marked });
      return { deleted: record.name };
    }
    why = released.error.message;
  } catch (error) {
    why = error instanceof Error ? error.message : String(error);
  }
  await write({ kind: "replace", expected: marked, value: recordOf(record, "deleting", { why }) });
  return { failed: why };
}
