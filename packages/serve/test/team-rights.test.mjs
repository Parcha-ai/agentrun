// A worker never has more rights than its lead (team-rights.ts): one row per field of a revision's body and of a tool's
// settings, and the rights that sit beside the body.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { COMPARED, moreThan, UNCOMPARED } from "../dist/team-rights.js";

const TOOLS = ["team", "wake", "read", "web_fetch", "web_search", "browser"];
const base = () => ({ instructions: "Answer.", skills: {}, tools: [...TOOLS] });
const side = (patch = {}, more = {}) => ({ kind: "agentic", body: { ...base(), ...patch }, ...more });
const judge = (lead = {}, worker = {}, { settings = {}, lead: l = {}, worker: w = {} } = {}) => moreThan({ lead: side(lead, l), worker: { signIns: [], ...side(worker, w) }, settings });
const set = (name, setting) => ({ toolSettings: { [name]: setting } });
const box = { kind: "sandbox", provider: "p" };
const none = { kind: "none" };
const pin = (value) => ({ pin: { repo: value } });
const mcp = (tool, url = "https://one.example") => ({ srv: { url, tools: [{ name: tool }] } });

// field, what the lead's body says, what the worker's says, and what the refusal names (none: it may start).
const BODY = [
  ["instructions", {}, { instructions: "Other words." }],
  ["skills", {}, { skills: { "a/SKILL.md": "x" } }],
  ["prompts", {}, { prompts: {} }],
  ["thinking", {}, { thinking: "high" }],
  ["learning", {}, { learning: true }],
  ["inputSchema", {}, { inputSchema: {} }],
  ["outputSchema", {}, { outputSchema: {} }],
  ["maxCostUsd", {}, { maxCostUsd: 100 }],
  ["maxRequests", {}, { maxRequests: 100 }],
  ["tools", {}, { tools: ["read"] }],
  ["tools", {}, { tools: ["write"] }, /the tool write/],
  ["tools", {}, { tools: ["mcp:srv/a"] }, /the tool mcp:srv\/a/],
  ["toolSettings", set("read", { permission: "ask" }), {}, /read asks or refuses less/],
  ["toolSettings", set("read", { permission: "ask" }), set("read", { permission: "deny" })],
  ["approvals", {}, { approvals: "never" }, /runs unattended/],
  ["approvals", { approvals: "never" }, {}],
  ["harness", {}, { harness: "codex" }, /another harness/],
  ["harness", { harness: "codex" }, {}],
  ["harness", { harness: "codex" }, { harness: "codex" }],
  ["harness", {}, { harness: "one-nobody-knows" }, /another harness/],
  ["computer", { computer: box }, { computer: none }],
  ["computer", { computer: box }, { computer: box }],
  ["computer", { computer: none }, {}, /another computer/],
  ["computer", { computer: box }, { computer: { ...box, image: "bigger" } }, /another computer/],
  ["computer", { computer: { ...box, persistent: true } }, { computer: { ...box, persistent: true } }, /kept between its runs/],
  // Files on a named volume outlast the run: only a lead that has the same volumes starts a worker with them.
  ["computer", { computer: box }, { computer: { ...box, volumes: { "/data": "one" } } }, /another computer/],
  ["computer", { computer: { ...box, volumes: { "/data": "one" } } }, { computer: { ...box, volumes: { "/data": "two" } } }, /another computer/],
  ["place", { computer: none }, { place: { mode: "sandbox", box: "docker" } }, /another computer/],
  ["model", { model: "a/big" }, { model: "a/small" }],
  ["model", { model: "a/big" }, { model: "b/small" }, /another provider \(b\)/],
  ["modelTiers", { model: "a/big" }, { modelTiers: { fast: "b/small" } }, /another provider/],
  ["checkout", {}, { checkout: "repository" }, /GitHub access you lack \(checkout\)/],
  ["repo", { repo: "o/one" }, { repo: "o/two" }, /GitHub access you lack \(repo\)/],
  ["model", { model: "a/big" }, {}, /names no model/],
  ["modelTiers", { model: "a/big", modelTiers: { fast: "a/small" } }, { model: "a/big" }, /names no fast model/],
  ["modelTiers", { model: "a/big", modelTiers: { fast: "a/small" } }, { model: "a/big", modelTiers: { fast: "a/small" } }],
  ["subagents", { subagents: { enabled: false } }, {}, /sub-agents/],
  ["subagents", {}, { subagents: { enabled: true } }, /sub-agents/],
  ["sourceSync", {}, { sourceSync: {} }, /connection of its own \(sourceSync\)/],
  ["sdk", {}, { sdk: {} }, /connection of its own \(sdk\)/],
  ["native", {}, { native: {} }, /connection of its own \(native\)/],
  ["cli_learning", {}, { cli_learning: {} }, /connection of its own \(cli_learning\)/],
  ["workflow", {}, { workflow: {} }, /a workflow/],
];

