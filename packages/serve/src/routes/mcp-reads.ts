import type { IncomingMessage, ServerResponse } from "node:http";
import { apiOnlyMcpPreview, apiOnlyMcpSave, apiOnlyRefusal } from "../api-only.js";
import { type ComposioControl, composioServerId, composioToolkits, composioTools } from "../composio-preset.js";
import type { ComposioTriggers } from "../composio-triggers.js";
import { ApiError } from "../errors.js";
import type { McpServersOverStore } from "../mcp-servers-store.js";
import { getMcpServer, listMcpServers } from "../mcp-store.js";
import { byConsoleSession, byOwnerSession } from "../page.js";
import type { Store } from "../store/index.js";
import { isObject, type Json } from "../validate.js";
import { outsideWorkspace, workspaceNow } from "../workspace-scope.js";

interface McpReadDeps {
  readonly mcpStore: { mcp: Pick<Store["mcp"], "server" | "servers"> };
  readonly mcpServers: Pick<McpServersOverStore, "list" | "get" | "sourceOf" | "preview">;
  readonly composioTriggers: Pick<ComposioTriggers, "events" | "triggersOf">;
  readonly stopping: Pick<AbortController, "signal">;
  readonly apiOnlyMcpOrigins: readonly string[];
  readonly workspaceMcpPublicHttps: boolean;
  apiOnly(): boolean | undefined;
  control(): ComposioControl;
  scopedOffApiOnlyOrigins(name: unknown): Promise<boolean>;
  mayHoldSecrets(req: IncomingMessage): boolean;
  bodyOf(req: IncomingMessage): Promise<Json>;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
}

// A listing stops at Composio when the console stops asking (Cancel, a key edit: the response closes), or the server
// stops.
function listingClose(res: ServerResponse) {
  const done = new AbortController();
  res.once("close", () => done.abort());
  return done;
}

export function mcpReadRoutes({
  mcpStore, mcpServers, composioTriggers, stopping, apiOnlyMcpOrigins, workspaceMcpPublicHttps,
  apiOnly, control, scopedOffApiOnlyOrigins, mayHoldSecrets, bodyOf, send,
}: McpReadDeps) {
  // Never through `idempotent`: its record keeps the body, and a body may hold a credential.
  async function listServers(res: ServerResponse) {
    return send(res, 200, await mcpServers.list());
  }

  // Names only: what the API-only profile serves in place of the list.
  async function listMcpServerNames(res: ServerResponse) {
    // A scoped request's: its workspace's servers and the shared ones (the ones its agents may grant), by name.
    const names = new Set((await outsideWorkspace(() => listMcpServers(mcpStore))).map((row) => row.name));
    if (workspaceNow() !== undefined) for (const row of await listMcpServers(mcpStore)) names.add(row.name);
    return send(res, 200, { names: [...names].sort() });
  }

  async function getMcpServerComposioId(res: ServerResponse, id: string) {
    // A workspace's own server takes precedence over a shared server of the same name, as it does for runs.
    const own = await getMcpServer(mcpStore, id);
    const found = own
      ? { saved: own, source: (await mcpServers.sourceOf(own)).source }
      : await outsideWorkspace(async () => {
          const saved = await getMcpServer(mcpStore, id);
          return saved ? { saved, source: (await mcpServers.sourceOf(saved)).source } : null;
        });
    if (!found) throw new ApiError("not_found", `No MCP server named ${id} is saved here.`);
    const { saved, source } = found;
    return send(res, 200, {
      name: saved.name,
      composio_server_id: source === "composio" ? composioServerId(saved.url) ?? null : null,
    }, { "cache-control": "no-store" });
  }

  async function getServer(res: ServerResponse, id: string) {
    return send(res, 200, await mcpServers.get(id));
  }

  async function previewMcpServer(req: IncomingMessage, res: ServerResponse, path: string) {
    // The API token's preview, as the gate reads a token's save: a server it saved is previewed at its shown address.
    // API-only: in a workspace, its own server by name or an address at the operator's MCP origins alone (api-only.ts
    // apiOnlyMcpPreview); outside one, where this route is served only with those origins or a model gateway, the body the save there
    // takes alone (apiOnlyMcpSave). Anything else is the refused route's 404, before anything reaches the address.
    const body = await bodyOf(req);
    const scoped = workspaceNow() !== undefined;
    // Its own server by name, at an origin taken off the list since its save: refused as a new save there is.
    if (apiOnly() && scoped && (!apiOnlyMcpPreview(body, apiOnlyMcpOrigins, workspaceMcpPublicHttps) || (isObject(body) && (await scopedOffApiOnlyOrigins(body.name))))) throw new ApiError("not_found", apiOnlyRefusal(`/v2${path}`));
    if (apiOnly() && !scoped && !apiOnlyMcpSave(body, false, apiOnlyMcpOrigins)) throw new ApiError("not_found", apiOnlyRefusal(`/v2${path}`));
    return send(res, 200, await mcpServers.preview(body, stopping.signal, req.headers.authorization !== undefined && !mayHoldSecrets(req)));
  }

  async function listComposioTools(req: IncomingMessage, res: ServerResponse) {
    const done = listingClose(res);
    return send(res, 200, await composioTools(await bodyOf(req), control(), AbortSignal.any([stopping.signal, done.signal])), { "cache-control": "no-store" });
  }

  async function listComposioToolkits(req: IncomingMessage, res: ServerResponse) {
    const done = listingClose(res);
    // The project's connected accounts go only to the console's page (the owner's session, or the accounts-off console
    // session), never to an API token (one an API-only server lets list the toolkits), as every account of the
    // project may be someone else's.
    const asOwner = byOwnerSession(req) || byConsoleSession(req);
    return send(res, 200, await composioToolkits(await bodyOf(req), control(), AbortSignal.any([stopping.signal, done.signal]), asOwner), { "cache-control": "no-store" });
  }

  async function listComposioEvents(res: ServerResponse, id: string) {
    return send(res, 200, await composioTriggers.events(id), { "cache-control": "no-store" });
  }

  async function listComposioTriggers(res: ServerResponse, id: string) {
    return send(res, 200, await composioTriggers.triggersOf(id), { "cache-control": "no-store" });
  }

  return {
    listMcpServers: listServers, listMcpServerNames, getMcpServerComposioId, getMcpServer: getServer, previewMcpServer,
    listComposioTools, listComposioToolkits, listComposioEvents, listComposioTriggers,
  };
}
