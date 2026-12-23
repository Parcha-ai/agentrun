// learned_workflow: a run of an agent that learned a workflow runs it as one tool call, on any harness. The tool is the
// run's when its pin names a learned workflow (learning.ts: one whose README sets no status, or `active`; a pending or
// retired one is never named), with no edit of the agent's definition; its description names each one and what it does,
// so the model needs no hint. A call checks the workflow again against the agent's own tools as its run has them (S1's
// checker, draftProblems, as at learn time: a call node on a tool the agent was not granted or its run resolves
// unavailable, a model node that names any tool, a code node or a shell or executor call is refused before any node
// runs, never after earlier ones spent), then runs it with the workflow DSL's runWorkflow:
//   - A model node uses the run's model for its tier or falls back to the run's default model. It opens a fresh
//     session with no tools of its own.
//   - A call node with `via: "tool"` uses the tool table's effect for a tool the agent has. Each node books paid
//     requests under its own call. When web search resolves to a provider's hosted search, it uses the run's models.
//   - a decision node (judge, pick, sift, a route by question, an ask predicate, a verify: LS-07), on a run handed its
//     decisions (`run.decisions`: its decision providers on its own keys, and the adapter loop's ledger.decisions on
//     the run's one cap), asked of the provider it names, else the run's default, held to the run's gate under that
//     provider's bare id (tool-plane.ts DECISION_PROVIDER_KEYS: allow or deny), refused only on deny; each admitted on the run's cap before it is sent, priced as a
//     workflow agent's decision is (runner/workflow-spec.ts decisionJudge), settled at what it charged, and one the cap
//     has no room for never sent, the run paused on the cap's refusal (ledger.pause). A run handed none runs no
//     decision node: the check refuses it before any node runs.
// Each model request is a request on the run's one route, so what the workflow spends is the run's cost, under its cap:
// the session's model proxy, under a side key (port-models.ts): the harness's
// own policy, provider, key and price, booked on the session's records labelled `learned_workflow`.
// On the runner the tool `nests` (HostTool.nests): each MCP node is a call of its own nested in the workflow's, asked at
// the gate as its tool, so one approval card for the call names every MCP action set to ask that it can make, with its
// arguments' shape (learnedAskShown), and the approval passes exactly those. A call a park or a crash cut off runs again
// from its start: each node answers what it answered the first time (NestedCalls.memo), each recorded MCP call from its
// record, never sent twice.
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { TSchema } from "typebox";
import { defineTool, ROOT_CONVERSATION_ID, type ToolRegistration } from "@earendil-works/pi-durable";
import { registerLabel, registerOutcome } from "./timeline/index.js";
import { LEARNED_NODES, LEARNED_NODES_MAX, type LearnedEnded, type LearnedNode, type LoopRow } from "./learned-nodes.js";
import { draftProblems, LEARNED_MAX_TURNS } from "./learn/index.js";
import { hasStaticReferenceCalls, repickLabels, repickSiteOf } from "./learn/check.js";
import { capState, REPICK_MARK, repickMarked } from "./learn/repick.js";
import { decisionsAsked, deniedDecisionWords } from "./learn/workflow-draft.js";
import { DEFAULT_DECISION_PROVIDER } from "./decisions.js";
import { DRAFT_MARK, type LearnedWorkflow, workflowLine } from "./learning.js";
import type { ModelRef } from "./model.js";
import { type Ledger, ledgerOf } from "./paid-calls.js";
import { PORT_PROVIDER } from "./port-models.js";
import { forModel } from "./result.js";
import type { Plane } from "./tool-plane.js";
import { ARGS_PREVIEW_BYTES, deniedText, type SettingFrom } from "./tool-gate.js";
import type { DenyFrom } from "./refusal-words.js";
import { allows, CALL_TOOLS, learnedDraftTools, toolOf, workflowTools } from "./tools.js";
import { mcpValue } from "./mcp-value.js";
import { isMcpName } from "./tool-names.js";
import type { Complete } from "./llm.js";
import type { SearchOn } from "./web-search.js";
import type { Workspace } from "./workspace/workspace.js";
import { canonicalArgs } from "./approval-card.js";
import { isObject } from "./validate.js";
import { type DecisionProvider, type WorkflowNode, getPath, inspectWorkflow, MAP_LIMITS, placeholdersOf, placeholderValue } from "@parcha/agentrun-dsl";
import type { JsonValue, NestedCalls, Refusal } from "@parcha/agentrun-kernel";
import type { RunDecisions } from "@parcha/agentrun-kernel/kernel/cap";
import { workflowNodes } from "./model.js";
import { type ReplayCalls, SKIPPED_WRITE, toolClassOf, toolWord, unmarkedWords } from "./learn/replay-calls.js";
import { builtInEffect } from "./read-tools.js";
import { WORKFLOW_FIRST_CALL, workflowDigest } from "./runner/workflow-first.js";

/** What a learned_workflow call's approval card says of its MCP actions' arguments: a `{name}` in one is filled in as
 *  the workflow runs. */
export const LEARNED_MCP_ARGUMENTS = "each {name} is filled in while the workflow runs, from its input or an earlier step";

/** An MCP action of a learned workflow: a call node's tool (`mcp:<server>/<tool>`) and its arguments as the workflow
 *  writes them (their shape: values, and the `{name}`s filled in as it runs). */
export type LearnedAction = { readonly tool: string; readonly args: unknown };

/** The most bytes of the card its MCP fields may take: the card's preview is cut at ARGS_PREVIEW_BYTES (2 KB), and its
 *  braces and the call's name follow them. */
const LEARNED_ASK_CARD_BYTES = ARGS_PREVIEW_BYTES - 128;

/** What a learned_workflow call's card shows of the MCP actions set to ask that the workflow can call: how their
 *  arguments are filled in, then each action with its arguments' shape, as many as the card's preview shows whole
 *  (LEARNED_ASK_CARD_BYTES). The card leads with these (the call's own input after them), so they are never cut behind a
 *  long input. An action past the bound is not named, so its call asks on its own as it runs, never approved unseen; and
 *  since an action shown can match one of the same tool that is not (learnedCardCovers: a `{name}` takes any value), a tool
 *  with any action past the bound is not named at all. */
export function learnedAskShown(asks: readonly LearnedAction[]): Record<string, unknown> {
  const shown: LearnedAction[] = [];
  for (const action of asks) {
    if (Buffer.byteLength(JSON.stringify({ mcp_arguments: LEARNED_MCP_ARGUMENTS, mcp_calls: [...shown, action] }), "utf8") > LEARNED_ASK_CARD_BYTES) break;
    shown.push(action);
  }
  const cut = new Set(asks.slice(shown.length).map((action) => action.tool));
  return { mcp_arguments: LEARNED_MCP_ARGUMENTS, mcp_calls: shown.filter((action) => !cut.has(action.tool)) };
}

/** The fields of a learned_workflow call's card that only the gate writes (learnedAskShown): one of the same name in the
 *  call's input, which the model wrote, is never shown on its card. */
