import { missingArtifact } from "../workflow-run.js";
import type { Revision } from "../agent-rows.js";
import type { AgentEntry, agentRevision } from "../agents-store.js";
import type { InputIssue } from "../errors.js";
import { EXTERNAL_NAME, inputIssues, inputSchemaOf, isObject, type Json, unknownFields } from "../validate.js";

export function runRevisionSelector(lookup: (agentId: string, revisionId: string) => ReturnType<typeof agentRevision>) {
  /** The revision a run of `entry` starts on: the one `body.revision` pins, else the agent's current; undefined when the
   *  pin names none, or the agent has no revision. */
  return async function pinnedOf(entry: AgentEntry, body: Json): Promise<{ revision: Revision; version: number } | undefined> {
    const found = typeof body.revision === "string" ? await lookup(entry.agent.id, body.revision) : entry.revision && { revision: entry.revision, version: entry.version };
    // A store RevisionRow is the same revision the run path reads as a pi Revision (its body is the revision body JSON); the
    // run write half (StartDeps) types it as Revision, so the row is handed across as one.
    return found ? { revision: found.revision as unknown as Revision, version: found.version } : undefined;
  };
}

/** A run's input: an agentic run's what its revision's input schema in force takes (`{content: string}` with none), a
 *  workflow run's what its workflow's input schema takes. */
export async function inputIssuesOf(revision: Revision, input: Json) {
  if (revision.kind === "agentic") return inputIssues(input, inputSchemaOf((revision.body as { inputSchema?: unknown }).inputSchema));
  const { validateWorkflow } = await import("@parcha/agentrun-dsl");
  return workflowInputIssues(validateWorkflow, revision, input);
}

/** A workflow run's input against its workflow's input schema, as the DSL checks it before the first node. */
export function workflowInputIssues(validateWorkflow: typeof import("@parcha/agentrun-dsl").validateWorkflow, revision: Revision, input: Json): InputIssue[] {
  if (revision.kind !== "workflow") return [];
  // The revision is stored: a reserved name its save would now refuse is no reason to refuse its run.
  const checked = validateWorkflow(revision.body.workflow, { executeCode: false, input, reservedNames: "warn" });
  if (checked.ok) return [];
  return checked.issues.map((i) => {
    // An input problem has no path of its own; its message names the schema's path and why (the DSL's schemaProblems
    // reports schema paths, never the input's data), so it is said as it is, and the field carries that path (#1926).
    const said = !i.path && i.code === "INPUT_INVALID" && i.message ? i.message.replace(/^input:\s*/, "") : `${i.code}${i.path ? ` at ${i.path}` : ""}`;
    const at = i.path || /^(#\/\S*?):\s/.exec(said)?.[1];
    return { field: `input${at ? ` at ${at}` : ""}`, reason: "invalid", message: missingArtifact(revision.body.workflow, i) ?? `the workflow does not take this input: ${said}` };
  });
}

/** An inline run's `external`, field by field: its source and kind (no colon, which the reference's key splits on), its
 *  id in its source (text), and its version there (text or a whole number). */
export function externalIssues(external: unknown): InputIssue[] {
  if (external === undefined) return [{ field: "external", reason: "missing", message: "external is the agent's reference in the system that owns it: {source, kind, id, version}" }];
  if (!isObject(external)) return [{ field: "external", reason: "wrong_type", message: "external is an object: {source, kind, id, version}" }];
  const issues: InputIssue[] = unknownFields(external, ["source", "kind", "id", "version"]).map((issue) => ({ ...issue, field: `external.${issue.field}`, message: `external keeps no field ${issue.field}.` }));
  for (const key of ["source", "kind"] as const) {
    const value = external[key];
    if (value === undefined) issues.push({ field: `external.${key}`, reason: "missing", message: `external.${key} is required` });
    else if (typeof value !== "string") issues.push({ field: `external.${key}`, reason: "wrong_type", message: `external.${key} is text` });
    else if (!EXTERNAL_NAME.test(value)) issues.push({ field: `external.${key}`, reason: "bad_format", message: `external.${key} does not match ${EXTERNAL_NAME.source}` });
  }
  if (external.id === undefined) issues.push({ field: "external.id", reason: "missing", message: "external.id is required" });
  else if (typeof external.id !== "string" || external.id.length < 1 || external.id.length > 255) issues.push({ field: "external.id", reason: "wrong_type", message: "external.id is the agent's id in its source: text of 1 to 255 characters" });
  const { version } = external;
  if (version === undefined) issues.push({ field: "external.version", reason: "missing", message: "external.version is required" });
  else if (!((typeof version === "string" && version.length >= 1 && version.length <= 128) || (Number.isSafeInteger(version) && (version as number) >= 0))) issues.push({ field: "external.version", reason: "wrong_type", message: "external.version is the agent's version in its source: text of 1 to 128 characters, or a whole number" });
  return issues;
}
