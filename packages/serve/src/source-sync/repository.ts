/** Destination-owned repository access is separate from source files, tools and credentials. */
import { createHash } from "node:crypto";
import { ApiError } from "../errors.js";
import { uuidv7 } from "../ids.js";
import { composioMadeKey, composioPerRun, recordedMade, COMPOSIO_ORIGIN } from "../composio-made.js";
import { mcpSourceKey, savedByToken, sourceOf } from "../mcp-sources.js";
import { canonical, isObject } from "../store/agent-body.js";
import type { McpGuard, McpServerRow, SettingsGuard, Store } from "../store/store.js";
import type { ToolSettingsMap } from "../tool-plane.js";

export const REPOSITORY_READ_TOOL = "GITHUB_GET_REPOSITORY_CONTENT";
export const repositoryKey = (id: string): string => `source-sync.repository.${id}`;
export type RepositorySelection = { server: string; owner: string; repo: string; ref: string };
export type RepositoryChoice = RepositorySelection | { pending: true } | { remove: true };
type Binding = { retired?: string[]; state: "pending" | "removed" | "bound"; stage?: string; selection?: RepositorySelection; stamp?: string; source?: Record<string, unknown>; made?: Record<string, unknown> };
export type RepositoryStatus = { provider: "github"; access: "read"; state: "pending" | "ready" | "needs_attention" } & Partial<RepositorySelection>;
const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const rowStamp = (row: McpServerRow) => hash({ name: row.name, created: row.createdAt, url: row.url, auth: row.auth, credential: row.credentialChangedAt, tools: row.tools, sealed: row.sealed });
const refusal = () => new ApiError("agent_not_runnable", "Choose and verify the repository's per-run GitHub connection before continuing.");

export function repositoryChoice(body: Record<string, unknown>): RepositoryChoice {
  const rest = Object.keys(body).filter(key => !["snapshot", "revision"].includes(key));
  if (rest.length === 1 && body.pending === true) return { pending: true };
  if (rest.length === 1 && body.remove === true) return { remove: true };
  const valid = (value: unknown, re: RegExp): value is string => typeof value === "string" && re.test(value);
  if (rest.length !== 4 || rest.some(key => !["server", "owner", "repo", "ref"].includes(key))
    || !valid(body.server, /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)
    || !valid(body.owner, /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/)
    || !valid(body.repo, /^[A-Za-z0-9_.-]{1,100}$/) || body.repo === "." || body.repo === ".."
    || !valid(body.ref, /^[a-f0-9]{40}$/)) throw new ApiError("input_invalid", "Choose one GitHub owner, repository and immutable commit, or explicitly mark repository setup pending or removed.");
  return { server: body.server, owner: body.owner, repo: body.repo, ref: body.ref };
}
function catalog(row: McpServerRow): void {
  const tool = Array.isArray(row.tools) && row.tools.find((item: unknown) => isObject(item) && item.name === REPOSITORY_READ_TOOL);
  const schema = isObject(tool) && tool.input_schema;
  const fields = ["owner", "repo", "path", "ref"];
  const properties = isObject(schema) && isObject(schema.properties) ? schema.properties : {};
  const required = isObject(schema) && Array.isArray(schema.required) ? schema.required : [];
  if (!isObject(schema) || schema.type !== "object"
    || Object.keys(schema).some(key => ["anyOf", "oneOf", "allOf", "$ref", "patternProperties"].includes(key))
    || Object.keys(properties).length !== fields.length
    || fields.some(key => !isObject(properties[key]) || properties[key].type !== "string")
    || ["owner", "repo", "path"].some(key => !required.includes(key)) || required.some(key => !fields.includes(String(key))))
    throw new ApiError("input_invalid", "Refresh the verified GitHub repository-content operation; its owner, repo, path and ref schema must be complete.");
}

