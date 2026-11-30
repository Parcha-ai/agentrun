/** OpenCode 1.19.5 configuration precedence and authored resources, without its plugin/network loader. */
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseDocument } from "yaml";
import type { PortableSetupInput } from "./source-portable.js";
import { SOURCE_RUNTIME_FACTS } from "./runtimes.js";
import { SOURCE_NATIVE_CAPABILITIES, type SourceNativeCapability } from "./source-snapshot-types.js";

const object = (value: unknown): Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const mapping = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const merge = (before: Record<string, any>, after: Record<string, any>): Record<string, any> => {
  const result = Object.assign(Object.create(null), before);
  for (const [key, value] of Object.entries(after)) result[key] = value && typeof value === "object" && !Array.isArray(value) ? merge(object(result[key]), value) : value;
  return result;
};
const enabled = (value: string | undefined): boolean => value === "1" || value === "true";
const display = new Set(["$schema", "theme", "keybinds", "tui", "logLevel", "username", "autoupdate", "layout", "watcher", "server"]);
const native: Record<string, readonly SourceNativeCapability[]> = {
  bash: ["shell"], read: ["file_read", "image_read"], edit: ["file_edit", "file_write"], glob: ["file_search"], grep: ["file_search"],
  task: ["subagents"], webfetch: ["web_fetch"], websearch: ["web_search"], todowrite: ["task_tracking"], skill: ["skills"], question: ["user_input"],
};

