// A workflow document as the editor reads it: the JSON with where each value sits in the text, what a node asks and of
// whom (provider, model, questions, images), and the problems the console can see before the server checks it. The
// server's check on save is the one that counts; these are hints shown while typing.

import { format, workflowLabels } from "../labels";
import { workflowGraph } from "@dsl/graph";
import { drawnNodeCount, nodesWord } from "./wfGraph";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Where a value sits in the text: its first and one-past-last character. */
export type Span = { start: number; end: number };
export type Parsed = { ok: true; value: Json; spans: Map<string, Span> } | { ok: false; error: { message: string; offset: number } };

const seg = (k: string) => k.replace(/~/g, "~0").replace(/\//g, "~1");

/** JSON.parse with each value's span by its JSON Pointer, and a syntax error's offset. */
export function parseWithSpans(text: string, words = workflowLabels): Parsed {
  const spans = new Map<string, Span>();
  let i = 0;
  const fail = (message: string): never => { throw Object.assign(new Error(message), { offset: i }); };
  const ws = () => { while (i < text.length && " \t\n\r".includes(text[i])) i++; };
  const str = (): string => {
    const from = i;
    i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\") i++;
      else if (text.charCodeAt(i) < 0x20) fail(words.controlChar);
      i++;
    }
    if (i >= text.length) { i = from; fail(words.unclosed); }
    i++;
    try { return JSON.parse(text.slice(from, i)) as string; } catch { i = from; return fail(words.badEscape); }
  };
  const value = (path: string): Json => {
    ws();
    const start = i;
    let out: Json;
    const c = text[i];
    if (c === "{") {
      i++;
      const o: Obj = {};
      ws();
      if (text[i] === "}") i++;
      else for (;;) {
        ws();
        if (text[i] !== '"') fail(text[i] === "}" ? words.objectComma : words.quotedKey);
        const k = str();
        ws();
        if (text[i] !== ":") fail(words.keyColon);
        i++;
        o[k] = value(`${path}/${seg(k)}`);
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; break; }
        fail(words.afterProperty);
      }
      out = o;
    } else if (c === "[") {
      i++;
      const a: Json[] = [];
      ws();
      if (text[i] === "]") i++;
      else for (;;) {
        a.push(value(`${path}/${a.length}`));
        ws();
        if (text[i] === ",") { i++; ws(); if (text[i] === "]") fail(words.arrayComma); continue; }
        if (text[i] === "]") { i++; break; }
        fail(words.afterElement);
      }
      out = a;
    } else if (c === '"') out = str();
    else {
      const m = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i, i + 400));
      if (!m) fail(i >= text.length ? words.earlyEnd : words.needValue);
      i += m![0].length;
      out = JSON.parse(m![0]) as Json;
    }
    spans.set(path, { start, end: i });
    return out;
  };
  try {
    const v = value("");
    ws();
    if (i < text.length) fail(words.extraText);
    return { ok: true, value: v, spans };
  } catch (e) {
    return { ok: false, error: { message: (e as Error).message, offset: (e as { offset?: number }).offset ?? 0 } };
  }
}

/** The 1-based line and column of an offset. */
export function lineCol(text: string, offset: number): { line: number; col: number } {
  let line = 1, last = -1;
  for (let k = 0; k < Math.min(offset, text.length); k++) if (text[k] === "\n") { line++; last = k; }
  return { line, col: offset - last };
}

/** The value at a JSON Pointer, or undefined. */
export function at(doc: unknown, pointer: string): unknown {
  let v: unknown = doc;
  for (const raw of pointer.split("/").slice(1)) {
    const k = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(v)) v = v[Number(k)];
    else if (isObj(v)) v = Object.prototype.hasOwnProperty.call(v, k) ? v[k] : undefined;
    else return undefined;
  }
  return v;
}

export const DECISION_KINDS = new Set(["judge", "pick", "sift", "route"]);
export const PROVIDERS = ["jev", "parallel", "openrouter"] as const;

export type Question = { id: string; type: "choice" | "noul" | "score"; text: string; options?: string[] };
/** What the graph and the drawer show of a node beside its kind and label. */
export type NodeMeta = {
  condition?: string;
  decision: boolean;
  provider?: string;
  model?: string;
  questions?: Question[];
  /** The image tokens the node sends (Jev's multimodal look). */
  images?: string[];
  /** Grounded on the web (Parallel). */
  web?: boolean;
  tool?: string;
  unsure?: { branch: string; gte: number };
};

