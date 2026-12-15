import type { IncomingMessage } from "node:http";
import { ApiError, type InputIssue } from "./errors.js";
import { deref, explain } from "./explain.js";
import { definitionBodyIssues, isObject, type Json } from "./validate.js";

/** Explain field issues against the request and the document served by this instance. */
export function requestIssues(openapi: Json, harnesses: readonly string[]) {
  /** The 422s already told where they were thrown, with the checks only that place has (a run's, its agent's input). */
  const explained = new WeakSet<ApiError>();
  const told = (error: ApiError) => (explained.add(error), error);
  /** Each request's body as bodyOf read it, for the 422's suggestions to be checked against. */
  const bodies = new WeakMap<IncomingMessage, Json>();
  /** The check of a whole body a route makes before anything else, by operation, for the body sent: what a suggested
   *  value must pass. PUT .../definition's contract body (the definition itself) has none here. */
  const definitionCheck = (creating: boolean) => (body: unknown) => definitionBodyIssues(isObject(body) ? body : {}, { creating, harnesses });
  const BODY_CHECKS: Record<string, (sent: Json) => ((body: unknown) => readonly InputIssue[]) | undefined> = {
    createAgent: () => definitionCheck(true),
    updateDefinition: (sent) => ("definition" in sent ? definitionCheck(false) : undefined),
    // POST /runs' agent, given inline, is POST /agents' body inside its own: checked as that one is.
    createInlineRun: () => (body: unknown) => {
      const { definition, skills, note } = isObject(body) ? body : {};
      return definitionBodyIssues({ definition, ...(skills !== undefined ? { skills } : {}), ...(note !== undefined ? { note } : {}) }, { harnesses });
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
    const fields = explain(error.extra.fields, openapi, bodySchemaOf(name), { examples: examplesOf(name), body, check: body && BODY_CHECKS[name]?.(body) });
    throw new ApiError(error.code, error.message === error.extra.fields[0]!.message ? fields[0]!.message : error.message, { ...error.extra, fields }, error.headers);
  }

  return { bodies, told, examplesOf, rethrow };
}
