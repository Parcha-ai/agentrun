// The MCP listings checked at save and the fallback for an older revision first started without a pin.
import type { McpTool } from "@parcha/agentrun-kernel";
import type { Revision } from "./agent-rows.js";
import { ApiError, type InputIssue, invalid, sentence } from "./errors.js";
import type { mcpCatalog } from "./mcp-catalog.js";
import { carriedTools, type McpPin, mcpPinOf } from "./mcp-gateway.js";
import { inListingTurns, listingCheck, ListingCheckLate } from "./mcp-listing-pool.js";
import { pinFirst as pinFirstOf, type PinListing } from "./mcp-pin-first.js";
import { boundTool } from "./mcp-probe.js";
import type { NewRevision, Store } from "./store/index.js";
import { MCP_SERVER_NAME, MCP_TOOL_NAME, mcpNameOf as mcpToolOf, mcpServerOf, mcpToolName } from "./tool-names.js";
import { grantedOf } from "./tools.js";
import { isObject, unknownFields } from "./validate.js";

/** A pane's extra grants, grouped by server. Only an omitted tools list grants a whole server.
 *  Check names before making catalog keys, so a tool name can never supply a wildcard or a second server. */
function paneGrants(value: unknown) {
  if (!Array.isArray(value)) throw invalid([{ field: "mcp_grants", reason: "wrong_type", message: "mcp_grants must be a list of saved MCP servers." }]);
  const grants = new Map<string, { field: string; names: Map<string, string> }>();
  for (const [index, entry] of value.entries()) {
    const field = `mcp_grants[${index}]`;
    if (!isObject(entry)) throw invalid([{ field, reason: "wrong_type", message: "Each grant names a server and optionally its tools." }]);
    const extra = unknownFields(entry, ["server", "tools"]);
    if (extra.length) throw invalid(extra.map((issue) => ({ ...issue, field: `${field}.${issue.field}` })));
    const { server, tools } = entry;
    if (typeof server !== "string" || !MCP_SERVER_NAME.test(server)) {
      throw invalid([{ field: `${field}.server`, reason: server === undefined ? "missing" : "invalid", message: "Name a saved MCP server." }]);
    }
    const grant = grants.get(server) ?? { field, names: new Map<string, string>() };
    grants.set(server, grant);
    if (tools === undefined) {
      grant.names.set("*", field);
      continue;
    }
    if (!Array.isArray(tools) || !tools.length) {
      throw invalid([{ field: `${field}.tools`, reason: "invalid", message: "List one or more tool names, or omit tools to grant every grantable tool." }]);
    }
    for (const [i, tool] of tools.entries()) {
      if (typeof tool !== "string" || !MCP_TOOL_NAME.test(tool)) {
        throw invalid([{ field: `${field}.tools[${i}]`, reason: "invalid", message: "Use a tool's own name on the saved MCP server." }]);
      }
      grant.names.set(tool, field);
    }
  }
  return grants;
}

type PinDeps = Pick<ReturnType<typeof mcpCatalog>, "metaOf" | "pinListingOf"> & {
  readonly store: { readonly agents: Pick<Store["agents"], "workspace" | "pinOnce"> };
  readonly stopping: Pick<AbortController, "signal">;
  dropsFor(revision: { readonly body: unknown }): (server: string, tool: Pick<McpTool, "name" | "inputSchema">) => string[];
};

