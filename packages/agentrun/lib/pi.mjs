// `agentrun pi` (EXPERIMENTAL; the server's AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): pi on a pane, a run of an agent whose
// computer is a sandbox, that is a pi session (pane: "pi"). pi's agent loop runs on the run's runner as `pi --mode rpc`,
// on the run's model and cap, and every tool call it makes runs in the agent's sandbox, on the agent's workspace. The
// TUI here (pi-tui.mjs) is drawn with pi's own components and is a client alone: it holds no model key, runs no command
// and reads no file of this machine's.
//
// The TUI reaches the session through the server's GET /v2/runs/{run_id}/attach/pi, a WebSocket on this CLI's token
// carrying pi's RPC. The session outlives the TUI: a closed laptop or an exit leaves it running (a turn it was in goes
// on), it parks once nothing has used it for a while, and `agentrun pi --run RUN_ID` attaches again (waking it) where
// it was left; a dropped connection is attached again by itself. `agentrun runs stop RUN_ID` ends it.
//
// The agent is the project, as for `agentrun codex` (pane.mjs repoAgent): in a checkout whose origin is on GitHub, the
// agent bound to that repo, made when there is none. The server answers a pane start of an agent with a live pi pane with
// that pane (`existing: true`), so `agentrun pi` in the same checkout joins the same pi, in the session it is in. As `pi`
// on this machine, an `agentrun pi` that starts the pane opens a new session, and `agentrun pi resume` picks an earlier
// one. pi in RPC mode holds one session at a time: a switch any TUI makes (/new, /resume, /tree) is drawn on every TUI
// attached.
import { AGENT_ID, againCommand, attachPath, call, ENDED, githubRepo, ID, leaveWith, noAgentHint, originOf, paneFlagRefusal, paneNamed, paneTitle, paneUp, REFUSED, repoAgent, sayCapKept, startPane, WATCH_MS } from "./pane.mjs";
import { consoleOf } from "./target.mjs";

/** The agent `agentrun pi` starts a run of when it is given neither --agent nor --run, outside a GitHub checkout. */
const DEFAULT_AGENT = "pi";

/** The run `agentrun pi` attaches to, and what its TUI opens at its first attach: "new" (a new session, as `pi` opens
 *  one), "resume" (pi's pick of an earlier one), or undefined (the session as it was left: --run). Starts the agent's
 *  pane, or joins the one live. `capLine`: a --max-cost-usd not applied (sayCapKept), to say again once the TUI is gone.
 *  Flags are checked by the caller. */
export async function piPane({ values, args, env, io, cli, target }) {
  const resume = args[0] === "resume" ? "resume" : undefined;
  const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
  if (values.run !== undefined) {
    const capLine = await sayCapKept({ cli, target, io, say: "agentrun pi", runId: values.run, cap });
    return { runId: values.run, open: resume, ...(capLine ? { capLine } : {}) };
  }
  // The agent: --agent; else the one bound to this checkout's GitHub repo; else the default pi agent.
  const repo = values.agent === undefined ? githubRepo(originOf(env)) : undefined;
  const fallback = env.AGENTRUN_PI_AGENT || DEFAULT_AGENT;
  const agent = values.agent ?? (repo ? await repoAgent({ cli, target, io, repo, name: "pi", harness: "pi", fallback, pane: values.pane }) : fallback);
  if (!AGENT_ID.test(agent)) throw cli.fail(REFUSED, `AGENTRUN_PI_AGENT ${agent}: not an id.`);
  const body = { input: { content: values.task ?? paneTitle("pi", env) }, pane: "pi", ...paneNamed(values), ...(values.effort ? { effort: values.effort } : {}), ...(cap !== undefined ? { max_cost_usd: cap } : {}) };
  // The default agent, chosen with no checkout to go by: a server without it is told how to name one.
  const missing = values.agent === undefined && !repo ? noAgentHint("pi", "AGENTRUN_PI_AGENT") : undefined;
  const { runId, existing } = await startPane({ cli, target, io, say: "agentrun pi", agent, body, missing });
  // The agent's pane already live (one pane per agent): this TUI joins its pi in the session it is in, which every TUI
  // attached shows; a new one would leave the others drawing the session their prompts no longer go to.
  const named = values.pane !== undefined ? `, pane ${values.pane}` : "";
  io.stderr.write(existing ? `agentrun pi: joining run ${runId}, the agent's live pi${named}\n` : `agentrun pi: run ${runId}${named}\n`);
  const capLine = existing ? await sayCapKept({ cli, target, io, say: "agentrun pi", runId, cap }) : undefined;
  return { runId, agent, open: resume ?? (existing ? undefined : "new"), ...(capLine ? { capLine } : {}) };
}

