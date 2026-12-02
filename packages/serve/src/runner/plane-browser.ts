// The tool plane's browser, held by the runner. A run whose revision binds `browser` is handed no browser vendor's key
// (run-secrets.ts SERVER_ONLY): its runner reads the vendor's keys for the claim and opens the vendor's browser itself, as
// it opens an agent's browser computer (workspace/computer-for-claim.ts claimBrowser), and the run's browser tool opens
// its sessions through that ClaimBrowser. A run's own process reaches it over its channel (held.ts planeBrowsers), so
// neither its environment nor its pipe of keys ever holds a vendor key; what it gets is each session's CDP URL, which its
// driver dials, and the session's bytes and usage through the runner's calls.
import { type ComputerProvider, RUN_LABEL } from "@parcha/agentrun-computer";
import type { Revision } from "../agent-rows.js";
import { fauxFetch } from "../decisions.js";
import { FAUX_ENV } from "../model.js";
import { BROWSER_FIELDS, needsOf, unlockedFields } from "../run-secrets.js";
import { getSealedKey } from "../server-keys.js";
import { type Vendors, vendorsOver } from "../sign-ins.js";
import type { Claim, SealedKeys } from "../store/store.js";
import { BROWSER_KEYS } from "../tool-plane.js";
import { FAUX_VENDOR_API_ENV } from "../tools.js";
import { providerError } from "../workspace/provider-error-words.js";
import type { ClaimBrowser } from "../workspace/resolve-computer.js";
import { type BrowserSlots, slottedBrowser } from "../capacity-slots.js";
import { openRunKeys } from "./claim-secrets.js";
import { held } from "./held.js";
import { type HeldRedact, type Redact, secretRedactor } from "./redact.js";

/** Every browser vendor's key names (tool-plane.ts BROWSER_KEYS: Browserbase's key and project, Kernel's key): read by the
 *  runner for a claim, never handed to the run. */
export const PLANE_BROWSER_KEYS: readonly string[] = [...new Set([...Object.values(BROWSER_KEYS).flat(), ...BROWSER_FIELDS])];

/** The plane's browser for one claim, as the run's browser tool reaches it. */
export type PlaneBrowsers = {
  /** Which vendors' keys the runner holds for the claim, by vendor id (tool-plane.ts recheckPlane reads it in place of
   *  the claim's environment). Names alone, never a value. */
  readonly held: Readonly<Record<string, boolean>>;
  /** Vendor `vendor`'s browser for the claim (browser-computer.ts openPlaneBrowser: the run's sessions of a lower claim
   *  epoch released first), made by the runner on the claim's keys. A vendor id the plane does not know is refused. */
  open(vendor: string): Promise<ClaimBrowser>;
  /** On the runner alone: the vendors' saved sign-in profiles on the claim's keys (sign-ins.ts vendorsOver). A run's own
   *  process has its sign-in made by its runner (held.ts runSignIn). */
  readonly vendors?: Vendors;
  /** On the runner alone, under --faux: the environment the vendor's provider is made with (the claim's keys over the
   *  runner's own variables), which the tests' faux browser (tools.ts FAUX_BROWSER_ENV) is given in its place. */
  readonly vendorEnv?: () => NodeJS.ProcessEnv;
  /** On the runner alone, at the claim's end: every session the claim's browsers made and did not end, ended (its
   *  vendor's delete), as an agent's browser computer's are at its claim's release. A run's process that died, or one
   *  that never lets go, leaves none running past its claim. */
  readonly release?: () => Promise<void>;
};

/** What the keys are read from: the store's sealed keys and runs' launches, the runner's seal key and its environment. */
export type PlaneKeysDeps = {
  readonly store: { readonly sealedKeys: Pick<SealedKeys, "get">; readonly runs?: { launch(runId: string): Promise<{ readonly sealed: Uint8Array | null }> } };
  readonly sealKey: Buffer | undefined;
  readonly env?: NodeJS.ProcessEnv;
  /** The claim's redactor: each key read is held in it (redact.ts HeldRedact.hold), so a vendor's echo of one is cut from
   *  whatever the run writes, as it was when the run was handed them. */
  readonly redact?: HeldRedact;
  /** Run `runId`'s browser slots (computer-for-claim.ts browserSlotsOf), held by each plane session it opens. */
  readonly slots?: (runId: string) => BrowserSlots | undefined;
};

