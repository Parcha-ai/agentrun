// Node's fetch without the transport's own bounds: undici gives up on a request after 5 minutes with no headers, or with
// no piece of its body, as "terminated: Body Timeout Error", which every model client asks again on. A hop whose wait
// a session's model proxy bounds itself (its stallMs: 30 minutes for a model on the host's own machine) goes through
// one of these, so the proxy's bound is the one that ends a silent request, in its words.
import { Agent, type Dispatcher, EnvHttpProxyAgent, fetch as undiciFetch } from "undici";
import { envProxyOf } from "./env-proxy.js";

/** Node's fetch through a dispatcher with no headers or body timeout, made at the first request and kept for the next.
 *  `proxied`: the environment's proxy holds as this process installs it for Node's own fetch (env-proxy.ts envProxyOf:
 *  this machine's loopback and no_proxy's hosts direct, so a local model is never sent to the outbound proxy, and a
 *  remote one goes through it); otherwise a direct connection, for a session proxy on this host. `env` is read at the
 *  first request. */
export function uncutFetch(proxied: boolean, env: NodeJS.ProcessEnv = process.env): typeof fetch {
  let pool: Dispatcher | undefined;
  const uncut = { headersTimeout: 0, bodyTimeout: 0 };
  const made = (): Dispatcher => {
    const proxy = proxied ? envProxyOf(env) : undefined;
    return proxy ? new EnvHttpProxyAgent({ ...uncut, ...(proxy.plain ? { httpProxy: proxy.plain } : {}), ...(proxy.https ? { httpsProxy: proxy.https } : {}), noProxy: proxy.direct.join(",") }) : new Agent(uncut);
  };
  const dispatcher = () => (pool ??= made());
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => undiciFetch(input as never, { ...(init as object), dispatcher: dispatcher() } as never)) as unknown as typeof fetch;
}

/** How much longer than a proxy's own bound a client waits for its headers (the client's `timeoutMs`): the proxy has
 *  answered by then, in words, so the client's own cut never comes first. */
export const HEADERS_GRACE_MS = 60_000;
