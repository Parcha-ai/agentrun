import type { IncomingMessage } from "node:http";
import { type AgentEntry, editNameIssues, previewVersion } from "./agents-store.js";
import { ApiError, type InputIssue } from "./errors.js";
import { deref, explain } from "./explain.js";
import { checkDefinitionBody, definitionBodyIssues, inlineDefinitionIssues, isObject, type Json } from "./validate.js";

/** Explain field issues against the request and the document served by this instance. */
export function requestIssues(openapi: Json, harnesses: readonly string[]) {
  /** The 422s already told where they were thrown, with the checks only that place has (a run's, its agent's input). */
  const explained = new WeakSet<ApiError>();
  const told = (error: ApiError) => (explained.add(error), error);
  /** Each request's body as bodyOf read it, for the 422's suggestions to be checked against. */
  const bodies = new WeakMap<IncomingMessage, Json>();
  const editing = new WeakMap<IncomingMessage, AgentEntry>();
  /** The check of a whole body a route makes before anything else, by operation, for the body sent: what a suggested
   *  value must pass. PUT .../definition's contract body (the definition itself) has none here. */
  const definitionCheck = (creating: boolean) => (body: unknown) => definitionBodyIssues(isObject(body) ? body : {}, { creating, harnesses });
  const BODY_CHECKS: Record<string, (sent: Json) => ((body: unknown) => readonly InputIssue[]) | undefined> = {
    createAgent: () => definitionCheck(true),
    updateDefinition: (sent) => ("definition" in sent ? definitionCheck(false) : undefined),
    // Apply the inline restrictions even to examples nested inside a proposed definition.
    createInlineRun: () => (body: unknown) => {
      const { definition, skills, note } = isObject(body) ? body : {};
      return inlineDefinitionIssues({ definition, skills, note }, harnesses);
    },
  };

  // An operation without a JSON body still matches. Only a missing operation skips deref.
  function jsonMediaOf(operationId: string): Json | undefined {
    for (const item of Object.values(openapi.paths as Record<string, Record<string, Json>>)) {
      for (const op of Object.values(item)) {
        if (op.operationId !== operationId) continue;
        return (((op.requestBody as Json | undefined)?.content as Json | undefined)?.["application/json"] as Json | undefined) ?? {};
      }
    }
    return undefined;
  }

  /** An operation's documented request bodies (its JSON media type's examples), each its value. */
  function examplesOf(operationId: string): unknown[] {
    const media = jsonMediaOf(operationId);
    if (media === undefined) return [];
    return Object.values((media.examples as Record<string, Json> | undefined) ?? {}).map((example) => example.value);
  }

  /** An operation's JSON request body schema in the served document, if it has one. */
  function bodySchemaOf(operationId: string): Json | undefined {
    const media = jsonMediaOf(operationId);
    if (media === undefined) return undefined;
    return deref(openapi, media.schema);
  }

  function rethrow(req: IncomingMessage, name: string | undefined, error: unknown): never {
    if (!(error instanceof ApiError) || error.code !== "input_invalid" || !error.extra.fields?.length || !name || explained.has(error)) throw error;
    const body = bodies.get(req);
    const entry = name === "updateDefinition" ? editing.get(req) : undefined;
    const issues = entry && body ? editIssues(error.extra.fields, entry, body, harnesses) : error.extra.fields;
    const fields = explain(issues, openapi, bodySchemaOf(name), { examples: examplesOf(name), body, check: body && BODY_CHECKS[name]?.(body) });
    throw new ApiError(error.code, error.message === error.extra.fields[0]!.message ? fields[0]!.message : error.message, { ...error.extra, fields }, error.headers);
  }

  return { bodies, editing, told, examplesOf, rethrow };
}

/** A malformed name can hide a second refusal when the version in the same request is wrong. Repair both together. */
function editIssues(thrown: readonly InputIssue[], entry: AgentEntry, body: Json, harnesses: readonly string[]): readonly InputIssue[] {
  const contract = !("definition" in body);
  const sent = contract ? body : body.definition;
  const needsName = (issue: InputIssue) => issue.example === undefined && !issue.fix && issue.field === "definition.name" && (issue.reason === "wrong_type" || issue.reason === "too_short");
  const needsVersion = (issue: InputIssue) => issue.example === undefined && !issue.fix && issue.field === "definition.version" && issue.reason === "wrong_type";
  // A contract edit's missing or stale version is refused before its definition is checked (agent-writes.ts). Its name,
  // malformed or a rename, would be refused only by the next request, after the suggested version was sent: tell it here.
  const fastVersion = contract && isObject(sent) && thrown.length === 1 && thrown[0]!.field === "definition.version" && (thrown[0]!.reason === "missing" || thrown[0]!.reason === "not_an_option");
  const issues = fastVersion
    ? [...thrown, ...definitionBodyIssues({ definition: sent }, { creating: false, harnesses }).filter((issue) => issue.field === "definition.name")]
    : thrown;
  if (!isObject(sent) || !(fastVersion || issues.some((issue) => needsName(issue) || needsVersion(issue)))) return issues;

  const definition = { ...sent };
  if (issues.some(needsName)) definition.name = entry.agent.name;
  if (issues.some(needsVersion)) delete definition.version;
  let version: ReturnType<typeof previewVersion>;
  try {
    const checked = checkDefinitionBody(contract ? { definition } : { ...body, definition }, { creating: false, harnesses });
    version = previewVersion(entry, checked, contract);
  } catch {
    // Other invalid fields can still prevent building a revision. A wrapped version is optional.
  }
  const repaired = issues.map((issue) => {
    if (needsName(issue) && !version) return { ...issue, fix: "Remove definition.name. An edit keeps the agent's name." };
    if (needsVersion(issue) && !version) return { ...issue, fix: contract
      ? "Send a version greater than the current one."
      : "Leave definition.version out. The server determines it when saving the edit." };
    const example = needsName(issue) ? definition.name : needsVersion(issue) ? version?.example : undefined;
    return example === undefined ? issue : { ...issue, message: `${issue.message}, e.g. ${JSON.stringify(example)}`, example };
  });
  repaired.push(...editNameIssues(entry.agent, definition));
  if (version && "issue" in version && version.issue) repaired.push(version.issue);
  return repaired;
}
