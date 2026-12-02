// Where keyed Firecrawl's requests go: AGENTRUN_FIRECRAWL_API_URL, set where the server or a runner starts, else
// Firecrawl's own API. A host that fronts Firecrawl (an edge that takes the run's own token and adds the account's key)
// names its base here; the keyed client then sends `<base>/v2/search` and `<base>/v2/scrape` with the run's
// FIRECRAWL_API_KEY as a bearer token. The key goes to it, so it is https, or plain http to this machine's loopback alone;
// any other value stops the server's or the runner's start (firecrawlBaseOf throws), never a run's call.
import { FIRECRAWL_API_URL } from "@parcha/agentrun-web";
import { isLoopbackName } from "./host-check.js";

export const FIRECRAWL_API_URL_ENV = "AGENTRUN_FIRECRAWL_API_URL";

/** The base keyed Firecrawl's requests go to under `env`, without a trailing slash: AGENTRUN_FIRECRAWL_API_URL where set,
 *  else Firecrawl's own API. A value that is no URL, holds a user name, password, query or fragment, or is not https (or
 *  plain http to localhost, 127.x.x.x or [::1]) throws, in words naming the variable and never its value's credentials. */
export function firecrawlBaseOf(env: NodeJS.ProcessEnv): string {
  const given = env[FIRECRAWL_API_URL_ENV]?.trim();
  if (!given) return FIRECRAWL_API_URL;
  const url = URL.canParse(given) ? new URL(given) : undefined;
  const refuse = (why: string): never => {
    throw new Error(`${FIRECRAWL_API_URL_ENV} ${why}: it is the base keyed Firecrawl's requests go to, with the run's Firecrawl key, such as https://firecrawl.example.com, or plain http to a port of this machine's loopback`);
  };
  if (!url) return refuse("is not a URL");
  if (url.username || url.password) return refuse("holds a user name or password");
  if (url.search || url.hash) return refuse(`holds a query or fragment (${url.origin})`);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackName(url.hostname))) return refuse(`must be https, or plain http to this machine's loopback alone (it was ${url.origin})`);
  return url.href.replace(/\/+$/, "");
}

/** The endpoint a run's Web is given for keyed Firecrawl (web-run.ts webOf): the override's base, or none where unset. */
export const firecrawlEndpointOf = (env: NodeJS.ProcessEnv): string | undefined => (env[FIRECRAWL_API_URL_ENV]?.trim() ? firecrawlBaseOf(env) : undefined);
