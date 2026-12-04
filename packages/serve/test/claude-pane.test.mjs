// A Claude Code pane's session (runner/claude-attach.ts): the pinned Claude Code CLI, whole, under the pane's terminal
// host, its model requests through the run's model proxy under claude-agent's policy, its Bash run in the sandbox through
// its shell prefix (pane-sh.ts) and the session's tool bridge, its files through its own MCP server's sandbox tools; a
// person's terminal attached through the host's wire (lib/pty-pane.mjs in packages/agentrun).
//
// The real pinned CLI runs (skipped where it is not installed; AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY=1 fails instead), the
// model is a scripted Anthropic API on loopback, and the sandbox the stand-in whose process calls run on this machine over
// a folder bound at /workspace. Nothing leaves this machine.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeAgentExecutable, verifyClaudeAgentCli } from "@parcha/agentrun-harness-claude";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { WebSocket } from "ws";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const { startClaudeAttach, linkScript, latestConversation, CLAUDE_PANE_BUILTINS, CLAUDE_PANE_BETA } = await import("../dist/runner/claude-attach.js");
const { claudeProjectFolder, claudeDriver, paneDriverOf } = await import("../dist/runner/pane-drivers.js");
const { boxCwdOf } = await import("../dist/runner/pane-sh.js");
const { signalJailed } = await import("../dist/runner/pane-jail.js");
const { CLAUDE_CLI, paneIssues, paneMessageRefusal } = await import("../dist/attach-clis.js");
const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");

const MODEL = "claude-sonnet-5-5";
const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === "1";
const cli = claudeAgentExecutable();
const checked = cli ? verifyClaudeAgentCli(cli) : undefined;
const problem = !cli ? "no pinned Claude Code CLI on this machine" : checked instanceof Error ? checked.message : undefined;
const skip = problem && !required ? problem : false;

