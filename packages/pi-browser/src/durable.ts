import { randomUUID } from "node:crypto";
import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTool, type Conversation, type ConversationDocToken, type ConversationId, type DocumentReader, type Extension, type Harness, type PromptSection, type SessionDocToken, type ToolExecutionApi, type ToolRegistration, type Tx } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Usage } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";
import { browserSection, browserToolsFor, listedFor } from "./core/contract.js";
import type { PictureRule } from "./core/images.js";
import { BrowserFailureError, QueuedReconnectAbort, closeDriver, DRIVER_ACK_BEFORE_KILL_MS, settledWithin, currentRecord, loadedNoPage, custodyTools, FIXED_SESSION_RELAUNCH, fenced, HANDED_BACK, newSessionRecord, notices, NAVIGATION_CAP, NOTHING_TO_HOLD, NOTHING_TO_SHOW, navigationRefusal, profileRefusal, relaunchRefusal, SESSION_REPLACED, sessionSpec, waitingForHuman, type AttachedSession, type CustodyPort, type DriverFactory, type FenceMark, type Overrides, type ToolOutput, NO_HANDOFF } from "./core/custody.js";
import { forModel } from "./durable/result.js";
import { blankTabUrl, TabOwners, type CallerPage } from "./core/caller-tabs.js";
import type { Decisions } from "./core/decisions.js";
import type { EvidenceSink } from "./core/evidence.js";
import { EffectObserver, effectDecider, observerFailure } from "./core/effects.js";
import { SendWatch, type SendMeter } from "./core/sends.js";
import { browserFailure, classifyBrowserError, isRefusal } from "./core/failures.js";
import type { DownloadsWorkspace } from "./core/downloads.js";
import type { RepeatGuard } from "./core/guard.js";
import { drivingGuarded } from "./core/driving-guard.js";
import { drivingGates, handsOn, keptFor, keptReason, personOn, rearmWhenLeft, type DrivingGate } from "./core/driving.js";
import { captureFor, planRestore, untilQuiet, vaultRuntime, type VaultOptions, type VaultRuntime } from "./vault-session.js";
import type { DrivingGates } from "./live-view/protocol.js";
import { pageTools, type BrowserToolImpls, type PageDriver, type ToolImpl } from "./core/tools.js";
import type { AttachTarget, BrowserConfig, BrowserProvider, InventoryRow, ObserverRow, PriceState, PriceTable, ReconcileReport, ReleaseReason, SessionChange, SessionCharge, SessionRecord, SessionRow, SessionsState, ToolUsage, HandoffPort, WorkspaceFiles } from "./core/host.js";
import { leaseTag, type LeaseRef } from "./core/lease.js";
import { createRedactor, hostLiveView, redactContent, redactDeep, scrubPageUrl, type Redact } from "./core/redact.js";
import { CREATE_DEADLINE_MS, DEFAULT_BROWSER_POLICY, idleTracker, keyedSerializer, providerKeyValues, type IdleTracker, type KeyedSerializer } from "./core/session-control.js";
import { custodyStore, now } from "./durable/store.js";
import { answerOf, clearJournal, cutOf, cutsOf, inChain, journalOf, owed } from "./durable/journal.js";
import { withinDeadline } from "./core/unanswered.js";
import { resolvePrices, sessionCharge, withEstimate } from "./core/usage.js";

export type { BrowserToolArgs, BrowserToolImpls, PageDriver, ToolCall, ToolImpl } from "./core/tools.js";
export type { DriverFactory, DriverOptions } from "./core/custody.js";

/** A host's step before a session is created at its provider (`BrowserExtensionOptions.beforeCreate`): the session's
 *  conversation, tag, meter start and commit, for a record of the host's beside it in the same store. */
export type BeforeCreate = (open: { conversationId: ConversationId; tag: string; createdAt?: string; commit<T>(change: (tx: Tx) => Promise<T>): Promise<T> }) => Promise<void>;

export type BrowserExtensionOptions<D extends PageDriver = PageDriver> = VaultOptions & {
  /** Default "browser"; a second plane installs a second extension under another name. */
  name?: string;
  /** The plane's sessions open on its agent's saved sign-ins (a host's kept profile): `run` tells the model so, for a page
   *  behind a sign-in. Default: whether a `sessionVault` is given. Without either, it claims cookies across pages only. */
  signIns?: boolean;
  /** Called per use: the provider for this conversation's plane. Holds the credentials in its closure; nothing it
   *  returns is committed. */
  provider: (target: { conversationId: ConversationId; plane: string; config: BrowserConfig }) => BrowserProvider | Promise<BrowserProvider>;
  driver: DriverFactory<D>;
  /** Implementations by contract name, over the package's own; a contract tool with no implementation is not listed. */
  tools?: Partial<BrowserToolImpls<D>>;
  evidence: EvidenceSink;
  /** The workspace `browser_downloads` writes files into, through the host's own file calls, which follow no link
   *  (DownloadsWorkspace); absent, it is not listed. */
  workspace?: (conversationId: ConversationId) => DownloadsWorkspace;
  /** Reaches a person for `browser_request_handoff`; absent, the tool is not listed. */
  handoff?: HandoffPort;
  /** Resolves `browser_upload` paths (workspaceFiles over a folder is one); absent, it is not listed. */
  files?: WorkspaceFiles;
  /** Live view and session status; a throw here never fails a call. */
  onSession?: (row: SessionRow, change: SessionChange) => void | Promise<void>;
  /** The person/model mutex shared with the live view (`createLiveView`'s `gates`); the default, the package's process-wide `drivingGates`, is the one the live view
   *  defaults to as well. Pass it here only together with the same registry there. */
  gates?: DrivingGates;
  /** A session runs without the effect observer its policy asked for; a throw here never fails a call. */
  onObserver?: (row: ObserverRow) => void | Promise<void>;
  prices?: Partial<PriceTable>;
  /** Each charge of a session's time, called in the commit that writes it on the session's record (`tx`), so a host that
   *  books it in that commit books what the record bills, once: at a browser call (`call`), what the session ran since its
   *  last charge; at its release, or when custody gives up releasing it (`final`, no `call`), what it ran since, topped up
   *  to the provider's minimum. Never for a session already billed in full. It must not throw: a throw fails that commit,
   *  and a call's charge is then carried by the session's next one. */
  onCharge?: (charge: SessionCharge, tx: Tx, call?: { callId: string }) => void | Promise<void>;
  /** A release by a session's tag ended sessions besides that session's own: a create retried behind the provider's API,
   *  or a create race of the session's tag, left them running, and no record bills their time. Their ids, so a host books
   *  what they ran, once a status read confirms each stopped, one whose release stopped it and then failed included. Each
   *  is saved on the session's inventory row (`owed`) before its stop is sent, until it is told: the session's own release
   *  confirms them, or a run open's reconcile for a row that ended lost or still owes one. Called again for an id only
   *  when a process ends between this call and the commit that takes it off the row. A throw here never fails the
   *  release. `madeAt`: when the provider made each of them (an ISO time, by id), where its tag lookup said
   *  (LeaseRef.madeAt), kept on the row with the id, so a later process hands it on too; absent when it said for none. */
  onRaceReleased?: (released: { conversationId: number; tag: string; ids: string[]; madeAt?: Record<string, string> }) => void | Promise<void>;
  /** Who of the conversation is calling, for a host whose sub-agents' calls reach these tools under their lead's
   *  conversation: a name for the sub-agent, the same at each of its calls; undefined for the lead. Each sub-agent then has
   *  a tab of its own in the one session, with a driver that keeps to it (DriverFactory.tabs; any other driver is shared,
   *  as without this). Its browser_release and browser_relaunch end its own tab alone, and the session is released once the
   *  last of them has let go and nobody else has it in use. */
  caller?: (api: ToolExecutionApi) => string | undefined;
  /** Exact strings to scrub from every output besides the built-in shapes, read at each use. The host's page
   *  redactor also runs on page reads and snapshots before their content is checked, clipped or filed. */
  redact?: { values: () => readonly string[]; page?: Redact };
  section?: { addendum?: string };
  /** What the browser's screenshots may be, for a host that does not trust what answers for the browser: `refused`, in the
   *  words the model reads, or a limit in pixels and bytes. Each capture is checked against it by its own header, without
   *  decoding it, before it is shown, filed or saved (core/images.ts PictureRule). It throws beside a `screenshot` in
   *  `tools`, which nothing here would hold to it. Absent: the package's own size limits. */
  pictures?: PictureRule;
  decisions?: Decisions;
  /** How long a create may still land at the provider after its caller stopped waiting; default 60 s. */
  createDeadlineMs?: number;
  /** The host's step between the session's record (state `creating`, its tag, in the inventory) reaching the store and
   *  the provider's create: a barrier that makes that record durable, a record of the host's own beside it in the same
   *  store (`commit`). Nothing is sent to the provider before it resolves; one that throws sends nothing, and the record
   *  ends there, nothing made. */
  beforeCreate?: BeforeCreate;
  /** How the request observer attaches (default `EffectObserver.open`); a seam for tests that have no Chrome. */
  openObserver?: typeof EffectObserver.open;
  /** The host's meter of the agent's sends (core/sends.ts): each session's send watch asks it once per agent action that
   *  sends, and a refusal fails the send before it leaves and is told to the model. Absent: nothing is counted. A session
   *  whose watch cannot attach is not used: what it sends could not be counted. */
  sends?: SendMeter;
  /** How the send watch attaches (default `SendWatch.open`); a seam for tests that have no Chrome. */
  openSendWatch?: typeof SendWatch.open;
  /** Called synchronously at two moments of a page action, for a host that kills the process there to test a resume:
   *  `browser.between-actions` once a page action's answer is committed, before the next page action dispatches, and
   *  `browser.action-returned` once the driver call returned (or threw) and the action's entry is marked finished,
   *  before pi commits its answer. A throw, or a rejected promise, is a process warning (`PI_BROWSER_CROSSING`) and
   *  never changes the call. */
  crossing?: (point: Crossing) => void;
};

type Crossing = "browser.between-actions" | "browser.action-returned";

export type BrowserExtensionHandle = {
  /** Install once per Harness, before `resume()`; select per conversation. */
  extension: Extension;
  docs: { Config: ConversationDocToken<BrowserConfig>; Sessions: ConversationDocToken<SessionsState>; Inventory: SessionDocToken<{ rows: Record<string, InventoryRow> }> };
  tools: readonly ToolRegistration[];
  /** The prompt text pi's section renders, for a host that hands these tools to another harness and writes its system
   *  prompt itself: for an agent whose tools are `tools` (by name), undefined when none is this extension's. `policy`: the
   *  idle release the conversation's Config holds, DEFAULT_BROWSER_POLICY's when not given. Render it in one place only:
   *  pi renders it for this extension already. */
  section(tools: readonly string[], policy?: { readonly idleReleaseS: number }): string | undefined;
  /** Shutdown path (pi has no conversation-end event): closes the conversation's drivers and commits `releasing` and a
   *  release task; it does not wait for the task. A commit that throws still releases the conversation's sessions at
   *  the provider, then rejects with the commit's error. */
  release(conversation: Conversation, reason: ReleaseReason, context: Context): Promise<void>;
  /** At run open, after install and before resume: every open lease is reconciled with its provider. */
  reconcile(harness: Harness, isActive: (conversationId: ConversationId) => boolean, context: Context): Promise<ReconcileReport>;
  /** Shutdown is release, `waitForIdle`, `drain`, close: resolves when none of this extension's release tasks is live. */
  drain(harness: Harness, context: Context, signal?: AbortSignal): Promise<void>;
  /** Drop in-memory driver attachments and idle timers (process exit). It first waits (30 s at most) for this process's
   *  `close` releases that no `drain` since covered to reach the provider. Over a healthy store it releases nothing; over
   *  one that failed (a release commit of this process threw, or the Session ended failed) it releases every session
   *  this process still owns at the provider. */
  close(): Promise<void>;
  /** A sub-agent of the conversation ended (BrowserExtensionOptions.caller): its tabs close, and the other callers' tabs
   *  stay, as does the session, which goes by its idle release as before (this starts no idle window anew). While a person's
   *  hands are on the browser the tabs wait for them, and a sub-agent that has begun again by then keeps them: a call of
   *  its own drops the waiting end, and so does the host aborting `context`, which it does when it hears of new work
   *  before any call. One that calls after its tabs closed gets a new blank one, and is told. */
  endCaller(conversation: Pick<Conversation, "id" | "commit">, caller: string, context: Context): Promise<void>;
  /** How many conversations the extension still holds in-memory state for: a repeat guard, an idle timer or a queued call. */
  retained(): number;
  /** Keeps session `tag` from its idle release while the run waits for its person's answer (the host bounds that wait):
   *  an idle window that ends meanwhile releases nothing. The returned function lets it go, once; when the last keep on
   *  the tag goes, its idle window starts again from then. Releases for any other reason (the tool, a close, its end)
   *  are not held. */
  keepForPerson(tag: string): () => void;
  /** Bills each session of the conversation still open (live, held, or releasing: its release asked, not yet confirmed)
   *  through now, not final, in one commit that moves each one's `chargedThrough` with its charge (onCharge): what a host
   *  that stops waiting on a release books of the time known so far. The release's own charge, when it lands, bills only
   *  the time after it, and an `at` before it bills nothing and says so (SessionCharge.overbookedS). Resolves to the
   *  sessions charged. */
  charge(conversation: Pick<Conversation, "id" | "commit">, context: Context): Promise<number>;
};

