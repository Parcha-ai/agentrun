// `x-landed`, a root keyword of an agent's output schema (answer-json.ts x-carried, run-artifact.ts x-artifact): the
// outside calls a run of the agent exists to make. A completed agentic run that was given one of them and whose journal
// holds none that landed waits for a person, with the schema's `unless` as why. Read from the journal, never from what
// the model says. Never a tool's schema keyword: dsl submitParameters leaves out every `x-` keyword.
import { isDeepStrictEqual } from "node:util";
import { type EndData, toolCalls } from "./runner/journal-kinds.js";
import { mcpNameOf } from "./tool-names.js";

export const X_LANDED = "x-landed";
const MAX_CALLS = 8;
const MAX_UNLESS = 200;

export interface LandedRule {
  /** A call of any one of these lands the run. `tool`: an MCP tool's own name, whatever its server, a monid
   *  endpoint's catalog name (`monid:<provider>/<endpoint>`), else a tool's plain name. `args`: the values the call's arguments hold, each exactly. */
  readonly any_of: readonly { readonly tool: string; readonly args?: Readonly<Record<string, unknown>> }[];
  /** Why the run waits for a person when none landed. */
  readonly unless: string;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));

/** Why `schema`'s `x-landed` is not a LandedRule; undefined when it is, or absent. */
export function landedProblem(schema: Record<string, unknown>): string | undefined {
  const rule = schema[X_LANDED];
  if (rule === undefined) return undefined;
  if (!isObject(rule) || !only(rule, ["any_of", "unless"])) return "is an object with any_of and unless alone";
  const { any_of: calls, unless } = rule;
  if (typeof unless !== "string" || unless.length < 1 || unless.length > MAX_UNLESS) return `has an unless that is not text of 1 to ${MAX_UNLESS} characters`;
  if (!Array.isArray(calls) || calls.length < 1 || calls.length > MAX_CALLS) return `has an any_of that is not a list of 1 to ${MAX_CALLS} calls`;
  for (const call of calls) {
    if (!isObject(call) || !only(call, ["tool", "args"])) return "has a call in any_of that is not an object with tool and args alone";
    if (typeof call.tool !== "string" || call.tool === "") return "has a call in any_of that names no tool";
    if (call.tool.startsWith("mcp:") || call.tool.startsWith("mcp__")) return `names ${JSON.stringify(call.tool)}: a tool is named by its own name, with no server`;
    if (call.tool.startsWith("monid__")) return `names ${JSON.stringify(call.tool)}: a monid endpoint is named as it is granted, monid:<provider>/<endpoint>`;
    if (call.args !== undefined && !isObject(call.args)) return "has a call in any_of whose args is not an object";
  }
  return undefined;
}

/** Why a run waits for a person, when it does: `schema`'s `unless`, for a run given one of its `x-landed` tools (`tools`,
 *  the names its tools are offered by and the catalog names it was granted) whose `entries` (its whole journal) show no call of one that landed: run to
 *  a good end, never an error result, with every `args` value. `catalogOf`: an MCP tool's or a monid endpoint's catalog name by the name the
 *  journal records (ClaimMcp.catalogOf). Undefined too for a schema with no rule, or one a save would refuse. */
export function notLanded(schema: unknown, entries: Parameters<typeof toolCalls>[0], tools: readonly string[], catalogOf: (name: string) => string | undefined): string | undefined {
  if (!isObject(schema) || schema[X_LANDED] === undefined || landedProblem(schema)) return undefined;
  const { any_of: calls, unless } = schema[X_LANDED] as LandedRule;
  const named = (tool: string) => (name: string) => {
    const catalog = catalogOf(name) ?? name;
    return (mcpNameOf(catalog)?.tool ?? catalog) === tool;
  };
  const given = calls.filter((call) => tools.some(named(call.tool)));
  if (given.length === 0) return undefined;
  const landed = given.some((call) => {
    const is = named(call.tool);
    const { ran, args } = toolCalls(entries, (name) => is(name));
    const wanted = Object.entries(call.args ?? {});
    return [...ran].some((id) => {
      const had = args.get(id);
      return wanted.every(([key, value]) => isObject(had) && Object.hasOwn(had, key) && isDeepStrictEqual(had[key], value));
    });
  });
  return landed ? undefined : unless;
}

/** Whether an output schema has the keyword at all: a run without it reads nothing more for its end. */
export const namesLanded = (schema: unknown): boolean => typeof schema === "object" && schema !== null && Object.hasOwn(schema, X_LANDED);

/** `end` with its review when its call never landed (`why`, notLanded). One that would read Completed waits for a person;
 *  a failed one stays Failed, its error as it was, with the review beside it. A stopped end is left as it is. The reason
 *  is the schema's own sentence alone, whatever cut or failed the run. */
export function withNotLanded(end: EndData, why: string | undefined): EndData {
  if (why === undefined || end.state === "stopped" || end.review || (end.outcome !== undefined && end.outcome !== "completed")) return end;
  const review = { kind: "not_landed", node: null, reason: why };
  return end.state === "ended" ? { ...end, summary: why, outcome: "escalated", review } : { ...end, review };
}
