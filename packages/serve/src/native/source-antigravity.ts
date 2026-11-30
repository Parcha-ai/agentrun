/** Antigravity CLI setup uses the bundled recipe's pinned release and its documented local configuration. */
import { dirname, join } from "node:path";
import { parseDocument } from "yaml";
import type { PortableSetupInput } from "./source-portable.js";
import { SOURCE_NATIVE_CAPABILITIES, type SourceNativeCapability } from "./source-snapshot-types.js";

type Value = Record<string, any>;
const mapping = (value: unknown): value is Value => value !== null && typeof value === "object" && !Array.isArray(value);
const object = (value: unknown): Value => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Value : {};
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string" && item.length > 0);
const DIRECTORIES = [".agents", ".agent", "_agents", "_agent"] as const;
const DISPLAY = new Set(["$schema", "colorScheme", "altScreenMode", "notifications", "showTips", "showFeedbackSurvey", "editor", "editorMode", "vimInsertFirst", "verbosity", "runningLightSpeed", "copyOnSelect", "hideActiveItems", "clearScrollbackOnResize", "historySize", "trustedWorkspaces", "useTerminalCursor", "pickerGrouping", "enableTelemetry"]);
const CONFIGURATION = new Set(["model", "modelProvider", "agentMode", "toolPermission", "permissions", "enableTerminalSandbox", "allowNonWorkspaceAccess", "artifactReviewPolicy", "disableSlashCommands", "useG1Credits", "queuedMessages"]);
const CAPABILITIES: readonly SourceNativeCapability[] = ["shell", "file_read", "file_write", "file_edit", "file_search", "image_read", "web_search", "web_fetch", "browser", "subagents", "planning", "task_tracking", "user_input", "skills", "plugins", "apps", "remote_tasks", "context_management", "artifact_publish"];

/** These protobuf-text fields only record completed onboarding and migration bookkeeping. */
function inertStartupState(value: string): boolean {
  const fields = /\s*(?:post_onboarding\s*:\s*\{\s*(?:completed_steps\s*:\s*POST_ONBOARDING_STEP_TYPE_[A-Z_]+\s*)*\}|migrations\s*:\s*\{\s*key\s*:\s*\d+\s+value\s*:\s*MIGRATION_STATUS_COMPLETED\s*\})\s*/y;
  let offset = 0;
  while (offset < value.length) {
    if (!value.slice(offset).trim()) return true;
    fields.lastIndex = offset;
    if (!fields.exec(value)) return false;
    offset = fields.lastIndex;
  }
  return true;
}

