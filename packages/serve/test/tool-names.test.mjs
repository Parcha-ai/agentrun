// One tool-name grammar: an MCP tool's name is read the same at each place that takes one. Its tool settings (set), a
// learned workflow's tools (learn) and an agent's grant (grant) all accept a name, or all refuse it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const { settingsIssues } = await import("../dist/tool-plane.js");
const { learnedWorkflowTools } = await import("../dist/tools.js");
const { blockersOf } = await import("../dist/runnable.js");

/** Whether the server's tool settings take `name` as a key. */
const set = (name) => settingsIssues({ [name]: { permission: "deny" } }).length === 0;
/** Whether a learned workflow may name `name`, granted by its own name. */
const learn = (name) => learnedWorkflowTools([name], undefined, { mcp: true }).includes(name);
/** Whether an agent on pi may be granted `name`, its server saved and listing the tool. */
const grant = async (name) => {
  const tool = name.slice(name.indexOf("/") + 1);
  const blockers = await blockersOf({}, { kind: "agentic", instructions: "Do it.", tools: [name], harness: "pi", model: "anthropic/claude-sonnet-5-5" }, {}, { mcp: () => [{ name: tool, inputSchema: { type: "object" } }] });
  return !blockers.some((b) => b.field === "definition.tools[0]");
};

test("an MCP tool's name is accepted or refused alike at set, learn and grant", async () => {
  const cases = [
    // A Composio action, through its MCP server (the composio preset): upper case and underscores.
    ["mcp:github/GITHUB_CREATE_AN_ISSUE", true],
    ["mcp:linear-app/create_issue", true],
    ["mcp:hn/HACKERNEWS_GET_FRONTPAGE", true],
    // A dot is no character of a tool's name on the model APIs: refused everywhere, never set or learned but not granted.
    ["mcp:linear/issue.create", false],
    // A tool's name is at most 64 characters.
    [`mcp:docs/${"a".repeat(65)}`, false],
    // A server's name is lowercase letters, digits and dashes, starting with a letter.
    ["mcp:My_Server/search", false],
    ["mcp:my.server/search", false],
  ];
  for (const [name, ok] of cases) {
    assert.deepEqual({ name, set: set(name), learn: learn(name), grant: await grant(name) }, { name, set: ok, learn: ok, grant: ok });
  }
});

test("a server's wildcard is a settings key of a well-formed server only", () => {
  assert.equal(set("mcp:github/*"), true);
  assert.equal(set("mcp:My_Server/*"), false);
});

test("parseToolName reads each shape of a catalog name, and formatToolName writes it back", async () => {
  const { formatToolName, isMcpName, isMonidName, mcpNameOf, parseToolName } = await import("../dist/tool-names.js");
  const shapes = [
    ["read", { kind: "plain", name: "read" }],
    ["mcp:github/GITHUB_CREATE_AN_ISSUE", { kind: "mcp", server: "github", tool: "GITHUB_CREATE_AN_ISSUE" }],
    ["mcp:linear-app/*", { kind: "mcp-server", server: "linear-app" }],
    // A monid endpoint by its provider and path (any of monid's path characters, a template's braces among them), and a
    // provider's every endpoint.
    ["monid:apollo/people/match", { kind: "monid", provider: "apollo", endpoint: "people/match" }],
    ["monid:tiktok/api/v1/{id}/x", { kind: "monid", provider: "tiktok", endpoint: "api/v1/{id}/x" }],
    ["monid:apollo/*", { kind: "monid-provider", provider: "apollo" }],
  ];
  for (const [name, parsed] of shapes) {
    assert.deepEqual(parseToolName(name), parsed, name);
    assert.equal(formatToolName(parsed), name);
  }
  for (const name of ["mcp:srv", "mcp:srv/a/b", "mcp:srv/a.b", "mcp:-srv/x", "Read", "mcp:srv/", "", "monid:Apollo/x", "monid:apollo/", "monid:apollo", "monid:apollo//x"]) assert.equal(parseToolName(name), undefined, name);
  assert.equal(mcpNameOf("mcp:linear-app/*"), undefined, "a wildcard is no one tool");
  assert.ok(isMcpName("mcp:srv/a.b") && !isMcpName("monid:apollo/x"), "the namespace holds a malformed MCP name too");
  assert.ok(isMonidName("monid:Apollo/x") && !isMonidName("monid.run"), "monid's namespace holds a malformed name too; monid's old tools are none of it");
});

