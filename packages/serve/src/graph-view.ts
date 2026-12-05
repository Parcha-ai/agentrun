// GET /v2/runs/{id}/graph: a workflow run drawn from what it has written so far. The graph is the DSL's `workflowGraph`
// of the revision's workflow; each node's state is `nodeStatus` over the journal's frame (and, once the run ended,
// `readWorkflowRun`'s, with the task's end); a map's items, a route's branch taken and the interrupted decisions come
// from the frame; the decisions are the receipts, each joined to its graph node by its execution path (`graphNodeOf`);
// the calls are the node log the runner keeps on the run's journal (KINDS.nodeEffect, each call's start and end).
//
// Where the frame and the receipts come from: the run's journal in the one store, while it goes and once it ended: the
// driver document's pin as the runner last saved it, and each decision's receipt as it landed.
import type { Context } from "@earendil-works/chord/context";
import { PartCache } from "./graph-served.js";
import { llmAnswers, type NodeLine } from "./pause.js";
import { KINDS } from "./runner/journal-kinds.js";
import { costWordsOf, usageParts } from "./runner/metrics.js";
import type { DecisionsRead } from "./store-reads/decisions.js";
import type { Store } from "./store/store.js";

export type GraphNodeStatus = "pending" | "working" | "done" | "failed" | "stopped" | "escalated" | "not_run" | "needs_review";
type Item = { index: number; status: GraphNodeStatus; executionPath: string; label?: string; branches?: Record<string, string> };
type NodeView = { status: GraphNodeStatus; startedAt?: string; endedAt?: string; branch?: string; items?: Item[]; model?: string; tier?: string };
/** The model nodes (graph.ts's model kinds): each runs on its tier's model, else the run's own. */
const MODEL_KINDS = new Set(["agent", "decide", "extract", "report"]);

export type GraphInput = {
  run: { id: string; agent: string; revision: string; status: string; paused: boolean; startedAt: string; endedAt: string | null };
  /** The run has ended: a node it never reached is `not_run`, not `pending`, and each node's status, the outcome and an
   *  escalation are the run's view as readWorkflowRun reads it over the journal; while it goes, each node's status is
   *  `nodeStatus` over the pin the runner saved last. */
  ended: boolean;
  workflow: unknown;
  /** The run's input: what a map's items are read from before its state has them. */
  input: unknown;
  /** The model nodes' cost from the run's rows: its usage row's `usage`, in its own words (a bound with its exact part,
   *  an unknown cost with what is known), so the totals join it by the one rule (costWordsOf over usageParts); undefined
   *  before the run ended (nothing read yet). */
  modelCost: { usd: number | null; so_far_usd?: number; unpriced?: number; upper_bound?: true } | undefined;
  /** How many of its llm calls' answers its node log held when its rows were last read: their cost is in `modelCost`. */
  llmRead?: number;
  /** The one store and a context: the run's pin and decisions, and an ended run's view, are read from its journal
   *  (store.readJournal). */
  store: Store;
  context: Context;
};

type Frame = { done?: string[]; states?: Record<string, unknown>; inputs?: Record<string, unknown>; steps?: Record<string, unknown>; routes?: Record<string, { branch?: string }>; decisions?: Record<string, Record<string, { status?: string }>>; failures?: Record<string, unknown>; partial?: { path?: string } };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const at = (state: unknown, path: string): unknown => path.split(".").reduce<unknown>((value, key) => (isObject(value) ? value[key] : undefined), state);
/** A map item's label: the item, or its name, whole. The server redacts it, then cuts it (graph-served.ts servedGraphView), so the
 *  whole label is what redaction sees: a key saved since an earlier poll is still found in it. */
const labelOf = (item: unknown): string | undefined => {
  if (typeof item === "string") return item;
  if (typeof item === "number") return String(item);
  if (!isObject(item)) return undefined;
  const named = item.name ?? item.label ?? item.title ?? item.id ?? item.file ?? item.path ?? item.url;
  return typeof named === "string" || typeof named === "number" ? String(named) : undefined;
};



/** The run's pin frame: its driver document's `state.pin`, as readWorkflowRun reads it over the journal; empty before
 *  the runner saved one. A live run's page reads it too, for where each decision in flight is asked (in-flight.ts). */