export const LEARNED_CARD_FIELDS: ReadonlySet<string> = new Set(["mcp_arguments", "mcp_calls"]);

/** The MCP actions an approval card names (learnedAskShown's `mcp_calls`); none for a card that named none. */
const cardActions = (card: unknown): LearnedAction[] => {
  const named = card && typeof card === "object" ? (card as { mcp_calls?: unknown }).mcp_calls : undefined;
  return Array.isArray(named) ? named.filter((one): one is LearnedAction => !!one && typeof one === "object" && typeof one.tool === "string") : [];
};

/** The MCP tools an approval card names: what the card is about (whether any is destructive), never what it approves
 *  (learnedCardCovers). */
export const learnedCardTools = (card: unknown): ReadonlySet<string> => new Set(cardActions(card).map((one) => one.tool));

/** Whether `text` is `template` with each of its `{name}`s filled in: the words around them as written, in order. */
const filledFrom = (template: string, text: string): boolean => {
  const fixed: string[] = [];
  let rest = template;
  for (const { path } of placeholdersOf(template)) {
    const at = rest.indexOf(`{${path}}`);
    fixed.push(rest.slice(0, at));
    rest = rest.slice(at + path.length + 2);
  }
  if (fixed.length === 0) return text === template;
  const [first, ...between] = fixed as [string, ...string[]];
  if (!text.startsWith(first)) return false;
  let from = first.length;
  for (const words of between) {
    const at = text.indexOf(words, from);
    if (at < 0) return false;
    from = at + words.length;
  }
  return text.length - rest.length >= from && text.endsWith(rest);
};

/** Whether `value` is what the workflow's argument `shape` can fill in to (the engine's interpolateValue): a string that
 *  is one `{name}` is any value, one with `{name}`s among its words is those words with them filled in, and everything
 *  else, an object's keys and a list's length included, is as written. */
const fillsShape = (shape: unknown, value: unknown): boolean => {
  if (typeof shape === "string") {
    const [only] = placeholdersOf(shape);
    if (only && shape === `{${only.path}${only.optional ? "?" : ""}}`) return true;
    return typeof value === "string" && filledFrom(shape, value);
  }
  if (Array.isArray(shape)) return Array.isArray(value) && value.length === shape.length && shape.every((one, at) => fillsShape(one, value[at]));
  if (shape && typeof shape === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const keys = Object.keys(shape);
    return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key) && fillsShape((shape as Record<string, unknown>)[key], (value as Record<string, unknown>)[key]));
  }
  return shape === value;
};

/** Whether the card a person approved covers a call of `tool` with `args` nested in the approved one: it names an action
 *  of that tool whose arguments' shape the call's fill in (fillsShape). Any other call, one of a tool the card names with
 *  other arguments included, asks on its own. The runner also supplies the exact template of the named step. */
export const learnedCardCovers = (card: unknown, tool: string, args: unknown, template?: unknown): boolean =>
  cardActions(card).some((one) => one.tool === tool && one.args !== undefined
    && (template === undefined || canonicalArgs(one.args) === canonicalArgs(template)) && fillsShape(one.args, args ?? {}));

/** Only a whole placeholder can carry a list into a composed workflow's map. */
function childInput(value: unknown, state: Record<string, unknown>): unknown {
  if (Array.isArray(value)) return value.map((one) => childInput(one, state));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, childInput(v, state)]));
  if (typeof value !== "string") return value;
  const [one] = placeholdersOf(value);
  return one && value === `{${one.path}${one.optional ? "?" : ""}}` ? placeholderValue(state, one.path) : value;
}

/** Check the key runLearned would issue for this step. Inspection gives the static paths. A child workflow
 *  prefixes the label, and maps and loops insert an index before /body. Never run a node to recover a list. */
export function learnedStepApproved(flows: readonly LearnedWorkflow[], card: unknown, key: string, tool: string, args: unknown): boolean {
  if (!isObject(card) || !isObject(card.input) || !isMcpName(tool)) return false;
  const flow = flows.find((one) => one.name === card.name);
  if (!flow) return false;
  const doc = JSON.parse(flow.workflow);
  const inspection = inspectWorkflow(doc);
  const nodes = workflowNodes(doc, inspection) as WorkflowNode[];
  const byPath = new Map(inspection.nodes.map((entry, i) => [entry.path, { ...entry, node: nodes[i]! }]));
  for (const step of byPath.values()) {
    const call = step.node;
    if (call.node !== "call" || call.via !== "tool" || call.tool !== tool) continue;
    if (!learnedCardCovers(card, tool, args, call.args ?? {})) continue;
    const parents: (typeof step)[] = [];
    for (let p = step.parent; p;) {
      const parent = byPath.get(p)!;
      if (parent.kind === "workflow" || parent.kind === "map" || parent.kind === "loop") parents.unshift(parent);
      p = parent.parent;
    }
    const label = parents.filter((p) => p.kind === "workflow").map((p) => p.label).concat(call.label).join("/");
    // Only retries and polls issue numbered keys at the same location.
    const checks = call.poll ? Math.ceil(call.poll.deadline_s / call.poll.interval_s) : 1;
    const attempts = checks * (call.retry?.attempts ?? 1);
    // Bound the search even for nested maps over the same list.
    let remaining = MAP_LIMITS.items;
    function matches(depth: number, path: string, state: Record<string, unknown>, item?: { index: number }): boolean {
      const parent = parents[depth];
      const here = path + (parent ?? step).path.slice(parents[depth - 1]?.path.length ?? 0);
      if (!parent) {
        const base = nestedKey(label, here, item);
        if (key === base) return true;
        const n = Number(key.slice(base.length + 1));
        return Number.isSafeInteger(n) && n > 0 && n < attempts && key === `${base}-${n}`;
      }
      const { node } = parent;
      if (node.node === "workflow") return matches(depth + 1, here, childInput(node.input, state) as Record<string, unknown>, item);
      if (node.node === "loop") {
        for (let i = 0; i < node.maxIters && remaining-- > 0; i++) {
          if (matches(depth + 1, `${here}/iterations/${i}`, state, item)) return true;
        }
      }
      if (node.node === "map") {
        const items = getPath(state, node.itemsPath);
        if (!Array.isArray(items) || items.length > MAP_LIMITS.items) return false;
        for (let i = 0; i < items.length && remaining-- > 0; i++) {
          const next = parents[depth + 1] ? { ...state, item: items[i], item_index: i } : state;
          if (matches(depth + 1, `${here}/items/${i}`, next, { index: i })) return true;
        }
      }
      return false;
    }
    if (matches(0, "", card.input)) return true;
  }
  return false;
}

/** The MCP actions a learned workflow's call nodes name (`via: "tool"`, `tool: "mcp:<server>/<tool>"`), each with its
 *  arguments as written, once per distinct pair; none for one that does not read. The run's gate asks about them before
 *  the workflow's call runs (adapter-run-spec.ts). */
