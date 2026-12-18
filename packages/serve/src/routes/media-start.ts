// A backend starts a media program under the same launch key, cap and reserved run id as a run on a
// saved agent. The server supplies the definition; no caller gets a general inline start through this route.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { BODY_FIELDS, MEDIA_REQUIRED } from "../body-fields.js";
import { ApiError, invalid } from "../errors.js";
import { type Dispatch, MEDIA_SOURCE } from "../in-process.js";
import { type Json, unknownFields } from "../validate.js";
import { workspaceNow } from "../workspace-scope.js";

// Bump when the immutable definition changes. Only the reference depends on the workspace. Code and input
// belong on each run; different workspaces never share an agent folder.
const DEFINITION_VERSION = 1;
const DEFINITION = { name: "Media program", instructions: "Run the supplied media program.", tools: ["fal"], input_schema: { type: "object" } };

export async function startMedia(
  req: IncomingMessage, call: Dispatch, bodyOf: (req: IncomingMessage) => Promise<Json>, turnBudget = false,
) {
  const workspace = workspaceNow();
  // The HTTP listener accepts a workspace only on an API-only server, from a server token.
  if (!workspace) throw new ApiError("forbidden", "A media start requires a server token and a workspace.");
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !key.trim()) throw new ApiError("bad_request", "Send an Idempotency-Key for the media run.");
  const replay = req.headers["agentrun-replay-only"];
  if (replay !== undefined && replay !== "true") throw new ApiError("bad_request", "AgentRun-Replay-Only is true or absent.");
  let body: Json = {};
  if (!replay) {
    const given = await bodyOf(req);
    const issues = unknownFields(given, BODY_FIELDS.createMediaRun);
    for (const field of MEDIA_REQUIRED) {
      if (given[field] === undefined) issues.push({ field, reason: "missing", message: `Send ${field} for the media run.` });
    }
    // A host-scoped start under the turn budget is held to its turn's budget, with no cap of its own.
    if (given.max_cost_usd === undefined && !(turnBudget && given.host_scope !== undefined)) {
      issues.push({ field: "max_cost_usd", reason: "missing", message: "Send max_cost_usd for the media run." });
    }
    if (issues.length) throw invalid(issues);
    body = {
      ...given,
      external: { source: MEDIA_SOURCE, kind: "program", id: createHash("sha256").update(workspace).digest("hex"), version: DEFINITION_VERSION },
      definition: DEFINITION,
    };
  }
  const answer = await call({
    method: "POST", path: "/runs", body, agentless: { media: true },
    headers: { "idempotency-key": key, ...(replay ? { "agentrun-replay-only": replay } : {}) },
  });
  if (answer.tooBig) throw new Error("The media run's answer exceeded the in-process limit.");
  const headers: Record<string, string> = {};
  for (const name of ["location", "idempotent-replayed", "retry-after"]) {
    if (answer.headers[name]) headers[name] = answer.headers[name];
  }
  return { status: answer.status, body: JSON.parse(answer.bytes.toString()) as Json, headers };
}