export async function driverPin(store: Store, id: string, context: Context): Promise<Frame> {
  const reads = store.readJournal(id);
  try {
    const driver = await reads.findDocument({ kind: "agentrun.driver", scope: { kind: "session" }, key: id } as never, "current", context);
    const value = driver ? ((await reads.document(driver.id, "current", context))?.value as { state?: { pin?: Frame } } | undefined) : undefined;
    return value?.state?.pin ?? {};
  } finally {
    await reads.close(context);
  }
}

/** Each run's decision receipts as its graph last read them, by store and run. A row is written once (workflow/decisions.ts),
 *  so a poll reads the rows' count and only the rows written since (decisionsAfterOverStore), and what it reads does not
 *  grow with the run's decisions; what is kept is what a read of every row gives. At most RECEIPTS_KEPT_BYTES per store,
 *  the run read longest ago out first. A purged or deleted run's are dropped (forgetGraphReceipts), and a read begun
 *  before that keeps nothing (servedSince). */
const RECEIPTS_KEPT_BYTES = 16 * 1024 * 1024;
const receiptsKept = new WeakMap<Store, PartCache>();
type KeptReceipts = DecisionsRead & { rows: Array<Record<string, unknown>>; bytes: number };

/** Run `runId`'s receipts dropped from what the graph keeps of `store`'s (store-view.ts forgetServed): whether it kept any. */
export const forgetGraphReceipts = (store: Store, runId: string): boolean => receiptsKept.get(store.origin)?.delete(runId) ?? false;

async function receiptsOf(store: Store, id: string, context: Context): Promise<Array<Record<string, unknown>>> {
  const [{ decisionsAfterOverStore }, { servedSince }] = await Promise.all([import("./store-reads/decisions.js"), import("./store-reads/journal.js")]);
  const since = servedSince(store);
  let kept = receiptsKept.get(store.origin);
  if (!kept) receiptsKept.set(store.origin, (kept = new PartCache(RECEIPTS_KEPT_BYTES)));
  const known = kept.get(id) as KeptReceipts | undefined;
  const read = await decisionsAfterOverStore(store, id, known, context);
  const before = read.from === 0 ? [] : known!.rows.slice(0, read.from);
  const rows = [...before, ...read.rows];
  // Kept when the read starts where the kept one ended (or from the start) and no run was forgotten since it began; an
  // older snapshot's leaves it be.
  if (read.whole && (read.from === 0 || read.from === known?.next) && servedSince(store) === since) {
    const bytes = (read.from === 0 ? 0 : known!.bytes) + read.rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)), 0);
    kept.set(id, { countId: read.countId, next: read.next, rows, bytes }, bytes + 256);
  }
  return rows;
}

