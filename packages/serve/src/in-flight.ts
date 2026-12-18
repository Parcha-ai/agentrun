// What a live run is waiting on now: every request it has sent and not had back, from the moment it was sent,
// on every harness. A model request is its booking's record (the kernel's `runner.request`, written and stamped `at`
// before the request leaves) with no `runner.turn` yet: the booking writes both for pi and for every CLI harness, in each
// model session's conversation. A tool call (MCP, web, a subagent's, a sandbox command, one held for approval) is its
// Timeline `tool_use` row with no `tool_result` row yet. A timeline page carries the list beside its rows
// (run-reads-over-store.ts), so a run page shows "inkling-2-mini · 2:13" while a slow local model reads its prompt, where
// before nothing showed until the answer came back. A workflow's decision is booked the same way under its receipt's id
// (`decision:<id>`, a sha256 of what it asks), which names no model: it is listed as a decision, at the execution path its
// run's saved progress asks it at, and a reader names it by that path's node in the run's graph.
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import type { EntryLike, TimelineEvent } from "./timeline/index.js";
import { redactedOutput } from "./key-refusal.js";
import type { RunCut } from "./run-cut.js";
import type { TimelineActivity } from "./store/store.js";

/** Only the bookings needed by unanswered, from the snapshot that produced one page's rows. */
export type TimelineBookings = { activity: TimelineActivity; since: number; entries: readonly EntryLike[] };

export function bookingEntries(entries: readonly Pick<EntryLike, "kind" | "data" | "id" | "conversationId">[]): EntryLike[] {
  return entries.filter((e) => e.kind === RUNNER_RECORDS.request || e.kind === RUNNER_RECORDS.turn)
    .sort((a, b) => Number(a.id) - Number(b.id));
}

/** One request in flight. `name`: the model, by the id its request names (`inkling-2-mini`), the tool, or `decision` for
 *  a workflow decision's request. `started_at`: when it was sent (null for a model request a booking recorded before
 *  requests were stamped). `for_tool`: a tool's own model request (a web search's, a learned node's), which runs inside
 *  that call. `execution_path`: where the run keeps a decision's request, its node's execution path (a map's item's node:
 *  `/root/steps/0/items/1/body`), or for a loop's `until` the loop's own; absent when its saved progress does not say.
 *  `input_tokens_max`: the input a model request was admitted with, at most. */
export type InFlight = { kind: "model" | "tool"; name: string; started_at: string | null; tool_use_id?: string; for_tool?: string; execution_path?: string; input_tokens_max?: number };

/** The prefix a workflow decision's booking names its request by: `decision:<receipt id>` (the kernel's DECISION_KEY). */
const DECISION = "decision:";

const turnKey = (conversation: number | undefined, turn: number) => `${conversation ?? 0}:${turn}`;

type RequestData = { turn?: unknown; model?: unknown; at?: unknown; inputTokensMax?: unknown; host?: unknown; paid?: unknown };

/** Each `runner.request` with no `runner.turn` of its turn in its conversation, but a paid tool's charge (`paid`, its
 *  model `paid:<tool>`), which is no model request: its call's row says it. */
function unanswered(entries: readonly EntryLike[]): (RequestData & { turn: number; model: string })[] {
  const answered = new Set<string>();
  for (const e of entries) {
    const turn = e.kind === RUNNER_RECORDS.turn ? (e.data as { turn?: unknown } | undefined)?.turn : undefined;
    if (typeof turn === "number") answered.add(turnKey(e.conversationId, turn));
  }
  const out: (RequestData & { turn: number; model: string })[] = [];
  for (const e of entries) {
    if (e.kind !== RUNNER_RECORDS.request) continue;
    const d = (e.data ?? {}) as RequestData;
    if (typeof d.turn !== "number" || typeof d.model !== "string" || d.paid === true || d.model.startsWith("paid:")) continue;
    if (!answered.has(turnKey(e.conversationId, d.turn))) out.push(d as RequestData & { turn: number; model: string });
  }
  return out;
}