async function verified(store: Store, selection: RepositorySelection, tokenOwned: boolean) {
  const row = await store.mcp.server(selection.server);
  if (!row) throw refusal();
  const sourceKey = mcpSourceKey(row.name), madeKey = composioMadeKey(row.name);
  const source = await store.settings.get(sourceKey), made = await store.settings.get(madeKey);
  let address: URL;
  try { address = new URL(row.url); } catch { throw refusal(); }
  const origin = sourceOf(row, source), facts = recordedMade(made, row.createdAt);
  if (origin.source !== "composio" || origin.toolkit !== "github" || !composioPerRun(row, made) || row.sealed !== null
    || facts?.key_env !== "COMPOSIO_API_KEY" || facts.user !== "per_run" || facts.accounts.length || address.origin !== COMPOSIO_ORIGIN || address.username || address.password || address.hash || address.searchParams.has("user_id") || address.searchParams.has("connected_account_id")
    || !isObject(source) || !isObject(made)) throw refusal();
  if (tokenOwned && !savedByToken(source, row.createdAt)) throw new ApiError("forbidden", "The API token can select only a per-run repository connection it registered.");
  catalog(row);
  return { row, source, made, guards: [{ key: sourceKey, fields: source }, { key: madeKey, fields: made }] satisfies SettingsGuard[] };
}
export async function sourceRepository(store: Store, id: string): Promise<RepositoryStatus | undefined> {
  const value = await store.settings.get(repositoryKey(id)) as Binding | undefined;
  if (!value || value.state === "removed" && !value.stage) return undefined;
  const basic = { provider: "github", access: "read" } as const;
  if (value.state === "pending") return { ...basic, state: "pending" };
  let ready = false;
  if (value.selection) try {
    const current = await verified(store, value.selection, false);
    ready = !value.stage && rowStamp(current.row) === value.stamp && canonical(current.source) === canonical(value.source) && canonical(current.made) === canonical(value.made);
  } catch (error) { if (!(error instanceof ApiError)) throw error; }
  return { ...basic, ...value.selection, state: ready ? "ready" : "needs_attention" };
}
export async function repositoryAddition(store: Store, id: string): Promise<{ tools: string[]; instructions?: string; toolSettings?: ToolSettingsMap; guards: SettingsGuard[]; mcpGuards?: McpGuard[] } | { blockers: { code: string; message: string }[] }> {
  const key = repositoryKey(id);
  // A durable empty row lets cutover guard concurrent opt-in, without inventing a repository requirement.
  const value = await store.settings.putIfAbsent(key, { state: "removed" }) as Binding;
  const guards: SettingsGuard[] = [{ key, fields: { ...value, stage: value.stage } }];
  if (value.state === "removed") return { tools: [], guards };
  const blocked = { blockers: [{ code: "repository_connection", message: "Complete the optional repository connection you selected, or explicitly remove it before finishing setup." }] };
  if (value.state !== "bound" || !value.selection) return blocked;
  try {
    const current = await verified(store, value.selection, false);
    if (rowStamp(current.row) !== value.stamp || canonical(current.source) !== canonical(value.source) || canonical(current.made) !== canonical(value.made)) return blocked;
    const { server, owner, repo, ref } = value.selection, name = `mcp:${server}/${REPOSITORY_READ_TOOL}`;
    return { tools: [name], instructions: `Destination repository access: use ${name} to read ${owner}/${repo} at immutable commit ${ref}. Always pass owner=${JSON.stringify(owner)}, repo=${JSON.stringify(repo)}, ref=${JSON.stringify(ref)}. Set path to an empty string to list the root, or a safe relative file/directory path. This grants read-only contents and directory listings; no checkout or repository write is granted.`, toolSettings: { [name]: { pin: { owner, repo, ref, path: { relative_path: true } } } }, guards: [...guards, ...current.guards],
      mcpGuards: [{ name: current.row.name, url: current.row.url, auth: current.row.auth, credentialChangedAt: current.row.credentialChangedAt, tools: current.row.tools, sealed: current.row.sealed }] };
  } catch (error) { if (!(error instanceof ApiError)) throw error; return blocked; }
}
export async function bindSourceRepository(store: Store, id: string, choice: RepositoryChoice, tokenOwned: boolean, refresh?: (guard: SettingsGuard) => Promise<void>, options: { refreshPending?: boolean } = {}): Promise<void> {
  let next: Binding;
  if ("pending" in choice) next = { state: "pending" };
  else if ("remove" in choice) next = { state: "removed" };
  else {
    const checked = await verified(store, choice, tokenOwned);
    next = { state: "bound", selection: choice, stamp: rowStamp(checked.row), source: checked.source, made: checked.made };
  }
  const key = repositoryKey(id), previous = await store.settings.get(key), revision = (await store.agents.get(id))?.currentRevision;
  const prior = previous as Binding | undefined;
  const retired = [...new Set([...(prior?.retired ?? []), ...(prior?.selection ? [`mcp:${prior.selection.server}/${REPOSITORY_READ_TOOL}`] : [])])];
  if (retired.length) next.retired = retired;
  const stage = { ...next, stage: uuidv7() };
  const saved = previous === undefined ? canonical(await store.settings.putIfAbsent(key, stage)) === canonical(stage) : await store.settings.replaceIf(key, previous, stage);
  if (!saved) throw new ApiError("precondition_failed", "The repository selection changed; review it and retry.");
  try {
    // Pending is an explicit requirement, not an executable tool grant. It blocks future Move/readiness.
    if (refresh && (next.state !== "pending" || options.refreshPending)) await refresh({ key, fields: stage });
    if (!await store.settings.replaceIf(key, stage, next)) throw new ApiError("precondition_failed", "The repository selection changed while applying it.");
  } catch (error) {
    if ((await store.agents.get(id))?.currentRevision === revision) {
      if (previous === undefined) await store.settings.removeIf(key, stage); else await store.settings.replaceIf(key, stage, previous);
    }
    throw error;
  }
}

/** New runs use the current reviewed grant; already running turns keep their revision's immutable scope. */
export async function repositoryRunGuards(store: Store, id: string, body: unknown): Promise<SettingsGuard[]> {
  const addition = await repositoryAddition(store, id);
  if ("blockers" in addition) throw refusal();
  const value = addition.guards[0]!.fields as Binding;
  if (value.stage || value.state === "pending" || !isObject(body) || !Array.isArray(body.tools)) throw refusal();
  if (value.retired?.some(name => !addition.tools.includes(name) && (body.tools as unknown[]).includes(name))) throw refusal();
  for (const name of addition.tools) {
    const setting = isObject(body.toolSettings) ? body.toolSettings[name] : undefined;
    if (!body.tools.includes(name) || !isObject(setting) || canonical(setting.pin) !== canonical(addition.toolSettings?.[name]?.pin)) throw refusal();
  }
  return addition.guards;
}
