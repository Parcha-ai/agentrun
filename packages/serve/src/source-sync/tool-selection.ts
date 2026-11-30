/** Destination tool choices never modify the immutable source setup or its permission rules. */
import { createHash } from "node:crypto";
import { ApiError } from "../errors.js";
import { uuidv7 } from "../ids.js";
import { sourceRuntimeProtocol, type SourceSnapshot } from "../native/source-snapshot-types.js";
import { canonical, isObject } from "../store/agent-body.js";
import { ActiveRuns, RevisionMoved, StoreConstraint, type SettingsGuard, type Store } from "../store/store.js";
import { mcpNameOf, monidNameOf } from "../tool-names.js";
import { sourceSyncOf } from "./types.js";

export type SourceToolChoice = { name: string; selected: boolean; tools?: string[] };
export const SOURCE_DESTINATION_NATIVE_EXCLUSIONS = ["subagents"] as const;
export type DestinationNativeExclusion = typeof SOURCE_DESTINATION_NATIVE_EXCLUSIONS[number];
export type SourceToolSelection = { snapshot: string; source_tools: SourceToolChoice[]; added_tools: string[]; catalog_digest?: string; native_exclusions?: DestinationNativeExclusion[] };
export type SourceToolSelectionRecord = { selection?: SourceToolSelection; catalog?: Record<string, string>; stage?: string };
export const toolSelectionKey = (id: string): string => `source-sync.tool-selection.${id}`;
export const toolSelectionDigest = (value: SourceToolSelectionRecord): string | undefined => value.selection
  ? createHash("sha256").update(canonical({ selection: value.selection, catalog: value.catalog ?? {} })).digest("hex") : undefined;
export const toolSelectionRefusal = () => new ApiError("agent_not_runnable", "Review and apply this agent's current tool choices before starting another run.");

export function sourceToolSelectionChoice(body: Record<string, unknown>, snapshot: SourceSnapshot, previous?: SourceToolSelection): SourceToolSelection {
  const invalid = () => new ApiError("input_invalid", "Choose every source connection exactly once and only explicit catalogue operations.");
  if (Object.keys(body).some(key => !["snapshot", "revision", "source_tools", "added_tools", "catalog_digest"].includes(key))
    || body.snapshot !== snapshot.digest || !Array.isArray(body.source_tools) || body.source_tools.length !== snapshot.configuration.tools.length
    || body.catalog_digest !== undefined && (typeof body.catalog_digest !== "string" || !/^[a-f0-9]{64}$/.test(body.catalog_digest))
    || !Array.isArray(body.added_tools) || body.added_tools.length > 1000) throw invalid();
  const names = new Set(snapshot.configuration.tools.map(tool => tool.name));
  const source_tools: SourceToolChoice[] = body.source_tools.map(value => {
    if (!isObject(value) || Object.keys(value).some(key => !["name", "selected", "tools"].includes(key))
      || typeof value.name !== "string" || !names.delete(value.name) || typeof value.selected !== "boolean"
      || value.tools !== undefined && (!Array.isArray(value.tools) || value.tools.length > 1000
        || value.tools.some(name => typeof name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) || new Set(value.tools).size !== value.tools.length)) throw invalid();
    if (!value.selected || Array.isArray(value.tools) && !value.tools.length) return { name: value.name, selected: false };
    return { name: value.name, selected: true, ...(value.tools === undefined ? {} : { tools: [...value.tools as string[]].sort() }) };
  }).sort((a, b) => a.name.localeCompare(b.name));
  if (names.size || body.added_tools.some(name => typeof name !== "string" || name.includes("*") || !mcpNameOf(name) && !monidNameOf(name))
    || new Set(body.added_tools).size !== body.added_tools.length) throw invalid();
  return { snapshot: snapshot.digest, source_tools, added_tools: [...body.added_tools as string[]].sort(), ...(typeof body.catalog_digest === "string" ? { catalog_digest: body.catalog_digest } : {}),
    ...(previous?.snapshot === snapshot.digest && previous.native_exclusions?.length ? { native_exclusions: [...previous.native_exclusions] } : {}) };
}

/** Destination consent applies only to the reviewed immutable setup; it cannot resolve unknown native evidence. */
export function destinationNativeExclusions(value: unknown, snapshot: SourceSnapshot): DestinationNativeExclusion[] {
  if (snapshot.scope !== "setup" || sourceRuntimeProtocol(snapshot.source.runtime) !== "codex-json" || !snapshot.complete
    || snapshot.blockers.length || !snapshot.configuration.native_tools?.complete || !Array.isArray(value)
    || value.length > 1 || value.some(name => name !== "subagents"))
    throw new ApiError("input_invalid", "Choose only supported native omissions for a complete Codex setup.");
  return [...value] as DestinationNativeExclusion[];
}

