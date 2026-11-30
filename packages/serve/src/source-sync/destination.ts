/** Resolve source requirements against this server's ordinary model, tool and execution registries. */
import { createHash } from "node:crypto";
import { sourceSyncOf } from "./types.js";
import { uuidv7 } from "../ids.js";
import { ApiError } from "../errors.js";
import { factsOf, harnessForSourceProtocol } from "../harness-table.js";
import { SOURCE_RUNTIME_FACTS } from "../native/runtimes.js";
import { sourceRuntimeProtocol } from "../native/source-snapshot-types.js";
import { SOURCE_CODEX_THINKING } from "../native/source-codex-config.js";
import { chooseModel } from "../model.js";
import { formOf, pickerCandidates } from "../model-form.js";
import type { SourceSnapshot, SourceSnapshotTool } from "../native/source-snapshot-types.js";
import { missingMcpTools, nativeToolNames, selectedMcpTool, sourceMcpSelection } from "../native/source-mcp-selection.js";
import { resourceToolOperation } from "../mcp-resources.js";
import { mcpSourceKey, savedByToken } from "../mcp-sources.js";
import { BOX_IDS, type BoxOffer } from "../place-offers.js";
import { NEW_AGENT_TOOLS, type Place } from "../place.js";
import { isAskable, isHostTool } from "../tool-list.js";
import { wireOf } from "../wires.js";
import { canonical, isObject } from "../store/agent-body.js";
import type { McpGuard, McpServerRow, SettingsGuard, Store } from "../store/store.js";
import { repositoryAddition } from "./repository.js";
import type { SourcePreparationDeps } from "./prepare.js";
import { mcpEndpointFingerprint, MCP_ENDPOINT_FINGERPRINT } from "../seal-key.js";
import { MCP_SERVER_NAME, mcpNameOf } from "../tool-names.js";
import { destinationNativeExclusions, guardedToolSelection, inheritedToolSelection, readToolSelection, selectionForSnapshot, toolSelectionDigest, toolSelectionRefusal, type SourceToolSelection, type DestinationNativeExclusion } from "./tool-selection.js";

const digest = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");
const bindingKey = (agentId: string, name: string): string => `source-sync.tool.${agentId}.${digest(name)}`;
const stamp = (row: McpServerRow) => ({ url: row.url, auth: row.auth, credential: row.credentialChangedAt, sealedHash: row.sealed ? createHash("sha256").update(row.sealed).digest("hex") : null, tools: digest(row.tools) });
const refused = (code: string, message: string, path?: string) => ({ blockers: [{ code, message, ...(path ? { path } : {}) }] });
export type SourceToolEquivalent = { source_url: string; requirement_digest: string; endpoint_fingerprint: string };
type ToolBinding = { retired?: string[]; pending?: string; requirement: string; server: string; stamp: ReturnType<typeof stamp>; equivalent?: SourceToolEquivalent;
  owner?: { key: string; fields: { of: number; by: "token" } } };
const bindingServer = (name: unknown): name is string => typeof name === "string" && MCP_SERVER_NAME.test(name);
const retiredServers = (value: unknown): value is string[] | undefined => value === undefined
  || Array.isArray(value) && value.every(bindingServer);
const ownsBinding = async (store: Store, binding: ToolBinding): Promise<boolean> => !binding.owner
  || isObject(binding.owner) && typeof binding.owner.key === "string" && isObject(binding.owner.fields)
    && savedByToken(await store.settings.get(binding.owner.key), binding.owner.fields.of);
/** New admissions use the currently applied source account scope; ordinary edits retain that baseline. */
export async function sourceToolRunGuards(store: Store, agentId: string, body: unknown, currentBody: unknown, snapshot: SourceSnapshot): Promise<{ settingsGuards: SettingsGuard[]; mcpGuards: McpGuard[] }> {
  const source = sourceSyncOf(body), current = sourceSyncOf(currentBody);
  if (!source || !current || source.id !== current.id || source.snapshot !== current.snapshot || source.configuration !== current.configuration
    || snapshot.digest !== source.snapshot || !isObject(body) || !Array.isArray(body.tools)) throw toolSelectionRefusal();
  const tools = body.tools;
  const selection = selectionForSnapshot(await readToolSelection(store, agentId), snapshot);
  const settingsGuards: SettingsGuard[] = [], mcpGuards: McpGuard[] = [], allowedGrants = new Set<string>(), currentServers = new Set<string>(), retired = new Set<string>();
  for (const requirement of snapshot.configuration.tools) {
    const choice = selection.source_tools.find(tool => tool.name === requirement.name);
    if (!choice) throw toolSelectionRefusal();
    if (!choice.selected) continue;
    const key = bindingKey(agentId, requirement.name), binding = await store.settings.get(key) as ToolBinding | undefined;
    const row = binding && await store.mcp.server(binding.server);
    if (!binding || !bindingServer(binding.server) || !retiredServers(binding.retired) || binding.pending || binding.requirement !== digest(requirement) || !row || canonical(stamp(row)) !== canonical(binding.stamp)
      || needsSignIn(requirement, row, binding) || !await ownsBinding(store, binding)) throw toolSelectionRefusal();
    if (binding.owner && (!isObject(binding.owner) || binding.owner.key !== mcpSourceKey(row.name) || !isObject(binding.owner.fields)
      || binding.owner.fields.of !== row.createdAt || binding.owner.fields.by !== "token")) throw toolSelectionRefusal();
    const eligible = selectedTools(requirement, row);
    if (choice.tools?.some(name => !eligible.includes(`mcp:${row.name}/${name}`))) throw toolSelectionRefusal();
    const allowed = choice.tools ? eligible.filter(name => choice.tools!.includes(name.slice(`mcp:${row.name}/`.length))) : eligible;
    if (allowed.some(name => !tools.includes(name))) throw toolSelectionRefusal();
    currentServers.add(row.name);
    allowed.forEach(name => allowedGrants.add(name));
    binding.retired?.forEach(name => retired.add(name));
    settingsGuards.push({ key, fields: { ...binding, pending: binding.pending, equivalent: binding.equivalent, owner: binding.owner, retired: binding.retired } }, ...(binding.owner ? [binding.owner] : []));
    mcpGuards.push({ name: row.name, createdAt: row.createdAt, url: row.url, auth: row.auth, credentialChangedAt: row.credentialChangedAt, tools: row.tools, sealed: row.sealed });
  }
  if (tools.some(name => typeof name === "string" && (currentServers.has(mcpNameOf(name)?.server ?? "") || retired.has(mcpNameOf(name)?.server ?? "")) && !allowedGrants.has(name))) throw toolSelectionRefusal();
  return { settingsGuards, mcpGuards };
}