// A tool's settings: what the lead's say, what the worker's say, what the refusal names.
const SETTINGS = [
  ["permission", set("read", { permission: "deny" }), set("read", { permission: "ask" }), /read asks or refuses less/],
  ["permission of a tool the worker lacks", set("write", { permission: "deny" }), {}],
  ["permission of the shell, never named", set("bash", { permission: "ask" }), {}, /bash asks or refuses less/],
  ["pin", set("mcp:srv/a", pin("one")), set("mcp:srv/a", pin("one")), undefined, ["mcp:srv/a"]],
  ["pin missing", set("mcp:srv/a", pin("one")), {}, /lacks your pin/, ["mcp:srv/a"]],
  ["pin wider", set("mcp:srv/a", pin("one")), set("mcp:srv/a", pin(["one", "two"])), /lacks your pin/, ["mcp:srv/a"]],
  ["pin tighter", set("mcp:srv/a", pin(["one", "two"])), set("mcp:srv/a", pin("two")), undefined, ["mcp:srv/a"]],
  ["allow_reads", {}, set("mcp:srv/*", { allow_reads: true }), /allows reads unasked/, ["mcp:srv/a"]],
  ["policy", set("bash", { policy: "read-only" }), {}, /bash lacks your policy/],
  ["jev", set("web_search", { jev: "off" }), {}, /sends to Jev/],
  ["jev off by the other tool", set("web_search", { jev: "off" }), set("web_fetch", { jev: "off" })],
  ["provider", {}, set("web_search", { provider: "parallel" }), /another provider than yours/],
  ["provider turned off", {}, set("web_search", { provider: "off" })],
  ["provider the lead picked", set("web_search", { provider: "parallel" }), {}, /another provider than yours/],
  ["only_listed", set("fal", { only_listed: true, models: ["a/b"] }), {}, /not held to listed models/, ["fal"]],
  ["models", set("fal", { models: ["a/b"] }), set("fal", { models: ["a/c"] }), /the fal model a\/c/, ["fal"]],
  ["file", {}, set("mcp:srv/a", { file: { folder: "x", show: [] } }), undefined, ["mcp:srv/a"]],
  ["agents", {}, set("team", { agents: ["z"] })],
  ["a field nobody knows", {}, set("read", { wider: true }), /does not compare: read\.wider/],
  ["a field nobody knows, the lead's", set("read", { narrower: true }), set("read", { narrower: true }), /does not compare: read\.narrower/],
];

