// `agentrun claude` (EXPERIMENTAL; the server's AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): Claude Code on a pane, a run of an
// agent whose computer is a sandbox, that is a Claude Code session (pane: "claude"). The pinned Claude Code CLI
// runs whole on the run's runner, under its terminal host, on the run's model and cap: every Bash command it runs, and
// every file it reads, writes or edits, runs in the agent's sandbox, on the agent's workspace; its web tools and MCP
// servers run on the server. This terminal shows the CLI's own screen (pty-pane.mjs) and is a client alone: it holds no
// model key, runs no command and reads no file of this machine's.
//
// The terminal reaches the session through the server's GET /v2/runs/{run_id}/attach/claude, a WebSocket on this
// CLI's token. The session outlives the terminal: a closed laptop or Ctrl-] leaves it running (a turn it was in goes on),
// it parks once nothing has used it for a while, and `agentrun claude --run RUN_ID` attaches again (waking it) where it
// was left; a dropped connection is attached again by itself. `agentrun runs stop RUN_ID` ends it.
//
// Coming back is the conversation left: `agentrun claude` joining the agent's live pane, or `--run`, shows its last
// terminal, as `-c` does (the terminal still showing it, else the conversation resumed). A pane it starts opens a new
// conversation, as `claude` on this machine does; `--new` opens one beside the others, and `agentrun claude resume [ID]`
// resumes one by its id or picks it from Claude Code's own list. Each terminal of the pane is a conversation of its own,
// side by side.
//
// The agent is the project, as for `agentrun codex` and `agentrun pi` (pane.mjs repoAgent): in a checkout whose origin is
// on GitHub, the agent bound to that repo, made when there is none. The server answers a pane start of an agent with a
// live Claude Code pane with that pane (`existing: true`), so `agentrun claude` in the same checkout joins it.
import { attachPath, call, ENDED, githubRepo, ID, originOf, paneUp, REFUSED, repoAgent, startPane, WATCH_MS } from "./pane.mjs";
import { newRefused, ptyHello } from "./pty-cli.mjs";
import { runPtyPane, statsLine } from "./pty-pane.mjs";

/** The CLI a run's pane is a session of, as the server names it. */
const PANE = "claude";
/** The harness an agent made for this pane runs on: Claude Code's. */
const HARNESS = "claude-agent";
/** The agent `agentrun claude` starts a run of when it is given neither --agent nor --run, outside a GitHub checkout. */
const DEFAULT_AGENT = "claude";

/** The first attach's ask (pty-host.ts's hello), as every terminal-UI pane's (pty-cli.mjs ptyHello). */
export const claudeHello = ptyHello;

/** The run `agentrun claude` attaches to, and its first attach's ask. Starts the agent's pane, or joins the one live.
 *  Flags are checked by the caller. */
export async function claudePane({ values, args, env, io, cli, target }) {
  if (values.run !== undefined) return { runId: values.run, hello: claudeHello(values, args, true) };
  // The agent: --agent; else the one bound to this checkout's GitHub repo; else the default Claude Code agent.
  const repo = values.agent === undefined ? githubRepo(originOf(env)) : undefined;
  const fallback = env.AGENTRUN_CLAUDE_AGENT || DEFAULT_AGENT;
  const agent = values.agent ?? (repo ? await repoAgent({ cli, target, io, repo, name: "claude", harness: HARNESS, fallback }) : fallback);
  if (!ID.test(agent)) throw cli.fail(REFUSED, `AGENTRUN_CLAUDE_AGENT ${agent}: not an id.`);
  const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
  const body = { input: { content: values.task ?? "Claude Code session" }, pane: PANE, ...(values.effort ? { effort: values.effort } : {}), ...(cap !== undefined ? { max_cost_usd: cap } : {}) };
  const { runId, existing } = await startPane({ cli, target, io, agent, body });
  io.stderr.write(existing ? `agentrun claude: joining run ${runId}, the agent's live Claude Code\n` : `agentrun claude: run ${runId}\n`);
  return { runId, hello: claudeHello(values, args, existing) };
}

