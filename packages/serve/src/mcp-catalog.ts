import { boundTool, marked, type McpPrices, type McpTool } from "./mcp-probe.js";
import type { McpServersOverStore } from "./mcp-servers-store.js";
import type { SourceRecord } from "./mcp-sources.js";
import { listMcpServers } from "./mcp-store.js";
import { mcpRowKey, mcpRowWorkspace } from "./mcp-workspace.js";
import type { Store } from "./store/index.js";
import { inWorkspace, outsideWorkspace, workspaceNow } from "./workspace-scope.js";

export function mcpCatalog(
  store: { mcp: Pick<Store["mcp"], "servers"> },
  mcpServers: Pick<McpServersOverStore, "keyEnvOf" | "sourceOf" | "pinListing">,
) {
  // The saved MCP servers' metadata (their addresses and the tools they list), a snapshot the checks read in step (which
  // servers are saved, a workflow's grants, the template apply): the server is the one writer of these rows (a save,
  // refresh, sign-in or delete), so the snapshot is refreshed after each of those and reads what is saved now. An agent's
  // save lists its granted servers live and pins their tools on its revision (saveable, mcpListingOf); the runner reads
  // that pin and the credentials from the store at a run's claim (runner/mcp-claim.ts); this server hands a run no MCP
  // source. Each with what it is (its source and toolkit, mcp-sources.ts), which a template's apply maps its MCP needs on,
  // and the variable a Composio server saved with api_key_env reads its key from (`keyEnv`), which a run's start checks.
  // Every row, by its row key (a workspace's server's "<workspace>/<name>", mcp-workspace.ts), each read in its own
  // workspace; a reader takes them by name through metaOf and metaSeen.
  type McpMeta = { url: string; auth: string; tools: readonly McpTool[]; prices?: McpPrices; source: SourceRecord; keyEnv?: string };
  let mcpMeta = new Map<string, McpMeta>();
  const refreshMcpMeta = async (): Promise<void> => {
    mcpMeta = new Map(await Promise.all((await listMcpServers(store)).map(async (row) => {
      const workspace = mcpRowWorkspace(row.name);
      const read = async () => {
        const shown = workspace === undefined ? row : { ...row, name: row.name.slice(workspace.length + 1), sealedAs: row.name };
        const keyEnv = await mcpServers.keyEnvOf(shown);
        return { url: row.url, auth: row.auth, tools: (row.tools as McpTool[]) ?? [], ...(row.prices ? { prices: row.prices as McpPrices } : {}), source: await mcpServers.sourceOf(shown), ...(keyEnv ? { keyEnv } : {}) };
      };
      return [row.name, await (workspace === undefined ? outsideWorkspace(read) : inWorkspace(workspace, read))] as const;
    })));
  };

  /** The saved server a request in `workspace` (or an agent's run there) means by `server`: the workspace's own, else the
   *  shared one of that name. */
  const metaOf = (server: string, workspace: string | null | undefined = workspaceNow()): McpMeta | undefined =>
    (workspace !== null && workspace !== undefined ? mcpMeta.get(mcpRowKey(server, workspace)) : undefined) ?? mcpMeta.get(server);
  /** Every saved server `workspace` reaches, by name: the shared ones, each under a name the workspace saved one of its own
   *  under taken by its own. Never another workspace's. */
  const metaSeen = (workspace: string | null | undefined = workspaceNow()): Map<string, McpMeta> => {
    const seen = new Map<string, McpMeta>();
    for (const [key, meta] of mcpMeta) if (mcpRowWorkspace(key) === undefined) seen.set(key, meta);
    if (workspace !== null && workspace !== undefined) for (const [key, meta] of mcpMeta) if (mcpRowWorkspace(key) === workspace) seen.set(key.slice(workspace.length + 1), meta);
    return new Map([...seen].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  };
  /** The saved servers an agent's package reads: the operator's, the shared ones; a workspace's, its own alone (a shared
   *  server is not the workspace's to read, so its package names it as one saved nowhere and carries nothing of it). */
  const metaPackaged = (workspace: string | null | undefined = workspaceNow()): Map<string, McpMeta> =>
    workspace === null || workspace === undefined ? metaSeen(workspace) : new Map([...metaSeen(workspace)].filter(([name]) => mcpMeta.has(mcpRowKey(name, workspace))));
  /** A server's listing to pin, from the row `server` means in `workspace` (the request's, unless an agent's is named):
   *  its workspace's own when it saved one, read there, else the shared one (read as the server's own work, which reaches
   *  the shared rows). `grants`: the revision's tools, of which the listing keeps the server's own (pinListing). */
  const pinListingOf = (server: string, signal: AbortSignal, workspace: string | null, grants: readonly string[]) => {
    const own = workspace !== null && mcpMeta.has(mcpRowKey(server, workspace));
    return own ? inWorkspace(workspace, () => mcpServers.pinListing(server, grants, signal)) : outsideWorkspace(() => mcpServers.pinListing(server, grants, signal));
  };
  // Each saved server's tools in the harnesses' shape (the registry keeps input_schema; a bound tool takes inputSchema),
  // with whether each can be granted: a known meta tool can't (mcp-meta.ts).
  const mcpTools = (server: string) => {
    const saved = metaOf(server);
    return saved && marked(saved.url, { tools: saved.tools.map(boundTool) }).tools;
  };

  return { refreshMcpMeta, metaOf, metaSeen, metaPackaged, pinListingOf, mcpTools };
}
