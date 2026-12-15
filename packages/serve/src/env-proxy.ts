// The process's outbound calls through the standard proxy variables, as curl and Node's own --use-env-proxy read them:
// https_proxy or HTTPS_PROXY, http_proxy or HTTP_PROXY (lowercase first), and no_proxy or NO_PROXY for the hosts that go
// direct. cli.ts calls it first, for every command, so the server and the runner make every vendor call through one
// proxy (a gateway that holds the allowlist). Neither proxy set: nothing changes.
//
// Node's http.setGlobalProxyFromEnv covers http(s).request on the global agent. fetch and Node's global WebSocket (Node's
// own and undici's, both on undici's global dispatcher) take the dispatcher installed after it, undici's own (dispatcherOf):
// loading node:http puts Node's bundled undici on the global dispatcher, and setGlobalProxyFromEnv puts it there again, so
// every fetch would read its answers through Node's copy. The process installs this package's undici in its place, proxy
// or none, so a page, a model's stream or a webhook's answer is read by one undici, the one this package pins. gRPC (@grpc/grpc-js, under Modal's and boxd's SDKs) reads only its own lowercase
// names, so grpc_proxy and no_grpc_proxy are set from the same values, each unless already set. The two
// clients none of this reaches, E2B's SDK and Morph's SSH gateway, take the proxy installed here from Node's https
// global agent through @parcha/agentrun-computer's env-proxy.ts, which reads no environment. This machine's loopback and the server's own public address
// (AGENTRUN_PUBLIC_URL, RENDER_EXTERNAL_URL: where dialing computers reach the attach hub) always go direct.
import * as http from "node:http";
import { Agent, type Dispatcher, EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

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

/** Installs the proxy the environment names for this process's fetch, WebSocket, http(s) and gRPC, and this package's
 *  undici as the global dispatcher, proxy or none (every request direct when none is set). */
export function installEnvProxy(env: NodeJS.ProcessEnv = process.env): void {
  const given = (env.no_proxy || env.NO_PROXY || "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if ((env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY) && given.includes("*")) {
    // Every host direct: no proxy to install (undici takes "*" only as the whole list), only the direct dispatcher. gRPC
    // gets an empty entry, which is a suffix of every host, so a lowercase https_proxy it reads by itself is not used either.
    env.no_grpc_proxy ||= ",";
    setGlobalDispatcher(dispatcherOf(undefined));
    return;
  }
  const proxy = envProxyOf(env);
  if (!proxy) {
    setGlobalDispatcher(dispatcherOf(undefined));
    return;
  }
  // grpc-js reads grpc_proxy (else a lowercase https_proxy or http_proxy) and no_grpc_proxy (else no_proxy) when it opens
  // a channel, each no_grpc_proxy entry a suffix of the host, with no "*". Set in process.env, they reach this process's
  // children too. A name already set is left as it is.
  const setGlobalProxyFromEnv = (http as unknown as { setGlobalProxyFromEnv: SetGlobalProxyFromEnv }).setGlobalProxyFromEnv;
  setGlobalProxyFromEnv({ ...(proxy.https ? { HTTPS_PROXY: proxy.https } : {}), ...(proxy.plain ? { HTTP_PROXY: proxy.plain } : {}), NO_PROXY: proxy.direct.join(",") });
  // Node's call above put its own undici back on the global dispatcher: this package's, routed the same, goes there last.
  setGlobalDispatcher(dispatcherOf(proxy));
  env.grpc_proxy ||= proxy.https || proxy.plain;
  env.no_grpc_proxy ||= proxy.direct.map((entry) => entry.replace(/^\*\./, ".")).join(",");
}

/** The global dispatcher installEnvProxy installs, from this package's undici: with `proxy`, requests through its https
 *  and http proxies and its direct hosts straight, as Node's setGlobalProxyFromEnv routes them (an unset proxy given as
 *  empty so the environment is not read again; an http:// request tunnelled with CONNECT too, as Node's does, so a gateway
 *  that takes tunnels alone sees the same requests), else every request direct. */
export function dispatcherOf(proxy: ReturnType<typeof envProxyOf>): Dispatcher {
  if (!proxy) return new Agent();
  return new EnvHttpProxyAgent({ httpProxy: proxy.plain ?? "", httpsProxy: proxy.https ?? "", noProxy: proxy.direct.join(","), proxyTunnel: true });
}

/** Whether Node routes this process's fetch by the proxy variables itself (NODE_USE_ENV_PROXY=1, or --use-env-proxy on its
 *  command line or in NODE_OPTIONS, as Node parses them): Node then starts its http(s) global agent with their values
 *  (its proxyEnv option), set or not. */
function nodeRoutesByEnv(agent: http.Agent): boolean {
  return (agent as http.Agent & { options?: { proxyEnv?: unknown } }).options?.proxyEnv != null;
}

/** A process that installs no proxy of its own, a run's process (runner/run-dispatcher.ts): this package's undici as its
 *  global dispatcher, routed as Node routes the process's fetch. With Node's env proxy on (a run's environment passes its
 *  switch and the proxy variables: runner/run-env.ts PROCESS_ENV), undici's EnvHttpProxyAgent reads the same variables
 *  Node's does, every proxied request tunnelled as Node's are; else every request direct. */
export function installRunDispatcher(agent: http.Agent = http.globalAgent): void {
  setGlobalDispatcher(nodeRoutesByEnv(agent) ? new EnvHttpProxyAgent({ proxyTunnel: true }) : new Agent());
}