const scratch = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
async function until(check, what, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("a Claude Code pane: its CLI's words, its driver, its conversations' folder and the sandbox's paths", () => {
  assert.equal(CLAUDE_CLI, "claude-agent");
  assert.deepEqual(paneIssues({ pane: "claude-agent" }, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1" }), []);
  assert.match(paneMessageRefusal("claude-agent"), /agentrun claude --run/);
  assert.equal(paneDriverOf("claude-agent"), claudeDriver);
  assert.equal(claudeProjectFolder("/srv/data/pane-workspace"), join(".claude", "projects", "-srv-data-pane-workspace"));
  assert.equal(claudeDriver.sessionsOf({ data: "/srv/data" }), join(".claude", "projects", "-srv-data-pane-workspace"));
  assert.equal(claudeDriver.keep("abc.jsonl"), true);
  assert.equal(claudeDriver.keep("abc/tool-results/out.txt"), false);
  assert.equal(boxCwdOf("/srv/data/pane-workspace", "/srv/data/pane-workspace"), "/workspace");
  assert.equal(boxCwdOf("/srv/data/pane-workspace/src", "/srv/data/pane-workspace"), "/workspace/src");
  assert.equal(boxCwdOf("/elsewhere", "/srv/data/pane-workspace"), "/workspace");
  assert.equal(linkScript("/workspace"), "");
  assert.match(linkScript("/srv/it's"), /ln -s \/workspace '\/srv\/it'\\''s'/);
});

test("the conversation a new terminal goes on with: the newest that grew on this claim, else the journal's last", async (t) => {
  const dir = scratch(t, "claude-latest");
  const since = Date.now() - 60_000;
  assert.equal(await latestConversation(dir, since, undefined), undefined);
  writeFileSync(join(dir, "old.jsonl"), "{}\n");
  const { utimesSync } = await import("node:fs");
  utimesSync(join(dir, "old.jsonl"), new Date(since - 10_000), new Date(since - 10_000));
  assert.equal(await latestConversation(dir, since, "old"), "old", "restored, not grown: the journal's");
  assert.equal(await latestConversation(dir, since, "gone"), undefined, "the journal's, when its file is there");
  writeFileSync(join(dir, "new.jsonl"), "{}\n");
  assert.equal(await latestConversation(dir, since, "old"), "new");
});

/** Every tool result's text in a request's conversation, in order. */
function toolResults(messages) {
  const text = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((block) => (typeof block.text === "string" ? block.text : "")).join("") : "");
  return messages.filter((m) => m.role === "user" && Array.isArray(m.content)).flatMap((m) => m.content.filter((b) => b.type === "tool_result").map((b) => text(b.content)));
}

/** The scripted model: a Bash call for `RUN-IT`, then a read of the file it made through the sandbox MCP server, then the
 *  answer; any other request (the CLI's own: a title, a summary) a short text. */
function script() {
  return (request) => {
    const answer = request.tools.includes("Bash");
    if (!answer || !request.text.includes("RUN-IT")) return { text: "Pane title" };
    if (toolResults(request.messages).length === 0) return { tool: { name: "Bash", input: { command: "echo from-box > made.txt && cat made.txt && pwd", description: "Make a file" } } };
    if (toolResults(request.messages).length === 1) return { tool: { name: "mcp__sandbox__read", input: { path: "made.txt" } }, text: "READ-BACK" };
    return { text: "ALL-DONE in the box" };
  };
}

// Set by the test below: whether an @ path to a runner's file (outside the CLI's folder) reached the model.
let atPathLeaked;
// A key of the runner's own (this test plays the runner): never in the CLI's environment, never readable through /proc.
const RUNNER_ENV_MARKER = "RUNNER-ENV-5c1e";
process.env.AGENTRUN_TEST_RUNNER_ONLY = RUNNER_ENV_MARKER;

test("the pinned Claude Code runs whole under the terminal host: a person's prompt reaches it, its Bash runs in the sandbox and its read through the sandbox MCP server, its requests through the run's proxy, and a new terminal goes on with the conversation", { skip, timeout: 240_000 }, async (t) => {
  const root = scratch(t, "claude-pane-box");
  const base = scratch(t, "claude-pane");
  const home = join(base, "claude-home");
  const cwd = join(base, "pane-workspace");
  const model = await fakeAnthropic({ reply: script() });
  t.after(() => model.close());
  const computer = realProcesses(fakeComputer(root), root);
  let made = 0;
  const handed = [];
  const booked = [];
  const lines = [];
  const journal = [];
  const session = await startClaudeAttach({
    runId: "run-claude-pane",
    makeBox: async () => ((made += 1), { client: computer.client, release: async () => undefined }),
    home,
    cwd,
    dir: join(base, "private"),
    route: { provider: { api: "anthropic-messages", origin: model.url, credential: () => "provider-key", auth: "x-api-key" }, model: MODEL },
    hooks: { beforeRequest: async (request) => (booked.push(request.model), {}), afterRequest: async () => undefined },
    hand: { put: async (handover) => (handed.push(handover), true), drop: async () => undefined },
    binary: cli,
    path: process.env.PATH,
    journal: async (kind, data) => void journal.push({ kind, data }),
    log: (line) => lines.push(line),
  });
  t.after(() => session.stop());
  assert.equal(handed.length, 1);
  assert.deepEqual(Object.keys(handed[0]).sort(), ["cli", "port", "token"]);
  assert.equal(handed[0].cli, "claude-agent");
  assert.equal(session.host.terminals().length, 0, "no CLI runs until a person attaches");

  // A person's terminal: what is written kept; keys typed with `type`.
  const person = () => {
    let input;
    const it = { columns: 120, rows: 40, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (it.written += Buffer.from(bytes).toString("utf8")) };
    it.type = (text) => input(Buffer.from(text, "utf8"));
    return it;
  };
  const term = person();
  const url = `ws://127.0.0.1:${handed[0].port}`;
  const attached = runPtyPane({ url, token: handed[0].token, terminal: term, WebSocketImpl: WebSocket, pingMs: 200 });
  const screen = () => session.host.terminals()[0];
  try {
    await until(() => /accept edits on/.test(term.written), "Claude Code's prompt", 60_000);
  } catch (error) {
    throw new Error(`${error.message}\nscreen: ${JSON.stringify(term.written.slice(-2000))}\nlog: ${lines.slice(-20).join("\n")}`);
  }
  // Typed as a person types, then sent.
  for (const ch of "RUN-IT please") term.type(ch);
  await new Promise((resolve) => setTimeout(resolve, 300));
  term.type("\r");
  try {
    await until(() => term.written.includes("ALL-DONE"), "the answer on the screen", 120_000);
  } catch (error) {
    const sent = model.messages().map((r) => ({ status: r.status, tools: r.tools, refused: r.refused, beta: r.headers["anthropic-beta"] }));
    throw new Error(`${error.message}\nscreen: ${JSON.stringify(term.written.slice(-3000))}\nrequests: ${JSON.stringify(sent).slice(0, 3000)}\nlog: ${lines.slice(-30).join("\n")}`);
  }
  assert.equal(readFileSync(join(root, "made.txt"), "utf8"), "from-box\n", "Bash ran in the sandbox's /workspace");
  assert.ok(!existsSync(join(cwd, "made.txt")), "nothing written on the runner");
  assert.equal(made, 1, "one sandbox, got at the first command");

  const answers = model.messages().filter((r) => r.tools.includes("Bash"));
  const offered = [...new Set(answers.flatMap((r) => r.tools))].sort();
  assert.deepEqual(offered, [...CLAUDE_PANE_BUILTINS, "mcp__sandbox__edit", "mcp__sandbox__read", "mcp__sandbox__write"].sort(), "its tools: the pane's built-ins and the sandbox's files, nothing that reads the runner");
  assert.ok(answers.some((r) => (r.headers["anthropic-beta"] ?? "").includes(CLAUDE_PANE_BETA)), "the terminal UI's beta passed the policy");
  assert.ok(model.messages().every((r) => r.status === 200), JSON.stringify(model.messages().map((r) => [r.status, r.refused])));
  assert.ok(booked.length >= 3 && booked.every((m) => m === MODEL), `every request booked on the run's model: ${JSON.stringify(booked)}`);
  // Its Bash (through the bridge, as Claude names it) and its read (the sandbox MCP server's) journaled on the run.
  const ran = journal.filter((e) => e.kind === "agentrun.call.start").map((e) => e.data.tool);
  assert.ok(ran.includes("Bash") && ran.includes("sandbox.read"), JSON.stringify(ran));
  const bash = journal.find((e) => e.kind === "agentrun.call.start" && e.data.tool === "Bash" && e.data.input.command.includes("made.txt"));
  assert.ok(bash, `the Bash call journaled with its command: ${JSON.stringify(journal).slice(0, 1500)}`);
  const end = journal.find((e) => e.kind === "agentrun.call.end" && e.data.callId === bash.data.callId);
  assert.equal(end.data.status, "done");
  assert.match(end.data.output, /from-box/);
  const last = answers.at(-1);
  const results = toolResults(last.messages);
  // The stand-in sandbox runs /workspace as the folder bound there: its pwd is that folder, the runner's never.
  assert.equal(results[0], `from-box\n${root}`, "the command's output, and the sandbox's /workspace its working directory");
  assert.equal(results.length, 2, "two tool results in the conversation: Bash's and the read's");
  assert.match(results[1], /from-box/, "the read through the sandbox MCP server found the file Bash made");

  const folder = join(home, claudeProjectFolder(cwd));
  const conversations = readdirSync(folder).filter((name) => name.endsWith(".jsonl"));
  assert.equal(conversations.length, 1, "one conversation, under the pane's working directory");
  const id = conversations[0].slice(0, -".jsonl".length);

  // A person's `!` line runs in the sandbox. An @ path is Claude Code's own read of a runner's file (the last test).
  const typed = async (text, done) => {
    for (const ch of text) term.type(ch);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    term.type("\r");
    await until(done, `${text} handled`, 60_000).catch((error) => {
      throw new Error(`${error.message}\nscreen: ${JSON.stringify(term.written.slice(-2500))}\nlog: ${lines.slice(-20).join("\n")}`);
    });
  };
  await typed("!echo BANG > bang.txt", () => existsSync(join(root, "bang.txt")) && readFileSync(join(root, "bang.txt"), "utf8") === "BANG\n");
  assert.equal(readFileSync(join(root, "bang.txt"), "utf8"), "BANG\n", "a ! line ran in the sandbox");
  assert.ok(!existsSync(join(cwd, "bang.txt")), "and not on the runner");
  writeFileSync(join(base, "runner-only.txt"), "RUNNER-ONLY-7f3a\n");
  await typed(`@${join(base, "runner-only.txt")} what does it say`, () => JSON.stringify(model.requests).includes("what does it say"));
  await typed(`@/proc/${process.pid}/environ what does it say`, () => JSON.stringify(model.requests).includes("environ what does it say"));
  atPathLeaked = { file: JSON.stringify(model.requests).includes("RUNNER-ONLY-7f3a"), env: JSON.stringify(model.requests).includes(RUNNER_ENV_MARKER) };

  // Ctrl-] leaves; the CLI goes on.
  term.type("\x1d");
  assert.equal((await attached).left, "escape");
  assert.equal(session.host.terminals().length, 1);
  const first = screen();

  // Each terminal's CLI and the conversation it was started on, from its command line.
  const argsOf = (pid) => readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  const resumed = (pid) => { const args = argsOf(pid); const at = args.indexOf("--resume"); return at < 0 ? undefined : args[at + 1] ?? ""; };
  assert.equal(resumed(first.pid), undefined, "the first terminal a new conversation");
  const attach = async (hello, until_) => {
    const view = person();
    const done = runPtyPane({ url, token: handed[0].token, terminal: view, hello, WebSocketImpl: WebSocket, pingMs: 200 });
    await until(() => until_(view.written), "the terminal's screen", 60_000).catch((error) => {
      const clis = session.host.terminals().map((one) => { const all = argsOf(one.pid); return all.slice(all.indexOf("--") + 1).slice(-6).join(" "); });
      throw new Error(`${error.message}\nclis: ${JSON.stringify(clis)}\nconversations: ${JSON.stringify(readdirSync(folder))}\nscreen: ${JSON.stringify(view.written.slice(-2500))}\nlog: ${lines.slice(-20).join("\n")}`);
    });
    view.type("\x1d");
    assert.equal((await done).left, "escape");
    return view;
  };

  // A new terminal: a new conversation beside the first, which goes on.
  await attach({ pty: "new" }, (text) => /accept edits on/.test(text));
  const two = session.host.terminals();
  assert.equal(two.length, 2);
  const second = two.find((view) => view.id !== first.id);
  assert.equal(resumed(second.pid), undefined, "a new conversation");

  // Every CLI ended (a person's /exit, the pane parked): the next terminal with none named goes on with the conversation
  // the person had, the last that grew, and shows it.
  // Each CLI ends as on its own: TERM to it, in its jail (bubblewrap, signalled, would kill it).
  for (const view of two) assert.ok(signalJailed(view.pid, "SIGTERM"), "a terminal's CLI runs in its jail");
  await until(() => session.host.terminals().length === 0, "the CLIs' end", 30_000);
  await attach({}, (text) => text.includes("ALL-DONE"));
  const [third] = session.host.terminals();
  assert.equal(resumed(third.pid), id, "the conversation went on, its id the one the first terminal made");
  assert.equal(readdirSync(folder).filter((name) => name.endsWith(".jsonl")).length, 1, "no new conversation for it");

  // A person's pick: the CLI's own list of conversations.
  await attach({ pty: "new", pick: true }, (text) => text.includes("Pane title") || /Resume|Search/.test(text));
  const picker = session.host.terminals().find((view) => view.id !== third.id);
  assert.equal(resumed(picker.pid), "", "--resume with no id: Claude Code's picker");
});

// Claude Code reads an @ path itself, and sends the file to the model. Its permission rules can't deny that without
// denying its Bash's own paths, so the CLI runs in its jail (pane-jail.ts), where the runner's files and /proc are not.
test("an @ path to a runner's file, or to the runner's /proc, never brings the runner's text to the model", { skip }, () => {
  assert.deepEqual(atPathLeaked, { file: false, env: false });
});
