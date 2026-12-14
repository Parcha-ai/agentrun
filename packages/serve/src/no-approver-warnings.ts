// A save's warnings on a server where no one can answer an ask (server-approvers.ts readApprovers false: its accounts
// off, as on a hosted server or the API-only profile). There the runner's gate refuses every call that asks, at once and
// in noApproverText's words (tool-gate.ts), so an agent whose tool asks at each call never runs that tool. The save says
// so, naming each such tool, as a warning: the agent saves as before, and its owner sets the tool to allow or deny.
import type { InputIssue } from "./errors.js";
import { NOT_SET_UP } from "./runnable.js";
import { defaultPermission, permissionFrom, type ShellWhere, type ToolEffect, toolEffect } from "./tool-gate.js";
import { mcpToolName, parseToolName } from "./tool-names.js";
import type { ToolSettingsMap } from "./tool-plane.js";

/** The warning's words for `tool`. */
export const noApproverWords = (tool: string): string =>
  `${tool} asks for the owner's approval at each call, and this server has no owner sign-in, so no one can give it: each call is refused and not run. Set ${tool} to allow or deny in the agent's Tools.`;

/** MCP tool `name`'s (`mcp:<server>/<tool>`) effect by the save's listing of its server (`tools`), as the run's pin will
 *  hold it (tool-gate.ts pinnedEffect, toolEffect of its annotations): what lets the server's `allow_reads` lift its ask.
 *  Undefined for a tool the listing does not hold, or a server it could not list: nothing is lifted then, as at the gate. */
export function listedEffect(name: string, tools: (server: string) => readonly { readonly name: string; readonly annotations?: unknown }[] | undefined): ToolEffect | undefined {
  const parsed = parseToolName(name);
  if (parsed?.kind !== "mcp") return undefined;
  const listed = tools(parsed.server)?.find((tool) => tool.name === parsed.tool);
  return listed === undefined ? undefined : toolEffect(listed.annotations);
}

/** Whether `tool`'s permission depends on where the run's shell is (tool-gate.ts defaultPermission): bash asks first on a
 *  run with no computer, which a save checks only for a definition naming such a tool (the shell's place costs reads). */
export const shellDecides = (tool: string): boolean => defaultPermission(tool, { computer: false }) !== defaultPermission(tool);

/** The tools a grant of a whole MCP server or Monid provider (`mcp:<server>/*`, `monid:<provider>/*`) covers that a
 *  setting names on its own, in the agent's settings or the server's: only those can ask where the wildcard does not.
 *  `listed`: the tools the save lists for the grant (its MCP listing, its Monid pin), when it has them: a setting of a
 *  tool the server no longer lists names no tool of the agent's, so it is left out. */
function coveredBySettings(grant: string, listed: readonly string[] | undefined, ...layers: readonly ToolSettingsMap[]): string[] {
  const parsed = parseToolName(grant);
  if (parsed?.kind !== "mcp-server" && parsed?.kind !== "monid-provider") return [];
  const prefix = grant.slice(0, -1);
  const set = [...new Set(layers.flatMap((layer) => Object.keys(layer)))].filter((key) => key !== grant && key.startsWith(prefix));
  return (listed === undefined ? set : set.filter((key) => listed.includes(key))).sort();
}

/** The tools the save lists under wildcard `grant`, as full names: an MCP server's from its listing (`tools`, undefined
 *  for a server it could not list), a Monid provider's from the pin; undefined for any other grant or no listing. */
export function wildcardListed(grant: string, tools: (server: string) => readonly { readonly name: string }[] | undefined, pin: Readonly<Record<string, unknown>> | undefined): readonly string[] | undefined {
  const parsed = parseToolName(grant);
  if (parsed?.kind === "mcp-server") return tools(parsed.server)?.map((tool) => mcpToolName(parsed.server, tool.name));
  if (parsed?.kind === "monid-provider" && pin !== undefined) return Object.keys(pin).filter((name) => name.startsWith(grant.slice(0, -1)));
  return undefined;
}

/**
 * The warnings of an agentic definition being saved on a server where no one can approve: one for each tool it has
 * whose calls would ask (permissionFrom, with its `approvals`), on `definition.tools[i]` for a tool it names (each tool of
 * a named server or provider wildcard its own or the server's settings set apart from the wildcard, on the wildcard's
 * field), and on `definition.tool_settings.<tool>` for a tool its run gets by default (`defaults`: default-tools.ts
 * defaultTools' granted, so a default its run would not get is never warned of). A tool set to deny is no ask, and
 * `approvals: "never"` lets each ask run unattended, as at the gate (tool-gate.ts permissionFrom). `server`: this
 * server's tool settings. `where`: where the run's shell is (a run with no computer: bash asks first), as its gate reads it.
 * `listed`: the tools the save lists under a wildcard grant (coveredBySettings). `effectOf`: an MCP tool's effect by the
 * save's listing (listedEffect): the server's `allow_reads` lifts the ask of a read alone, as at the gate; a write, or a
 * tool the listing does not annotate as a read, is warned of.
 */
export function noApproverWarnings(body: { readonly tools?: readonly string[]; readonly toolSettings?: unknown; readonly approvals?: string }, server: ToolSettingsMap, { defaults = [], where = {}, listed = () => undefined, effectOf = () => undefined }: { readonly defaults?: readonly string[]; readonly where?: ShellWhere; readonly listed?: (grant: string) => readonly string[] | undefined; readonly effectOf?: (tool: string) => ToolEffect | undefined } = {}): InputIssue[] {
  const agent = (body.toolSettings ?? {}) as ToolSettingsMap;
  const approvals = body.approvals === "never" ? "never" : "ask";
  const asks = (tool: string) => permissionFrom(tool, server, agent, approvals, where, effectOf(tool)).permission === "ask";
  const named = body.tools ?? [];
  const out: InputIssue[] = [];
  named.forEach((tool, index) => {
    for (const one of [tool, ...coveredBySettings(tool, listed(tool), agent, server)]) {
      if (asks(one)) out.push({ field: `definition.tools[${index}]`, reason: NOT_SET_UP, message: noApproverWords(one) });
    }
  });
  for (const tool of defaults) {
    if (!named.includes(tool) && asks(tool)) out.push({ field: `definition.tool_settings.${tool}`, reason: NOT_SET_UP, message: noApproverWords(tool) });
  }
  return out;
}
