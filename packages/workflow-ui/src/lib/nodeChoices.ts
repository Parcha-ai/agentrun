import { format, workflowLabels } from "../labels";
// The fields of a node whose value is one of a known set, or some of one, and that set: a node's out among its workflow's
// schemas, a decision node's provider among the server's decision providers and its model among those that provider
// lists, a model node's tier with the model it runs on here, the tools a model node names among those a node may name,
// the tool a call node calls among those call nodes call. The schemas come from the document; the rest from what the host hands on of the server's capabilities, and a
// field with no such set, or a host that hands on none, keeps its plain input.

import { type EditResult, locate, schemaUsers, setField, setSchema, type WorkflowDocument } from "@dsl/edit";
import { workflowGraph } from "@dsl/graph";
import { mcpCallTool } from "./mcpTool";
import { type NodeField, nodeAt } from "./nodeFields";

/** What the form reads of the server's GET /v2/capabilities answer. The console's `Capabilities` (apps/console/src/lib/v2.ts) is one, so
 *  the host hands on the answer as it is. */
export type NodeFormCapabilities = {
  /** The model each tier of a model node runs on here. */
  models?: { fast?: string | null; default?: string | null; strong?: string | null };
  /** The server's tools: whether each runs here and why not, what it does, whether a call node calls it, and whether it
   *  is a host tool over the run's own (`meta`), which nothing names; `output_schema`, the JSON Schema of what a call
   *  node gets back from it, and `input_schema`, of the args a call node gives it, where the tool declares them
   *  (pdf_pages, llm). A host adds the tools of the apps it connects (`mcp:<server>/<tool>`), each with the `title` it
   *  reads by in place of its name. */
  tools?: readonly { name: string; title?: string; available: boolean; reason?: string; summary?: string; blurb?: string; calls?: boolean; meta?: boolean; output_schema?: Record<string, unknown>; input_schema?: Record<string, unknown> }[];
  workflows?: {
    /** The tools a workflow's model node may name. */
    node_tools?: readonly string[];
    /** The providers a decision node's questions run on: whether each runs here, and why not, and the models a node may
     *  name on each here (`models`, absent where it does not run or none are known yet). */
    decisions?: { providers?: readonly { id: string; available: boolean; reason?: string; note?: string; models?: readonly string[]; closed?: boolean }[] };
  };
};

/** One choice: the value it writes, its words, what it says under them, and whether it cannot be picked. */
export type Choice = { value: string; label: string; description?: string; disabled?: boolean };
/** A field's choices: its value is one of `options`, or with `many` a list of some of them. `other`: the words of a
 *  choice that lets a value off the list be typed, for a field whose set the server cannot know whole. `none`: for a
 *  list that none ticked writes as an empty list, rather than leaving the field out, what that means (a node's tools:
 *  the server's runner gives a model node only the tools it names, so `[]` and the field left out both give none). */
export type FieldChoices = { many: boolean; options: Choice[]; other?: string; none?: string };

const TIERS = ["fast", "default", "strong"] as const;
const isTier = (value: string): value is typeof TIERS[number] => (TIERS as readonly string[]).includes(value);

/** The provider a decision node that names none runs on: serve's DEFAULT_DECISION_PROVIDER (packages/serve/src/decisions.ts). */
const DEFAULT_DECISION_PROVIDER = "jev";
/** The providers whose `models` are the only models they take, for a server that does not say so itself (an offer's
 *  `closed`, from decisions/5): Parallel, one a mode. Every other provider's list is suggestions, so a model off it may be
 *  typed. */
const CLOSED_MODEL_LISTS: readonly string[] = ["parallel"];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// A document is never changed in place (each edit returns a new one), so its graph is read once.
const graphs = new WeakMap<WorkflowDocument, ReturnType<typeof workflowGraph>>();
const graphOf = (doc: WorkflowDocument) => {
  let graph = graphs.get(doc);
  if (!graph) graphs.set(doc, (graph = workflowGraph(doc)));
  return graph;
};

/** The scope whose schemas the node at `path` names its out among, as setSchema and schemaUsers take it: "" for the
 *  document's, or the path of the workflow node whose child holds the node (a workflow node's own out is its
 *  parent's). */