function selectedTools(source: SourceSnapshotTool, row: McpServerRow): string[] {
  if (!sourceMcpSelection(source.selection) || !Array.isArray(source.resources)
    || source.resources.some(op => !["list", "templates", "read"].includes(op)))
    throw new ApiError("input_invalid", "Sync this source's complete MCP tool and resource selection before choosing its destination.");
  if (!Array.isArray(row.tools)) throw new ApiError("input_invalid", "Refresh the destination MCP catalog first.");
  const selected: string[] = [], ordinary: string[] = [];
  for (const tool of row.tools) {
    if (!isObject(tool) || typeof tool.name !== "string" || !isObject(tool.input_schema)) throw new ApiError("input_invalid", "The destination MCP catalog is incomplete.");
    const resource = resourceToolOperation(tool);
    if (tool.resource !== undefined && !resource) throw new ApiError("input_invalid", "The destination resource capability is invalid; refresh its catalog.");
    if (resource) {
      if (source.resources.includes(resource)) selected.push(`mcp:${row.name}/${tool.name}`);
    } else {
      ordinary.push(tool.name);
      if (selectedMcpTool(source.selection, source.name, tool.name)) selected.push(`mcp:${row.name}/${tool.name}`);
    }
  }
  if (missingMcpTools(source.selection, source.name, ordinary).length) throw new ApiError("input_invalid", "A required source tool is missing from the destination MCP catalog.");
  // Empty is meaningful: an explicit zero-tool source may point at a tools-only server whose
  // native resource listing is empty. Preserve zero grants; never replace them with all tools.
  return selected;
}
const needsSignIn = (source: SourceSnapshotTool, row: McpServerRow, binding?: ToolBinding): boolean => {
  // A verified per-run route has no saved credential. Each run must still supply its own authentication through
  // the ordinary MCP admission path; this proof establishes the source requirement and destination catalog only.
  const equivalent = binding?.equivalent;
  if (row.auth === "per_run" && !row.sealed && equivalent && typeof equivalent.endpoint_fingerprint === "string" && MCP_ENDPOINT_FINGERPRINT.test(equivalent.endpoint_fingerprint) && equivalent.source_url === source.url
    && equivalent.requirement_digest === digest(source)) return false;
  return source.credentials.length > 0 && row.auth === "none"
    || row.auth !== "none" && (!row.sealed || row.tokenLeftMs !== null && row.tokenLeftMs <= 0);
};
export async function sourceToolConnections(store: Store, agentId: string, snapshot: SourceSnapshot) {
  const rows = await store.mcp.servers();
  const record = await readToolSelection(store, agentId);
  const disabled = new Set(record.selection && record.selection.snapshot === snapshot.digest ? record.selection.source_tools.filter(tool => !tool.selected).map(tool => tool.name) : []);
  return Promise.all(snapshot.configuration.tools.filter(tool => !disabled.has(tool.name)).map(async source => {
    const binding = await store.settings.get(bindingKey(agentId, source.name)) as ToolBinding | undefined;
    const selected = binding && rows.find(row => row.name === binding.server);
    const ready = !!(binding && !binding.pending && selected && binding.requirement === digest(source) && canonical(stamp(selected)) === canonical(binding.stamp)
      && !needsSignIn(source, selected, binding) && await ownsBinding(store, binding));
    return { name: source.name, requirement: source, requirement_digest: digest(source), ready, ...(ready ? { selected: binding!.server } : {}),
      candidates: rows.filter(row => source.transport === "http" && source.url === row.url).map(row => ({ name: row.name, auth: row.auth })) };
  }));
}

