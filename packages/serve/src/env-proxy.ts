// The process's outbound calls through the standard proxy variables: https_proxy or HTTPS_PROXY, http_proxy or HTTP_PROXY,
// and no_proxy or NO_PROXY for the hosts that go direct. cli.ts calls it first, for every command, so the server and the
// runner make every vendor call through one proxy (a gateway that holds the allowlist). Neither proxy set: nothing changes.
//
// Node itself reads these variables two ways under --use-env-proxy, and each client here reads them as its Node
// counterpart does. Node's http(s).request (its http agent): lowercase first, an empty value passed over, a "*" anywhere
// in no_proxy sending every host direct (envProxyOf); gRPC and the computer clients take the same. Node's fetch (the
// undici it bundles): lowercase first, an empty value kept (it names no proxy, or no direct host), "*" sending every host
// direct only as the whole of no_proxy (fetchProxyOf, read by directByNode); fetch, WebSocket and a local model's route
// (uncut-fetch.ts) take that.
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
import { Agent, Dispatcher, ProxyAgent, setGlobalDispatcher } from "undici";

type SetGlobalProxyFromEnv = (env: Record<string, string>) => () => void;

/** This machine's own names: always reached direct, never through the outbound proxy. */
const LOOPBACK = ["localhost", "127.0.0.1", "::1", "[::1]"]; // key-gate: loopback-rule the loopback names of this machine, never proxied

/** The proxy the environment names, as Node's http(s).request reads it: its https and http proxies and the hosts that go
 *  direct (no_proxy's, this machine's loopback and the server's own public address). Undefined when none is set, or when
 *  no_proxy holds "*" anywhere (every host direct). installEnvProxy installs it on Node's http agent and for gRPC. */