export const CLAUDE = {
  command: ["claude"],
  pathParams: [],
  summary: "EXPERIMENTAL: Claude Code on a run whose agent loop runs in AgentRun and whose tools run in the agent's sandbox",
  route: "POST /agents/{agent_id}/runs (pane), GET /runs/{run_id}/attach/claude",
  help: [
    ["--agent AGENT_ID", "the agent whose pane to start, or to join when one is live (its computer a sandbox) (default: in a checkout whose origin is on GitHub, the agent bound to that repo, made when there is none; elsewhere AGENTRUN_CLAUDE_AGENT, else the agent claude)"],
    ["--run RUN_ID", "attach to a pane already started, waking it if it parked, at its last terminal as it was left"],
    ["-c, --continue", "go on with the last conversation: its terminal when it still runs, else the conversation resumed (the default when joining the agent's live pane, or with --run)"],
    ["--new", "a new conversation, beside the others the pane has (the default only for a pane this starts)"],
    ["--task TEXT", "the run's input, as its record names it (default: \"Claude Code session\")"],
    ["--max-cost-usd USD", "the run's cap"],
    ["--effort LEVEL", "low, medium or high: Claude Code's effort (default: the agent's)"],
    ["--stats", "at the end, the session's numbers: the round trip to the runner, the time to the first screen, the bytes each way"],
    ["resume [ID]", "resume the conversation ID, or pick one from Claude Code's list of the pane's, as `claude --resume` does"],
  ],
  options: { agent: { type: "string" }, run: { type: "string" }, continue: { type: "boolean", short: "c" }, new: { type: "boolean" }, task: { type: "string" }, "max-cost-usd": { type: "string" }, effort: { type: "string" }, stats: { type: "boolean" } },
  restArgs: true,
  async run({ values, args, env, io, cli }) {
    if (args.length > 2 || (args.length >= 1 && args[0] !== "resume")) throw cli.fail(REFUSED, `agentrun claude takes no argument but resume [ID], given ${args.join(" ")}.`);
    if (args[1] !== undefined && !ID.test(args[1])) throw cli.fail(REFUSED, `resume ${args[1]}: not a conversation's id.`);
    if (args[0] === "resume" && values.continue === true) throw cli.fail(REFUSED, "agentrun claude takes resume or --continue, not both.");
    const alone = newRefused("agentrun claude", values, args);
    if (alone) throw cli.fail(REFUSED, alone);
    if (values.agent !== undefined && values.run !== undefined) throw cli.fail(REFUSED, "agentrun claude takes --agent AGENT_ID (a new run) or --run RUN_ID (one already started), not both.");
    for (const [flag, value] of [["--agent", values.agent], ["--run", values.run]]) if (value !== undefined && !ID.test(value)) throw cli.fail(REFUSED, `${flag} ${value}: not an id.`);
    const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
    if (cap !== undefined && !(Number.isFinite(cap) && cap > 0)) throw cli.fail(REFUSED, `--max-cost-usd ${values["max-cost-usd"]}: dollars above 0.`);
    if (values.effort !== undefined && !["low", "medium", "high"].includes(values.effort)) throw cli.fail(REFUSED, `--effort ${values.effort}: low, medium or high.`);
    if (!io.stdin?.isTTY || !io.stdout?.isTTY) throw cli.fail(REFUSED, "agentrun claude shows Claude Code's terminal: run it in a terminal.");
    const target = cli.targetOf(values, env);
    const { runId, hello } = await claudePane({ values, args, env, io, cli, target });
    const path = attachPath(target, runId, PANE);
    const up = { cli, target, io, runId, path, name: "claude", label: "Claude Code session" };
    await paneUp(up);

    // The run's end (a stop, a cancel, its cap) ends the terminal, which would only try to attach again.
    let end;
    const ended = new Promise((resolve) => (end = resolve));
    const watch = setInterval(async () => {
      const read = await call(cli, target, io, "GET", `/runs/${encodeURIComponent(runId)}`).catch(() => undefined);
      if (read?.answer && ENDED.has(read.answer.status)) end(read.answer.status);
    }, WATCH_MS);
    // While Claude Code's screen is shown, nothing of this CLI's goes to the terminal: a wait says its phase on the screen.
    const quiet = { ...io, stderr: { write: () => true } };
    const url = new URL(target.base.replace(/^http/, "ws"));
    url.pathname = path;
    const result = await runPtyPane({
      url: url.href,
      token: target.token,
      hello,
      waitUp: (say, signal) => paneUp({ ...up, io: quiet, say, patient: true, signal, ended: end }),
      ended,
    });
    clearInterval(watch);
    if (values.stats === true) io.stderr.write(`agentrun claude: ${statsLine(result.stats)}\n`);
    if (result.ended) {
      io.stderr.write(`agentrun claude: run ${runId} ended (${result.ended}): its Claude Code session with it\n`);
      return 0;
    }
    if (result.failed) io.stderr.write(`agentrun claude: ${result.failed.message}\n`);
    if (result.exited) io.stderr.write(`agentrun claude: Claude Code ended in this terminal; the pane goes on.\n`);
    io.stderr.write(`agentrun claude: run ${runId}'s session goes on. To attach again: agentrun claude --run ${runId}\n  To end it: agentrun runs stop ${runId}\n`);
    return result.failed ? 1 : 0;
  },
};