export function schemaScope(doc: WorkflowDocument, path: string): string {
  for (let where = locate(doc, path); where; where = locate(doc, where.parentPath)) if (where.slot === "workflow/root") return where.parentPath;
  return "";
}
/** The schemas of a scope, by id. */
export function schemasOf(doc: WorkflowDocument, scope: string): Record<string, unknown> {
  const workflow = scope === "" ? doc : nodeAt(doc, scope)?.workflow;
  return isObject(workflow) && isObject(workflow.schemas) ? workflow.schemas : {};
}
const schemasAround = (doc: WorkflowDocument, path: string): string[] => Object.keys(schemasOf(doc, schemaScope(doc, path)));

/** The keys of the input of the workflow the node at `path` is in whose schema is a list (`type: "array"`), and that a
 *  path can name: an items path is read a key at a time, split at each `.`, so a key holding one is not one; an empty
 *  or blank one reads the whole state or is refused; and `*` is the picker's own value for a path typed. */
function inputLists(doc: WorkflowDocument, path: string): string[] {
  const scope = schemaScope(doc, path);
  const workflow = scope === "" ? doc : nodeAt(doc, scope)?.workflow;
  const id = isObject(workflow) && isObject(workflow.input) ? workflow.input.schemaId : undefined;
  const input = typeof id === "string" ? schemasOf(doc, scope)[id] : undefined;
  const properties = isObject(input) && isObject(input.properties) ? input.properties : {};
  return Object.keys(properties).filter((key) => {
    if (key.trim() === "" || key.includes(".") || key === "*") return false;
    const type = isObject(properties[key]) ? properties[key].type : undefined;
    return type === "array" || (Array.isArray(type) && type.includes("array"));
  });
}

/** A schema with nothing in it yet, as the workflows write theirs: closed, each property listed as required. */
export const EMPTY_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({ type: "object", additionalProperties: false, required: [], properties: {} });
/** A schema with nothing in it yet for a call: open, as a tool's result has fields of its own (pdf_pages's `pages` and
 *  `text`) that a closed one would keep later steps from reading. */
export const OPEN_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({ type: "object", additionalProperties: true, required: [], properties: {} });
/** The schema a new `out` of a call node starts as: for a tool call, its tool's own output schema where the server
 *  serves one (capabilities.tools[].output_schema), a copy the node edits as its own; else OPEN_SCHEMA. */
export function callSchema(node: Record<string, unknown> | undefined, capabilities: NodeFormCapabilities | undefined): Record<string, unknown> {
  const served = node?.via === "tool" && typeof node.tool === "string" ? capabilities?.tools?.find((tool) => tool.name === node.tool)?.output_schema : undefined;
  return isObject(served) ? structuredClone(served) : { ...OPEN_SCHEMA };
}

/** `schema` made the schema of the node at `path`, whose out names none its workflow has: under the id the out names
 *  where nothing else names it, or else under a new id from the node's key (its `as`, else its label), with the out then
 *  set to it, so the schema is the node's own to edit. The two edits come as one result, so the host takes one document,
 *  one undo step. */
export function giveOutSchema(doc: WorkflowDocument, path: string, schema: Record<string, unknown>): EditResult {
  const node = nodeAt(doc, path);
  const scope = schemaScope(doc, path);
  const named = typeof node?.out === "string" && node.out.trim() !== "" ? node.out : undefined;
  if (named && schemaUsers(doc, named, scope).every((user) => user === `${path}/out`)) return setSchema(doc, named, schema, scope);
  const key = [node?.as, node?.label].find((name): name is string => typeof name === "string" && /\w/.test(name)) ?? "out";
  const base = key.replace(/\W/g, "").replace(/^./, (first) => first.toUpperCase());
  const taken = schemasOf(doc, scope);
  let id = base;
  for (let n = 2; Object.hasOwn(taken, id); n += 1) id = `${base}_${n}`;
  const made = setSchema(doc, id, schema, scope);
  const pointed = setField(made.doc, path, "out", id);
  return { ...pointed, changed: [...new Set([...made.changed, ...pointed.changed])] };
}

/** The choices of `field` of the node at `path`, valued `value`, or undefined for a field the form keeps plain, one with
 *  nothing to choose among. A value the document holds that the set lacks is kept among them, and so is one the server
 *  does not run: the form never drops or shuts what the document says. */