export { CONFIRM_POLLS, RELEASE_ATTEMPTS } from "./durable/store.js";
export { HANDOFF_POLL_MS } from "./core/custody.js";

const PLANE = "default";
/** The serializer key one session's page actions take their turns on, when callers share it. It may be waited for under the
 *  session's key, so what runs under it never takes that key. */
const actionKey = (cid: ConversationId) => `${cid}:act`;
const CLOSE_TABS_MS = 10_000;
/** A repeat guard's conversation: its key is the conversation's id, or that with a sub-agent's name. */
const conversationOf = (guard: number | string): number => (typeof guard === "number" ? guard : Number(guard.split("\n")[0]));
const SUB_RELAUNCH_SETTINGS = browserFailure("refused", "browser_relaunch: you are a sub-agent, so your relaunch opens a new tab in the run's one browser session, which keeps that session's settings. Verified and geolocation need a new session, which only the lead can launch. Nothing was relaunched; call it without them.");
const UNCONFIGURED: BrowserConfig = { label: "", run: "", policy: DEFAULT_BROWSER_POLICY };
const HANDOFF_ENDED = new BrowserFailureError(browserFailure("session_ended", "The browser session left the person's hands before their answer could be waited on. Your next browser call opens a fresh session; take a snapshot there before acting.", { retryable: true }));
const NOT_CONFIGURED = new BrowserFailureError(browserFailure("browser_unavailable", "This conversation has no browser configuration, so no browser can be launched here; use web_fetch or another source."));
const emptySessions = (): SessionsState => ({ current: {}, sessions: [], notice: null });

async function drainReleases(name: string, harness: Harness, context: Context, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const drained = (async () => {
    for (;;) {
      const live = (await harness.inspect(context)).tasks.filter((task) => task.record.kind === `${name}.release`);
      if (!live.length) return;
      await Promise.all(live.map((task) => harness.waitForTask(task.record.id, context)));
    }
  })();
  if (!signal) return drained;
  const done = new AbortController();
  try {
    await Promise.race([drained, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true, signal: done.signal }))]);
  } finally {
    done.abort();
  }
}
const open = (record: SessionRecord | null | undefined) => record?.state === "live" || record?.state === "creating";
const releasable = (record: SessionRecord | null | undefined, reason: ReleaseReason) => open(record) || (record?.state === "held" && reason !== "idle");
const waiting = (record: SessionRecord) => new BrowserFailureError(waitingForHuman(record.handoff!));

/** How long a release the store could not record may take at the provider. */
const DIRECT_RELEASE_MS = 30_000;
/** How long close waits to learn whether a Session that began closing failed. */
const FAILED_END_MS = 5_000;
/** How long close, with no drain before it, waits for this process's close releases to reach the provider, as a direct
 *  release may take. */
const CLOSE_STOP_MS = DIRECT_RELEASE_MS;

type Scope = { cid: ConversationId; plane: string;
  caller?: string; context: Context; read: DocumentReader; signal: AbortSignal; released?: AbortSignal; commit<T>(change: (tx: Tx) => Promise<T>): Promise<T>; keep(slot: string, value: string): Promise<string> };
/** A session this process attached, until its release is confirmed: what a release the store cannot record lets go of. */
type Owned = { cid: ConversationId; provider: BrowserProvider; ref: LeaseRef };
/** A call's hold on a session, from the turn that attached it until the call ends. */
type InUse = { tag: string; caller: string | undefined };
/** What one call holds; `over` once it ended, so an attach that finishes after its cancelled call holds nothing. */
type CallUse = { over: boolean; held: InUse[] };
/** Bills `record` through `at` in the commit `tx` (sessionCharge), and tells the host (onCharge): what was charged, or null
 *  for a record already billed in full. */
type Bill = (tx: Tx, conversationId: ConversationId, record: SessionRecord, at: string, final: boolean, call?: { callId: string }) => Promise<ToolUsage | null>;
type Readers<D extends PageDriver> = { options: BrowserExtensionOptions<D>; redact: Redact; Config: ConversationDocToken<BrowserConfig> };
type PendingAttachment = { release: AbortController; relaunch: boolean };
type Custody<D extends PageDriver> = Readers<D> & {
  name: string;
  Sessions: ConversationDocToken<SessionsState>;
  store: ReturnType<typeof custodyStore>;
  bill: Bill;
  held: Attachments<D>;
  /** The host's session vault, when it gave one. */
  vault: VaultRuntime | null;
  fences: Map<string, FenceMark>;
  serial: KeyedSerializer;
  /** Session acquisitions already queued or waiting for interception, by serializer key. */
  attaching: Map<string, Set<PendingAttachment>>;
  idle: IdleTracker<ConversationId>;
  /** The poll of each session an idle release kept for a person (#1098), by tag: stopped when the session is released. */
  leaving: Map<string, () => void>;
  /** Sessions kept from an idle release while the run waits for its person's answer (keepForPerson), by tag: how many keeps. */
  waiting: Map<string, number>;
  using: Set<InUse>;
  /** The end of each sub-agent not yet carried out, by conversation and name: a call of its own drops it (endCaller). */
  ends: Map<string, object>;
  guards: Map<number | string, RepeatGuard>;
  /** By tag; an entry ends when the store confirms the session released. */
  owned: Map<string, Owned>;
  /** A release commit of this process threw: the store is not trusted to record one, so close releases what is owned. */
  failed: boolean;
  /** By tag, a close release this process committed whose task has not yet had the provider release the session.
   *  `drained`: a drain the host called after it was recorded covered it, so close does not wait for it again. */
  stops: Map<string, { stopped: Promise<void>; stop: () => void; drained: boolean }>;
  /** pi-durable 1.2 on: whether the Session ended because a storage error failed it, once it has begun closing. */
  ending: { closing: boolean; failed: Promise<boolean> } | null;
  opened: { harness: Harness; context: Context } | null;
  /** This process's custody: a journal entry written by another one belongs to a resumed run. */
  incarnation: string;
};

class Attachments<D extends PageDriver> {
  private readonly drivers = new Map<string, D>();
  private readonly observers = new Map<string, EffectObserver | null>();
  private readonly watches = new Map<string, SendWatch>();

  private readonly owners = new Map<string, TabOwners>();

  /** One driver for each session and caller: the lead's by the tag alone. */
  private static key(tag: string, caller: string | undefined): string {
    return caller === undefined ? tag : `${tag}\n${caller}`;
  }

  private keys(tag: string): string[] {
    return [...this.drivers.keys()].filter((key) => key === tag || key.startsWith(`${tag}\n`));
  }

  driver(tag: string, caller?: string): D | undefined {
    return this.drivers.get(Attachments.key(tag, caller));
  }

  tabOwners(tag: string): TabOwners | undefined {
    return this.owners.get(tag);
  }

  /** The session's tab owners, made of what its record saved the first time it is attached here. */
  ownersOf(tag: string, record: SessionRecord | undefined): TabOwners {
    let owners = this.owners.get(tag);
    if (!owners) {
      owners = new TabOwners(record?.callers);
      if (record?.state === "held") owners.handover = { by: record.handoffBy };
      owners.leadUsed = record?.leadUsed === true;
      this.owners.set(tag, owners);
    }
    return owners;
  }

  forgetSnapshots(tag: string): void {
    for (const key of this.keys(tag)) this.drivers.get(key)!.forgetSnapshots?.();
  }

  observer(tag: string): EffectObserver | null | undefined {
    return this.observers.get(tag);
  }

  watch(tag: string): SendWatch | undefined {
    return this.watches.get(tag);
  }

  private readonly captures = new Map<string, () => Promise<void>>();

  attach(tag: string, driver: D, observer: EffectObserver | null, capture: (() => Promise<void>) | null = null, watch: SendWatch | null = null, caller?: string): void {
    this.observers.set(tag, observer);
    if (watch) this.watches.set(tag, watch);
    else this.watches.delete(tag);
    this.drivers.set(Attachments.key(tag, caller), driver);
    if (capture && !this.captures.has(tag)) this.captures.set(tag, capture);
  }

  /** The vault capture of this session, if it has one: run while its browser still exists. It outlives the driver's attachment (a session held for a person has none) and ends with the session's release. */
  async capture(tag: string): Promise<void> { await this.captures.get(tag)?.(); }

  forget(tag: string): void {
    this.captures.delete(tag);
    this.owners.delete(tag);
  }

  async detach(tag: string): Promise<void> {
    const drivers = this.keys(tag).map((key) => { const driver = this.drivers.get(key)!; this.drivers.delete(key); return driver; });
    this.observers.get(tag)?.close();
    this.observers.delete(tag);
    this.watches.get(tag)?.close();
    this.watches.delete(tag);
    await Promise.all(drivers.map(closeDriver));
  }

  /** Let go of a dead driver connection and nothing else: a healthy observer stays attached, so a page that sends
   *  something before the next call is still held. When the observer is dead too, both go. */
  async detachDriver(tag: string, caller?: string): Promise<void> {
    if (this.observers.get(tag)?.closed || this.watches.get(tag)?.closed) return this.detach(tag);
    const key = Attachments.key(tag, caller);
    const driver = this.drivers.get(key);
    this.drivers.delete(key);
    if (driver) await closeDriver(driver);
  }

  tags(): string[] {
    return [...new Set([...[...this.drivers.keys()].map((key) => key.split("\n")[0]!), ...this.observers.keys()])];
  }
}

async function configOf<D extends PageDriver>(c: Readers<D>, read: DocumentReader, cid: ConversationId, context: Context): Promise<BrowserConfig> {
  const config = await read.snapshot(c.Config, cid, context);
  if (!config?.run) throw NOT_CONFIGURED;
  return config as BrowserConfig;
}

async function providerOf<D extends PageDriver>(c: Readers<D>, read: DocumentReader, cid: ConversationId, plane: string, context: Context): Promise<BrowserProvider> {
  return c.options.provider({ conversationId: cid, plane, config: await configOf(c, read, cid, context) });
}
/** The two lookups for the conversation and plane a tool call runs in. */
const scopeConfig = <D extends PageDriver>(c: Readers<D>, scope: Scope) => configOf(c, scope.read, scope.cid, scope.context);
const scopeProvider = <D extends PageDriver>(c: Readers<D>, scope: Scope) => providerOf(c, scope.read, scope.cid, scope.plane, scope.context);

const rowOf = (cid: ConversationId, record: SessionRecord): InventoryRow =>
  ({ tag: record.tag, conversationId: cid, plane: record.plane, provider: record.provider, resourceId: record.resourceId, state: record.state });

async function emitObserver<D extends PageDriver>(c: Readers<D>, row: ObserverRow): Promise<void> {
  try { await c.options.onObserver?.(row); } catch {}
}