/** A judge schema's properties as questions: an enum is a choice, a boolean a yes/no (noul), an integer with levels a score. */
function questionsOf(schema: unknown): Question[] {
  if (!isObj(schema) || !isObj(schema.properties)) return [];
  return Object.entries(schema.properties).flatMap(([id, p]): Question[] => {
    if (!isObj(p)) return [];
    const text = typeof p.description === "string" ? p.description : id;
    if (Array.isArray(p.enum)) return [{ id, type: "choice", text, options: p.enum.map(String) }];
    if (p.type === "boolean") return [{ id, type: "noul", text }];
    if (p.type === "integer") return [{ id, type: "score", text }];
    return [{ id, type: "choice", text }];
  });
}

function conditionText(rule: unknown, words: typeof workflowLabels): string {
  if (!isObj(rule)) return "";
  const field = typeof rule.path === "string" ? rule.path : "";
  const n = typeof rule.n === "number" ? rule.n : "";
  switch (rule.predicate) {
    case "field_true": return format(words.stopTrue, { field });
    case "field_equals": return `${field} = ${JSON.stringify(rule.value)}`;
    case "in": return format(words.stopIn, { field, values: JSON.stringify(rule.values) });
    case "count_gte": return format(words.stopCount, { field, n });
    case "gte": return `${field} ≥ ${n}`;
    case "lt": return `${field} < ${n}`;
    case "empty": return format(words.stopEmpty, { field });
    case "no_new_items": return format(words.stopNew, { field: String(rule.key) });
    case "field_type": {
      const key = `condition_${rule.type}`;
      return Object.hasOwn(words, key) ? format(words.stopType, { field, type: words[key as keyof typeof words] }) : "";
    }
    case "quote_missing": return format(words.stopMissing, { field });
    case "not": return format(words.stopNot, { condition: conditionText(rule.of, words) });
    case "ask": return typeof rule.instructions === "string" ? rule.instructions : "";
    default: return "";
  }
}

/** A node's meta from the graph node when it carries it (the engine adds provider, model, questions, images), else from
 *  the workflow JSON at its path. */
export function nodeMeta(workflow: unknown, path: string, graphNode?: Record<string, unknown>, words = workflowLabels): NodeMeta {
  const n = at(workflow, path);
  if (!isObj(n)) return { decision: false };
  const kind = n.node;
  const g = graphNode ?? {};
  const when = kind === "escalate" ? conditionText(n.when, words) : "";
  const condition = when ? { condition: format(words.stopWhen, { condition: when }) } : {};
  const byValue = kind === "route" && typeof n.valuePath === "string";
  // A loop or an escalate whose predicate is `ask` decides too: the graph node says so by carrying its questions.
  const decision = (typeof kind === "string" && DECISION_KINDS.has(kind) && !byValue) || Array.isArray(g.questions);
  if (!decision) return { ...condition, decision: false, ...(kind === "call" && typeof n.tool === "string" ? { tool: n.tool } : {}) };
  const provider = typeof g.provider === "string" ? g.provider : typeof n.provider === "string" ? n.provider : "jev";
  const model = typeof g.model === "string" ? g.model : typeof n.model === "string" ? n.model : undefined;
  const schemas = isObj(workflow) && isObj(workflow.schemas) ? workflow.schemas : {};
  let questions: Question[] = [];
  if (Array.isArray(g.questions)) questions = (g.questions as { id: string; type: string; instructions?: string; options?: string[] }[])
    .map((q) => ({ id: q.id, type: q.type === "choice" || q.type === "score" ? q.type : "noul", text: q.instructions || q.id, ...(q.options ? { options: q.options } : {}) }));
  else if (kind === "judge" || kind === "sift") questions = typeof n.out === "string" ? questionsOf(schemas[n.out]) : [];
  else if (kind === "pick") questions = [{ id: "pick", type: "choice", text: typeof n.instructions === "string" ? n.instructions : words.chooseOne }];
  else if (kind === "route") questions = [{ id: "branch", type: "choice", text: typeof n.instructions === "string" ? n.instructions : "Which branch?", options: isObj(n.branches) ? Object.keys(n.branches) : [] }];
  const images = Array.isArray(g.images) ? (g.images as unknown[]).map(String) : isObj(n.images) ? Object.keys(n.images) : [];
  const unsure = isObj(n.unsure) && typeof n.unsure.branch === "string" && typeof n.unsure.gte === "number" ? { branch: n.unsure.branch, gte: n.unsure.gte } : undefined;
  return { ...condition, decision, provider, model, questions, ...(images.length ? { images } : {}), web: provider === "parallel", ...(unsure ? { unsure } : {}) };
}