/** Whether a run has a workflow decision in flight: only then is its saved progress read for where each is asked. */
export const decidingNow = (entries: readonly EntryLike[]): boolean => unanswered(entries).some((d) => d.model.startsWith(DECISION));

/** Where each decision a run asked and has not had answered is asked, by its receipt id: its saved progress's (the DSL
 *  driver's pin, as graph-view.ts driverPin reads it) requests still `requested`, under the execution path each is kept at. */
export function decisionPlaces(pin: { decisions?: Record<string, Record<string, { status?: string }> | undefined> }): Map<string, string> {
  const places = new Map<string, string>();
  for (const [at, requests] of Object.entries(pin.decisions ?? {})) {
    for (const [id, request] of Object.entries(requests ?? {})) if (request?.status === "requested") places.set(id, at);
  }
  return places;
}

/** The `places` (decisionPlaces) a page may give, under the run's cut: an execution path is the run's own words (a route's
 *  branch is named by the workflow's author), so one a cut value would change is left out, and a run withheld places none. */
export function placesShown(places: ReadonlyMap<string, string>, cut: RunCut): Map<string, string> | undefined {
  return cut === "unreadable" ? undefined : new Map([...places].filter(([, at]) => redactedOutput(at, cut.values) === at));
}

/** The model requests a run's sessions sent and have not had answered (unanswered). A workflow decision's (`decision:<id>`)
 *  is named `decision`, never by its id, at the execution path `places` gives its id (decisionPlaces), if any. */
export function modelsInFlight(entries: readonly EntryLike[], places: ReadonlyMap<string, string> = new Map()): InFlight[] {
  return unanswered(entries).map((d) => {
    const decision = d.model.startsWith(DECISION) ? d.model.slice(DECISION.length) : undefined;
    const at = decision === undefined ? undefined : places.get(decision);
    return {
      kind: "model" as const, name: decision === undefined ? d.model : "decision",
      ...(at ? { execution_path: at } : {}),
      started_at: typeof d.at === "string" ? d.at : null,
      ...(typeof d.host === "string" && d.host ? { for_tool: d.host } : {}),
      ...(typeof d.inputTokensMax === "number" && Number.isFinite(d.inputTokensMax) ? { input_tokens_max: d.inputTokensMax } : {}),
    };
  });
}

/** The tool calls a run made and has not had back: each `tool_use` row with no `tool_result` row of its id in its
 *  conversation. A call's id is its session's own (an ACP agent may number its calls from 1), so two sessions' calls can
 *  share one. */
export function toolsInFlight(rows: readonly TimelineEvent[]): InFlight[] {
  const callKey = (r: TimelineEvent) => `${r.conversation_id ?? 0}:${r.tool_use_id}`;
  const returned = new Set(rows.filter((r) => r.kind === "tool_result" && r.tool_use_id).map(callKey));
  return rows.filter((r) => r.kind === "tool_use" && r.tool_use_id && !returned.has(callKey(r)))
    .map((r) => ({ kind: "tool" as const, name: r.tool_name ?? "tool", started_at: r.timestamp || null, tool_use_id: r.tool_use_id! }));
}

/** Both, oldest first (one with no start time last), and the key a page's change log reads them by: a request sent or
 *  answered is a change of the page, so a reader waiting on the page wakes for it, as for a new row. */
export function inFlightOf(models: readonly InFlight[], tools: readonly InFlight[]): { list: InFlight[]; key: string } {
  const list = [...models, ...tools].sort((a, b) => (a.started_at ?? "￿").localeCompare(b.started_at ?? "￿"));
  return { list, key: list.map((f) => `${f.kind}:${f.tool_use_id ?? f.execution_path ?? f.name}@${f.started_at ?? ""}`).join(",") };
}