/** Native-eligible operations, including explicitly granted resource operations, are the checkbox pool. */
export async function sourceToolSelectionStatus(store: Store, agentId: string, snapshot: SourceSnapshot, revision: string) {
  const record = await readToolSelection(store, agentId), previous = record.selection;
  // A new snapshot needs explicit review, but its current rows must remain editable even when the saved choice is stale.
  const selection = previous && previous.snapshot !== snapshot.digest ? { ...previous, native_exclusions: undefined, snapshot: snapshot.digest,
    source_tools: inheritedToolSelection(snapshot).source_tools.map(tool => previous.source_tools.find(prior => prior.name === tool.name) ?? tool) }
    : previous ?? inheritedToolSelection(snapshot);
  return { ...selection, revision, source_tools: await Promise.all(selection.source_tools.map(async choice => {
    const source = snapshot.configuration.tools.find(tool => tool.name === choice.name);
    const binding = source && await store.settings.get(bindingKey(agentId, source.name)) as ToolBinding | undefined;
    const row = binding && await store.mcp.server(binding.server);
    if (!source || !binding || !row || binding.pending || binding.requirement !== digest(source) || canonical(binding.stamp) !== canonical(stamp(row))
      || needsSignIn(source, row, binding) || !await ownsBinding(store, binding)) return choice;
    try {
      const eligible = new Set(selectedTools(source, row));
      return { ...choice, available_tools: (row.tools as Record<string, unknown>[]).filter(tool => eligible.has(`mcp:${row.name}/${tool.name}`))
        .map(tool => ({ name: tool.name as string, ...(typeof tool.description === "string" ? { description: tool.description } : {}) })) };
    } catch (error) { if (!(error instanceof ApiError)) throw error; return choice; }
  })) };
}

function addedDenied(snapshot: SourceSnapshot, name: string): boolean {
  const policy = snapshot.configuration.permissions, parsed = mcpNameOf(name), protocol = sourceRuntimeProtocol(snapshot.source.runtime);
  // Source-relative endpoint aliases are checked separately. Broad native denials also cover new connections.
  if (protocol === "claude-json") {
    const restrictions = nativeToolNames(policy.disallowedTools);
    if (policy.disallowedTools !== undefined && !restrictions) return true;
    const deny = (restrictions ?? []).filter(value => value.startsWith("mcp__"));
    return deny.length > 0 && !selectedMcpTool({ dialect: "claude", allow: null, deny }, parsed?.server ?? "catalogue", parsed?.tool ?? name);
  }
  if (protocol === "opencode-settings" && isObject(policy.rules)
    && (policy.rules["*"] === "deny" || isObject(policy.rules["*"]) && Object.values(policy.rules["*"]).includes("deny"))) return true;
  const tokens = Array.isArray(policy.deny) ? policy.deny : [];
  return tokens.some(token => typeof token === "string" && (token === "Mcp(*:*)" || token === "mcp(*)" || token === "mcp(*/*)"
    || parsed && (token === `Mcp(*:${parsed.tool})` || token === `Mcp(${parsed.server}:*)` || token === `Mcp(${parsed.server}:${parsed.tool})`
      || token === `mcp(*/${parsed.tool})` || token === `mcp(${parsed.server}/*)` || token === `mcp(${parsed.server}/${parsed.tool})`)));
}

const address = (url: string): string => { try { return new URL(url).href; } catch { throw toolSelectionRefusal(); } };
async function sourceAliases(store: Store, agentId: string, snapshot: SourceSnapshot) {
  const urls = new Set(snapshot.configuration.tools.flatMap(tool => tool.url ? [address(tool.url)] : []));
  const servers = new Set<string>();
  for (const source of snapshot.configuration.tools) {
    const binding = await store.settings.get(bindingKey(agentId, source.name)) as ToolBinding | undefined;
    if (!binding) continue;
    servers.add(binding.server);
    const row = await store.mcp.server(binding.server);
    if (row) urls.add(address(row.url));
  }
  return { urls, servers };
}

