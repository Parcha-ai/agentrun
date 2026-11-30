import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { sourceSnapshotDigest } from "../dist/native/source-snapshot-types.js";
import { prepareSource } from "../dist/source-sync/prepare.js";
import { sourcePolicy } from "../dist/source-sync/destination.js";
import { toolSelectionDigest } from "../dist/source-sync/tool-selection.js";
import { seedEntries } from "../dist/source-sync/snapshots.js";

const sign = value => ({ ...value, digest: sourceSnapshotDigest(value) });
function snapshot() {
  const text = "---\nname: inspect\ndescription: Inspect the supplied project.\n---\nRead assets/data.bin before running scripts/check.sh.\n";
  const blobs = {}, entries = [{ path: "project", role: "project", type: "directory", bytes: 0, mode: 0o750 }];
  for (const [path, value, mode] of [["skills/owned/inspect/SKILL.md", text, 0o644], ["skills/owned/inspect/assets/data.bin", Buffer.from([0, 255, 128]), 0o600], ["skills/owned/inspect/scripts/check.sh", "#!/bin/sh\nprintf checked\n", 0o755]]) {
    const bytes = Buffer.from(value), sha256 = createHash("sha256").update(bytes).digest("hex");
    entries.push({ path, role: "skill", type: "file", bytes: bytes.length, sha256, mode }); blobs[sha256] = bytes.toString("base64");
  }
  return sign({ version: 1, complete: true, source: { runtime: "codex", machine_id: "fixture", project: "/fixture/project", selector: { kind: "project" } }, entries, blobs,
    instructions: { text: "Keep the original instruction whitespace.\n\n", layers: [] }, skills: [{ name: "inspect", path: "skills/owned/inspect", source: "fixture" }],
    configuration: { model: "source-model", tools: [{ name: "tracker", transport: "http", url: "https://tools.example/mcp", credentials: ["tracker-account"] }], permissions: { sandbox_mode: "workspace-write", approval_policy: "on-request" }, credentials: ["model-provider"] }, project: { git: null }, blockers: [] });
}
const guard = { key: "destination.fixture", fields: { generation: "current" } };
function destination(overrides = {}) {
  return {
    model: async s => ({ sourceModel: s.configuration.model, model: "openai/fixture-model", harness: "pi", guards: [guard] }),
    tool: async source => ({ source, tools: ["mcp:tracker/read_issue"], guards: [guard] }),
    policy: async s => ({ source: s.configuration.permissions, tools: ["read", "write", "edit", "bash"], computer: { kind: "container" }, toolSettings: { bash: { permission: "ask" } } }),
    credentials: async names => ({ resolved: names, guards: [guard] }),
    check: async () => ({ warnings: [], stamp: { mcpPin: { fixture: "validated destination pin" } } }), ...overrides,
  };
}
const refused = (promise, code) => assert.rejects(promise, error => error.blockers?.some(b => b.code === code));

test("prepare keeps original instructions, authored skill metadata and exact supported destination settings", async () => {
  const s = snapshot(); s.configuration.thinking = "ultra"; s.digest = sourceSnapshotDigest(s);
  const before = structuredClone(s); let checked;
  const made = await prepareSource(s, destination({ model: async source => ({ sourceModel: source.configuration.model, model: "openai/fixture-model", harness: "codex", thinking: source.configuration.thinking }), check: async revision => { checked = structuredClone(revision); return { warnings: [], stamp: { mcpPin: { fixture: "validated" } } }; } }));
  assert.equal(made.revision.kind, "agentic");
  assert.equal(made.revision.body.instructions, s.instructions.text);
  assert.equal(made.revision.body.model, "openai/fixture-model");
  assert.equal(made.revision.body.thinking, "ultra");
  assert.deepEqual(made.revision.body.tools, ["read", "write", "edit", "bash", "mcp:tracker/read_issue"]);
  assert.deepEqual(made.revision.body.toolSettings, { bash: { permission: "ask" } });
  assert.deepEqual(made.revision.body.computer, { kind: "container" });
  assert.equal(made.revision.skills["inspect/SKILL.md"], Buffer.from(s.blobs[s.entries[1].sha256], "base64").toString());
  assert.equal(made.revision.body.skills["inspect/SKILL.md"], s.entries[1].sha256);
  assert.equal(made.revision.body.maxCostUsd, undefined, "Move invents no spending cap");
  for (const field of ["native", "sdk", "cli_learning", "sourceSync"]) assert.equal(made.revision.body[field], undefined);
  assert.deepEqual(made.revision.mcpPin, { fixture: "validated" });
  assert.equal(checked.body.model, made.revision.body.model, "ordinary checks see the final managed definition");
  assert.ok(made.guards.some(item => item.key === guard.key));
  assert.deepEqual(s, before, "binary assets, scripts and their modes remain exact in the immutable snapshot");
});

