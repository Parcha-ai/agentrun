// The browser tool's sessions on the computer protocol: pi-browser's BrowserProvider (what its custody drives) over a
// ClaimBrowser (workspace/resolve-computer.ts), a browser computer provider of the computer registry. One stack: the
// claim's, where the agent's computer is a browser, else one over the tool plane's vendor (planeBrowser), the same
// provider an agent's browser computer is, made with the run's tool keys. Every session is a browser computer made at
// the tool's call, under its tag and the run's labels, and driven over its CDP URL by pi-browser's raw-CDP driver
// (@parcha/pi-browser/driver/cdp), with nothing loaded into the browser. It lives in serve, the host of both, since
// pi-browser may not import the computer package (check-direction.mjs). Nothing here names a vendor.
//
// What the provider declares (capabilities().browser) says what a session is opened with (spec.browser): the viewport,
// stealth where custody asks a Verified session and the provider offers it, headless where it offers it, and the run's
// saved sign-in (`profile`, the vendor's object the agent's sign-in points to). Its CDP target is the provider's connect,
// read again at each attach and held in memory for the driver and the live view alone. Where the provider keeps a
// session's downloads, the browser is told to save into the declared folder over one CDP socket per session, held open
// until the session is released (the setting lasts as long as that socket), and the downloads are read through the
// provider.
//
// The one-saver rule: within this process one session at a time saves to a saved sign-in (the vendors keep the last
// writer's state and none locks), and a session that saved is waited out for the provider's settle time (Browserbase
// writes its context back after the session ends) before the next may open on it. Custody builds a provider per call,
// so what a session holds (its socket, its saver's claim) is kept per process, by provider and session.
//
// Errors carry the provider's own words, which name no key, URL or pointer; a refusal (denied) carries status 403, so
// custody ends a create it refused at once.
import type { AttachTarget, BrowserProvider, LeaseRef, ProviderCaps, RemoteFile, ResourceStatus, SessionSpec } from "@parcha/pi-browser";
import { BrowserFailureError, browserFailure, cdpCall, type CdpSession, placeholderUrl } from "@parcha/pi-browser";
import { BROWSER_IMAGE, type BrowserSpec, type CdpTarget, type ComputerProvider, isBrowserProvider, releaseOlder, RUN_START_LABEL, runLabels, RUN_SERVER_LABEL } from "@parcha/agentrun-computer";
import { providerFromEnv } from "./computer-keys.js";
import type { Store } from "./store/store.js";
import { type BrowserRecovery, claimBrowser, savedBrowserUsage } from "./workspace/computer-for-claim.js";
import type { BrowserHolds, ClaimBrowser, UnheldOptions, UnheldSessions } from "./workspace/resolve-computer.js";

/** Custody's own refusal of a second saver, in its words: no session was started. */
const ONE_SAVER = "one session at a time may save to this agent's saved sign-in, and another session is saving to it now. Wait for it to end, or start without saving. No session was started.";
const STILL_ENDING = "the session that was saving to this agent's saved sign-in is still ending. Try again in a moment. No session was started.";
const SAVER_WAIT_MS = 20_000;

/** What the adapter opens every session with, beside custody's spec. */
export interface BrowserComputerOptions {
  /** The run's saved sign-in: the vendor's object a session asking for the profile `name` opens on. */
  readonly signIn?: { readonly name: string; readonly pointer: string };
  /** A headless browser where the provider offers one. */
  readonly headless?: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** A failure custody reads: the provider's words, and a status where the code is one custody tells apart. */
function withStatus(error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  const status = code === "denied" ? 403 : code === "not_found" ? 404 : code === "limit" ? 429 : undefined;
  return status === undefined || typeof error !== "object" || error === null ? error : Object.assign(error, { status });
}
const statused = async <T>(work: Promise<T>): Promise<T> => {
  try {
    return await work;
  } catch (error) {
    throw withStatus(error);
  }
};
const goneCode = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "gone" || code === "not_found";
};