export async function learnedMcpCalls(workflow: string): Promise<LearnedAction[]> {
  try {
    const doc = JSON.parse(workflow);
    const seen = new Map<string, LearnedAction>();
    for (const node of workflowNodes(doc, inspectWorkflow(doc))) {
      if (node.node !== "call" || node.via !== "tool" || typeof node.tool !== "string" || !isMcpName(node.tool)) continue;
      const action = { tool: node.tool, args: node.args ?? {} };
      seen.set(JSON.stringify(action), action);
    }
    return [...seen.values()];
  } catch {
    return [];
  }
}

export const LEARNED_WORKFLOW_TOOL = "learned_workflow";

/** The most of a learned workflow's output its result line shows, and the longest value it shows as written. */
const LINE_MAX = 120;
const VALUE_MAX = 60;

/** One line of a learned workflow's output for its row: an object's fields as `name value`, and a text output (learnedOutput
 *  hands one back as it is, #2412) its lines, each value or line whole or, when longer than VALUE_MAX, only as its size,
 *  and whole ones only until LINE_MAX. Nothing is ever cut inside a value or a line: the timeline redacts the line as it
 *  says it (its summary's words), and its redactor matches a held value only whole, so a cut one could leave a prefix it
 *  would not find. Newlines are flattened, so the one line it keeps holds every part. An output already cut for the
 *  model (learnedText) says so. */
export function outputLine(text: string): string | undefined {
  const clipped = /\n\[the workflow's output is cut at (\d+) of (\d+) characters\]$/.exec(text);
  if (clipped) return `its output is long, cut at ${clipped[1]} of ${clipped[2]} characters`;
  const said = (value: unknown): string => {
    const flat = (typeof value === "string" ? value : JSON.stringify(value) ?? String(value)).replace(/\s+/g, " ").trim();
    return flat.length > VALUE_MAX ? `(${flat.length} characters)` : flat;
  };
  /** `parts` whole, joined by `by`, until LINE_MAX: then an ellipsis. */
  const joined = (parts: readonly string[], by: string): string | undefined => {
    const kept: string[] = [];
    let length = 0;
    for (const part of parts) {
      if (kept.length && length + by.length + part.length > LINE_MAX) {
        kept.push("…");
        break;
      }
      kept.push(part);
      length += (kept.length > 1 ? by.length : 0) + part.length;
    }
    return kept.length ? kept.join(by) : undefined;
  };
  let output: unknown;
  try {
    output = JSON.parse(text);
  } catch {
    // Text, as it is: its lines that hold words.
    return joined(text.split("\n").filter((line) => line.trim()).map(said), " / ");
  }
  if (!output || typeof output !== "object" || Array.isArray(output)) return said(output);
  return joined(Object.entries(output as Record<string, unknown>).map(([key, value]) => `${key} ${said(value)}`), ", ");
}

// The timeline's words for a learned workflow's call: the workflow it ran (its name), and, once it returns, its output.
registerLabel(LEARNED_WORKFLOW_TOOL, (a) => (typeof a.name === "string" && a.name ? `Ran the learned workflow ${a.name}` : "Ran a learned workflow"), undefined, { name: "Run a learned workflow" });
registerOutcome(LEARNED_WORKFLOW_TOOL, (result) => {
  const line = outputLine(result.text);
  return line === undefined ? undefined : { failed: false, text: line };
});

/** Model nodes use the run's metered models on pi and the session's model port on other harnesses. */
type RunModels = {
  getModel(provider: string, id: string): unknown;
  getModels(): readonly unknown[];
  completeSimple(model: never, context: never, options?: never): Promise<unknown>;
};

export type LearnedWorkflowRun = {
  operatorSystem?: string | undefined;
  /** The run's learned workflows (learning.ts chooseWorkflows): those its claim's seed lay chose
   *  (runner/learning-seed.ts). */
  workflows: readonly LearnedWorkflow[];
  /** The tools the agent's revision grants: a workflow's call node may name only those a call node runs here
   *  (tools.ts learnedWorkflowTools), and of those, none `plane` resolves unavailable. */
  granted: readonly string[];
  /** The run's plane (tool-plane.ts planeOf), as its harness and its tools read it. */
  plane?: Plane;
  env: NodeJS.ProcessEnv;
  redact: (text: string) => string;
  work: string;
  models: RunModels;
  /** The run's model a model node of `tier` runs on: the tier's, else the run's own. */
  modelOf(tier: string | undefined): ModelRef | undefined;
  /** The session's model as a person reads it, the id the run's route names it by: what a node's trace says it ran on
   *  (its `model`) when modelOf answers with the session's own port (PORT_PROVIDER), whose model id names no model. A
   *  ref of another provider (a tier's own model) is named by its model id. */
  modelName?(tier: string | undefined): string | undefined;
  /** The `llm` tool's completion, for a call node that names it. */
  complete?: Complete;
  /** The run's models a call node's native web_search goes through (EffectRun.search): on the runner, the session's
   *  port. */
  search?: SearchOn;
  /** The run's gate's permission of a tool now (tool-gate.ts RunGate policy): a call node's tool set to ask or deny is
   *  refused before any node runs, and asked again as each call node runs, a composed workflow's inner ones too, so one
   *  set to either since the call began is refused there, never run. Required: a learned workflow never runs a tool
   *  on a default of allow (#2153). */
  policy: (tool: string) => string;
  /** Where the gate's permission of a tool was set (tool-gate.ts RunGate denyFrom), so a refusal names it: this agent's
   *  settings or this server's. */
  denyFrom: (tool: string) => SettingFrom;
  /** Reads the gate's settings again (a runner's are in its store, read anew at each of its gate's decisions), awaited as
   *  each call node runs, before `policy` is asked: a tool set to deny since the call began is then refused. None: the
   *  gate reads its settings live (main's process). */
  refresh?: () => Promise<void>;
  /** Why a call node of `tool` with the arguments the workflow resolved is refused for a filed folder (tool-gate.ts
   *  RunGate.filedRefused: a path in the folder an MCP tool's file setting files its answers in), asked as each call node
   *  runs, after `policy`; undefined when it is not. None: no folder is filed for the run (main's process). */
  filed?: (tool: string, args: unknown) => string | undefined;
  /** Why a call node of `tool` with the arguments the workflow resolved is refused for a tool quota of the run's that
   *  covers it (adapter-run-spec.ts RunPermissions.quota: a node neither counts calls nor waits for a person), asked as
   *  each call node runs, after a deny; undefined when none covers it. None: the run keeps no tool quotas. */
  quota?: (tool: string, args: unknown) => string | undefined;
  /** The run's own Workspace (on the runner: its local folder in Mode 1, its folder on the run's disk in Mode 2), which
   *  a decision node's images are read through. Absent: the local folder at `work`. */
  workspace?: Workspace;
  /** The run's decisions (LS-07): its decision providers (decisions.ts decisionProvidersIn over the run's keys) and the
   *  one a node that names none is asked of; `book`, the run's decisions on its one cap (the adapter loop's
   *  ledger.decisions: DECISION_SESSION); `pause`, the run's pause on a refusal of that cap (ledger.pause), so its next
   *  request is refused in the cap's words and the run parks there. None: a decision node is refused before any node
   *  runs. */
  decisions?: {
    readonly providers: { readonly providers: Readonly<Record<string, DecisionProvider>>; readonly default: string };
    readonly book: RunDecisions;
    readonly pause?: (refusal: Refusal) => Promise<void>;
  };
  /** The run's MCP tools: each catalog name (`mcp:<server>/<tool>`) the claim's pin holds, which its revision grants, to
   *  the name the session's tools hold it by. A call node may name one of these; it runs as a call nested in the
   *  workflow's (`nestedOf`). */
  mcpTools?: ReadonlyMap<string, string>;
  /** A pinned MCP tool's annotations as the run's own pin holds them (ClaimMcp.annotationsOf), by catalog name: what its
   *  call node is classed read or write by (toolClassOf). None: every MCP node is a write. */
  mcpAnnotations?: (tool: string) => Readonly<Record<string, unknown>> | undefined;
  /** The session's tools as calls nested in the learned_workflow call of this id (NestedCalls, the harness's for a tool
   *  that `nests`): an MCP node runs as one, asked at the gate as its own tool with the arguments the workflow resolved
   *  (its deny, its argument pins, its ask: one the approved card named passes, any other parks for a person), recorded
   *  and booked on the run's one ledger as its own call. None: an MCP node is never sent. */
  nestedOf?: (callId: string) => NestedCalls | undefined;
  /** A replay run's (runner/promotion.ts): its call nodes go through the replay's rules (learn/replay-calls.ts: a read
   *  live through a cache seeded from the graded run's recorded calls, a write only ever answered from that recording),
   *  and a write the recording does not have stops the workflow there, skipped. Absent: every call node runs live. */
  replay?: ReplayCalls;
};

/** The most characters of a learned workflow's output its answer holds, monid's bound (monid.ts CLIP): within the
 *  host's result bound, which each CLI is told to pass whole (host-bounds.test). */
export const LEARNED_CLIP = 60_000;

/** `text`, a learned workflow's output as its tool hands it back (learnedOutput), cut at LEARNED_CLIP characters (never inside a surrogate pair), saying
 *  so. */
export function learnedText(text: string): string {
  if (text.length <= LEARNED_CLIP) return text;
  const end = /[\uD800-\uDBFF]/.test(text[LEARNED_CLIP - 1] ?? "") ? LEARNED_CLIP - 1 : LEARNED_CLIP;
  return `${text.slice(0, end)}\n[the workflow's output is cut at ${end} of ${text.length} characters]`;
}

/** What a learned workflow's model node is refused with when it names a tool: it runs in a session of its own here.
 *  The check before the run refuses such a workflow first (draftProblems); this one holds should it not. */
export const NODE_TOOLS_REFUSED = "a learned workflow's model node runs without tools here";
/** What a re-pick's pass over the pages is refused with, unsent, when its state cannot fit learning.repick_max_chars. */
export const REPICK_STATE_REFUSED = "a quote re-pick's pass over the pages is not sent past its cap";

/** The tool's description, sent with every model request of the run, so it holds what a model needs to call it right and
 *  no more: one line of what the tool does (one call, by name, a JSON input with the listed fields, `*` marking a required
 *  one; what it answers: a text output as it is, to reply with unchanged, since a model handed it otherwise writes its own
 *  reply around it and a format the workflow's last node wrote is lost, #2412), then each workflow on a line of its own
 *  (workflowLine): its name, its input's fields and the line its README says what it does with. With an unchecked draft
 *  among them (LearnedWorkflow.draft, its line marked DRAFT_MARK), one more line says what that means (DRAFT_WORDS);
 *  with none, the description is as it was before drafts were offered, byte for byte. */
export const learnedWorkflowDescription = (workflows: readonly LearnedWorkflow[]): string =>
  [
    "Runs a learned workflow in one call, by name, on a JSON input: fields below (* required). Text output: reply with it unchanged. Else JSON, or why it did not run.",
    ...(workflows.some((flow) => flow.draft) ? [DRAFT_WORDS] : []),
    ...workflows.map(workflowLine),
  ].join("\n");

/** What the learned_workflow tool's description tells the model of a workflow marked as an unchecked draft. */
export const DRAFT_WORDS = `A workflow marked ${DRAFT_MARK} was learned from your earlier runs and not yet checked against your own answers: check its output against the job and your instructions before you use it, and where it is wrong or misses something, do the job yourself.`;

/** A learned workflow's output as its tool hands it back: its text when it is text, a string or an object of one string
 *  field (a node's record of one field, as a last node that writes the answer gives it), so the lines its last node wrote
 *  reach the model as lines; else JSON. */
export function learnedOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const values = Object.values(output);
    if (values.length === 1 && typeof values[0] === "string") return values[0];
  }
  return JSON.stringify(output ?? null);
}

