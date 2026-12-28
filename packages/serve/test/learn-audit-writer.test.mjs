// Which agents the shadow audit may run a second time (learn/audit.ts auditWriterOf): one whose every tool only reads.
// A built-in by the audit's own list of what each tool does, never the replay's READ_TOOLS (which call nodes a check's
// replay may run live); an MCP tool by its pinned annotations; a computer's tools are writes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const { auditWriterOf, auditsOffWords } = await import("../dist/learn/audit.js");
const { toolClassOf } = await import("../dist/learn/replay-calls.js");

const agent = (tools, extra = {}) => ({ body: { tools, ...extra }, mcpPin: null });

/** The tools a template's definition grants (its front matter's `tools: [...]` line). */
const templateTools = (name) => {
  const text = readFileSync(new URL(`../templates/${name}/agent.md`, import.meta.url), "utf8");
  return /^tools: \[(.*)\]$/m.exec(text)[1].split(",").map((one) => one.trim());
};

test("an agent granted only built-ins that read is audited: the file read among them", () => {
  assert.deepEqual(templateTools("inbound-lead"), ["read", "web_search", "web_fetch"]);
  assert.equal(auditWriterOf(agent(templateTools("inbound-lead"))), undefined, "the inbound-lead template's tools");
  for (const tools of [["read"], ["web_fetch", "web_search", "pdf_pages", "llm"], ["email_search", "email_read"], ["calendar_events"], []]) {
    assert.equal(auditWriterOf(agent(tools)), undefined, tools.join(", "));
  }
});

test("an agent that can call a built-in that writes, or reaches a person, is never audited: that tool is named", () => {
  for (const tool of ["write", "edit", "bash", "web_save", "fal", "email_draft", "email_send", "email_file", "browser", "ask_person", "wake", "subagent", "learned_workflow", "bash_background", "tools_call", "codemode", "something_new"]) {
    assert.equal(auditWriterOf(agent(["read", "web_search", tool])), tool, tool);
  }
  assert.equal(auditsOffWords(auditWriterOf(agent(["read", "write"]))), "audits off: write can write");
  assert.equal(auditWriterOf(agent(["read"], { computer: { kind: "browser" } })), "browser", "a browser computer brings its tool");
  assert.equal(auditWriterOf(agent(["read"], { computer: { kind: "desktop" } })), "computer_observe", "a desktop brings its tools");
});

test("an MCP tool reads only by its pinned annotations: readOnlyHint and not destructive", () => {
  const mcpPin = { fake: { tools: [{ name: "lookup", annotations: { readOnlyHint: true } }, { name: "wipe", annotations: { readOnlyHint: true, destructiveHint: true } }, { name: "plain" }] } };
  assert.equal(auditWriterOf({ body: { tools: ["read", "mcp:fake/lookup"] }, mcpPin }), undefined);
  for (const tool of ["mcp:fake/wipe", "mcp:fake/plain", "mcp:fake/unlisted", "mcp:other/lookup"]) {
    assert.equal(auditWriterOf({ body: { tools: ["read", "mcp:fake/lookup", tool] }, mcpPin }), tool, tool);
  }
});

test("the replay's rule is its own: a check's call node still never runs the file read live", () => {
  assert.equal(toolClassOf("read"), "write");
});