/** Session `id`'s CDP target as pi-browser attaches to it. One that is a URL alone is dialled by that URL. One with headers
 *  or a message limit is reached by its `dial` alone: the driver URL beside it is a placeholder no browser answers, so
 *  nothing can dial the browser without them. */
const attachTarget = (id: string, { url, headers, maxMessageBytes }: CdpTarget): AttachTarget =>
  headers === undefined && maxMessageBytes === undefined
    ? { sdkCdpUrl: url }
    : { sdkCdpUrl: placeholderUrl(id), dial: { url, ...(headers === undefined ? {} : { headers }), ...(maxMessageBytes === undefined ? {} : { maxMessageBytes }) } };

/** What a session holds in this process, by provider and session id: its download-behaviour socket. */
const sockets = new Map<string, CdpSession>();
const opening = new Map<string, Promise<void>>();
/** The sockets each run's browser (the ClaimBrowser its provider is over) opened, by the same keys: let go with the run. */
const heldBy = new WeakMap<ClaimBrowser, Set<string>>();
/** Who saves to a saved sign-in now, by provider and pointer. */
type Saver = { tag: string; owner: string; running?: () => Promise<boolean>; settle?: () => Promise<void> };
const savers = new Map<string, Saver>();

const freeSaver = (tag: string) => {
  for (const [key, held] of savers) if (held.tag === tag) savers.delete(key);
};
const isSaver = (tag: string) => [...savers.values()].some((held) => held.tag === tag);

/** True when `work` ends within `ms`; false at the deadline. */
async function within(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work.then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, ms)); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** The one-saver rule: a holder that no longer runs is replaced once its settle time is waited out; the same tag keeps it;
 *  the same owner's successor (a relaunch asks for its replacement while the old session is still being released) waits
 *  for the release; any other is refused. */
async function claimSaver(key: string, tag: string, owner: string, signal: AbortSignal | undefined, sleep: (ms: number) => Promise<void>): Promise<void> {
  for (const end = Date.now() + SAVER_WAIT_MS; ; ) {
    const held = savers.get(key);
    if (!held || held.tag === tag) return void savers.set(key, { tag, owner });
    const running = held.running ? await held.running().catch(() => true) : true;
    if (running) {
      if (held.owner !== owner) throw new BrowserFailureError(browserFailure("refused", `browser profile: ${ONE_SAVER}`));
      if (Date.now() > end) throw new BrowserFailureError(browserFailure("refused", `browser profile: ${STILL_ENDING}`));
      signal?.throwIfAborted();
      await sleep(100);
      continue;
    }
    if (held.settle && !(await within(held.settle(), end - Date.now()))) throw new BrowserFailureError(browserFailure("refused", `browser profile: ${STILL_ENDING}`));
    if (savers.get(key) === held) savers.delete(key);
    signal?.throwIfAborted();
    await sleep(0);
  }
}

/** Whether `asked` is the list `only`, in any order. */
const sameList = (asked: readonly string[] | undefined, only: readonly string[]): boolean =>
  asked !== undefined && asked.length === only.length && [...asked].sort().every((host, at) => host === [...only].sort()[at]);

