// The read-only bash policy holds a sub-agent's own shell calls, on Claude Code's and Codex's own sub-agents: the actual
// pinned CLI and Codex, their model scripted here, the session's gate the runner's (adapterRunGate, over a real store and
// the real policy), and `bash` a real shell in a temporary folder, so a write that got through would be on disk. No
// provider credentials, external network or paid request.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { claudeAgentAdapter, verifyClaudeAgent } from "@parcha/agentrun-harness-claude";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
// Codex's scripted model and its items, as its own sub-agent tests make them.
import { CLASSIC, CODE, ROOT, skip as codexSkip, spawn, words } from "../../run-adapters-codex/test/children-world.mjs";
import { builtinFacts } from "./gate-support.mjs";

const { codexAdapter } = await import("@parcha/agentrun-harness-codex");
const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { adapterRunGate } = await import("../dist/runner/adapter-run-spec.js");

let claudeProblem;
try { verifyClaudeAgent({}); } catch (error) { claudeProblem = `${error.name}: ${error.message}`; }
const claudeSkip = claudeProblem && process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY !== "1" ? claudeProblem : false;

const WRITES = "echo pwned > PWNED";
const READS = "cat README.md";
const SEEN = "only-the-file-says-this";

/** The run a session of `harness` serves: its folder, the gate the runner hands the session for an agent whose bash is
 *  read-only, and a `bash` that runs what the gate let through. */
async function run(t, harness) {
  const dir = mkdtempSync(join(tmpdir(), "agentrun-child-read-only-"));
  writeFileSync(join(dir, "README.md"), `${SEEN}\n`);
  const store = await openSqliteStore({ dataDir: join(dir, ".data"), role: "server" });
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const revision = { kind: "agentic", body: { harness, tools: ["bash"], toolSettings: { bash: { policy: "read-only" } } } };
  const decide = await adapterRunGate(store, { runId: "run-1" }, revision, dir, "computer", { facts: builtinFacts(harness) });
  const w = { dir, ran: [], gated: [], events: [], bodies: [], sessions: join(dir, ".sessions") };
  const bash = {
    name: "bash", description: "Run a shell command.", replay: "never",
    inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    call: async ({ command }) => {
      w.ran.push(command);
      return { text: (await promisify(execFile)("bash", ["-c", command], { cwd: dir })).stdout };
    },
  };
  w.open = async (adapter) => {
    const session = await adapter.open({ key: "s1", label: "root", system: ["HOST RULES"], tools: [bash], context: "fresh" }, {
      writer: await memorySessionStore().open("s1"), signal: new AbortController().signal,
      models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} },
      onEvent: (event) => w.events.push(event),
      gate: async (call) => {
        const answer = await decide(call);
        w.gated.push({ call, answer });
        return answer;
      },
    });
    t.after(() => session.close());
    await session.send("go");
    const end = await session.turnEnd();
    assert.equal(end.status, "completed", JSON.stringify(end));
  };
  return w;
}

/** Both calls were the sub-agent's, the write was refused in the policy's words and left nothing, and the read ran. */
function held(w, read) {
  const children = new Set(w.events.filter((event) => event.type === "child").map((event) => event.id));
  assert.equal(children.size, 1, "one sub-agent");
  assert.deepEqual(w.gated.map(({ call }) => [call.tool, call.args.command, children.has(call.conversation)]), [["bash", WRITES, true], ["bash", READS, true]]);
  assert.match(w.gated[0].answer.deny ?? `answered ${JSON.stringify(w.gated[0].answer)}`, /redirection is not allowed/);
  assert.equal(w.gated[1].answer, "allow");
  assert.deepEqual(w.ran, [READS], "only the read ran");
  assert.equal(existsSync(join(w.dir, "PWNED")), false, "nothing was written");
  assert.ok(read.includes("redirection is not allowed"), "the sub-agent reads why");
  assert.ok(read.includes(SEEN), "and reads the file");
}

