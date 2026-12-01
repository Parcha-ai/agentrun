// A browser over a vendor account that holds every run's sessions, held to one claim's run: the tool plane's browser
// (runner/plane-browser.ts) and the agent's own browser computer (computer-for-claim.ts) each reach only the sessions of
// the run they were opened for. The server's Settings → Computers keys and the runner's tool keys are each one account
// that every owner on the server shares, so a session id alone must never be enough to reach a session.
import { type ComputerProvider, RUN_LABEL } from "@parcha/agentrun-computer";
import type { Claim } from "../store/store.js";
import { providerError } from "./provider-error-words.js";
import type { ClaimBrowser } from "./resolve-computer.js";

/** The sign-in the runner handed the run for a vendor (held.ts runSignIn), where the run's own process is the caller. */
export type SignIn = (vendor: string) => { readonly ref: string; readonly save: boolean } | undefined;

/** What the claim's browsers share: every session id the claim may reach (each one its browsers made, found, swept or
 *  read listed under its run), and each one made and not yet ended, with the browser that ends it. */
export type ClaimSessions = { readonly known: Set<string>; readonly open: Map<string, ClaimBrowser> };

/** The words a call on a session that is not the claim's gets, which never say whether it exists elsewhere. */
const NOT_THE_RUNS = "no session of this run has that id";

/** `browser`, `vendor`'s for `claim`, reaching only the claim's run's sessions. The vendor account holds every run's: a session id is the claim's when one of its browsers made it, found it under its tag, or swept it as an older
 *  claim's, or when the vendor lists it under the run's label (RUN_LABEL; a session another of the claim's browsers made
 *  is listed so). Any other id is answered as a session its vendor does not know: not running, nothing to close, no
 *  usage, no CDP URL and no downloads, and the vendor is never asked about it by id. With `signIn` (the run's process
 *  asks), a session's profile is the sign-in the runner handed the run for the vendor, pointer and save alike, or none:
 *  another agent's sign-in, or one made up, is refused, and no session is made. */
export function claimScoped(browser: ClaimBrowser, vendor: string, provider: ComputerProvider, claim: Pick<Claim, "runId" | "epoch"> | undefined, sessions: ClaimSessions, signIn?: SignIn): ClaimBrowser {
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
    async open(tag, lifetimeS, spec, signal) {
      const profile = spec?.profile;
      if (profile && signIn) {
        const handed = signIn(vendor);
        if (!handed || handed.ref !== profile.pointer || handed.save !== profile.save) {
          const { BrowserFailureError, browserFailure } = await import("@parcha/pi-browser");
          throw new BrowserFailureError(browserFailure("refused", "browser profile: the profile asked for is not the sign-in this run was handed. No session was started."));
        }
      }
      const id = await browser.open(tag, lifetimeS, spec, signal);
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
