// A workflow revision's run, on the run's journal in the one store: the DSL's durable runner (the workflow task, workflow/task.ts),
// never the agent loop. It loads @parcha/agentrun-dsl only inside the functions that need
// it.
import type { Context } from "@earendil-works/chord/context";
import type { Storage } from "@earendil-works/pi-durable";
import type { Workflow } from "@parcha/agentrun-dsl";
import type { GraphDiff, NodeState, WorkflowGraph } from "@parcha/agentrun-dsl/graph";
import { isMcpName } from "./tool-names.js";
import type { createWorkflowExtension, WorkflowCaller, WorkflowOutcome } from "./workflow/task.js";

/** A workflow run that can't be read here, in words. */
export class WorkflowRunUnread extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowRunUnread";
  }
}

export type { GraphDiff, NodeState, WorkflowGraph, WorkflowOutcome };

/** A workflow revision's body, as a store keeps it: the workflow, the tools it may call, and its skills by path. */
export type WorkflowBody = { workflow: Workflow; tools?: string[]; skills?: Record<string, string> };

/** The reads a workflow run's view needs from its journal in the one store, as a pi `Storage` serves them (read with no
 *  claim). */
export type WorkflowStorage = Pick<Storage, "findDocument" | "document" | "task">;

/** A started run of a workflow revision: `storage`, the run's journal in the one store, which `readWorkflowRun` and
 *  `workflowCarry` read; the durable runner (`startWorkflowRevision`) does not. */