/** The browser vendors' keys a claim of `revision` opens its browser with, read on the runner: none where the revision
 *  binds no tool they unlock (run-secrets.ts unlockedFields); else each one the run carries itself (its own tool key,
 *  sealed with its launch, one its revision declares: run-keys.ts) over the runner's (its environment's value, else the
 *  one saved in the store, opened under its seal key), as claimSecrets laid them before the run stopped being handed
 *  them. */
export async function planeBrowserKeys(deps: PlaneKeysDeps, revision: Revision, runId: string | undefined): Promise<Record<string, string>> {
  const needs = await needsOf(revision);
  const bound = unlockedFields(needs.tools).filter((name) => PLANE_BROWSER_KEYS.includes(name));
  if (bound.length === 0) return {};
  // A run carries only the keys its revision declares (run-keys.ts declaredFrom), which hold every one a bound tool
  // unlocks: each name here is one of them.
  const carried = runId !== undefined && deps.sealKey && deps.store.runs ? await openRunKeys({ runs: deps.store.runs, sealKey: deps.sealKey }, runId) : undefined;
  const keys: Record<string, string> = {};
  for (const name of bound) {
    const value = carried?.[name] || deps.env?.[name] || (deps.sealKey ? await getSealedKey(deps.store, deps.sealKey, name) : undefined);
    if (value) keys[name] = value;
  }
  deps.redact?.hold(Object.values(keys));
  return keys;
}

/** `error` with every string it holds cut by `cut`, at any depth: its message, each own field (a BrowserFailureError's
 *  `failure`, its `message` included), each error it holds (its cause), and its stack, rebuilt from its cut name and
 *  message and its frames, each cut. An error crosses a run's channel as its name, message, stack and own fields, an
 *  object field whole (run-channel.ts), and a vendor's refusal may quote the key it was sent with. V8 writes a stack out
 *  at its first read, from the message as it was then: a stack read before the cut (a log line, a debugger) still holds
 *  the key, so it is made again here, never left. */
export function cutError(error: unknown, cut: (text: string) => string, seen = new WeakSet<object>()): unknown {
  if (typeof error === "string") return cut(error);
  if (error === null || typeof error !== "object" || seen.has(error)) return error;
  seen.add(error);
  if (ArrayBuffer.isView(error) || error instanceof ArrayBuffer) return error;
  const fields = error as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(error)) {
    if (name === "stack") continue;
    const field = Object.getOwnPropertyDescriptor(error, name);
    if (field && "value" in field && field.writable) fields[name] = cutError(field.value, cut, seen);
  }
  if (error instanceof Error) {
    const frames = String(error.stack ?? "").split("\n").filter((line) => /^\s+at /.test(line)).map(cut);
    Object.defineProperty(error, "stack", { value: [`${cut(String(error.name))}: ${error.message}`, ...frames].join("\n"), writable: true, enumerable: false, configurable: true });
  }
  return error;
}

/** `browser` with every method's error cut (cutError): what a run's process receives of it carries no key the claim
 *  holds, in any form. */
export function cutBrowser(browser: ClaimBrowser, cut: (text: string) => string): ClaimBrowser {
  const guard = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    try {
      return await fn(...args);
    } catch (error) {
      throw cutError(error, cut);
    }
  };
  return {
    ...browser,
    open: guard((...args: Parameters<ClaimBrowser["open"]>) => browser.open(...args)),
    find: guard((...args: Parameters<ClaimBrowser["find"]>) => browser.find(...args)),
    running: guard((...args: Parameters<ClaimBrowser["running"]>) => browser.running(...args)),
    url: guard((id: string) => browser.url(id)),
    close: guard((id: string) => browser.close(id)),
    ...(browser.usage ? { usage: guard((...args: Parameters<NonNullable<ClaimBrowser["usage"]>>) => browser.usage!(...args)) } : {}),
    ...(browser.releaseUnheld ? { releaseUnheld: guard((...args: Parameters<NonNullable<ClaimBrowser["releaseUnheld"]>>) => browser.releaseUnheld!(...args)) } : {}),
    ...(browser.downloads
      ? { downloads: { list: guard((id: string) => browser.downloads!.list(id)), read: guard((id: string, name: string, maxBytes: number) => browser.downloads!.read(id, name, maxBytes)) } }
      : {}),
  };
}

