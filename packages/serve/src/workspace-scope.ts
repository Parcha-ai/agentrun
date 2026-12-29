// A request's workspace: an opaque name a backend in front of an API-only server (AGENTRUN_API_ONLY=1) sends in the
// AgentRun-Workspace header, so each of its tenants sees and makes only its own agents, runs, imported template
// packages, uploaded files and the triggers on its agents. The server keeps nothing about who the tenant is: the backend authenticates its callers, and this server
// trusts the name because a server token (AGENTRUN_TOKENS) opened the request. A token named in AGENTRUN_WORKSPACE_TOKENS
// must send it on every request, so a backend that forgot it is refused, never handed every tenant's rows. A request
// with no header is served as before, every row in reach.
//
// A scoped request is served only for an operation in WORKSPACE_ROUTES (api-only.ts); a row of another workspace reads as
// a missing one, with the same 404; lists hold the workspace's rows alone; what it makes is stamped with the workspace.
//
// Beside it the backend may send the workspace's account in the AgentRun-Account header: another opaque name, the same for
// every workspace one owner holds. It scopes nothing (no read, list or write changes by it) and is never answered back: the
// work every workspace shares (the MCP listing check's worker, mcp-listing-pool.ts) is taken in turns by account first,
// then by workspace within each, so an owner of many workspaces has the one turn. Taken as the workspace is, and only
// beside it.
import { AsyncLocalStorage } from "node:async_hooks";
import { API_ONLY_ENV } from "./env-switch.js";
import { GITHUB_UNUSABLE } from "./runner/mcp-github.js";
import type { Settings } from "./store/index.js";

/** The header a scoped request carries, as its words name it, and lower case, as Node keeps request headers. */
export const WORKSPACE_NAME = "AgentRun-Workspace";
export const WORKSPACE_HEADER = "agentrun-workspace";
/** The header naming a scoped request's account, as its words name it, and lower case; a name of the same form. */
export const ACCOUNT_NAME = "AgentRun-Account";
export const ACCOUNT_HEADER = "agentrun-account";
/** The token ids (AGENTRUN_TOKENS) that must carry the header. */
export const WORKSPACE_TOKENS_ENV = "AGENTRUN_WORKSPACE_TOKENS";
/** A workspace's name: 1 to 128 letters, digits, `:`, `.`, `_` or `-`. */
export const WORKSPACE = /^[A-Za-z0-9:._-]{1,128}$/;
/** Why a scoped request has no GitHub: the server's App is its operator's, and a workspace never uses it. The words its
 *  runs are refused in, so a workspace hears one reason. */
export const WORKSPACE_NO_GITHUB = GITHUB_UNUSABLE.inWorkspace;

const scope = new AsyncLocalStorage<string>();
const accountScope = new AsyncLocalStorage<string>();

/** The workspace of the request being served, or undefined for an unscoped one. */
export const workspaceNow = (): string | undefined => scope.getStore();

/** The account the request being served named beside its workspace (ACCOUNT_NAME), or undefined: none named, or unscoped. */
export const accountNow = (): string | undefined => accountScope.getStore();

/** `work` run as a request in `workspace` (unscoped when undefined), of `account` when given (only beside a workspace). */
export const inWorkspace = <T>(workspace: string | undefined, work: () => T, account?: string): T =>
  workspace === undefined ? work() : scope.run(workspace, () => (account === undefined ? accountScope.exit(work) : accountScope.run(account, work)));

/** `work` run as no request's, whatever request is being served: the server's own work that outlives a request (a timer
 *  one armed), which acts for every workspace and so for no account. */
export const outsideWorkspace = <T>(work: () => T): T => scope.exit(() => accountScope.exit(work));

/** Whether a row in `held` (null: in none) is out of reach of the request being served: never for an unscoped one. */
export const outOfScope = (held: string | null | undefined): boolean => {
  const workspace = workspaceNow();
  return workspace !== undefined && held !== workspace;
};

/** An idempotency slot's prefix: the request's workspace, so one workspace's key never replays another's answer. */
export const scopedSlot = (slot: string): string => {
  const workspace = workspaceNow();
  return workspace === undefined ? slot : `${workspace}|${slot}`;
};

/** The request path an idempotency slot (`[<workspace>|]<path>\n<key>`) was kept for, its workspace cut. */
export const slotPath = (slot: string): string => {
  const path = slot.slice(0, slot.indexOf("\n"));
  return path.startsWith("/") ? path : path.slice(path.indexOf("|") + 1);
};

/** AGENTRUN_WORKSPACE_TOKENS' ids: separated by commas or whitespace; none when unset. */
export const workspaceTokenIds = (text: string | undefined): string[] => [...new Set((text ?? "").split(/[\s,]+/).filter((id) => id !== ""))];

/** The token ids of AGENTRUN_WORKSPACE_TOKENS (workspaceTokenIds), each one of `known` (the ids of the tokens the server
 *  takes). Throws, in words that name the variable, on an id no token has or on a server that is not API-only
 *  (`apiOnly`), where the header is refused. */
export function workspaceTokensFrom(text: string | undefined, known: readonly string[], apiOnly: boolean): string[] {
  const ids = workspaceTokenIds(text);
  if (ids.length === 0) return [];
  if (!apiOnly) throw new Error(`${WORKSPACE_TOKENS_ENV} is set on a server that is not API-only: set ${API_ONLY_ENV}=1, where a request's workspace is taken, or unset it`);
  const unknown = ids.filter((id) => !known.includes(id));
  if (unknown.length) throw new Error(`${WORKSPACE_TOKENS_ENV} names ${unknown.join(", ")}, which no token in AGENTRUN_TOKENS is`);
  return ids;
}

type ScopedSettings = Pick<Settings, "get" | "put" | "putIfAbsent" | "replaceIf" | "removeIf" | "all">;

/** `settings` as the request being served keeps them: an unscoped request's keys as they are, a scoped one's under
 *  `<namespace>|<workspace>|`, which no unscoped key starts with and no other workspace's either (a workspace's name
 *  has no `|`). `namespace` is the keys' own first segment (suggestions, say), so the rows of one feature stay together. */
export function scopedSettings(settings: ScopedSettings, namespace: string): ScopedSettings {
  const lead = () => {
    const workspace = workspaceNow();
    return workspace === undefined ? "" : `${namespace}|${workspace}|`;
  };
  return {
    get: (key) => settings.get(lead() + key),
    put: (key, value) => settings.put(lead() + key, value),
    putIfAbsent: (key, value, capacity, claim) => settings.putIfAbsent(lead() + key, value, capacity && { ...capacity, prefix: lead() + capacity.prefix }, claim),
    replaceIf: (key, was, value, claim, guards) => settings.replaceIf(lead() + key, was, value, claim, guards?.map((guard) => ({ ...guard, key: lead() + guard.key }))),
    removeIf: (key, was) => settings.removeIf(lead() + key, was),
    all: async (filter) => {
      const at = lead();
      const rows = await settings.all(filter ? { ...filter, prefix: at + filter.prefix } : at ? { prefix: at } : undefined);
      return rows.map((row) => ({ ...row, key: row.key.slice(at.length) }));
    },
  };
}