/** One model request as a pi-ai event stream, sent through `models.completeSimple` as the run's own request, under its
 *  cap: booked by the session's proxy, labelled by the side key it goes under. */
async function sideStream(models: RunModels, model: unknown, context: object, options: object | undefined) {
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const stream = createAssistantMessageEventStream();
  void (async () => {
    try {
      const message = (await models.completeSimple(model as never, context as never, options as never)) as { stopReason?: string; errorMessage?: string };
      if (message.stopReason === "error" || message.stopReason === "aborted") stream.push({ type: "error", reason: message.stopReason, error: message } as never);
      else stream.push({ type: "done", reason: message.stopReason, message } as never);
      stream.end(message as never);
    } catch (error) {
      const failed = { role: "assistant", content: [], stopReason: "error", errorMessage: String((error as Error)?.message ?? error), timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      stream.push({ type: "error", reason: "error", error: failed } as never);
      stream.end(failed as never);
    }
  })();
  return stream;
}

/** The most of a state's fields a handback names, and the longest value it shows whole: a longer one is named by its
 *  size, never cut mid-value, so the run's redactor still finds a held value in what it shows. */
const HANDBACK_FIELDS = 20;
const HANDBACK_VALUE = 2_000;

/** The steps a learned workflow ran, as one line after its words: each node's label, kind and status. */
const stepsLine = (nodes: readonly LearnedNode[]): string =>
  nodes.length ? `\nIts steps: ${nodes.map(({ label, kind, status }) => `${label} (${kind}) ${status}`).join("; ")}.` : "";

/** What a learned workflow that escalated says to whoever takes the job on: the step that handed it back and its own
 *  words for why, the steps it ran, and what it had found (its state's top-level fields, each whole or named by its
 *  size). An escalate is a handback, never a failure of the run: the agent finishes the job from here. */
export function handedBackText(name: string, escalation: { kind: string; stage: string; summary: string; label?: string }, state: Record<string, unknown>, nodes: readonly LearnedNode[]): string {
  const at = escalation.label ? ` at its step "${escalation.label}"` : "";
  const why = escalation.summary?.trim() || escalation.kind;
  const fields = Object.entries(state ?? {}).filter(([key]) => !key.startsWith("$")).slice(0, HANDBACK_FIELDS).map(([key, value]) => {
    const text = typeof value === "string" ? value : JSON.stringify(value) ?? "null";
    return `- ${key}: ${text.length > HANDBACK_VALUE ? `(${text.length} characters)` : text}`;
  });
  return [`The learned workflow ${name} handed the job back${at}: ${why}${stepsLine(nodes)}`, ...(fields.length ? ["What it had:", ...fields] : [])].join("\n");
}

/** The run's `learned_workflow` tool over `run.workflows`. */
export function learnedWorkflowTool(run: LearnedWorkflowRun): ToolRegistration {
  const names = run.workflows.map(({ name }) => name);
  return defineTool({
    name: LEARNED_WORKFLOW_TOOL,
    description: learnedWorkflowDescription(run.workflows),
    // Registered by itself, never run again after a crash (pi-durable's "unsafe"). On the runner its HostTool nests
    // (adapter-run-spec.ts learnedWorkflowHostTool), and runs again whole, each node answered as it was the first time.
    replay: "unsafe",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["name", "input"],
      properties: {
        // No words of their own: the description says what each is, and the parameters go with every request too.
        name: { type: "string", enum: names },
        input: { type: "object" },
      },
    } as unknown as TSchema,
    execute: async (args, api, context) => {
      const { name, input } = (args ?? {}) as { name?: unknown; input?: unknown };
      const flow = run.workflows.find((workflow) => workflow.name === name);
      if (!flow) return forModel(`No learned workflow of this agent is named ${JSON.stringify(name)}. Its workflows: ${names.join(", ")}.`, { isError: true });
      const ledger = ledgerOf(api.callId);
      // Which of its nodes ran, kept beside the call in the run's journal (LEARNED_NODES), for its timeline row; a trace
      // that can't be kept never fails the call. A call stopped part way keeps the nodes that ended before it stopped,
      // written outside the stopped call's context, and still ends as a stop.
      const trace: LearnedNode[] = [];
      // Every loop's exit (`loops`, uncapped too: a quote re-pick is a loop's second pass, which the run's metrics count).
      const loops: LoopRow[] = [];
      // A replay's write the recording did not have (learn/replay-calls.ts) rides on the same entry, ran a node or not; so
      // does how the workflow ended (`ended`, LearnedEnded), the one thing a replay's outcome reads (workflow-first.ts
      // pathMetrics). The entry is the call's record whatever ran (runner/workflow-calls.ts workflowCallsOf): its
      // workflow's digest, who called it (the platform's call before the agent's first turn, WORKFLOW_FIRST_CALL, or the
      // agent's own), so a refusal before any node is one call too (`refused`: it ran nothing, and the money rule counts
      // it on no side), and a call stopped part way one with no `ended`. An unchecked draft's call says so (`draft`): a run
      // it answered alone still counts as the agent's own (learn/compile.ts agentRun).
      const record = { call: ledger.call, workflow: flow.name, digest: workflowDigest(flow), caller: ledger.call === WORKFLOW_FIRST_CALL ? "platform" : "agent", ...(flow.draft ? { draft: true } : {}) };
      const keep = (signal: Context, ended?: LearnedEnded, refused?: true) => {
        const skipped = run.replay?.skipped;
        return api.commit(async (tx) => void (await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: LEARNED_NODES, data: { ...record, nodes: trace, ...(loops.length ? { loops } : {}), ...(skipped ? { replay_skipped: skipped } : {}), ...(ended ? { ended } : {}), ...(refused ? { refused } : {}) } as never })), signal).catch(() => undefined);
      };
      let said: Awaited<ReturnType<typeof runLearned>>;
      try {
        said = await runLearned(run, flow, input, context?.abortSignal, ledger, trace, run.nestedOf?.(api.callId), loops);
      } catch (error) {
        await keep(BACKGROUND_CONTEXT);
        throw error;
      }
      await keep(context, said.ended, said.refused);
      return forModel(said.text, { isError: said.isError });
    },
  });
}