/** pi-browser's provider over `computer`, a browser computer the claim or the plane opened. */
export function claimBrowserProvider(computer: ClaimBrowser, options: BrowserComputerOptions = {}): BrowserProvider {
  const features = computer.features;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const held = (id: string) => `${computer.provider}|${id}`;
  const mine = heldBy.get(computer) ?? new Set<string>();
  heldBy.set(computer, mine);
  const caps: ProviderCaps = {
    profiles: features.profiles !== undefined && options.signIn !== undefined,
    // What a session is created with that its record may say: Verified where the provider offers stealth; no proxy,
    // place, region or context by id (serve's policy asks none).
    settings: { proxies: false, verified: features.stealth === true, geolocation: false, region: false, context: false },
    // Its provider holds each session to the list the claim opened it with (create, below, takes no other).
    ...(computer.only ? { navigationAllow: true } : {}),
  };

  const status = async (ref: LeaseRef, signal?: AbortSignal): Promise<ResourceStatus> => ((await statused(computer.running(ref.id, signal))) ? "running" : "gone");
  const running = (ref: LeaseRef) => async () => (await status(ref, AbortSignal.timeout(2_000))) === "running";
  const settle = features.profiles?.settleMs ? () => sleep(features.profiles!.settleMs) : undefined;
  const holdSaver = (ref: LeaseRef) => {
    for (const one of savers.values()) if (one.tag === ref.tag) Object.assign(one, { running: running(ref), ...(settle ? { settle } : {}) });
  };
  const endSocket = (id: string) => {
    sockets.get(held(id))?.close();
    sockets.delete(held(id));
    mine.delete(held(id));
  };

  const provider: BrowserProvider = {
    name: computer.provider,
    caps,

    async create(spec: SessionSpec, signal: AbortSignal) {
      signal?.throwIfAborted();
      if (computer.only && !sameList(spec.navigation?.allow, computer.only)) {
        throw new BrowserFailureError(browserFailure("refused", "browser navigation: this run's browser is held to the hosts its run lists, and was asked for another list. No session was started."));
      }
      const profile = spec.profile;
      if (profile && (!options.signIn || profile.name !== options.signIn.name || !features.profiles)) {
        throw new BrowserFailureError(browserFailure("refused", `browser profile: this run has no saved sign-in named "${profile.name}" to open. No session was started.`));
      }
      const pointer = profile ? options.signIn!.pointer : undefined;
      if (profile?.save && pointer) await claimSaver(`${computer.provider}|${pointer}`, spec.tag, `${spec.metadata.run}|${spec.metadata.label}`, signal, sleep);
      const session: BrowserSpec = {
        viewport: { width: spec.viewport.width, height: spec.viewport.height },
        ...(features.stealth && spec.verified ? { stealth: true } : {}),
        ...(features.headless && options.headless ? { headless: true } : {}),
        ...(pointer ? { profile: { pointer, save: profile!.save } } : {}),
      };
      // The vendor ends a session at its lifetime from create (wall-clock) or after that long with no client
      // (inactivity): custody's session timeout for the one, its idle release for the other (the session timeout where
      // idle release is off, 0). Never below the vendor's shortest (Kernel's 10 s), which it would refuse.
      const asked = features.timeout === "inactivity" && spec.idleTimeoutS > 0 ? spec.idleTimeoutS : spec.maxLifetimeS;
      const lifetimeS = Math.max(asked, Math.ceil((features.minLifetimeMs ?? 0) / 1000));
      let id: string;
      try {
        // An idle-ended session is still deleted at the session timeout, never at its idle release while in use.
        id = await computer.open(spec.tag, lifetimeS, session, signal, Math.max(spec.maxLifetimeS, lifetimeS));
      } catch (error) {
        // A refusal made nothing, so no session saves. Any other failure may have left its computer running (the provider
        // looks it up by its create label and releases it, and may fail at that too): the claim stays, held by whether the
        // tag still finds a computer, so the next saver replaces it only once none is left.
        if ((error as { code?: unknown } | null)?.code === "denied") freeSaver(spec.tag);
        else if (isSaver(spec.tag)) {
          for (const one of savers.values()) {
            if (one.tag === spec.tag) Object.assign(one, { running: async () => (await computer.find(spec.tag, AbortSignal.timeout(2_000))).length > 0, ...(settle ? { settle } : {}) });
          }
        }
        throw withStatus(error);
      }
      const ref = { id, tag: spec.tag };
      if (isSaver(spec.tag)) holdSaver(ref);
      return ref;
    },

    async findByTag(tag, signal) {
      // Each with when its vendor made it, where its listing said (madeAt): pi-browser keeps that time beside a session it
      // releases for another's tag, which no later lookup lists, so the time it ran is charged from there.
      const found = (await statused(computer.find(tag, signal))).map((id) => {
        const madeAt = computer.madeAt?.(id);
        return madeAt ? { id, tag, madeAt } : { id, tag };
      });
      // No browser left under a saver's tag: one may have just ended (a create whose reply was lost, found and released
      // by the provider), and the vendor may still be writing the profile back, so its settle time is waited out first.
      if (found.length === 0) {
        if (isSaver(tag) && settle) await settle();
        freeSaver(tag);
      }
      for (const ref of found) if (isSaver(ref.tag)) holdSaver(ref);
      return found;
    },

    status,

    async attach(ref, signal): Promise<AttachTarget> {
      signal?.throwIfAborted();
      // The provider's connect target as a driver dials it: one behind a gateway that fronts its sockets (hostEnv) already
      // gives the gateway's URL.
      const target = attachTarget(ref.id, await statused(computer.cdp(ref.id)));
      // A provider that keeps a session's downloads keeps only what the browser was told to save into its folder, and
      // that lasts as long as the socket that told it: one per session, held until its release. A failure costs the
      // files, not the session.
      const downloads = features.downloads;
      if (downloads && computer.downloads && !sockets.get(held(ref.id))?.open) {
        let pending = opening.get(held(ref.id));
        if (!pending) {
          pending = (async () => {
            const socket = await cdpCall(target, "Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads.path, eventsEnabled: true }).catch(() => undefined);
            if (socket) {
              sockets.set(held(ref.id), socket);
              mine.add(held(ref.id));
            }
          })().finally(() => opening.delete(held(ref.id)));
          opening.set(held(ref.id), pending);
        }
        await pending;
      }
      return target;
    },

    // The protocol's release takes no signal: a release is never cut short, so no session is left billing.
    async release(ref) {
      await opening.get(held(ref.id));
      endSocket(ref.id);
      try {
        await computer.close(ref.id);
      } catch (error) {
        // Already gone is released.
        if (!goneCode(error)) throw withStatus(error);
      }
      if (isSaver(ref.tag) && settle) await settle();
      freeSaver(ref.tag);
    },
  };

  const kept = computer.downloads;
  if (kept) {
    provider.downloads = {
      async list(ref): Promise<RemoteFile[]> {
        return (await statused(kept.list(ref.id))).map((file) => ({ name: file.name, sizeBytes: file.sizeBytes, modifiedAt: file.modifiedAt }));
      },
      read: (ref, name, maxBytes) => statused(kept.read(ref.id, name, maxBytes)),
    };
  }
  return provider;
}

/** The plane's vendor as a computer provider of the registry, made with the run's tool keys and the server's own variables
 *  its descriptor names (computer-keys.ts providerFromEnv): the same provider an agent's browser computer is, on the keys
 *  the tool plane resolved it by, through the gateway the key checks and sign-ins go through. */
export async function planeComputer(vendor: string, env: NodeJS.ProcessEnv): Promise<ComputerProvider> {
  const made = await providerFromEnv(vendor, env);
  if (!made.ok) throw new BrowserFailureError(browserFailure("browser_unavailable", `The browser does not run here: ${made.error.message}.`));
  return made.value;
}

/** The run a plane browser's sessions are made for: its id and claim epoch, the server that holds it and when that run
 *  started (the run row's startedAt), so its sessions carry each (runLabels) and a sweep holds to them. */
export type BrowserRun = { readonly runId: string; readonly epoch: number; readonly server: string; readonly startedAt: number };

/** The labels beside the run's that a sweep of `run`'s sessions holds each one to: its server's and its run's start. */
export const browserRunScope = (run: Pick<BrowserRun, "server" | "startedAt">): Record<string, string> => ({ [RUN_SERVER_LABEL]: run.server, [RUN_START_LABEL]: String(run.startedAt) });

/** The run's browser sessions of a lower claim epoch released, as a computer's are when a claim starts it (the janitor's
 *  releaseOlder): a runner that died after the vendor made a session and before its id was kept left one this claim's
 *  labels would never find. Only this server's run of this start's sessions: another server's run of the same id, and an
 *  earlier run of the id on this server, are neither released nor counted as a later claim's. One that ended may have
 *  been saving to the run's sign-in, and this process holds no saver for it, so when any was ended the provider's settle
 *  time is waited out before the plane's browser opens a session. The ones released, by id, each with when the sweep
 *  answered (ClaimBrowser.sweptOlder). */
export async function releaseOlderBrowsers(
  provider: ComputerProvider,
  run: BrowserRun,
  { signal, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) }: { readonly signal?: AbortSignal; readonly sleep?: (ms: number) => Promise<void> } = {},
): Promise<ReadonlyMap<string, string>> {
  const older = await releaseOlder(provider, run.runId, run.epoch, { labels: browserRunScope(run), ...(signal ? { signal } : {}) });
  if (!older.ok) throw new BrowserFailureError(browserFailure("browser_unavailable", `The browser does not run here: ${older.error.message}.`));
  const at = new Date().toISOString();
  const settleMs = provider.capabilities().browser?.profiles?.settleMs ?? 0;
  if (settleMs > 0 && older.value.released.length + older.value.detached.length > 0) await sleep(settleMs);
  return new Map(older.value.released.map((ref) => [ref.id, at]));
}