// How the lead was started, as its launch says it: what the lead's and the worker's definitions say, and what is refused.
const byEmail = { inputOrigin: { kind: "trigger", source: "email" }, trigger: {} };
const byGitHub = { inputOrigin: { kind: "trigger", source: "github" }, trigger: {}, input: { content: 'See https://github.com/o/other. <trigger-payload source="github" repo="o/one">x</trigger-payload>' } };
const operator = { github: "operator" };
const emails = (tools, extra = {}) => ({ tools: [...TOOLS, ...tools], ...extra });
const mailbox = (name) => set(name, { scope: "mailbox" });
const GITHUB = { githubServers: ["gh"], signIns: [] };
const STARTED = [
  ["an email's lead, a worker that reads", byEmail, emails(["email_read"]), emails(["email_read"]), /email_read: an email started your run/],
  ["an email's lead, a worker that only sends", byEmail, emails(["email_send"]), emails(["email_send"]), /email_send: an email started your run/],
  ["a lead whose trigger can't be read", { inputOrigin: { kind: "trigger", source: "webhook" } }, emails(["email_read"]), emails(["email_read"]), /an email started/],
  ["the lead reads the mailbox", byEmail, emails(["email_read", "email_send"], mailbox("email_read")), emails(["email_read", "email_send"])],
  ["the lead's mailbox is another tool's", byEmail, emails(["email_read", "email_search"], mailbox("email_read")), emails(["email_search"]), /email_search: an email started/],
  ["a person's lead", {}, emails(["email_read"]), emails(["email_read"])],
  ["a person's lead, a worker that says mailbox", {}, emails(["email_read"]), emails(["email_read"], mailbox("email_read"))],
  ["a GitHub event's lead, a checkout with no repo", byGitHub, { checkout: "repository" }, { checkout: "repository" }, /give that agent a repo/],
  ["the event's lead, a worker with another repo", byGitHub, { checkout: "repository" }, { checkout: "repository", repo: "o/other" }, /GitHub access you lack \(repo\)/],
  ["the event's lead, a worker with the event's repo", byGitHub, { checkout: "repository" }, { checkout: "repository", repo: "o/one" }],
  ["a person's lead, the repository its own words name", { input: { content: "In https://github.com/o/one." } }, {}, { repo: "o/one" }],
  ["a comment's words name the lead's repository, not another", { input: { content: "In https://github.com/o/one." } }, {}, { repo: "o/two" }, /GitHub access you lack \(repo\)/],
  ["the start named the repository", { repo: "o/one" }, { repo: "o/two", computer: box }, { repo: "o/two", computer: box }, /GitHub access you lack \(repo\)/],
  ["a lead held to one, a shell with none", { repo: "o/one" }, { computer: box }, { computer: box }, /a shell and no repo/],
  ["a lead's repo, a shell with none", {}, { repo: "o/one" }, {}, /a shell and no repo/],
  ["a lead's repo, a background shell with none", {}, { repo: "o/one", computer: none, tools: [...TOOLS, "bash_background"] }, { computer: none, tools: [...TOOLS, "bash_background"] }, /a shell and no repo/],
  ["no shell at all", {}, { repo: "o/one", computer: none }, { computer: none }],
  // An address in the task steers the App's token and a checkout; it holds no shell.
  ["an address in the task, a worker with a shell and no repo", { input: { content: "In https://github.com/o/one." } }, { computer: box }, { computer: box }],
  ["an address in the task and a person's connection, a worker held to another", { ...operator, input: { content: "In https://github.com/o/one." } }, { computer: box }, { repo: "o/two", computer: box }],
  ["a person's connection in the lead's shell covers any one repository", operator, { computer: box }, { repo: "o/one", computer: box }],
  ["a shell with no person's connection covers none", {}, { computer: box }, { repo: "o/one", computer: box }, /GitHub access you lack \(repo\)/],
  // The worker's start says it too (team-rows.ts), over what its agent says.
  ["the start alone turned sub-agents off, the worker's agent says nothing", { subagents: { enabled: false } }, {}, {}],
  ["the start turned off the sub-agents both agents turn on", { subagents: { enabled: false } }, { subagents: { enabled: true } }, { subagents: { enabled: true } }],
  ["the lead's agent has none, and its start says so too", { subagents: { enabled: false } }, { subagents: { enabled: false } }, {}, /sub-agents of its own/],
  ["the lead's agent has none", {}, { subagents: { enabled: false } }, {}, /sub-agents of its own/],
  ["the start turned sub-agents off, and the worker has none", { subagents: { enabled: false } }, {}, { subagents: { enabled: false } }],
  ["the start turned sub-agents on", { subagents: { enabled: true } }, {}, { subagents: { enabled: true } }],
  ["the connection with no shell covers none", operator, { computer: none }, { computer: none, repo: "o/one" }, /GitHub access you lack \(repo\)/],
];

test("a limit that hangs on how the lead was started holds for its worker", () => {
  for (const [name, launch, lead, worker, named] of STARTED) check(judge(lead, worker, { lead: { launch } }), named, name);
  const app = { tools: [...TOOLS, "mcp:gh/issue"] };
  check(judge(app, app, { worker: GITHUB }), /give that agent a repo/, "a GitHub App server, no repo");
  check(judge({ ...app, repo: "o/one" }, { ...app, repo: "o/one" }, { worker: GITHUB }), undefined, "a GitHub App server, the lead's repo");
});

