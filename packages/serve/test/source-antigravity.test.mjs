import assert from "node:assert/strict";
import test from "node:test";
import { captureAntigravitySetup } from "../dist/native/source-antigravity.js";

const home = "/fixture/home", project = "/fixture/repo/app", configHome = `${home}/.gemini/antigravity-cli`;
const settingsPath = `${configHome}/settings.json`;
const portable = { model: "Gemini 3.5 Flash", modelProvider: "gemini", agentMode: "", toolPermission: "request-review", enableTerminalSandbox: false };
function fixture(files = {}, overrides = {}) {
  const values = new Map(Object.entries({ [settingsPath]: JSON.stringify(portable), ...files }));
  const result = { configuration: { model: null, permissions: {}, tools: [], credentials: [] }, blockers: [] };
  const instructions = [], privateFiles = [];
  const read = async path => values.has(path) ? { bytes: Buffer.from(values.get(path)) }
    : [...values.keys()].some(key => key.startsWith(path + "/"))
      ? { names: [...new Set([...values.keys()].filter(key => key.startsWith(path + "/")).map(key => key.slice(path.length + 1).split("/")[0]))].sort() } : null;
  const input = { home, configHome, environment: {}, result,
    target: { runtime: "antigravity", project, version: "1.5.14", selector: { kind: "project" } },
    read, config: async path => { const value = await read(path); return value?.bytes ? JSON.parse(value.bytes) : {}; },
    context: async path => Boolean(await read(path)), policyPresent: async path => Boolean(await read(path)),
    directories: async () => [], privateMetadata: async path => { privateFiles.push(path); },
    instruction: async (path, content) => { instructions.push({ path, content: content ?? (await read(path))?.bytes?.toString() }); },
    tools: async tools => { result.configuration.tools = Object.entries(tools).map(([name, value]) => ({ name, transport: value.url ? "http" : "stdio", ...value, credentials: [] })); },
    block: (code, message, path) => result.blockers.push({ code, message, path }), ...overrides };
  return { input, result, instructions, privateFiles };
}

test("Antigravity captures explicit key model, ancestor rules and ordered flat skill roots without repository or credentials", async () => {
  const f = fixture({
    "/fixture/repo/.git/HEAD": "ref: refs/heads/main",
    "/fixture/repo/GEMINI.md": "Root instructions",
    [`${project}/AGENTS.md`]: "Project instructions",
    [`${home}/.gemini/GEMINI.md`]: "Personal instructions",
    [`${project}/.agents/rules/always.md`]: "---\ntrigger: always_on\n---\nAlways follow this rule.",
    [`${project}/application.ts`]: "Application code must stay local",
    [`${configHome}/antigravity-oauth-token`]: "private-fixture",
  });
  const roots = await captureAntigravitySetup(f.input);
  assert.equal(f.result.configuration.model, "antigravity/Gemini 3.5 Flash");
  assert.deepEqual(f.result.configuration.permissions, { dialect: "antigravity", mode: "request-review", allow: [], ask: [], deny: [] });
  assert.equal(f.result.blockers.length, 0, JSON.stringify(f.result.blockers));
  assert.ok(f.result.configuration.native_tools.capabilities.includes("browser"));
  assert.deepEqual(roots.slice(0, 3), [`${configHome}/skills`, `${home}/.gemini/skills`, `${project}/.agents/skills`]);
  assert.ok(roots.includes("/fixture/repo/.agents/skills"));
  assert.equal(roots.at(-1), `${home}/.gemini/config/skills`);
  assert.equal(f.instructions.length, 4);
  assert.ok(f.instructions.some(item => item.content === "Always follow this rule."));
  assert.ok(!f.instructions.some(item => item.path.endsWith("application.ts")));
  assert.ok(f.privateFiles.includes(`${configHome}/antigravity-oauth-token`));
  assert.ok(!JSON.stringify(f.result).includes("private-fixture"));
});

test("Antigravity retains exact MCP selection and deny precedence, omitting disabled servers", async () => {
  const f = fixture({
    [settingsPath]: JSON.stringify({ ...portable, permissions: { allow: ["mcp(tasks/*)"], ask: ["command(*)"], deny: ["mcp(tasks/remove)"] } }),
    [`${home}/.gemini/config/mcp_config.json`]: JSON.stringify({ mcpServers: {
      tasks: { serverUrl: "https://tasks.example/mcp", enabledTools: ["find", "remove"], disabledTools: ["archive"] },
      unused: { disabled: true, command: "private-local-server" },
    } }),
  });
  await captureAntigravitySetup(f.input);
  assert.equal(f.result.blockers.length, 0, JSON.stringify(f.result.blockers));
  assert.deepEqual(f.result.configuration.tools.map(tool => [tool.name, tool.url, tool.selection, tool.resources]), [
    ["tasks", "https://tasks.example/mcp", { dialect: "exact", allow: ["find", "remove"], deny: ["archive", "remove"] }, ["list", "templates", "read"]],
  ]);
});