/** The host's crossing: called synchronously; what it throws or rejects with is reported and never reaches the call. */
function cross<D extends PageDriver>(c: Readers<D>, point: Crossing): void {
  const crossing = c.options.crossing;
  if (!crossing) return;
  const warn = (error: unknown) => process.emitWarning(`pi-browser: the host's crossing threw at ${point}; the call goes on: ${error instanceof Error ? error.message : String(error)}`, { code: "PI_BROWSER_CROSSING" });
  // Promise.resolve, not instanceof: a promise from another realm (node:vm) is caught too.
  try { Promise.resolve(crossing(point) as unknown).catch(warn); } catch (error) { warn(error); }
}

async function emit<D extends PageDriver>(c: Readers<D>, cid: ConversationId, label: string, record: SessionRecord, change: SessionChange, provider?: BrowserProvider): Promise<void> {
  if (!c.options.onSession) return;
  try {
    const ref = record.resourceId === null ? null : { id: record.resourceId, tag: record.tag };
    const view = change !== "released" && ref && provider?.liveView ? await provider.liveView(ref) : null;
    const liveView = view && hostLiveView(view, c.redact);
    await c.options.onSession({ conversationId: cid, label, session: record, liveView }, change);
  } catch {}
}

async function stateOf<D extends PageDriver>(c: Custody<D>, scope: Pick<Scope, "read" | "cid" | "context">): Promise<SessionsState> {
  return ((await scope.read.snapshot(c.Sessions, scope.cid, scope.context)) as SessionsState | undefined) ?? emptySessions();
}

const failure = (error: unknown, scope: Scope, redact: Redact) =>
  error instanceof BrowserFailureError ? error : new BrowserFailureError(classifyBrowserError(error, false, { aborted: scope.signal.aborted, redact }));

const needsHold = (policy: BrowserConfig["policy"]["actions"]) => policy === "ask" || policy === "deny";
const noHold = browserFailure("browser_unavailable", "The browser's request observer could not hold requests as required by this run's action policy.", { retryable: true });

/** Interrupt only acquisition, never a decision already recording or the provider's create/commit. */
function interruptSetup<D extends PageDriver>(c: Custody<D>, key: string): void {
  for (const { release } of c.attaching.get(key) ?? []) release.abort(new BrowserFailureError(SESSION_REPLACED));
}

const setupSignal = (scope: Scope, signal = scope.signal) => scope.released ? AbortSignal.any([signal, scope.released]) : signal;

/** `bound`, when given, limits the attach beside the call's own signal (a reconnect's budget); the check for a session the
 *  provider ended keeps the call's own. */
async function attachLive<D extends PageDriver>(c: Custody<D>, scope: Scope, record: SessionRecord, bound?: AbortSignal): Promise<D | null> {
  // A live session reused, resumed by another process or kept across a change of policy, meets the navigation check a new one
  // meets at create: a policy its provider cannot enforce is refused, and so is an allow list the session was not started under,
  // never browsed under because the session already existed.
  const { navigation, actions } = (await scopeConfig(c, scope)).policy;
  if (navigation) {
    const refusal = navigationRefusal({ navigation }, await scopeProvider(c, scope), { applied: record.settings.navigationAllow });
    if (refusal) throw new BrowserFailureError(refusal);
  }
  const held = c.held.driver(record.tag, scope.caller);
  const observer = c.held.observer(record.tag);
  const signal = bound ? AbortSignal.any([scope.signal, bound]) : scope.signal;
  // A parallel call may be deciding a request while a child target joins. Wait for setup without
  // tearing down that call's hold, even when this read is cancelled or the child fails to attach.
  if (held && needsHold(actions) && observer && !observer.closed && !observer.holding) {
    await observer.waitForInterception(setupSignal(scope, signal));
  }
  scope.released?.throwIfAborted();
  signal.throwIfAborted();
  if (held && !observer?.closed && !c.held.watch(record.tag)?.closed && (!needsHold(actions) || observer?.holding)) return held;
  if (held && needsHold(actions) && observer?.inUse && !observer.closed) throw new BrowserFailureError(noHold);
  if (held) await c.held.detach(record.tag);
  const provider = await scopeProvider(c, scope);
  const ref: LeaseRef = { id: record.resourceId!, tag: record.tag };
  const open = () => connect(c, bound ? { ...scope, signal } : scope, provider, ref);
  try {
    // A sub-agent's first driver opens a tab, which the observer has to take in: between two actions, never under one that
    // requires a hold.
    return await (scope.caller !== undefined && needsHold(actions) ? c.serial.run(actionKey(scope.cid), open) : open());
  } catch (error) {
    scope.released?.throwIfAborted();
    if (!(await markEnded(c, scope, record, provider))) throw failure(error, scope, c.redact);
    return null;
  }
}

function showTabs<D extends PageDriver>(c: Custody<D>, provider: BrowserProvider, ref: LeaseRef, record: SessionRecord | undefined): TabOwners {
  const owners = c.held.ownersOf(ref.tag, record);
  const look = () => provider.liveViewShows?.(ref, owners.view);
  owners.changed = look;
  look();
  return owners;
}

async function connect<D extends PageDriver>(c: Custody<D>, scope: Scope, provider: BrowserProvider, ref: LeaseRef, afterAttach: ((target: AttachTarget) => Promise<void>) | null = null, vaulted = true, holdBack?: string): Promise<D> {
  const config = await scopeConfig(c, scope);
  const { actions: policy, batchTimeoutMs } = config.policy;
  c.owned.set(ref.tag, { cid: scope.cid, provider, ref });
  const target = await provider.attach(ref, scope.signal);
  // A kept sign-in is put back before the driver, and so before any page, attaches.
  if (afterAttach) await afterAttach(target);
  // The send watch attaches before the driver, so the driver's first action is watched; a healthy one is kept. One that
  // cannot attach leaves the session unused: what it sends could not be counted.
  const keptWatch = c.held.watch(ref.tag);
  const meter = c.options.sends;
  const openWatch = c.options.openSendWatch ?? SendWatch.open.bind(SendWatch);
  const watch = !meter ? null : keptWatch && !keptWatch.closed ? keptWatch : await openWatch(target, meter).catch(() => null);
  if (meter && !watch) throw new BrowserFailureError(browserFailure("browser_unavailable", "The browser's send watch could not attach, and this run counts what its browser sends; the browser is not used without it.", { retryable: true }));
  // A watch opened here and left unheld by a failure below is closed, so no retry leaves a second one on the browser.
  const dropWatch = () => { if (watch && watch !== keptWatch) watch.close(); };
  let driver: D;
  let owners: TabOwners | undefined;
  try {
    if (c.options.caller && c.options.driver.tabs) owners = showTabs(c, provider, ref, (await stateOf(c, scope)).sessions.find((r) => r.tag === ref.tag));
    driver = await c.options.driver(target, scope.signal, { batchTimeoutMs, ...(watch ? { input: () => watch.input() } : {}), ...(owners ? { tabs: owners.for(scope.caller) } : {}) });
  } catch (error) {
    dropWatch();
    throw error;
  }
  let unattached: unknown = null;
  // A healthy observer that outlived its driver's connection is kept, not opened a second time.
  const kept = c.held.observer(ref.tag);
  const open = c.options.openObserver ?? EffectObserver.open.bind(EffectObserver);
  const signal = setupSignal(scope);
  const observer = kept && !kept.closed ? kept : policy ? await open(target, policy === "allow" ? null : effectDecider(policy, c.options.decisions), batchTimeoutMs,
    { requireRecording: needsHold(policy), signal }).catch((error) => { unattached = error; return null; }) : null;
  // A reconnect may have replaced just the driver. Only this new attachment owns its cleanup.
  if (needsHold(policy) && observer && observer === kept && !observer.closed && !observer.holding) {
    try { await observer.waitForInterception(signal); }
    catch (error) { dropWatch(); await closeDriver(driver); throw error; }
  }
  // Allow can tolerate an observer outage. Cancellation or an expired reconnect budget ends the whole attach.
  if (signal.aborted || (needsHold(policy) && (!observer?.holding || observer.closed))) {
    if (observer !== kept || (!signal.aborted && !observer?.inUse)) observer?.close();
    dropWatch();
    await closeDriver(driver);
    signal.throwIfAborted();
    throw new BrowserFailureError(noHold);
  }
  // The capture reads the conversation's CURRENT vault target when it runs, not the one at create: a host may set it mid-run, once it knows the site, and may take it away
  // (a read that succeeds and finds none means "do not keep this session"). Only a read that fails falls back to the target the session was created with.
  const currentVault = async () => {
    if (!c.opened) return config.vault;
    try { return (await c.opened.harness.snapshot(c.Config, scope.cid, c.opened.context))?.vault; } catch { return config.vault; }
  };
  c.held.attach(ref.tag, driver, observer, c.vault ? captureFor(c.vault, currentVault, provider, ref, { vaulted, ...(holdBack ? { holdBack } : {}), gate: () => personOn(c.options.gates ?? drivingGates, ref.tag) }) : null, watch, scope.caller);
  if (policy === "allow" && !observer) await emitObserver(c, { conversationId: scope.cid, label: config.label, tag: ref.tag, session_id: ref.id, policy, code: observerFailure(unattached) });
  return driver;
}

async function markEnded<D extends PageDriver>(c: Custody<D>, scope: Scope, record: SessionRecord, provider: BrowserProvider): Promise<boolean> {
  const status = await provider.status({ id: record.resourceId!, tag: record.tag }, scope.signal).catch(() => "running" as const);
  if (status !== "gone" && status !== "stopped") return false;
  await scope.commit((tx) => c.store.move(tx, rowOf(scope.cid, record), { state: "released", reason: "ended", at: now() }));
  await c.held.detach(record.tag);
  await c.store.emitReleased(scope.cid, record.tag, scope.read, scope.context);
  return true;
}

async function refuseHeld<D extends PageDriver>(c: Custody<D>, scope: Scope, record: SessionRecord | null | undefined): Promise<void> {
  if (record?.state === "held" && !(await markEnded(c, scope, record, await scopeProvider(c, scope)))) throw waiting(record);
}

async function settleCreating<D extends PageDriver>(c: Custody<D>, scope: Scope, record: SessionRecord): Promise<void> {
  const provider = await scopeProvider(c, scope);
  try { await c.store.bindByTag(provider, rowOf(scope.cid, record), scope.commit, scope.signal); } catch (error) { throw failure(error, scope, c.redact); }
}

function checkedSpec(config: BrowserConfig, provider: BrowserProvider, tag: string, overrides: Overrides) {
  const spec = sessionSpec(config, tag, overrides);
  const unsupported = profileRefusal(spec, provider.caps) ?? navigationRefusal(spec, provider);
  if (unsupported) throw new BrowserFailureError(unsupported);
  return spec;
}

