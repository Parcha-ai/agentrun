// `agentrun panes ls` and `agentrun panes rm NAME` (EXPERIMENTAL): an agent's named panes from the terminal. A pane is a
// run with a live Codex session. `agentrun codex --pane NAME` starts or joins the agent's pane of that name.
// `ls` lists the agent's panes that have not ended (GET /agents/{agent_id}/panes).
// `rm` removes a pane's folder once its pane has ended (DELETE /agents/{agent_id}/panes/{name}), which the server refuses
// while it is live and for main. The agent is the one --agent names, else the one bound to this checkout's GitHub repo,
// as for `agentrun codex`. Neither command makes one.
import { printable } from "./follow.mjs";
import { refusalExit } from "./login.mjs";
import { AGENT_ID, boundAgent, call, githubRepo, ID, noRoute, originOf, paneNameRefusal, paneRefusalWords, panesOf, REFUSED, targetFlags } from "./pane.mjs";

/** The exit for a server that has no such route (cli.mjs: 5, the command not offered there). */
const UNSUPPORTED = 5;

const AGENT_HELP = ["--agent AGENT_ID", "the agent whose panes these are (default: the agent bound to this checkout's GitHub repo)"];

/** A server's string for a terminal, on one line: no control character, escape sequence, line separator or bidi override
 *  (follow.mjs printable). */
const plain = (value) => printable(value ?? "");

/** The agent a panes command is about, said by `say`: --agent, else the one bound to this checkout's GitHub repo. */
async function paneAgent({ values, env, io, cli, target, say }) {
  if (values.agent !== undefined) {
    if (!AGENT_ID.test(values.agent)) throw cli.fail(REFUSED, `--agent ${values.agent}: not an id.`);
    return values.agent;
  }
  const repo = githubRepo(originOf(env));
  if (!repo) throw cli.fail(REFUSED, `${say}: name the agent with --agent AGENT_ID, or run it in a checkout whose origin is on GitHub.`);
  const agent = await boundAgent({ cli, target, io, repo });
  if (!agent) throw cli.fail(1, `${say}: no agent here is bound to ${repo}, so it has no panes (\`agentrun codex\` in this checkout makes one). --agent AGENT_ID names another.`);
  // The server's id, which every line after names: one of an id's plain characters, else refused, said printable.
  if (!AGENT_ID.test(agent)) throw cli.fail(1, `${say}: the agent bound to ${repo} has an id this CLI can't use: ${plain(agent)}. --agent AGENT_ID names another.`);
  return agent;
}

/** The most characters a cell takes: a run id whole, and no one value makes every row as wide as itself. */
const COLUMN_MAX = 128;
/** `value` printable in at most COLUMN_MAX characters with `suffix` whole, a longer one cut with an ellipsis. */
const cell = (value, suffix = "") => {
  const text = plain(value);
  const limit = COLUMN_MAX - suffix.length;
  if (text.length <= limit) return text + suffix;
  return `${text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "")}…${suffix}`;
};

/** The panes as a table: name, run, CLI, state (with "stopping" when a stop was asked of it) and folder, padded. */
export function panesTable(panes) {
  const rows = [["NAME", "RUN", "CLI", "STATE", "FOLDER"], ...panes.map((one) => [cell(one.name), cell(one.run_id), cell(one.cli ?? "?"), cell(one.state, one.stopping === true ? " (stopping)" : ""), cell(one.folder)])];
  // A loop, not Math.max(...): a server with no maximum may list more panes than a call takes arguments.
  const widths = rows[0].map(() => 0);
  for (const row of rows) row.forEach((cell, i) => (widths[i] = Math.max(widths[i], cell.length)));
  return rows.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]))).join("  ")).join("\n");
}

export const PANES_LS = {
  command: ["panes", "ls"],
  pathParams: [],
  summary: "EXPERIMENTAL: the agent's panes that have not ended, each with its name, run, CLI, state and folder",
  route: "GET /agents/{agent_id}/panes",
  help: [AGENT_HELP],
  options: { agent: { type: "string" } },
  async run({ values, env, io, cli }) {
    const say = "agentrun panes ls";
    const target = cli.targetOf(values, env);
    const agent = await paneAgent({ values, env, io, cli, target, say });
    const read = await panesOf({ cli, target, io, agent });
    if (read.unsupported) throw cli.fail(UNSUPPORTED, `${say}: this server doesn't list panes yet.`);
    // A token refused (401, 403) exits 4, as every command's does.
    if (read.refused) throw cli.fail(refusalExit(read.refused.status), `${say}: ${paneRefusalWords(read.refused)}`);
    const most = read.max === null ? "no maximum of live panes" : `at most ${read.max} live at once`;
    if (!read.panes.length) return io.stdout.write(`Agent ${agent} has no live panes (${most}).\n`), 0;
    io.stdout.write(`Agent ${agent}: ${read.panes.length} pane${read.panes.length === 1 ? "" : "s"}, ${most}.\n${panesTable(read.panes)}\n`);
    return 0;
  },
};

export const PANES_RM = {
  command: ["panes", "rm"],
  pathParams: ["name"],
  summary: "EXPERIMENTAL: remove the agent's pane NAME and its folder, once it has ended (never main)",
  route: "DELETE /agents/{agent_id}/panes/{name}",
  help: [AGENT_HELP],
  options: { agent: { type: "string" } },
  async run({ values, args, env, io, cli }) {
    const [name] = args;
    const say = "agentrun panes rm";
    const bad = paneNameRefusal("agentrun panes rm", name);
    if (bad) throw cli.fail(REFUSED, bad);
    const target = cli.targetOf(values, env);
    const agent = await paneAgent({ values, env, io, cli, target, say });
    const gone = await call(cli, target, io, "DELETE", `/agents/${encodeURIComponent(agent)}/panes/${encodeURIComponent(name)}`);
    if (!gone.refused) {
      const folder = typeof gone.answer?.folder === "string" ? ` and its folder ${plain(gone.answer.folder)}` : "";
      return io.stdout.write(`Removed pane ${name}${folder} of agent ${agent}.\n`), 0;
    }
    const { status, code, details } = gone.refused;
    if (noRoute(gone.refused)) throw cli.fail(UNSUPPORTED, `${say}: this server doesn't support deleting panes yet.`);
    const words = paneRefusalWords(gone.refused);
    if (status === 401 || status === 403) throw cli.fail(refusalExit(status), `${say}: ${words}`);
    if (status === 404 && code === "not_found") throw cli.fail(1, `${say}: agent ${agent} has no pane ${name} to remove (${words}). \`agentrun panes ls\` lists its panes.`);
    // Live (or main): the server's words, and for a live one how to end it first, on the server this command named.
    const live = status === 409 && typeof details?.run_id === "string" && ID.test(details.run_id) ? ` To end it: agentrun runs stop ${details.run_id}${targetFlags(values)}` : "";
    throw cli.fail(1, `${say}: pane ${name} of agent ${agent} was not removed: ${words}${live && !/[.!?]$/.test(words) ? "." : ""}${live}`);
  },
};