for (const [name, files, code] of [
  ["implicit account-dependent mode", { [settingsPath]: JSON.stringify({ model: "explicit", modelProvider: "gemini" }) }, "antigravity_permissions"],
  ["Google sign-in model route", { [settingsPath]: JSON.stringify({ ...portable, modelProvider: "" }) }, "model_mapping"],
  ["conditional rule", { [`${project}/.agents/rules/scoped.md`]: "---\ntrigger: glob\nglobs: '*.ts'\n---\nScoped rule" }, "antigravity_rule_scope"],
  ["rule include", { [`${project}/AGENTS.md`]: "Read @[local](./application.ts)" }, "antigravity_rule_include"],
  ["extensionless rule reference", { [`${project}/AGENTS.md`]: "Read @README" }, "antigravity_rule_include"],
  ["discovery manifest", { [`${project}/.agents/skills.json`]: '{"entries":[{"path":"other-skills"}]}' }, "antigravity_discovery"],
  ["saved project policy", { [`${configHome}/cache/projects.json`]: '{"/fixture/repo/app":"project-one"}' }, "antigravity_project_policy"],
  ["shared policy", { [`${home}/.gemini/config/config.json`]: '{"permissions":{"deny":["command(*)"]}}' }, "antigravity_shared_policy"],
  ["unresolved serialized state", { [`${configHome}/jetski_state.pbtxt`]: 'future_security_policy: { restricted: true }' }, "antigravity_project_policy"],
  ["admin policy", { "/etc/antigravity/admin_settings.json": "{}" }, "antigravity_admin_policy"],
  ["MCP name collision", { [`${home}/.gemini/config/mcp_config.json`]: '{"mcpServers":{"same":{"serverUrl":"https://one.example/mcp"}}}', [`${project}/.agents/mcp_config.json`]: '{"mcpServers":{"same":{"serverUrl":"https://two.example/mcp"}}}' }, "tool_configuration"],
  ["disabled MCP name collision", { [`${home}/.gemini/config/mcp_config.json`]: '{"mcpServers":{"same":{"serverUrl":"https://one.example/mcp"}}}', [`${project}/.agents/mcp_config.json`]: '{"mcpServers":{"same":{"disabled":true}}}' }, "tool_configuration"],
  ["MCP timeout", { [`${project}/.agents/mcp_config.json`]: '{"mcpServers":{"tasks":{"serverUrl":"https://tasks.example/mcp","timeoutSeconds":600}}}' }, "tool_configuration"],
  ["malformed MCP map", { [`${project}/.agents/mcp_config.json`]: '{"mcpServers":[{"serverUrl":"https://tasks.example/mcp"}]}' }, "tool_configuration"],
  ["malformed MCP environment", { [`${project}/.agents/mcp_config.json`]: '{"mcpServers":{"local":{"command":"service","env":"not-a-map"}}}' }, "tool_configuration"],
  ["remote MCP environment", { [`${project}/.agents/mcp_config.json`]: '{"mcpServers":{"remote":{"serverUrl":"https://tasks.example/mcp","env":{"SELECT_ACCOUNT":"second"}}}}' }, "tool_configuration"],
  ["custom hook", { [`${project}/.agents/hooks.json`]: '{"hooks":{"PreToolUse":[{"command":"check"}]}}' }, "antigravity_hooks"],
]) test(`Antigravity refuses ${name} without silently losing its source policy`, async () => {
  const f = fixture(files);
  await captureAntigravitySetup(f.input);
  assert.ok(f.result.blockers.some(item => item.code === code), JSON.stringify(f.result.blockers));
});

test("Antigravity accepts only verified inert startup state metadata", async () => {
  const f = fixture({ [`${configHome}/jetski_state.pbtxt`]: 'post_onboarding: { completed_steps: POST_ONBOARDING_STEP_TYPE_MANAGER_WELCOME }\nmigrations: { key: 3 value: MIGRATION_STATUS_COMPLETED }' });
  await captureAntigravitySetup(f.input);
  assert.deepEqual(f.result.blockers, []);
  const malformed = fixture({ [`${configHome}/jetski_state.pbtxt`]: 'post_onboarding: { completed_steps: POST_ONBOARDING_STEP_TYPE_MANAGER_WELCOME policy: true }' });
  await captureAntigravitySetup(malformed.input);
  assert.ok(malformed.result.blockers.some(item => item.code === "antigravity_project_policy"));
});

test("Antigravity refuses a custom Gemini endpoint instead of relabeling it as the public provider", async () => {
  const f = fixture({}, { environment: { GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:4000" } });
  await captureAntigravitySetup(f.input);
  assert.ok(f.result.blockers.some(item => item.code === "antigravity_environment" && item.path === "configuration/GOOGLE_GEMINI_BASE_URL"));
});
