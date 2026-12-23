import type { IncomingMessage, ServerResponse } from "node:http";
import { send } from "../http-reply.js";
import { type Approvals, APPROVALS } from "../approvals.js";
import { BODY_FIELDS } from "../body-fields.js";
import { invalid } from "../errors.js";
import type { Blocker, RevisionShape } from "../runnable.js";
import { mcpNameOf, mcpServerOf } from "../tool-names.js";
import { settingsIssues, type ToolSettingsMap } from "../tool-plane.js";
import { isObject, type Json, unknownFields } from "../validate.js";

interface WorkflowValidationDeps {
  bodyOf(req: IncomingMessage): Promise<Json>;
  getEnv(): NodeJS.ProcessEnv;
  getSettings(): ToolSettingsMap;
  /** Whether the caller, in a workspace, has no server of its own named `server`: a shared one or none, never told which. */
  unseen(server: string): boolean;
  blockersOf(env: NodeJS.ProcessEnv, shape: RevisionShape, settings: ToolSettingsMap): Promise<Blocker[]>;
}

export function workflowValidation({ bodyOf, getEnv, getSettings, unseen, blockersOf }: WorkflowValidationDeps) {
  return async function validateWorkflow(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyOf(req);
    const extra = unknownFields(body, BODY_FIELDS.validateWorkflow);
    if (extra.length) throw invalid(extra);
    if (!isObject(body.workflow)) throw invalid([{ field: "workflow", reason: body.workflow === undefined ? "missing" : "wrong_type", message: "workflow is the workflow definition, an object" }]);
    if (body.tools !== undefined && !(Array.isArray(body.tools) && body.tools.every((t) => typeof t === "string"))) throw invalid([{ field: "tools", reason: "wrong_type", message: "tools is a list of tool names" }]);
    // The agent's own settings, as its definition keeps them: what says whether a tool a node names may run unasked.
    const wrong = body.tool_settings === undefined ? [] : settingsIssues(body.tool_settings, "tool_settings", "agent");
    if (body.approvals !== undefined && !APPROVALS.includes(body.approvals as Approvals)) wrong.push({ field: "approvals", reason: "not_an_option", message: `approvals is one of ${APPROVALS.join(", ")}` });
    if (wrong.length) throw invalid(wrong);
    const own = {
      ...(body.tools ? { tools: body.tools as string[] } : {}), ...(body.tool_settings ? { toolSettings: body.tool_settings as ToolSettingsMap } : {}),
      ...(body.approvals === "never" ? { approvals: "never" as const } : {}),
    };
    const { workflowIssues } = await import("../workflow-run.js");
    const { issues, warnings } = await workflowIssues(body.workflow, body.tools as string[] | undefined);
    // What a save refuses on this host (a model node's tool, a code node where none runs), and what it lacks yet.
    if (!issues.length) {
      const unread = new Set<string>();
      // What the operator set for a server the workspace can't see is left out with the server: an answer that differed by
      // it would tell a shared server from none.
      const settings = Object.fromEntries(Object.entries(getSettings()).filter(([tool]) => {
        const server = mcpNameOf(tool)?.server ?? mcpServerOf(tool);
        return server === undefined || !unseen(server);
      }));
      for (const blocker of await blockersOf(getEnv(), { kind: "workflow", workflow: body.workflow as never, ...own }, settings).catch(() => [])) {
        const server = blocker.host || blocker.tool === undefined ? undefined : mcpNameOf(blocker.tool)?.server;
        if (server !== undefined && unseen(server)) unread.add(server);
        else if (blocker.host) warnings.push(blocker.message);
        else issues.push({ path: "", code: "NOT_RUNNABLE_HERE", message: blocker.message });
      }
      for (const server of unread) warnings.push(`The MCP server ${server} is not one of this workspace's own, so its tools are checked when the agent is saved.`);
    }
    return send(res, 200, { ok: issues.length === 0, issues, warnings });
  };
}