/** A run's browser over `provider`, a browser computer provider (the plane's vendor, or a test's stand-in), as the claim
 *  opens an agent's browser computer: each session made under the run's labels with its server's and its start's (`run`,
 *  when the run holds a claim, so this server's sweep finds what it left and no other's), for at most the provider's
 *  longest lifetime. A provider of another kind is refused. */
export function planeBrowser(provider: ComputerProvider, run: BrowserRun | undefined): ClaimBrowser {
  return planeClaim(provider, run).browser;
}

/** `only`: the hosts its sessions are held to, asked of a provider that holds them to a list; without one, an open network,
 *  which a provider of lists alone refuses at its create. Neither is ever made in the other's place. */
function planeClaim(provider: ComputerProvider, run: BrowserRun | undefined, recovery?: BrowserRecovery, only?: readonly string[]) {
  if (!isBrowserProvider(provider)) throw new BrowserFailureError(browserFailure("browser_unavailable", `The browser does not run here: the ${provider.id} provider gives no browser.`));
  if (only && !provider.capabilities().network.includes("allow")) throw new BrowserFailureError(browserFailure("browser_unavailable", `The browser does not run here: the ${provider.id} provider does not hold a browser to a list of hosts.`));
  const spec = { image: BROWSER_IMAGE, lifetimeMs: provider.capabilities().maxLifetimeMs, network: only ? { allow: [...only] } : ("open" as const), labels: run ? runLabels(run.runId, run.epoch, run.server, run.startedAt) : {} };
  const { browser, release } = claimBrowser(provider, spec, run?.server, undefined, recovery);
  return { browser: only ? { ...browser, only: [...only] } : browser, release };
}