/** What the claim's browsers share: every session id the claim may reach (each one its browsers made, found, swept or
 *  read listed under its run), and each one made and not yet ended, with the browser that ends it. */
type ClaimSessions = { readonly known: Set<string>; readonly open: Map<string, ClaimBrowser> };

/** The words a call on a session that is not the claim's gets, which never say whether it exists elsewhere. */
const NOT_THE_RUNS = "no session of this run has that id";

/** `browser`, `vendor`'s for `claim`, reaching only the claim's run's sessions. The runner's vendor account holds every
 *  run's: a session id is the claim's when one of its browsers made it, found it under its tag, or swept it as an older
 *  claim's, or when the vendor lists it under the run's label (RUN_LABEL; a session another of the claim's browsers made
 *  is listed so). Any other id is answered as a session its vendor does not know: not running, nothing to close, no
 *  usage, no CDP URL and no downloads, and the vendor is never asked about it by id. With `signIn` (the run's process
 *  asks), a session's profile is the sign-in the runner handed the run for the vendor, pointer and save alike, or none:
 *  another agent's sign-in, or one made up, is refused, and no session is made. */
function claimScoped(browser: ClaimBrowser, vendor: string, provider: ComputerProvider, claim: Pick<Claim, "runId" | "epoch"> | undefined, sessions: ClaimSessions, signIn: PlaneOptions["signIn"]): ClaimBrowser {
  for (const id of browser.sweptOlder?.keys() ?? []) sessions.known.add(id);
  const owns = async (id: unknown): Promise<boolean> => {
    if (typeof id !== "string" || id === "") return false;
    if (sessions.known.has(id)) return true;
    if (!claim) return false;
    const listed = await provider.list({ [RUN_LABEL]: claim.runId });
    if (!listed.ok) throw providerError(listed.error);
    if (!listed.value.some((one) => one.ref.id === id)) return false;
    sessions.known.add(id);
    return true;
  };
  const notTheRuns = () => providerError({ code: "not_found", message: NOT_THE_RUNS });
  return {
    ...browser,
    async open(tag, lifetimeS, spec, signal, endS) {
      const profile = spec?.profile;
      if (profile && signIn) {
        const handed = signIn(vendor);
        if (!handed || handed.ref !== profile.pointer || handed.save !== profile.save) {
          const { BrowserFailureError, browserFailure } = await import("@parcha/pi-browser");
          throw new BrowserFailureError(browserFailure("refused", "browser profile: the profile asked for is not the sign-in this run was handed. No session was started."));
        }
      }
      const id = await browser.open(tag, lifetimeS, spec, signal, endS);
      sessions.known.add(id);
      sessions.open.set(id, browser);
      return id;
    },
    async find(tag, signal) {
      const ids = await browser.find(tag, signal);
      for (const id of ids) sessions.known.add(id);
      return ids;
    },
    running: async (id, signal) => ((await owns(id)) ? browser.running(id, signal) : false),
    async url(id) {
      if (!(await owns(id))) throw notTheRuns();
      return browser.url(id);
    },
    async close(id) {
      if (!(await owns(id))) return;
      await browser.close(id);
      sessions.open.delete(id);
    },
    ...(browser.usage ? { usage: async (id: string, signal?: AbortSignal) => ((await owns(id)) ? browser.usage!(id, signal) : undefined) } : {}),
    ...(browser.releaseUnheld
      ? {
          async releaseUnheld(...args: Parameters<NonNullable<ClaimBrowser["releaseUnheld"]>>) {
            const swept = await browser.releaseUnheld!(...args);
            for (const one of swept.released) sessions.open.delete(one.id);
            return swept;
          },
        }
      : {}),
    ...(browser.downloads
      ? {
          downloads: {
            async list(id: string) {
              if (!(await owns(id))) throw notTheRuns();
              return browser.downloads!.list(id);
            },
            async read(id: string, name: string, maxBytes: number) {
              if (!(await owns(id))) throw notTheRuns();
              return browser.downloads!.read(id, name, maxBytes);
            },
          },
        }
      : {}),
  };
}

