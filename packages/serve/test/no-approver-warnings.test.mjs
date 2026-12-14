// On a server where no one can answer an ask (accounts off: hosted, the API-only profile), the runner's gate refuses
// every call that asks, at once (tool-gate.ts noApproverText). An agent saved there with a tool whose calls would ask is
// told so at its save, a warning naming the tool, on create and on revise alike; it still saves. A server with accounts
// on, where the owner answers in the console, says nothing of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, serve } from "./support.mjs";

const { listedEffect, noApproverWarnings, noApproverWords, shellDecides, wildcardListed } = await import("../dist/no-approver-warnings.js");

const ASK = { permission: "ask" };
const NAMED = /asks for the owner's approval at each call, and this server has no owner sign-in/;
const ours = (warnings) => (warnings ?? []).filter((one) => NAMED.test(one.message));

test("each tool whose calls would ask is named, on its own field; none that allows or denies", () => {
  const body = { tools: ["read", "write", "email_send", "mcp:docs/search"], toolSettings: { write: ASK, "mcp:docs/search": { permission: "allow" } } };
  assert.deepEqual(noApproverWarnings(body, {}), [
    { field: "definition.tools[1]", reason: "not_set_up_here", message: noApproverWords("write") },
    { field: "definition.tools[2]", reason: "not_set_up_here", message: noApproverWords("email_send") },
  ]);
  assert.match(noApproverWords("write"), /^write asks for the owner's approval at each call, .* Set write to allow or deny in the agent's Tools\.$/);
  // An MCP tool asks by default; the server's allow, or the agent's deny, means no ask.
  assert.deepEqual(noApproverWarnings({ tools: ["mcp:docs/search"] }, {}).map((one) => one.field), ["definition.tools[0]"]);
  assert.deepEqual(noApproverWarnings({ tools: ["mcp:docs/search"] }, { "mcp:docs/*": { permission: "allow" } }), []);
  assert.deepEqual(noApproverWarnings({ tools: ["mcp:docs/search"], toolSettings: { "mcp:docs/search": { permission: "deny" } } }, {}), []);
});

test("approvals never lets every ask run, as at the gate, so nothing is named", () => {
  assert.deepEqual(noApproverWarnings({ tools: ["email_send", "mcp:docs/search"], approvals: "never" }, {}), []);
  assert.deepEqual(noApproverWarnings({ tools: ["write"], toolSettings: { write: ASK }, approvals: "never" }, {}), [], "an agent's own ask runs unattended under never too (tool-gate.ts permissionFrom)");
});

test("allow_reads on the server's wildcard lifts a read tool's ask alone, by the save's listing, as at the gate", () => {
  const tools = (server) => (server === "docs" ? [{ name: "search", annotations: { readOnlyHint: true } }, { name: "delete", annotations: { destructiveHint: true } }, { name: "post" }] : undefined);
  const effectOf = (tool) => listedEffect(tool, tools);
  const server = { "mcp:docs/*": { allow_reads: true } };
  const named = (tool, more = {}) => noApproverWarnings({ tools: [tool], ...more }, server, { effectOf }).map((one) => one.message);
  assert.deepEqual(named("mcp:docs/search"), [], "a read: every call runs");
  assert.deepEqual(named("mcp:docs/delete"), [noApproverWords("mcp:docs/delete")], "a destructive tool still asks");
  assert.deepEqual(named("mcp:docs/post"), [noApproverWords("mcp:docs/post")], "a tool the server does not annotate is a write, as the gate reads it");
  assert.deepEqual(named("mcp:gone/x"), [noApproverWords("mcp:gone/x")], "a tool the save could not list: nothing lifts it");
  // The agent's own ask is never lifted by the server's allow_reads, read or not.
  assert.deepEqual(named("mcp:docs/search", { toolSettings: { "mcp:docs/search": ASK } }), [noApproverWords("mcp:docs/search")]);
  assert.equal(listedEffect("mcp:docs/search", tools), "read");
  assert.equal(listedEffect("mcp:docs/post", tools), "write");
  assert.equal(listedEffect("mcp:gone/x", tools), undefined);
  assert.equal(listedEffect("read", tools), undefined);
});

test("a tool the agent's run gets by default, set to ask, is named on its tool setting; one its run would not get is not", () => {
  const defaults = ["browser"];
  assert.deepEqual(noApproverWarnings({ tools: ["read"], toolSettings: { browser: ASK } }, {}, { defaults }), [{ field: "definition.tool_settings.browser", reason: "not_set_up_here", message: noApproverWords("browser") }]);
  assert.deepEqual(noApproverWarnings({ tools: ["read"] }, {}, { defaults }), [], "a default tool allows unless set to ask");
  // No browser key here: defaultTools leaves the browser out of the run, so its ask is never met.
  assert.deepEqual(noApproverWarnings({ tools: ["read"], toolSettings: { browser: ASK } }, {}, { defaults: [] }), []);
});