export function sourceNativeExclusionChoice(body: Record<string, unknown>, snapshot: SourceSnapshot, previous: SourceToolSelectionRecord): SourceToolSelection {
  if (Object.keys(body).some(key => !["snapshot", "revision", "native_exclusions"].includes(key)))
    throw new ApiError("input_invalid", "Choose only the reviewed source, revision and native omissions.");
  const omitted = destinationNativeExclusions(body.native_exclusions, snapshot);
  const { native_exclusions: _prior, ...kept } = selectionForSnapshot(previous, snapshot);
  return { ...kept, ...(omitted.length ? { native_exclusions: omitted } : {}) };
}

export const inheritedToolSelection = (snapshot: SourceSnapshot): SourceToolSelection => ({ snapshot: snapshot.digest,
  source_tools: snapshot.configuration.tools.map(tool => ({ name: tool.name, selected: true })), added_tools: [] });
export async function readToolSelection(store: Store, id: string): Promise<SourceToolSelectionRecord> {
  return await store.settings.get(toolSelectionKey(id)) as SourceToolSelectionRecord | undefined ?? {};
}
/** Preparation and admission need a durable empty row to guard a concurrent first selection. */
export async function guardedToolSelection(store: Store, id: string): Promise<{ record: SourceToolSelectionRecord; guards: SettingsGuard[] }> {
  const key = toolSelectionKey(id), record = await store.settings.putIfAbsent(key, {}) as SourceToolSelectionRecord;
  return { record, guards: [{ key, fields: { ...record, selection: record.selection, catalog: record.catalog, stage: record.stage } }] };
}
export function selectionForSnapshot(record: SourceToolSelectionRecord, snapshot: SourceSnapshot): SourceToolSelection {
  if (record.selection && record.selection.snapshot !== snapshot.digest) throw toolSelectionRefusal();
  return record.selection ?? inheritedToolSelection(snapshot);
}

export async function saveToolSelection(store: Store, id: string, selection: SourceToolSelection, catalog: Record<string, string>, refresh?: () => Promise<void>, expected?: SourceToolSelectionRecord): Promise<void> {
  const key = toolSelectionKey(id), previous = await store.settings.get(key), before = (await store.agents.get(id))?.currentRevision;
  if (expected && canonical(previous ?? {}) !== canonical(expected)) throw new ApiError("precondition_failed", "The tool choices changed; review them and try again.");
  const next: SourceToolSelectionRecord = { selection, catalog };
  if (canonical(previous) === canonical(next)) return;
  const staged = { ...next, stage: uuidv7() };
  const saved = previous === undefined ? canonical(await store.settings.putIfAbsent(key, staged)) === canonical(staged)
    : await store.settings.replaceIf(key, previous, staged);
  if (!saved) throw new ApiError("precondition_failed", "The tool choices changed; review them and try again.");
  try {
    await refresh?.();
    if (!await store.settings.replaceIf(key, staged, next)) throw new ApiError("precondition_failed", "The tool choices changed while applying them.");
  } catch (error) {
    // An uncertain revision commit must retain its non-ready stage; never roll back its authority.
    if ((await store.agents.get(id))?.currentRevision === before) {
      if (previous === undefined) await store.settings.removeIf(key, staged); else await store.settings.replaceIf(key, staged, previous);
    }
    if (error instanceof RevisionMoved || error instanceof StoreConstraint)
      throw new ApiError("precondition_failed", "The source or destination changed while applying tool choices; review the current setup and retry.");
    if (error instanceof ActiveRuns) throw new ApiError("agent_not_runnable", "Finish this agent's active runs before changing native omissions.");
    throw error;
  }
}

/** Old revisions cannot restore deselected tools. Already admitted runs retain their pinned selection. */
export async function toolSelectionRunGuards(store: Store, id: string, body: unknown): Promise<SettingsGuard[]> {
  const { record, guards } = await guardedToolSelection(store, id), source = sourceSyncOf(body);
  if (!source || record.stage || record.selection && record.selection.snapshot !== source.snapshot
    || source.toolSelection !== toolSelectionDigest(record)) throw toolSelectionRefusal();
  return guards;
}
