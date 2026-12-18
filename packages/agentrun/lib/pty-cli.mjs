// A command of this CLI's for a pane whose CLI draws its own terminal UI on the run's runner (EXPERIMENTAL; the server's
// AGENTRUN_EXPERIMENTAL_CODEX_TUI=1), driven by a small spec: `agentrun agy` (agy.mjs), as `agentrun claude` (claude.mjs). The CLI runs whole on
// the runner, under its terminal host, on the run's model and cap: every command it runs and every file it reads or
// writes is in the agent's sandbox, its web tools and MCP servers on the server. This terminal shows the CLI's own screen
// (pty-pane.mjs) and is a client alone: it holds no model key, runs no command and reads no file of this machine's.
//
// The terminal reaches the session through the server's GET /v2/runs/{run_id}/attach/{cli}, a WebSocket on this CLI's
// token. The session outlives the terminal: a closed laptop or Ctrl-] leaves it running (a turn it was in goes on), it
// parks once nothing has used it for a while, and `--run RUN_ID` attaches again (waking it) where it was left; a dropped
// connection is attached again by itself. `agentrun runs stop RUN_ID` ends it.
//
// Coming back is the conversation left: a command that joins the agent's live pane, or attaches with --run, shows its
// last terminal, as `-c` does (the terminal still showing it, else the conversation resumed). A pane the command starts
// opens a new conversation, `--new` opens one beside the others, and `resume [ID]` resumes one by its id or asks the CLI
// for its own list. Each terminal of the pane is a conversation of its own, side by side.
//
// The agent is the project, as for `agentrun codex` and `agentrun pi` (pane.mjs repoAgent): in a checkout whose origin is
// on GitHub, the agent bound to that repo, made when there is none. The server answers a pane start of an agent with a
// live pane of the same CLI with that pane (`existing: true`), so the command in the same checkout joins it.
import { AGENT_ID, againCommand, attachPath, call, ENDED, githubRepo, ID, leaveWith, originOf, paneFlagRefusal, paneNamed, paneTitle, paneUp, REFUSED, repoAgent, sayCapKept, startPane, WATCH_MS } from "./pane.mjs";
import { runPtyPane, statsLine } from "./pty-pane.mjs";

/** The first attach's ask (pty-host.ts's hello): with `resume ID` that conversation; with `resume` alone the CLI's
 *  pick of one; with --new a new conversation's terminal. Else, coming back (`joined`: the agent's live pane joined, or
 *  --run) or -c, the last terminal, or the last conversation gone on with when none runs: the conversation left. A pane
 *  started now has none, so a new one. */
export function ptyHello(values, args, joined = false) {
  if (args[0] === "resume") return args[1] !== undefined ? { pty: "new", resume: args[1] } : { pty: "new", pick: true };
  if (values.new === true) return { pty: "new" };
  if (values.continue === true || values.run !== undefined || joined) return { pty: "last" };
  return { pty: "new" };
}

/** A --new given with -c or resume: refused by the command, before any request. */
export const newRefused = (say, values, args) =>
  values.new === true && (values.continue === true || args[0] === "resume") ? `${say} takes --new or ${values.continue === true ? "--continue" : "resume"}, not both.` : undefined;

/** The run a command attaches to, its first attach's ask, and `capLine`: a --max-cost-usd not applied (sayCapKept), to
 *  say again once the terminal is left. Starts the agent's pane, or joins the one live. Flags are checked by the caller.
 *  `spec`: the command's (ptyCommand). */
