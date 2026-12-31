// A connected shadow reports only answers. Check the native evidence of every run the compiler
// learned from, even after those runs leave the recent window.
import { toolClassOf, toolWord } from "../learn/replay-calls.js";
import { listed } from "../learning-words.js";
import type { Claim, LearningAt, Store } from "../store/store.js";
import type { SdkInbox } from "./runs.js";

export const sdkRunKey = (id: string) => `sdk-run:${id}`;

export function sdkWriters(at: LearningAt | undefined, name: string): string[] {
  const item = at?.items.find(one => one.kind === "workflow" && one.name === name);
  if (!item) return [];
  return [...new Set([item.byRun, ...Object.values(item.writers ?? {})].filter((run): run is string => typeof run === "string"))];
}

/** Even an interrupted or failed call can have acted. */
export function sdkActions(inbox: SdkInbox): string[] {
  return [...new Set(inbox.batches.flatMap(batch => batch.events.flatMap(event =>
    event.type === "tool" && toolClassOf(event.name) !== "read" ? [event.name] : [])))];
}

const unreadable = "the connected agent's source run could not be read";
const valid = (ids: unknown, writer: string): ids is string[] =>
  Array.isArray(ids) && ids[0] === writer && ids.every(id => typeof id === "string" && id.length > 0) && new Set(ids).size === ids.length;

/** Expand the file writers once. Each writer already holds the full union of its sources.
 *  Only a first compile has no workflow to look up. A lookup yielding no writers fails closed. */
export async function sdkSourceProblem(store: Pick<Store, "settings">, writers: readonly string[] | undefined, sources = new Set<string>()): Promise<string | undefined> {
  if (writers ? !writers.length : !sources.size) return unreadable;
  const expand = new Set(writers);
  for (const writer of expand) sources.add(writer);
  try {
    for (const id of sources) {
      const row = await store.settings.get(sdkRunKey(id)) as SdkInbox | undefined;
      if (row?.run_id !== id || row.completion?.status !== "completed" || row.completion.evidence_complete === false ||
          row.evidence_incomplete || row.check_redacted || !Array.isArray(row.batches)) return unreadable;
      if (expand.has(id)) {
        if (!valid(row.compile_sources, id)) return unreadable;
        for (const source of row.compile_sources) sources.add(source);
      }
      if (row.batches.some(batch => batch.events.some(event => event.type === "workflow_check" && event.reason === "client_redacted_evidence"))) return unreadable;
      const actions = sdkActions(row);
      if (actions.length) return `the connected agent's source run used ${listed(actions.map(toolWord))} and the shadow report cannot verify those calls`;
    }
  } catch {
    return unreadable;
  }
}

export interface SdkCompile {
  readonly claim: Claim;
  readonly inbox: SdkInbox;
  readonly dispatched: boolean;
}

/** Undefined selects recent traces. Null refuses a damaged pin or a dispatched request with no pin. */
export function sdkTraceRuns({ inbox, claim, dispatched }: SdkCompile): string[] | undefined | null {
  const { compile_sources: sources, compile_traces: count } = inbox;
  if (inbox.run_id !== claim.runId) return null;
  if (sources === undefined) return dispatched || count !== undefined || inbox.compile_base !== undefined ? null : undefined;
  if (!valid(sources, claim.runId) || count === undefined || !Number.isInteger(count) || count < 0 || count >= sources.length) return null;
  return sources.slice(1, 1 + count);
}

/** Pin before dispatch. A reclaim checks the original list without extending or replacing it. */
export async function pinSdkSources(store: Store, { inbox, claim }: SdkCompile, traces: string[],
  held?: { name: string; agent: string; save: string; rows: string[] }): Promise<string | undefined> {
  const writers = held ? sdkWriters(await store.learning.itemsAt(held.agent, held.save), held.name) : undefined;
  const pinned = inbox.compile_sources;
  if (pinned && inbox.compile_base !== held?.save) return unreadable;
  const sources = new Set(pinned ?? [claim.runId, ...traces]);
  for (const id of held?.rows ?? []) sources.add(id);
  const problem = await sdkSourceProblem(store, writers, sources);
  if (problem) return problem;
  if (pinned) return sources.size === pinned.length ? undefined : unreadable;
  const next = { ...inbox, compile_sources: [...sources], compile_traces: traces.length, ...(held ? { compile_base: held.save } : {}) };
  if (!await store.settings.replaceIf(sdkRunKey(claim.runId), inbox, next, claim)) return unreadable;
}