async function create<D extends PageDriver>(c: Custody<D>, scope: Scope, overrides: Overrides, presetTag?: string): Promise<{ record: SessionRecord; driver: D }> {
  const config = await scopeConfig(c, scope);
  const provider = await c.options.provider({ conversationId: scope.cid, plane: scope.plane, config });
  const tag = presetTag ?? leaseTag("ar", config.run, scope.cid, (await stateOf(c, scope)).sessions.length + 1);
  const spec = checkedSpec(config, provider, tag, overrides);
  const plan = await planRestore(c.vault, config.vault, provider, spec);
  const record = newSessionRecord({ plane: scope.plane, tag, provider: provider.name, spec, at: now(), honours: provider.caps.settings });
  const row = rowOf(scope.cid, record);
  await scope.commit(async (tx) => {
    const state = await tx.doc(c.Sessions, scope.cid);
    state.sessions.push(record);
    state.current[scope.plane] = state.sessions.length - 1;
    await c.store.begin(tx, row);
  });
  // The host's barrier, with the record in the store: nothing is created at the provider until it is through.
  if (c.options.beforeCreate) {
    try {
      await c.options.beforeCreate({ conversationId: scope.cid, tag, createdAt: record.createdAt, commit: scope.commit });
    } catch (error) {
      await scope.commit((tx) => c.store.move(tx, row, { state: "released", reason: "create_failed", at: now() })).catch(() => undefined);
      await c.store.emitReleased(scope.cid, tag, scope.read, scope.context).catch(() => undefined);
      throw failure(error, scope, c.redact);
    }
  }
  // An answer lost on the way back is not a session that never started: it is settled by its tag.
  const ref = await provider.create(plan.spec, scope.signal).then(
    async (made) => {
      // Owned before it is recorded: a store that cannot record it still lets close release it.
      c.owned.set(tag, { cid: scope.cid, provider, ref: made });
      await scope.commit((tx) => c.store.move(tx, row, { state: "live", resourceId: made.id, at: now() }));
      return made;
    },
    async (error) => {
      // A 401 or 403 is the provider's own answer that nothing was made: the record ends at once, with no lookup by tag
      // and no release delayed for a create that might still land.
      if (isRefusal(error)) {
        await scope.commit((tx) => c.store.move(tx, row, { state: "released", reason: "create_failed", at: now() }));
        await c.store.emitReleased(scope.cid, tag, scope.read, scope.context);
        throw failure(error, scope, c.redact);
      }
      const found = await provider.findByTag(tag, scope.signal).catch(() => []);
      // The session found by its tag is the one kept (bindByTag releases the others first), and it is owned before it is
      // recorded, as a create's own answer is: a store that cannot record it still lets close release it.
      if (found[0]) c.owned.set(tag, { cid: scope.cid, provider, ref: found[0] });
      return (await c.store.bindByTag(provider, row, scope.commit, scope.signal, found)) ?? Promise.reject(failure(error, scope, c.redact));
    });
  const live: SessionRecord = { ...record, state: "live", resourceId: ref.id };
  try {
    const driver = await connect(c, scope, provider, ref, plan.afterAttach, plan.vaulted, plan.holdBack);
    await emit(c, scope.cid, config.label, live, "launched", provider);
    return { record: live, driver };
  } catch (error) { throw failure(error, scope, c.redact); }
}

async function acquire<D extends PageDriver>(c: Custody<D>, scope: Scope, bound?: AbortSignal): Promise<{ record: SessionRecord; driver: D; note: string | null }> {
  let note: string | null = null;
  for (let turn = 0; turn < 4; turn += 1) {
    const record = currentRecord(await stateOf(c, scope), scope.plane);
    if (record?.state === "held") {
      await refuseHeld(c, scope, record);
      note = notices.ended(record.lastUrl);
    } else if (record?.state === "live") {
      const driver = await attachLive(c, scope, record, bound);
      if (driver) return { record, driver, note };
      note = notices.ended(record.lastUrl);
    } else if (record?.state === "creating") {
      await settleCreating(c, scope, record);
    } else {
      return { ...(await create(c, scope, {})), note };
    }
  }
  throw new Error(`browser custody for conversation ${scope.cid} did not settle`);
}

/** Custody's notice is kept in the call's memo before it is cleared, so a call rerun after a crash still tells it. */
async function attached<D extends PageDriver>(c: Custody<D>, scope: Scope, record: SessionRecord, driver: D, note: string | null): Promise<AttachedSession<D>> {
  const state = await stateOf(c, scope);
  const config = await scopeConfig(c, scope);
  const sub = scope.caller;
  let fresh = state.sessions.find((r) => r.tag === record.tag) ?? record;
  // A sub-agent is told of its own tab; the conversation's notice waits for the lead.
  const own = sub === undefined ? null : callerView(state, scope.plane, fresh, sub, config.policy.idleReleaseS);
  const notice = await scope.keep("notice", own ? own.notice : [note, state.notice].filter(Boolean).join(" "));
  if (sub === undefined && state.notice !== null) await scope.commit(async (tx) => { (await tx.doc(c.Sessions, scope.cid)).notice = null; });
  await saveTabs(c, scope, record.tag, sub);
  if (own) fresh = own.record;
  // The lead's page is the record's; a sub-agent's navigation never says the lead loaded one.
  else if (fresh.callers && fresh.lastUrl === null) fresh = { ...fresh, navigation: [] };
  const every = await cutsOf(c, scope, journalOf(state, scope.plane));
  const cuts = sub === undefined ? every : every.filter((cut) => cut.caller === sub);
  const interrupted = cutOf(cuts);
  const provider = await c.options.provider({ conversationId: scope.cid, plane: scope.plane, config });
  const fence = fresh.fence ?? 0;
  const effects = c.held.observer(record.tag) ?? null;
  // Interception can change while a call waits for the driver or commits its journal. Check at the driver boundary too.
  const requireHold = needsHold(config.policy.actions);
  const guarded = fenced(c.options.caller ? forgettingAll(driver, () => c.held.forgetSnapshots(record.tag)) : driver, fence, () => c.fences.get(record.tag), () => requireHold && (!effects?.holding || effects.closed) ? noHold : undefined);
  return { driver: guarded, tag: record.tag, sessionId: fresh.resourceId!, record: fresh, notice: notice || null, interrupted, cuts, recorded: Boolean(provider.recordings), effects, sends: c.held.watch(record.tag) ?? null, fence, downloads: provider.downloads ?? null, replaced: own ? own.replaced : replacedOf(state, scope.plane, fresh) };
}

/** A person's input changes the browser, not one tab: every caller's snapshot ids go. */
const forgettingAll = <D extends PageDriver>(driver: D, forgetSnapshots: () => void): D =>
  new Proxy(driver, { get: (target, key) => key === "forgetSnapshots" ? forgetSnapshots : Reflect.get(target, key) });

/** The session as one sub-agent has it: its own last page, and what it is told of a tab it had and no longer has. */
function callerView(state: SessionsState, plane: string, record: SessionRecord, caller: string, idleS: number): { record: SessionRecord; notice: string; replaced: AttachedSession<PageDriver>["replaced"] } {
  const mine = record.callers?.[caller];
  const url = mine?.lastUrl ?? null;
  const view: SessionRecord = { ...record, lastUrl: url, navigation: url === null ? [] : [{ at: record.createdAt, url }] };
  if (mine?.closed) return { record: view, notice: notices.tabClosed(url), replaced: null };
  if (mine?.lastUrl !== undefined) return { record: view, notice: "", replaced: null };
  // Its first call on this session: what became of the one it was on before.
  const on = state.sessions.filter((r) => r.plane === plane);
  const before = on.slice(0, on.findIndex((r) => r.tag === record.tag)).reverse().find((r) => r.callers?.[caller]);
  if (!before) return { record: view, notice: "", replaced: null };
  const last = before.callers![caller]!.lastUrl ?? null;
  const reason = before.releaseReason;
  const notice = reason === "idle" || reason === "close" ? notices.released(reason, last, idleS)
    : reason === "lost" ? notices.unreachable(last)
    : reason === "ended" ? notices.ended(last) : notices.replaced(last);
  return { record: view, notice, replaced: reason === "idle" || reason === "close" || reason === "lost" ? { reason, at: before.endedAt, lastUrl: last } : null };
}

/** Writes on the session's record which tabs are whose, where they changed. `caller`: a sub-agent whose call this attaches,
 *  so its first is known from its later ones. */
async function saveTabs<D extends PageDriver>(c: Custody<D>, scope: Pick<Scope, "commit" | "cid" | "read" | "context">, tag: string, caller: string | undefined): Promise<void> {
  const owners = c.held.tabOwners(tag);
  if (!owners) return;
  const known = caller === undefined ? undefined : (await stateOf(c, scope)).sessions.find((r) => r.tag === tag)?.callers?.[caller];
  const first = caller !== undefined && (known === undefined || known.lastUrl === undefined || known.closed === true);
  if (!owners.dirty && !first) return;
  await editState(c, scope, (state) => {
    const record = state.sessions.find((r) => r.tag === tag);
    if (!record) return;
    // Read as the commit is made, so a later write never carries older tabs.
    owners.dirty = false;
    const tabs = owners.saved();
    const callers: Record<string, CallerPage> = { ...record.callers };
    for (const [name, page] of Object.entries(callers)) callers[name] = { ...page, tabs: tabs[name]?.tabs ?? [], ...(tabs[name]?.tab === undefined ? {} : { tab: tabs[name]!.tab }) };
    for (const [name, page] of Object.entries(tabs)) callers[name] ??= { ...page };
    if (caller !== undefined) {
      const { closed: _closed, ...page } = callers[caller] ?? { tabs: [] };
      callers[caller] = { ...page, lastUrl: page.lastUrl ?? null };
    }
    if (Object.keys(callers).length) record.callers = callers;
  }).catch((error: unknown) => {
    owners.dirty = true;
    throw error;
  });
}

async function closeTabs<D extends PageDriver>(c: Custody<D>, provider: BrowserProvider, ref: LeaseRef, signal: AbortSignal, pick: Parameters<NonNullable<DriverFactory["tabs"]>["close"]>[1]): Promise<void> {
  const target = await provider.attach(ref, signal);
  const work = c.options.driver.tabs!.close(target, pick);
  if (await settleWithin(work.then(() => true), CLOSE_TABS_MS, false)) return;
  work.catch(() => undefined);
  throw new Error("the browser did not close the tabs in time");
}

/** Whether `caller` has a tab open in the session's browser, by the browser's own list: closeTabs, told to close none. */
async function hasTab<D extends PageDriver>(c: Custody<D>, scope: Scope, record: SessionRecord, caller: string | undefined): Promise<boolean> {
  const owners = c.held.ownersOf(record.tag, record);
  let found = false;
  await closeTabs(c, await scopeProvider(c, scope), { id: record.resourceId!, tag: record.tag }, scope.signal, (listed) => {
    found = owners.own(caller, listed).length > 0;
    return [];
  });
  return found;
}

/** Closes one sub-agent's tabs and lets its driver go. `ended`: it is told so if it calls again. Answers whether it had a
 *  tab, and whether anyone else has the session in use: another sub-agent with a tab, another caller's call on it, or the
 *  lead, once it opened a page or while one of its tabs has one. */
async function closeCallerTabs<D extends PageDriver>(c: Custody<D>, scope: Pick<Scope, "signal" | "commit" | "cid">, record: SessionRecord, caller: string, provider: BrowserProvider, ended = false): Promise<{ had: boolean; used: boolean }> {
  const owners = c.held.ownersOf(record.tag, record);
  if (!record.callers?.[caller]?.tabs.length && !owners.saved()[caller]) return { had: false, used: true };
  await c.held.detachDriver(record.tag, caller);
  let others = false;
  await closeTabs(c, provider, { id: record.resourceId!, tag: record.tag }, scope.signal, (listed) => {
    const mine = owners.own(caller, listed);
    others = listed.some((tab) => { const owner = owners.ownerOf(tab); return owner !== caller && (owner !== undefined || !blankTabUrl(tab.url)); });
    return mine;
  });
  owners.forget(caller);
  let leadUsed = false;
  await scope.commit(async (tx) => {
    const kept = (await tx.doc(c.Sessions, scope.cid)).sessions.find((r) => r.tag === record.tag);
    leadUsed = kept?.leadUsed === true;
    if (!kept?.callers?.[caller]) return;
    if (ended) kept.callers[caller] = { tabs: [], lastUrl: kept.callers[caller]!.lastUrl ?? null, closed: true };
    else delete kept.callers[caller];
  });
  return { had: true, used: others || leadUsed || [...c.using].some((use) => use.tag === record.tag && use.caller !== caller) };
}

/** A sub-agent lets the session go, in the caller's turn on the session's key: its tabs close and, where nobody else has
 *  the session in use and no person has or is waited for, the session is released before that turn ends. So another
 *  caller's call either held it already, and keeps it, or comes after and opens a new one. */
async function letGo<D extends PageDriver>(c: Custody<D>, scope: Pick<Scope, "signal" | "commit" | "cid">, record: SessionRecord, caller: string, provider: BrowserProvider): Promise<{ had: boolean; released: boolean }> {
  const { had, used } = await closeCallerTabs(c, scope, record, caller, provider);
  if (used || record.state !== "live" || c.waiting.has(record.tag)) return { had, released: false };
  await releaseRecord(c, scope, record, "tool");
  return { had, released: true };
}

/** A browser the provider keeps after a release (a session the host assigned) keeps its tabs: what closes the sub-agents'.
 *  It holds what it needs from here on, so it can run after the release was committed. It never throws. */
