// The tool plane's browser, held by the runner. A run whose revision binds `browser` is handed no browser vendor's key
// (run-secrets.ts SERVER_ONLY): its runner reads the vendor's keys for the claim and opens the vendor's browser itself, as
// it opens an agent's browser computer (workspace/computer-for-claim.ts claimBrowser), and the run's browser tool opens
// its sessions through that ClaimBrowser. A run's own process reaches it over its channel (held.ts planeBrowsers), so
// neither its environment nor its pipe of keys ever holds a vendor key; what it gets is each session's CDP URL, which its
// driver dials, and the session's bytes and usage through the runner's calls.
import type { Revision } from "../agent-rows.js";
import { fauxFetch } from "../decisions.js";
import { FAUX_ENV } from "../model.js";
import { declaredFrom } from "../run-keys.js";
import { BROWSER_FIELDS, needsOf, unlockedFields } from "../run-secrets.js";
import { getSealedKey } from "../server-keys.js";
import { type Vendors, vendorsOver } from "../sign-ins.js";
import type { Claim, SealedKeys } from "../store/store.js";
import { BROWSER_KEYS } from "../tool-plane.js";
import { FAUX_VENDOR_API_ENV } from "../tools.js";
import type { ClaimBrowser } from "../workspace/resolve-computer.js";
import { openRunKeys } from "./claim-secrets.js";
import { held } from "./held.js";
import type { HeldRedact } from "./redact.js";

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
};

/** What the keys are read from: the store's sealed keys and runs' launches, the runner's seal key and its environment. */
export type PlaneKeysDeps = {
  readonly store: { readonly sealedKeys: Pick<SealedKeys, "get">; readonly runs?: { launch(runId: string): Promise<{ readonly sealed: Uint8Array | null }> } };
  readonly sealKey: Buffer | undefined;
  readonly env?: NodeJS.ProcessEnv;
  /** The claim's redactor: each key read is held in it (redact.ts HeldRedact.hold), so a vendor's echo of one is cut from
   *  whatever the run writes, as it was when the run was handed them. */
  readonly redact?: Pick<HeldRedact, "hold">;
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
  const carried = runId !== undefined && deps.sealKey && deps.store.runs ? await openRunKeys({ runs: deps.store.runs, sealKey: deps.sealKey }, runId) : undefined;
  const declared = carried ? declaredFrom(needs, revision) : [];
  const keys: Record<string, string> = {};
  for (const name of bound) {
    const own = declared.includes(name) ? carried?.[name] : undefined;
    const value = own || deps.env?.[name] || (deps.sealKey ? await getSealedKey(deps.store, deps.sealKey, name) : undefined);
    if (value) keys[name] = value;
  }
  deps.redact?.hold(Object.values(keys));
  return keys;
}

/** `text` with each of `values` (4 characters or more) replaced by "[the key]". */
const cutOf = (values: readonly string[]) => (text: string): string => values.filter((value) => value.length >= 4).reduce((out, value) => out.split(value).join("[the key]"), text);

/** `error` with each key value cut from its message and its own string fields: an error crosses a run's channel as its
 *  name, message and own fields (run-channel.ts), and a vendor's refusal may quote the key it was sent with. */
function cutError(error: unknown, cut: (text: string) => string): unknown {
  if (!(error instanceof Error)) return typeof error === "string" ? cut(error) : error;
  error.message = cut(error.message);
  for (const key of Object.keys(error)) {
    const value = (error as unknown as Record<string, unknown>)[key];
    if (typeof value === "string") (error as unknown as Record<string, unknown>)[key] = cut(value);
  }
  return error;
}

/** `browser` with every method's error cut of the claim's keys (cutError): what a run's process receives of it carries
 *  none of them. */
function cutBrowser(browser: ClaimBrowser, cut: (text: string) => string): ClaimBrowser {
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

/** The plane's browsers for `claim` on the runner, over `keys` (planeBrowserKeys) and `env`, the claim's environment (a
 *  vendor's gateway variables, the computer providers' host variables, and --faux's): the vendor's provider is made
 *  from the claim's keys alone, never a vendor key `env` holds beside them, so a claim whose revision binds no browser
 *  opens none. */
export function planeBrowsersOn(keys: Readonly<Record<string, string>>, env: NodeJS.ProcessEnv, claim: Pick<Claim, "runId" | "epoch"> | undefined): PlaneBrowsers {
  const base: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!PLANE_BROWSER_KEYS.includes(name)) base[name] = value;
  const vendorEnv = (): NodeJS.ProcessEnv => ({ ...base, ...keys });
  const cut = cutOf(Object.values(keys));
  const vendorFetch = async () => (env[FAUX_ENV] ? fauxFetch(env, FAUX_VENDOR_API_ENV) : fetch);
  return {
    held: Object.fromEntries(Object.entries(BROWSER_KEYS).map(([vendor, names]) => [vendor, names.every((name) => Boolean(keys[name]))])),
    async open(vendor) {
      const { BrowserFailureError, browserFailure } = await import("@parcha/pi-browser");
      if (typeof vendor !== "string" || !Object.hasOwn(BROWSER_KEYS, vendor)) throw new BrowserFailureError(browserFailure("browser_unavailable", `The browser does not run here: ${JSON.stringify(vendor)} is not a browser vendor.`));
      const { openPlaneBrowser, planeComputer } = await import("../browser-computer.js");
      try {
        return cutBrowser(await openPlaneBrowser(await planeComputer(vendor, vendorEnv()), claim), cut);
      } catch (error) {
        throw cutError(error, cut);
      }
    },
    vendors: vendorsOver(vendorEnv, vendorFetch),
    vendorEnv,
  };
}

/** The plane's browsers for a claim of `revision`: on the runner (it holds a seal key, or no runner seam is set), made
 *  here from the keys it reads (planeBrowserKeys) over `claimed`, the claim's environment (claim-secrets.ts claimSecrets,
 *  which holds none of them); in a run's own process, asked of its runner (held.ts planeBrowsers), which holds the keys and
 *  opens the vendor's browser for it. */
export async function claimPlaneBrowsers(deps: PlaneKeysDeps, revision: Revision, claim: Pick<Claim, "runId" | "epoch">, claimed: NodeJS.ProcessEnv): Promise<PlaneBrowsers> {
  const seam = deps.sealKey ? undefined : held();
  if (seam) return seam.planeBrowsers();
  return planeBrowsersOn(await planeBrowserKeys(deps, revision, claim.runId), claimed, claim);
}