/** How the plane's browsers for a claim are made and what they answer to (planeBrowsersOn). */
export type PlaneOptions = {
  /** The claim's redactor: everything a browser's call throws is cut by it, beside the claim's browser keys, each in
   *  every form (redact.ts secretRedactor). */
  readonly redact?: Redact;
  /** The sign-in the runner handed the run for a vendor (held.ts runSignIn), where the run's own process is the caller:
   *  a session's profile must be it (claimScoped). Absent: the caller is the runner's own code, whose profile is the
   *  sign-in it read itself. */
  readonly signIn?: (vendor: string) => { readonly ref: string; readonly save: boolean } | undefined;
  /** The vendor's provider over its environment: planeComputer's, unless a test stands in for it. */
  readonly provider?: (vendor: string, env: NodeJS.ProcessEnv) => Promise<ComputerProvider>;
  /** The run's browser slots (capacity-slots.ts runBrowserSlots): each session a vendor's browser opens is held to its
   *  account's and its own, where its launch names a limit. Absent: none held. */
  readonly slots?: BrowserSlots;
};

/** The plane's browsers for `claim` on the runner, over `keys` (planeBrowserKeys) and `env`, the claim's environment (a
 *  vendor's gateway variables, the computer providers' host variables, and --faux's): the vendor's provider is made
 *  from the claim's keys alone, never a vendor key `env` holds beside them, so a claim whose revision binds no browser
 *  opens none. Each browser reaches only the claim's run's sessions (claimScoped), what it throws is cut (cutBrowser),
 *  and the claim's release ends every session they made that is still open. */
export function planeBrowsersOn(keys: Readonly<Record<string, string>>, env: NodeJS.ProcessEnv, claim: Pick<Claim, "runId" | "epoch"> | undefined, options: PlaneOptions = {}): PlaneBrowsers {
  const base: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!PLANE_BROWSER_KEYS.includes(name)) base[name] = value;
  const vendorEnv = (): NodeJS.ProcessEnv => ({ ...base, ...keys });
  const keyCut = secretRedactor(Object.values(keys));
  const redact = options.redact;
  const cut = (text: string): string => keyCut(redact ? redact(text) : text);
  const vendorFetch = async () => (env[FAUX_ENV] ? fauxFetch(env, FAUX_VENDOR_API_ENV) : fetch);
  const sessions: ClaimSessions = { known: new Set(), open: new Map() };
  return {
    held: Object.fromEntries(Object.entries(BROWSER_KEYS).map(([vendor, names]) => [vendor, names.every((name) => Boolean(keys[name]))])),
    async open(vendor) {
      const { BrowserFailureError, browserFailure } = await import("@parcha/pi-browser");
      if (typeof vendor !== "string" || !Object.hasOwn(BROWSER_KEYS, vendor)) throw new BrowserFailureError(browserFailure("browser_unavailable", `The browser does not run here: ${JSON.stringify(vendor)} is not a browser vendor.`));
      const { openPlaneBrowser, planeComputer } = await import("../browser-computer.js");
      try {
        const provider = await (options.provider ?? planeComputer)(vendor, vendorEnv());
        const plane = await openPlaneBrowser(provider, claim);
        return cutBrowser(claimScoped(options.slots ? slottedBrowser(plane, options.slots) : plane, vendor, provider, claim, sessions, options.signIn), cut);
      } catch (error) {
        throw cutError(error, cut);
      }
    },
    vendors: vendorsOver(vendorEnv, vendorFetch),
    vendorEnv,
    async release() {
      const open = [...sessions.open];
      sessions.open.clear();
      for (const [id, browser] of open) await browser.close(id).catch(() => undefined);
    },
  };
}

/** The plane's browsers for a claim of `revision`: on the runner (it holds a seal key, or no runner seam is set), made
 *  here from the keys it reads (planeBrowserKeys) over `claimed`, the claim's environment (claim-secrets.ts claimSecrets,
 *  which holds none of them); in a run's own process, asked of its runner (held.ts planeBrowsers), which holds the keys and
 *  opens the vendor's browser for it. */
export async function claimPlaneBrowsers(deps: PlaneKeysDeps, revision: Revision, claim: Pick<Claim, "runId" | "epoch">, claimed: NodeJS.ProcessEnv): Promise<PlaneBrowsers> {
  const seam = deps.sealKey ? undefined : held();
  if (seam) return seam.planeBrowsers();
  const slots = deps.slots?.(claim.runId);
  return planeBrowsersOn(await planeBrowserKeys(deps, revision, claim.runId), claimed, claim, { ...(deps.redact ? { redact: deps.redact } : {}), ...(slots ? { slots } : {}) });
}
