import assert from "node:assert/strict";
import test from "node:test";
import { captureCursorSetup, cursorSkillEligible } from "../dist/native/source-cursor.js";

function setup(files = {}, overrides = {}) {
  const home = "/fixture/user", project = "/fixture/project", configHome = `${home}/.cursor`;
  const values = new Map(Object.entries({
    [`${configHome}/cli-config.json`]: JSON.stringify({ version: 1, model: { modelId: "model-explicit" }, hasChangedDefaultModel: true }),
    ...files,
  }));
  const result = { source: { runtime: "cursor" }, entries: [], blobs: {}, instructions: { text: "", layers: [] }, skills: [],
    configuration: { model: null, permissions: {}, tools: [], credentials: [] }, project: { git: null }, blockers: [] };
  const read = async path => values.has(path) ? { bytes: Buffer.from(values.get(path)) }
    : [...values.keys()].some(key => key.startsWith(path + "/"))
      ? { names: [...new Set([...values.keys()].filter(key => key.startsWith(path + "/")).map(key => key.slice(path.length + 1).split("/")[0]))].sort() }
      : null;
  const captured = [], privateFiles = [];
  const input = { home, project, configHome, environment: {}, result,
    target: { runtime: "cursor", project, selector: { kind: "project" }, version: "2026.11.13-eacade1" },
    read, config: async path => { const value = await read(path); return value?.bytes ? JSON.parse(value.bytes) : {}; },
    context: async path => Boolean(await read(path)), policyPresent: async path => Boolean(await read(path)),
    directories: async path => ((await read(path))?.names ?? []).filter(name => [...values.keys()].some(key => key.startsWith(path + "/" + name + "/"))),
    privateMetadata: async path => { privateFiles.push(path); },
    instruction: async (path, contents) => { captured.push({ path, contents: contents ?? (await read(path))?.bytes?.toString() }); },
    tools: async value => { result.configuration.tools = Object.entries(value).map(([name, tool]) => ({ name, transport: tool.url ? "http" : "stdio", ...tool, credentials: [] })); },
    block: (code, message, path) => result.blockers.push({ code, message, path }),
    ...overrides,
  };
  return { input, result, captured, privateFiles };
}

test("Cursor captures explicit model, unconditional rules and skill roots without application files or auth", async () => {
  const f = setup({
    "/fixture/project/AGENTS.md": "Project instructions",
    "/fixture/project/.cursor/rules/always.mdc": "---\nalwaysApply: true\n---\nFollow the project contract.",
    "/fixture/user/.cursor/rules/global.mdc": "---\nalwaysApply: true\n---\nGlobal instructions",
    "/fixture/project/application.ts": "application contents",
    "/fixture/user/.cursor/auth.json": '{"accessToken":"not-a-secret"}',
    "/fixture/user/.cursor/skills/global/SKILL.md": "skill",
    "/fixture/project/.agents/skills/project/SKILL.md": "skill",
  });
  const roots = await captureCursorSetup(f.input);
  assert.equal(f.result.configuration.model, "model-explicit");
  assert.deepEqual(f.result.configuration.permissions, { dialect: "cursor", allow: ["Shell(ls)"], deny: [] });
  assert.equal(f.result.blockers.length, 0, JSON.stringify(f.result.blockers));
  assert.deepEqual(roots, [
    "/fixture/project/.cursor/rules",
    ...[".cursor", ".claude", ".codex", ".grok", ".agents"].map(dir => `/fixture/project/${dir}/skills`),
    ...[".cursor", ".claude", ".codex", ".grok", ".agents"].map(dir => `/fixture/user/${dir}/skills`),
    "/fixture/user/.cursor/skills-cursor",
  ]);
  assert.equal(f.captured.length, 3);
  assert.ok(f.captured.some(item => item.contents === "Follow the project contract."));
  assert.ok(f.privateFiles.includes("/fixture/user/.cursor/auth.json"));
  assert.ok(!JSON.stringify(f.result).includes("not-a-secret"));
  assert.ok(!f.captured.some(item => item.path.endsWith("application.ts")));
});

for (const [path, eligible] of [
  ["/fixture/.codex/skills/imagegen/SKILL.md", false],
  ["/fixture/.codex/skills/nested/openai-docs/SKILL.md", false],
  ["/fixture/.cursor/skills/imagegen/SKILL.md", true],
  ["/fixture/.agents/skills/openai-docs/SKILL.md", true],
  ["/fixture/.cursor/skills/.hidden/visible/SKILL.md", false],
  ["/fixture/.cursor/skills-cursor/.hidden/SKILL.md", false],
  ["/fixture/.hidden/.cursor/skills/visible/SKILL.md", true],
]) test(`Cursor native skill discovery eligibility: ${path}`, () => {
  assert.equal(cursorSkillEligible(path), eligible);
});