/** `flow` run on `input` for `run`: its output as its tool hands it back (learnedOutput), or why it did not run, and each of its nodes that ran (at most
 *  LEARNED_NODES_MAX), none for one refused before any node ran (`refused`). Never throws, but on an abort. `ledger`: the tool call's,
 *  which each call node's paid requests are booked under, as a call of its own within it. `nodes`: where each node is
 *  added as it ends, the caller's to keep when the call is aborted (and so throws) part way. `nested`: the session's tools as calls nested in this one, which its MCP nodes run as; and the values its first run
 *  fixed (`memo`), so a rerun of the call (after a park, a crash) goes on from what its model, decision and call nodes
 *  answered then, its MCP calls with the arguments they were asked and approved with, each recorded one answered from its
 *  record, never sent twice. `loops`: where each loop's exit is added (LoopRow), never capped. */
/** A learned workflow's runCode: it runs no code node. Its draft check (draftProblems, executable_node) refuses a workflow
 *  with one before any node runs; this is the wall behind it, so a code node that got past that check fails at its step,
 *  its code never compiled or called (with runCode present, the DSL validates with executeCode false). */
const learnedRunsNoCode = async (node: { readonly label: string }): Promise<never> => {
  throw new Error(`a learned workflow runs no code node, so its step "${node.label}" did not run`);
};

/** Defense-in-depth character ceiling on an off-fast-tier node's serialized state when the workflow includes a static
 *  reference call (check.ts hasStaticReferenceCalls): normal reference tables (~10–25 KB) pass untouched; a runaway
 *  static payload is bounded via capState rather than blowing up strong-tier tokens. */
export const STATIC_REF_STATE_MAX_CHARS = 64_000;
const STATIC_REF_STATE_REFUSED = "learned workflow node state past static reference ceiling";

