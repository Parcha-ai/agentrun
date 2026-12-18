// A capped Claude Code pane run whose cap cannot pay for its first prompt is refused at its start (cap-short.ts
// shareShortOf), as an agy pane's is, instead of starting a pane whose first prompt the cap refuses.
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { claudeAgentExecutable, verifyClaudeAgentCli } from "@parcha/agentrun-harness-claude";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { WebSocket } from "ws";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const { startClaudeAttach, claudeTold, CLAUDE_PANE_BASE_INPUT_BYTES, CLAUDE_PANE_TITLE } = await import("../dist/runner/claude-attach.js");
const { shareShortOf } = await import("../dist/cap-short.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { capModelOf } = await import("../dist/runner/adapter-run-spec.js");
const { capRule, requestFigures } = await import("@parcha/agentrun-kernel/kernel/cap");
const { startRun } = await import("../dist/runs-over-store.js");
const { CLAUDE_HARNESS } = await import("../dist/attach-clis.js");
import { storeOn } from "./store-helpers.mjs";
const { claudeMcpOf } = await import("../dist/runner/pane-drivers.js");
const { startPaneMcp } = await import("../dist/runner/pane-mcp.js");
const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");

const MODEL = "claude-sonnet-5-5";
const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === "1";
const cli = claudeAgentExecutable();
const checked = cli ? verifyClaudeAgentCli(cli) : undefined;
// Claude Code treats a working directory with a `.git` above it as a repository and adds that repository's status to its
// first prompt, so the pane's first prompt then measures more than the start check counts (CLAUDE_PANE_BASE_INPUT_BYTES,
// measured outside a repository). The pane's scratch is made under a temporary directory with no `.git` above it.
const gitAbove = (dir) => {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return join(at, ".git");
    if (dirname(at) === at) return undefined;
  }
};
const scratchRoots = [...new Set([process.env.TMPDIR, tmpdir()].filter(Boolean))];
const scratchRoot = scratchRoots.find((dir) => !gitAbove(dir));
const outsideGit = scratchRoot ? undefined : `every temporary directory is inside a git repository (${scratchRoots.map(gitAbove).join(", ")})`;
const problem = !cli ? "no pinned Claude Code CLI on this machine" : checked instanceof Error ? checked.message : outsideGit;
const skip = problem && !required ? problem : false;