test("Cursor unions project permissions, keeps project MCP precedence and exact denied tools", async () => {
  const f = setup({
    "/fixture/project/.cursor/cli.json": JSON.stringify({ permissions: { allow: ["Mcp(tasks:*)"], deny: ["Mcp(tasks:delete)"] } }),
    "/fixture/user/.cursor/mcp.json": JSON.stringify({ mcpServers: { tasks: { url: "https://old.example/mcp" }, disabled: { url: "https://off.example/mcp" } } }),
    "/fixture/project/.cursor/mcp.json": JSON.stringify({ mcpServers: { tasks: { url: "https://tasks.example/mcp" } } }),
    "/fixture/user/.cursor/projects/fixture-project/mcp-disabled.json": '["disabled"]',
  });
  await captureCursorSetup(f.input);
  assert.equal(f.result.blockers.length, 0, JSON.stringify(f.result.blockers));
  assert.deepEqual(f.result.configuration.permissions, { dialect: "cursor", allow: ["Shell(ls)", "Mcp(tasks:*)"], deny: ["Mcp(tasks:delete)"] });
  assert.deepEqual(f.result.configuration.tools.map(tool => [tool.name, tool.url, tool.selection]), [
    ["tasks", "https://tasks.example/mcp", { dialect: "exact", allow: null, deny: ["delete"] }],
  ]);
});

test("Cursor tool-wide MCP denial retains the server's separate resource selection", async () => {
  const f = setup({
    "/fixture/project/.cursor/cli.json": '{"permissions":{"allow":[],"deny":["Mcp(tasks:*)"]}}',
    "/fixture/project/.cursor/mcp.json": '{"mcpServers":{"tasks":{"url":"https://tasks.example/mcp"}}}',
  });
  await captureCursorSetup(f.input);
  assert.deepEqual(f.result.configuration.tools.map(tool => [tool.name, tool.selection, tool.resources]), [
    ["tasks", { dialect: "exact", allow: [], deny: [] }, ["list", "templates", "read"]],
  ]);
});

test("Cursor stops nested discovery when its directory budget is exhausted", async () => {
  const f = setup({ "/fixture/project/.git/HEAD": "ref: refs/heads/main" }, {
    directories: async path => path === "/fixture/project" ? Array.from({ length: 10_010 }, (_, index) => `folder-${index}`) : [],
  });
  await captureCursorSetup(f.input);
  assert.equal(f.result.blockers.filter(block => block.code === "cursor_nested_scope").length, 1);
});

for (const [name, files, code] of [
  ["conditional rule", { "/fixture/project/.cursor/rules/scoped.mdc": "---\nglobs: '*.ts'\nalwaysApply: false\n---\nScoped" }, "cursor_rule_scope"],
  ["sandbox", { "/fixture/user/.cursor/cli-config.json": '{"model":{"modelId":"x"},"hasChangedDefaultModel":true,"sandbox":{"mode":"enabled"}}' }, "cursor_sandbox"],
  ["hook", { "/fixture/project/.cursor/hooks.json": '{"version":1,"hooks":{"beforeShellExecution":[{"command":"check"}]}}' }, "cursor_hooks"],
  ["remote default model", { "/fixture/user/.cursor/cli-config.json": '{"model":{"modelId":"cached-model"}}' }, "model_mapping"],
  ["model credentials or reasoning override", { "/fixture/user/.cursor/cli-config.json": '{"model":{"modelId":"explicit","thinkingDetails":{"thinkingLevel":"high"}},"hasChangedDefaultModel":true}' }, "model_mapping"],
  ["MCP deny glob", { "/fixture/project/.cursor/cli.json": '{"permissions":{"allow":[],"deny":["Mcp(tasks:delete*)"]}}' }, "cursor_permission"],
  ["meaningful unknown setting", { "/fixture/project/.cursor/cli.json": '{"model":{"modelId":"override"}}' }, "unsupported_setting"],
  ["nested scoped setup", { "/fixture/project/.git/HEAD": "ref: refs/heads/main", "/fixture/project/app/AGENTS.md": "Only this subtree" }, "cursor_nested_scope"],
]) test(`Cursor refuses ${name} instead of silently discarding source behavior`, async () => {
  const f = setup(files);
  await captureCursorSetup(f.input);
  assert.ok(f.result.blockers.some(block => block.code === code), JSON.stringify(f.result.blockers));
});
