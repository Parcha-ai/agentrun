/** Goose's pinned configuration is read through the granted snapshot reader; extensions are never started. */
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { PortableSetupInput } from "./source-portable.js";
import { SOURCE_NATIVE_CAPABILITIES, type SourceNativeCapability } from "./source-snapshot-types.js";

type Values = Record<string, any>;
const object = (value: unknown): Values => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Values : {};
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string" && item.length > 0);
const DISPLAY = new Set(["GOOSE_CLI_MIN_PRIORITY", "GOOSE_CLI_THEME", "GOOSE_CLI_LIGHT_THEME", "GOOSE_CLI_DARK_THEME", "GOOSE_CLI_SHOW_COST", "GOOSE_CLI_BELL", "GOOSE_TELEMETRY_ENABLED"]);
const SETTINGS = new Set(["active_provider", "providers", "GOOSE_PROVIDER", "GOOSE_MODEL", "GOOSE_MODE", "extensions", "CONTEXT_FILE_NAMES", "GOOSE_THINKING_EFFORT", "CLAUDE_THINKING_TYPE", "CLAUDE_THINKING_ENABLED", "GEMINI3_THINKING_LEVEL"]);
const PROCESS_METADATA = new Set(["GOOSE_PATH_ROOT", "GOOSE_ADDITIONAL_CONFIG_FILES", "GOOSE_DISABLE_KEYRING", "GOOSE_DISABLE_SESSION_NAMING"]);
const EXTENSIONS: Readonly<Record<string, { enabled: boolean; capabilities: readonly SourceNativeCapability[] }>> = {
  developer: { enabled: true, capabilities: ["shell", "file_read", "file_write", "file_edit", "file_search", "image_read"] },
  analyze: { enabled: true, capabilities: ["code_analysis"] },
  apps: { enabled: true, capabilities: ["apps"] },
  extensionmanager: { enabled: true, capabilities: ["plugins"] },
  // Ordinary CLI/ACP project sessions have no scheduler service, even when its extension is enabled.
  scheduler: { enabled: true, capabilities: [] },
  summon: { enabled: true, capabilities: ["subagents"] },
  skills: { enabled: true, capabilities: ["skills"] },
  tom: { enabled: true, capabilities: [] },
  todo: { enabled: false, capabilities: ["task_tracking"] },
  chatrecall: { enabled: false, capabilities: ["session_messaging"] },
  summarize: { enabled: false, capabilities: ["context_management"] },
  code_execution: { enabled: false, capabilities: ["shell"] },
};