test("a server or provider wildcard grant names each tool under it a setting makes ask, on the wildcard's field", () => {
  // The server allows the wildcard, and its search tool apart from it asks: every search call is refused.
  const server = { "mcp:docs/*": { permission: "allow" }, "mcp:docs/search": ASK, "mcp:other/x": ASK };
  assert.deepEqual(noApproverWarnings({ tools: ["read", "mcp:docs/*"] }, server), [{ field: "definition.tools[1]", reason: "not_set_up_here", message: noApproverWords("mcp:docs/search") }]);
  // The agent's own setting of one tool counts the same; its deny of it is no ask.
  assert.deepEqual(noApproverWarnings({ tools: ["mcp:docs/*"], toolSettings: { "mcp:docs/*": { permission: "allow" }, "mcp:docs/delete": ASK } }, {}).map((one) => one.message), [noApproverWords("mcp:docs/delete")]);
  assert.deepEqual(noApproverWarnings({ tools: ["mcp:docs/*"], toolSettings: { "mcp:docs/search": { permission: "deny" } } }, server), []);
  // A wildcard that asks is named itself, once.
  assert.deepEqual(noApproverWarnings({ tools: ["monid:exa/*"] }, {}).map((one) => one.message), [noApproverWords("monid:exa/*")]);
});

test("a setting of a tool the save no longer lists under the wildcard names nothing; with no listing, every setting counts", () => {
  const server = { "mcp:docs/*": { permission: "allow" }, "mcp:docs/search": ASK, "mcp:docs/removed": ASK };
  const tools = (name) => (name === "docs" ? [{ name: "search" }, { name: "read" }] : undefined);
  const listed = (grant) => wildcardListed(grant, tools, undefined);
  assert.deepEqual(noApproverWarnings({ tools: ["mcp:docs/*"] }, server, { listed }).map((one) => one.message), [noApproverWords("mcp:docs/search")]);
  assert.deepEqual(noApproverWarnings({ tools: ["mcp:docs/*"] }, server).map((one) => one.message), [noApproverWords("mcp:docs/removed"), noApproverWords("mcp:docs/search")]);
  assert.deepEqual(wildcardListed("mcp:docs/*", tools, undefined), ["mcp:docs/search", "mcp:docs/read"]);
  assert.equal(wildcardListed("mcp:gone/*", tools, undefined), undefined, "a server the save could not list");
  assert.deepEqual(wildcardListed("monid:exa/*", tools, { "monid:exa/search": {}, "monid:apollo/people": {} }), ["monid:exa/search"]);
  assert.equal(wildcardListed("read", tools, undefined), undefined);
});

test("bash asks first on a run with no computer (Mode 2's exec): named only where the run's shell is not on a computer", () => {
  assert.equal(shellDecides("bash"), true);
  assert.equal(shellDecides("read"), false);
  assert.deepEqual(noApproverWarnings({ tools: ["read", "bash"] }, {}, { where: { computer: false } }).map((one) => one.message), [noApproverWords("bash")]);
  assert.deepEqual(noApproverWarnings({ tools: ["read", "bash"] }, {}, { where: { computer: true } }), []);
  assert.deepEqual(noApproverWarnings({ tools: ["bash"], toolSettings: { bash: { permission: "allow" } } }, {}, { where: { computer: false } }), []);
});

test("through the API with accounts off: create and revise warn, naming the tool, and the agent saves", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t);
  const made = await api("POST", "/agents", agent("asker", { tools: ["read", "write"], tool_settings: { write: ASK } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(ours(made.body.warnings), [{ field: "definition.tools[1]", reason: "not_set_up_here", message: noApproverWords("write") }]);
  const revised = await api("PUT", "/agents/asker/definition", { definition: { ...agent("asker").definition, version: 2, tools: ["read", "edit"], tool_settings: { edit: ASK } } });
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  assert.deepEqual(ours(revised.body.warnings).map((one) => one.message), [noApproverWords("edit")]);
  const quiet = await api("POST", "/agents", agent("allows", { tools: ["read", "write"] }));
  assert.equal(quiet.status, 201);
  assert.deepEqual(ours(quiet.body.warnings), [], "built-in tools allow by default: nothing to say");
});

test("through the API with accounts on: the owner answers asks in the console, so the save says nothing of them", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t, { accounts: true, openSetup: true });
  const made = await api("POST", "/agents", agent("asker", { tools: ["read", "write"], tool_settings: { write: ASK } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(ours(made.body.warnings), []);
});