export const PI = {
  command: ["pi"],
  pathParams: [],
  summary: "EXPERIMENTAL: pi's TUI on a run whose agent loop runs in AgentRun and whose tools run in the agent's sandbox",
  route: "POST /agents/{agent_id}/runs (pane), GET /runs/{run_id}/attach/pi, PATCH /runs/{run_id} (the TUI's /raise-cap)",
  help: [
    ["--agent AGENT_ID", "the agent whose pane to start, or to join when one is live (its computer a sandbox) (default: in a checkout whose origin is on GitHub, the agent bound to that repo, made when there is none; elsewhere AGENTRUN_PI_AGENT, else the agent pi)"],
    ["--run RUN_ID", "attach to a pane already started, waking it if it parked, at its session as it was left"],
    ["--pane NAME", "the agent's pane of this name: joined when it is live, else started (1 to 32 lowercase letters, digits and dashes; `agentrun panes ls` lists them). On a server with named panes off, only main. Without it, the agent's newest live pane, else a new one"],
    ["--task TEXT", "the run's input, as its record names it (default: \"pi · \" and the checkout's GitHub repo, else this folder's name)"],
    ["--max-cost-usd USD", "the run's cap"],
    ["--effort LEVEL", "low, medium or high: pi's thinking level at the session's start (default: the agent's)"],
    ["resume", "pick an earlier session of the pane's, as `pi --resume` does (default: a new session for a pane this starts; joining a live pane, or with --run, the session it is in)"],
  ],
  options: { agent: { type: "string" }, run: { type: "string" }, pane: { type: "string" }, task: { type: "string" }, "max-cost-usd": { type: "string" }, effort: { type: "string" } },
  restArgs: true,
  /** The TUI's module: all of pi-coding-agent, seconds to import cold (it exports no narrower part to import alone). */
  loadTui: () => import("./pi-tui.mjs"),
  async run({ values, args, env, io, cli }) {
    if (args.length > 1 || (args.length === 1 && args[0] !== "resume")) throw cli.fail(REFUSED, `agentrun pi takes no argument but resume, given ${args.join(" ")}.`);
    if (values.agent !== undefined && values.run !== undefined) throw cli.fail(REFUSED, "agentrun pi takes --agent AGENT_ID (a new run) or --run RUN_ID (one already started), not both.");
    for (const [flag, value, form] of [["--agent", values.agent, AGENT_ID], ["--run", values.run, ID]]) if (value !== undefined && !form.test(value)) throw cli.fail(REFUSED, `${flag} ${value}: not an id.`);
    const named = paneFlagRefusal("agentrun pi", values);
    if (named) throw cli.fail(REFUSED, named);
    const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
    if (cap !== undefined && !(Number.isFinite(cap) && cap > 0)) throw cli.fail(REFUSED, `--max-cost-usd ${values["max-cost-usd"]}: dollars above 0.`);
    if (values.effort !== undefined && !["low", "medium", "high"].includes(values.effort)) throw cli.fail(REFUSED, `--effort ${values.effort}: low, medium or high.`);
    if (!io.stdin?.isTTY || !io.stdout?.isTTY) throw cli.fail(REFUSED, "agentrun pi draws a TUI: run it in a terminal.");
    // The TUI's import runs while the pane starts, not after: each takes seconds. Its failure is the await's below, never
    // an unhandled rejection while the pane comes up (or after a refusal ends the command first).
    const tui = this.loadTui();
    tui.catch(() => undefined);
    const target = cli.targetOf(values, env);
    const { runId, agent, open, capLine } = await piPane({ values, args, env, io, cli, target });
    const path = attachPath(target, runId, "pi");
    const up = { cli, target, io, runId, path, name: "pi", label: "pi session" };
    await paneUp(up);

    // While the TUI draws, nothing of this CLI's goes to the terminal: what the wait says is the footer's.
    const quiet = { ...io, stderr: { write: () => true } };
    // The run's end (a stop, a cancel, its cap) ends the TUI, which would only try to attach again. The wait for the
    // session again (after a drop) can be first to find it, as the end it is. Each read goes to the TUI too
    // (watchRun), which says a pause a person ends: the workspace out of credits, or the run's spend cap.
    let end;
    const ended = new Promise((resolve) => (end = resolve));
    const watchers = [];
    const watch = setInterval(async () => {
      const read = await call(cli, target, quiet, "GET", `/runs/${encodeURIComponent(runId)}`).catch(() => undefined);
      if (read?.answer) for (const watcher of watchers) watcher(read.answer);
      if (read?.answer && ENDED.has(read.answer.status)) end(read.answer.status);
    }, WATCH_MS);
    const url = new URL(target.base.replace(/^http/, "ws"));
    url.pathname = path;
    const { runPiTui } = await tui;
    const result = await runPiTui({
      url: url.href,
      token: target.token,
      runId,
      open,
      waitUp: (say, signal) => paneUp({ ...up, io: quiet, say, patient: true, signal, ended: end }),
      ended,
      watchRun: (watcher) => watchers.push(watcher),
      // The TUI's /raise-cap, the person's own ask: the run's new cap (PATCH max_cost_usd), as runs raise-cap sends it.
      raiseCap: (usd) => call(cli, target, quiet, "PATCH", `/runs/${encodeURIComponent(runId)}`, { max_cost_usd: usd }),
      consoleUrl: consoleOf(target.base),
    });
    clearInterval(watch);
    // Said before the TUI drew, which cleared the screen: said again, now it is gone.
    if (capLine) io.stderr.write(`${capLine}\n`);
    if (result.ended) {
      io.stderr.write(`agentrun pi: run ${runId} ended (${result.ended}): its pi session with it\n`);
      return leaveWith(io, 0);
    }
    if (result.failed) io.stderr.write(`agentrun pi: ${result.failed.message}\n`);
    io.stderr.write(`agentrun pi: run ${runId}'s session goes on. To attach again: ${againCommand("agentrun pi", values, runId, agent)}\n  To end it: agentrun runs stop ${runId}\n`);
    return leaveWith(io, result.failed ? 1 : 0);
  },
};