export async function ptyPane(spec, { values, args, env, io, cli, target }) {
  const say = `agentrun ${spec.name}`;
  const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
  if (values.run !== undefined) {
    const capLine = await sayCapKept({ cli, target, io, say, runId: values.run, cap });
    return { runId: values.run, hello: ptyHello(values, args, true), ...(capLine ? { capLine } : {}) };
  }
  // The agent: --agent; else the one bound to this checkout's GitHub repo; else the command's default agent.
  const repo = values.agent === undefined ? githubRepo(originOf(env)) : undefined;
  const fallback = env[spec.agentEnv] || spec.defaultAgent;
  const agent = values.agent ?? (repo ? await repoAgent({ cli, target, io, repo, name: spec.name, harness: spec.harness ?? spec.pane, fallback, pane: values.pane }) : fallback);
  if (!AGENT_ID.test(agent)) throw cli.fail(REFUSED, `${spec.agentEnv} ${agent}: not an id.`);
  const body = { input: { content: values.task ?? paneTitle(spec.label, env) }, pane: spec.pane, ...paneNamed(values), ...(values.effort ? { effort: values.effort } : {}), ...(cap !== undefined ? { max_cost_usd: cap } : {}) };
  const { runId, existing } = await startPane({ cli, target, io, say, agent, body });
  const named = values.pane !== undefined ? `, pane ${values.pane}` : "";
  io.stderr.write(existing ? `${say}: joining run ${runId}, the agent's live ${spec.label}${named}\n` : `${say}: run ${runId}${named}\n`);
  const capLine = existing ? await sayCapKept({ cli, target, io, say, runId, cap }) : undefined;
  return { runId, agent, hello: ptyHello(values, args, existing), ...(capLine ? { capLine } : {}) };
}

/** A command for a terminal-UI pane. `spec`: `name` (the command's word), `pane` (the CLI as the server names it),
 *  `label` (the CLI as a person names it), `harness` (the harness an agent made for the pane runs on, else `pane`), `agentEnv` and `defaultAgent` (the agent outside a GitHub checkout), and
 *  `resumeHelp` (what `resume [ID]` does with this CLI). */