export function envProxyOf(env: NodeJS.ProcessEnv = process.env): { https?: string; plain?: string; direct: string[] } | undefined {
  const https = env.https_proxy || env.HTTPS_PROXY;
  const plain = env.http_proxy || env.HTTP_PROXY;
  if (!https && !plain) return undefined;
  const given = (env.no_proxy || env.NO_PROXY || "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if (given.includes("*")) return undefined;
  return { ...(https ? { https } : {}), ...(plain ? { plain } : {}), direct: [...given, ...LOOPBACK, ...ownHosts(env)] };
}

/** The server's own public address: where dialing computers reach the attach hub, always direct. */
const ownHosts = (env: NodeJS.ProcessEnv): string[] => [env.AGENTRUN_PUBLIC_URL, env.RENDER_EXTERNAL_URL].flatMap((url) => (url && URL.canParse(url) ? [new URL(url).hostname] : []));

/** The proxy the environment names, as Node's fetch reads it: each variable lowercase first, an empty value kept (an empty
 *  https_proxy names no https proxy, and an https target then takes the http one; an empty no_proxy names no direct
 *  host), no_proxy's list as it is (directByNode reads it: a "*" inside it matches no host), with this machine's loopback
 *  and the server's own public address direct as envProxyOf's. Undefined when no proxy is named, or when no_proxy is "*"
 *  as a whole (every host direct). fetch, WebSocket (installEnvProxy, dispatcherOf) and a local model's route
 *  (uncut-fetch.ts) take it. */
export function fetchProxyOf(env: NodeJS.ProcessEnv = process.env): { https?: string; plain?: string; direct: string[] } | undefined {
  const https = env.https_proxy ?? env.HTTPS_PROXY;
  const plain = env.http_proxy ?? env.HTTP_PROXY;
  if (!https && !plain) return undefined;
  const noProxy = env.no_proxy ?? env.NO_PROXY ?? "";
  if (noProxy === "*") return undefined;
  return { ...(https ? { https } : {}), ...(plain ? { plain } : {}), direct: [...(noProxy ? [noProxy] : []), ...LOOPBACK, ...ownHosts(env)] };
}

/** Installs the proxy the environment names for this process's http(s), gRPC, fetch and WebSocket, and this package's
 *  undici as the global dispatcher, proxy or none (every request direct when none is set): http(s) and gRPC as Node's
 *  http(s).request reads the variables (envProxyOf), fetch and WebSocket as Node's fetch does (fetchProxyOf). */
export function installEnvProxy(env: NodeJS.ProcessEnv = process.env): void {
  installHttpProxy(env);
  // Last: Node's setGlobalProxyFromEnv put its own undici on the global dispatcher; this package's goes there instead.
  setGlobalDispatcher(dispatcherOf(fetchProxyOf(env)));
}

/** What installEnvProxy installs for the http(s) agent and gRPC, read as Node's http(s).request reads the variables. */
function installHttpProxy(env: NodeJS.ProcessEnv): void {
  const given = (env.no_proxy || env.NO_PROXY || "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if ((env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY) && given.includes("*")) {
    // Every host direct for http(s).request: no proxy to install. gRPC gets an empty entry, which is a suffix of every
    // host, so a lowercase https_proxy it reads by itself is not used either.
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
  env.grpc_proxy ||= proxy.https || proxy.plain;
  env.no_grpc_proxy ||= proxy.direct.map((entry) => entry.replace(/^\*\./, ".")).join(",");
}

/** The global dispatcher installEnvProxy installs, and a local model's (uncut-fetch.ts), from this package's undici: with
 *  `proxy` (fetchProxyOf), requests through its https and http proxies and its direct hosts straight, as Node's fetch
 *  routes them (NodeEnvProxyAgent; an unset proxy given as empty so the environment is not read again), else every
 *  request direct. `options`: each connection pool's (its timeouts). */
export function dispatcherOf(proxy: ReturnType<typeof fetchProxyOf>, options: Agent.Options = {}): Dispatcher {
  if (!proxy) return new Agent(options);
  return new NodeEnvProxyAgent({ httpProxy: proxy.plain ?? "", httpsProxy: proxy.https ?? "", noProxy: proxy.direct.join(","), options });
}

// Follows undici 7.30.2's lib/dispatcher/env-http-proxy-agent.js; see NOTICE.
/** The hosts a no_proxy list sends direct, read as Node reads it. Node's setGlobalProxyFromEnv and its --use-env-proxy
 *  route fetch with the undici Node bundles, which splits the list on commas and whitespace and reads each entry as a
 *  host with an optional ":port", a leading "." or "*." dropped: a host goes direct when it equals an entry or ends with
 *  "." and it, on the entry's port when it names one. "*" sends every host direct only as the whole list; inside a list it
 *  matches no host. This package's undici reads the list otherwise ("*.example.com" as subdomains only, a "*" anywhere as
 *  every host, a trailing dot dropped), so the dispatcher installed in Node's place reads it here, as Node does. */
export function directByNode(noProxy: string): (hostname: string, port: number) => boolean {
  if (noProxy === "*") return () => true;
  const entries = noProxy.split(/[,\s]/).filter(Boolean).map((entry) => {
    const parsed = entry.match(/^(.+):(\d+)$/);
    return { hostname: (parsed ? parsed[1]! : entry).replace(/^\*?\./, "").toLowerCase(), port: parsed ? Number.parseInt(parsed[2]!, 10) : 0 };
  });
  return (hostname, port) => entries.some((entry) => (!entry.port || entry.port === port) && (hostname === entry.hostname || hostname.slice(-(entry.hostname.length + 1)) === `.${entry.hostname}`));
}

const DEFAULT_PORTS: Record<string, number> = { "http:": 80, "https:": 443 };

/** A dispatcher of this package's undici that routes each request as Node's own env proxy routes it: the hosts no_proxy
 *  sends direct (directByNode, the host as its URL writes it, lower case, IPv6 in brackets), an https target through
 *  `httpsProxy` (else `httpProxy`), an http one through `httpProxy`, each tunnelled with CONNECT as Node's are, so a
 *  gateway that takes tunnels alone sees the same requests. An option left out is read from the environment as Node reads
 *  it (lowercase first, an empty value kept), no_proxy again on each request; an empty proxy is none. */
export class NodeEnvProxyAgent extends Dispatcher {
  readonly #direct: Agent;
  readonly #plain: Dispatcher;
  readonly #secure: Dispatcher;
  readonly #noProxy: string | undefined;
  #read: { value: string; direct: (hostname: string, port: number) => boolean } | undefined;

  /** `options`: each connection pool's, direct and through either proxy (its timeouts). */
  constructor({ httpProxy, httpsProxy, noProxy, options = {} }: { httpProxy?: string; httpsProxy?: string; noProxy?: string; options?: Agent.Options } = {}) {
    super();
    this.#direct = new Agent(options);
    const plain = httpProxy ?? process.env.http_proxy ?? process.env.HTTP_PROXY;
    this.#plain = plain ? new ProxyAgent({ ...options, uri: plain, proxyTunnel: true }) : this.#direct;
    const secure = httpsProxy ?? process.env.https_proxy ?? process.env.HTTPS_PROXY;
    this.#secure = secure ? new ProxyAgent({ ...options, uri: secure, proxyTunnel: true }) : this.#plain;
    this.#noProxy = noProxy;
  }

  override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    const url = new URL(String(options.origin));
    const hostname = url.host.replace(/:\d*$/, "").toLowerCase();
    const port = Number.parseInt(url.port, 10) || DEFAULT_PORTS[url.protocol] || 0;
    const value = this.#noProxy ?? process.env.no_proxy ?? process.env.NO_PROXY ?? "";
    if (this.#read?.value !== value) this.#read = { value, direct: directByNode(value) };
    const to = this.#read.direct(hostname, port) ? this.#direct : url.protocol === "https:" ? this.#secure : this.#plain;
    return to.dispatch(options, handler);
  }

  #each<T>(act: (one: Dispatcher) => Promise<T>): Promise<void> {
    return Promise.all([...new Set([this.#direct, this.#plain, this.#secure])].map(act)).then(() => undefined);
  }

  override close(): Promise<void>;
  override close(callback: () => void): void;
  override close(callback?: () => void): Promise<void> | void {
    const closed = this.#each((one) => one.close());
    if (!callback) return closed;
    void closed.then(callback, callback);
  }

  override destroy(): Promise<void>;
  override destroy(err: Error | null): Promise<void>;
  override destroy(callback: () => void): void;
  override destroy(err: Error | null, callback: () => void): void;
  override destroy(first?: Error | null | (() => void), second?: () => void): Promise<void> | void {
    const callback = typeof first === "function" ? first : second;
    const err = typeof first === "function" ? null : (first ?? null);
    const destroyed = this.#each((one) => one.destroy(err));
    if (!callback) return destroyed;
    void destroyed.then(callback, callback);
  }
}

/** Whether Node routes this process's fetch by the proxy variables itself (NODE_USE_ENV_PROXY=1, or --use-env-proxy on its
 *  command line or in NODE_OPTIONS, as Node parses them): Node then starts its http(s) global agent with their values
 *  (its proxyEnv option), set or not. */
function nodeRoutesByEnv(agent: http.Agent): boolean {
  return (agent as http.Agent & { options?: { proxyEnv?: unknown } }).options?.proxyEnv != null;
}

/** A process that installs no proxy of its own, a run's process (runner/run-dispatcher.ts): this package's undici as its
 *  global dispatcher, routed as Node routes the process's fetch. With Node's env proxy on (a run's environment passes its
 *  switch and the proxy variables: runner/run-env.ts PROCESS_ENV), NodeEnvProxyAgent reads the same variables Node's does,
 *  as Node reads them; else every request direct. */
export function installRunDispatcher(agent: http.Agent = http.globalAgent): void {
  setGlobalDispatcher(nodeRoutesByEnv(agent) ? new NodeEnvProxyAgent() : new Agent());
}
