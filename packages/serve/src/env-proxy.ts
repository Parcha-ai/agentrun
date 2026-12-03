// The process's outbound calls through the standard proxy variables, as curl and Node's own --use-env-proxy read them:
// https_proxy or HTTPS_PROXY, http_proxy or HTTP_PROXY (lowercase first), and no_proxy or NO_PROXY for the hosts that go
// direct. cli.ts calls it first, for every command, so the server and the runner make every vendor call through one
// proxy (a gateway that holds the allowlist). Neither proxy set: nothing changes.
//
// Node's http.setGlobalProxyFromEnv covers fetch, Node's global WebSocket (both undici's global dispatcher) and
// http(s).request on the global agent. gRPC (@grpc/grpc-js, under Modal's and boxd's SDKs) reads only its own lowercase
// names, so grpc_proxy and no_grpc_proxy are set from the same values, each unless already set. The two
// clients none of this reaches, E2B's SDK and Morph's SSH gateway, take the proxy installed here from Node's https
// global agent through @parcha/agentrun-computer's env-proxy.ts, which reads no environment. This machine's loopback and the server's own public address
// (AGENTRUN_PUBLIC_URL, RENDER_EXTERNAL_URL: where dialing computers reach the attach hub) always go direct.
import * as http from "node:http";
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

type SetGlobalProxyFromEnv = (env: Record<string, string>) => () => void;

/** This machine's own names: always reached direct, never through the outbound proxy. */
const LOOPBACK = ["localhost", "127.0.0.1", "::1", "[::1]"]; // key-gate: loopback-rule the loopback names of this machine, never proxied

/** The proxy the environment names, as this process uses it: its https and http proxies and the hosts that go direct
 *  (no_proxy's, this machine's loopback and the server's own public address). Undefined when none is set, or when
 *  no_proxy is "*" (every host direct). installEnvProxy installs it; a dispatcher of serve's own (uncut-fetch.ts) takes the
 *  same, so a local model on loopback is never sent to the outbound proxy. */
export function envProxyOf(env: NodeJS.ProcessEnv = process.env): { https?: string; plain?: string; direct: string[] } | undefined {
  const https = env.https_proxy || env.HTTPS_PROXY;
  const plain = env.http_proxy || env.HTTP_PROXY;
  if (!https && !plain) return undefined;
  const given = (env.no_proxy || env.NO_PROXY || "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if (given.includes("*")) return undefined;
  const own = [env.AGENTRUN_PUBLIC_URL, env.RENDER_EXTERNAL_URL].flatMap((url) => (url && URL.canParse(url) ? [new URL(url).hostname] : []));
  return { ...(https ? { https } : {}), ...(plain ? { plain } : {}), direct: [...given, ...LOOPBACK, ...own] };
}

/** Installs the proxy the environment names for this process's fetch, WebSocket, http(s) and gRPC; nothing when none. */
export function installEnvProxy(env: NodeJS.ProcessEnv = process.env): void {
  const given = (env.no_proxy || env.NO_PROXY || "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if ((env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY) && given.includes("*")) {
    // Every host direct: nothing to install (undici takes "*" only as the whole list). gRPC gets an empty entry, which
    // is a suffix of every host, so a lowercase https_proxy it reads by itself is not used either.
    env.no_grpc_proxy ||= ",";
    return;
  }
  const proxy = envProxyOf(env);
  if (!proxy) return;
  // grpc-js reads grpc_proxy (else a lowercase https_proxy or http_proxy) and no_grpc_proxy (else no_proxy) when it opens
  // a channel, each no_grpc_proxy entry a suffix of the host, with no "*". Set in process.env, they reach this process's
  // children too. A name already set is left as it is.
  const setGlobalProxyFromEnv = (http as unknown as { setGlobalProxyFromEnv: SetGlobalProxyFromEnv }).setGlobalProxyFromEnv;
  setGlobalProxyFromEnv({ ...(proxy.https ? { HTTPS_PROXY: proxy.https } : {}), ...(proxy.plain ? { HTTP_PROXY: proxy.plain } : {}), NO_PROXY: proxy.direct.join(",") });
  // That put Node's bundled undici back under fetch and WebSocket: undici 8's proxy agent takes its place, with the same
  // proxies and direct hosts, so a paused answer's closed connection never ends the process (undici-dispatcher.ts).
  setGlobalDispatcher(new EnvHttpProxyAgent({ allowH2: false, ...(proxy.https ? { httpsProxy: proxy.https } : {}), ...(proxy.plain ? { httpProxy: proxy.plain } : {}), noProxy: proxy.direct.join(",") }));
  env.grpc_proxy ||= proxy.https || proxy.plain;
  env.no_grpc_proxy ||= proxy.direct.map((entry) => entry.replace(/^\*\./, ".")).join(",");
}