function subTabCloser<D extends PageDriver>(c: Custody<D>, tag: string): () => Promise<void> {
  const owners = c.held.tabOwners(tag);
  const lease = c.owned.get(tag);
  if (!owners || !lease?.provider.caps.fixedSession) return async () => {};
  return () => closeTabs(c, lease.provider, lease.ref, AbortSignal.timeout(CLOSE_TABS_MS), (listed) => owners.owned(listed)).catch(() => undefined);
}

/** The session the current one replaced after a release the model did not ask for, while the current one has loaded no
 *  page: the plane's last record before it that went live (a launch that failed in between never replaces it), released
 *  (or being released) for idle or close. */
function replacedOf(state: SessionsState, plane: string, current: SessionRecord): AttachedSession<PageDriver>["replaced"] {
  if (!loadedNoPage(current)) return null;
  const on = state.sessions.filter((r) => r.plane === plane);
  const before = on.slice(0, on.findIndex((r) => r.tag === current.tag)).reverse().find((r) => r.releaseReason !== "create_failed");
  if (!before || (before.state !== "releasing" && before.state !== "released")) return null;
  const reason = before.releaseReason;
  return reason === "idle" || reason === "close" || reason === "lost" ? { reason, at: before.endedAt, lastUrl: before.lastUrl } : null;
}

async function releaseRecord<D extends PageDriver>(c: Custody<D>, scope: Pick<Scope, "commit" | "cid">, record: SessionRecord, reason: ReleaseReason): Promise<void> {
  await captureSession(c, record.tag);
  await subTabCloser(c, record.tag)();
  await scope.commit((tx) => c.store.requestRelease(tx, rowOf(scope.cid, record), reason, now()));
  await c.held.detach(record.tag);
}

/** The vault capture of one session while its browser exists, skipped while a person is driving it (a capture reads only once they have handed back). Never throws. */
async function captureSession<D extends PageDriver>(c: Custody<D>, tag: string, wait = false): Promise<void> {
  if (!c.vault) return;
  const gate = personOn(c.options.gates ?? drivingGates, tag);
  // At a handoff's end the person has just let go: their last input is within the driving window, so it is waited out (bounded) before the browser is read.
  if (!(wait ? await untilQuiet(gate) : !gate || keptFor(gate) !== "person_driving")) return;
  await c.held.capture(tag);
}

const editState = <D extends PageDriver>(c: Custody<D>, scope: Pick<Scope, "commit" | "cid">, edit: (state: SessionsState) => void) =>
  scope.commit(async (tx) => edit(await tx.doc(c.Sessions, scope.cid)));

/** A read-only check while queued. Only a new launch can make the current interception wait obsolete.
 *  The serialized turn still owns the authoritative checks, memo, release and create. */
async function replacesWaitingSession<D extends PageDriver>(c: Custody<D>, scope: Scope, api: ToolExecutionApi, slot: string, overrides: Overrides): Promise<boolean> {
  const config = await scopeConfig(c, scope);
  if (!needsHold(config.policy.actions) || relaunchRefusal(config.policy, overrides)) return false;
  const provider = await c.options.provider({ conversationId: scope.cid, plane: scope.plane, config });
  if (provider.caps.fixedSession) return false;
  const launched = await api.memo<string>(slot, scope.context);
  const state = await stateOf(c, scope);
  const old = currentRecord(state, scope.plane);
  if (old?.state !== "live" || c.held.observer(old.tag)?.holding || state.sessions.some(r => r.tag === launched)) return false;
  checkedSpec(config, provider, launched ?? leaseTag("ar", config.run, scope.cid, state.sessions.length + 1), overrides);
  return true;
}

async function relaunchOn<D extends PageDriver>(c: Custody<D>, scope: Scope, api: ToolExecutionApi, slot: string, overrides: Overrides): Promise<AttachedSession<D>> {
  const config = await scopeConfig(c, scope);
  const refusal = relaunchRefusal(config.policy, overrides);
  if (refusal) throw new BrowserFailureError(refusal);
  await refuseHeld(c, scope, currentRecord(await stateOf(c, scope), scope.plane));
  // A session the host assigned is the only one: refused before anything is released.
  const provider = await scopeProvider(c, scope);
  if (provider.caps.fixedSession) throw new BrowserFailureError(FIXED_SESSION_RELAUNCH);
  // The relaunch's session is chosen in a memo before its create commits: a rerun runs on it or says
  // session_replaced, never a second launch; a memo with no record yet is an uncommitted create and goes ahead.
  const find = async (tag: string | undefined) => (await stateOf(c, scope)).sessions.find((r) => r.tag === tag);
  const launched = await api.memo<string>(slot, scope.context);
  let mine = await find(launched);
  if (mine) {
    if (mine.state === "creating") { await settleCreating(c, scope, mine); mine = await find(launched); }
    const driver = mine?.state === "live" ? await attachLive(c, scope, mine) : null;
    if (!mine || !driver) throw new BrowserFailureError(SESSION_REPLACED);
    return attached(c, scope, mine, driver, null);
  }
  const state = await stateOf(c, scope);
  const tag = launched ?? await api.memo(slot, leaseTag("ar", config.run, scope.cid, state.sessions.length + 1), scope.context);
  const old = currentRecord(state, scope.plane);
  scope.signal.throwIfAborted();
  if (old && open(old) && old.tag !== tag) {
    checkedSpec(config, provider, tag, overrides);
    await releaseRecord(c, scope, old, "relaunch");
  }
  const made = await create(c, scope, overrides, tag);
  return attached(c, scope, made.record, made.driver, null);
}

/** A sub-agent's relaunch: its own tabs close and it goes on in a new blank one, in the same session. One that asks for a
 *  setting only a new session has is refused, since the session is every caller's. With no open session, the one a
 *  relaunch launches is as anyone's. */
async function relaunchTab<D extends PageDriver>(c: Custody<D>, scope: Scope, api: ToolExecutionApi, slot: string, overrides: Overrides, caller: string): Promise<AttachedSession<D>> {
  const record = currentRecord(await stateOf(c, scope), scope.plane);
  if (record?.state !== "live") return relaunchOn(c, scope, api, slot, overrides);
  const { geolocation } = overrides;
  if ((overrides.verified && !record.settings.verified) || (geolocation && JSON.stringify(geolocation) !== JSON.stringify(record.settings.geolocation))) throw new BrowserFailureError(SUB_RELAUNCH_SETTINGS);
  await closeCallerTabs(c, scope, record, caller, await scopeProvider(c, scope));
  const { record: at, driver, note } = await acquire(c, scope);
  return { ...(await attached(c, scope, at, driver, note)), ...(at.tag === record.tag ? { ownTab: true as const } : {}) };
}

