// What a run on a machine somebody else made can't have (serve/src/existing-computer-rules.ts): each thing, named with
// the field that asks for it, and what of the server's own keeps off such a machine: its tools (tool-gate.ts), a
// terminal (attach-clis.ts), and a script's hold of the computer (runner/computer-channel.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAttachCliOf } from "../dist/attach-clis.js";
import { existingComputerIssues } from "../dist/existing-computer-rules.js";
import { loopComputerOf } from "../dist/runner/computer-channel.js";
import { onMachineOf, TOOL_LIST } from "../dist/tool-list.js";
import { RunGate } from "../dist/tool-gate.js";
import { storedSettings } from "./gate-support.mjs";

const TOOLS = ["read", "write", "edit", "bash", "bash_background", "ask_person", "web_search", "web_fetch", "mcp:crm/find", "monid:faux/person/enrich"];
const revision = (body = {}, kind = "agentic") => ({ kind, body: { instructions: "Answer.", tools: TOOLS, ...body } });

test("an agent on this server's own loop may have its file and shell tools there, its questions to a person, the web tools and MCP tools", () => {
  assert.deepEqual(existingComputerIssues(revision(), {}), []);
  assert.deepEqual(existingComputerIssues(revision({ harness: "pi", computer: { kind: "sandbox", provider: "e2b" } }), { harness: "pi" }), [], "a sandbox of the agent's own is not used, so nothing is said of it");
});

test("each thing such a run can't have is named by its field", () => {
  for (const [field, body, launch, words] of [
    ["harness", { harness: "codex" }, {}, /only a run on the pi harness/],
    ["harness", {}, { harness: "claude-agent" }, /only a run on the pi harness/],
    ["harness", {}, { sdk: {} }, /only a run on the pi harness/],
    ["harness", {}, { cli_learning: {} }, /only a run on the pi harness/],
    ["tools", { tools: [...TOOLS, "browser"] }, {}, /can't have browser: it works on files this server holds.*Leave it out/],
    ["tools", { tools: ["web_save", "read", "codemode"] }, {}, /can't have web_save, codemode: they work.*Leave them out/],
    ["computer", { computer: { kind: "desktop", provider: "e2b" } }, {}, /own computer is a desktop/],
    ["computer", { computer: { kind: "browser", provider: "kernel" } }, {}, /own computer is a browser/],
    ["repo", { checkout: { repo: "a/b" } }, {}, /checks nothing out/],
    ["repo", {}, { repo: { url: "https://git.example/a/b" } }, /checks nothing out/],
    ["computer", {}, { sourceProject: {} }, /an agent's project/],
    ["github", {}, { github: {} }, /no GitHub token/],
    ["hold", {}, { hold: {} }, /its owner's to hold/],
    ["pane", {}, { pane: {} }, /a computer of its own/],
    ["computer", {}, { replay: {} }, /a computer of its own/],
    ["computer", {}, { audit: {} }, /a computer of its own/],
  ]) {
    const issues = existingComputerIssues(revision(body), launch);
    assert.deepEqual(issues.map((issue) => issue.field), [field], JSON.stringify([body, launch]));
    assert.match(issues[0].message, words);
  }
  assert.deepEqual(existingComputerIssues(revision({ harness: "codex", tools: ["browser"] }), { github: {} }).map((issue) => issue.field), ["harness", "tools", "github"], "all of them at once");
  assert.deepEqual(existingComputerIssues(revision({ harness: "codex" }, "workflow"), {}).map((issue) => issue.field), ["computer"], "of a workflow, that alone");
});

test("on a machine a refused tool is denied whatever a setting says of it; the others keep their settings", async () => {
  const refused = Object.keys(TOOL_LIST).filter((name) => onMachineOf(name) === "refused");
  assert.ok(refused.includes("codemode") && refused.includes("browser"));
  const allowed = storedSettings(Object.fromEntries([...refused, "write"].map((name) => [name, { permission: "allow" }])));
  const gate = (cwd) => new RunGate({ root: "/nonexistent/run", work: "/tmp/agentrun-run-1", ...(cwd ? { cwd } : {}), runId: "run-1", harness: "pi", tools: [...refused, "write"], computer: true }, () => allowed, {}, true, "ask");
  for (const name of refused) {
    assert.equal((await gate("/work/repo").policy(name)), "deny", name);
    assert.equal(gate("/work/repo").denyFrom(name), "default", name);
  }
  assert.notEqual(gate().denyFrom("codemode"), "default", "elsewhere its setting counts");
  assert.equal(await gate("/work/repo").policy("write"), "allow");
});

test("no terminal and no script's hold is offered on such a machine", () => {
  const body = { tools: ["bash"], computer: { kind: "sandbox" } };
  assert.notEqual(runAttachCliOf("pi", body, undefined, false), undefined);
  assert.equal(runAttachCliOf("pi", body, undefined, true), undefined);
  assert.equal(runAttachCliOf("codex", body, undefined, true), undefined);
  const computer = { client: { call: async () => assert.fail("nothing is sent") } };
  assert.equal(loopComputerOf({ kind: "sandbox", computer, machine: { folder: "/work/repo", files: "/tmp/agentrun-run-1" } }, undefined), undefined);
  assert.equal(loopComputerOf({ kind: "sandbox", computer }, undefined).kind, "sandbox");
});
