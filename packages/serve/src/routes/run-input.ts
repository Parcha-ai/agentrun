import { missingArtifact } from "../workflow-run.js";
import type { Revision } from "../agent-rows.js";
import type { AgentEntry, agentRevision } from "../agents-store.js";
import type { InputIssue } from "../errors.js";
import { EVENT_INPUT } from "../trigger-adapter.js";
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
 *  workflow run's what its workflow's input schema takes. `awaitsEvent`: a trigger's saved input, whose `event` comes with
 *  each firing (triggers.ts takesEvent): checked as one that has an event of any shape (eventToCome), and refused where it
 *  has nowhere to go. */
export async function inputIssuesOf(revision: Revision, input: Json, { awaitsEvent = false }: { readonly awaitsEvent?: boolean } = {}) {
  const awaited = awaitsEvent && input[EVENT_INPUT] === undefined;
  if (revision.kind === "agentic") {
    const schema = inputSchemaOf((revision.body as { inputSchema?: unknown }).inputSchema);
    return awaited ? awaitedInputIssues(input, schema) : inputIssues(input, schema);
  }
  const { validateWorkflow } = await import("@parcha/agentrun-dsl");
  if (!awaited || revision.kind !== "workflow") return workflowInputIssues(validateWorkflow, revision, input);
  const { workflow } = revision.body;
  const nowhere = awaitedEventIssues(workflowInputSchema(workflow as unknown as Json));
  return nowhere ?? workflowInputIssues(validateWorkflow, { ...revision, body: { ...revision.body, workflow: workflowEventToCome(workflow as unknown as Json) as never } }, withEventToCome(input));
}

/** The schema `workflow` declares for its input, or undefined when it declares none. */
function workflowInputSchema(workflow: Json): Json | undefined {
  const id = isObject(workflow.input) ? workflow.input.schemaId : undefined;
  const schema = typeof id === "string" && isObject(workflow.schemas) ? workflow.schemas[id] : undefined;
  return isObject(schema) ? schema : undefined;
}

/** `workflow` as an input whose event is still to come is checked against: its input schema taking any event. */
export function workflowEventToCome(workflow: Json): Json {
  const schema = workflowInputSchema(workflow);
  return schema ? { ...workflow, schemas: { ...(workflow.schemas as Json), [(workflow.input as Json).schemaId as string]: eventToCome(schema) } } : workflow;
}

/** `schema` with its event still to come: one of any shape is taken, since what arrives is checked when it fires. */
const eventToCome = (schema: Json): Json => ({ ...schema, properties: { ...(isObject(schema.properties) ? schema.properties : {}), [EVENT_INPUT]: {} } });

/** `input` with an event in place of the one still to come, so what counts its fields (a step that reads `{event.x}`, an
 *  input that must say something) counts it. */
export const withEventToCome = (input: Json): Json => ({ ...input, [EVENT_INPUT]: {} });

/** What a refusal for an event with nowhere to go tells its reader to do, where the agent's input schema can name an object. */
const EVENT_FIX = `add an \`${EVENT_INPUT}\` object to the agent's input, or a text \`content\``;
/** The same for an agentic template package: its `inputs` name no object field (templates.ts INPUT_TYPES), and a text
 *  `content` is always taken (inputSchemaOf), so only the content is left to carry the event. */
export const PACKAGE_EVENT_FIX = "give the trigger's input a text `content`, which carries the event: a package's `inputs` take no object field";

/** Why a run of `schema` can't be given an event, or undefined when it can: a closed object that names no such field.
 *  `fix`: what the refusal says to do. */
function awaitedEventIssues(schema: Json | undefined, fix = EVENT_FIX): InputIssue[] | undefined {
  if (schema?.additionalProperties !== false || (isObject(schema.properties) && Object.hasOwn(schema.properties, EVENT_INPUT))) return undefined;
  return [{ field: `input.${EVENT_INPUT}`, reason: "missing", message: `The input has no \`${EVENT_INPUT}\` field, so what this trigger receives has nowhere to go: ${fix}.` }];
}

/** An agent's input whose event is still to come, against its schema: at a trigger's save and in a template's check
 *  (templates.ts, its fields under `at`, its fix PACKAGE_EVENT_FIX) alike, so neither takes what the other refuses. */
export const awaitedInputIssues = (input: Json, schema: Json, at = "input", fix = EVENT_FIX): InputIssue[] =>
  awaitedEventIssues(schema, fix)?.map((issue) => ({ ...issue, field: issue.field.replace(/^input/, at) })) ?? inputIssues(withEventToCome(input), eventToCome(schema), at);

/** As a template's check asks it (templates.ts): the workflow alone, with no saved revision. */
export const workflowAwaitedEventIssues = (workflow: Json) => awaitedEventIssues(workflowInputSchema(workflow));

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