export async function runLearned(run: LearnedWorkflowRun, flow: LearnedWorkflow, input: unknown, signal?: AbortSignal, ledger?: Ledger, nodes: LearnedNode[] = [], nested?: NestedCalls, loops: LoopRow[] = []): Promise<{ text: string; isError: boolean; nodes: LearnedNode[]; ended: LearnedEnded; refused?: true }> {
  const refuse = (why: string) => ({ text: `The learned workflow ${flow.name} was not run: ${why}`, isError: true, nodes, ended: "failed" as const, refused: true as const });
  if (!input || typeof input !== "object" || Array.isArray(input)) return refuse("its input must be a JSON object");
  const dsl = await import("@parcha/agentrun-dsl");
  // Checked again at the call, against the agent's own tools as its run has them, before any node runs: what merged under
  // another revision may name one it has no more.
  // The tools the gate allows now; one set to ask or deny is refused in the words a workflow revision's call node is.
  // A run handed no gate (a caller past the types) runs nothing: a tool is never allowed for want of a policy.
  if (typeof run.policy !== "function" || typeof run.denyFrom !== "function") return refuse("its run gave no tool policy for its call nodes");
  const { tools, gated, deniedBy } = learnedDraftTools(run.granted, run.policy, run.plane, run.denyFrom);
  // The run's MCP tools, held to the same gate: one set to deny is refused in its words before any node runs; one set to
  // allow or ask may be named, each call of it asked at the gate as it runs (a call nested in this one): one set to ask
  // that the call's approved card named passes, any other waits for a person. One the run's pin does not hold is no tool
  // of the run at all.
  for (const name of run.mcpTools?.keys() ?? []) {
    const setting = run.policy(name);
    if (setting === "allow" || setting === "ask") tools.push(name);
    else {
      gated[name] = setting;
      if (setting === "deny") deniedBy[name] = run.denyFrom(name) as DenyFrom;
    }
  }
  const problems = draftProblems(dsl, flow.workflow, tools, gated, deniedBy, decisionsOf(run, dsl, flow.workflow));
  if (problems.length) return refuse(problems.map(({ detail }) => detail).join("; "));
  const doc = JSON.parse(flow.workflow);
  // Its quote re-pick loops (check.ts repickLabels): their exits are the run's re-picks (LoopRow `repick`).
  const repickAt = repickLabels(doc);
  // The re-pick's pass over the run's pages (learning.repick, learn/repick.ts), by its label as the run gives it, with the
  // most characters of state it sends: its prompt state is cut to that (capState), its longest strings first; the
  // workflow's state, which the quote check after it reads, stays whole.
  const pages = repickMarked(repickSiteOf(doc));
  const staticRefCap = hasStaticReferenceCalls(doc) ? STATIC_REF_STATE_MAX_CHARS : undefined;
  // The marker's key is the host's: an input holding it would pick the re-pick's pass (or fail its route), whatever the
  // input's schema says of it, so such an input is refused before anything runs.
  if (pages && Object.hasOwn(input as object, REPICK_MARK)) return refuse(`its input holds "${REPICK_MARK}", the key its quote re-pick keeps its pass under`);
  // What a node answered the first time this call ran it, in every rerun of the call (`nested.memo`, by `key`): a rerun
  // after a park or a crash goes on from the same answers, so its MCP calls are asked with the arguments a person saw,
  // and never does a node's work again: `work` is called only while no answer is recorded, so a model's request or a paid
  // decision is made and booked once. A throw of `work` (a cap's refusal, a stop) records nothing: the next run calls it
  // again. Kept boxed, so an answer of undefined is recorded too. Run with no nested calls (main's process, a test's
  // registration), a node's answer is its own.
  // A node the DSL runs again at the same place (each check of a poll, each attempt of a retry) gets a key of its own for
  // each answer recorded there: the key itself, then `-1`, `-2`. The count moves only once an answer is recorded
  // (`answered`), so an attempt that recorded nothing (a throw of `fixed`'s work) leaves its key to the next attempt, and
  // a rerun, reading the same answers in the same order, reaches the same keys. Only one node runs at one place, so no
  // other node's runs move the count.
  // A read call node's attempt cut before it answered (`signal`, given for a READ_TOOLS call only: its deadline, a
  // sibling's failure, the call's stop) records nothing and moves no count, whatever it answers after: a read cut at its
  // deadline is retried at the same key while the cut attempt may still be running, and the retry's answer is the one
  // recorded, and the one a rerun reads. Every other node (a model node, a decision, any write) records what it answered
  // whenever it answers: its work was done and paid for, so a rerun never does it again, and a write that landed is
  // never reported as one that did not.
  const seen = new Map<string, number>();
  const at = (key: string): string => (seen.get(key) ? `${key}-${seen.get(key)}` : key);
  const answered = (key: string): void => void seen.set(key, (seen.get(key) ?? 0) + 1);
  const cut = (signal: AbortSignal | undefined): void => {
    if (signal?.aborted) throw signal.reason ?? new Error("The operation was aborted");
  };
  const fixed = async <T>(key: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!nested) return work();
    const box = (await nested.memo(at(key), async () => {
      const value = await work();
      cut(signal);
      return JSON.parse(JSON.stringify({ value })) as JsonValue;
    })) as { value?: T };
    cut(signal);
    answered(key);
    return box.value as T;
  };
  const judged = run.decisions ? await learnedJudge(run, run.decisions) : undefined;
  const runJudge = judged && nested
    ? (async (params: Parameters<typeof judged>[0]) => {
        const at = params as { label?: string; executionPath?: string; item?: { index: number }; decisionId?: string };
        return fixed(`judge:${at.decisionId ?? nestedKey(String(at.label ?? ""), at.executionPath, at.item)}`, () => judged(params));
      }) as typeof judged
    : judged;
  // The host runner loads @earendil-works/pi-coding-agent and pi-agent-core, serve's own dependencies (package.json).
  const { createPiHostRunner } = await import("./workflow/host-session.js");
  const runners = new Map<string, NonNullable<Parameters<typeof dsl.runWorkflow>[2]["runNode"]>>();
  const runnerFor = async (tier: string | undefined) => {
    const known = runners.get(tier ?? "default");
    if (known) return known;
    const ref = run.modelOf(tier);
    if (!ref) throw new Error("the run has no model for its model nodes");
    const model = run.models.getModel(ref.provider, ref.modelId);
    if (!model) throw new Error(`the model ${ref.provider}/${ref.modelId} is not known here`);
    const registry = { getAll: () => run.models.getModels() as never, streamSimple: (m: unknown, ctx: object, options?: object) => sideStream(run.models, m, ctx, options) as never };
    const runner = createPiHostRunner(
      { cwd: run.work, model: model as never, modelRegistry: registry as never },
      { tools: [], maxTurns: LEARNED_MAX_TURNS, ...(tier === "fast" ? { thinkingLevel: "low" } : {}) },
    );
    runners.set(tier ?? "default", runner);
    return runner;
  };
  // Each model node's model and tier by its execution path, as it runs: its node.end (the same path) puts them on its
  // trace. Never by its label, which a workflow may repeat. Only a model node runs here: a call node never has one.
  const ranOn = new Map<string, { model: string; tier?: string }>();
  const runNode = async (request: Parameters<NonNullable<Parameters<typeof dsl.runWorkflow>[2]["runNode"]>>[0]) => {
    if (request.tools?.length) throw new Error(`${NODE_TOOLS_REFUSED}: its node "${request.label}" names ${request.tools.join(", ")}`);
    const tier = typeof request.tier === "string" ? request.tier : undefined;
    const ref = run.modelOf(tier);
    const model = !ref ? undefined : ref.provider === PORT_PROVIDER ? (run.modelName?.(tier) ?? undefined) : ref.modelId;
    if (model && typeof request.executionPath === "string") ranOn.set(request.executionPath, { model, ...(tier ? { tier } : {}) });
    const isRepickClone = request.label === pages?.label;
    const cap = isRepickClone ? pages!.cap : tier !== "fast" ? staticRefCap : undefined;
    const user = cap === undefined ? request.user : capState(request.user, cap);
    // A state past the cap with every string cut to nothing is never sent: the node fails and hands back cleanly.
    if (user === undefined) throw new Error(isRepickClone
      ? `${REPICK_STATE_REFUSED}: its node "${request.label}" holds more than learning.repick_max_chars (${cap}) characters of state with every string cut`
      : `${STATIC_REF_STATE_REFUSED}: its node "${request.label}" holds more than ${cap} characters of state with every string cut`);
    const system = run.operatorSystem ? [run.operatorSystem, ...request.system] : request.system;
    const sent = { ...request, user, system };
    // Its own signal, which the DSL ties to the call's (a sibling's failure, a deadline, the call's stop).
    return fixed(`node:${nestedKey(request.label, request.executionPath, request.item)}`, async () => (await runnerFor(request.tier as string | undefined))(sent));
  };
  type EffectRequest = { node: { label: string; via: string; tool?: string }; input: Record<string, unknown>; signal: AbortSignal; attempt?: number; executionPath?: string; item?: { index: number } };
  // Each MCP node's last attempt's record key, by its node key, in this run: a retry marks the attempt it follows.
  const lastAttempt = new Map<string, string>();
  // A cut mark's writes, one at a time per mark: an attempt and its retry may both write one, and a harness's memo
  // refuses a second write of a key while the first is still being written (the kernel's drive, an effect per key).
  const marking = new Map<string, Promise<unknown>>();
  const mark = (key: string, value: boolean | (() => boolean)): Promise<boolean> => {
    const next = (marking.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => nested!.memo<boolean>(key, value));
    marking.set(key, next);
    return next;
  };
  const liveEffect = async ({ node, input: given, signal: own, attempt, executionPath, item }: EffectRequest) => {
    const tool = node.via === "tool" ? node.tool : undefined;
    // Its call id under the workflow's call: the node, its execution path, its item in a map. Its paid requests are booked
    // under it, as a call of its own.
    const callId = `${ledger?.call ?? LEARNED_WORKFLOW_TOOL}/${node.label}@${executionPath ?? ""}${item ? `#${item.index}` : ""}`;
    if (tool && isMcpName(tool)) {
      // An MCP tool of the run, as a call nested in this one (`nested`): asked at the gate as its own tool with the
      // arguments the workflow resolved (its deny, its argument pins, its ask: one the approved card named passes, any
      // other parks the run for a person), then recorded, flushed and booked on the run's one ledger as its own call. On
      // the node's own signal too, so a sibling's failure or the node's deadline cuts it at the server.
      const name = run.mcpTools?.get(tool);
      if (!name || !nested) throw new Error(`call node "${node.label}": this agent runs no tool ${tool}`);
      // Every answer of a nested call is recorded, an error's too, so each attempt takes its key as it starts: a read cut
      // at its deadline is retried while the cut attempt may still be out, and the retry asks under a key of its own. A
      // rerun makes the same attempts in the same order, so it reaches the same keys.
      const key = nestedKey(node.label, executionPath, item);
      const here = at(key);
      answered(key);
      // A read's attempt cut before it answered (its deadline, a sibling's failure) is recorded too, whatever it answers
      // late, so whether it was cut is recorded beside it (`cut:<key>`): a rerun, reading this attempt's record, is cut
      // here again (it waits for its own deadline or sibling) and goes on as the run did, never from its answer. The mark
      // is written by the attempt once it answers, or first by its retry before the retry asks anything, and the session
      // commits its writes in the order they are made: so a retry's records always follow the mark, and a recorded answer
      // with no mark (the process stopped between the two) was never gone on from: it is kept. A retry that finds the
      // attempt before it marked kept (it answered just as its deadline cut it) answers from that attempt's record, as a
      // rerun does. A write keeps what it answered, cut or not: it may have landed, and the engine never retries it.
      const read = toolClassOf(tool, run.mcpAnnotations) === "read";
      const before = (attempt ?? 1) > 1 ? lastAttempt.get(key) : undefined;
      lastAttempt.set(key, here);
      const kept = read && before !== undefined && (await mark(`cut:${before}`, true)) === false;
      const answer = await nested.call(name, given, kept ? before : here, own);
      const wasCut = read && !kept && await mark(`cut:${here}`, () => (answer.fresh ? own.aborted : false));
      if (wasCut) {
        if (!own.aborted) await new Promise((resolve) => own.addEventListener("abort", resolve, { once: true }));
        throw own.reason ?? new Error("The operation was aborted");
      }
      if (answer.refused || answer.isError || answer.interrupted) throw new Error(answer.text);
      return mcpValue(answer.text);
    }
    const effect = tool && allows(CALL_TOOLS, tool) && tools.includes(tool) ? toolOf(tool)?.effect : undefined;
    if (!effect) throw new Error(`call node "${node.label}": this agent runs no tool ${tool ?? `via ${node.via}`}`);
    // Refresh the gate policy for each call. A deny uses the gate's refusal message. An ask also refuses because
    // call nodes cannot wait for approval.
    await run.refresh?.();
    const permission = run.policy(tool!);
    if (permission === "deny") throw new Error(deniedText(tool!, undefined, run.denyFrom(tool!)));
    // A tool a run's tool quota covers: refused in the quota's words, after a deny, as a workflow run's node is.
    const quota = run.quota?.(tool!, given);
    if (quota) throw new Error(quota);
    if (permission === "ask") throw new Error(`This ${tool} call needs a person's approval, which a workflow's call node cannot wait for; it was not run.`);
    // Its arguments as the agent's own call's are held: a path in a filed folder is refused in the gate's words.
    const filed = run.filed?.(tool!, given);
    if (filed) throw new Error(filed);
    // Its paid requests booked under the tool's call, as a call of its own: the node, its execution path, its item in a map.
    const booked = ledger ? { ledger: { ...ledger, call: callId } } : {};
    // The run's files through its Workspace (Mode 2: its folder on the run's disk), as its decisions' images are read.
    return effect(given, { signal: own, env: run.env, redact: run.redact, work: run.work, ...(run.workspace ? { workspace: run.workspace } : {}), ...(run.complete ? { complete: run.complete } : {}), ...(run.search ? { search: run.search } : {}), ...booked });
  };
  // A replay run's call nodes through the replay's rules (learn/replay-calls.ts); a live one runs as above, gate and all.
  const replay = run.replay;
  // An MCP node's answer is its nested call's record; any other call node's is fixed as a model node's is.
  const runEffect = async (request: EffectRequest) => {
    const tool = request.node.via === "tool" ? request.node.tool : undefined;
    const work = () => (replay && tool ? replay.call({ label: request.node.label, tool }, request.input, () => liveEffect(request), request.signal) : liveEffect(request));
    // Only a read is given its signal (a cut read records nothing; see `fixed`).
    return tool && isMcpName(tool) ? work() : fixed(`effect:${nestedKey(request.node.label, request.executionPath, request.item)}`, work, builtInEffect(tool) === "read" ? request.signal : undefined);
  };
  // A replay's write with no recording stops the whole workflow there: nothing after it runs.
  const stopped = replay ? (signal ? AbortSignal.any([signal, replay.stop]) : replay.stop) : signal;
  const skippedWords = () => {
    const skipped = replay?.skipped;
    const why = skipped?.unmarked ? `${unmarkedWords([toolWord(skipped.tool)])}; the graded run's recording has no call of it with these arguments` : `a write, and the graded run's recording has no call of it with these arguments, so it ${SKIPPED_WRITE}`;
    return skipped ? { text: `The learned workflow ${flow.name} was not replayed on this input: its step "${skipped.step}" calls ${skipped.tool}, ${why}. Nothing was sent.${stepsLine(nodes)}`, isError: true, nodes, ended: "failed" as const } : undefined;
  };
  // Each node as it ends, by the DSL's own event: what the call's timeline row shows of it.
  const onEvent = (event: { type: string; label: string; detail?: unknown; executionPath?: string }) => {
    if (event.type === "loop.exited") {
      const detail = (event.detail ?? {}) as { reason?: unknown; iterations?: unknown };
      if (typeof detail.iterations === "number") loops.push({ node: String(event.label), iterations: detail.iterations, met: detail.reason === "condition_met", ...(repickAt.has(String(event.label)) ? { repick: true as const } : {}) });
      return;
    }
    if (event.type !== "node.end" || nodes.length >= LEARNED_NODES_MAX) return;
    const detail = (event.detail ?? {}) as { kind?: unknown; status?: unknown; duration_ms?: unknown };
    const ran = typeof event.executionPath === "string" ? ranOn.get(event.executionPath) : undefined;
    nodes.push({ label: String(event.label), kind: String(detail.kind ?? ""), status: String(detail.status ?? ""), duration_ms: typeof detail.duration_ms === "number" ? detail.duration_ms : 0, ...ran });
  };
  try {
    const judging = runJudge && run.decisions ? { runJudge, decisionProviders: run.decisions.providers } : {};
    // A call node that only reads is abandoned when cut, never an effect of unknown outcome (toolClassOf): a built-in by
    // READ_TOOLS, an MCP tool only when its listing says readOnlyHint and not destructiveHint; unmarked is a write. The
    // trust is the operator's: the listing of the server they connected, as the run's own pin holds it, never a later
    // listing and never anything the workflow document says.
    const effectOf = (node: { tool?: unknown }) => (typeof node.tool === "string" && toolClassOf(node.tool, run.mcpAnnotations) === "read" ? "read" : "write");
    const result = await dsl.runWorkflow(doc, input as Record<string, unknown>, { runNode: runNode as never, runEffect: runEffect as never, effectOf, runCode: learnedRunsNoCode, onEvent, ...judging, ...(stopped ? { signal: stopped } : {}) } as never);
    const skipped = skippedWords();
    if (skipped) return skipped;
    if (result.status === "escalated") return { text: learnedText(handedBackText(flow.name, result.escalation, result.state, nodes)), isError: true, nodes, ended: "escalated" };
    // It ran and ended neither way: failed, never a refusal (its nodes ran).
    if (result.status !== "complete") return { text: `The learned workflow ${flow.name} was not run: it ended ${(result as { status: string }).status}`, isError: true, nodes, ended: "failed" };
    return { text: learnedText(learnedOutput(result.output)), isError: false, nodes, ended: "complete" };
  } catch (error) {
    if (signal?.aborted) throw error;
    const skipped = skippedWords();
    if (skipped) return skipped;
    return { text: `The learned workflow ${flow.name} failed: ${String((error as Error)?.message ?? error).slice(0, 1000)}${stepsLine(nodes)}`, isError: true, nodes, ended: "failed" };
  }
}