export async function captureOpenCodeSetup(input: PortableSetupInput): Promise<string[]> {
  const { target, home, configHome, environment: env, result, read, config, instruction, tools, context, policyPresent, privateMetadata, block } = input;
  if (target.version !== "1.19.5") block("native_version", "This OpenCode version needs a verified configuration resolver before deployment.", "configuration/native_tools");
  if (target.selector.kind !== "project" && target.selector.kind !== "agent") block("selector", "Select the OpenCode default or a named primary agent.");
  for (const key of ["OPENCODE_CONFIG_CONTENT", "OPENCODE_AUTH_CONTENT", "OPENCODE_PERMISSION", "OPENCODE_TEST_HOME", "OPENCODE_TEST_MANAGED_CONFIG_DIR"])
    if (env[key]) block("opencode_environment", "This OpenCode environment override needs an explicit managed equivalent.", `configuration/${key}`);
  for (const key of ["OPENCODE_EXPERIMENTAL", "OPENCODE_EXPERIMENTAL_LSP_TOOL", "OPENCODE_EXPERIMENTAL_PLAN_MODE", "OPENCODE_EXPERIMENTAL_CODE_MODE"])
    if (enabled(env[key])) block("opencode_native_tool", "An enabled experimental OpenCode tool needs a verified destination equivalent.", `configuration/${key}`);
  for (const path of ["/etc/opencode/opencode.json", "/etc/opencode/opencode.jsonc", "/Library/Application Support/opencode/opencode.json", "/Library/Application Support/opencode/opencode.jsonc", "/Library/Managed Preferences/ai.opencode.managed.plist", `/Library/Managed Preferences/${basename(home)}/ai.opencode.managed.plist`])
    if (await policyPresent(path)) block("native_managed_policy", "OpenCode system-managed settings must have a verified destination equivalent.", "configuration/managed_policy");
  const data = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode"), auth = join(data, "auth.json");
  await privateMetadata(auth); await privateMetadata(join(data, "mcp-auth.json"));
  if (await input.remoteConfiguration?.(auth)) block("native_managed_policy", "OpenCode authenticated remote configuration must be resolved before deployment.", "configuration/managed_policy");
  // The account database can select organization policy that is not represented by local config files.
  if (await context(join(data, "opencode.db"))) block("opencode_account_policy", "An OpenCode account database needs verified effective organization-policy inspection before deployment.", "configuration/managed_policy");

  const near: string[] = [];
  for (let dir = target.project; ; dir = dirname(dir)) { near.push(dir); if (await context(join(dir, ".git")) || dir === dirname(dir)) break; }
  const projectEnabled = !enabled(env.OPENCODE_DISABLE_PROJECT_CONFIG), dirs = [...new Set([configHome, ...(projectEnabled ? near.map(dir => join(dir, ".opencode")) : []), join(home, ".opencode"), ...(env.OPENCODE_CONFIG_DIR ? [env.OPENCODE_CONFIG_DIR] : [])])];
  let settings: Record<string, any> = Object.create(null);
  const load = async (path: string) => {
    const value = await config(path);
    if (value.instructions !== undefined && (!Array.isArray(value.instructions) || value.instructions.some(item => typeof item !== "string")))
      block("instruction_import", "OpenCode instructions must be an explicit list of local paths.", path);
    for (const key of ["mcp", "agent", "tools", "skills"]) if (value[key] !== undefined && !mapping(value[key]))
      block("unsupported_setting", "This OpenCode setting must be a configuration mapping.", `configuration/${key}`);
    for (const server of Object.values(object(value.mcp))) {
      const headers = object(object(server).headers);
      for (const [name, header] of Object.entries(headers)) {
        const reference = typeof header === "string" && header.match(/^Bearer \{env:([A-Z_][A-Z_0-9]*)\}$/);
        if (name.toLowerCase() === "authorization" && reference) headers[name] = `Bearer \${${reference[1]}}`;
      }
    }
    if (JSON.stringify(value).match(/\{(?:env|file):[^}]*\}/)) block("opencode_substitution", "OpenCode file and environment substitutions need a bounded explicit destination mapping.", path);
    const instructions = [...(Array.isArray(settings.instructions) ? settings.instructions : []), ...(Array.isArray(value.instructions) ? value.instructions : [])];
    settings = merge(settings, value); if (instructions.length) settings.instructions = [...new Set(instructions)];
  };
  for (const name of ["config.json", "opencode.json", "opencode.jsonc"]) await load(join(configHome, name));
  if (await context(join(configHome, "config"))) block("opencode_legacy_config", "Migrate the legacy OpenCode config file with OpenCode before deployment.", "configuration/config");
  if (env.OPENCODE_CONFIG) await load(resolve(target.project, env.OPENCODE_CONFIG));
  if (projectEnabled) for (const dir of [...near].reverse()) for (const name of ["opencode.json", "opencode.jsonc"]) await load(join(dir, name));
  const markdownAgents = new Map<string, { config: Record<string, any>; path: string }>();
  const agentFiles = async (dir: string, prefix = "", depth = 0): Promise<void> => {
    if (depth > 12) { block("opencode_agent", "The OpenCode agent directory exceeds the supported traversal depth.", dir); return; }
    for (const name of (await read(dir, "configuration/agents"))?.names ?? []) {
      const path = join(dir, name), value = await read(path, "configuration/agents");
      if (value?.names) { await agentFiles(path, `${prefix}${name}/`, depth + 1); continue; }
      if (!name.endsWith(".md") || !value?.bytes) continue;
      const body = value.bytes.toString("utf8"), match = body.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      try {
        const document = parseDocument(match?.[1] ?? ""); if (document.errors.length) throw new Error();
        const definition = object(document.toJS({ maxAliasCount: 0 })), id = definition.name ?? `${prefix}${name.slice(0, -3)}`;
        if (typeof id !== "string" || !id) throw new Error();
        markdownAgents.set(id, { path, config: { ...definition, prompt: body.slice(match?.[0].length ?? 0).trim() } });
      } catch { block("opencode_agent", "An OpenCode agent definition cannot be parsed safely.", path); }
    }
  };
  for (const dir of dirs) {
    if (dir.endsWith(".opencode") || dir === env.OPENCODE_CONFIG_DIR) for (const name of ["opencode.json", "opencode.jsonc"]) await load(join(dir, name));
    for (const name of ["agent", "agents"]) await agentFiles(join(dir, name));
    for (const name of ["plugin", "plugins", "tool", "tools", "command", "commands", "mode", "modes"])
      if ((await read(join(dir, name), `configuration/${name}`))?.names?.length) block("opencode_integration", "An authored OpenCode integration needs a verified managed equivalent.", join(dir, name));
  }
  const selected = target.selector.kind === "agent" ? target.selector.name : settings.default_agent ?? "build";
  for (const name of new Set(["build", ...Object.keys(object(settings.agent)), ...markdownAgents.keys()])) {
    const value = merge(object(object(settings.agent)[name]), markdownAgents.get(name)?.config ?? {});
    if (value.disable !== true && value.mode !== "subagent") input.selectableAgent?.(name);
  }
  const definition = merge(object(object(settings.agent)[selected]), markdownAgents.get(selected)?.config ?? {});
  if (typeof selected !== "string" || !selected || selected !== "build" && !Object.keys(definition).length || definition.disable === true || definition.mode === "subagent")
    block("selector", "Select an existing enabled OpenCode primary agent.", "configuration/agent");
  for (const [key, value] of Object.entries(settings)) {
    if (display.has(key) || ["model", "default_agent", "agent", "permission", "tools", "instructions", "mcp", "skills"].includes(key)) continue;
    if (["plugin", "command", "provider"].includes(key) && value && typeof value === "object" && !Object.keys(value).length) continue;
    if (["share", "autoshare"].includes(key) && ["manual", "disabled", false].includes(value)) continue;
    block("unsupported_setting", "This OpenCode setting needs a verified managed equivalent.", `configuration/${key}`);
  }
  for (const key of Object.keys(definition)) if (!["name", "model", "prompt", "description", "mode", "hidden", "color", "permission", "tools", "disable"].includes(key))
    block("unsupported_setting", "This selected OpenCode agent setting needs a verified managed equivalent.", `configuration/agent/${key}`);
  const model = definition.model ?? settings.model;
  if (typeof model !== "string" || !/^[^/\s]+\/[^\s]+$/.test(model)) block("model_mapping", "Save the selected OpenCode agent's explicit provider/model before deployment.", "configuration/model");
  else result.configuration.model = model;
  if (definition.prompt !== undefined) {
    if (typeof definition.prompt !== "string") block("opencode_prompt", "The selected OpenCode prompt must be text.", "configuration/agent/prompt");
    else await instruction(markdownAgents.get(selected)?.path ?? join(configHome, "selected-agent.md"), definition.prompt);
  }
  const disabledClaude = enabled(env.OPENCODE_DISABLE_CLAUDE_CODE) || enabled(env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT);
  for (const path of [join(env.OPENCODE_CONFIG_DIR || configHome, "AGENTS.md"), ...(!disabledClaude ? [join(home, ".claude", "CLAUDE.md")] : [])]) if (await context(path)) { await instruction(path); break; }
  if (projectEnabled) for (const name of ["AGENTS.md", ...(!disabledClaude ? ["CLAUDE.md"] : []), "CONTEXT.md"]) {
    const found: string[] = []; for (const dir of near) if (await context(join(dir, name))) found.push(join(dir, name));
    if (found.length) { for (const path of found) await instruction(path); break; }
  }
  for (const value of Array.isArray(settings.instructions) ? settings.instructions : []) {
    if (typeof value !== "string" || /[?*{}[\]]/.test(value) || /^https?:/.test(value)) { block("instruction_import", "Resolve OpenCode remote or patterned instructions into approved local files before deployment.", "configuration/instructions"); continue; }
    const path = value.startsWith("~/") ? join(home, value.slice(2)) : isAbsolute(value) ? value : undefined;
    if (path) { if (await context(path)) await instruction(path); else block("instruction_import", "A required instruction file is unavailable.", path); }
    else for (const dir of projectEnabled ? near : [configHome]) if (await context(join(dir, value))) await instruction(join(dir, value));
  }
  const permissions: Record<string, any> = { ...Object.fromEntries(Object.keys(native).map(name => [name, "allow"])), read: { "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" }, external_directory: "ask", doom_loop: "ask", question: selected === "build" ? "allow" : "deny" };
  const applyPolicy = (value: unknown) => {
    const layer = typeof value === "string" ? { "*": value } : object(value);
    if (value !== undefined && typeof value !== "string" && (value === null || typeof value !== "object" || Array.isArray(value))) block("opencode_permission", "An OpenCode permission layer must be an action or mapping.", "configuration/permission");
    for (const [key, rule] of Object.entries(layer)) {
      if (key === "*") { for (const name of Object.keys(permissions)) permissions[name] = rule; permissions["*"] = rule; }
      else permissions[key] = rule && typeof rule === "object" && !Array.isArray(rule) ? merge(typeof permissions[key] === "string" ? { "*": permissions[key] } : object(permissions[key]), rule) : rule;
    }
  };
  const legacyTools = (value: unknown) => {
    for (const [key, enabled] of Object.entries(object(value))) {
      if (typeof enabled !== "boolean") block("opencode_permission", "An OpenCode tool selection must be a boolean.", `configuration/tools/${key}`);
      else applyPolicy({ [["write", "edit", "patch"].includes(key) ? "edit" : key]: enabled ? "allow" : "deny" });
    }
  };
  legacyTools(settings.tools); applyPolicy(settings.permission); legacyTools(definition.tools); applyPolicy(definition.permission);
  const capabilities = new Set<SourceNativeCapability>();
  const webSearch = SOURCE_RUNTIME_FACTS.opencode.webSearchProviders.includes(String(result.configuration.model).split("/")[0]!) || ["OPENCODE_EXPERIMENTAL", "OPENCODE_ENABLE_EXA", "OPENCODE_EXPERIMENTAL_EXA", "OPENCODE_ENABLE_PARALLEL", "OPENCODE_EXPERIMENTAL_PARALLEL"].some(key => enabled(env[key]));
  for (const [name, kinds] of Object.entries(native)) if ((permissions[name] ?? permissions["*"]) !== "deny" && (name !== "websearch" || webSearch)) for (const kind of kinds) capabilities.add(kind);
  result.configuration.permissions = { dialect: "opencode", rules: permissions };
  const servers: Record<string, any> = Object.create(null);
  for (const [name, value] of Object.entries(object(settings.mcp))) {
    const raw = object(value); if (raw.enabled === false) continue;
    if (!mapping(value) || Object.keys(raw).some(key => !["type", "url", "command", "environment", "headers", "enabled", "oauth", "timeout"].includes(key)) || raw.oauth !== undefined && raw.oauth !== false || raw.timeout !== undefined
      || raw.enabled !== undefined && raw.enabled !== true || !["remote", "local"].includes(raw.type)
      || raw.type === "remote" && raw.environment !== undefined
      || raw.type === "local" && raw.headers !== undefined)
      block("tool_configuration", "This OpenCode MCP setting needs a verified destination equivalent.", `tools/${name}`);
    servers[name] = raw.type === "remote" ? { type: "http", url: raw.url, ...(raw.headers ? { headers: raw.headers } : {}) }
      : { command: Array.isArray(raw.command) ? raw.command[0] : raw.command,
        ...(Array.isArray(raw.command) ? { args: raw.command.slice(1) } : {}), ...(raw.environment ? { env: raw.environment } : {}) };
  }
  await tools(servers, "tools");
  for (const tool of result.configuration.tools) { tool.selection = { dialect: "exact", allow: permissions["*"] === "deny" ? [] : null, deny: [] }; tool.resources = []; }
  result.configuration.native_tools = { version: target.version, complete: target.version === "1.19.5", source: "versioned-runtime", capabilities: [...capabilities].sort(), disabled: SOURCE_NATIVE_CAPABILITIES.filter(name => !capabilities.has(name)) };
  const roots: string[] = [];
  if (!enabled(env.OPENCODE_DISABLE_EXTERNAL_SKILLS)) {
    const external = [...(!enabled(env.OPENCODE_DISABLE_CLAUDE_CODE) && !enabled(env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS) ? [".claude"] : []), ".agents"];
    for (const scope of [home, ...near]) for (const dir of external) roots.push(join(scope, dir, "skills"));
  }
  for (const dir of dirs) for (const name of ["skill", "skills"]) roots.push(join(dir, name));
  const skills = object(settings.skills);
  if (Object.keys(skills).some(key => !["paths", "urls"].includes(key)) || skills.urls !== undefined && (!Array.isArray(skills.urls) || skills.urls.length)
    || skills.paths !== undefined && !Array.isArray(skills.paths)) block("opencode_skills", "OpenCode skill catalogs need a verified local selected-resource closure.", "configuration/skills");
  for (const path of Array.isArray(skills.paths) ? skills.paths : []) {
    if (typeof path !== "string") block("opencode_skills", "An additional skill root must be a local path.", "configuration/skills");
    else roots.push(path.startsWith("~/") ? join(home, path.slice(2)) : resolve(target.project, path));
  }
  return [...new Set(roots)];
}