function portFor<D extends PageDriver>(c: Custody<D>, api: ToolExecutionApi, context: Context, caller: string | undefined, use: CallUse): CustodyPort<D> {
  const memo = (slot: string) => `${c.name}:${slot}:${PLANE}`;
  const scope: Scope = { cid: api.conversationId, plane: PLANE, ...(caller === undefined ? {} : { caller }), context, read: api, signal: context.abortSignal ?? new AbortController().signal, commit: (change) => api.commit(change, context), keep: async (slot, value) => {
    // An earlier attempt's text comes first; an empty one is never memoized, so it cannot shadow a later notice.
    const prior = await api.memo<string>(memo(slot), context);
    if (prior !== undefined) return [prior, value].filter(Boolean).join(" ");
    return value ? api.memo(memo(slot), value, context) : "";
  } };
  const key = `${scope.cid}:${scope.plane}`;
  // Register before queuing so release can interrupt the current wait and every read ahead of it.
  const attach = (work: (scope: Scope) => Promise<AttachedSession<D>>, { bound, replacement }: { bound?: AbortSignal; replacement?: Overrides }) => {
    const signal = bound ? AbortSignal.any([scope.signal, bound]) : scope.signal;
    const aborted = () => bound?.aborted ? new QueuedReconnectAbort() : scope.signal.reason;
    if (signal.aborted) return Promise.reject(aborted());
    const pending = c.attaching.get(key) ?? new Set<PendingAttachment>();
    const release = new AbortController();
    const entry = { release, relaunch: !!replacement };
    // Reserve our turn before awaiting validation. Only earlier reads can be superseded here.
    // Another relaunch owns its own memo and must get its turn, even on a concurrent replay.
    const ahead = replacement ? [...pending].filter(item => !item.relaunch) : [];
    const prepare = async (overrides: Overrides) => {
      const replaces = await replacesWaitingSession(c, scope, api, memo("relaunch"), overrides).catch(() => false);
      if (!replaces || signal.aborted || release.signal.aborted) return;
      for (const earlier of ahead) earlier.release.abort(new BrowserFailureError(SESSION_REPLACED));
    };
    const ready = replacement && ahead.length ? prepare(replacement) : undefined;
    pending.add(entry);
    c.attaching.set(key, pending);
    // Only the wait for a turn is interruptible here. Once started, the attach owns its cleanup.
    let cancel: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => reject(aborted());
      signal.addEventListener("abort", cancel, { once: true });
    });
    const turn = c.serial.run(key, async () => {
      if (ready) await ready;
      signal.removeEventListener("abort", cancel);
      signal.throwIfAborted();
      release.signal.throwIfAborted();
      return work({ ...scope, released: release.signal });
    });
    return Promise.race([turn, cancelled]).finally(() => {
      pending.delete(entry);
      if (!pending.size) c.attaching.delete(key);
    });
  };
  // Keep the original observer even if another call reconnects before this one finishes.
  let observer: EffectObserver | null | undefined;
  let dropped = false;
  const unrecorded = new Set<string>();
  /** The session is this call's until it ends: taken in its turn on the session's key, so a release decided in a later turn
   *  sees it. */
  const inUse = <S extends { tag: string }>(session: S): S => {
    if (!use.over) {
      const held = { tag: session.tag, caller };
      c.using.add(held);
      use.held.push(held);
    }
    return session;
  };
  const port: CustodyPort<D> = {
    session: (signal) => attach(async scope => {
      const ran = await api.memo<string>(memo("ran"), context);
      if (ran !== undefined) {
        const record = (await stateOf(c, scope)).sessions.find((r) => r.tag === ran);
        await refuseHeld(c, scope, record);
        const driver = record?.state === "live" ? await attachLive(c, scope, record, signal) : null;
        if (!record || !driver) throw new BrowserFailureError(SESSION_REPLACED);
        return inUse(await attached(c, scope, record, driver, null));
      }
      const { record, driver, note } = await acquire(c, scope, signal);
      await api.memo(memo("ran"), record.tag, context);
      return inUse(await attached(c, scope, record, driver, note));
    }, { bound: signal }),
    relaunch: (overrides) => caller === undefined ? attach(async scope => inUse(await relaunchOn(c, scope, api, memo("relaunch"), overrides)), { replacement: overrides })
      : attach(async scope => inUse(await relaunchTab(c, scope, api, memo("relaunch"), overrides, caller)), {}),
    // A held session is still the attached one (a person's): the live view's gate checks a release against it.
    current: async () => { const record = currentRecord(await stateOf(c, scope), scope.plane); return record && (open(record) || record.state === "held") ? record.tag : null; },
    // A sub-agent's release closes its own tabs, releases the session only where nobody else has it in use (letGo), and
    // interrupts nobody's attach.
    release: () => {
      const turn: CustodyPort<D>["release"] = async () => {
        const record = currentRecord(await stateOf(c, scope), scope.plane);
        if (!record || !releasable(record, "tool")) {
          // Only a release under way or done says so: a lost record is custody giving up, and its browser may still run.
          const ended = (record?.state === "releasing" || record?.state === "released") && record.releaseReason ? { ended: { reason: record.releaseReason, at: record.endedAt } } : {};
          return { released: record?.state === "releasing", sessionId: record?.resourceId ?? null, ...ended };
        }
        if (caller !== undefined) {
          // A held session is a person's: nothing in it is closed under them.
          if (record.state === "held") throw waiting(record);
          const left = record.state === "live" ? await letGo(c, scope, record, caller, await scopeProvider(c, scope)) : { had: false, released: false };
          if (left.released) return { released: true, sessionId: record.resourceId };
          return { released: false, sessionId: record.resourceId, tab: left.had ? "closed" as const : "none" as const };
        }
        await releaseRecord(c, scope, record, "tool");
        return { released: true, sessionId: record.resourceId };
      };
      return caller === undefined ? releaseTurn(c, key, "tool", turn) : c.serial.run(key, turn);
    },
    dispatching: async (effect) => {
      // The host's mid-browse crossing: the page action before this one finished and pi committed its answer.
      if (c.options.crossing) {
        const previous = journalOf(await stateOf(c, scope), scope.plane);
        if (previous?.finished && (await answerOf(scope, previous)) !== null) cross(c, "browser.between-actions");
      }
      // A cut whose warning is still owed, which this action's entry replaces, rides in it as `prior`, told first.
      const prior = await owed(c, scope, journalOf(await stateOf(c, scope), scope.plane));
      await scope.commit(async (tx) => {
        const state = await tx.doc(c.Sessions, scope.cid);
        const record = currentRecord(state, scope.plane);
        if (!record) throw new Error("The browser session is no longer active");
        observer = c.held.observer(record.tag);
        // The chain moves onto this record whole: the record that held it (an earlier session's) keeps no copy.
        const holder = [...state.sessions].reverse().find((r) => r.plane === scope.plane && r.pendingEffect !== null);
        if (holder && holder !== record) holder.pendingEffect = null;
        const newest = (await tx.scanEntries({ conversationId: scope.cid, order: "descending" }, 1)).items[0]?.id;
        record.pendingEffect = { ...effect, ...(caller === undefined ? {} : { caller }), url: effect.url === null ? null : scrubPageUrl(effect.url, c.redact), at: now(), sent: [], incarnation: c.incarnation, ...(newest === undefined ? {} : { after: newest as number }), ...(prior ? { prior } : {}) };
      });
    },
    journal: async (row) => {
      unrecorded.add(row.requestId);
      await editState(c, scope, (state) => {
        // Only a write to this call's active entry can authorize a held request.
        const pending = currentRecord(state, scope.plane)?.pendingEffect;
        if (!pending || pending.callId !== api.callId || pending.finished) throw new Error("The browser action is no longer active");
        const sent = pending.sent ?? (pending.sent = []);
        const at = sent.findIndex((r) => r.requestId === row.requestId);
        if (sent[at]?.held === "denied") throw new Error("The browser request is no longer active");
        const scrubbed = { ...row, origin: c.redact(row.origin), path: c.redact(row.path) };
        if (at === -1) sent.push(scrubbed); else sent[at] = scrubbed;
      });
      unrecorded.delete(row.requestId);
    },
    mark: async (step, callId, by) => {
      const found = { pending: false };
      await editState(c, scope, (state) => {
        const pending = state.sessions.filter((r) => r.plane === scope.plane).map((r) => inChain(r.pendingEffect, callId)).find(Boolean);
        if (!pending) return;
        // A lost hold or an outstanding write makes an empty journal inconclusive on recovery.
        if (step === "finished" && (observer?.closed || !observer?.holding || unrecorded.size > 0)) pending.observed = false;
        pending[step] = true;
        found.pending = true;
        if (step === "told" && by) pending.toldBy = by;
      });
      // The host's double-run crossing: the action's driver call is over and its entry says so; pi has not committed
      // the answer.
      if (found.pending && step === "finished") cross(c, "browser.action-returned");
    },
    settle: (callId) => clearJournal(c, scope, callId),
    navigated: async (page) => {
      // A page URL can carry a credential in any query value, its fragment or its userinfo: scrubbed before it is
      // committed or reported.
      const url = scrubPageUrl(page, c.redact);
      await editState(c, scope, (state) => {
        const record = currentRecord(state, scope.plane);
        if (!record) return;
        record.navigation.push({ at: now(), url });
        if (record.navigation.length > NAVIGATION_CAP) record.navigation.splice(0, record.navigation.length - NAVIGATION_CAP);
        if (caller === undefined) {
          record.lastUrl = url;
          if (c.options.caller && !blankTabUrl(url)) record.leadUsed = true;
        } else (record.callers ??= {})[caller] = { ...(record.callers[caller] ?? { tabs: [] }), lastUrl: url };
      });
      const record = currentRecord(await stateOf(c, scope), scope.plane);
      if (record?.leadUsed) c.held.tabOwners(record.tag)?.leadOpened();
      if (record) await emit(c, scope.cid, (await scopeConfig(c, scope)).label, record, "updated", await scopeProvider(c, scope));
    },
    unreachable: () => c.serial.run(key, async () => {
      const record = currentRecord(await stateOf(c, scope), scope.plane);
      if (!record || (record.state !== "held" && !open(record))) return { released: false, lastUrl: record?.lastUrl ?? null };
      const kept = keptReason(record, c.options.gates ?? drivingGates);
      if (kept) return { released: false, lastUrl: record.lastUrl, kept };
      // A sub-agent's tab that stopped answering is closed, and the session stays, as long as the browser answers.
      if (caller !== undefined && record.state === "live" && await closeCallerTabs(c, scope, record, caller, await scopeProvider(c, scope)).then((left) => left.had, () => false)) {
        return { released: false, lastUrl: record.callers?.[caller]?.lastUrl ?? null, tabClosed: true as const };
      }
      // dropped() removed our driver. A driver here now belongs to a successful concurrent acquisition.
      if (dropped && c.held.driver(record.tag, caller)) return { released: false, lastUrl: record.lastUrl, reconnected: true };
      await scope.commit(async (tx) => {
        await c.store.requestRelease(tx, rowOf(scope.cid, record), "lost", now());
        c.store.addNotice(await tx.doc(c.Sessions, scope.cid), notices.unreachable(record.lastUrl));
      });
      await c.held.detach(record.tag);
      c.idle.cancel(scope.cid);
      return { released: true, lastUrl: record.lastUrl };
    }),
    dropped: () => c.serial.run(key, async () => {
      const record = currentRecord(await stateOf(c, scope), scope.plane);
      if (record) {
        await c.held.detachDriver(record.tag, caller);
        dropped = true;
      }
    }),
    hold: (requestId) => c.serial.run(key, async () => {
      const record = currentRecord(await stateOf(c, scope), scope.plane);
      if (record?.state === "held" && record.handoff !== requestId) throw waiting(record);
      if (record?.state !== "live" && record?.state !== "held") throw new BrowserFailureError(NOTHING_TO_HOLD);
      if (record.state === "live") {
        // A person sees the asker's tabs alone: one with none open would leave the session held with nothing to look at.
        if (c.options.driver.tabs && (caller !== undefined || record.callers) && !await hasTab(c, scope, record, caller)) throw new BrowserFailureError(NOTHING_TO_SHOW);
        await scope.commit(async (tx) => {
          await c.store.move(tx, rowOf(scope.cid, record), { state: "held", handoff: requestId, at: now() });
          const held = currentRecord(await tx.doc(c.Sessions, scope.cid), scope.plane);
          if (held && caller !== undefined) held.handoffBy = caller;
        });
        c.held.tabOwners(record.tag)?.handedOver({ by: caller });
        c.fences.set(record.tag, { fence: (record.fence ?? 0) + 1, failure: waitingForHuman(requestId) });
        await c.held.detach(record.tag);
      }
      return { tag: record.tag, sessionId: record.resourceId! };
    }),
    resume: (notice) => c.serial.run(key, async () => {
      const record = currentRecord(await stateOf(c, scope), scope.plane);
      if (record?.state !== "held") return;
      await scope.commit(async (tx) => {
        await c.store.move(tx, rowOf(scope.cid, record), { state: "live", at: now() });
        if (notice) c.store.addNotice(await tx.doc(c.Sessions, scope.cid), notice);
      });
      c.fences.set(record.tag, { fence: (record.fence ?? 0) + 1, failure: HANDED_BACK });
      c.held.tabOwners(record.tag)?.handedOver(undefined);
    }),
    // One action at a time when several callers share the session: the observer and the send watch each follow one.
    ...(c.options.caller ? { exclusive: <T>(work: () => Promise<T>) => c.serial.run(actionKey(scope.cid), () => { scope.signal.throwIfAborted(); return work(); }) } : {}),
    ended: async () => {
      const record = currentRecord(await stateOf(c, scope), scope.plane);
      if (record?.state !== "live" && record?.state !== "held") return false;
      return markEnded(c, scope, record, await scopeProvider(c, scope));
    },
    handoff: async (ask) => {
      const person = c.options.handoff;
      if (!person) throw new BrowserFailureError(NO_HANDOFF);
      const find = () => scope.commit((tx) => c.store.findHandoff(tx, scope.cid, ask.requestId));
      let task = await find();
      if (task === undefined) {
        const slot = memo(`handoff:${ask.requestId}`);
        let interactionId = await api.memo<string>(slot, context);
        if (interactionId === undefined) {
          const { tag, sessionId } = await port.hold(ask.requestId);
          const asked = await (async () => {
            const provider = await scopeProvider(c, scope);
            const view = provider.liveView ? await provider.liveView({ id: sessionId, tag }).catch(() => null) : null;
            const liveView = view && hostLiveView(view, c.redact);
            return person.request({ requestId: ask.requestId, sessionTag: tag, sessionId, liveView, instruction: ask.instruction, completionCondition: ask.completionCondition }, scope.signal);
          })().catch(async (error) => { await port.resume(null); throw failure(error, scope, c.redact); });
          if ("refused" in asked) { await port.resume(null); return asked; }
          interactionId = await api.memo(slot, asked.interactionId, context);
        }
        const input = { requestId: ask.requestId, interactionId, completionCondition: ask.completionCondition };
        task = await c.serial.run(key, () => scope.commit(async (tx) => {
          const record = currentRecord(await tx.doc(c.Sessions, scope.cid), scope.plane);
          if (record?.state !== "held" || record.handoff !== ask.requestId) return undefined;
          return (await c.store.findHandoff(tx, scope.cid, ask.requestId)) ?? c.store.waitForHandoff(tx, { ...input, row: rowOf(scope.cid, record) });
        }));
        if (task === undefined) throw HANDOFF_ENDED;
      }
      for (;;) {
        const { state } = await api.waitForTask(task, context);
        if (state.outcome.status === "completed" && state.outcome.result) {
          const { outcome, reason } = state.outcome.result;
          // A sign-in just happened and the person has handed back: kept now, so a crash after it does not lose it.
          const current = currentRecord(await stateOf(c, scope), scope.plane);
          if (current) await captureSession(c, current.tag, true);
          const told = notices.handedBack(outcome, ask.completionCondition);
          if ((await stateOf(c, scope)).notice?.includes(told)) {
            await editState(c, scope, (sessions) => { sessions.notice = sessions.notice?.replace(told, "").replace(/\s+/g, " ").trim() || null; });
          }
          return { outcome, ...(reason ? { reason } : {}) };
        }
        const next = await find();
        if (next === undefined || next === task) throw HANDOFF_ENDED;
        task = next;
      }
    },
  };
  return port;
}

/** A plane nobody calls for its idle window is released, never mid-call. A dead process's timers die with it, and the
 *  provider's own idle bound takes over. */
async function releaseIdle<D extends PageDriver>(c: Custody<D>, cid: ConversationId, fired: NodeJS.Timeout, idleMs: number): Promise<void> {
  const conversation = c.opened && await c.opened.harness.conversation(cid, c.opened.context);
  if (!conversation) return;
  // Only the still-current timer releases, checked inside the commit: a call since, even one that ran while the
  // lookup above waited, replaced it.
  await releasePlane(c, conversation, "idle", c.opened!.context, () => c.idle.isCurrent(cid, fired), Math.round(idleMs / 1000));
}

/** Released at the provider without the store, each bounded; a failure is a process warning (`PI_BROWSER_RELEASE`), never
 *  thrown. One that fails stays owned, for close to try once more. */
async function releaseDirectly<D extends PageDriver>(c: Custody<D>, tags: readonly string[]): Promise<void> {
  await Promise.all(tags.map(async (tag) => {
    const lease = c.owned.get(tag);
    if (!lease) return;
    try {
      await withinDeadline(lease.provider.release(lease.ref, AbortSignal.timeout(DIRECT_RELEASE_MS)), DIRECT_RELEASE_MS, "provider.release");
      if (c.owned.get(tag) === lease) c.owned.delete(tag);
    } catch (error) {
      process.emitWarning(`pi-browser: ${tag}: the store could not record its release, and the provider's release failed: ${c.redact(error instanceof Error ? error.message : String(error))}`, { code: "PI_BROWSER_RELEASE" });
    }
  }));
}