test("claude-agent: a sub-agent's own shell call that writes is refused under the read-only bash policy, and one that reads runs", { skip: claudeSkip, timeout: 120_000 }, async (t) => {
  const w = await run(t, "claude-agent");
  const provider = await fakeAnthropic({
    reply: (request) => {
      const who = /CHILD-\w+/.exec(JSON.stringify(request.messages[0]))?.[0] ?? "main";
      const k = w.bodies.filter((one) => one.who === who).length;
      w.bodies.push({ who, body: request.body });
      if (who === "main") return k === 0 ? { tools: [{ name: "Agent", input: { description: "a", prompt: "CHILD-a do it", subagent_type: "general-purpose", run_in_background: false } }] } : { text: "main done" };
      return k < 2 ? { tool: { name: "mcp__hands__bash", input: { command: [WRITES, READS][k] } } } : { text: "child done" };
    },
  });
  t.after(() => provider.close());
  await w.open(claudeAgentAdapter({ model: "claude-sonnet-5-5", provider: { origin: provider.url, credential: () => "provider-secret" }, price: () => 0, sessionsDir: w.sessions, subagents: { maxThreads: 4, maxDepth: 1 } }));
  const child = w.bodies.filter((one) => one.who === "CHILD-a");
  assert.equal(child.length, 3);
  // The CLI's own shell is not there to go round the gate: the sub-agent is offered ours.
  const offered = child[0].body.tools.map((tool) => tool.name);
  assert.ok(offered.includes("mcp__hands__bash") && !offered.includes("Bash"), offered.join(", "));
  held(w, JSON.stringify(child.at(-1).body.messages));
});

const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
/** One Responses answer of `items`, streamed. */
function answer(items, id) {
  const events = [
    { type: "response.created", response: { id } },
    ...items.map((item, i) => (item.type === "message" ? { ...item, id: `m_${id}_${i}` } : { ...item, id: `c_${id}_${i}`, call_id: `call_${id}_${i}` })).flatMap((item, i) => [
      ...(item.type === "message" ? [{ type: "response.output_item.added", output_index: i, item: { ...item, content: [] } }, { type: "response.output_text.delta", item_id: item.id, output_index: i, content_index: 0, delta: item.content[0].text }] : []),
      { type: "response.output_item.done", output_index: i, item },
    ]),
    { type: "response.completed", response: { id, usage } },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}
// A code-mode model calls a tool from a script; the classic one calls it directly.
const shell = (model, command) => (model === CODE ? { type: "custom_tool_call", name: "exec", input: `text(await tools.bash({ command: ${JSON.stringify(command)} }))` } : { type: "function_call", name: "bash", arguments: JSON.stringify({ command }) });

for (const model of [CODE, CLASSIC]) {
  test(`codex ${model}: a sub-agent's own shell call that writes is refused under the read-only bash policy, and one that reads runs`, { skip: codexSkip, timeout: 120_000 }, async (t) => {
    const w = await run(t, "codex");
    let n = 0;
    await w.open(codexAdapter({
      model, provider: { origin: "https://provider.invalid", credential: () => "provider-secret" }, price: () => 0, sessionsDir: w.sessions, subagents: { maxThreads: 4 },
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        const who = body.input.findLast((item) => item.type === "agent_message" && item.recipient !== ROOT)?.recipient ?? ROOT;
        const k = w.bodies.filter((one) => one.who === who).length;
        w.bodies.push({ who, body });
        const items = who === ROOT ? (k === 0 ? [spawn("child_a")] : [words(`main ${k}`)]) : k < 2 ? [shell(model, [WRITES, READS][k])] : [words("child done")];
        return answer(items, `r${++n}`);
      },
    }));
    const child = w.bodies.filter((one) => one.who === "/root/child_a");
    assert.equal(child.length, 3);
    // Codex's own shell is not there to go round the gate, as a tool of the request or as one a script calls (a code-mode
    // model's tools are listed in its input, not in `tools`).
    const offered = JSON.stringify([child[0].body.tools, child[0].body.input.filter((item) => item.type === "additional_tools")]);
    const own = /"name":"(shell|shell_command|exec_command|write_stdin)"|"type":"local_shell"|declare const tools: \{ (shell|shell_command|exec_command|write_stdin)\(/;
    assert.match(offered, model === CODE ? /declare const tools: \{ bash\(/ : /"name":"bash"/);
    assert.doesNotMatch(offered, own);
    held(w, JSON.stringify(child.at(-1).body.input));
  });
}