export function ptyCommand(spec) {
  const { name, pane, label } = spec;
  const say = `agentrun ${name}`;
  return {
    command: [name],
    pathParams: [],
    summary: `EXPERIMENTAL: ${label} on a run whose agent loop runs in AgentRun and whose tools run in the agent's sandbox`,
    route: `POST /agents/{agent_id}/runs (pane), GET /runs/{run_id}/attach/${pane}`,
    help: [
      ["--agent AGENT_ID", `the agent whose pane to start, or to join when one is live (its computer a sandbox) (default: in a checkout whose origin is on GitHub, the agent bound to that repo, made when there is none; elsewhere ${spec.agentEnv}, else the agent ${spec.defaultAgent})`],
      ["--run RUN_ID", "attach to a pane already started, waking it if it parked, at its last terminal as it was left"],
      ["--pane NAME", "the agent's pane of this name: joined when it is live, else started (1 to 32 lowercase letters, digits and dashes; `agentrun panes ls` lists them). On a server with named panes off, only main. Without it, the agent's newest live pane, else a new one"],
      ["-c, --continue", "go on with the last conversation: its terminal when it still runs, else the conversation resumed (the default when joining the agent's live pane, or with --run)"],
      ["--new", "a new conversation, beside the others the pane has (the default only for a pane this starts)"],
      ["--task TEXT", `the run's input, as its record names it (default: "${label} · " and the checkout's GitHub repo, else this folder's name)`],
      ["--max-cost-usd USD", "the run's cap"],
      ["--effort LEVEL", `low, medium or high: ${label}'s effort (default: the agent's)`],
      ["--stats", "at the end, the session's numbers: the round trip to the runner, the time to the first screen, the bytes each way"],
      ["resume [ID]", spec.resumeHelp],
    ],
    options: { agent: { type: "string" }, run: { type: "string" }, pane: { type: "string" }, continue: { type: "boolean", short: "c" }, new: { type: "boolean" }, task: { type: "string" }, "max-cost-usd": { type: "string" }, effort: { type: "string" }, stats: { type: "boolean" } },
    restArgs: true,
    async run({ values, args, env, io, cli }) {
      if (args.length > 2 || (args.length >= 1 && args[0] !== "resume")) throw cli.fail(REFUSED, `${say} takes no argument but resume [ID], given ${args.join(" ")}.`);
      if (args[1] !== undefined && !ID.test(args[1])) throw cli.fail(REFUSED, `resume ${args[1]}: not a conversation's id.`);
      if (args[0] === "resume" && values.continue === true) throw cli.fail(REFUSED, `${say} takes resume or --continue, not both.`);
      const alone = newRefused(say, values, args);
      if (alone) throw cli.fail(REFUSED, alone);
      if (values.agent !== undefined && values.run !== undefined) throw cli.fail(REFUSED, `${say} takes --agent AGENT_ID (a new run) or --run RUN_ID (one already started), not both.`);
      for (const [flag, value, form] of [["--agent", values.agent, AGENT_ID], ["--run", values.run, ID]]) if (value !== undefined && !form.test(value)) throw cli.fail(REFUSED, `${flag} ${value}: not an id.`);
      const named = paneFlagRefusal(say, values);
      if (named) throw cli.fail(REFUSED, named);
      const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
      if (cap !== undefined && !(Number.isFinite(cap) && cap > 0)) throw cli.fail(REFUSED, `--max-cost-usd ${values["max-cost-usd"]}: dollars above 0.`);
      if (values.effort !== undefined && !["low", "medium", "high"].includes(values.effort)) throw cli.fail(REFUSED, `--effort ${values.effort}: low, medium or high.`);
      if (!io.stdin?.isTTY || !io.stdout?.isTTY) throw cli.fail(REFUSED, `${say} shows ${label}'s terminal: run it in a terminal.`);
      const target = cli.targetOf(values, env);
      const { runId, agent, hello, capLine } = await ptyPane(spec, { values, args, env, io, cli, target });
      const path = attachPath(target, runId, pane);
      const up = { cli, target, io, runId, path, name, label: `${label} session` };
      await paneUp(up);

      // The run's end (a stop, a cancel, its cap) ends the terminal, which would only try to attach again.
      let end;
      const ended = new Promise((resolve) => (end = resolve));
      const watch = setInterval(async () => {
        const read = await call(cli, target, io, "GET", `/runs/${encodeURIComponent(runId)}`).catch(() => undefined);
        if (read?.answer && ENDED.has(read.answer.status)) end(read.answer.status);
      }, WATCH_MS);
      // While the CLI's screen is shown, nothing of this command's goes to the terminal: a wait says its phase on the screen.
      const quiet = { ...io, stderr: { write: () => true } };
      const url = new URL(target.base.replace(/^http/, "ws"));
      url.pathname = path;
      const result = await runPtyPane({
        url: url.href,
        token: target.token,
        hello,
        waitUp: (sayOn, signal) => paneUp({ ...up, io: quiet, say: sayOn, patient: true, signal, ended: end }),
        ended,
      });
      clearInterval(watch);
      if (values.stats === true) io.stderr.write(`${say}: ${statsLine(result.stats)}\n`);
      // Said before the terminal opened, where a CLI that clears its screen (agy) hid it: said again, now it is left.
      if (capLine) io.stderr.write(`${capLine}\n`);
      if (result.ended) {
        io.stderr.write(`${say}: run ${runId} ended (${result.ended}): its ${label} session with it\n`);
        return leaveWith(io, 0);
      }
      if (result.failed) io.stderr.write(`${say}: ${result.failed.message}\n`);
      if (result.exited) io.stderr.write(`${say}: ${label} ended in this terminal; the pane goes on.\n`);
      io.stderr.write(`${say}: run ${runId}'s session goes on. To attach again: ${againCommand(say, values, runId, agent)}\n  To end it: agentrun runs stop ${runId}\n`);
      return leaveWith(io, result.failed ? 1 : 0);
    },
  };
}
