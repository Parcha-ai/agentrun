// A run's browser that reaches a list of hosts and nothing else (RunLaunch.browserOnly). The list holds outside the
// browser: the provider's own network rule and a proxy of its own keep it, so no page, no code the agent runs in one and
// no person driving it opens another address. The vendors the tool plane names (tool-plane.ts BROWSER_KEYS) have an open
// network alone, so a run with a list never opens one of theirs: it has the one browser of the registry that takes no
// network but a list, or it has none, and says why. That browser is found by its descriptor, never by its id.
//
// Nothing here trusts the browser: a page that broke out of it can answer in its place. So its pictures go only to a
// harness that is known to pass one on without decoding it, held to a size its own bytes say (pi-browser's PictureRule),
// none of its sessions is recorded (a recorder decodes each frame on the runner), and it keeps no saved sign-in.
import { type ComputerProvider, PROVIDERS, providerFor } from "@parcha/agentrun-computer";
import { BrowserFailureError, browserFailure, type PictureRule } from "@parcha/pi-browser";
import { providerSettingsNow } from "./archil-settings.js";
import { KEY_TABLE, providerOptions } from "./computer-keys.js";
import { builtinHarness } from "./harness-table.js";
import { keyReader } from "./key-meta.js";
import { secretRedactor } from "./runner/redact.js";
import type { SealedKeys, Settings } from "./store/store.js";

/** The registry's browser whose network is a list and never anything else; undefined in a build that has none. */
const LISTED = PROVIDERS.find((entry) => entry.network.length === 1 && entry.network[0] === "allow" && entry.capabilities.some(({ kind }) => kind === "browser"));
/** Its provider's id: what its sessions are named and priced by. */
export const LISTED_BROWSER: string = LISTED?.id ?? "none";

/** The largest picture a harness is handed from this browser, in pixels and in bytes: the size of a page's viewport. */
const PICTURE = Object.freeze({ maxWidthPx: 1280, maxHeightPx: 720, maxBytes: 2_000_000 });
/** What `harness` may be shown of this browser's screen: a picture within PICTURE where its adapter's facts say that it
 *  decodes none of that size (AdapterFacts.passesPictures), and none anywhere else. Only a built-in harness's facts count:
 *  what an owner's module or a test's table says of its own does not. */
export const listedPictures = (harness: string | undefined): PictureRule =>
  builtinHarness(harness)?.facts?.passesPictures === true
    ? PICTURE
    : { refused: "This browser reaches only the hosts its run lists, and what it answers is not trusted, so its pictures are not opened on this harness." };

const refused = (why: string) => new BrowserFailureError(browserFailure("browser_unavailable", `The browser does not run here: this run's browser reaches only the hosts it lists, and ${why}.`));

/** Why a run with a list has no browser where its agent's own computer is one: that browser is not held to the list. */
export const ownBrowserRefusal = () => refused("its agent's own browser can't be held to them");
const NOTHING_HOLDS = "nothing here holds a browser to a list";
/** Why it has none where nothing on this runner holds a browser to the list. */
export const noListedBrowser = () => refused(NOTHING_HOLDS);

/** What the browser's provider is made from: the store's sealed keys and settings, the runner's seal key and environment. */
export type ListedDeps = {
  readonly store: { readonly sealedKeys: Pick<SealedKeys, "get">; readonly settings?: Pick<Settings, "get"> };
  readonly sealKey: Buffer | undefined;
  readonly env?: NodeJS.ProcessEnv;
};

/** The options its provider is made with, from the account and the region this server is set up with, read now; `why` where
 *  it is not set up. `hold` is given each key's value as it is read, before anything is done with it. */
async function setUp({ store, sealKey, env = {} }: ListedDeps, hold: (values: readonly string[]) => void): Promise<{ readonly make: () => Promise<ComputerProvider> } | { readonly why: string }> {
  if (LISTED === undefined) return { why: NOTHING_HOLDS };
  const read = keyReader(store, sealKey, env);
  const keys: Record<string, string> = {};
  for (const { name } of KEY_TABLE.keys[LISTED.id] ?? []) {
    const value = await read(name);
    if (value !== undefined) keys[name] = value;
  }
  hold(Object.values(keys));
  const options = providerOptions(LISTED.id, keys, await providerSettingsNow(undefined, store, env));
  if (!options.ok) return { why: `the one that can be held to them is not set up here: ${options.error.message}` };
  return { make: async () => providerFor(LISTED.id as never, options.options as never) };
}

/** The provider, on what this server is set up with now (setUp, and its `hold`). */
export async function listedBrowser(deps: ListedDeps, hold: (values: readonly string[]) => void): Promise<ComputerProvider> {
  const found = await setUp(deps, hold);
  if ("why" in found) throw refused(found.why);
  return found.make();
}

/** The kinds of an agent's own computer that have a browser in them, which nothing here holds to a list. */
const HAS_A_BROWSER: ReadonlySet<string> = new Set(["browser", "desktop", "phone"]);

/** Why a run with a list is not run on this server, as its end says it; undefined where it can be. Asked before anything of
 *  the run runs (runner/harness-loops.ts refuseUnlisted): such a run never goes on without the browser it was given a list
 *  for, nor with one the list does not hold. `computer`: the kind of its agent's own computer. */
export async function listedRunRefusal(deps: ListedDeps, computer: string | undefined): Promise<string | undefined> {
  const words = (why: string) => `This run did not run. Its browser may reach only the hosts it lists, and ${why}.`;
  if (computer !== undefined && HAS_A_BROWSER.has(computer)) return words(`its agent's own computer is a ${computer}, whose browser can't be held to them`);
  const values: string[] = [];
  const found = await setUp(deps, (read) => void values.push(...read));
  if ("why" in found) return words(found.why);
  try {
    await found.make();
    return undefined;
  } catch (error) {
    return words(`the one that can be held to them can't be made from what is saved here: ${secretRedactor(values)(error instanceof Error ? error.message : String(error))}`);
  }
}
