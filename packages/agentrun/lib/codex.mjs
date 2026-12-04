// `agentrun codex` (EXPERIMENTAL; the server's AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): your own Codex TUI on a pane, a run of
// an agent whose computer is a sandbox that is a Codex session of its own (pane: "codex"). Codex's agent loop runs in the
// run on its runner, on the run's model and cap, and every command it runs runs in a sandbox with the run's folder. The
// TUI here is a client alone (`codex --remote`): it holds no model key and runs no command on this machine.
//
// The TUI reaches the session through the server's GET /v2/runs/{run_id}/attach/codex, a WebSocket on this CLI's token.
// Codex's --remote takes a ws:// address or a unix socket and sends no header of ours, so this listens on a private unix
// socket, and for each connection of the TUI's re-sends its handshake to the server with the token (the TUI never sees
// it), then pipes the bytes both ways. The session outlives the TUI: a closed laptop or an exit leaves it running (a turn
// it was in goes on), it parks once nothing has used it for a while, and `agentrun codex --run RUN_ID` attaches again
// (waking it). `agentrun runs stop RUN_ID` ends it.
//
// The agent is the project: run in a checkout whose origin is on GitHub, it runs the agent bound to that repo (its
// `repo`, owner/name), and makes one when there is none. The server answers a pane start of an agent with a live pane
// with that pane (`existing: true`), so `agentrun codex` in the same checkout joins the same session. As `codex` on this
// machine, each TUI opens a new conversation of its own, several at once, in the agent's one workspace and sandbox;
// `agentrun codex resume` opens an earlier one.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { CODEX_VERSION, CodexPinError, cacheOf, codexToRun } from "./codex-pin.mjs";
import { attachPath, call, dial, ENDED, githubRepo, ID, noAgentHint, originOf, paneUp, REFUSED, repoAgent, startPane, WATCH_MS } from "./pane.mjs";

/** The agent `agentrun codex` starts a run of when it is given neither --agent nor --run. */
const DEFAULT_AGENT = "codex";

/** Of the person's own Codex config, what the TUI shows and sends the way they set it: how hard and in what voice the
 *  model works, and the TUI's own look and features. Never a sign-in, provider, MCP server, hook, project or permission:
 *  those are this machine's, and the session's are its own. */
const OWN_KEYS = new Set(["model_reasoning_effort", "model_reasoning_summary", "model_verbosity", "plan_mode_reasoning_effort", "personality", "hide_agent_reasoning", "show_raw_agent_reasoning", "file_opener", "disable_paste_burst"]);
const OWN_TABLES = /^\[\s*(tui|features|notice)(\s*\]|\.)/;
/** The session's own settings, last in the TUI's config so none of the person's replaces them: no sandbox or approval of
 *  Codex's own (the box is the sandbox, and no command runs here), and no update check. */
const SESSION_CONFIG = 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\ncheck_for_update_on_startup = false\n';

/** The TUI's config.toml: the kept lines of the person's (`own`, their config.toml's text, or undefined), then the
 *  session's. A top-level key is kept when OWN_KEYS has it; a table, with every line under it, when OWN_TABLES matches
 *  its header. Line by line, as Codex writes its config (one key or header a line; a multi-line value is dropped whole). */