export type WorkflowRunStart = {
  runId: string;
  storage?: WorkflowStorage;
  agentId: string;
  revision: { id: string; kind: "workflow"; body: WorkflowBody };
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** One thing wrong with a workflow, at its JSON Pointer path (empty for its root). */
export type WorkflowIssue = { path: string; code: string; message: string };

/** The node at JSON Pointer `path` in `workflow`. */
const nodeAt = (workflow: unknown, path: string): any => path.split("/").slice(1).reduce<any>((at, part) => at?.[part.replace(/~1/g, "/").replace(/~0/g, "~")], workflow);

/** The pointer of the second node named `label`, as the durable runner names a node: a child workflow's steps
 *  `<invocation>/<step>` (dsl recovery/driver.ts labelsOf); "" when none is found. */
function secondLabelled(workflow: Workflow, label: string, inspect: (workflow: Workflow) => { nodes: Array<{ path: string; parent?: string; kind: string }> }): string {
  const nodes = inspect(workflow).nodes;
  const byPath = new Map(nodes.map((entry) => [entry.path, entry]));
  const named = nodes.filter((entry) => {
    const own = nodeAt(workflow, entry.path)?.label;
    if (typeof own !== "string") return false;
    let full = own;
    for (let up = byPath.get(entry.parent ?? ""); up; up = byPath.get(up.parent ?? "")) if (up.kind === "workflow") full = `${nodeAt(workflow, up.path)?.label}/${full}`;
    return full === label;
  });
  return named[1]?.path ?? "";
}

/**
 * Every issue a save of `workflow` as a workflow revision refuses, as POST /workflows/validate lists them, and its
 * warnings. The issues: the DSL's structural validation (code not run, no input), and what the durable runner refuses
 * before any step (only once the DSL found nothing). The warnings: the DSL's, and, once the DSL found nothing, one
 * `TOOL_NOT_LISTED` for each call node `via: "tool"` whose tool `tools` does not list (`tools` undefined lists every
 * tool), written as the DSL writes a warning about one node (`TOOL_NOT_LISTED at <pointer>: <message>`, its pointer the
 * node's `tool`), so a reader draws it on that node. An MCP tool is never one: the agent's tool settings say whether its
 * step may call it. That one is never an issue: the run binds a call node's tool listed
 * or not (tools.ts grantedTools), so a save takes it, and answers the same warnings. It writes nothing.
 */
export async function workflowIssues(workflow: unknown, tools?: readonly string[]): Promise<{ issues: WorkflowIssue[]; warnings: string[] }> {
  if (!isRecord(workflow)) return { issues: [{ path: "", code: "NODE_FIELD_INVALID", message: "the workflow must be an object" }], warnings: [] };
  const { formatPointerWarning, inspectWorkflow, validateWorkflow } = await import("@parcha/agentrun-dsl");
  const checked = validateWorkflow(workflow as Workflow, { executeCode: false });
  const issues: WorkflowIssue[] = checked.ok ? [] : checked.issues.map(({ path, code, message }) => ({ path, code, message }));
  const warnings = [...((checked as { warnings?: string[] }).warnings ?? [])];
  if (issues.length) return { issues, warnings };
  if (tools) {
    for (const entry of inspectWorkflow(workflow as Workflow).nodes) {
      if (entry.kind !== "call") continue;
      const node = nodeAt(workflow, entry.path);
      if (node?.via === "tool" && !tools.includes(node.tool) && !isMcpName(node.tool)) {
        const name = node.label?.trim() ? ` "${node.label}"` : "";
        warnings.push(formatPointerWarning("TOOL_NOT_LISTED", `${entry.path}/tool`, `call node${name} uses the tool ${node.tool}, which the revision's tools do not list; its run binds it anyway`));
      }
    }
  }
  // What the durable runner refuses before any step (each label once), asked of the runner itself on a memory store.
  const { memoryStore, openRecovery } = await import("@parcha/agentrun-dsl/recovery");
  const driver = await openRecovery(memoryStore(), workflow as Workflow, { key: "check" });
  const refusal = driver.preStepRefusal;
  await driver.close();
  // A label on two nodes is at the second one's pointer, so an editor draws it on that node.
  if (refusal) issues.push(refusal.kind === "duplicate_label" ? { path: secondLabelled(workflow as Workflow, refusal.label, inspectWorkflow), code: "DUPLICATE_LABEL", message: refusal.message } : { path: "", code: `DURABLE_${refusal.code}`, message: refusal.message });
  return { issues, warnings };
}

/**
 * The one warning a run of `workflow` carries for its reserved names (the DSL's ReservedName: a label, `as`, `failedAs` or
 * route branch that is one of Object.prototype's own names, or "prototype"; or a label holding "/", which a run names a
 * child workflow's steps with), or undefined when it has none. A save refuses such a name; a document stored before that
 * runs as written. Each reserved field and name is said once, in document order, and the labels holding "/" are counted:
 * its words are a closed set of names, the field each is in and a count, never a label, value or path of the run's own.
 */
export async function reservedNamesNote(workflow: Workflow): Promise<string | undefined> {
  const { validateWorkflow } = await import("@parcha/agentrun-dsl");
  const named = validateWorkflow(workflow, { executeCode: false, reservedNames: "warn" }).reserved ?? [];
  const said = [...new Set(named.filter(({ name }) => !name.includes("/")).map(({ field, name }) => `${field} "${name}"`))];
  const slashed = named.filter(({ name }) => name.includes("/")).length;
  const parts = [
    ...(said.length === 1 ? [`${said[0]} is a reserved name`] : said.length ? [`${said.slice(0, -1).join(", ")} and ${said.at(-1)} are reserved names`] : []),
    ...(slashed ? [`${slashed === 1 ? "a label holds" : `${slashed} labels hold`} "/", which a run names a child workflow's steps with`] : []),
  ];
  if (!parts.length) return undefined;
  return `${parts.join(", and ")}; rename ${said.length + slashed === 1 ? "it" : "them"} on your next save`;
}

/** How a run of a workflow revision ended, as the store's `carryBack` takes it. */
export type RunState = "completed" | "failed" | "stopped" | "escalated";

/** A run's DSL outcome as the store's run state: a refusal or a failure is `failed`, a cancel `stopped`. */
const stateOf = (outcome: Pick<WorkflowOutcome, "status">): RunState =>
  outcome.status === "complete" ? "completed" : outcome.status === "stopped" ? "stopped" : outcome.status === "escalated" ? "escalated" : "failed";

type WorkflowStarter = Pick<ReturnType<typeof createWorkflowExtension>, "start">;

type RunOptions = {
  harness: WorkflowCaller;
  workflows: WorkflowStarter;
  context: Parameters<WorkflowStarter["start"]>[2];
  run: WorkflowRunStart;
  input: Record<string, unknown>;
  tools: readonly string[];
};

/** The `details.reason` of a workflow run's `run_failed` error: its words are the workflow's own (workflowCarry: the
 *  nodes that completed and the node it failed at), not a model's or a provider's. */
export const WORKFLOW_FAILED_REASON = "workflow_failed";

/** A stored file declaration can predate the producer and placeholder checks. Name only the declared file, never run input. */
export function missingArtifact(workflow: Workflow, issue: WorkflowIssue | undefined): string | undefined {
  if (!issue) return;
  const node = nodeAt(workflow, issue.path);
  if (node?.node !== "artifact" || node.type === "markdown" || node.type === "report" || typeof node.path !== "string") return;
  // A missing requires key on the same node also has this code.
  if (issue.code === "STATE_PATH_UNPRODUCED" && issue.message.includes("is not produced by any earlier shell call")) {
    return `No earlier shell call declares "${node.path}". Add it to the producing call's produces list.`;
  }
  if (issue.code === "NODE_FIELD_INVALID" && issue.message.includes("holds a placeholder")) {
    return `The artifact's path "${node.path}" holds a placeholder, which is never filled in. Name the fixed file an earlier shell call produces.`;
  }
}

/** The two refusals `startWorkflowRevision` makes before any task: no task, so no journal for `workflowCarry` to read. */
const BEFORE_ANY_TASK = new Set(["TOOL_NOT_REGISTERED", "INPUT_NOT_TAKEN"]);

/**
 * Starts a workflow revision's run as one durable workflow task and waits for its outcome. It refuses with no task when
 * the workflow uses a tool not in `tools` or does not take `input`. The run's id is its key, and the agent and the
 * revision are bound beside the workflow, so the run reopened under another revision is refused
 * (`RUN_STORE_BINDING_MISMATCH`) and nothing runs; reopened as itself, it resumes, or answers its outcome when it ended.
 * It does not read the store file.
 */
export async function startWorkflowRevision(options: RunOptions): Promise<WorkflowOutcome> {
  const { run, input } = options;
  const workflow = run.revision.body.workflow;
  const { inspectWorkflow, validateWorkflow } = await import("@parcha/agentrun-dsl");
  const refuse = (code: string, message: string) => ({ status: "refused" as const, code, message });
  const unregistered = inspectWorkflow(workflow).requires.tools.filter((tool) => !options.tools.includes(tool));
  if (unregistered.length) return refuse("TOOL_NOT_REGISTERED", `the workflow uses ${unregistered.length} tool(s) this host does not register`);
  // A run takes the document as it was stored: a reserved name a save now refuses is a warning here (reservedNamesNote).
  const fits = validateWorkflow(workflow, { executeCode: false, input, reservedNames: "warn" });
  if (!fits.ok) return refuse("INPUT_NOT_TAKEN", missingArtifact(workflow, fits.issues[0]) ?? `the workflow does not take this input: ${fits.issues[0]?.code ?? "invalid"} at ${fits.issues[0]?.path || "its root"}`);
  const request = { key: run.runId, workflow, input, bind: { agent: run.agentId, revision: run.revision.id } };
  return (await options.workflows.start(options.harness, request, options.context, { background: true })).wait(options.context);
}

/**
 * What the store's `carryBack` takes for a run whose workflow ended in `outcome` (its `status`, and a refusal's `code`
 * and `message`): the state, and the labels of the nodes that completed, in graph order (chains aside), then `failed at
 * <label>` for each deepest node that failed (as readWorkflowRun reads it: where the run failed, never a node only
 * interrupted) and `escalated at <label>` for the node a gate fired at; with none of these, `<state> before any node
 * completed`. A failed run's own words follow where it failed (`failed at <label>: <message>`, else `<state> before any
 * node completed: <message>`), on one line and at most FAILURE_WORDS_MAX characters. A refusal before any task is
 * `refused: <message>`. It reads the run with `readWorkflowRun` over the run's journal.
 */
export async function workflowCarry(run: Pick<WorkflowRunStart, "runId" | "storage" | "revision">, outcome: Pick<WorkflowOutcome, "status"> & { code?: string; message?: string }, options: { context?: Context } = {}): Promise<{ state: RunState; summary: string }> {
  if (outcome.status === "refused" && outcome.code !== undefined && BEFORE_ANY_TASK.has(outcome.code)) return { state: "failed", summary: `refused: ${outcome.message ?? outcome.code}` };
  const view = await readWorkflowRun(run, options);
  // The nodes that completed (chains, pure sequence, aside), then each deepest node that failed (a container failed only
  // through a node in it is not named again), then the node the run escalated at.
  const inState = (state: NodeState) => view.graph.nodes.filter((node) => view.status[node.path] === state);
  const done = inState("done").filter((node) => node.kind !== "chain").map((node) => node.label);
  const failed = inState("failed").filter((node, _, all) => !all.some((other) => other.path.startsWith(`${node.path}/`))).map((node) => node.label);
  // A failed run says why after where: the failure's own words (an output that missed its schema, a step that threw),
  // on one line and clipped, never the node's label alone.
  const state = stateOf(outcome);
  const why = state === "failed" ? failureWords(outcome) : "";
  const failedAt = failed.length ? `failed at ${failed.join(", ")}${why ? `: ${why}` : ""}` : "";
  const summary = [done.join(", "), failedAt, view.escalatedAt ? `escalated at ${view.escalatedAt.label}` : ""];
  // The store refuses an empty summary: a run with none of the three still says how it ended.
  const said = summary.filter(Boolean).join("; ") || `${state} before any node completed`;
  return { state, summary: why && !failed.length ? `${said}: ${why}` : said };
}

/** The most of a failure's words a run's summary keeps. */
export const FAILURE_WORDS_MAX = 300;

/** A failed outcome's words for its run's summary: its message on one line, clipped to FAILURE_WORDS_MAX; empty when it
 *  says nothing beyond its code or the outcome's status (a failure pi recorded with no message). */
function failureWords(outcome: { status: string; code?: string; message?: string }): string {
  const message = (outcome.message ?? "").replace(/\s+/g, " ").trim();
  const bare = [outcome.code, outcome.status, "failed", "faulted"].some((word) => word !== undefined && message.toLowerCase() === word.toLowerCase());
  const words = bare ? "" : message;
  return words.length > FAILURE_WORDS_MAX ? `${words.slice(0, FAILURE_WORDS_MAX - 3).trimEnd()}...` : words;
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** A session document's value from a pi Storage: the current incarnation of `kind`'s member `key`, materialized
 *  (findDocument, then document), or undefined when there is none. The run view reads the run's task and its driver journal
 *  from the one store this way. */
async function sessionDoc(storage: WorkflowStorage, kind: string, key: string, context: Context): Promise<Record<string, unknown> | undefined> {
  const record = await storage.findDocument({ kind, scope: { kind: "session" }, key }, "current", context);
  if (!record) return undefined;
  return (await storage.document(record.id, "current", context))?.value as Record<string, unknown> | undefined;
}

async function terminalTask(storage: WorkflowStorage, runId: string, context: Context) {
  let ended: { status?: string; result?: { status?: string; output?: unknown; state?: { report_markdown?: unknown }; escalation?: { executionPath?: unknown; kind?: unknown; label?: unknown; summary?: unknown } } } | undefined;
  const task = (await sessionDoc(storage, "agentrun.task", runId, context))?.task;
  if (typeof task === "number") {
    const record = await storage.task(task as never, context);
    const taskState = record?.state as { status?: string; outcome?: typeof ended } | undefined;
    if (taskState?.status === "terminal") ended = taskState.outcome;
  }
  return ended;
}

/** The terminal writer's prose can lie outside output.path. Read only its field, including for older runs.
 *  The caller checks the pinned revision for a writer before reading and cuts the text like any other answer. */
export async function workflowReport(storage: WorkflowStorage, runId: string, context: Context): Promise<string | null> {
  const ended = await terminalTask(storage, runId, context);
  return ended?.status === "completed" && ended.result?.status === "complete" ? text(ended.result.state?.report_markdown) : null;
}

/** A node's state in a run: the DSL's, and `stopped` for a node an ended run interrupted. */
export type RunNodeState = NodeState | "stopped";

/** The parts of a run's pin frame failedNodes reads, each by execution path: the nodes begun and not committed
 *  (`inputs`), the committed ones (`done`), the model nodes' steps and the decisions asked at each (`steps`,
 *  `decisions`: each one's status), and the items a map collected the failure of (`failures`). */
type PinMarks = {
  inputs?: Record<string, unknown>; done?: string[]; steps?: Record<string, { status?: unknown } | null>;
  decisions?: Record<string, Record<string, { status?: unknown } | null>>; failures?: Record<string, unknown>;
};

/**
 * Where a failed run failed, as graph paths: the model nodes out of attempts and the decisions that failed, as its
 * journal marks them, at a node never committed. A failure a map collected ended its item only, never the run: no mark
 * inside that item counts. The journal marks no call's failure, nor an output check's: with no mark, the node at the
 * deepest executions left begun and not committed (each map item's apart) is where it failed, when they are all one node.
 * When they are several (a branch failed and its siblings were cut), none of them is named: a sibling cut by the failure
 * is never read as it.
 */
function failedNodes(pin: PinMarks, nodeOf: (executionPath: string) => string | undefined): string[] {
  const done = new Set(pin.done ?? []);
  const collected = Object.keys(pin.failures ?? {});
  const open = (at: string) => !done.has(at) && !collected.some((item) => at === item || at.startsWith(`${item}/`));
  const marks = [
    ...Object.entries(pin.steps ?? {}).filter(([, step]) => step?.status === "failed"),
    ...Object.entries(pin.decisions ?? {}).filter(([, requests]) => Object.values(requests ?? {}).some((request) => request?.status === "failed")),
  ].map(([at]) => at);
  const marked = new Set(marks.filter(open).flatMap((at) => nodeOf(at) ?? []));
  if (marked.size) return [...marked];
  // The deepest by execution path, each item's apart: one item's route is never taken for the parent of the branch another
  // item runs.
  const begun = Object.keys(pin.inputs ?? {}).filter(open);
  const deepest = new Set(begun.filter((at) => !begun.some((other) => other.startsWith(`${at}/`))).flatMap((at) => nodeOf(at) ?? []));
  return deepest.size === 1 ? [...deepest] : [];
}

/** A workflow run as its store shows it: the workflow's graph and each node's state; once the run ended, how it ended,
 *  the node it escalated at (its path in the graph and its label), the escalation's kind, label and summary as its
 *  escalate node wrote them, and the workflow's output when it completed. */
export type WorkflowRunView = { graph: WorkflowGraph; status: Record<string, RunNodeState>; outcome?: RunState; escalatedAt?: { path: string; label: string }; escalation?: { kind: string | null; label: string | null; summary: string | null }; output?: unknown };

/**
 * Reads a workflow run from its journal in the one store (`storage`), read-only: it never writes and takes no claim. The
 * nodes' states come from the run's journal and its task's terminal result. Working means live: an ended run's
 * interrupted nodes read stopped. A failed run reads failed where it failed (failedNodes) and in the nodes that hold that
 * node; the rest it left unfinished read stopped (a sibling the failure cut, a node done for every item a failed map
 * ran). A run in the driver's keyed layout keeps its map items apart and is refused here (WorkflowRunUnread).
 */
export async function readWorkflowRun(run: Pick<WorkflowRunStart, "runId" | "storage" | "revision"> & { state?: RunState | "running" }, options: { context?: Context } = {}): Promise<WorkflowRunView> {
  const { graphNodeOf, nodeStatus, workflowGraph } = await import("@parcha/agentrun-dsl/graph");
  const graph = workflowGraph(run.revision.body.workflow);
  // The run's task holds how it ended, and the driver's journal holds each node's frame: the task is read before the
  // journal, so a task found terminal means the journal read after it is final.
  const { storage } = run;
  const context = options.context;
  if (!storage || !context) throw new WorkflowRunUnread("reading a workflow run needs its journal in the store and a context");
  const ended = await terminalTask(storage, run.runId, context);
  const state = (await sessionDoc(storage, "agentrun.driver", run.runId, context))?.state as { schema?: unknown; pin?: object } | null | undefined;
  // A completed task holds the run's result (complete or escalated); an aborted one was cancelled; any other failed.
  const result = ended?.status === "completed" ? ended.result : undefined;
  if (state?.schema === "agentrun.frozen_run.v4") throw new WorkflowRunUnread("a run in the keyed layout is not read here");
  const status: Record<string, RunNodeState> = nodeStatus(graph, { pin: state?.pin ?? {}, result: result ?? null });
  const outcome = ended && (result ? stateOf(result as Pick<WorkflowOutcome, "status">) : ended.status === "aborted" ? "stopped" : "failed");
  // An ended run leaves the nodes it was running `working`: they were interrupted, so they read stopped. A failed run's
  // failure then reads failed where the journal shows it (failedNodes), and so does each node around it.
  if (outcome) for (const node of graph.nodes) if (status[node.path] === "working") status[node.path] = "stopped";
  if (outcome === "failed") {
    for (const at of failedNodes((state?.pin ?? {}) as PinMarks, (path) => graphNodeOf(graph, path)?.path)) {
      for (const node of graph.nodes) if (node.path === at || (at.startsWith(`${node.path}/`) && status[node.path] === "stopped")) status[node.path] = "failed";
    }
  }
  const at = typeof result?.escalation?.executionPath === "string" ? graphNodeOf(graph, result.escalation.executionPath)?.path : undefined;
  const fired = graph.nodes.find((node) => node.path === at);
  return {
    graph, status,
    ...(outcome ? { outcome } : {}),
    ...(fired ? { escalatedAt: { path: fired.path, label: fired.label } } : {}),
    ...(result?.escalation ? { escalation: { kind: text(result.escalation.kind), label: text(result.escalation.label), summary: text(result.escalation.summary) } } : {}),
    ...(result?.status === "complete" ? { output: result.output } : {}),
  };
}