/** Validate choices even for drafts whose model or another source connection is not ready yet. */
export async function validateSourceToolSelection(store: Store, agentId: string, snapshot: SourceSnapshot, choice: SourceToolSelection, allowPending = false) {
  const { urls: aliases, servers } = await sourceAliases(store, agentId, snapshot);
  for (const source of snapshot.configuration.tools) {
    const binding = await store.settings.get(bindingKey(agentId, source.name)) as ToolBinding | undefined;
    const row = binding && await store.mcp.server(binding.server);
    const picked = choice.source_tools.find(tool => tool.name === source.name);
    if (picked?.selected && picked.tools !== undefined) {
      if (!binding || !row || binding.pending && !allowPending || binding.requirement !== digest(source) || canonical(binding.stamp) !== canonical(stamp(row)) || needsSignIn(source, row, binding) || !await ownsBinding(store, binding)) throw toolSelectionRefusal();
      const eligible = new Set(selectedTools(source, row));
      if (picked.tools.some(name => !eligible.has(`mcp:${row.name}/${name}`))) throw new ApiError("input_invalid", "Choose only operations permitted by the original source setup.");
    }
  }
  const catalog: Record<string, string> = {}, mcpGuards: McpGuard[] = [];
  for (const name of choice.added_tools) {
    if (addedDenied(snapshot, name)) throw new ApiError("input_invalid", "The original source policy denies this additional tool.");
    const parsed = mcpNameOf(name);
    if (!parsed) continue; // Exact Monid endpoints use the ordinary host catalogue/pinning check.
    const row = await store.mcp.server(parsed.server);
    if (!row || !Array.isArray(row.tools) || !row.tools.some(tool => isObject(tool) && tool.name === parsed.tool && isObject(tool.input_schema)))
      throw new ApiError("input_invalid", "Connect the selected catalogue server and refresh its operations first.");
    if (servers.has(row.name) || aliases.has(address(row.url))) throw new ApiError("input_invalid", "Choose original source operations through their source connection, not a catalogue alias.");
    if (row.auth !== "none" && row.auth !== "per_run" && (!row.sealed || row.tokenLeftMs !== null && row.tokenLeftMs <= 0))
      throw new ApiError("auth_required", "Sign in to the selected catalogue connection before choosing its tools.");
    catalog[row.name] = digest(stamp(row));
    if (!mcpGuards.some(guard => guard.name === row.name)) mcpGuards.push({ name: row.name, createdAt: row.createdAt, url: row.url, auth: row.auth, credentialChangedAt: row.credentialChangedAt, tools: row.tools, sealed: row.sealed });
  }
  return { catalog, mcpGuards };
}

/** The owner explicitly chooses the destination account. Source OAuth tokens and private command environments never
 * cross the source boundary. The binding expires when the source requirement or the saved account changes. */
export async function bindSourceTool(store: Store, agentId: string, source: SourceSnapshotTool, server: string, equivalent?: SourceToolEquivalent, tokenOwned = false, refresh?: () => Promise<void>, sealKey?: Buffer): Promise<void> {
  const row = await store.mcp.server(server);
  if (!row) throw new ApiError("input_invalid", "Connect and verify the destination tool server first.");
  if (equivalent) {
    if (row.auth !== "per_run" || row.sealed) throw new ApiError("input_invalid", "An equivalent destination must use per-run authentication without saved credentials.");
    if (source.transport !== "http" || !source.url || equivalent.source_url !== source.url || equivalent.requirement_digest !== digest(source))
      throw new ApiError("input_invalid", "The destination attestation does not match the current source requirement.");
    if (!sealKey || typeof equivalent.endpoint_fingerprint !== "string" || !MCP_ENDPOINT_FINGERPRINT.test(equivalent.endpoint_fingerprint)
      || equivalent.endpoint_fingerprint !== mcpEndpointFingerprint(sealKey, row))
      throw new ApiError("precondition_failed", "The destination endpoint changed. Read its connection again before choosing it.");
  } else if (source.transport !== "http" || source.url !== row.url) throw new ApiError("input_invalid", "This source tool needs a verified destination equivalent before it can move.");
  const key = bindingKey(agentId, source.name), previous = await store.settings.get(key) as ToolBinding | undefined;
  if (previous && !bindingServer(previous.server) || !retiredServers(previous?.retired)) throw toolSelectionRefusal();
  const retired = [...new Set([...(previous?.retired ?? []), ...(previous && previous.server !== server ? [previous.server] : [])])];
  const binding: ToolBinding = { requirement: digest(source), server, stamp: stamp(row), ...(equivalent ? { equivalent } : {}), ...(retired.length ? { retired } : {}) };
  if (equivalent && tokenOwned) {
    const key = mcpSourceKey(server);
    if (!savedByToken(await store.settings.get(key), row.createdAt)) throw new ApiError("forbidden", "The API token can attest only a per-run connection it registered.");
    binding.owner = { key, fields: { of: row.createdAt, by: "token" } };
  }
  if (needsSignIn(source, row, binding)) throw new ApiError("auth_required", "Sign in to this destination tool server first.");
  selectedTools(source, row);
  const verify = async () => {
    const current = await store.mcp.server(server);
    if (!current || canonical(stamp(current)) !== canonical(binding.stamp) || !await ownsBinding(store, binding))
      throw new ApiError("precondition_failed", "The destination connection changed while applying it. Read it again before choosing it.");
  };
  // A registry edit can follow the first read. Retained stale metadata remains non-ready: status compares this exact
  // stamp again, and preparation/admission compare the full MCP row in the revision/run transaction.
  const save = async (value: ToolBinding): Promise<void> => {
    const saved = previous === undefined ? canonical(await store.settings.putIfAbsent(key, value)) === canonical(value)
      : await store.settings.replaceIf(key, previous, value);
    if (!saved) throw new ApiError("precondition_failed", "The destination connection changed. Review it and try again.");
  };
  if (!refresh) { await save(binding); await verify(); return; }
  // A staged choice is never advertised as ready before the managed revision uses it. A retry can
  // finish a staged choice after an uncertain response; another writer's generation is never undone.
  const before = (await store.agents.get(agentId))?.currentRevision;
  const pending: ToolBinding = { ...binding, pending: uuidv7() };
  await save(pending);
  try {
    await refresh();
    await verify();
    if (!await store.settings.replaceIf(key, pending, binding)) throw new ApiError("precondition_failed", "The destination connection changed while applying it. Review it and try again.");
    await verify();
  } catch (error) {
    // A failed acknowledgement may follow a committed revision. Only an unchanged agent proves
    // rollback safe; otherwise retain the non-ready stage so a retry can finish the same choice.
    if ((await store.agents.get(agentId))?.currentRevision === before) {
      if (previous === undefined) await store.settings.removeIf(key, pending);
      else await store.settings.replaceIf(key, pending, previous);
    }
    throw error;
  }
}

