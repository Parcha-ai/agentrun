// Who saved each of the server's tool settings: for each settings key (a tool's own, an MCP server's wildcard), of its
// permission and of its Allow reads apart, the value its last change gave it and whether that was the owner in their signed-in session or a program (a token, a key). A
// question already put to a person is answered by a setting only where the owner saved that setting (ownerAnswers); a
// program's save decides new calls alone. The marks are a row of their own beside the settings, written before them, and
// each counts only while the setting still has the value it was written with: a save cut half way, or one by a server
// that keeps no marks, leaves a value with no mark that counts, and its questions wait for their person.
import type { Approvals } from "./approvals.js";
import type { Settings } from "./store/index.js";
import { type PermissionSettings, permissionFrom, permissionKeys, SHELL_FAMILY, type ToolEffect } from "./tool-gate.js";
import { isObject } from "./validate.js";

/** Who a save was by: the owner in their password session, or anything else that may save settings. */
export type SavedBy = "owner" | "program";

/** What of a setting decides whether a call is asked about: its permission, and a server's Allow reads. Each has a mark of
 *  its own, so a save of one never vouches for the other. */
const FIELDS = ["permission", "allow_reads"] as const;
type Field = (typeof FIELDS)[number];
type Value = string | true | null;
type Mark = { readonly by: SavedBy; /** null: not set. */ readonly value: Value };
type Marks = Partial<Readonly<Record<Field, Mark>>>;
export type SavedByMap = Readonly<Record<string, Marks>>;
type Deciding = Readonly<Record<string, { readonly permission?: string; readonly allow_reads?: boolean } | undefined>>;

/** The key the marks live under in the one store (store.settings), beside the tool settings' own. */
export const TOOL_SETTINGS_SAVED_BY_KEY = "tool-settings-saved-by";

const at = <T>(map: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);
const valueOf = (map: Deciding, key: string, field: Field): Value => {
  const setting = at(map, key);
  return field === "permission" ? (setting?.permission ?? null) : setting?.allow_reads === true ? true : null;
};
/** The marks `markOf` gives each field, none for a field it gives none; undefined for a key left with none. */
const marksOf = (markOf: (field: Field) => Mark | undefined): Marks | undefined => {
  const marks = Object.fromEntries(FIELDS.flatMap((field) => { const mark = markOf(field); return mark ? [[field, mark]] : []; }));
  return Object.keys(marks).length ? marks : undefined;
};
const readMark = (mark: unknown): Mark | undefined =>
  isObject(mark) && (mark.by === "owner" || mark.by === "program") && (mark.value === null || mark.value === true || typeof mark.value === "string") ? { by: mark.by, value: mark.value } : undefined;

/** The marks as kept; an entry that does not read as one is none. */
export async function loadSavedBy(store: { settings: Pick<Settings, "get"> }): Promise<SavedByMap> {
  const row = await store.settings.get(TOOL_SETTINGS_SAVED_BY_KEY);
  return Object.fromEntries(Object.entries(isObject(row) ? row : {}).flatMap(([key, kept]) => {
    const marks = isObject(kept) ? marksOf((field) => readMark(kept[field])) : undefined;
    return marks ? [[key, marks]] : [];
  }));
}

/** The marks once a save by `by` turned `before` into `after`: a value it changed, one it took away among them, is its
 *  saver's; one it left as it was keeps its mark, where that mark is of this value. */
export function savedByAfter(kept: SavedByMap, before: Deciding, after: Deciding, by: SavedBy): SavedByMap {
  return Object.fromEntries([...new Set([...Object.keys(kept), ...Object.keys(before), ...Object.keys(after)])].flatMap((key) => {
    const marks = marksOf((field) => {
      const [value, mark] = [valueOf(after, key, field), at(kept, key)?.[field]];
      if (value !== valueOf(before, key, field)) return { by, value };
      return mark?.value === value ? mark : undefined;
    });
    return marks ? [[key, marks]] : [];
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
  if (permissionFrom(tool, server, agent, approvals, {}, effectOf?.(tool)).permission !== "allow") return "waits";
  // Allow reads counts only where it is what lets the call run: beside a permission that allows it anyway, it says nothing.
  const { permission, from } = permissionFrom(tool, server, agent, approvals);
  const lifted = permission !== "allow";
  if (!lifted && from === "agent") return "unsaved";
  let owner = false;
  // Most specific first, down to the key that sets the permission: a key above it that sets none may have been taken
  // away. An ask the approvals lifted ("unattended") was held by any of them, so all are read.
  for (const key of permissionKeys(Object.hasOwn(SHELL_FAMILY, tool) ? SHELL_FAMILY[tool]! : tool)) {
    for (const field of lifted ? FIELDS : FIELDS.slice(0, 1)) {
      const [now, mark] = [valueOf(server as Deciding, key, field), at(savedBy, key)?.[field]];
      if (mark ? mark.by !== "owner" || mark.value !== now : now !== null) return "waits";
      owner ||= mark !== undefined;
    }
    if (valueOf(server as Deciding, key, "permission") !== null && from !== "unattended") break;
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