export function fieldChoices(doc: WorkflowDocument, path: string, field: NodeField, value: unknown, capabilities: NodeFormCapabilities | undefined, words = workflowLabels): FieldChoices | undefined {
  const schemas = field.name === "out" ? schemasAround(doc, path) : [];
  if (schemas.length) return keep(value, schemas.map((id) => ({ value: id, label: id })), words.noSchema);
  const tools = capabilities?.tools ?? [];
  const nodeTools = capabilities?.workflows?.node_tools ?? [];
  if (field.name === "tools" && nodeTools.length) {
    const named = Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];
    const offers = nodeTools.map((name) => tools.find((tool) => tool.name === name) ?? { name, available: true });
    const options = offers.map((offer) => toolChoice(offer, named.includes(offer.name), words));
    return { ...keepAll(named, [...options, ...mcpChoices(named, options, words)], words.unsupportedTool), none: words.noTools };
  }
  // A call node calls a host's tool by its address: one the server lists, or another it binds (an MCP tool a revision
  // grants), so one off the list may be typed.
  const calls = tools.filter((tool) => tool.calls && !tool.meta);
  if (field.name === "tool" && calls.length) {
    const options = calls.map((tool) => toolChoice(tool, tool.name === value, words));
    return { ...keep(value, [...options, ...mcpChoices(typeof value === "string" ? [value] : [], options, words)], words.unsupportedCall), other: words.anotherTool };
  }
  // A decision node's model among those its provider lists here, its provider being the default where it names none. A
  // closed list keeps a model off it as the document names it; another's opens one off it under the choice to type one.
  if (field.name === "model") {
    const named = nodeAt(doc, path)?.provider;
    const provider = typeof named === "string" ? named : DEFAULT_DECISION_PROVIDER;
    const offer = capabilities?.workflows?.decisions?.providers?.find((each) => each.id === provider);
    const listed = offer?.models ?? [];
    if (listed.length) {
      const options = listed.map((model) => ({ value: model, label: model }));
      return (offer?.closed ?? CLOSED_MODEL_LISTS.includes(provider)) ? keep(value, options, format(words.unknownModel, { provider })) : { many: false, options, other: words.anotherModel };
    }
  }
  const providers = capabilities?.workflows?.decisions?.providers ?? [];
  if (field.name === "provider" && providers.length) {
    return keep(value, providers.map((offer) => ({
      value: offer.id, label: offer.id,
      ...(offer.available ? (offer.note ? { description: offer.note } : {}) : { description: offer.reason ?? words.unavailable, ...(offer.id === value ? {} : { disabled: true }) }),
    })), words.unknownProvider);
  }
  // A map's, pick's or sift's items path names a list: one of its workflow's input lists, or another path typed (a list an
  // earlier node writes, a path into the item).
  const lists = field.name === "itemsPath" ? inputLists(doc, path) : [];
  if (lists.length) return { ...keep(value, lists.map((name) => ({ value: name, label: name, description: words.inputList })), words.unknownList), other: words.anotherPath };
  // A route by value's otherwise names the branch taken when no branch matches: one of its branches.
  const branches = field.name === "otherwise" ? routeBranches(doc, path) ?? [] : [];
  if (branches.length) return keep(value, branches.map((name) => ({ value: name, label: name })), words.unknownBranch);
  const models = capabilities?.models;
  if (field.name === "tier" && models && field.input.kind === "enum") {
    return keep(value, field.input.options.map((tier) => {
      const model = isTier(tier) ? models[tier] : undefined;
      return { value: tier, label: tier, ...(model ? { description: format(words.modelHere, { model }) } : {}) };
    }), words.unknownTier);
  }
  return undefined;
}

type ToolOffer = NonNullable<NodeFormCapabilities["tools"]>[number];
/** A tool as a choice: what it does, or why it does not run here, and shut then unless the node names it already. */
const toolChoice = (tool: ToolOffer, named: boolean, words: typeof workflowLabels): Choice => ({
  value: tool.name, label: tool.title ?? tool.name,
  ...(tool.available
    ? (tool.blurb ?? tool.summary ? { description: tool.blurb ?? tool.summary } : {})
    : { description: tool.reason ?? words.unavailable, ...(named ? {} : { disabled: true }) }),
});

/** The MCP tools among `named` that `options` lack, each by its own name with its server's under it: a node may name any
 *  tool of a server the agent reaches, so none reads as one the server refuses. */
