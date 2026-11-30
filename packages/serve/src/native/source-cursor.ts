/** Cursor CLI setup, read without starting its agent or MCP processes. Configuration semantics are checked against
 * the verified source release and cursor.com/docs/cli/reference/configuration, /permissions, /rules and /skills. */
import { dirname, join, resolve } from "node:path";
import { parseDocument } from "yaml";
import type { PortableSetupInput } from "./source-portable.js";
import { SOURCE_NATIVE_CAPABILITIES, type SourceNativeCapability } from "./source-snapshot-types.js";

type Value = Record<string, any>;
const SOURCE_CURSOR_VERSION = "2026.11.13-eacade1";
const object = (value: unknown): Value => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Value : {};
const UI_SETTINGS = new Set(["editor", "display", "channel", "notifications", "hints", "modelSlashCommands", "steering", "rewind", "statusLine", "modelSelectionHistory", "showSandboxIntro", "runEverythingSettingsPromptStreak", "runEverythingSettingsPromptCooldownUntilMs", "conversationClassificationScoredConversations", "network", "privacyCache", "autoReviewAvailabilityCache", "authInfo"]);
const SKILL_DIRS = [".cursor", ".claude", ".codex", ".grok", ".agents"] as const;
const CODEX_BUNDLED = new Set(["imagegen", "openai-docs", "opneai-docs", "plugin-creator", "skill-creator", "skill-installer"]);
const SKILL_IGNORED = new Set(["node_modules", "__pycache__", "dist", "build"]);
const NESTED_IGNORED = new Set(["node_modules", ".git", ".turbo", ".next", ".cache", ".pnpm", ".yarn", "dist", "build", "out", "target", ".vscode", ".idea", "venv", "__pycache__", "logs", "tmp", "temp"]);
const CAPABILITIES: readonly SourceNativeCapability[] = ["shell", "file_read", "file_write", "file_edit", "file_search", "image_read", "web_search", "web_fetch", "subagents", "planning", "task_tracking", "user_input", "skills"];

/** Cursor discovers skills through ten directory levels, excluding generated and hidden descendants. */
export function cursorSkillEligible(path: string, depth = 0): boolean {
  if (depth > 10) return false;
  const parts = path.replace(/\\/g, "/").split("/");
  const root = parts.findIndex((name, index) => SKILL_DIRS.includes(name as typeof SKILL_DIRS[number])
    && (parts[index + 1] === "skills" || name === ".cursor" && ["skills-cursor", "rules"].includes(parts[index + 1]!)));
  const descendants = root !== -1 ? parts.slice(root + 2) : depth > 0 ? [parts.at(-1)!] : [];
  if (descendants.some(name => name.startsWith(".") || SKILL_IGNORED.has(name))) return false;
  const codex = parts.lastIndexOf(".codex");
  const name = parts.at(-1) === "SKILL.md" ? parts.at(-2) : parts.at(-1);
  return codex === -1 || parts[codex + 1] !== "skills" || name === undefined || !CODEX_BUNDLED.has(name);
}