const leasesOf = <D extends PageDriver>(c: Custody<D>, cid: ConversationId) => [...c.owned].filter(([, lease]) => lease.cid === cid).map(([tag]) => tag);

/** `promise`'s value, or `fallback` once `ms` pass; the timer is cleared either way. */
async function settleWithin<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<T>((resolve) => { timer = setTimeout(resolve, ms, fallback); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** A release must not queue behind the interception replies it makes unnecessary. Idle may still be cancelled. */
function releaseTurn<D extends PageDriver, T>(c: Custody<D>, key: string, reason: ReleaseReason, work: () => Promise<T>): Promise<T> {
  if (reason !== "idle") interruptSetup(c, key);
  return c.serial.run(key, work);
}

/** A release the model did not ask for (idle, close) commits its notice with it, so whichever call next attaches a
 *  session tells it, even when the call that opened the replacement failed or died. A release the store cannot record
 *  still closes the driver and releases the session at the provider, and leaves the record as it is: a
 *  reopened run's reconcile finds the session gone (the lost path). */
async function releasePlane<D extends PageDriver>(c: Custody<D>, conversation: Pick<Conversation, "id" | "commit">, reason: ReleaseReason, context: Context, still: () => boolean = () => true, idleS = 0): Promise<void> {
  const key = `${conversation.id}:${PLANE}`;
  const kept: { gate: DrivingGate | null; tag: string } = { gate: null, tag: "" };
  const released = await releaseTurn(c, key, reason, async () => {
    const mine = () => c.held.tags().filter((tag) => c.owned.get(tag)?.cid === conversation.id);
    // Kept before anything closes: the browser is still there, and a release that is cancelled (a call since) only made one capture more.
    await Promise.all(leasesOf(c, conversation.id).map((tag) => captureSession(c, tag)));
    // Ack-then-kill, "close" only (a new reason gets the wait by decision, not by default): its drivers' close gets DRIVER_ACK_BEFORE_KILL_MS to answer before the commit that ends the session.
    // An idle release may still be called off, so its tabs close only once it is committed.
    const tabClosers = new Map(leasesOf(c, conversation.id).map((tag) => [tag, subTabCloser(c, tag)]));
    if (reason !== "idle") await Promise.all([...tabClosers.values()].map((close) => close()));
    const closing = reason === "idle" ? Promise.resolve() : Promise.all(mine().map((tag) => c.held.detach(tag)));
    if (reason === "close") await settledWithin(closing, DRIVER_ACK_BEFORE_KILL_MS);
    const tags = await conversation.commit(async (tx) => {
      const state = await tx.doc(c.Sessions, conversation.id);
      const record = still() ? currentRecord(state, PLANE) : null;
      if (!record || !releasable(record, reason)) return [];
      // A run waiting for its person's answer keeps the session from an idle release; letting the keep go starts the idle
      // window again (keepForPerson).
      if (reason === "idle" && c.waiting.has(record.tag)) return [];
      // A person driving or watching the session through the live view keeps it from an idle release (#1098); it is
      // released one idle window after they leave.
      kept.gate = reason === "idle" ? personOn(c.options.gates ?? drivingGates, record.tag) : null;
      kept.tag = record.tag;
      if (kept.gate) return [];
      await c.store.requestRelease(tx, rowOf(conversation.id, record), reason, now());
      if (reason === "close" && !c.stops.has(record.tag)) { let stop = () => {}; const stopped = new Promise<void>((resolve) => { stop = resolve; }); c.stops.set(record.tag, { stopped, stop, drained: false }); }
      if (reason === "idle" || reason === "close") c.store.addNotice(state, notices.released(reason, record.lastUrl, idleS));
      return [record.tag];
    }, context).catch(async (error: unknown) => {
      c.failed = true;
      c.stops.delete(kept.tag);
      await closing;
      for (const tag of mine()) await c.held.detach(tag);
      await releaseDirectly(c, leasesOf(c, conversation.id));
      throw error;
    });
    await closing;
    for (const tag of tags) await c.held.detach(tag);
    if (reason === "idle") await Promise.all(tags.map((tag) => tabClosers.get(tag)?.()));
    return tags.length > 0;
  }).finally(() => {
    // A conversation that closes leaves nothing in memory, also when its release could not be recorded.
    if (reason === "close") {
      c.idle.forget(conversation.id);
      for (const guard of [...c.guards.keys()]) if (conversationOf(guard) === conversation.id) c.guards.delete(guard);
    }
  });
  if (reason === "close") return;
  if (released) c.idle.cancel(conversation.id);
  else if (kept.gate) {
    const tag = kept.tag;
    c.leaving.get(tag)?.();
    c.leaving.set(tag, rearmWhenLeft(kept.gate, () => c.idle.keys().includes(conversation.id), () => { c.leaving.delete(tag); c.idle.activity(conversation.id, 0); }, idleS * 1000));
  }
}

/** The open sessions' time through now, not final, in one commit (BrowserExtensionHandle.charge): no lock is taken, so a
 *  release under way (its record `releasing`) never holds it back. A record with no session id (its create under way, or
 *  its answer lost and the session not yet found by its tag) has nothing at the provider to bill yet: its release's charge
 *  bills the whole session once it is found. One already charged through now has no time to charge, and gets no $0 one. */
async function chargeOpen<D extends PageDriver>(c: Custody<D>, conversation: Pick<Conversation, "id" | "commit">, context: Context): Promise<number> {
  return conversation.commit(async (tx) => {
    const state = await tx.doc(c.Sessions, conversation.id);
    const at = now();
    let charged = 0;
    for (const record of state.sessions) {
      if ((record.state !== "live" && record.state !== "held" && record.state !== "releasing") || record.resourceId === null || record.spent.final) continue;
      if (Date.parse(record.spent.chargedThrough) >= Date.parse(at)) continue;
      if (await c.bill(tx, conversation.id, record, at, false)) charged += 1;
    }
    return charged;
  }, context);
}

async function chargeCall<D extends PageDriver>(c: Custody<D>, api: ToolExecutionApi, context: Context): Promise<ToolUsage | null> {
  if (currentRecord(await api.snapshot(c.Sessions, api.conversationId, context), PLANE)?.state !== "live") return null;
  return api.commit(async (tx) => {
    const record = currentRecord(await tx.doc(c.Sessions, api.conversationId), PLANE);
    if (record?.state !== "live") return null;
    return c.bill(tx, api.conversationId, record, now(), false, { callId: api.callId });
  }, context);
}

const withSessionTime = (own: ToolOutput["usage"], charged: ToolUsage | null): ToolOutput["usage"] => {
  if (!charged) return own;
  const ownCost = (own?.cost ?? {}) as { total?: number };
  return { ...charged.usage, ...own, cost: { ...charged.usage.cost, ...ownCost, total: charged.usage.cost.total + (ownCost.total ?? 0) } };
};

function toolsFor<D extends PageDriver>(c: Custody<D>, impls: Partial<Record<string, ToolImpl<D>>>): ToolRegistration[] {
  return browserToolsFor(c.options.signIns ?? !!c.options.sessionVault, c.options.driver, c.options.pictures)
    .filter((contract) => impls[contract.name] && listedFor(contract, { downloads: !!c.options.workspace, upload: !!c.options.files, handoff: !!c.options.handoff }))
    .map((contract) => defineTool({
      name: contract.name,
      description: contract.description,
      parameters: contract.parameters as unknown as TSchema,
      replay: contract.replay,
      executionMode: contract.executionMode,
      execute: async (args, api, context) => {
        const config = await api.snapshot(c.Config, api.conversationId, context);
        c.idle.activity(api.conversationId, +1, (config?.policy.idleReleaseS ?? 0) * 1000);
        const use: CallUse = { over: false, held: [] };
        try {
          const workspace = c.options.workspace?.(api.conversationId);
          const page = c.options.redact?.page;
          const redact = page && (contract.name === "browser_read" || contract.name === "snapshot" || contract.name === "run") ? (text: string) => c.redact(page(text)) : c.redact;
          // Callers apart only with a driver that keeps each to its own tab.
          const caller = c.options.driver.tabs ? c.options.caller?.(api) : undefined;
          // It has begun again, refused or not: an end of its that still waits is dropped.
          if (caller !== undefined) c.ends.delete(`${api.conversationId}\n${caller}`);
          const call = { ...(caller === undefined ? {} : { caller }), callId: api.callId, conversationId: api.conversationId, signal: context.abortSignal, label: config?.label ?? "", redact, evidence: c.options.evidence, classifyPage: c.options.decisions?.classifyPage, guardRead: c.options.decisions?.guardRead, workspace, files: c.options.files, ...(c.options.driver.actionsOnly ? { actionsOnly: true as const } : {}) };
          // Inside an async function, so a host tool that throws before it returns a promise is caught too.
          const out = await (async () => impls[contract.name]!(args, portFor(c, api, context, caller, use), call))().catch((error): ToolOutput => {
            // A throw would reach pi's diagnostic unscrubbed: every failure comes back as the typed envelope, redacted.
            const typed = error instanceof BrowserFailureError ? error.failure : classifyBrowserError(error, contract.effect === "effect", { aborted: context.abortSignal?.aborted === true, redact: c.redact });
            return { content: [{ type: "text", text: JSON.stringify(typed) }], isError: true };
          });
          // A charge that cannot be committed now is carried by the next one.
          const usage = withSessionTime(out.usage, await chargeCall(c, api, context).catch(() => null));
          return {
            ...forModel(redactContent(out.content, c.redact)),
            ...(out.isError ? { isError: true } : {}),
            ...(out.details ? { details: redactDeep(out.details, c.redact) as JsonValue } : {}),
            ...(usage ? { usage: usage as unknown as Usage } : {}),
          };
        } finally {
          // A call can move to a pop-up, or open a tab for one that closed: on the record before it answers, failed or not,
          // so a restart finds each sub-agent where it was. A write that fails is made again by the next call.
          const scope = { cid: api.conversationId, read: api, context, commit: <T>(change: (tx: Tx) => Promise<T>) => api.commit(change, withoutAbortSignal(context)) };
          for (const held of use.held) await saveTabs(c, scope, held.tag, undefined).catch(() => undefined);
          use.over = true;
          for (const held of use.held) c.using.delete(held);
          c.idle.activity(api.conversationId, -1);
        }
      },
    }));
}

/** The extension's prompt text for an agent whose tools are `tools` (by name): undefined when none of them is this
 *  extension's. One text for every host that renders it: pi's section (sectionFor) and a host that hands the tools to
 *  another harness and writes its own system prompt (BrowserExtensionHandle.section). */
function sectionText<D extends PageDriver>(c: Custody<D>, names: ReadonlySet<string>, tools: readonly string[], policy: { readonly idleReleaseS: number }): string | undefined {
  if (!tools.some((tool) => names.has(tool))) return undefined;
  const offered = (tool: string) => names.has(tool) && tools.includes(tool);
  return [browserSection(policy, { downloads: offered("browser_downloads"), upload: offered("browser_upload"), signedIn: c.options.signIns ?? !!c.options.sessionVault, driver: c.options.driver, pictures: c.options.pictures }), c.options.section?.addendum].filter(Boolean).join("\n\n");
}

function sectionFor<D extends PageDriver>(c: Custody<D>, names: ReadonlySet<string>): PromptSection {
  return {
    key: c.name,
    async render(input, context) {
      const tools = input.agent.tools.map((tool) => tool.name);
      if (!tools.some((tool) => names.has(tool))) return undefined;
      const config = await input.read.snapshot(c.Config, input.conversationId, context);
      return sectionText(c, names, tools, { idleReleaseS: config?.policy.idleReleaseS ?? UNCONFIGURED.policy.idleReleaseS });
    },
  };
}

/** A Session that a storage error failed ends `{ kind: "failed" }` (`closed`, pi-durable's SessionEnd), and close begins
 *  at once (`subscribeClose`). */
function endingOf(harness: Harness): Custody<PageDriver>["ending"] {
  const closed = harness.closed;
  const ending = { closing: false, failed: closed.then((end) => end.kind === "failed", () => false) };
  try { harness.subscribeClose(() => { ending.closing = true; }); } catch { ending.closing = true; }
  return ending;
}

export function createBrowserExtension<D extends PageDriver>(options: BrowserExtensionOptions<D>): BrowserExtensionHandle {
  // A screenshot of the host's own takes the place of the one that holds the rule.
  if (options.pictures && options.tools?.screenshot) throw new Error("createBrowserExtension: pictures is held by the package's own screenshot, so it can't be given with tools.screenshot");
  const name = options.name ?? "browser";
  // Secrets the package itself comes to hold (a vault's provider context id): registered as they are seen, so no output can carry one.
  const tracked = new Set<string>();
  const redact = createRedactor(() => [...providerKeyValues(process.env, options.redact?.values), ...tracked]);
  const vault = vaultRuntime(options, (secret) => { tracked.add(secret); }, (message) => process.emitWarning(`pi-browser: ${redact(message)}`, { code: "PI_BROWSER_VAULT" }));
  const Config = defineDoc<BrowserConfig>({ kind: `${name}.config`, version: 1, scope: "conversation", history: "latest", fork: "current", initial: () => structuredClone(UNCONFIGURED), checkpointWhen: () => false });
  // A fork starts with no sessions: it never shares a live browser.
  const Sessions = defineDoc<SessionsState>({ kind: `${name}.sessions`, version: 1, scope: "conversation", history: "latest", fork: "initial", initial: emptySessions, checkpointWhen: () => false });
  const readers: Readers<D> = { options, redact, Config };

  /** Class name and redacted message only: a vendor SDK's error text can repeat the request's credentials. */
  const scrubbed = (error: unknown) => Object.assign(new Error(redact(error instanceof Error ? error.message : String(error))), { name: error instanceof Error ? error.name : "Error" });
  const prices = resolvePrices(options.prices);
  const priceState: PriceState = prices.sessionUsdPerHour === null ? "unpriced" : "priced";
  // A host that names no session price is metered at the package's list price: those dollars are an estimate, and the record counts them as the charges are made, so a
  // run that resumes under another price source keeps each charge's own label. A price the host names (even one equal to the list's) is its own, and a deliberate `null` stays a gap.
  const listPriced = options.prices?.sessionUsdPerHour === undefined && prices.sessionUsdPerHour !== null;
  const meter = (spent: SessionRecord["spent"], at: string, final = false) => {
    const charged = sessionCharge(spent, at, prices, priceState, final);
    return { spent: { ...withEstimate(spent, charged.spent, listPriced), state: charged.usage.state }, usage: charged.usage, ...(charged.overbookedS === undefined ? {} : { overbookedS: charged.overbookedS }) };
  };
  const bill: Bill = async (tx, conversationId, record, at, final, call) => {
    const before = record.spent;
    if (before.final) return null;
    const { spent, usage, overbookedS } = meter(before, at, final);
    record.spent = spent;
    const seconds = Math.round((spent.seconds - before.seconds) * 1000) / 1000;
    await options.onCharge?.({ conversationId, tag: record.tag, provider: record.provider, at, seconds, usd: usage.usage.cost.total, final, state: usage.state, ...(overbookedS === undefined ? {} : { overbookedS }) }, tx, call);
    return usage;
  };
  const leaving = new Map<string, () => void>();
  const owned = new Map<string, Owned>();
  const store = custodyStore({
    name, Config, Sessions, meter, bill, scrubbed, createDeadlineMs: options.createDeadlineMs ?? CREATE_DEADLINE_MS,
    providerOf: (read, cid, plane, context) => providerOf(readers, read, cid, plane, context),
    emit: (cid, label, record, change) => {
      // A released session's poll ends with it, whatever released it, and nothing is left to release directly.
      if (change === "released") { leaving.get(record.tag)?.(); leaving.delete(record.tag); owned.delete(record.tag); c.held.forget(record.tag); }
      return emit(readers, cid, label, record, change);
    },
    handoff: options.handoff,
    handedBack: (tag, fence) => {
      c.fences.set(tag, { fence, failure: HANDED_BACK });
      c.held.tabOwners(tag)?.handedOver(undefined);
    },
    stopped: (tag) => { c.stops.get(tag)?.stop(); c.stops.delete(tag); },
    raced: async (row, ids, made) => {
      const madeAt = Object.fromEntries(ids.flatMap((id) => (made[id] ? [[id, made[id]]] : [])));
      try { await options.onRaceReleased?.({ conversationId: row.conversationId, tag: row.tag, ids, ...(Object.keys(madeAt).length ? { madeAt } : {}) }); } catch { /* the host's booking never fails the release */ }
    },
  });

  const c: Custody<D> = {
    ...readers, name, Sessions, store, bill, held: new Attachments<D>(), vault, fences: new Map(), leaving, waiting: new Map(), using: new Set(), ends: new Map(), serial: keyedSerializer(), attaching: new Map(), guards: new Map(), owned, failed: false, stops: new Map(), ending: null, opened: null, incarnation: randomUUID(),
    idle: idleTracker<ConversationId>({ idleMs: DEFAULT_BROWSER_POLICY.idleReleaseS * 1000, onIdle: (cid, fired, idleMs) => void releaseIdle(c, cid, fired, idleMs).catch(() => undefined) }),
  };
  // Every browser tool is a model call on its session's driving gate: refused while a person drives the live view, and the viewer's input is held while it runs. The host's own
  // implementations (`options.tools`) are merged in first, so they are guarded too: one that calls `port.session()` could otherwise act while a person drives.
  const own = drivingGuarded({ ...custodyTools, ...pageTools({ guards: c.guards, pictures: options.pictures }), ...options.tools } as Partial<Record<string, ToolImpl<D>>>, options.gates) as Partial<BrowserToolImpls<D>>;
  // pi checks a call's arguments against the tool's schema before execute, so each implementation receives its own shape.
  const tools = toolsFor(c, own as Partial<Record<string, ToolImpl<D>>>);
  const names = new Set(tools.map((tool) => tool.name));

  return {
    extension: defineExtension({ name, tools, sections: [sectionFor(c, names)], tasks: [store.ReleaseTask, store.HandoffTask] }),
    docs: { Config, Sessions, Inventory: store.Inventory },
    tools,
    section: (offered, policy = UNCONFIGURED.policy) => sectionText(c, names, offered, policy),
    release: (conversation, reason, context) => releasePlane(c, conversation, reason, context),
    charge: (conversation, context) => chargeOpen(c, conversation, context),
    endCaller: (conversation, caller, context) => {
      const key = `${conversation.id}\n${caller}`;
      const mine = {};
      c.ends.set(key, mine);
      // The sub-agent has begun again (a call of its own, or the host aborting `context`): this end is not its any more.
      const dropped = () => c.ends.get(key) !== mine || context.abortSignal?.aborted === true;
      const end = (): Promise<void> => c.serial.run(`${conversation.id}:${PLANE}`, async () => {
        if (dropped()) return;
        c.guards.delete(key);
        // For one that never browsed here there is nothing to close, and nothing is written.
        if (![...c.owned].some(([tag, lease]) => lease.cid === conversation.id && c.held.tabOwners(tag)?.saved()[caller])) return;
        // What an end has closed is written down, though the sub-agent begins again meanwhile.
        const commit = <T>(change: (tx: Tx) => Promise<T>) => conversation.commit(change, withoutAbortSignal(context));
        // Copied out of the commit: the document's draft ends with it.
        const record = await commit(async (tx) => JSON.parse(JSON.stringify(currentRecord(await tx.doc(Sessions, conversation.id), PLANE))) as SessionRecord | null);
        // A tab of a session this process never attached ends with the session.
        const lease = record && c.owned.get(record.tag);
        if (!record || (record.state !== "live" && record.state !== "held") || record.handoffBy === caller || !lease || !options.driver.tabs) return;
        // Nothing moves under a person's hands: this waits until they are off.
        const gates = options.gates ?? drivingGates;
        const busy = handsOn(gates, record.tag);
        if (busy) {
          const off = busy.onChange(() => {
            if (handsOn(gates, record.tag)) return;
            off();
            void end().catch(() => undefined);
          });
          return;
        }
        if (dropped()) return;
        const scope = { cid: conversation.id, commit, signal: AbortSignal.timeout(CLOSE_TABS_MS) };
        // Its tab alone: it may be written to again, so the session stays for the idle release, whose clock this leaves as it was.
        await closeCallerTabs(c, scope, record, caller, lease.provider, true);
      });
      return end();
    },
    async reconcile(harness, isActive, context) {
      c.opened = { harness, context };
      c.ending = endingOf(harness);
      const report = await store.reconcileAll(harness, isActive, context);
      // A session kept across a reopen has had no call here to arm its idle release: armed now, so one the run no longer
      // uses is released an idle window after the reopen, not at the provider's session timeout.
      for (const row of Object.values((await harness.snapshot(store.Inventory, context))?.rows ?? {}).filter((r) => report.kept.includes(r.tag))) {
        const cid = row.conversationId as ConversationId;
        c.idle.activity(cid, 0, ((await harness.snapshot(Config, cid, context))?.policy.idleReleaseS ?? 0) * 1000);
        // A live view opened on a kept session before any call attaches it shows the right tab too.
        const record = (await harness.snapshot(Sessions, cid, context))?.sessions.find((r) => r.tag === row.tag);
        if (options.caller && record?.resourceId && (record.callers || record.handoffBy)) {
          try { showTabs(c, await providerOf(c, harness, cid, record.plane, context), { id: record.resourceId, tag: record.tag }, record); } catch { /* the next attach says it */ }
        }
      }
      return report;
    },
    // The releases recorded so far are the drain's, however it ends (the host's signal may cut it short); a later one is not.
    drain: (harness, context, signal) => { for (const wait of c.stops.values()) wait.drained = true; return drainReleases(name, harness, context, signal); },
    async close() {
      for (const key of c.attaching.keys()) interruptSetup(c, key);
      c.idle.clear();
      c.fences.clear();
      for (const stop of c.leaving.values()) stop();
      c.leaving.clear();
      // A session whose driver was let go and not yet replaced still has its observer attached: close both kinds.
      await Promise.all(c.held.tags().map((tag) => c.held.detach(tag)));
      // Closing the Harness cancels a release task that has not released yet. A host that closes with no drain after its
      // close releases (the crash-and-resume example) gets them at the provider all the same: close waits for their tasks,
      // at most CLOSE_STOP_MS, rather than counting on a slow driver close to have given them time. One a drain covered is
      // not waited for again (the host bounded that wait itself); a Harness that runs no task leaves them to the next run.
      await Promise.all([...c.stops.values()].filter((wait) => !wait.drained).map((wait) => settleWithin(wait.stopped, CLOSE_STOP_MS, undefined)));
      c.stops.clear();
      // A store that failed runs no release task again, so what this process still holds is released at the provider.
      // Over a healthy store it is kept, for the next run to resume or reconcile.
      if (c.failed || (c.ending?.closing && await settleWithin(c.ending.failed, FAILED_END_MS, false))) await releaseDirectly(c, [...c.owned.keys()]);
      c.owned.clear();
    },
    retained: () => new Set<number>([...[...c.guards.keys()].map(conversationOf), ...c.idle.keys(), ...c.serial.keys().map((key) => Number(key.slice(0, key.indexOf(":"))))]).size,
    keepForPerson(tag) {
      c.waiting.set(tag, (c.waiting.get(tag) ?? 0) + 1);
      let kept = true;
      return () => {
        if (!kept) return;
        kept = false;
        const left = (c.waiting.get(tag) ?? 1) - 1;
        if (left > 0) { c.waiting.set(tag, left); return; }
        c.waiting.delete(tag);
        // The idle window starts again from now, for a session still owned here.
        const cid = c.owned.get(tag)?.cid;
        if (cid !== undefined && c.idle.keys().includes(cid)) c.idle.activity(cid, 0);
      };
    },
  };
}