/** The plane's browser for a run's claim (planeBrowser), over `provider`, the plane's vendor: with `sweep` (the default,
 *  and only under a claim), the run's sessions of a lower claim epoch released first (releaseOlderBrowsers), and the ones
 *  it released carried on the browser by id with when it answered (ClaimBrowser.sweptOlder), so the claim's open charges
 *  an owed one to then. A stand-in vendor (a test's) is opened unswept. */
export async function openPlaneBrowser(
  provider: ComputerProvider,
  run: BrowserRun | undefined,
  { sweep = true, signal, sleep, savedTags }: { readonly savedTags?: ReadonlySet<string>; readonly sweep?: boolean; readonly signal?: AbortSignal; readonly sleep?: (ms: number) => Promise<void> } = {},
): Promise<ClaimBrowser> {
  if (!run || !sweep) return planeClaim(provider, run, { savedTags }).browser;
  return (await openPlaneClaim(provider, run, { signal, sleep })).browser;
}

/** The runner keeps the release handle and hands only the browser to the child. */
export async function openPlaneClaim(provider: ComputerProvider, run: BrowserRun | undefined, options: Parameters<typeof releaseOlderBrowsers>[2] & { store?: Partial<Pick<Store, "readJournal">>; only?: readonly string[] } = {}) {
  if (!isBrowserProvider(provider)) throw new BrowserFailureError(browserFailure("browser_unavailable", `The browser does not run here: the ${provider.id} provider gives no browser.`));
  const swept = run ? await releaseOlderBrowsers(provider, run, options) : undefined;
  const savedUsage = run && await savedBrowserUsage(options.store, run, provider);
  return planeClaim(provider, run, { sweptOlder: swept, savedUsage }, options.only);
}