/** A node's key among the calls and values of its learned_workflow call (NestedCalls: `<callId>/<key>`), the same in
 *  every rerun of the call: its label, then a digest of its label, its execution path and its item in a map, which no
 *  other node shares. Only letters, digits, `_` and `-`, so a `/` of its path never reads as another level of nesting
 *  and its call id passes whole through a URL (an approval's). */
const nestedKey = (label: string, executionPath: string | undefined, item: { index: number } | undefined): string =>
  `${label.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40)}-${createHash("sha256").update(JSON.stringify([label, executionPath ?? "", item?.index ?? null])).digest("hex").slice(0, 16)}`;

/** The draft check's decisions for `run` (learn/workflow-draft.ts DraftDecisions): its providers, and the gate's setting of each
 *  provider `text` asks (its bare id as the settings key) where it is not allow, with where a deny was set. A run handed
 *  no decisions (its claim was handed no key: none named, or each denied) has no provider, so a decision node is refused
 *  in the gate's words when its provider is denied, else as one the host does not have; never asked. */
function decisionsOf(run: LearnedWorkflowRun, dsl: Parameters<typeof decisionsAsked>[0], text: string) {
  const providers = run.decisions?.providers ?? { providers: {}, default: DEFAULT_DECISION_PROVIDER };
  const gated: Record<string, string> = {};
  // A deny comes from a layer or the default, never from approvals (learnedDraftTools' rule).
  const deniedBy: Record<string, "agent" | "server" | "default"> = {};
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { providers: providers.providers, default: providers.default };
  }
  for (const { provider } of decisionsAsked(dsl, doc, providers.default)) {
    const setting = run.policy(provider);
    if (setting === "allow") continue;
    gated[provider] = setting;
    if (setting === "deny") deniedBy[provider] = run.denyFrom(provider) as "agent" | "server" | "default";
  }
  return { providers: providers.providers, default: providers.default, gated, deniedBy };
}