export async function captureGooseSetup(input: PortableSetupInput): Promise<string[]> {
  const { target, home, configHome, environment, result, config, read, context, instruction, tools, block } = input;
  if (target.selector.kind !== "project") block("selector", "Select the Goose project; recipes and saved sessions need their own portable setup.");
  if (target.version !== "1.59.2") block("native_version", "This Goose version needs a verified configuration resolver before deployment.", "configuration/native_tools");
  if (await input.policyPresent("/etc/goose/config.yaml"))
    block("goose_system_policy", "The system Goose configuration needs an explicitly reviewed managed policy.", "configuration/system");
  const settings: Values = Object.create(null);
  for (const path of [...(environment.GOOSE_ADDITIONAL_CONFIG_FILES?.split(delimiter).filter(Boolean) ?? []), join(configHome, "config.yaml")]) {
    if (!isAbsolute(path)) { block("goose_config_path", "Additional Goose configuration files need an explicit absolute source path.", "configuration/layers"); continue; }
    for (const [key, value] of Object.entries(await config(path))) {
      if (["extensions", "providers"].includes(key)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) { block("goose_configuration", "A Goose configuration layer has an invalid mapping.", `configuration/${key}`); continue; }
        const merged = Object.assign(Object.create(null), object(settings[key]));
        for (const [name, entry] of Object.entries(value)) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) block("goose_configuration", "A Goose configuration entry needs a valid mapping.", `configuration/${key}`);
          else merged[name] = { ...object(merged[name]), ...entry };
        }
        settings[key] = merged;
      } else settings[key] = value;
    }
  }
  for (const key of Object.keys(settings)) if (!SETTINGS.has(key) && !DISPLAY.has(key))
    block("unsupported_setting", "This Goose setting needs an explicit managed equivalent.", `configuration/${key}`);
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    if (SETTINGS.has(key)) settings[key] = value;
    else if ((key.startsWith("GOOSE_") || /^(?:ANTHROPIC|OPENAI|CLAUDE|GEMINI3)_/.test(key))
      && !/(?:KEY|TOKEN|SECRET|PASSWORD)$/.test(key) && !DISPLAY.has(key) && !PROCESS_METADATA.has(key))
      block("unsupported_setting", "This Goose process setting needs an explicit managed equivalent.", `configuration/${key}`);
  }
  // Native JSON environment overrides are parsed as configuration, never executed or expanded.
  for (const key of ["extensions", "providers", "CONTEXT_FILE_NAMES"]) if (typeof settings[key] === "string") {
    try { settings[key] = JSON.parse(settings[key]); }
    catch { block("goose_configuration", "A Goose process configuration override cannot be resolved safely.", `configuration/${key}`); delete settings[key]; }
  }
  const provider = environment.GOOSE_PROVIDER ?? settings.active_provider ?? settings.GOOSE_PROVIDER;
  const providerConfig = object(object(settings.providers)[provider]);
  if (Object.keys(providerConfig).some(key => !["model", "enabled", "configured"].includes(key)))
    block("goose_provider", "Custom Goose provider settings need a verified destination route.", "configuration/providers");
  const model = environment.GOOSE_MODEL ?? (typeof providerConfig.model === "string" && providerConfig.model ? providerConfig.model : settings.GOOSE_MODEL);
  if (typeof provider !== "string" || !provider || typeof model !== "string" || !model)
    block("model_mapping", "Save an explicit Goose provider and model before deploying this setup.", "configuration/model");
  else result.configuration.model = `${provider}/${model}`;
  const efforts: Readonly<Record<string, string>> = { off: "off", disabled: "off", none: "off", low: "low", medium: "medium", med: "medium", high: "high", max: "max", xhigh: "max" };
  let thinking = typeof settings.GOOSE_THINKING_EFFORT === "string" ? efforts[settings.GOOSE_THINKING_EFFORT.toLowerCase()] : undefined;
  if (settings.GOOSE_THINKING_EFFORT !== undefined && thinking === undefined)
    block("goose_thinking", "This Goose thinking setting cannot be resolved safely.", "configuration/thinking");
  if (thinking === undefined) {
    const legacy = typeof settings.CLAUDE_THINKING_TYPE === "string" ? settings.CLAUDE_THINKING_TYPE.toLowerCase() : undefined;
    if (["adaptive", "enabled"].includes(legacy ?? "")) thinking = "high";
    else if (legacy === "disabled") thinking = "off";
    else if ([true, false, "true", "false"].includes(settings.CLAUDE_THINKING_ENABLED)) thinking = [true, "true"].includes(settings.CLAUDE_THINKING_ENABLED) ? "high" : "off";
    else if (typeof settings.GEMINI3_THINKING_LEVEL === "string" && ["low", "high"].includes(settings.GEMINI3_THINKING_LEVEL.toLowerCase())) thinking = settings.GEMINI3_THINKING_LEVEL.toLowerCase();
  }
  if (thinking !== undefined) {
    if (["low", "medium", "high", "max"].includes(thinking)) result.configuration.thinking = thinking;
    else block("goose_thinking", "This Goose thinking level needs an exact supported destination equivalent.", "configuration/thinking");
  }
  const mode = settings.GOOSE_MODE ?? "auto";
  if (!["auto", "approve", "chat", "smart_approve"].includes(mode)) block("goose_permissions", "This Goose mode cannot be mapped to a managed permission policy.", "configuration/permissions");
  const permissions = await config(join(configHome, "permission.yaml"));
  if (Object.keys(permissions).some(key => !["user", "smart_approve"].includes(key))) block("goose_permissions", "This Goose permission category needs a managed equivalent.", "configuration/permissions");
  for (const value of Object.values(permissions)) {
    const policy = object(value);
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(policy).some(key => !["always_allow", "ask_before", "never_allow"].includes(key))
      || Object.values(policy).some(value => !Array.isArray(value) || value.length))
      block("goose_permissions", "Goose tool-specific permission rules need an exact managed tool mapping before deployment.", "configuration/permissions");
  }
  result.configuration.permissions = { dialect: "goose", mode, user: { always_allow: [], ask_before: [], never_allow: [] } };

  const hintNames = settings.CONTEXT_FILE_NAMES ?? [".goosehints", "AGENTS.md"];
  if (!strings(hintNames) || hintNames.some(name => /[\\/]/.test(name) || name === "." || name === ".."))
    block("goose_context", "Goose context files need explicit portable filenames.", "configuration/CONTEXT_FILE_NAMES");
  else {
    const chain = [target.project];
    for (let dir = target.project; ; dir = dirname(dir)) {
      if (await context(join(dir, ".git"))) { chain.splice(0, chain.length); for (let item = target.project; ; item = dirname(item)) { chain.unshift(item); if (item === dir) break; } break; }
      if (dir === dirname(dir)) break;
    }
    const agentsHome = environment.GOOSE_PATH_ROOT && isAbsolute(environment.GOOSE_PATH_ROOT) ? join(environment.GOOSE_PATH_ROOT, ".agents") : join(home, ".agents");
    const hints = [...hintNames.map(name => join(configHome, name)), ...(hintNames.includes("AGENTS.md") ? [join(agentsHome, "AGENTS.md")] : []), ...chain.flatMap(dir => hintNames.map(name => join(dir, name)))];
    for (const path of new Set(hints)) {
      if (!await context(path)) continue;
      const content = (await read(path, "instructions"))?.bytes;
      if (!content) continue;
      if (/(?:^|\s)@([a-zA-Z0-9_\-./]+(?:\.[a-zA-Z0-9]+)+|[A-Z][a-zA-Z0-9_\-]*|[a-zA-Z0-9_\-./]*[./][a-zA-Z0-9_\-./]*)/.test(content.toString("utf8")))
        block("goose_hint_import", "Expand the referenced Goose instruction files into the reviewed setup; application files are not uploaded.", "configuration/instructions");
      await instruction(path);
    }
    let visited = 0;
    const nested = async (directory: string, depth: number): Promise<void> => {
      if (++visited > 10_000 || depth > 32) { block("goose_nested_context", "Nested Goose instruction discovery exceeds its bounded directory scan.", "configuration/instructions"); return; }
      if (depth > 0) for (const name of hintNames) if (await context(join(directory, name)))
        block("goose_nested_context", "Nested Goose instructions need an equivalent directory-scoped activation policy before deployment.", "configuration/instructions");
      for (const name of await input.directories(directory)) {
        if (visited > 10_000) break;
        if (![".git", ".hg", ".svn", ".agents", ".goose", ".claude"].includes(name)) await nested(join(directory, name), depth + 1);
      }
    };
    await nested(target.project, 0);
    for (const dir of input.excludeNative?.includes("plugins") ? [] : [join(agentsHome, "plugins"), join(target.project, ".agents", "plugins")])
      if (await context(dir) && (await read(dir, "configuration/plugins"))?.names?.length) block("goose_plugins", "Goose plugin resources need an explicit reviewed portable setup.", "configuration/plugins");
  }
  const configured = object(settings.extensions), native = new Map(Object.entries(EXTENSIONS).map(([name, value]) => [name, value.enabled]));
  const remote: Values = Object.create(null), selections = new Map<string, string[] | null>();
  for (const [key, raw] of Object.entries(configured)) {
    const value = object(raw), name = typeof value.name === "string" ? value.name : key;
    if (Object.hasOwn(EXTENSIONS, key) && (name !== key || !["builtin", "platform"].includes(value.type))) {
      block("goose_extension", "A reserved Goose extension entry needs its native platform configuration before deployment.", `tools/${key}`); continue;
    }
    if (typeof value.enabled !== "boolean" || typeof value.type !== "string") { block("goose_extension", "A Goose extension needs a resolved type and enabled state.", `tools/${key}`); continue; }
    if (Object.hasOwn(EXTENSIONS, name) && ["builtin", "platform"].includes(value.type)) {
      native.set(name, value.enabled);
      if (value.enabled && ((value.available_tools !== undefined && (!strings(value.available_tools) || value.available_tools.length))
        || Object.keys(value).some(field => !["name", "enabled", "type", "bundled", "display_name", "description", "timeout", "available_tools"].includes(field))))
        block("goose_extension", "This Goose native extension customization needs an exact managed equivalent.", `tools/${key}`);
      continue;
    }
    if (!value.enabled) continue;
    if (value.type !== "streamable_http" && value.type !== "stdio") { block("goose_extension", "This Goose extension needs a verified managed equivalent.", `tools/${key}`); continue; }
    if (Object.keys(value).some(field => !["type", "name", "enabled", "uri", "cmd", "args", "headers", "env_keys", "envs", "timeout", "description", "available_tools", "bundled", "display_name"].includes(field))
      || Object.keys(object(value.envs)).length || (value.env_keys !== undefined && (!strings(value.env_keys) || value.env_keys.length))
      || (value.timeout !== undefined && value.timeout !== 300) || (value.description !== undefined && value.description !== ""))
      block("tool_configuration", "This Goose extension environment, timeout or instruction setting needs an explicit managed equivalent.", `tools/${key}`);
    if (value.available_tools !== undefined && !strings(value.available_tools)) block("tool_configuration", "Goose available_tools must be an exact list of tool names.", `tools/${key}`);
    selections.set(name, strings(value.available_tools) && value.available_tools.length ? value.available_tools : null);
    if (Object.hasOwn(remote, name)) block("tool_configuration", "Multiple Goose extensions use the same name; select an unambiguous portable setup.", `tools/${key}`);
    remote[name] = value.type === "stdio" ? { command: value.cmd, args: value.args ?? [], env: object(value.envs) } : { url: value.uri, type: "http", ...(value.headers === undefined ? {} : { headers: value.headers }) };
  }
  if (native.get("summon") && !input.excludeNative?.includes("subagents")) {
    const directories = [join(configHome, "agents"), join(configHome, "recipes"), ...[target.project, home].flatMap(dir => [
      ...[".goose", ".claude", ".agents"].map(name => join(dir, name, "agents")), ...[".goose", ".agents"].map(name => join(dir, name, "recipes")),
    ])];
    for (const path of directories) if (await context(path) && (await read(path, "configuration/delegation"))?.names?.length)
      block("goose_delegation", "Goose authored agents and recipes need an explicit portable delegation setup or a reviewed subagents exclusion.", "configuration/delegation");
    if ((await read(target.project, "configuration/delegation"))?.names?.some(name => /\.ya?ml$/i.test(name)))
      block("goose_delegation", "Project YAML may supply Goose recipes. Review the delegation setup or explicitly exclude subagents without uploading application files.", "configuration/delegation");
  }
  await tools(remote, "tools");
  for (const tool of result.configuration.tools) {
    tool.selection = { dialect: "exact", allow: selections.get(tool.name) ?? null, deny: [] };
    tool.resources = ["list", "templates", "read"];
  }
  const capabilities = new Set<SourceNativeCapability>();
  for (const [name, enabled] of native) if (enabled) for (const capability of EXTENSIONS[name]!.capabilities) capabilities.add(capability);
  if (native.get("code_execution")) block("goose_extension", "This Goose code-execution interface needs an exact managed equivalent.", "tools/code_execution");
  if (result.configuration.tools.length) capabilities.add("mcp_resources");
  result.configuration.native_tools = { version: target.version, source: "versioned-runtime", complete: !result.blockers.some(item => ["native_version", "goose_extension", "goose_configuration"].includes(item.code)), capabilities: [...capabilities].sort(), disabled: SOURCE_NATIVE_CAPABILITIES.filter(name => !capabilities.has(name)) };
  if (!native.get("skills")) return [];
  return [...new Set([join(target.project, ".agents", "skills"), join(target.project, ".goose", "skills"), join(target.project, ".claude", "skills"), join(home, ".agents", "skills"), join(configHome, "skills"), join(home, ".claude", "skills"), join(home, ".config", "agents", "skills")])].map(path => resolve(path));
}