export type Issue = { path: string; message: string; severity: "error" | "warning" };

const KINDS = new Set(["chain", "code", "agent", "decide", "extract", "report", "map", "parallel", "loop", "escalate", "judge", "pick", "sift", "route", "workflow", "artifact", "call"]);

/** The problems visible in the document alone: a node of no known kind, a missing field a kind needs, a schema a judge
 *  names that is not there, an image token the model would never see, an OpenRouter node with no model. */
export function lintWorkflow(doc: unknown, words = workflowLabels): Issue[] {
  const out: Issue[] = [];
  const err = (path: string, message: string) => out.push({ path, message, severity: "error" });
  const warn = (path: string, message: string) => out.push({ path, message, severity: "warning" });
  if (!isObj(doc)) { err("", words.docObject); return out; }
  if (doc.v !== 2) err("/v", words.docVersion);
  if (typeof doc.name !== "string" || !doc.name) err("/name", words.docName);
  const schemas = isObj(doc.schemas) ? doc.schemas : {};
  if (isObj(doc.input) && typeof doc.input.schemaId === "string" && !schemas[doc.input.schemaId]) err("/input/schemaId", format(words.absentSchema, { id: doc.input.schemaId }));
  if (!isObj(doc.output)) err("", words.docOutput);
  else if (typeof doc.output.schemaId === "string" && !schemas[doc.output.schemaId]) err("/output/schemaId", format(words.absentSchema, { id: doc.output.schemaId }));
  // The labels of the workflow being walked: a child workflow's are its own, since a run names its steps
  // `<child>/<step>`.
  let labels = new Map<string, string>();
  const visit = (n: unknown, p: string): void => {
    if (!isObj(n)) { err(p, words.docNode); return; }
    const kind = n.node;
    if (typeof kind !== "string" || !KINDS.has(kind)) { err(`${p}/node`, typeof kind === "string" ? format(words.badKind, { kind }) : words.needKind); return; }
    if (kind !== "chain") {
      if (typeof n.label !== "string" || !n.label) err(p, format(words.missingNodeName, { kind }));
      else if (labels.has(n.label)) warn(`${p}/label`, format(words.reusedName, { name: n.label, path: labels.get(n.label)! }));
      else labels.set(n.label, p);
    }
    const need = (field: string, what: string) => { if (n[field] === undefined) err(p, format(words.missingField, { kind, field, what })); };
    const schema = (field: string) => { if (typeof n[field] === "string" && !schemas[n[field] as string]) err(`${p}/${field}`, format(words.absentSchema, { id: n[field] as string })); };
    switch (kind) {
      case "chain":
        if (!Array.isArray(n.steps) || !n.steps.length) err(p, words.needSteps);
        else n.steps.forEach((s, k) => visit(s, `${p}/steps/${k}`));
        break;
      case "parallel":
        if (!Array.isArray(n.branches) || !n.branches.length) err(p, words.needBranches);
        else n.branches.forEach((s, k) => visit(s, `${p}/branches/${k}`));
        break;
      case "map": need("itemsPath", words.itemsSource); need("as", words.resultsTarget); visit(n.body, `${p}/body`); break;
      case "loop": need("until", words.stopCondition); need("maxIters", words.iterationLimit); visit(n.body, `${p}/body`); break;
      case "workflow": {
        if (!isObj(n.workflow)) { err(p, words.needWorkflow); break; }
        const outer = labels;
        labels = new Map();
        visit(n.workflow.root, `${p}/workflow/root`);
        labels = outer;
        break;
      }
      case "call":
        need("via", words.callMethods);
        if (n.via === "tool") need("tool", words.toolNameHint);
        break;
      case "code": if (typeof n.code !== "string") err(p, words.needCode); break;
      case "escalate": need("when", words.reviewWhen); need("kind", words.reviewKind); break;
      case "judge": case "sift": need("out", words.questionSchema); schema("out"); need("as", words.answersTarget); break;
      case "pick": need("itemsPath", words.optionSource); need("as", words.pickTarget); break;
      case "agent": case "decide": case "extract": schema("out"); break;
    }
    if (kind === "route") {
      if (!isObj(n.branches) || !Object.keys(n.branches).length) err(p, words.needRoutes);
      else for (const [name, b] of Object.entries(n.branches)) {
        if (!isObj(b)) err(`${p}/branches/${seg(name)}`, format(words.branchBody, { name }));
        else visit(b.body, `${p}/branches/${seg(name)}/body`);
      }
      if (typeof n.valuePath !== "string" && n.instructions === undefined) err(p, words.needRouteInput);
      if (isObj(n.unsure) && isObj(n.branches) && typeof n.unsure.branch === "string" && !(n.unsure.branch in n.branches)) err(`${p}/unsure/branch`, format(words.absentBranch, { name: n.unsure.branch }));
    }
    if (DECISION_KINDS.has(kind) && !(kind === "route" && typeof n.valuePath === "string")) {
      if (n.provider !== undefined && !(PROVIDERS as readonly unknown[]).includes(n.provider)) warn(`${p}/provider`, format(words.badProvider, { name: String(n.provider), list: PROVIDERS.join(", ") }));
      if (n.provider === "openrouter" && typeof n.model !== "string") err(p, words.needModel);
      if (isObj(n.images)) {
        const seen = JSON.stringify(n.state ?? {}) + JSON.stringify(n.instructions ?? "") + (typeof n.out === "string" ? JSON.stringify(schemas[n.out] ?? {}) : "");
        for (const token of Object.keys(n.images)) if (!seen.includes(token)) err(`${p}/images/${seg(token)}`, format(words.unusedImage, { token }));
      }
    }
  };
  if (doc.root === undefined) err("", words.needRoot);
  else visit(doc.root, "/root");
  return out;
}