test("prepare refuses incomplete or corrupt source bytes before any destination resolver runs", async () => {
  let calls = 0; const deps = destination({ model: async () => { calls++; throw new Error("must not resolve"); } });
  const s = snapshot(); await refused(prepareSource(sign({ ...s, complete: false, blockers: [{ code: "missing_file", message: "Sync the missing file." }] }), deps), "missing_file");
  const corrupt = structuredClone(s); corrupt.blobs[s.entries[1].sha256] = Buffer.from("changed").toString("base64");
  await assert.rejects(prepareSource(corrupt, deps)); assert.equal(calls, 0);
});

test("a matching tool name with a different endpoint is not the required capability identity", async () => {
  await refused(prepareSource(snapshot(), destination({ tool: async source => ({ source: { ...source, url: "https://different.example/mcp" }, tools: ["mcp:tracker/read_issue"], guards: [guard] }) })), "tool_identity");
});

test("unsupported permissions, unresolved aliases and missing destination credentials cannot be silently dropped", async () => {
  await refused(prepareSource(snapshot(), destination({ policy: async () => ({ source: {}, tools: ["read"] }) })), "policy_mapping");
  await refused(prepareSource(snapshot(), destination({ model: async () => ({ sourceModel: "different-model", model: "openai/fixture-model", harness: "pi" }) })), "model_mapping");
  const unknown = snapshot(); unknown.configuration.model = null;
  await refused(prepareSource(sign(unknown), destination()), "model_mapping");
  await refused(prepareSource(snapshot(), destination({ credentials: async () => ({ resolved: ["model-provider"] }) })), "credentials_missing");
  await refused(prepareSource(snapshot(), destination({ policy: async () => ({ blockers: [{ code: "unsupported_policy", path: "approval_policy", message: "Select an equivalent destination approval policy." }] }) })), "unsupported_policy");
  const thinking = snapshot(); thinking.configuration.thinking = "ultra";
  for (const downgraded of [undefined, "xhigh"]) await refused(prepareSource(sign(thinking), destination({
    model: async s => ({ sourceModel: s.configuration.model, model: "openai/fixture-model", harness: "codex", thinking: downgraded }),
  })), "reasoning_mapping");
});

test("Move treats ordinary host setup warnings as blockers and preserves their actionable field", async () => {
  await assert.rejects(prepareSource(snapshot(), destination({ check: async () => ({ warnings: [{ field: "definition.computer", reason: "not_set_up_here", message: "Configure a destination executor." }], stamp: {} }) })), error => {
    assert.deepEqual(error.blockers, [{ code: "not_set_up_here", path: "definition.computer", message: "Configure a destination executor." }]); return true;
  });
});

test("authored UTF-8 BOM bytes remain part of the skill metadata and digest", async () => {
  const s = snapshot(), entry = s.entries[1], previous = entry.sha256;
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(s.blobs[previous], "base64")]);
  entry.sha256 = createHash("sha256").update(bytes).digest("hex"); entry.bytes = bytes.length;
  delete s.blobs[previous]; s.blobs[entry.sha256] = bytes.toString("base64");
  const made = await prepareSource(sign(s), destination());
  assert.deepEqual(Buffer.from(made.revision.skills["inspect/SKILL.md"]), bytes);
  assert.equal(made.revision.body.skills["inspect/SKILL.md"], entry.sha256);
});

test("destination MCP account guards survive preparation without entering the revision", async () => {
  const sealed = Buffer.from([5, 9, 17, 33]), mcpGuard = { name: "tracker", url: "https://tools.example/mcp", auth: "bearer", credentialChangedAt: 123, tools: [{ name: "read_issue" }], sealed };
  const made = await prepareSource(snapshot(), destination({ tool: async source => ({ source, tools: ["mcp:tracker/read_issue"], guards: [guard], mcpGuards: [mcpGuard] }) }));
  assert.deepEqual(made.mcpGuards, [mcpGuard]);
  assert.equal(made.mcpGuards[0].sealed, sealed, "the transaction compares the original prepared account generation");
  assert.equal(made.revision.mcpGuards, undefined);
  assert.equal(made.revision.body.mcpGuards, undefined);
  assert.equal(JSON.stringify(made.revision).includes(JSON.stringify([...sealed])), false, "sealed account bytes are not revision content or pins");
});

test("verified empty MCP selection prepares no external grants while retaining account guards", async () => {
  const source = snapshot(); source.configuration.tools[0].selection = { dialect: "exact", allow: [], deny: [] };
  source.configuration.tools[0].resources = ["list", "templates", "read"];
  const mcpGuard = { name: "tracker", url: "https://tools.example/mcp", auth: "none", credentialChangedAt: null, tools: [], sealed: null };
  const made = await prepareSource(sign(source), destination({ tool: async requirement => ({ source: requirement, tools: [], guards: [guard], mcpGuards: [mcpGuard] }) }));
  assert.deepEqual(made.revision.body.tools, ["read", "write", "edit", "bash"]);
  assert.deepEqual(made.mcpGuards, [mcpGuard]);
  assert.ok(made.guards.some(item => item.key === guard.key));
  await refused(prepareSource(sign(source), destination({ tool: async requirement => ({ source: requirement, tools: [] }) })), "tool_identity");
  await refused(prepareSource(sign(source), destination({ tool: async requirement => ({ source: { ...requirement, name: "other" }, tools: [], guards: [guard] }) })), "tool_identity");
});