export function tuiConfig(own) {
  const kept = [];
  let table;
  let open = false;
  for (const line of (own ?? "").split(/\r?\n/)) {
    if (open) {
      if (/^\s*(\]|""")/.test(line) || /"""\s*$/.test(line)) open = false;
      continue;
    }
    const header = /^\s*\[/.test(line) && !/^\s*\[\s*[^\]]*=/.test(line);
    if (header) {
      table = OWN_TABLES.test(line);
      if (table) kept.push("", line.trim());
      continue;
    }
    const key = /^\s*("[^"]*"|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
    if (key && (/^\[\s*$/.test(key[2]) || /^"""/.test(key[2]) && !/^""".*"""\s*$/.test(key[2]))) {
      open = true;
      continue;
    }
    if (table === undefined ? key && OWN_KEYS.has(key[1]) : table && key) kept.push(line.trim());
  }
  const top = [];
  const rest = [];
  let inTable = false;
  for (const line of kept) {
    if (line.startsWith("[")) inTable = true;
    (inTable || line === "" ? rest : top).push(line);
  }
  return [...top, SESSION_CONFIG.trimEnd(), "", "[analytics]", "enabled = false", ...rest, ""].join("\n");
}

/** The run's effort from the person's own Codex config (model_reasoning_effort): a run takes low, medium or high, so
 *  minimal goes as low and xhigh as high; none, or another word, leaves the agent's. */
export function ownEffort(own) {
  const m = /^\s*model_reasoning_effort\s*=\s*"([a-z]+)"/m.exec((own ?? "").split(/^\s*\[/m)[0]);
  return m ? ({ minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "high" })[m[1]] : undefined;
}

/** The person's Codex config.toml, or undefined when there is none or it can't be read. */
function ownConfig(env) {
  try {
    return readFileSync(join(env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"), "utf8");
  } catch {
    return undefined;
  }
}

/** The TUI's arguments: `args`, with the box's folder (/workspace) for the working folder each thread starts in, unless
 *  they name one (the TUI would send this machine's). No sandbox or approval flag is added: the session's own config has
 *  them (the box is the sandbox), and Codex refuses a thread's resume that carries one. As `codex` on this machine: with
 *  no arguments a new conversation, beside any other open in the session; `resume` opens an earlier one. */
export function tuiArgs(args) {
  const has = (...flags) => args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
  return [...(has("-C", "--cd") ? [] : ["-C", "/workspace"]), ...args];
}

/** A unix socket the TUI dials, each connection re-sent to the server's `path` with the token. */
function relay(sock, base, path, token) {
  const server = createServer((local) => {
    let head = Buffer.alloc(0);
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      local.off("data", onData);
      local.pause();
      const [, ...lines] = head.subarray(0, end).toString("latin1").split("\r\n");
      const rest = head.subarray(end + 4);
      const kept = lines.filter((line) => !/^(host|authorization|origin|cookie):/i.test(line));
      const { socket: remote, ready } = dial(base);
      remote.once(ready, () => {
        remote.write([`GET ${path} HTTP/1.1`, `Host: ${base.host}`, `Authorization: Bearer ${token}`, ...kept, "", ""].join("\r\n"));
        if (rest.length) remote.write(rest);
        remote.pipe(local);
        local.pipe(remote);
        local.resume();
      });
      const end2 = () => (local.destroy(), remote.destroy());
      remote.on("error", end2);
      local.on("error", end2);
      remote.on("close", () => local.destroy());
      local.on("close", () => remote.destroy());
    };
    local.on("data", onData);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sock, () => resolve(server));
  });
}

export const CODEX = {
  command: ["codex"],
  pathParams: [],
  summary: "EXPERIMENTAL: your own Codex TUI on a run whose agent loop and tools run in AgentRun (its tools in the run's sandbox)",
  route: "POST /agents/{agent_id}/runs (pane), GET /runs/{run_id}/attach/codex",
  help: [
    ["--agent AGENT_ID", "the agent whose pane to start, or to attach to when one is live (its computer a sandbox, its model a Responses one) (default: in a checkout whose origin is on GitHub, the agent bound to that repo, made when there is none; elsewhere AGENTRUN_CODEX_AGENT, else the agent codex)"],
    ["--run RUN_ID", "attach to a pane already started, waking it if it parked"],
    ["--task TEXT", "the run's input, as its record names it (default: \"Codex session\")"],
    ["--max-cost-usd USD", "the run's cap"],
    ["--effort LEVEL", "low, medium or high (default: model_reasoning_effort in your Codex config, else the agent's)"],
    ["--codex PATH", `the Codex CLI to run (default: CODEX_BIN, else codex on PATH when it is the session's version, ${CODEX_VERSION}, else that version's npm package, fetched once into ~/.cache/agentrun/codex/ and checked against its pinned integrity)`],
    ["-- ARGS", "passed to codex after --remote (default -C /workspace unless given). None: a new conversation, beside any other open in the session; `resume` picks an earlier one, `-- resume --last` opens the latest"],
  ],
  options: { agent: { type: "string" }, run: { type: "string" }, task: { type: "string" }, "max-cost-usd": { type: "string" }, effort: { type: "string" }, codex: { type: "string" } },
  restArgs: true,
  async run({ values, args, env, io, cli }) {
    if (values.agent !== undefined && values.run !== undefined) throw cli.fail(REFUSED, "agentrun codex takes --agent AGENT_ID (a new run) or --run RUN_ID (one already started), not both.");
    for (const [flag, value] of [["--agent", values.agent], ["--run", values.run]]) if (value !== undefined && !ID.test(value)) throw cli.fail(REFUSED, `${flag} ${value}: not an id.`);
    const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
    if (cap !== undefined && !(Number.isFinite(cap) && cap > 0)) throw cli.fail(REFUSED, `--max-cost-usd ${values["max-cost-usd"]}: dollars above 0.`);
    const effort = values.run === undefined ? values.effort ?? ownEffort(ownConfig(env)) : undefined;
    if (effort !== undefined && !["low", "medium", "high"].includes(effort)) throw cli.fail(REFUSED, `--effort ${effort}: low, medium or high.`);
    const target = cli.targetOf(values, env);
    // The TUI's Codex, before anything is asked of the server: one that cannot run starts no run.
    let program;
    try {
      program = await codexToRun({ given: values.codex, env, io });
    } catch (error) {
      if (error instanceof CodexPinError) throw cli.fail(1, `agentrun codex: ${error.message}`);
      throw error;
    }
    let runId = values.run;
    if (runId === undefined) {
      // The agent: --agent; else the one bound to this checkout's GitHub repo; else the default codex agent.
      const repo = values.agent === undefined ? githubRepo(originOf(env)) : undefined;
      const fallback = env.AGENTRUN_CODEX_AGENT || DEFAULT_AGENT;
      const agent = values.agent ?? (repo ? await repoAgent({ cli, target, io, repo, name: "codex", harness: "codex", fallback }) : fallback);
      if (!ID.test(agent)) throw cli.fail(REFUSED, `AGENTRUN_CODEX_AGENT ${agent}: not an id.`);
      const body = { input: { content: values.task ?? "Codex session" }, pane: "codex", ...(effort ? { effort } : {}), ...(cap !== undefined ? { max_cost_usd: cap } : {}) };
      // The default agent, chosen with no checkout to go by: a server without it is told how to name one.
      const missing = values.agent === undefined && !repo ? noAgentHint("codex", "AGENTRUN_CODEX_AGENT") : undefined;
      const started = await startPane({ cli, target, io, agent, body, missing });
      runId = started.runId;
      // The agent's pane already live (one pane per agent): this TUI joins its session, as --run does.
      io.stderr.write(started.existing ? `agentrun codex: joining run ${runId}, the agent's live session (\`agentrun codex resume\` opens an earlier conversation)\n` : `agentrun codex: run ${runId}\n`);
    }
    const base = new URL(target.base);
    const path = attachPath(target, runId, "codex");

    // Up when the server's route answers a handshake (the run's session handed over; the route wakes a parked pane and waits
    // for it); over when the run ended first.
    await paneUp({ cli, target, io, runId, path, name: "codex", label: "Codex session" });

    // Not under a temp folder: Codex refuses to set its helper commands up in a CODEX_HOME there, and says so on screen.
    const cache = cacheOf(env);
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(cache, "codex-"));
    const sock = join(dir, "codex.sock");
    const server = await relay(sock, base, path, target.token);
    // The TUI is a client alone: a CODEX_HOME of its own (none of this machine's config or sign-in), and no token of ours.
    const home = join(dir, "home");
    mkdirSync(home, { mode: 0o700 });
    // The TUI's config, which it sends with each thread it starts: the person's own look and effort (tuiConfig), then the
    // session's settings. In its config, not as flags: a thread's resume refuses a flag's override.
    writeFileSync(join(home, "config.toml"), tuiConfig(ownConfig(env)), { mode: 0o600 });
    const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(AGENTRUN_API_KEY|AGENTRUN_TOKEN|OPENAI_API_KEY|CODEX_API_KEY)$/.test(key)));
    // Started in an empty folder of its own, not this one: a project's .codex here is this machine's, never the session's,
    // and the TUI's @ file search reads the folder it runs in (on this machine, in remote mode too), so it finds no file
    // of this machine's.
    const work = join(dir, "workspace");
    mkdirSync(work, { mode: 0o700 });
    const codex = spawn(program, ["--remote", `unix://${sock}`, ...tuiArgs(args)], { stdio: "inherit", cwd: work, env: { ...childEnv, CODEX_HOME: env.AGENTRUN_CODEX_HOME ?? home } });
    const ignore = () => {};
    process.on("SIGINT", ignore);
    // The run's end (a stop, a cancel, its cap) ends the session: the TUI is closed, said why.
    let ended;
    const watch = setInterval(async () => {
      const read = await call(cli, target, io, "GET", `/runs/${encodeURIComponent(runId)}`).catch(() => undefined);
      if (!read?.answer || !ENDED.has(read.answer.status) || ended) return;
      ended = read.answer.status;
      codex.kill("SIGTERM");
    }, WATCH_MS);
    const code = await new Promise((resolve) => {
      codex.once("error", (error) => (io.stderr.write(`agentrun codex: ${error.code === "ENOENT" ? "no codex to run (--codex PATH, or CODEX_BIN)" : error.message}\n`), resolve(1)));
      codex.once("exit", (exit) => resolve(exit ?? 1));
    });
    clearInterval(watch);
    process.off("SIGINT", ignore);
    server.close();
    rmSync(dir, { recursive: true, force: true });
    if (ended) {
      io.stderr.write(`agentrun codex: run ${runId} ended (${ended}): its Codex session with it\n`);
      return 0;
    }
    io.stderr.write(`agentrun codex: run ${runId}'s session goes on. To attach again: agentrun codex --run ${runId}\n  To end it: agentrun runs stop ${runId}\n`);
    return code === 0 ? 0 : 1;
  },
};