/** Resolve native requirements against the selected adapter's actual host tools, independently of account setup. */
export function sourceNativeToolMapping(snapshot: SourceSnapshot, exclusions: readonly DestinationNativeExclusion[] = []) {
  const evidence = snapshot.configuration.native_tools;
  if (!evidence?.complete) return refused("native_tool_closure", "Sync complete native tool requirements before Move.", "configuration.native_tools");
  const omitted = new Set(exclusions.length ? destinationNativeExclusions(exclusions, snapshot) : []);
  const capabilities = new Set(evidence.capabilities.filter(name => !omitted.has(name as DestinationNativeExclusion))), tools = new Set<string>();
  const missing = (name: string) => refused("native_capability", `The source capability ${JSON.stringify(name)} needs a verified equivalent on this agent's destination harness.`, "configuration.native_tools");
  for (const capability of capabilities) {
    let mapped: readonly string[];
    switch (capability) {
      case "file_read": case "image_read": mapped = ["read"]; break;
      case "file_write": mapped = ["write"]; break;
      case "file_edit": mapped = ["edit"]; break;
      case "shell": mapped = NEW_AGENT_TOOLS; break;
      case "web_search": mapped = ["web_search"]; break;
      case "web_fetch": mapped = ["web_fetch"]; break;
      case "user_input": mapped = ["ask_person"]; break;
      case "file_search": case "clock": case "sleep": case "worktree":
        // Reuse an already authorized shell; never grant a write-capable shell to a read-only tool list.
        if (!capabilities.has("shell")) return missing(capability);
        mapped = ["bash"]; break;
      case "subagents": mapped = ["subagent"]; break;
      // The selected server-local resource operations come through the ordinary pinned MCP
      // path below. A tools-only server adds none; native empty resource discovery adds no access.
      case "mcp_resources": mapped = []; break;
      // Ending the conversation and loading captured authored skills have direct managed equivalents.
      // Planning-mode transitions, context reset APIs and feedback delivery need their own proofs.
      case "session_end": case "skills": mapped = []; break;
      default: return missing(capability);
    }
    for (const name of mapped) {
      // Both source protocols select adapters. Their actual host registry excludes Pi-only tools.
      if (!isHostTool(name)) return missing(capability);
      tools.add(name);
    }
  }
  return { tools: [...tools].sort() };
}

/** Only explicitly represented native policies are mapped. Unknown constraints never disappear into a permissive
 * host default. File operations are workspace-scoped; shell work requires the host's real sandbox and network rule. */
