// The proxy a machine reaches https servers through: HTTPS_PROXY and NO_PROXY, as the server's own calls take them
// (packages/serve/src/env-proxy.ts). Node reads neither by itself. HTTP_PROXY is left alone: a proxy would see the token
// of a plain http request, so a plain http server is always reached directly.
import http from "node:http";
import https from "node:https";
import { connect } from "node:tls";

/** This machine's own names, never behind a proxy. */
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

/** What throughProxy has in force: Node's agent that opens a tunnel through the proxy, and the hosts reached directly. */
let inForce;

/** Whether `url` is an address whose login Node can decode. */
function readable(url) {
  if (!URL.canParse(url)) return false;
  const { username, password } = new URL(url);
  try {
    return decodeURIComponent(username), decodeURIComponent(password), true;
  } catch {
    return false;
  }
}

/** The proxy `env` names for https servers: an address without a scheme is one over http, and a "%" in its login that
 *  starts no escape is a "%", as curl reads it. Undefined for none, and for one Node has no client for (SOCKS). */
function proxyOf(env) {
  const named = env.https_proxy || env.HTTPS_PROXY;
  if (!named) return undefined;
  const url = /^[a-z][a-z\d+.-]*:\/\//i.test(named) ? named : `http://${named}`;
  if (!/^https?:/i.test(url)) return undefined;
  return [url, url.replace(/%(?![\da-f]{2})/gi, "%25"), url.replaceAll("%", "%25")].find(readable);
}

/** Sends this process's requests and connections to https servers (fetch, WebSocket and tlsTo) through the proxy `env`
 *  names, if any, until the function it returns is called. */
export function throughProxy(env) {
  const https_proxy = proxyOf(env);
  const direct = (env.no_proxy || env.NO_PROXY || "").toLowerCase().split(/[,\s]+/).filter(Boolean).map((entry) => entry.replace(/^\*?\./, ""));
  if (!https_proxy || direct.includes("*")) return () => {};
  direct.push(...LOOPBACK);
  // Given no proxy for plain http, Node's fetch would take the process's own HTTP_PROXY: out of its sight for this call.
  const plain = Object.entries(process.env).filter(([name]) => name === "http_proxy" || name === "HTTP_PROXY");
  for (const [name] of plain) delete process.env[name];
  let restore;
  try {
    restore = http.setGlobalProxyFromEnv({ https_proxy, no_proxy: direct.join(",") });
  } finally {
    Object.assign(process.env, Object.fromEntries(plain));
  }
  inForce = { agent: new https.Agent({ proxyEnv: { https_proxy } }), direct };
  return () => {
    inForce = undefined;
    restore();
  };
}

/** Whether the server at `url` is reached through the proxy in force. */
export function proxied(url) {
  const { protocol, hostname, port } = new URL(url);
  const names = [hostname, `${hostname}:${port || 443}`];
  return inForce !== undefined && protocol === "https:" && !inForce.direct.some((entry) => names.some((name) => name === entry || name.endsWith(`.${entry}`)));
}

/** node:tls's connect for `options` (host, port, servername), through the proxy in force where the host is behind it:
 *  `opened(error, socket)` once, the socket given when it is another than the one returned. */
export const tlsTo = (options, opened) => (proxied(`https://${options.host}:${options.port}`) ? inForce.agent.createConnection(options, opened) : connect(options, () => opened()));