const scratch = (t, name) => {
  assert.ok(scratchRoot, `the pane's first prompt is measured outside a git repository: ${outsideGit}`);
  const dir = mkdtempSync(join(scratchRoot, `${name}-`));
  // The pane's Claude Code may still be writing under it as the test ends: rm retries ENOTEMPTY, as run-child-e2e's does.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
};
async function until(missing, evidence, ms = 60_000) {
  const end = performance.now() + ms;
  for (;;) {
    const stage = missing();
    if (!stage) return;
    if (performance.now() > end) throw new Error(`timed out at ${stage}: ${evidence()}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Watch the tool-list responses to this CLI, without reading its credentials or consuming its requests. */
function watchDiscovery(t, configFile) {
  const { mcpServers } = JSON.parse(readFileSync(configFile, "utf8"));
  const servers = Object.entries(mcpServers).map(([name, { url }]) => ({ name, url: new URL(url), statuses: [], tools: undefined }));
  assert.equal(servers.length, 2);
  const requests = channel("http.server.request.start");
  const observe = ({ request, response }) => {
    if (request.method !== "POST") return;
    const server = servers.find(({ url }) => Number(url.port) === request.socket.localPort && url.pathname === request.url);
    if (!server) return;
    const chunks = [];
    for (const method of ["write", "end"]) {
      const send = response[method];
      response[method] = function (...args) {
        const [bytes] = args;
        if (typeof bytes === "string" || bytes instanceof Uint8Array) chunks.push(Buffer.from(bytes));
        return send.apply(this, args);
      };
    }
    response.once("finish", () => {
      server.statuses.push(response.statusCode);
      if (response.statusCode !== 200) return;
      for (const line of Buffer.concat(chunks).toString("utf8").split("\n")) {
        try {
          const { result } = JSON.parse(line.replace(/^data: /, ""));
          if (Array.isArray(result?.tools)) server.tools = result.tools.length;
        } catch {}
      }
    });
  };
  requests.subscribe(observe);
  const stop = () => requests.unsubscribe(observe);
  t.after(stop);
  return {
    missing: () => servers.find(({ tools }) => !tools)?.name,
    evidence: () => servers.map(({ name, statuses, tools }) => ({ name, statuses, tools: tools ?? 0 })),
    stop,
  };
}

// Claude Code on Opus 5.5 through OpenRouter, as a dogfood pane ran it: the cap bounds its input by its bytes there.
const OPUS = "openrouter/anthropic/claude-opus-5.5";
const ENV = { OPENROUTER_API_KEY: "not-a-secret" };
const AGENT = { model: OPUS, instructions: "Answer." };
const opus = async () => capModelOf(await routeOf(OPUS, ENV, "default", ["anthropic-messages"]));

/** Measure the first prompt's requests. If Claude Code has not added all five tools yet, try a fresh pane. */
async function firstPrompt(t, words) {
  for (let attempt = 1; ; attempt++) {
    const prompt = await onePrompt(t, words);
    const turn = prompt.sent.find((request) => request.tools.includes("Bash"));
    if (attempt === 3 || turn?.tools.filter((tool) => tool.startsWith("mcp__")).length >= 5) return prompt;
    t.diagnostic(`attempt ${attempt}: the first prompt went before its MCP servers were up (${turn?.tools.length} tools); asked again`);
  }
}

async function onePrompt(t, words) {
  const root = scratch(t, "claude-start-box");
  const base = scratch(t, "claude-start");
  const model = await fakeAnthropic({ reply: (request) => ({ text: request.tools.includes("Bash") ? "ALIVE-WORD" : "Pane title" }) });
  t.after(() => model.close());
  const computer = realProcesses(fakeComputer(root), root);
  const mcp = await startPaneMcp({ web: { web_search: async () => ({ ok: true, text: "" }), web_fetch: async () => ({ ok: true, text: "" }) }, gate: async () => undefined, journal: async () => undefined, redact: (text) => text, hold: () => {} });
  t.after(() => mcp.close());
  const asked = [];
  const handed = [];
  const cwd = join(base, "pane-workspace");
  const dir = join(base, "private");
  const session = await startClaudeAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "01a25f2e-e005-7000-a46a-789aa42c7b6c",
    makeBox: async () => ({ client: computer.client, release: async () => undefined }),
    home: join(base, "claude-home"),
    cwd,
    dir,
    route: { provider: { api: "anthropic-messages", origin: model.url, credential: () => "provider-key", auth: "x-api-key" }, model: MODEL },
    hooks: { beforeRequest: async (request) => (asked.push(request), {}), afterRequest: async () => undefined },
    hand: { put: async (handover) => (handed.push(handover), true), drop: async () => undefined },
    binary: cli,
    path: process.env.PATH,
    instructions: AGENT.instructions,
    mcp: claudeMcpOf({ name: "agentrun", url: mcp.url, token: mcp.token, tools: mcp.tools, timeoutSec: 60, servers: mcp.servers }),
  });
  t.after(() => session.stop());
  let input;
  const term = { columns: 120, rows: 40, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (term.written += Buffer.from(bytes).toString("utf8")) };
  const over = Promise.withResolvers();
  t.after(() => over.resolve("test over"));
  const discovery = watchDiscovery(t, join(dir, "mcp.json"));
  const sent = () => model.messages().filter((request) => request.method === "POST" && request.path === "/v1/messages");
  const received = (turn) => sent().filter((request) => request.tools.includes("Bash") === turn);
  const admitted = (turn) => asked.filter((request) => !request.unanswered === turn).length;
  const evidence = () => JSON.stringify({
    discovery: discovery.evidence(),
    title: { admitted: admitted(false), statuses: received(false).map(({ status }) => status) },
    turn: { admitted: admitted(true), statuses: received(true).map(({ status }) => status) },
  });
  const captured = (turn) => admitted(turn) > 0 && received(turn).some(({ status }) => status === 200);
  try {
    const attached = runPtyPane({ url: `ws://127.0.0.1:${handed[0].port}`, token: handed[0].token, terminal: term, WebSocketImpl: WebSocket, pingMs: 200, ended: over.promise });
    await until(() => {
      if (!/accept edits on/.test(term.written)) return "prompt-ready";
      const missing = discovery.missing();
      return missing ? `discovery ${missing}` : undefined;
    }, evidence);
    for (const ch of words) input(Buffer.from(ch));
    await new Promise((resolve) => setTimeout(resolve, 300));
    input(Buffer.from("\r"));
    await until(() => !captured(false) ? "title" : !captured(true) ? "turn" : undefined, evidence);
    const measured = { asked: [...asked], cwd, sent: sent() };
    input(Buffer.from("\x1d"));
    await attached;
    return measured;
  } finally {
    discovery.stop();
  }
}

// What the start check counts of each request (claude-attach.ts CLAUDE_PANE_BASE_INPUT_BYTES, CLAUDE_PANE_TITLE) is a
// floor of what the cap measured of the pinned CLI's, and close to it; and at the least the check asks for, the cap sends
// the turn's request beside what the title could spend.
test("the pinned Claude Code's first prompt in a pane, as the cap measures it: the start check's figures are a floor of it, and a run given what the check asks for sends it", { skip, timeout: 240_000 }, async (t) => {
  const words = "Run this in the shell and show the output: echo w2 > /workspace/w2.txt && cat /workspace/w2.txt";
  const { asked, cwd, sent } = await firstPrompt(t, words);
  const title = asked.filter((request) => request.unanswered);
  const turn = asked.filter((request) => !request.unanswered);
  assert.equal(title.length, 1, `one title request: ${JSON.stringify(asked.map(({ inputTokensMax, unanswered }) => ({ inputTokensMax, unanswered })))}`);
  assert.equal(turn.length, 1);
  assert.equal(sent.find((request) => request.tools.includes("Bash"))?.tools.length, 15, "its 10 built-in tools and the pane's 5 MCP tools");
  const said = Buffer.byteLength(words, "utf8");
  const told = Buffer.byteLength(claudeTold(cwd, AGENT.instructions), "utf8");
  const measured = { turn: turn[0].inputTokensMax - said - told, title: title[0].inputTokensMax - said };
  t.diagnostic(`measured beside the words and what the pane appends: ${JSON.stringify(measured)}; counted ${CLAUDE_PANE_BASE_INPUT_BYTES} and ${CLAUDE_PANE_TITLE.baseInputBytes}`);
  for (const [what, got, counted] of [["turn", measured.turn, CLAUDE_PANE_BASE_INPUT_BYTES], ["title", measured.title, CLAUDE_PANE_TITLE.baseInputBytes]]) {
    assert.ok(got >= counted && got - counted < 1_000, `${what}: measured ${got}, counted ${counted}`);
  }
  // These two requests on Opus 5.5 through OpenRouter, at the least the start check asks for (which leaves the person's
  // words out: a few tenths of a cent here): the title is sent first, with all that is left; the turn's request waits
  // for it and is judged once it has spent, at most, its least. It is sent.
  const model = await opus();
  const short = await shareShortOf(ENV, "claude-agent", AGENT, 0.01, words, undefined, "claude");
  assert.ok(short, "a cent is refused");
  const request = (asked) => ({ kind: "model", id: "r", model, inputTokens: asked.inputTokensMax, outputAsked: asked.outputTokensAsked, outputTokensLeast: asked.outputTokensLeast });
  const titleLeast = requestFigures(request(title[0])).leastUsd;
  // A cent above the least the check asks for: the check's figures are a floor of the requests' (a few tenths of a cent
  // under here), and the title is taken to spend all of its least (a dogfood title spent $0.0055 of its $0.04).
  assert.equal(await shareShortOf(ENV, "claude-agent", AGENT, short.leastUsd, words, undefined, "claude"), undefined, "the least it asks for starts");
  const judged = capRule.judge(request(turn[0]), { capUsd: short.leastUsd + 0.01, spentUsd: titleLeast, heldUsd: 0 });
  assert.ok(judged.heldUsd > 0 && judged.outputTokensMax >= turn[0].outputTokensLeast, JSON.stringify(judged));
});

// Row 53 of a dogfood run: a Claude Code pane at a $0.25 cap started, and its first prompt was refused ("the next step
// needs at least $0.26"): no step of it could be paid for. It is refused at its start now, naming the least it needs.
test("a Claude Code pane run on Opus 5.5 through OpenRouter: $0.25 is refused at its start for $0.29, the turn's request and its title's at their least; $0.29 starts", async () => {
  const short = await shareShortOf(ENV, CLAUDE_HARNESS, AGENT, 0.25, "", undefined, "claude");
  assert.deepEqual({ modelUsd: short?.modelUsd, leastUsd: short?.leastUsd }, { modelUsd: 0.25, leastUsd: 0.29 });
  assert.equal(short?.message, "This run's budget for model requests ($0.25) cannot pay for its first prompt on anthropic/claude-opus-5.5: Claude Code sends it with its own system prompt and tools and room for at least 1,024 output tokens, beside its title request, which costs up to $0.29 there. Give the run at least $0.29 for model requests.");
  assert.equal(await shareShortOf(ENV, CLAUDE_HARNESS, AGENT, 0.29, "", undefined, "claude"), undefined);
  // The same agent's run with no pane is checked as before: Claude Code's headless requests share no output.
  assert.equal(await shareShortOf(ENV, CLAUDE_HARNESS, AGENT, 0.25), undefined);
});

// A pane never sends the run's input to Claude Code: the person types the first prompt into it later, so the input is not
// counted, however long it is (the server hands the check the create body's input, a pane run's own).
test("a Claude Code pane's start counts the agent's instructions, which its first request carries, and not the run's input, which the pane never sends", async () => {
  const long = { ...AGENT, instructions: "Answer in full. ".repeat(1_000) };
  assert.equal((await shareShortOf(ENV, CLAUDE_HARNESS, long, 0.25, "", undefined, "claude"))?.leastUsd, 0.37, "16,000 bytes more of instructions");
  assert.equal((await shareShortOf(ENV, CLAUDE_HARNESS, AGENT, 0.25, "x".repeat(10_000), undefined, "claude"))?.leastUsd, 0.29, "10,000 bytes of input ask for no more");
  assert.equal(await shareShortOf(ENV, CLAUDE_HARNESS, AGENT, 0.29, JSON.stringify({ content: "x".repeat(100_000) }), undefined, "claude"), undefined, "an input of 100,000 bytes starts at the least");
  // A pi agent run in a Claude Code pane sends Claude Code's requests: checked the same.
  assert.equal((await shareShortOf(ENV, "pi", AGENT, 0.25, "", undefined, "claude"))?.leastUsd, 0.29);
});

// On Anthropic's own origin the proxy asks Anthropic to count the turn's request and bounds its input at that count
// (a quarter or so of its bytes), which cannot be known before the pane sends it: the turn is counted at its least output
// alone there. The title request, which offers no tool and so is never counted, keeps its bytes.
const DIRECT = { ANTHROPIC_API_KEY: "not-a-secret" };
const ON_ANTHROPIC = { model: "anthropic/claude-opus-5-5", instructions: "Answer." };
test("a Claude Code pane on Anthropic's own origin: the turn's input, which Anthropic counts, is left out; its least output and the title's bytes are still asked for", async () => {
  const model = capModelOf(await routeOf(ON_ANTHROPIC.model, DIRECT, "default", ["anthropic-messages"]));
  const least = (inputTokens) => requestFigures({ kind: "model", id: "r", model, inputTokens, outputAsked: 1_024, outputTokensLeast: 1_024 }).leastUsd;
  const need = Math.ceil((least(0) + least(CLAUDE_PANE_TITLE.baseInputBytes)) * 100) / 100;
  assert.equal(need, 0.07);
  const short = await shareShortOf(DIRECT, CLAUDE_HARNESS, ON_ANTHROPIC, 0.05, "", undefined, "claude");
  assert.deepEqual({ modelUsd: short?.modelUsd, leastUsd: short?.leastUsd }, { modelUsd: 0.05, leastUsd: 0.07 });
  assert.equal(await shareShortOf(DIRECT, CLAUDE_HARNESS, ON_ANTHROPIC, 0.07, "", undefined, "claude"), undefined, "the turn's bytes ($0.29 through OpenRouter) are not asked for here");
  assert.equal(await shareShortOf(DIRECT, CLAUDE_HARNESS, { ...ON_ANTHROPIC, instructions: "Answer in full. ".repeat(1_000) }, 0.07, "", undefined, "claude"), undefined, "nor its instructions' bytes, which Anthropic counts");
});

test("a Claude Code pane's start is priced on the model its launch runs, at the run's rate; a model with no price here says nothing", async () => {
  const sonnet = { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5" };
  const onSonnet = await shareShortOf(ENV, CLAUDE_HARNESS, AGENT, 0.1, "", undefined, "claude", sonnet);
  assert.match(onSonnet?.message ?? "", /on anthropic\/claude-sonnet-5\.5:/);
  assert.ok(onSonnet.leastUsd < 0.29, `Sonnet's least is under Opus's: ${onSonnet.leastUsd}`);
  // At a rate of 0.5 in the host's dollars, half the provider's price.
  assert.equal((await shareShortOf(ENV, CLAUDE_HARNESS, AGENT, 0.1, "", () => 0.5, "claude"))?.leastUsd, 0.15);
  assert.equal(await shareShortOf(ENV, CLAUDE_HARNESS, { ...AGENT, model: "openrouter/acme/no-such-model" }, 0.1, "", undefined, "claude"), undefined);
});

const body = { instructions: AGENT.instructions, harness: CLAUDE_HARNESS, model: OPUS, tools: [], skills: {}, computer: { kind: "sandbox", provider: "docker" } };
const revision = { id: "r1", agentId: "a1", kind: "agentic", body, createdAt: 0 };
const entry = { agent: { id: "a1", name: "Agent one", description: null, currentRevision: "r1", createdAt: 0, archivedAt: null }, revision, version: 1, revisions: 1, sizes: new Map() };
const deps = (asked) => ({
  runBodyIssues: () => [],
  pinnedOf: async () => ({ revision, version: 1 }),
  inputIssuesOf: async () => [],
  explainRun: async (issues) => issues,
  told: (error) => error,
  runnable: async () => {},
  shareShort: async (pinned, capUsd, _limits, input, rateOf, pane) => (asked.push([capUsd, pane]), shareShortOf(ENV, pinned.body.harness, pinned.body, capUsd, JSON.stringify(input), rateOf, pane)),
  readyFiles: async () => [],
  fallbackPlace: () => ({ mode: "runner" }),
  workflowTitle: (name) => `Workflow of ${name}`,
  serverSecrets: () => [],
  toolSettings: () => ({}),
  planeEnv: () => ({}),
  modelOf: () => undefined,
});

test("a Claude Code pane start whose cap cannot pay for its first prompt is refused at max_cost_usd, nothing made; at the least it names, it starts", async (t) => {
  const { store } = await storeOn(t, { clock: { now: Date.now() } });
  await store.agents.create({ id: "a1", name: "Agent one" }, { id: "r1", kind: "agentic", body });
  const asked = [];
  await assert.rejects(startRun(store, deps(asked), entry, { input: { content: "claude session" }, pane: "claude", max_cost_usd: 0.25 }), (error) => {
    assert.equal(error.code, "input_invalid", error.message);
    assert.deepEqual(error.extra.details, { reason: "model_budget_short", model_budget_usd: 0.25, least_usd: 0.29 });
    assert.deepEqual(error.extra.fields.map(({ field }) => field), ["max_cost_usd"]);
    return true;
  });
  assert.deepEqual(asked, [[0.25, "claude"]]);
  assert.equal((await store.runs.list({})).length, 0, "no run is made");
  const run = await startRun(store, deps(asked), entry, { input: { content: "claude session" }, pane: "claude", max_cost_usd: 0.29 });
  assert.ok(run.id, JSON.stringify(run));
  assert.equal((await store.runs.list({})).length, 1);
});