/** What the run's browser holds as its claim lets the run go, from pi-browser's open-session inventory once its releases
 *  have drained: every row still there is a session its custody holds (a release that failed, a lost one reconcile takes
 *  again); its id, or where its create's answer was lost (no id), its tag, any session of which it may hold. `custody`:
 *  the ids of every session its custody held in this process, released since or not: a session it released itself is
 *  billed by its own record, never again here, though the vendor may list it as running a moment after its release. */
export function browserHolds(rows: ReadonlyArray<{ readonly tag: string; readonly resourceId: string | null }>, custody: Iterable<string> = []): BrowserHolds {
  return {
    ids: new Set([...custody, ...rows.flatMap((row) => (row.resourceId === null ? [] : [row.resourceId]))]),
    tags: new Set(rows.filter((row) => row.resourceId === null).map((row) => row.tag)),
  };
}

/** At the claim's let-go: every session of the run's labels (its run, this claim's epoch) that what `rows` reads
 *  (browserHolds, read once the vendor's list answered) does not hold, released (ClaimBrowser.releaseUnheld), with
 *  `options` recording around each release; undefined for a browser that names no run and epoch. */
export async function releaseUnheldBrowsers(computer: ClaimBrowser, rows: () => Promise<ReadonlyArray<{ readonly tag: string; readonly resourceId: string | null }>>, custody: Iterable<string> = [], options: UnheldOptions = {}): Promise<UnheldSessions | undefined> {
  return computer.releaseUnheld?.(async () => browserHolds(await rows(), custody), options);
}

/** The sessions pi-browser's onRaceReleased tells (a release by `tag` ended them beside its own), as the charge of the
 *  browsers nothing held takes them (browser-cost.ts unheld): each from when its vendor made it, the time pi-browser kept
 *  beside it (`madeAt`, so a later process has it too), else this process's listing's (ClaimBrowser.madeAt); null where
 *  neither says. */
export function raceReleasedSessions({ tag, ids, madeAt }: { tag: string; ids: readonly string[]; madeAt?: Readonly<Record<string, string>> }, computer: Pick<ClaimBrowser, "madeAt">): UnheldSessions {
  return { released: ids.map((id) => ({ id, tag, createdAt: madeAt?.[id] ?? computer.madeAt?.(id) ?? null })), failed: [], creating: [] };
}

/** When the run's process lets the run go: closes the download sockets its browser's sessions hold, released or not (a
 *  runner that closes leaves a session to the next claim, whose attach opens its own). An open socket would keep the
 *  process from exiting. A socket still opening is closed once it opens. */
export async function closeHeldSockets(computer: ClaimBrowser): Promise<void> {
  const mine = heldBy.get(computer);
  if (!mine) return;
  await Promise.all([...opening.keys()].filter((key) => key.startsWith(`${computer.provider}|`)).map((key) => opening.get(key)));
  for (const key of mine) {
    sockets.get(key)?.close();
    sockets.delete(key);
  }
  mine.clear();
}

/** Tests only: forgets every session's socket and saver this process holds. */
export function resetBrowserComputerHoldings(): void {
  for (const socket of sockets.values()) socket.close();
  sockets.clear();
  opening.clear();
  savers.clear();
}
