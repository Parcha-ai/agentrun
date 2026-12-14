import type { IncomingMessage, ServerResponse } from "node:http";
import { BODY_FIELDS } from "../body-fields.js";
import { invalid } from "../errors.js";
import type { Blocker, RevisionShape } from "../runnable.js";
import type { ToolSettingsMap } from "../tool-plane.js";
import { isObject, type Json, unknownFields } from "../validate.js";

interface WorkflowValidationDeps {
  bodyOf(req: IncomingMessage): Promise<Json>;
  send(res: ServerResponse, status: number, body: unknown): void;
  getEnv(): NodeJS.ProcessEnv;
  getSettings(): ToolSettingsMap;
  blockersOf(env: NodeJS.ProcessEnv, shape: RevisionShape, settings: ToolSettingsMap): Promise<Blocker[]>;
}

export function workflowValidation({ bodyOf, send, getEnv, getSettings, blockersOf }: WorkflowValidationDeps) {
  return async function validateWorkflow(req: IncomingMessage, res: ServerResponse) {
    const body = await bodyOf(req);
    const extra = unknownFields(body, BODY_FIELDS.validateWorkflow);
    if (extra.length) throw invalid(extra);
    if (!isObject(body.workflow)) throw invalid([{ field: "workflow", reason: body.workflow === undefined ? "missing" : "wrong_type", message: "workflow is the workflow definition, an object" }]);
    if (body.tools !== undefined && !(Array.isArray(body.tools) && body.tools.every((t) => typeof t === "string"))) throw invalid([{ field: "tools", reason: "wrong_type", message: "tools is a list of tool names" }]);
    const { workflowIssues } = await import("../workflow-run.js");
    const { issues, warnings } = await workflowIssues(body.workflow, body.tools as string[] | undefined);
    // What a save refuses on this host (a model node's tool, a code node where none runs), and what it lacks yet.
    if (!issues.length) {
      for (const blocker of await blockersOf(getEnv(), { kind: "workflow", workflow: body.workflow as never, ...(body.tools ? { tools: body.tools as string[] } : {}) }, getSettings()).catch(() => [])) {
        if (blocker.host) warnings.push(blocker.message);
        else issues.push({ path: "", code: "NOT_RUNNABLE_HERE", message: blocker.message });
      }
    }
    return send(res, 200, { ok: issues.length === 0, issues, warnings });
  };
}