test("destination selection omits disabled source credentials and adds only approval-gated catalogue tools", async () => {
  const s = snapshot(), before = structuredClone(s); let requested;
  const made = await prepareSource(s, destination({
    selection: async () => ({ source_tools: [{ name: 'tracker', selected: false }], added_tools: ['monid:apify/search'], digest: 'e'.repeat(64), guards: [guard] }),
    tool: async () => { throw new Error('disabled source must not resolve or require its account'); },
    credentials: async names => { requested = names; return { resolved: names }; },
    policy: async source => ({ source: source.configuration.permissions, tools: ['read'], toolSettings: { 'monid:apify/search': { permission: 'allow' } } }),
    check: async () => ({ warnings: [{ field: 'definition.tools[1]', reason: 'priced_by_usage', message: 'Usage pricing.' }], stamp: {} }),
  }));
  assert.deepEqual(requested, ['model-provider']);
  assert.deepEqual(made.revision.body.tools, ['read', 'monid:apify/search']);
  assert.equal(made.revision.body.toolSettings['monid:apify/search'].permission, 'ask');
  assert.equal(made.toolSelection, 'e'.repeat(64));
  assert.deepEqual(s, before, 'destination choices never rewrite captured settings or assets');
});

test("a destination native omission prepares the exact authored setup under its own authority digest", async () => {
  const value = snapshot(); value.scope = 'setup'; value.entries = value.entries.filter(entry => entry.role !== 'project');
  value.configuration.permissions = { approval_policy: 'never', sandbox_mode: 'danger-full-access', web_search: 'disabled' };
  value.configuration.native_tools = { version: '0.172.0', complete: true, source: 'versioned-runtime', capabilities: ['file_read', 'subagents'], disabled: [] };
  const s = sign(value), before = structuredClone(s), record = { selection: { snapshot: s.digest, source_tools: [{ name: 'tracker', selected: true }], added_tools: [], native_exclusions: ['subagents'] }, catalog: {} };
  const deps = destination({ selection: async () => ({ ...record.selection, digest: toolSelectionDigest(record), guards: [guard] }),
    model: async source => ({ sourceModel: source.configuration.model, model: 'openai/fixture-model', harness: 'codex' }),
    policy: async (source, external, exclusions) => sourcePolicy(source, [{ id: 'docker', available: true, network: 'allowlist' }], external, exclusions) });
  const made = await prepareSource(s, deps);
  assert.deepEqual(made.revision.body.tools, ['read', 'mcp:tracker/read_issue']);
  assert.equal(made.revision.body.harness, 'codex');
  assert.equal(made.toolSelection, toolSelectionDigest(record));
  assert.equal(made.revision.skills['inspect/SKILL.md'], Buffer.from(s.blobs[s.entries[0].sha256], 'base64').toString());
  assert.deepEqual(seedEntries(s), seedEntries(before), 'materialization retains the exact authored bytes, paths and modes');
  assert.deepEqual(s, before);
  record.selection.native_exclusions = [];
  assert.notEqual(made.toolSelection, toolSelectionDigest(record));
  await refused(prepareSource(s, deps), 'native_capability');
});


test("explicit destination repository tools preserve source tools and settings without changing snapshot bytes", async () => {
  const s = snapshot(), before = structuredClone(s), tool = "mcp:github/GITHUB_GET_REPOSITORY_CONTENT";
  const extra = { instructions: "Read acme/widgets at the reviewed commit through the repository connector.", tools: [tool], toolSettings: { [tool]: { pin: { owner: "acme", repo: "widgets", ref: "a".repeat(40), path: { relative_path: true } } } }, guards: [guard] };
  for (const harness of ["pi", "codex", "claude-agent"]) {
    const made = await prepareSource(s, destination({ model: async source => ({ sourceModel: source.configuration.model, model: "openai/fixture", harness }), additions: async source => {
      assert.deepEqual(source, s, 'repository authorization receives the exact imported policy');
      return extra;
    } }));
    assert.deepEqual(made.revision.body.tools, ["read", "write", "edit", "bash", "mcp:tracker/read_issue", tool]);
    assert.deepEqual(made.revision.body.toolSettings[tool].pin, extra.toolSettings[tool].pin);
    assert.equal(made.revision.body.toolSettings.bash.permission, "ask");
    assert.equal(made.revision.body.instructions, `${s.instructions.text}\n\n${extra.instructions}`);
  }
  assert.deepEqual(s, before);
  await refused(prepareSource(s, destination({ additions: async () => ({ blockers: [{ code: "repository_connection", message: "Finish repository setup." }] }) })), "repository_connection");
  await refused(prepareSource(s, destination({ additions: async () => ({ ...extra, tools: ["mcp:tracker/read_issue"] }) })), "destination_tool_collision");
});