export async function captureAntigravitySetup(input: PortableSetupInput): Promise<string[]> {
  const { target, home, configHome, environment, result, read, config, context, instruction, block } = input;
  if (target.selector.kind !== "project") block("selector", "Select an Antigravity project; conversation and remote-project settings need their own portable resolver.");
  if (target.version !== "1.5.14") block("native_version", "This Antigravity version needs a verified setup resolver before deployment.", "configuration/native_tools");
  for (const path of ["/etc/antigravity/admin_settings.json", "/Library/Application Support/Antigravity/admin_settings.json"])
    if (await input.policyPresent(path)) block("antigravity_admin_policy", "Antigravity administrator policy needs an explicitly reviewed destination equivalent.", "configuration/admin");
  const settings = await config(join(configHome, "settings.json"));
  if (Object.keys(await config(join(configHome, "cli", "settings.json"))).length)
    block("antigravity_legacy_settings", "An additional Antigravity CLI settings layer needs an explicit portable resolution.", "configuration/layers");
  for (const key of Object.keys(settings)) if (!DISPLAY.has(key) && !CONFIGURATION.has(key))
    block("unsupported_setting", "This Antigravity setting needs an explicit managed equivalent.", `configuration/${key}`);
  if (settings.modelProvider !== "gemini" || typeof settings.model !== "string" || !settings.model.trim())
    block("model_mapping", "Save an explicit Antigravity model on the Gemini API-key route; an account default or Google sign-in cannot be transferred to a hosted deployment.", "configuration/model");
  else result.configuration.model = `antigravity/${settings.model}`;
  const mode = settings.toolPermission ?? "request-review";
  if (!["", "accept-edits"].includes(settings.agentMode) || !["request-review", "strict", "always-proceed"].includes(mode)
    || settings.enableTerminalSandbox !== undefined && settings.enableTerminalSandbox !== false
    || settings.allowNonWorkspaceAccess !== undefined && settings.allowNonWorkspaceAccess !== false)
    block("antigravity_permissions", "Antigravity's account-dependent execution mode or sandbox needs an equivalent destination policy; save an explicit default or accept-edits mode to resolve it locally.", "configuration/permissions");
  if (settings.artifactReviewPolicy !== undefined && !["asks-for-review", "agent-decides"].includes(settings.artifactReviewPolicy)
    || settings.disableSlashCommands !== undefined && settings.disableSlashCommands !== false
    || settings.useG1Credits !== undefined && settings.useG1Credits !== false
    || settings.queuedMessages !== undefined && settings.queuedMessages !== "queue")
    block("unsupported_setting", "Antigravity review, command, credit or queued-message behavior needs an explicit managed equivalent.", "configuration");
  const permissions = object(settings.permissions), lists: Record<string, string[]> = {};
  if (settings.permissions !== undefined && (settings.permissions === null || typeof settings.permissions !== "object" || Array.isArray(settings.permissions))
    || Object.keys(permissions).some(name => !["allow", "ask", "deny"].includes(name)))
    block("antigravity_permissions", "Antigravity permissions require resolved allow, ask and deny lists.", "configuration/permissions");
  for (const name of ["allow", "ask", "deny"]) {
    const value = permissions[name] ?? [];
    if (!strings(value) || value.some(token => !/^(?:read_file|write_file|read_url|execute_url|command|unsandboxed|mcp)\([^\r\n]+\)$/.test(token))) {
      block("antigravity_permissions", "An Antigravity permission rule cannot be resolved safely.", `configuration/permissions/${name}`); lists[name] = [];
    } else lists[name] = [...new Set(value)];
  }
  result.configuration.permissions = { dialect: "antigravity", mode, allow: lists.allow!, ask: lists.ask!, deny: lists.deny! };
  for (const [key, value] of Object.entries(environment)) if (value && (/^(?:AGY_|ANTIGRAVITY_|GEMINI_)/.test(key) || key === "GOOGLE_GEMINI_BASE_URL")
    && !["AGY_CLI_DISABLE_AUTO_UPDATE", "AGY_ACP_FORCE_FILE_STORAGE", "GEMINI_API_KEY", "ANTIGRAVITY_GEMINI_API_KEY"].includes(key))
    block("antigravity_environment", "An Antigravity process override needs an explicit portable equivalent.", `configuration/${key}`);
  for (const name of ["antigravity-oauth-token", "mcp_oauth_tokens.json", "cache/acp-auth-state.json", "plugin-secrets.json"])
    await input.privateMetadata(join(configHome, name), name === "antigravity-oauth-token" ? "token" : "json");
  const projectCache = await config(join(configHome, "cache", "projects.json"));
  if (Object.keys(projectCache).length)
    block("antigravity_project_policy", "Saved Antigravity project overrides require a verified project-policy resolver before this setup can be deployed.", "configuration/project");
  const state = (await read(join(configHome, "jetski_state.pbtxt"), "configuration/state"))?.bytes?.toString("utf8");
  if (state && !inertStartupState(state))
    block("antigravity_project_policy", "Saved Antigravity shared or project policy needs explicit portable resolution.", "configuration/project");
  if (Object.keys(await config(join(configHome, "secplugins", "config.json"))).length)
    block("antigravity_admin_policy", "Antigravity security plugins need an equivalent destination policy.", "configuration/admin");

  const gemini = join(home, ".gemini"), shared = join(gemini, "config"), sharedConfig = await config(join(shared, "config.json"));
  for (const [key, value] of Object.entries(sharedConfig)) {
    if (key === "plugins" && Object.entries(object(value)).every(([name, entry]) => name === "swarm" && Object.keys(object(entry)).every(field => field === "enabled") && object(entry).enabled === true)) continue;
    block("antigravity_shared_policy", "Antigravity shared settings need a verified destination equivalent.", `configuration/shared/${key}`);
  }
  const chain: string[] = [target.project];
  for (let directory = target.project; ; directory = dirname(directory)) {
    if (await context(join(directory, ".git"))) { chain.splice(0, chain.length); for (let at = target.project; ; at = dirname(at)) { chain.push(at); if (at === directory) break; } break; }
    if (directory === dirname(directory)) break;
  }
  const roots = chain.flatMap(directory => DIRECTORIES.map(name => join(directory, name)));
  for (const directory of chain) if (Object.keys(await config(join(directory, ".gemini", "config.json"))).length)
    block("antigravity_discovery", "An Antigravity personal customization directory needs an explicit reviewed source selection.", "configuration/discovery");
  const seenInstructions = new Set<string>(); let instructionBytes = 0;
  const captureInstruction = async (path: string, modular = false): Promise<void> => {
    if (seenInstructions.has(path) || !await context(path)) return;
    seenInstructions.add(path);
    const bytes = (await read(path, "instructions"))?.bytes; if (!bytes) return;
    let body = bytes.toString("utf8");
    if (modular) {
      const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body);
      try {
        const document = parseDocument(front?.[1] ?? "", { uniqueKeys: true }), value = object(document.toJS({ maxAliasCount: 0 }));
        if (!front || document.errors.length || value.trigger !== "always_on" || Object.keys(value).some(key => !["trigger", "description", "globs", "glob"].includes(key))) {
          block("antigravity_rule_scope", "A conditional or invalid Antigravity rule needs an equivalent activation policy.", path); return;
        }
        body = body.slice(front[0].length);
      } catch { block("antigravity_rule_scope", "Antigravity rule metadata cannot be resolved safely.", path); return; }
    }
    if (/(?:^|\s)@(?:\[[^\]\r\n]*\]\([^\r\n)]+\)|[\w~./-]+)/.test(body))
      block("antigravity_rule_include", "An Antigravity rule references a source file that needs a portable instruction closure; application files stay outside the setup artifact.", path);
    instructionBytes += Buffer.byteLength(body);
    if (bytes.length > 24_000 || instructionBytes > 20_000)
      block("antigravity_rule_budget", "Antigravity rule truncation or deferred context needs an explicit destination equivalent.", path);
    await instruction(path, body);
  };
  for (const directory of [gemini, shared, ...[...chain].reverse(), ...[...roots].reverse()])
    for (const name of ["AGENTS.md", "GEMINI.md"]) await captureInstruction(join(directory, name));
  for (const root of [shared, ...[...roots].reverse()]) {
    const rules = join(root, "rules");
    for (const name of (await read(rules, "instructions"))?.names ?? []) if (name.endsWith(".md")) await captureInstruction(join(rules, name), true);
    for (const name of ["skills.json", "rules.json", "agents.json", "plugins.json"]) if (Object.keys(await config(join(root, name))).length)
      block("antigravity_discovery", "An Antigravity discovery manifest needs an explicitly reviewed portable resolution.", join(root, name));
    if (Object.keys(await config(join(root, "hooks.json"))).length)
      block("antigravity_hooks", "Antigravity lifecycle hooks need an explicit destination equivalent.", join(root, "hooks.json"));
    for (const [name, omitted] of [["agents", "subagents"], ["plugins", "plugins"], ["sidecars", "apps"]] as const)
      if (!input.excludeNative?.includes(omitted) && (await read(join(root, name), "configuration/extensions"))?.names?.length)
        block("antigravity_extension", "Authored Antigravity agents, plugins and sidecars need explicit portable equivalents.", join(root, name));
  }

  const servers: Value = Object.create(null), declarations = new Map<string, boolean>(), selections = new Map<string, { allow: string[] | null; deny: string[] }>();
  for (const root of [shared, ...[...roots].reverse()]) {
    const path = join(root, "mcp_config.json"), value = await config(path);
    if (Object.keys(value).some(name => name !== "mcpServers") || value.mcpServers !== undefined && !mapping(value.mcpServers)) block("tool_configuration", "This Antigravity MCP configuration needs an explicit managed equivalent.", path);
    for (const [name, raw] of Object.entries(object(value.mcpServers))) {
      const server = object(raw), disabled = server.disabled === true;
      if (declarations.has(name) && declarations.get(name) !== disabled)
        block("tool_configuration", "Antigravity MCP enabled and disabled declarations collide across source files; use an unambiguous source configuration.", `tools/${name}`);
      declarations.set(name, disabled);
      if (disabled) continue;
      if (!mapping(raw) || Object.keys(server).some(key => !["command", "args", "env", "serverUrl", "url", "headers", "disabled", "enabledTools", "disabledTools", "timeoutSeconds"].includes(key))
        || server.env !== undefined && !mapping(server.env)
        || server.timeoutSeconds !== undefined && server.timeoutSeconds !== 0
        || server.disabled !== undefined && server.disabled !== false
        || server.enabledTools !== undefined && !strings(server.enabledTools)
        || server.disabledTools !== undefined && !strings(server.disabledTools)
        || server.serverUrl !== undefined && server.url !== undefined && server.serverUrl !== server.url)
        block("tool_configuration", "An Antigravity MCP transport, selection or execution setting needs an exact destination equivalent.", `tools/${name}`);
      const url = server.serverUrl ?? server.url;
      if (url !== undefined && Object.keys(object(server.env)).length)
        block("tool_configuration", "An Antigravity remote MCP environment needs an explicit destination equivalent.", `tools/${name}`);
      if (url !== undefined && server.command !== undefined) block("tool_configuration", "An Antigravity MCP server must select one transport.", `tools/${name}`);
      const normalized = url !== undefined ? { url, type: "http", ...(server.headers === undefined ? {} : { headers: server.headers }) }
        : { command: server.command, args: server.args ?? [], env: object(server.env) };
      const selection = { allow: strings(server.enabledTools) ? server.enabledTools : null, deny: strings(server.disabledTools) ? [...server.disabledTools] : [] };
      if (Object.hasOwn(servers, name) && (JSON.stringify(servers[name]) !== JSON.stringify(normalized) || JSON.stringify(selections.get(name)) !== JSON.stringify(selection))) {
        block("tool_configuration", "Antigravity MCP names shared across configuration files have runtime-dependent precedence; use unique source server names.", `tools/${name}`); continue;
      }
      servers[name] = normalized; selections.set(name, selection);
    }
  }
  if (Object.keys(await config(join(configHome, "mcp_config.json"))).length)
    block("tool_configuration", "A legacy Antigravity MCP configuration needs explicit migration to the shared configuration before deployment.", "tools");
  for (const token of lists.deny!) if (token.startsWith("mcp(")) {
    const match = /^mcp\((\*|[^/*]+(?:\/(?:\*|[^/*]+)))\)$/.exec(token);
    if (!match) { block("antigravity_permissions", "This Antigravity MCP deny pattern needs an exact destination equivalent.", "configuration/permissions"); continue; }
    const [server, tool] = match[1] === "*" ? ["*", "*"] : match[1]!.split("/");
    for (const [name, selection] of selections) if (server === "*" || server === name) { if (tool === "*") selection.allow = []; else selection.deny.push(tool!); }
  }
  await input.tools(servers, "tools");
  for (const tool of result.configuration.tools) { tool.selection = { dialect: "exact", ...selections.get(tool.name)! }; tool.resources = ["list", "templates", "read"]; }
  const capabilities = new Set(CAPABILITIES); if (result.configuration.tools.length) capabilities.add("mcp_resources");
  result.configuration.native_tools = { version: target.version, complete: target.version === "1.5.14", source: "versioned-runtime",
    capabilities: [...capabilities].sort(), disabled: SOURCE_NATIVE_CAPABILITIES.filter(name => !capabilities.has(name)) };
  return [...new Set([join(configHome, "skills"), join(gemini, "skills"), ...roots.map(root => join(root, "skills")), join(shared, "skills")])];
}