export async function runGraph(given: GraphInput) {
  const { graphNodeOf, nodeStatus, workflowGraph } = await import("@parcha/agentrun-dsl/graph");
  const { id } = given.run;
  const graph = workflowGraph(given.workflow);
  let view: { status: Record<string, string>; escalatedAt?: { path: string }; escalation?: { kind: string | null } };
  let pin: Frame;
  let receipts: Array<Record<string, unknown>>;
  const readAt = new Date().toISOString();
  if (given.ended) {
    // From the one store's journal (store.readJournal): the run's view and pin as readWorkflowRun reads them, and its
    // decisions as receipts.
    const { store, context } = given;
    const { readWorkflowRunOver } = await import("./store-reads/workflow.js");
    // The one reader of a workflow run's view over A (node status, outcome, escalation): the workflow-loop builder's.
    view = (await readWorkflowRunOver(store, id, context)) ?? { status: {} };
    pin = await driverPin(store, id, context);
    receipts = await receiptsOf(store, id, context);
  } else {
    // While it goes, the same journal: the pin the runner saved last and the decisions answered so far, so a decision
    // shows the moment its receipt lands.
    const { store, context } = given;
    pin = await driverPin(store, id, context);
    receipts = await receiptsOf(store, id, context);
    view = { status: nodeStatus(graph, { pin: pin as never, result: null }) as Record<string, string> };
  }
  // The call nodes' effects, as the runner logged each one's start and end on the run's journal (KINDS.nodeEffect).
  const { runEntries } = await import("./store-reads/journal.js");
  const entries = await runEntries(given.store, id, given.context);
  const lines = entries.filter((entry) => entry.kind === KINDS.nodeEffect).map((entry) => entry.data as unknown as NodeLine);
  const nodeAt = (path: unknown) => (typeof path === "string" ? (graphNodeOf(graph, path)?.path ?? (graph.nodes.some((n) => n.path === path) ? path : undefined)) : undefined);
  const kinds = new Map(graph.nodes.map((node) => [node.path, node.kind]));

  // Each node's state, `not-run` read as pending until the run ends.
  const nodes: Record<string, NodeView> = {};
  for (const node of graph.nodes) {
    const state = view.status[node.path] ?? "not-run";
    nodes[node.path] = { status: state === "not-run" ? (given.ended ? "not_run" : "pending") : (state as GraphNodeStatus) };
  }
  // A decision a later process found asked and never answered goes to review, never asked again.
  const interrupted = new Set<string>();
  for (const [where, requests] of Object.entries(pin.decisions ?? {})) {
    if (isObject(requests) && Object.values(requests).some((r) => isObject(r) && r.status === "interrupted")) interrupted.add(where);
  }
  for (const where of interrupted) {
    const path = nodeAt(where);
    if (path && nodes[path]) nodes[path].status = "needs_review";
  }
  if (view.escalation?.kind === "decision_interrupted" && view.escalatedAt && nodes[view.escalatedAt.path]) nodes[view.escalatedAt.path]!.status = "needs_review";

  // Times: a node's first start and, once it ended, its last end, over all its instances; a container's from what is in it.
  const starts = new Map<string, string>();
  const ends = new Map<string, string>();
  for (const line of lines) {
    if (line.t !== "node.start" && line.t !== "node.end") continue;
    const path = nodeAt(line.path);
    if (!path) continue;
    if (line.t === "node.start" && (!starts.has(path) || line.at < starts.get(path)!)) starts.set(path, line.at);
    if (line.t === "node.end" && (!ends.has(path) || line.at > ends.get(path)!)) ends.set(path, line.at);
  }
  for (const node of graph.nodes) {
    const own = nodes[node.path]!;
    const inside = [...starts.keys()].filter((path) => path === node.path || path.startsWith(`${node.path}/`));
    const first = inside.map((path) => starts.get(path)!).sort()[0];
    const last = [...ends.entries()].filter(([path]) => path === node.path || path.startsWith(`${node.path}/`)).map(([, when]) => when).sort().at(-1);
    if (first) own.startedAt = first;
    if (last && ["done", "failed", "escalated", "stopped", "needs_review"].includes(own.status)) own.endedAt = last;
  }

  // A route's branch taken: its committed decision, else the branch whose body ran (a route by value).
  for (const node of graph.nodes.filter((n) => n.kind === "route")) {
    const decided = Object.entries(pin.routes ?? {}).filter(([where]) => nodeAt(where) === node.path);
    const top = decided.find(([where]) => where === node.path) ?? decided.at(-1);
    if (top?.[1]?.branch) nodes[node.path]!.branch = top[1].branch;
    else {
      const prefix = `${node.path}/branches/`;
      const ran = graph.nodes.find((n) => n.path.startsWith(prefix) && n.path.endsWith("/body") && n.path.split("/").length === prefix.split("/").length + 1 && !["pending", "not_run"].includes(nodes[n.path]!.status));
      if (ran) nodes[node.path]!.branch = ran.path.slice(prefix.length, -"/body".length).replace(/~1/g, "/").replace(/~0/g, "~");
    }
  }

  // A map's items, for a map that runs once (not inside another map or loop): one cell per item of its list.
  const workflow = given.workflow as Record<string, unknown>;
  const definition = (path: string): Record<string, unknown> | undefined => path.split("/").slice(1).reduce<unknown>((value, part) => (typeof value === "object" && value !== null ? (value as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined), workflow) as Record<string, unknown> | undefined;
  const done = new Set(pin.done ?? []);
  // Where the run has done something, by execution path: what it committed, asked, routed and called (never the inputs a
  // map frames for an item before its first step, `pin.inputs`: framing asks and calls nothing).
  const acted = [...(pin.done ?? []), ...Object.keys(pin.states ?? {}), ...Object.keys(pin.steps ?? {}), ...Object.keys(pin.failures ?? {}), ...Object.keys(pin.decisions ?? {}), ...Object.keys(pin.routes ?? {}),
    ...lines.flatMap((line) => (typeof line.path === "string" && line.t !== "node.start" && line.t !== "node.end" ? [line.path] : [])), ...receipts.map((r) => String(r.execution_path ?? ""))];
  // Every path it knows of: those, a node's start and end on the node log, and the inputs.
  const keys = [...acted, ...lines.flatMap((line) => (typeof line.path === "string" && (line.t === "node.start" || line.t === "node.end") ? [line.path] : [])), ...Object.keys(pin.inputs ?? {})];
  // The graph reads a run paused once its pause has landed (its status), when nothing is in flight: an item it framed and
  // never asked, called or committed anything in waits, pending, until the resume. A node's start alone on the node log
  // is not an ask: a decision node the pause stopped before its request was admitted logs one and sends nothing.
  const paused = !given.ended && (given.run.paused || given.run.status === "paused");
  // A judge's or pick's decision whose answer landed at `where` (some request answered, none still asked) and that the
  // pause kept the run from committing: the resume commits that answer and asks nothing again, so nothing of the node is
  // left to do. A route's answer only picks a branch, which has yet to run, and a sift asks its items in turns.
  const answeredAt = (where: string, kind: string | undefined): boolean => {
    if (kind !== "judge" && kind !== "pick") return false;
    const requests = pin.decisions?.[where];
    const records = isObject(requests) ? Object.values(requests).filter(isObject) : [];
    return records.some((r) => r.status === "answered") && !records.some((r) => r.status === "requested");
  };
  // Where an ended run's map items failed or were cut, each by execution path. A call's (or code node's) latest attempt as
  // the node log ends it: `failed` on its own, `stopped` when the run or a sibling's failure cut it (runEffectOf); an
  // attempt begun and never ended leaves its start last. A decision request the driver marked failed (its own failure
  // only, never one a cut ended), and one asked and never answered (a cut), each at a path never committed.
  const lastCall = new Map<string, NodeLine>();
  for (const line of lines) if ((line.t === "effect.start" || line.t === "effect.end") && typeof line.path === "string") lastCall.set(line.path, line);
  const callsEnded = (status: string) => [...lastCall].flatMap(([path, line]) => (line.t === "effect.end" && line.status === status ? [path] : []));
  const decisionsLeft = (status: string) => Object.entries(pin.decisions ?? {}).flatMap(([where, requests]) =>
    !done.has(where) && isObject(requests) && Object.values(requests).some((r) => isObject(r) && r.status === status) ? [where] : []);
  // A failure a nested map collected ended its own item only, never the item around it (readWorkflowRun's failedNodes):
  // no mark inside a collected item, nor at a committed path, counts.
  const collected = Object.keys(pin.failures ?? {});
  const uncollected = (at: string) => !done.has(at) && !collected.some((item) => at === item || at.startsWith(`${item}/`));
  const stepsFailed = Object.entries(pin.steps ?? {}).flatMap(([at, step]) => (isObject(step) && step.status === "failed" ? [at] : [])).filter(uncollected);
  const failedAt = [...callsEnded("failed"), ...decisionsLeft("failed")].filter(uncollected);
  const cutAt = [...callsEnded("stopped"), ...decisionsLeft("requested")];
  // The run's real input first: a map over an input list has its whole list, in order, from the start.
  const candidates = [given.input, ...Object.values(pin.states ?? {})];
  for (const node of graph.nodes.filter((n) => n.kind === "map" && graphNodeOf(graph, n.path)?.at.length === 0)) {
    const map = node.path;
    const own = nodes[map]!;
    const def = definition(map);
    const list = typeof def?.itemsPath === "string" ? candidates.map((state) => at(state, def.itemsPath as string)).find(Array.isArray) : undefined;
    const seen = new Set<number>();
    const pattern = new RegExp(`^${escape(map)}/items/(\\d+)(?:/|$)`);
    for (const key of keys) {
      const index = pattern.exec(key)?.[1];
      if (index !== undefined) seen.add(Number(index));
    }
    const count = Math.max(list?.length ?? 0, seen.size ? Math.max(...seen) + 1 : 0);
    const body = `${map}/body`;
    const steps = kinds.get(body) === "chain" ? graph.nodes.filter((n) => n.path.startsWith(`${body}/steps/`) && /^\d+$/.test(n.path.slice(`${body}/steps/`.length))).map((n) => n.path.slice(body.length)) : [""];
    const items: Item[] = [];
    // Whether an item of this map failed by a mark of its own (never a failure the map collected, which ended that item only).
    let marked = false;
    const routesIn = graph.nodes.filter((n) => n.kind === "route" && n.path.startsWith(`${body}/`) || n.kind === "route" && n.path === body).map((n) => n.path);
    for (let index = 0; index < count; index++) {
      const exec = `${map}/items/${index}`;
      const inside = (key: string) => key === exec || key.startsWith(`${exec}/`);
      let status: GraphNodeStatus;
      if (pin.failures && Object.hasOwn(pin.failures, exec)) status = "failed";
      else if ([...interrupted].some(inside)) status = "needs_review";
      else if (own.status === "done" || steps.every((step) => done.has(`${exec}/body${step}`)) || isObject(pin.states) && (Object.hasOwn(pin.states, exec) || Object.hasOwn(pin.states, `${exec}/body`))) status = "done";
      else if (stepsFailed.some(inside)) status = "failed";
      // Begun and left unfinished by an ended run: in a map that failed, failed by its own mark (a call or a decision that
      // failed in it); else cut off by the run's end or a sibling's failure: stopped, or escalated with its map. Only a
      // failed map's marks count: a run logged before a cut call's end said stopped ends every cut call failed.
      // Paused with every step of the item committed or answered: nothing of it is in flight or left to ask, so it reads
      // done, not working, while it waits for the resume to commit what was answered.
      else if (paused && steps.every((step) => done.has(`${exec}/body${step}`) || answeredAt(`${exec}/body${step}`, kinds.get(`${body}${step}`)))) status = "done";
      else if (paused && seen.has(index) && !acted.some(inside)) status = "pending";
      else if (seen.has(index)) status = !given.ended ? "working" : own.status === "failed" && failedAt.some(inside) ? "failed" : own.status === "escalated" ? "escalated" : "stopped";
      else status = given.ended ? "not_run" : "pending";
      if (status === "failed" && !(pin.failures && Object.hasOwn(pin.failures, exec))) marked = true;
      const label = labelOf(list?.[index]);
      // Each route in the body that ran for this item, and its branch: the committed decision, else the branch that ran.
      const branches: Record<string, string> = {};
      for (const route of routesIn) {
        const at = `${exec}/body${route.slice(body.length)}`;
        const decided = pin.routes?.[at]?.branch;
        const ran = decided ?? keys.map((key) => (key.startsWith(`${at}/branches/`) ? key.slice(at.length + "/branches/".length).split("/")[0] : undefined)).find((name) => name !== undefined);
        if (ran) branches[route] = ran.replace(/~1/g, "/").replace(/~0/g, "~");
      }
      items.push({ index, status, executionPath: exec, ...(label !== undefined ? { label } : {}), ...(Object.keys(branches).length ? { branches } : {}) });
    }
    // A failed map with no item failed by a mark: the failure left none (an output check, a route that names no branch, the
    // map's own check). The one item it left unfinished with nothing cut in it is where it failed, as readWorkflowRun's
    // failedNodes reads a node; with several, none is named. An item with a cut in it is never taken for the failure.
    const open = items.filter((item) => item.status === "stopped" && !cutAt.some((at) => at === item.executionPath || at.startsWith(`${item.executionPath}/`)));
    if (given.ended && own.status === "failed" && !marked && open.length === 1) open[0]!.status = "failed";
    own.items = items;
  }

  const runFile = (ref: string) => `/v2/runs/${encodeURIComponent(id)}/files/${ref.split("/").map(encodeURIComponent).join("/")}`;
  const decisions = receipts.map((r) => {
    const images = Array.isArray(r.images) ? (r.images as Record<string, unknown>[]) : [];
    return {
      id: r.decision_id ?? r.id ?? null, node: nodeAt(r.execution_path) ?? null, executionPath: r.execution_path ?? null, item: r.item ?? null, kind: r.kind ?? null,
      provider: r.provider ?? null, model: r.model ?? null, status: r.status ?? null,
      questions: r.questions ?? null, answers: r.answers ?? null, evidence: r.evidence ?? [], rule: r.rule ?? null, action: r.action ?? null,
      cost_usd: typeof r.cost_usd === "number" ? r.cost_usd : null, cost_basis: r.cost_basis ?? null, latency_ms: r.latency_ms ?? null,
      state: r.state ?? null, state_truncated: r.state_truncated === true, error: typeof r.error === "string" ? r.error : null,
      // Whole up to 64 KB (the DSL's receipt); `error_cut` marks one it kept cut, for the server to hold its tail back.
      ...(r.error_truncated === true ? { error_cut: true } : {}),
      images: images.map((image) => ({ token: image.token ?? null, ref: image.ref ?? null, url: typeof image.ref === "string" ? runFile(image.ref) : null })),
    };
  });

  // The calls, each start paired with its end in order.
  const open = new Map<string, Extract<NodeLine, { t: "effect.start" }>[]>();
  const effects: Array<{ node: string | null; executionPath: string | null; item: number | null; tool: string; status: string; input: unknown; output: unknown; error: string | null; error_cut?: boolean; startedAt: string; endedAt: string | null }> = [];
  const placeOf = new Map<Extract<NodeLine, { t: "effect.start" }>, number>();
  for (const line of lines) {
    if (line.t === "effect.start") {
      const key = `${line.path}\n${line.tool}\n${line.label}`;
      (open.get(key) ?? open.set(key, []).get(key)!).push(line);
      placeOf.set(line, effects.length);
      effects.push({ node: nodeAt(line.path) ?? null, executionPath: line.path, item: line.item, tool: line.tool, status: given.ended ? "stopped" : "working", input: line.input, output: null, error: null, startedAt: line.at, endedAt: null });
    } else if (line.t === "effect.end") {
      const start = open.get(`${line.path}\n${line.tool}\n${line.label}`)?.shift();
      if (!start) continue;
      const effect = effects[placeOf.get(start)!]!;
      // An error is stored whole up to 64 KB (app.ts), longer ones cut and marked; one of a log from before, cut at 2000.
      // Whole, as logged (up to 64 KB, app.ts); `error_cut` marks one stored cut, for the server to hold its tail back
      // (graph-served.ts, which also takes one of exactly 2000 characters, from a log made before, as cut).
      Object.assign(effect, { status: line.status, output: line.output ?? null, error: line.error ?? null, ...(line.error_truncated === true ? { error_cut: true } : {}), endedAt: line.at });
    }
  }

  // The run's spend: its decisions', its llm calls' and its model nodes'; one unknown makes it unknown. An llm call's cost
  // is a REQUEST_COST entry, in `modelCost` once the run's rows hold it: the first `llmRead` answers of the node log (an
  // answer is logged after its cost is committed). Only the later ones are counted from the node log.
  const calls = llmAnswers(lines).slice(given.llmRead ?? 0).map((line) => (isObject(line.output) && typeof line.output.cost_usd === "number" ? line.output.cost_usd : null));
  // Joined by the one rule (costWordsOf): the model nodes' usage row taken apart by its own figures (usageParts), so a hold
  // on it is never read as spend. The totals say no "at most": a sum that counts a hold is unknown there, as any part is.
  const each: Array<number | null> = [...decisions.map((d) => d.cost_usd), ...calls];
  const joined = costWordsOf([usageParts(given.modelCost), { known: each.reduce<number>((a, b) => a + (b ?? 0), 0), bounded: 0, atMost: 0, unpriced: each.filter((c) => c === null).length }]);
  const cost = joined.usd === null || joined.upper_bound ? null : Math.round(joined.usd * 1e8) / 1e8;
  // Each model node's model: what its own execution ran on, as the runner kept it before running it (KINDS.nodeModel, by
  // execution path), with the tier it asked for; a node a map runs once per item reads its newest execution's. A resumed
  // claim keeps its own executions', so it never rewrites what an earlier node ran on. A decision node's model is its
  // provider's, from its newest receipt. Any other node has none.
  for (const entry of entries) {
    const data = (entry.data ?? {}) as { path?: unknown; tier?: unknown; model?: unknown };
    if (entry.kind !== KINDS.nodeModel || typeof data.model !== "string") continue;
    const path = nodeAt(data.path);
    const own = path ? nodes[path] : undefined;
    if (!path || !own || !MODEL_KINDS.has(kinds.get(path) ?? "")) continue;
    own.model = data.model;
    if (typeof data.tier === "string") own.tier = data.tier;
    else delete own.tier;
  }
  for (const decision of decisions) if (typeof decision.node === "string" && typeof decision.model === "string" && nodes[decision.node]) nodes[decision.node]!.model = decision.model;
  const startedMs = Date.parse(given.run.startedAt);
  const endMs = given.run.endedAt ? Date.parse(given.run.endedAt) : Date.now();
  return {
    read_at: readAt,
    run: given.run,
    workflow: given.workflow,
    graph,
    nodes,
    decisions,
    effects,
    totals: { cost_usd: cost, decisions: decisions.length, effects: effects.length, elapsed_ms: Number.isFinite(startedMs) ? Math.max(0, endMs - startedMs) : null },
  };
}
