// A claim's MCP on a runner in remote mode (design D5): the runner holds no MCP or connected-account credential. The
// server opens, refreshes and re-seals them (runner-api/mcp-proxy.ts), and tells the runner the claim's pin and each
// server's state alone: its URL, why its credential did not open, when a minted one ends. The runner's gateway
// (mcp-run.ts mcpForRemoteClaim) builds its host tools from that pin, as a runner on the store does, and forwards each
// request of a server's transport to the server (`send`), which adds the credential and streams the answer back. So no
// harness config, envelope, environment or pipe of the runner's holds a credential: the gateway's credentials hold none.
import type { McpCredentials } from "../mcp-gateway.js";
import { MCP_PROXIED_HEADER, MCP_REQUEST_HEADERS, type McpOpened } from "../runner-api/mcp-proxy.js";
import type { Claim } from "../store/store.js";
import type { McpClaimStep } from "./mcp-claim.js";
import type { RemoteRunnerPort } from "./runner-port.js";

/** What mcpForRemoteClaim is given for one claim: the server's claim step, and each server's requests' way there. */
export interface RemoteMcp {
  step(signal: AbortSignal): Promise<McpClaimStep>;
  send(server: string): typeof fetch;
}

/** The claim's MCP through `port`: its step read from the server (`mcp:open`), each server checked there before a call
 *  (`mcp:check`) and its credentials opened again there (`mcp:fresh`), every request forwarded (`mcp/{server}`). */
export function remoteMcp(port: Pick<RemoteRunnerPort, "callClaim" | "streamClaim">, claim: Pick<Claim, "runId" | "epoch">): RemoteMcp {
  return {
    async step() {
      const opened = (await port.callClaim(claim, "/mcp:open", {}, "mcp", false)) as McpOpened | null;
      const credentials: McpCredentials = Object.create(null);
      if (!opened) return { pin: undefined, credentials, fresh: async () => undefined, release: () => undefined, beforeCall: async () => undefined };
      // The gateway reads these at every call: a server the server dropped since is gone here too, so its call is refused
      // unsent, in the gateway's own words, as a runner on the store refuses it.
      const told = (state: McpOpened | null): void => {
        const servers = state?.servers ?? {};
        for (const server of Object.keys(credentials)) if (!Object.hasOwn(servers, server)) delete credentials[server];
        for (const [server, one] of Object.entries(servers)) credentials[server] = { url: one.url, ...(one.unopened !== undefined ? { unopened: one.unopened } : {}), ...(one.expires_at !== undefined ? { expires_at: one.expires_at } : {}) };
      };
      told(opened);
      return {
        pin: opened.pin,
        credentials,
        fresh: async () => told((await port.callClaim(claim, "/mcp:fresh", {}, "mcp", true)) as McpOpened | null),
        // The server lets the claim's credentials go at its release (runner-api/routes.ts): there are none here to drop.
        release: () => undefined,
        beforeCall: async (server: string) => told((await port.callClaim(claim, "/mcp:check", { server }, "mcp", false)) as McpOpened),
      };
    },
    send: (server) => (async (input: string | URL | Request, init: RequestInit = {}) => {
      let given = init;
      if (input instanceof Request) given = { method: input.method, headers: input.headers, ...(input.body ? { body: await input.text() } : {}), signal: input.signal, ...init };
      const sent = new Headers(given.headers);
      const headers: Record<string, string> = {};
      for (const name of MCP_REQUEST_HEADERS) {
        const value = sent.get(name);
        if (value !== null) headers[name] = value;
      }
      const body = given.body ?? undefined;
      if (body !== undefined && typeof body !== "string") throw new TypeError("an MCP request's body crosses to the server as JSON text");
      return port.streamClaim(claim, `/mcp/${encodeURIComponent(server)}`, { method: given.method ?? "GET", headers, ...(body !== undefined ? { body } : {}) }, MCP_PROXIED_HEADER, given.signal ?? undefined);
    }) as typeof fetch,
  };
}