/** A learned workflow's judge (the DSL's runJudge) for `run`: its providers' judge (judgeFromProviders), each decision
 *  first held to the run's gate as it is asked (a provider set to deny since the call began is refused, never sent, as
 *  a call node's tool is at its effect; deny alone refuses, the rule the runner hands a claim its keys by), then admitted on the run's one cap and settled at what it charged
 *  (decisionJudge, as a workflow agent's decision is). A refusal of the cap pauses the run (`decisions.pause`): the
 *  decision node fails with the cap's words, and nothing is sent. */
async function learnedJudge(run: LearnedWorkflowRun, decisions: NonNullable<LearnedWorkflowRun["decisions"]>) {
  const [{ judgeFromProviders }, { decisionJudge }, { imageLoader }] = await Promise.all([import("@parcha/agentrun-dsl"), import("./runner/workflow-spec.js"), import("./pdf-pages.js")]);
  type Judge = ReturnType<typeof judgeFromProviders>;
  // A decision node's images (a page drawn by pdf_pages, a screenshot, an upload) are read through the run's own Workspace
  // (Mode 2: its folder on the run's disk, never the runner's local path), as a workflow agent's are (pdf-pages.ts
  // imageLoader).
  const inner = judgeFromProviders({ providers: decisions.providers.providers, default: decisions.providers.default, loadImage: imageLoader(run.workspace ?? run.work) });
  const capped = decisionJudge<Judge>(inner, {
    getCap: () => decisions.book,
    providers: decisions.providers as never,
    park: (refusal) => {
      void decisions.pause?.({ refuse: refusal.message, forGood: refusal.forGood, code: "spend_cap_reached", ...(refusal.figures ? { figures: refusal.figures as never } : {}) });
    },
  });
  return (async (params: Parameters<Judge>[0]) => {
    const provider = params.provider ?? decisions.providers.default;
    await run.refresh?.();
    if (run.policy(provider) === "deny") throw new Error(deniedDecisionWords(provider, run.denyFrom(provider) as "agent" | "server" | "default", "decision", params.label));
    return capped(params);
  }) as Judge;
}