export async function captureCursorSetup(input: PortableSetupInput): Promise<string[]> {
  const { target, home, configHome, environment, result, read, config, instruction, context, privateMetadata, block } = input;
  if (target.selector.kind !== "project") block("selector", "Select a Cursor project; session-specific settings need an explicit portable configuration.");
  if (target.version !== SOURCE_CURSOR_VERSION) block("native_version", "This Cursor version needs a verified setup resolver before deployment.", "configuration/native_tools");
  const global = await config(join(configHome, "cli-config.json"));
  const project = await config(join(target.project, ".cursor", "cli.json"));
  const allow = new Set<string>(), deny = new Set<string>();
  for (const [scope, settings] of [["user", global], ["project", project]] as const) {
    for (const [key, value] of Object.entries(settings)) {
      if (key === "permissions") continue;
      if (scope === "project") { block("unsupported_setting", "Cursor project CLI configuration supports permissions only.", `configuration/project/${key}`); continue; }
      if (UI_SETTINGS.has(key) || ["model", "selectedModel", "hasChangedDefaultModel", "modelParameters"].includes(key)) continue;
      if (key === "version" && value === 1 || key === "approvalMode" && value === "allowlist"
        || ["maxMode", "maxModeAutoEnabled", "autoAcceptWebSearch"].includes(key) && value === false
        || key === "exploreSubagentModel" && value === "default"
        || key === "subagentModels" && Object.keys(object(value)).every(name => name === "explore" && value[name] === "default")
        || key === "attribution" && Object.entries(object(value)).every(([name, enabled]) => ["attributeCommitsToAgent", "attributePRsToAgent"].includes(name) && enabled === true)) continue;
      if (key === "sandbox") {
        const sandbox = object(value);
        if (Object.keys(sandbox).some(name => !["mode", "networkAccess", "readBoundary"].includes(name))
          || sandbox.mode !== "disabled" || ![undefined, "user_config_with_defaults"].includes(sandbox.networkAccess)
          || ![undefined, "system"].includes(sandbox.readBoundary)) block("cursor_sandbox", "Cursor sandbox restrictions need an equivalent destination boundary before deployment.", "configuration/sandbox");
      } else block("unsupported_setting", "This Cursor setting needs an explicit managed equivalent.", `configuration/${key}`);
    }
    const permissions = settings.permissions === undefined ? (scope === "user" ? { allow: ["Shell(ls)"], deny: [] } : { allow: [], deny: [] }) : object(settings.permissions);
    if (Object.keys(permissions).some(key => !["allow", "deny"].includes(key))
      || !Array.isArray(permissions.allow) || !Array.isArray(permissions.deny)
      || [...permissions.allow ?? [], ...permissions.deny ?? []].some(token => typeof token !== "string" || !/^(?:Shell|Read|Write|WebFetch|Mcp)\([^\r\n]+\)$/.test(token))) {
      block("cursor_permission", "Cursor permissions need valid allow and deny tokens before deployment.", `configuration/${scope}/permissions`);
      continue;
    }
    for (const token of permissions.allow) allow.add(token);
    for (const token of permissions.deny) deny.add(token);
  }
  const model = object(global.model), selected = object(global.selectedModel);
  if (global.hasChangedDefaultModel !== true || typeof model.modelId !== "string" || !model.modelId.trim()
    || model.modelId === "auto" || model.maxMode === true || global.maxMode === true
    || Object.keys(model).some(key => !["modelId", "displayModelId", "displayName", "displayNameShort", "aliases", "maxMode"].includes(key))
    || Object.keys(selected).some(key => !["modelId", "parameters"].includes(key))
    || Object.keys(selected).length > 0 && (selected.modelId !== model.modelId || !Array.isArray(selected.parameters) || selected.parameters.length > 0)
    || Object.values(object(global.modelParameters)).some(value => !Array.isArray(value) || value.length > 0)) {
    block("model_mapping", "Save an explicit Cursor model without unresolved model parameters before deployment; the account default is not a portable model selection.", "configuration/model");
  } else result.configuration.model = model.modelId;
  result.configuration.permissions = { dialect: "cursor", allow: [...allow], deny: [...deny] };
  for (const key of ["CURSOR_API_BASE_URL", "CURSOR_API_ENDPOINT", "CURSOR_AGENT_CLI_LOCAL_MODE", "CURSOR_MDM_SIGN_IN_POLICY_JSON", "CURSOR_SANDBOX_POLICY_DIR", "CURSOR_STATSIG_OVERRIDES", "CURSOR_WORKER_MCP_CONFIG_JSON"])
    if (environment[key]) block("cursor_environment", "A Cursor environment override needs an explicit destination equivalent.", `configuration/${key}`);
  for (const path of [join(configHome, "auth.json"), join(configHome, "mcp-auth.json")]) await privateMetadata(path);

  const ancestors: string[] = [];
  for (let path = target.project; ; path = dirname(path)) { ancestors.push(path); if (path === dirname(path)) break; }
  let repository = target.project, inRepository = false;
  for (const path of ancestors) if (await context(join(path, ".git"))) { repository = path; inRepository = true; break; }
  const seenRules = new Set<string>();
  const rules = async (path: string, depth = 0): Promise<void> => {
    if (depth > 32) { block("cursor_rules", "Cursor rule nesting exceeds the supported capture depth.", path); return; }
    const value = await read(path, "instructions");
    if (value?.names) { for (const name of value.names) await rules(join(path, name), depth + 1); return; }
    if (!value?.bytes || !path.endsWith(".mdc") || seenRules.has(path)) return;
    seenRules.add(path);
    const text = value.bytes.toString("utf8"), match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    const document = match ? parseDocument(match[1]!, { uniqueKeys: true }) : undefined;
    let metadata: Value = {};
    try { if (document && !document.errors.length) metadata = object(document.toJS({ maxAliasCount: 0 })); } catch { /* refused below */ }
    if (!match || document!.errors.length || metadata.alwaysApply !== true
      || Object.keys(metadata).some(key => !["description", "globs", "alwaysApply"].includes(key))) {
      block("cursor_rule_scope", "A conditional or invalid Cursor rule needs an equivalent activation policy; it cannot become an unconditional instruction.", path);
      return;
    }
    await instruction(path, text.slice(match[0].length));
  };
  await rules(join(home, ".cursor", "rules"));
  for (const path of ancestors) {
    for (const name of ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"]) if (await context(join(path, name))) await instruction(join(path, name));
    await rules(join(path, ".cursor", "rules"));
    if (await context(join(path, ".cursorignore"))) block("cursor_ignore", "Cursor ignore rules need a verified instruction and skill discovery equivalent.", join(path, ".cursorignore"));
  }
  const legacy = join(repository, ".cursorrules");
  if (await context(legacy)) await instruction(legacy);
  if (inRepository && target.project !== home) {
    let visited = 0;
    const nested = async (path: string, depth: number): Promise<void> => {
      if (++visited > 10_000 || depth > 32) { block("cursor_nested_scope", "Nested Cursor setup discovery exceeds its bounded directory scan.", target.project); return; }
      if (path !== target.project) {
        for (const name of ["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md", ".cursor/rules", ".cursor/agents", ...SKILL_DIRS.map(dir => `${dir}/skills`)])
          if (await context(join(path, name))) block("cursor_nested_scope", "Nested Cursor instructions or skills need an equivalent directory-scoped activation policy before deployment.", join(path, name));
      }
      for (const name of await input.directories(path)) {
        if (visited > 10_000) break;
        if (!NESTED_IGNORED.has(name) && !SKILL_DIRS.includes(name as typeof SKILL_DIRS[number])) await nested(join(path, name), depth + 1);
      }
    };
    await nested(target.project, 0);
  }
  for (const root of new Set([join(home, ".cursor"), join(target.project, ".cursor")])) {
    for (const name of ["hooks.json", "permissions.json"]) if (Object.keys(await config(join(root, name))).length)
      block(name === "hooks.json" ? "cursor_hooks" : "cursor_permission", "This additional Cursor behavior requires an explicit destination equivalent.", join(root, name));
    for (const name of ["agents", "commands", "plugins"]) if ((await read(join(root, name), "configuration"))?.names?.length)
      block("cursor_extension", "Cursor subagents, commands and plugins need verified managed equivalents before deployment.", join(root, name));
  }
  if (configHome !== join(home, ".cursor") && Object.keys(await config(join(configHome, "permissions.json"))).length)
    block("cursor_permission", "Cursor's additional permission file needs a verified destination equivalent.", join(configHome, "permissions.json"));
  for (const path of [join(home, ".cursor", "sandbox.json"), join(target.project, ".cursor", "sandbox.json")])
    if (Object.keys(await config(path)).length) block("cursor_sandbox", "Cursor sandbox settings need an equivalent destination boundary before deployment.", path);
  for (const path of [join(home, ".claude", "plugins", "installed_plugins.json"), join(home, ".cursor", "plugins", "installed_plugins.json")])
    if (Object.keys(await config(path)).length) block("cursor_extension", "Installed Cursor-compatible plugins need verified managed equivalents before deployment.", path);
  const dataHome = environment.CURSOR_DATA_DIR || join(home, ".cursor"), projectKey = repository.replace(/[^a-zA-Z0-9]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  await privateMetadata(join(dataHome, "projects", projectKey, "mcp-auth.json"));
  const disabledPath = join(dataHome, "projects", projectKey, "mcp-disabled.json"), disabledBytes = (await read(disabledPath, "tools/disabled"))?.bytes;
  let disabled: unknown = [];
  try { if (disabledBytes) disabled = JSON.parse(disabledBytes.toString("utf8")); } catch { disabled = undefined; }
  if (!Array.isArray(disabled) || disabled.some(name => typeof name !== "string")) { block("tool_configuration", "Cursor's disabled MCP server selection cannot be resolved safely.", disabledPath); disabled = []; }
  const servers: Value = Object.create(null);
  for (const path of [join(home, ".cursor", "mcp.json"), join(target.project, ".cursor", "mcp.json")]) {
    const value = await config(path);
    if (Object.keys(value).some(key => key !== "mcpServers")) block("tool_configuration", "This Cursor MCP configuration needs a verified destination equivalent.", path);
    Object.assign(servers, object(value.mcpServers));
  }
  const denied = new Map<string, string[]>(), noTools = new Set<string>();
  for (const token of deny) {
    if (!token.startsWith("Mcp(")) continue;
    const match = /^Mcp\(([^:*?]+|\*):([^:*?]+|\*)\)$/.exec(token);
    if (!match) { block("cursor_permission", "This Cursor MCP deny pattern needs an exact destination equivalent.", "configuration/permissions"); continue; }
    for (const name of Object.keys(servers)) if (match[1] === "*" || match[1] === name) {
      if (match[2] === "*") noTools.add(name);
      else denied.set(name, [...denied.get(name) ?? [], match[2]!]);
    }
  }
  for (const name of disabled as string[]) delete servers[name];
  await input.tools(servers, "tools");
  for (const tool of result.configuration.tools) { tool.selection = { dialect: "exact", allow: noTools.has(tool.name) ? [] : null, deny: denied.get(tool.name) ?? [] }; tool.resources = ["list", "templates", "read"]; }
  const capabilities = new Set(CAPABILITIES);
  if (result.configuration.tools.length) capabilities.add("mcp_resources");
  result.configuration.native_tools = { version: target.version, complete: target.version === SOURCE_CURSOR_VERSION, source: "versioned-runtime",
    capabilities: [...capabilities].sort(), disabled: SOURCE_NATIVE_CAPABILITIES.filter(name => !capabilities.has(name)) };
  return [...new Set([
    resolve(target.project, ".cursor", "rules"),
    ...[target.project, home].flatMap(root => SKILL_DIRS.map(name => resolve(root, name, "skills"))),
    resolve(home, ".cursor", "skills-cursor"),
  ])];
}