const check = (said, named, row) => (named ? assert.match(said.join("; "), named, row) : assert.deepEqual(said, [], row));

test("a worker with a tool its lead lacks is refused; the same for each other right (table)", () => {
  for (const [field, lead, worker, named] of BODY) check(judge(lead, worker), named, `${field} ${JSON.stringify(worker)}`);
  for (const [name, lead, worker, named, tools = []] of SETTINGS) {
    const both = (patch) => ({ ...patch, tools: [...TOOLS, ...tools] });
    check(judge(both(lead), both(worker)), named, name);
  }
});

test("the table has a row for every field a revision's body has, and an unknown one is refused", () => {
  const source = readFileSync(new URL("../src/store/agent-body.ts", import.meta.url), "utf8");
  const fields = ["AgenticBody", "WorkflowBody"].flatMap((type) => [...new RegExp(`^export type ${type} = \\{(.*)\\};$`, "m").exec(source)[1].matchAll(/(\w+)\??: /g)].map((found) => found[1]));
  const known = [...COMPARED, ...Object.keys(UNCOMPARED)];
  assert.deepEqual([...new Set(fields)].filter((field) => !known.includes(field)), []);
  assert.deepEqual(known.filter((field) => !BODY.some(([row]) => row === field)), []);
  check(judge({}, { network: "open" }), /does not compare: network/);
  check(judge({ network: "open" }, {}), /does not compare: network/);
});

test("the rights beside the body: default tools, sign-ins, MCP and monid pins, the server's settings", () => {
  const without = { tools: ["team", "read"] };
  check(judge(without, without), /web_fetch, which it gets by default/);
  check(judge(without, without, { lead: { leftOut: ["web_fetch", "web_search", "browser"] } }), undefined);
  check(judge(without, { ...without, harness: "pi" }, { lead: { leftOut: ["web_fetch", "web_search", "browser"] } }), undefined);
  check(judge({ ...without, computer: box }, { ...without, computer: none }, { lead: { leftOut: ["web_fetch", "web_search", "browser"] } }), /by default/);
  const denied = { ...without, toolSettings: { web_fetch: { permission: "deny" }, web_search: { permission: "deny" }, browser: { permission: "deny" } } };
  check(judge(denied, denied), undefined);
  check(judge(without, without, { settings: denied.toolSettings }), undefined);
  check(judge({}, {}, { worker: { signIns: ["browserbase"] } }), /saved sign-in \(browserbase\)/);
  // A start that named a repository for the lead's run holds it to that one, whatever its revision says.
  check(judge({ computer: box }, { computer: box }, { lead: { launch: { repo: "o/one" } } }), /a shell and no repo/);
  check(judge({ computer: box, repo: "o/two" }, { computer: box, repo: "o/two" }, { lead: { launch: { repo: "o/one" } } }), /GitHub access you lack \(repo\)/);
  check(judge({ computer: box }, { computer: box, repo: "o/one" }, { lead: { launch: { repo: "o/one" } } }), undefined);
  const granted = { tools: [...TOOLS, "mcp:srv/a"] };
  check(judge(granted, granted, { lead: { mcpPin: mcp("a") }, worker: { mcpPin: mcp("a") } }), undefined);
  check(judge(granted, granted, { worker: { mcpPin: mcp("a") } }), /the MCP server srv/);
  check(judge(granted, granted, { lead: { mcpPin: mcp("a") }, worker: { mcpPin: mcp("a", "https://two.example") } }), /the MCP server srv/);
  check(judge(granted, granted, { lead: { mcpPin: mcp("b") }, worker: { mcpPin: mcp("a") } }), /mcp:srv\/a, not as yours/);
  check(judge(granted, granted, { worker: { monidPin: { "monid:p/e": { input: {} } } } }), /monid's monid:p\/e/);
  // "Allow reads" on this server lifts an ask for a read: a lead that asks by its own setting keeps a worker that would not.
  const reads = { "mcp:srv/*": { allow_reads: true } };
  check(judge({ ...granted, toolSettings: { "mcp:srv/a": { permission: "ask" } } }, granted, { settings: reads }), /mcp:srv\/a asks or refuses less/);
});