test("a monid endpoint and a provider's wildcard are settings keys of a well-formed provider only", () => {
  assert.equal(set("monid:apollo/people/match"), true);
  assert.equal(set("monid:apollo/*"), true);
  for (const name of ["monid:Apollo/*", "monid.run", "monid:apollo"]) assert.equal(set(name), false, name);
});

test("builtInWebWords: a monid endpoint MONID_WEB covers, granted beside the built-in tool that does its work, is warned of; a data endpoint, or one beside only the other tool, is not", async () => {
  const { builtInWebWords } = await import("../dist/tool-names.js");
  assert.equal(builtInWebWords("monid:exa/answer", ["web_search", "monid:exa/answer"]), "monid:exa/answer searches the web; web_search is built in, so the agent doesn't need it.");
  assert.equal(builtInWebWords("monid:keenable/v1/search", ["web_search", "web_fetch"]), "monid:keenable/v1/search searches the web; web_search is built in, so the agent doesn't need it.");
  assert.equal(builtInWebWords("monid:dataforseo/onpage/content-parsing", ["web_fetch"]), "monid:dataforseo/onpage/content-parsing reads web pages; web_fetch is built in, so the agent doesn't need it.");
  assert.equal(builtInWebWords("monid:exa/*", ["web_search"]), "monid:exa/* grants exa's endpoints other than exa/contents, which search the web or read its pages; web_search is built in, so the agent doesn't need them.");
  assert.equal(builtInWebWords("monid:exa/*", ["web_fetch"]), "monid:exa/* grants exa/contents, which reads web pages; web_fetch is built in, so the agent doesn't need it.", "beside web_fetch alone, only the page read is named");
  assert.equal(builtInWebWords("monid:dataforseo/*", ["web_search", "web_fetch"]), "monid:dataforseo/* grants dataforseo/onpage/content-parsing, which reads web pages; web_fetch is built in, so the agent doesn't need it.", "dataforseo's Google ranking is not named");
  assert.equal(builtInWebWords("monid:dataforseo/*", ["web_search"]), undefined, "beside web_search alone dataforseo's wildcard covers nothing: its page read is web_fetch's, its Google ranking no row's");
  assert.equal(builtInWebWords("monid:exa/search", ["web_fetch", "monid:exa/search"]), undefined, "beside web_fetch alone a search is kept, so the save says nothing");
  // Parallel's and keenable's page readers are web_fetch's work, as exa/contents is: kept beside web_search alone.
  assert.equal(builtInWebWords("monid:parallel/extract", ["web_fetch"]), "monid:parallel/extract reads web pages; web_fetch is built in, so the agent doesn't need it.");
  assert.equal(builtInWebWords("monid:keenable/v1/fetch", ["web_fetch"]), "monid:keenable/v1/fetch reads web pages; web_fetch is built in, so the agent doesn't need it.");
  assert.equal(builtInWebWords("monid:parallel/extract", ["web_search"]), undefined, "beside web_search alone a page read is kept");
  assert.equal(builtInWebWords("monid:parallel/*", ["web_search"]), "monid:parallel/* grants parallel's endpoints other than parallel/extract, which search the web or read its pages; web_search is built in, so the agent doesn't need them.");
  assert.equal(builtInWebWords("monid:keenable/*", ["web_fetch"]), "monid:keenable/* grants keenable/v1/fetch, which reads web pages; web_fetch is built in, so the agent doesn't need it.");
  for (const own of ["monid:constructor/x", "monid:constructor/*", "monid:apollo/constructor"]) assert.equal(builtInWebWords(own, ["web_search", "web_fetch"]), undefined, `${own}: no row of the table's own`);
  assert.equal(builtInWebWords("monid:exa/answer", ["read", "monid:exa/answer"]), undefined, "neither built-in web tool granted");
  for (const data of ["monid:apollo/people/match", "monid:apollo/news_articles/search", "monid:apollo/*", "monid:browseruse/agent/run", "monid:dataforseo/onpage/instant-pages", "monid:dataforseo/serp/google-organic"]) assert.equal(builtInWebWords(data, ["web_search", "web_fetch"]), undefined, data);
});

test("tool-names.ts imports nothing, so the console bundles the grammar without the server", () => {
  const source = readFileSync(new URL("../src/tool-names.ts", import.meta.url), "utf8");
  const { importedFiles, referencedFiles, typeReferenceDirectives } = ts.preProcessFile(source, true, true);
  assert.deepEqual([...importedFiles, ...referencedFiles, ...typeReferenceDirectives].map((f) => f.fileName), [], "no static, dynamic, require or reference import");
});
