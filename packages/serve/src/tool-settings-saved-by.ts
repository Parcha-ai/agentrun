// Who saved each of the server's tool settings: for each settings key (a tool's own, an MCP server's wildcard) the value
// its last change gave it and whether that was the owner in their signed-in session or a program (a token, a key). A
// question already put to a person is answered by a setting only where the owner saved that setting (ownerAnswers); a
// program's save decides new calls alone. The marks are a row of their own beside the settings, written before them, and
// each counts only while the setting still has the value it was written with: a save cut half way, or one by a server
// that keeps no marks, leaves a value with no mark that counts, and its questions wait for their person.
import type { Approvals } from "./approvals.js";
import type { Settings } from "./store/index.js";
import { type PermissionSettings, permissionFrom, permissionKeys, SHELL_FAMILY, type ToolEffect } from "./tool-gate.js";

/** Who a save was by: the owner in their password session, or anything else that may save settings. */
export type SavedBy = "owner" | "program";

/** What of a setting decides whether a call is asked about: an empty one is a key with neither. */
type Decides = { readonly permission?: string; readonly allow_reads?: true };
type Mark = { readonly by: SavedBy; readonly value: Decides };
export type SavedByMap = Readonly<Record<string, Mark>>;
type Deciding = Readonly<Record<string, { readonly permission?: string; readonly allow_reads?: boolean } | undefined>>;

/** The key the marks live under in the one store (store.settings), beside the tool settings' own. */
export const TOOL_SETTINGS_SAVED_BY_KEY = "tool-settings-saved-by";

const at = <T>(map: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);
const decides = (map: Deciding, key: string): Decides => {
  const setting = at(map, key);
  return { ...(setting?.permission !== undefined ? { permission: setting.permission } : {}), ...(setting?.allow_reads === true ? { allow_reads: true as const } : {}) };
};
const same = (one: Decides, other: Decides): boolean => one.permission === other.permission && one.allow_reads === other.allow_reads;

/** The marks as kept; an entry that does not read as one is none. */
export async function loadSavedBy(store: { settings: Pick<Settings, "get"> }): Promise<SavedByMap> {
  const row = await store.settings.get(TOOL_SETTINGS_SAVED_BY_KEY);
  if (typeof row !== "object" || row === null || Array.isArray(row)) return {};
  return Object.fromEntries(Object.entries(row as Record<string, Partial<Mark> | null>).flatMap(([key, mark]) =>
    (mark?.by === "owner" || mark?.by === "program") && typeof mark.value === "object" && mark.value !== null ? [[key, { by: mark.by, value: mark.value }]] : []));
}

/** The marks once a save by `by` turned `before` into `after`: a value it changed, one it took away among them, is its
 *  saver's; one it left as it was keeps its mark, where that mark is of this value. */
export function savedByAfter(marks: SavedByMap, before: Deciding, after: Deciding, by: SavedBy): SavedByMap {
  return Object.fromEntries([...new Set([...Object.keys(marks), ...Object.keys(before), ...Object.keys(after)])].flatMap((key) => {
    const [was, now, mark] = [decides(before, key), decides(after, key), at(marks, key)];
    if (!same(was, now)) return [[key, { by, value: now }]];
    return mark && same(mark.value, now) ? [[key, mark]] : [];
  }));
}

/** The settings a waiting question is read by: the server's, their marks, and its run's own over them. */
export type Answering = {
  readonly server: PermissionSettings;
  readonly savedBy: SavedByMap;
  readonly agent?: PermissionSettings;
  readonly approvals?: Approvals;
  readonly effectOf?: (tool: string) => ToolEffect | undefined;
};

/** Whether the settings let `tool` run on the owner's word: "owner", they allow it and each server setting that decides
 *  it is the owner's as it stands; "unsaved", they allow it and no server setting says so; "waits" for anything else. */
function allowedBy(tool: string, { server, savedBy, agent = {}, approvals, effectOf }: Answering): "owner" | "unsaved" | "waits" {
  const { permission, from } = permissionFrom(tool, server, agent, approvals, {}, effectOf?.(tool));
  if (permission !== "allow") return "waits";
  if (from === "agent") return "unsaved";
  let owner = false;
  // Most specific first, down to the key that sets the permission: a key above it that sets none may have been taken
  // away. An ask the approvals lifted ("unattended") was held by any of them, so all are read.
  for (const key of permissionKeys(Object.hasOwn(SHELL_FAMILY, tool) ? SHELL_FAMILY[tool]! : tool)) {
    const [now, mark] = [decides(server as Deciding, key), at(savedBy, key)];
    if (mark ? mark.by !== "owner" || !same(mark.value, now) : !same(now, {})) return "waits";
    owner ||= mark !== undefined;
    if (now.permission !== undefined && from !== "unattended") break;
  }
  return owner ? "owner" : "unsaved";
}

/** Whether the owner's saved settings answer a question already put to a person, asked of `tool` (its settings key, as
 *  the ask names it), its card naming the tools `named` (learned-workflow.ts namedOnCard). The one rule a save's wake
 *  (settings-wake.ts) and every claim's gate (runner/adapter-run-spec.ts) read. */
export function ownerAnswers({ tool, named }: { readonly tool: string; readonly named: readonly string[] }, settings: Answering): boolean {
  const own = allowedBy(tool, settings);
  return named.length ? own !== "waits" && named.every((one) => allowedBy(one, settings) === "owner") : own === "owner";
}