export function sourcePolicy(snapshot: SourceSnapshot, boxes: readonly BoxOffer[], external: readonly string[], exclusions: readonly DestinationNativeExclusion[] = []) {
  const native = sourceNativeToolMapping(snapshot, exclusions);
  if ("blockers" in native) return native;
  const policy = snapshot.configuration.permissions, capabilities = new Set(snapshot.configuration.native_tools!.capabilities), tools = new Set(native.tools);
  const block = () => refused("policy_mapping", "This source permission policy needs a supported AgentRun equivalent before Move.", "configuration.permissions");
  let shellPermission: "allow" | "ask", externalPermission: "allow" | "ask";
  const overrides: Record<string, "allow" | "ask"> = {};
  if (sourceRuntimeProtocol(snapshot.source.runtime) === "pi-settings") {
    if (Object.keys(policy).some(key => !["tools", "project_trust"].includes(key)) || !Array.isArray(policy.tools)
      || policy.tools.some(name => typeof name !== "string" || !["read", "bash", "edit", "write", "grep", "find", "ls"].includes(name))
      || !["trusted", "none"].includes(String(policy.project_trust))) return block();
    shellPermission = "allow"; externalPermission = "allow";
  } else if (sourceRuntimeProtocol(snapshot.source.runtime) === "codex-json") {
    if (Object.keys(policy).some(key => !["approval_policy", "sandbox_mode", "sandbox_workspace_write", "web_search", "project_trust"].includes(key))) return block();
    if (policy.project_trust !== undefined && policy.project_trust !== "trusted") return block();
    // Codex workspace-write protects .git/.codex/.agents even inside writable roots. Our host
    // shell has no equivalent protected-path enforcement yet; a generic container is insufficient.
    if (policy.sandbox_mode !== "danger-full-access") return block();
    if (policy.approval_policy !== "never" && policy.approval_policy !== "on-request") return block();
    if (policy.sandbox_workspace_write !== undefined && (!isObject(policy.sandbox_workspace_write) || Object.keys(policy.sandbox_workspace_write).length)) return block();
    if (![undefined, "disabled", "live", "cached"].includes(policy.web_search as string | undefined)) return block();
    if (capabilities.has("web_search") && policy.web_search !== "live") return refused("web_search_mapping", "The source's cached-search policy needs a verified cached destination route before Move.", "configuration.permissions.web_search");
    shellPermission = "allow"; externalPermission = "ask";
  } else if (sourceRuntimeProtocol(snapshot.source.runtime) === "opencode-settings") {
    if (Object.keys(policy).some(key => !["dialect", "rules"].includes(key)) || policy.dialect !== SOURCE_RUNTIME_FACTS.opencode.policyDialect || !isObject(policy.rules)) return block();
    const rules = policy.rules;
    const known = ["*", "bash", "read", "edit", "glob", "grep", "task", "webfetch", "websearch", "todowrite", "skill", "question", "doom_loop", "external_directory"];
    if (Object.keys(rules).some(key => !known.includes(key))) return block();
    const action = (value: unknown): "allow" | "ask" | "deny" | undefined => {
      if (value === "allow" || value === "ask" || value === "deny") return value;
      if (!isObject(value) || !Object.keys(value).length || !Object.values(value).every(item => ["allow", "ask", "deny"].includes(String(item)))) return;
      // A patterned refusal cannot become an owner prompt or disappear. Ask may conservatively cover every path.
      if (Object.values(value).includes("deny")) return Object.values(value).every(item => item === "deny") ? "deny" : undefined;
      return Object.values(value).includes("ask") ? "ask" : "allow";
    };
    if (Object.values(rules).some(value => action(value) === undefined)) return block();
    // These native constraints cover operations without independent managed predicates. A
    // retained grant cannot erase a denial; skill activation and helper calls cannot prompt here.
    for (const [name, capability] of [["glob", "file_search"], ["grep", "file_search"], ["task", "subagents"], ["skill", "skills"], ["todowrite", "task_tracking"]] as const) {
      const permission = action(rules[name] ?? rules["*"] ?? "allow");
      if (capabilities.has(capability) && (permission === "deny" || permission === "ask" && ["task", "skill", "todowrite"].includes(name))) return block();
    }
    // The sandbox denies access to the source filesystem. Repeated managed effect calls
    // each ask, satisfying native loop review; a permanent loop refusal needs its own guard.
    if (action(rules.doom_loop ?? "ask") === "deny" && (tools.size || external.length)) return block();
    if (action(rules.external_directory ?? "ask") === "deny" && tools.has("bash")) return block();
    for (const [tool, native] of [["bash", "bash"], ["read", "read"], ["write", "edit"], ["edit", "edit"], ["web_fetch", "webfetch"], ["web_search", "websearch"], ["ask_person", "question"]] as const) {
      const permission = action(rules[native] ?? rules["*"] ?? "allow");
      if (permission === "deny" && tools.has(tool)) return block();
      if (permission === "ask" && tools.has(tool) && !isAskable(tool)) return block();
      if (permission !== "deny" && permission !== undefined) overrides[tool] = permission;
    }
    // The managed sandbox narrows source filesystem access; critical effects and external calls still ask.
    shellPermission = "ask"; externalPermission = "ask";
    for (const tool of tools) if (isAskable(tool)) overrides[tool] = "ask";
  } else if (sourceRuntimeProtocol(snapshot.source.runtime) === "goose-settings") {
    const user = policy.user;
    if (Object.keys(policy).some(key => !["dialect", "mode", "user"].includes(key)) || policy.dialect !== "goose"
      || !["auto", "approve", "chat", "smart_approve"].includes(String(policy.mode)) || !isObject(user)
      || Object.keys(user).some(key => !["always_allow", "ask_before", "never_allow"].includes(key))
      || ["always_allow", "ask_before", "never_allow"].some(key => !Array.isArray(user[key]) || user[key].length)) return block();
    if (policy.mode === "chat" && (tools.size || external.length)) return block();
    shellPermission = "ask"; externalPermission = "ask";
    for (const tool of tools) if (isAskable(tool)) overrides[tool] = "ask";
  } else if (sourceRuntimeProtocol(snapshot.source.runtime) === "cursor-settings") {
    if (Object.keys(policy).some(key => !["dialect", "allow", "deny"].includes(key)) || policy.dialect !== "cursor"
      || !Array.isArray(policy.allow) || !Array.isArray(policy.deny)
      || [...policy.allow, ...policy.deny].some(value => typeof value !== "string" || !/^(?:Shell|Read|Write|WebFetch|Mcp)\([^\r\n]+\)$/.test(value))) return block();
    // Exact MCP denials are already enforced by the captured tool selection. Path/command denials need their own predicates.
    if (policy.deny.some(value => !/^Mcp\([^:()]+:[^()]+\)$/.test(value))) return block();
    for (const token of policy.deny) {
      const [, server, denied] = /^Mcp\(([^:()]+):([^()]+)\)$/.exec(token)!;
      if (server!.includes("*") && server !== "*" || denied!.includes("*") && denied !== "*") return block();
      for (const source of snapshot.configuration.tools.filter(source => server === "*" || source.name === server)) {
        const selection = source.selection;
        if (!selection || selection.dialect !== "exact" || denied === "*" && selection.allow?.length !== 0
          || denied !== "*" && !selection.deny.includes(denied!) && (selection.allow === null || selection.allow.includes(denied!))) return block();
      }
    }
    shellPermission = "ask"; externalPermission = "ask";
    for (const tool of tools) if (isAskable(tool)) overrides[tool] = "ask";
  } else if (sourceRuntimeProtocol(snapshot.source.runtime) === "antigravity-settings") {
    if (Object.keys(policy).some(key => !["dialect", "mode", "allow", "ask", "deny"].includes(key)) || policy.dialect !== "antigravity"
      || !["request-review", "strict", "always-proceed"].includes(String(policy.mode))
      || !Array.isArray(policy.allow) || !Array.isArray(policy.ask) || !Array.isArray(policy.deny)
      || [...policy.allow, ...policy.ask, ...policy.deny].some(value => typeof value !== "string" || !/^(?:read_file|write_file|read_url|execute_url|command|unsandboxed|mcp)\([^\r\n]+\)$/.test(value))) return block();
    for (const token of policy.deny) {
      const match = /^mcp\((\*|[^/*()]+\/(?:\*|[^/*()]+))\)$/.exec(token);
      if (!match) return block();
      const [server, denied] = match[1] === "*" ? ["*", "*"] : match[1]!.split("/");
      for (const source of snapshot.configuration.tools.filter(source => server === "*" || source.name === server)) {
        const selection = source.selection;
        if (!selection || selection.dialect !== "exact" || denied === "*" && selection.allow?.length !== 0
          || denied !== "*" && !selection.deny.includes(denied!) && (selection.allow === null || selection.allow.includes(denied!))) return block();
      }
    }
    shellPermission = "ask"; externalPermission = "ask";
    for (const tool of tools) if (isAskable(tool)) overrides[tool] = "ask";
  } else {
    if (Object.keys(policy).some(key => !["defaultMode", "permissionMode", "tools", "disallowedTools"].includes(key))) return block();
    const mode = policy.permissionMode ?? policy.defaultMode;
    if (mode !== "bypassPermissions") return block();
    // Bypass is not permission to skip Claude's critical-operation checks. Keep an explicit
    // owner ask for shell and external operations instead of widening those exceptional effects.
    shellPermission = "ask"; externalPermission = "ask";
  }
  const box = boxes.find(box => box.available && BOX_IDS.includes(box.id) && box.network !== "none");
  if (!box) return refused("execution_environment", "Set up an AgentRun sandbox with the network access this source requires.");
  const names = [...tools].sort();
  return { source: policy, tools: names, approvals: "ask" as const, place: { mode: "sandbox", box: box.id } as Place,
    computer: { kind: "sandbox" as const, provider: box.id },
    toolSettings: Object.fromEntries([...names, ...external].map(name => [NEW_AGENT_TOOLS.includes(name) ? "bash" : name, { permission: external.includes(name) ? externalPermission : NEW_AGENT_TOOLS.includes(name) ? shellPermission : overrides[name] ?? "allow" }])) };
}

export function destinationPreparation(store: Store, agentId: string, options: {
  env: () => NodeJS.ProcessEnv; boxes: () => readonly BoxOffer[]; check: SourcePreparationDeps["check"];
  /** Successful probes of this server's destination only. Another or later runner must enforce the same
   * prerequisite at claim: a server-local probe cannot establish a remote runner's isolation policy. */
  projectExecution(): Promise<{ readonly storage: "local" | "archil"; readonly isolation: "uid" | "process" }>;
}): SourcePreparationDeps {
  const authenticated = new Set<string>();
  return {
    selection: async snapshot => {
      const { record, guards } = await guardedToolSelection(store, agentId);
      const selection = selectionForSnapshot(record, snapshot);
      const checked = await validateSourceToolSelection(store, agentId, snapshot, selection, true);
      if (record.selection && canonical(checked.catalog) !== canonical(record.catalog ?? {})) throw toolSelectionRefusal();
      return { ...selection, digest: toolSelectionDigest(record), guards, mcpGuards: checked.mcpGuards };
    },
    model: async snapshot => {
      const source = snapshot.configuration.model, harness = harnessForSourceProtocol(sourceRuntimeProtocol(snapshot.source.runtime));
      if (!source) return refused("model_mapping", "Sync the source's effective model before Move.");
      const env = options.env(), candidates = pickerCandidates(env, harness);
      // Exact catalog IDs only; an alias such as `sonnet` cannot be guessed into a different model version.
      const matches = sourceRuntimeProtocol(snapshot.source.runtime) === "cursor-settings" ? [`cursor/${source}`]
        : sourceRuntimeProtocol(snapshot.source.runtime) === "antigravity-settings" ? [source.startsWith("antigravity/") ? source : `antigravity/${source}`]
        : ["pi-settings", "opencode-settings", "goose-settings", "antigravity-settings"].includes(sourceRuntimeProtocol(snapshot.source.runtime)) && source.includes("/") ? [source] : candidates.filter(id => id === source || id.slice(id.lastIndexOf("/") + 1) === source);
      // The picker is a short convenience list, not the model catalog. Preserve its configured
      // route preference, otherwise ask the registered source wire's vendor for the exact ID.
      const facts = factsOf(env, harness), vendor = facts && wireOf(facts.wire)?.vendor;
      if (snapshot.configuration.thinking && !(facts?.thinking as readonly string[] | undefined)?.includes(snapshot.configuration.thinking)
        && !(sourceRuntimeProtocol(snapshot.source.runtime) === "codex-json" && (SOURCE_CODEX_THINKING as readonly string[]).includes(snapshot.configuration.thinking))
        && !(sourceRuntimeProtocol(snapshot.source.runtime) === "pi-settings" && ["low", "medium", "high", "xhigh", "max"].includes(snapshot.configuration.thinking)))
        return refused("reasoning_mapping", "The destination harness cannot preserve the source reasoning effort exactly.", "configuration.thinking");
      if (!matches.length && vendor && !env.AGENT_MODEL_BASE_URL && !source.includes("/")) matches.push(formOf(env, vendor, source));
      if (matches.length !== 1) return refused("model_mapping", `Configure one destination route for the source model ${JSON.stringify(source)} in Settings → Model keys.`);
      const model = matches[0]!, chosen = await chooseModel(env, model, "default", harness);
      if ("why" in chosen) return refused("model_authentication", chosen.why);
      authenticated.add("model-provider");
      return { sourceModel: source, model, harness, ...(snapshot.configuration.thinking ? { thinking: snapshot.configuration.thinking } : {}) };
    },
    tool: async (source, _snapshot, selected) => {
      const key = bindingKey(agentId, source.name);
      const binding = await store.settings.get(key) as ToolBinding | undefined;
      const row = binding && await store.mcp.server(binding.server);
      if (!binding || binding.requirement !== digest(source) || !row || canonical(stamp(row)) !== canonical(binding.stamp) || !await ownsBinding(store, binding)) return refused("tool_connection", `Connect ${JSON.stringify(source.name)} on AgentRun and choose the account this agent should use.`, `configuration.tools.${source.name}`);
      if (needsSignIn(source, row, binding)) return refused("tool_authentication", `Sign in to the destination connection for ${JSON.stringify(source.name)}.`);
      let names: string[];
      try { names = selectedTools(source, row); }
      catch (error) { if (!(error instanceof ApiError)) throw error; return refused("tool_capabilities", error.message, `configuration.tools.${source.name}`); }
      if (selected !== undefined) {
        if (selected.some(name => !names.includes(`mcp:${row.name}/${name}`))) return refused("tool_selection", "The selected operation is unavailable or denied by the original source policy.");
        names = names.filter(name => selected.includes(name.slice(`mcp:${row.name}/`.length)));
      }
      source.credentials.forEach(name => authenticated.add(name));
      return { source, tools: names, mcpGuards: [{ name: row.name, createdAt: row.createdAt, url: row.url, auth: row.auth, credentialChangedAt: row.credentialChangedAt, tools: row.tools, sealed: row.sealed }], guards: [{ key, fields: { ...binding, pending: binding.pending, equivalent: binding.equivalent, owner: binding.owner, retired: binding.retired } }, ...(binding.owner ? [binding.owner] : [])] };
    },
    additions: async snapshot => {
      const addition = await repositoryAddition(store, agentId);
      if ("blockers" in addition) return addition;
      if (addition.tools.some(name => addedDenied(snapshot, name))) return refused("tool_selection",
        "The original source policy denies a destination tool.", "configuration.permissions.disallowedTools");
      if (addition.tools.length) {
        const aliases = await sourceAliases(store, agentId, snapshot);
        for (const name of addition.tools) {
          const parsed = mcpNameOf(name), row = parsed && await store.mcp.server(parsed.server);
          if (row && (aliases.servers.has(row.name) || aliases.urls.has(address(row.url))))
            return refused("tool_selection", "Keep repository access separate from original source connections and their selected operations.");
        }
      }
      return addition;
    },
    policy: async (snapshot, external, exclusions) => {
      let execution: Awaited<ReturnType<typeof options.projectExecution>>;
      try { execution = await options.projectExecution(); }
      catch { return refused("project_mode_fidelity", "Verify a destination that preserves project file permissions before Move."); }
      // The per-user helper recursively replaces permission bits, not merely ownership. The source's
      // exact local modes cannot survive that transform; the separate Archil project is untouched.
      if (execution.storage === "local" && execution.isolation === "uid") return refused("project_mode_fidelity",
        "This runner rewrites local project file permissions for per-user isolation. A moved project needs a destination that preserves its original permissions.");
      return sourcePolicy(snapshot, options.boxes(), external, exclusions);
    },
    credentials: async names => names.every(name => authenticated.has(name)) ? { resolved: [...names] }
      : refused("credentials_missing", "Set up the destination credentials required by this source's tools and model."),
    check: options.check,
  };
}
