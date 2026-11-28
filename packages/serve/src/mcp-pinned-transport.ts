import { isIP } from "node:net";
import type { buildConnector } from "undici";
import { proxyFor, tunnelThrough } from "@parcha/agentrun-computer/env-proxy";

/** One checked endpoint per dispatcher. A proxy receives the checked IP, while TLS and HTTP retain the URL's name.
 *  The logical-host header belongs only to CONNECT; a policy proxy independently verifies that name still resolves
 *  to the requested pin. No proxy failure permits a direct connection or another resolved address. */
export async function pinnedMcpDispatcher(url: string, address: string, stop?: AbortSignal | null) {
  const [{ Agent, buildConnector: connector }, { pinnedLookup }] = await Promise.all([import("undici"), import("@parcha/pi-browser")]);
  if (!isIP(address)) throw new TypeError("an MCP connection requires a checked IP address");
  const target = new URL(url), proxy = proxyFor(target);
  if (!proxy) return new Agent({ connect: { lookup: pinnedLookup(address) as never } });
  if (!["http:", "https:"].includes(proxy.protocol)) throw new TypeError("the MCP proxy must use HTTP or HTTPS");
  const hostname = target.hostname.replace(/^\[|\]$/g, ""), port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
  const secure = connector({ allowH2: false });
  return new Agent({ connect(options, callback) {
    if (options.protocol !== target.protocol || options.hostname.replace(/^\[|\]$/g, "") !== hostname || Number(options.port || (options.protocol === "https:" ? 443 : 80)) !== port)
      return callback(new Error("the MCP connection no longer names its checked endpoint"), null);
    const signal = AbortSignal.any([AbortSignal.timeout(10_000), ...(stop ? [stop] : [])]);
    const stopped = () => signal.reason instanceof Error ? signal.reason : new Error("the MCP connection was stopped");
    if (signal.aborted) return callback(stopped(), null);
    let tunnel: ReturnType<typeof tunnelThrough>;
    try { tunnel = tunnelThrough(proxy, address, port, isIP(hostname) ? {} : { logicalHost: hostname }); }
    catch (error) { return callback(error instanceof Error ? error : new Error("the MCP proxy connection failed"), null); }
    let settled = false;
    const done: buildConnector.Callback = (error, socket) => {
      if (settled) { socket?.destroy(); return; }
      settled = true;
      signal.removeEventListener("abort", abort);
      if (error) { tunnel.socket.destroy(); callback(error, null); }
      else callback(null, socket);
    };
    const abort = () => {
      const error = stopped();
      tunnel.socket.destroy(error);
      done(error, null);
    };
    signal.addEventListener("abort", abort, { once: true });
    void tunnel.opened.then(() => {
      if (settled) return;
      if (target.protocol === "https:") {
        try { secure({ ...options, hostname, servername: isIP(hostname) ? undefined : hostname, httpSocket: tunnel.socket }, done); }
        catch (error) { done(error instanceof Error ? error : new Error("the MCP TLS connection failed"), null); }
      } else done(null, tunnel.socket);
    }, error => done(error instanceof Error ? error : new Error("the MCP proxy connection failed"), null));
  } });
}