const mcpChoices = (named: readonly string[], options: readonly Choice[], words: typeof workflowLabels): Choice[] => named.flatMap((name) => {
  const mcp = options.some((option) => option.value === name) ? null : mcpCallTool(name);
  return mcp ? [{ value: name, label: mcp.tool, description: format(words.mcpTool, mcp) }] : [];
});

/** `options`, with the document's value added when they lack it. */
function keep(value: unknown, options: Choice[], note: string): FieldChoices {
  return { many: false, options: typeof value === "string" && value !== "" && !options.some((option) => option.value === value) ? [...options, { value, label: value, description: note }] : options };
}
/** `options`, with each of the document's values they lack added. */
function keepAll(values: readonly string[], options: Choice[], note: string): FieldChoices {
  return { many: true, options: [...options, ...values.filter((value) => !options.some((option) => option.value === value)).map((value) => ({ value, label: value, description: note }))] };
}

/** A decision node's rule on its answers, an object of two parts: one picked among what the node has (`pick`), and the
 *  number `gte`. A judged route's unsure: the branch taken when the answer is less sure than gte, both needed. A sift's
 *  keep: the question it keeps on (a yes-or-no or score question of its schema, or how sure any answer is), and the
 *  least answer kept, which it may leave out. Read off the node's questions as the DSL's graph gives them. */
export type AnswerRule = { pick: "branch" | "path"; options: Choice[]; gteNeeded: boolean; minimum?: number };

/** The rule of `field` (a judged route's `unsure`, a sift's `keep`) valued `value`, or undefined for any other field,
 *  and for a value that is not such a rule, which the form shows as the JSON it is. */
export function answerRule(doc: WorkflowDocument, path: string, field: string, value: unknown, words = workflowLabels): AnswerRule | undefined {
  const pick = field === "unsure" ? "branch" : field === "keep" ? "path" : undefined;
  if (!pick) return undefined;
  if (value !== undefined && !(isObject(value) && Object.keys(value).every((key) => key === pick || key === "gte")
    && (value[pick] === undefined || typeof value[pick] === "string") && (value.gte === undefined || typeof value.gte === "number"))) return undefined;
  const questions = graphOf(doc).nodes.find((node) => node.path === path)?.questions ?? [];
  const named = isObject(value) ? value[pick] : undefined;
  if (pick === "branch") {
    const branches = questions.find((question) => question.id === "branch")?.options ?? [];
    return branches.length ? { pick, gteNeeded: true, options: keep(named, branches.map((branch) => ({ value: branch, label: branch })), words.unknownBranch).options } : undefined;
  }
  return questions.length ? {
    pick, gteNeeded: false, minimum: questions.some(q => q.type === "noul" && q.id === named) ? 0.5 : 0,
    options: keep(named, questions.flatMap((question) => [
      ...(question.type === "noul" || question.type === "score" ? [{ value: question.id, label: format(words.keepAnswer, { id: question.id }), ...(question.instructions ? { description: question.instructions } : {}) }] : []),
      { value: `${question.id}.confidence`, label: format(words.keepConfidence, { id: question.id }), description: format(words.confidence, { id: question.id }) },
    ]), words.unknownQuestion).options,
  } : undefined;
}

/** The branches of the judged route at `path`, the options of the question it asks, in their order; undefined for any
 *  other node (a route by value asks none). */
export function judgedBranches(doc: WorkflowDocument, path: string): string[] | undefined {
  const node = graphOf(doc).nodes.find((entry) => entry.path === path);
  return node?.kind === "route" ? node.questions?.find((question) => question.id === "branch")?.options : undefined;
}

/** The branch names of the route at `path`, either form, in the document's order; undefined for any other node. A route
 *  by value takes the branch named as the text at its valuePath; a judged route's question picks among the names. */
export function routeBranches(doc: WorkflowDocument, path: string): string[] | undefined {
  const node = nodeAt(doc, path);
  return node?.node === "route" && isObject(node.branches) ? Object.keys(node.branches) : undefined;
}

/** Whether the node at `path` asks its out schema's properties as questions (a judge, a sift), as the DSL's graph reads
 *  its decision. */
export function asksOutQuestions(doc: WorkflowDocument, path: string): boolean {
  const node = graphOf(doc).nodes.find((entry) => entry.path === path);
  return node?.questions !== undefined && typeof nodeAt(doc, path)?.out === "string";
}
