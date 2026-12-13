// A save's warnings on a server where no one can answer an ask (server-approvers.ts readApprovers false: its accounts
// off, as on a hosted server or the API-only profile). There the runner's gate refuses every call that asks, at once and
// in noApproverText's words (tool-gate.ts), so an agent whose tool asks at each call never runs that tool. The save says
// so, naming each such tool, as a warning: the agent saves as before, and its owner sets the tool to allow or deny.
import type { InputIssue } from "./errors.js";
import { BY_DEFAULT } from "./default-tools.js";
import { NOT_SET_UP } from "./runnable.js";
import { permissionKeys, permissionOf } from "./tool-gate.js";
import type { ToolSettingsMap } from "./tool-plane.js";

/** The warning's words for `tool`. */
export const noApproverWords = (tool: string): string =>
  `${tool} asks for the owner's approval at each call, and this server has no owner sign-in, so no one can give it: each call is refused and not run. Set ${tool} to allow or deny in the agent's Tools.`;

/** Whether the server's own settings lift the ask of MCP tool `tool` for the calls its server marks read-only
 *  (`allow_reads` on its wildcard, tool-gate.ts readsLift): which calls those are is only known at the call, so the save
 *  says nothing of such a tool. The agent's own setting of the tool or its wildcard is never lifted, as at the gate. */
function readsMayLift(tool: string, server: ToolSettingsMap, agent: ToolSettingsMap): boolean {
  const [own, wildcard] = permissionKeys(tool);
  if (wildcard === undefined || server[wildcard]?.allow_reads !== true || server[own!]?.permission !== undefined) return false;
  return agent[own!]?.permission === undefined && agent[wildcard]?.permission === undefined;
}

/**
 * The warnings of an agentic definition being saved on a server where no one can approve: one for each tool it has
 * whose calls would ask (permissionOf, with its `approvals`), on `definition.tools[i]` for a tool it names, and on
 * `definition.tool_settings.<tool>` for a tool it gets by default (default-tools.ts) without naming it. A tool set to
 * deny is no ask, and `approvals: "never"` lets each ask run unattended, as at the gate (tool-gate.ts permissionFrom). `server`: this server's tool settings.
 */
export function noApproverWarnings(body: { readonly tools?: readonly string[]; readonly toolSettings?: unknown; readonly approvals?: string }, server: ToolSettingsMap): InputIssue[] {
  const agent = (body.toolSettings ?? {}) as ToolSettingsMap;
  const approvals = body.approvals === "never" ? "never" : "ask";
  const asks = (tool: string) => permissionOf(tool, server, agent, approvals) === "ask" && !readsMayLift(tool, server, agent);
  const named = body.tools ?? [];
  const out: InputIssue[] = [];
  named.forEach((tool, index) => {
    if (asks(tool)) out.push({ field: `definition.tools[${index}]`, reason: NOT_SET_UP, message: noApproverWords(tool) });
  });
  for (const tool of BY_DEFAULT) {
    if (!named.includes(tool) && asks(tool)) out.push({ field: `definition.tool_settings.${tool}`, reason: NOT_SET_UP, message: noApproverWords(tool) });
  }
  return out;
}