export function mcpRevisionPins(deps: PinDeps) {
  /** What a wildcard of `revision` leaves out besides (mcpPinOf's leaveOut): a tool whose input its harness would drop or
   *  retype (runnable.ts harnessDrops), as its save's check leaves it out. None for a workflow, which grants no wildcard. */
  const retypedBy = (revision: { readonly kind: string; readonly body: unknown }): Parameters<typeof mcpPinOf>[2] => {
    if (revision.kind !== "agentic") return undefined;
    const drops = deps.dropsFor(revision);
    return (server, tool) => drops(server, tool).length > 0;
  };
  /** What a save of `revision` pins of the MCP tools it grants (grantedTools: a workflow's nodes' too): each
   *  granted server listed once, now, with its saved credential (McpServersOverStore.pinListing), as `tools` each server's
   *  listing in the harnesses' shape for the save's checks (blockersOf's `mcp`), and `pin` making the pin from them. A server
   *  that cannot be listed keeps the agent's `previous` pin for it when every tool the save grants from it is already
   *  there (an edit that grants nothing new from it, its instructions say); else the save is refused (422) in words naming
   *  it: nothing is saved, and saving again once it answers pins it. A server whose listing's check ran out of time
   *  (ListingCheckLate: the host's load, not the request) is listed once more; out of time again, it is in `lateServers`
   *  and `late` is the refusal of a save to send again (503 unavailable, Retry-After), which the save throws once nothing
   *  else refuses it (a server refused as above, a server not saved, a tool a listing lacks: 422) and pin() throws.
   *  Each server is the one `workspace` (the revision's agent's, whoever asks) means by its name (metaOf). */
  async function mcpListingOf(revision: NewRevision, previous: unknown, workspace: string | null): Promise<{ tools: (server: string) => ReturnType<ReturnType<typeof mcpCatalog>["mcpTools"]>; url: (server: string) => string | undefined; late: ApiError | undefined; lateServers: ReadonlySet<string>; pin: () => McpPin | undefined }> {
    const tools = await grantedOf(revision);
    /** The field an issue of grant `tools[at]` names: its place in definition.tools; a tool only a workflow's nodes name
     *  has none, so the workflow's. */
    const fieldOf = (at: number) => (at < ((revision.body as { tools?: readonly string[] }).tools ?? []).length ? `definition.tools[${at}]` : "definition.workflow");
    // Each MCP grant: one tool's (mcp:<server>/<tool>) or a server's wildcard (mcp:<server>/*), whose server is listed too.
    const granted = tools.filter((tool) => mcpServerOf(tool) !== undefined);
    const listings = new Map<string, NonNullable<PinListing>>();
    // A server carried from the previous pin, as that pin holds it (its tools already in the harnesses' shape).
    const carried = new Map<string, McpPin[string]>();
    const before = (previous && typeof previous === "object" ? previous : {}) as McpPin;
    const carry = (server: string) => {
      const kept = Object.hasOwn(before, server) ? before[server] : undefined;
      // A wildcard of it is carried as the server's tools the previous save pinned, its listing then.
      const all = kept && granted.every((tool) => { const named = mcpToolOf(tool); return mcpServerOf(tool) !== server || named === undefined || kept.tools.some((one) => one.name === named.tool); });
      if (all) carried.set(server, kept);
      return all;
    };
    const refused: InputIssue[] = [];
    // The servers whose listing's check ran out of time twice, each with its grant's index and its words.
    const late: { at: number; server: string; message: string }[] = [];
    // A few servers at a time (inListingTurns), so a save that grants many never takes more of its workspace's listing
    // checks than that.
    await inListingTurns([...new Set(granted.map((tool) => mcpServerOf(tool)!))], async (server) => {
      const list = async () => deps.pinListingOf(server, deps.stopping.signal, workspace, granted);
      const at = tools.findIndex((tool) => mcpServerOf(tool) === server);
      try {
        // A check out of time is tried once more, where the previous pin can't stand in: the next may find the host less loaded.
        const listing = await list().catch((error: unknown) => {
          if (error instanceof ListingCheckLate && !carry(server)) return list();
          throw error;
        });
        if (listing) listings.set(server, listing);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (carry(server)) return;
        // The workspace's other listings hold its checks: the save is one to send again (429, Retry-After), as it says.
        if (error.code === "rate_limited") throw error;
        const why = (error.extra.fields as InputIssue[] | undefined)?.[0]?.message ?? error.message;
        if (error instanceof ListingCheckLate) {
          late.push({ at, server, message: `${sentence(`The MCP server ${server} could not be listed to pin its tools, tried twice: ${why}`)} Nothing was saved: send it again.` });
          return;
        }
        refused.push({ field: fieldOf(at), reason: "unavailable", message: `${sentence(`The MCP server ${server} could not be listed to pin its tools: ${why}`)} Nothing was saved: save again once it answers.` });
      }
    }, workspace);
    if (refused.length) throw invalid(refused.sort((a, b) => a.field.localeCompare(b.field)));
    // No fault of the request's: the same save may pass once the host's listing checks finish in time. Thrown by the save
    // only once its other checks find nothing wrong with the request (a 422 names what is), and by pin() before it pins.
    late.sort((a, b) => a.at - b.at);
    const seconds = Math.ceil(listingCheck.ms / 1000);
    const lateRefusal = late.length ? new ApiError("unavailable", late[0]!.message, { retry_after_ms: seconds * 1000, details: { servers: late.map(({ server }) => server) } }, { "retry-after": String(seconds) }) : undefined;
    const lateServers: ReadonlySet<string> = new Set(late.map(({ server }) => server));
    const toolsCarried = (kept: McpPin[string], name: string) => carriedTools(kept, deps.metaOf(name, workspace)?.url);
    const bound = (server: string) => {
      const kept = carried.get(server);
      // A carried server's tools are checked as pinned, a meta tool marked at its URL then or now (as runnable does).
      if (kept) return toolsCarried(kept, server);
      return listings.get(server)?.tools.map((tool) => ({ ...boundTool(tool), ...(tool.grantable === false ? { grantable: false as const, reason: tool.reason! } : {}) }));
    };
    return {
      tools: bound,
      // The address each server's tools are judged at (a meta tool of its host): the pin's carried, else the listing's.
      url: (server) => carried.get(server)?.url ?? listings.get(server)?.url,
      late: lateRefusal,
      lateServers,
      pin: () => {
        if (lateRefusal) throw lateRefusal;
        if (!granted.length) return undefined;
        try {
          // A wildcard leaves out a tool the revision's harness would drop or retype, as the save's check does (runnable.ts).
          // A carried server's wildcard pins from its tools as the check read them: a meta tool of its host now is left out.
          return mcpPinOf(granted, {
            server: (name) => {
              const kept = carried.get(name);
              if (kept) return { ...kept, tools: toolsCarried(kept, name) };
              const listing = listings.get(name);
              return listing && { url: listing.url, tools: listing.tools.map(boundTool), prices: listing.prices, toolkit: listing.toolkit };
            },
          }, retypedBy(revision));
        } catch (error) {
          throw invalid([{ field: "definition.tools", reason: "not_an_option", message: (error as Error).message }]);
        }
      },
    };
  }

  /** The revision a run starts on, its MCP tools pinned: one saved with no pin that grants a tool of a server saved here is
   *  pinned at this, its first run (mcp-pin-first.ts pinFirst, the claim's path too). One that can't be (a server that
   *  can't be listed, or no longer lists a granted tool) is left unpinned, and runnable refuses it (409) as before. Its
   *  servers are its agent's (`agent`) workspace's, as runnable and the run's claim read them, whoever starts it. */
  async function pinFirst(revision: Revision, agent: string): Promise<Revision> {
    if (((revision as { mcpPin?: unknown }).mcpPin ?? null) !== null) return revision;
    const workspace = (await deps.store.agents.workspace(agent)) ?? null;
    const pin = await pinFirstOf(revision, {
      saved: (server) => deps.metaOf(server, workspace) !== undefined,
      pinListing: (server, grants) => deps.pinListingOf(server, deps.stopping.signal, workspace, grants),
      pinOnce: (id, made) => deps.store.agents.pinOnce(id, made),
      leaveOut: retypedBy(revision),
      workspace,
    });
    return pin ? ({ ...revision, mcpPin: pin } as unknown as Revision) : revision;
  }

  /** Pin the extra servers for this pane alone from their saved listings. A start neither contacts the
   *  remote servers nor writes the agent's pin. Its definition owns every server it already grants. */
  async function pinPaneMcp(revision: Revision, agent: string, value: unknown): Promise<McpPin | undefined> {
    const requested = paneGrants(value);
    const workspace = (await deps.store.agents.workspace(agent)) ?? null;
    const defined = new Set((revision.body.tools ?? []).map(mcpServerOf));
    const pin: McpPin = Object.create(null);
    const leaveOut = retypedBy(revision);
    for (const [server, { field, names }] of requested) {
      const saved = deps.metaOf(server, workspace);
      if (!saved) throw invalid([{ field: `${field}.server`, reason: "not_an_option", message: `No MCP server ${server} is saved here.` }]);
      if (defined.has(server)) continue;
      // Keep the index of the request that named an unknown tool even when the server occurs more than once.
      const listed = new Set(saved.tools.map((tool) => tool.name));
      for (const [tool, at] of names) {
        if (tool !== "*" && !listed.has(tool)) {
          throw invalid([{ field: `${at}.tools`, reason: "not_an_option", message: `The MCP server ${server} does not list ${tool}.` }]);
        }
      }
      const listing = { url: saved.url, tools: saved.tools.map(boundTool), prices: saved.prices, toolkit: saved.source.toolkit };
      const grants = [...names.keys()].map((tool) => mcpToolName(server, tool));
      try {
        Object.assign(pin, mcpPinOf(grants, { server: (name) => name === server ? listing : undefined }, leaveOut));
      } catch (error) {
        throw invalid([{ field: `${field}.tools`, reason: "not_an_option", message: (error as Error).message }]);
      }
    }
    return Object.keys(pin).length ? pin : undefined;
  }

  return { mcpListingOf, pinFirst, pinPaneMcp };
}