/** The span of the nearest value the pointer or one of its parents names. */
export function spanOf(spans: Map<string, Span>, pointer: string): Span | undefined {
  for (let p = pointer; ; p = p.slice(0, p.lastIndexOf("/"))) {
    const s = spans.get(p);
    if (s) return s;
    if (!p) return undefined;
  }
}

/** The innermost node path whose span holds the offset (for "the node under the cursor"). */
export function nodeAtOffset(spans: Map<string, Span>, nodePaths: string[], offset: number): string | null {
  let best: string | null = null, size = Infinity;
  for (const p of nodePaths) {
    const s = spans.get(p);
    if (s && s.start <= offset && offset <= s.end && s.end - s.start < size) { best = p; size = s.end - s.start; }
  }
  return best;
}

/** Nodes that run an agent or code: a workflow holding one is more than a decision. */
const RUNS_MORE = new Set(["agent", "decide", "extract", "report", "artifact", "code"]);

/** Whether a workflow is a decision: it decides (a node that asks a question, nodeMeta's `decision`) and runs no agent and
 *  no code, the shape New agent's Decision makes (decisionStarter.ts). Read from the workflow itself, so an agent stays a
 *  decision only while its workflow is one, and no field is stored for it. */
export function isDecisionWorkflow(workflow: unknown): boolean {
  let decides = false;
  for (const n of workflowGraph(workflow).nodes) {
    if (RUNS_MORE.has(n.kind)) return false;
    if (nodeMeta(workflow, n.path, n as unknown as Record<string, unknown>).decision) decides = true;
  }
  return decides;
}

/** An agent's kind as the console says it: `decision` for a workflow agent whose workflow is a decision, else the server's
 *  kind (`agentic`, `workflow`). */
export const agentKindWords = (agent: { kind: string; definition: { workflow?: unknown } }): string =>
  agent.kind === "workflow" && isDecisionWorkflow(agent.definition.workflow) ? "decision" : agent.kind;

/** A workflow in a few words: its nodes, counted as the editor and the graph count them (drawnNodeCount), its decisions
 *  and who answers them. */
export function workflowShape(workflow: unknown): string {
  const g = workflowGraph(workflow);
  const metas = g.nodes.map((n) => nodeMeta(workflow, n.path, n as unknown as Record<string, unknown>));
  const decisions = metas.filter((m) => m.decision);
  const who = [...new Set(decisions.map((m) => m.provider ?? "jev"))];
  return `${nodesWord(drawnNodeCount(g))} · ${decisions.length} ${decisions.length === 1 ? "decision" : "decisions"}${who.length ? ` · ${who.join(", ")}` : ""}`;
}
