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
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect as tcp } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { connect as tls } from "node:tls";
import { CODEX_VERSION, CodexPinError, cacheOf, codexToRun } from "./codex-pin.mjs";

/** Exits: 0 the TUI ended (the session goes on); 1 the session never came up, or the TUI failed; 2 refused (the flags). */
const REFUSED = 2;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** How long the run's session may take to come up: the run's claim, or its wake from parked. */
const READY_MS = 10 * 60_000;
/** How often the session's handshake is tried while it comes up, and how often the run itself is read meanwhile (its
 *  phase, and whether it ended first). */
const PROBE_MS = 250;
const READ_MS = 2_000;
/** How often the run is read while the TUI is attached: its end ends the TUI, which would only try to reconnect. */
const WATCH_MS = 5_000;
const ENDED = new Set(["completed", "failed", "cancelled", "expired"]);
/** A client's WebSocket close: final, masked (a zero mask), status 1000. */
const CLOSE_FRAME = Buffer.from([0x88, 0x82, 0, 0, 0, 0, 0x03, 0xe8]);
/** The agent `agentrun codex` starts a run of when it is given neither --agent nor --run. */
const DEFAULT_AGENT = "codex";

/** How many ids an agent made for a repo tries, each taken one passed over. */
const ID_TRIES = 20;
/** The provider of the sandbox an agent made for a repo runs on when the default codex agent names none. */
const SANDBOX_PROVIDER = "e2b";

/** owner/name of a GitHub remote's address: https (with a user or token, never kept), ssh:// or git://, or scp-like
 *  `git@github.com:owner/name`, with or without `.git`. Undefined for any other host, path or form. */
export function githubRepo(remote) {
  const given = typeof remote === "string" ? remote.trim() : "";
  let host;
  let path;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(given)) {
    if (!URL.canParse(given)) return undefined;
    const url = new URL(given);
    if (!/^(https?|ssh|git|git\+ssh|ssh\+git):$/.test(url.protocol)) return undefined;
    [host, path] = [url.hostname, url.pathname];
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(given);
    if (!scp) return undefined;
    [host, path] = [scp[1], scp[2]];
  }
  if (host.toLowerCase() !== "github.com") return undefined;
  const named = /^\/?([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(path);
  if (!named || /^\.{1,2}$/.test(named[2])) return undefined;
  return `${named[1]}/${named[2]}`;
}

/** The id an agent made for `repo` takes: the repo's name in the letters an id takes both here (--agent) and on the
 *  server (a letter or digit first), at most 90 of them; the first of it, it-2, it-3... not in `taken`. */
export function agentIdOf(repo, taken) {
  const stem = repo.split("/")[1].replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "").slice(0, 90).replace(/[^A-Za-z0-9]+$/, "") || "repo";
  for (let n = 1; ; n++) {
    const id = n === 1 ? stem : `${stem}-${n}`;
    if (!taken.has(id)) return id;
  }
}

/** The address of the origin of the checkout this command runs in, or undefined (no checkout, no origin, no git). */
function originOf(env) {
  try {
    return execFileSync("git", ["remote", "get-url", "origin"], { env: { ...env, GIT_TERMINAL_PROMPT: "0" }, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

/** Every agent the server lists (not archived), page by page. */
async function agentsOf(cli, target, io) {
  const all = [];
  let cursor;
  for (let pages = 0; pages < 1000; pages++) {
    const listed = await call(cli, target, io, "GET", `/agents?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (listed.refused) throw cli.fail(1, `The agents were not listed: ${listed.refused.code}: ${listed.refused.message}`);
    all.push(...(Array.isArray(listed.answer?.agents) ? listed.answer.agents : []));
    cursor = listed.answer?.next_cursor;
    if (typeof cursor !== "string" || !cursor) break;
  }
  return all;
}

/** The agents bound to `repo` (their definition's `repo`, as GitHub names compare: in any case), oldest first: the list
 *  is newest first. */
const boundTo = (agents, repo) => agents.filter((agent) => typeof agent?.definition?.repo === "string" && agent.definition.repo.toLowerCase() === repo.toLowerCase() && typeof agent.agent_id === "string").reverse();

/** The agent `repo` is: the first made of those bound to it, else one made now. A new one runs Codex on a sandbox with the
 *  repo bound (the pane checks it out in its workspace), on the default codex agent's computer and model when that agent
 *  is there and its computer is a sandbox (a pane needs both), else an E2B sandbox and the server's model. Its id is the
 *  repo's name, made unique (agentIdOf); an id taken meanwhile (by an archived agent, or another `agentrun codex` in the
 *  same checkout) reads the list again, which may now hold the repo's agent, before the next is tried. */
async function repoAgent(cli, target, io, repo, env) {
  for (let tries = 0, taken = new Set(); tries < ID_TRIES; tries++) {
    const agents = await agentsOf(cli, target, io);
    const [bound, ...others] = boundTo(agents, repo);
    if (bound) {
      io.stderr.write(`agentrun codex: agent ${bound.agent_id}, bound to ${repo}${others.length ? ` (also bound to it: ${others.map((agent) => agent.agent_id).join(", ")}; --agent picks another)` : ""}\n`);
      return bound.agent_id;
    }
    for (const agent of agents) if (typeof agent?.agent_id === "string") taken.add(agent.agent_id);
    const id = agentIdOf(repo, taken);
    const fallback = agents.find((agent) => agent?.agent_id === (env.AGENTRUN_CODEX_AGENT || DEFAULT_AGENT))?.definition;
    const computer = fallback?.computer?.kind === "sandbox" ? fallback.computer : { kind: "sandbox", provider: SANDBOX_PROVIDER };
    const definition = { id, name: repo, instructions: `You work on the GitHub repository ${repo}, checked out in /workspace.`, harness: "codex", computer, ...(typeof fallback?.model === "string" ? { model: fallback.model } : {}), repo };
    const made = await call(cli, target, io, "POST", "/agents", { definition });
    if (made.refused?.code === "agent_exists") {
      taken.add(id);
      continue;
    }
    if (made.refused) throw cli.fail(1, `No agent was made for ${repo}: ${made.refused.code}: ${made.refused.message} Name one with --agent AGENT_ID.`);
    io.stderr.write(`agentrun codex: made agent ${id} for ${repo}\n`);
    return id;
  }
  throw cli.fail(1, `No agent was made for ${repo}: ${ID_TRIES} ids were taken. Name one with --agent AGENT_ID.`);
}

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

const parsed = (bytes) => {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
};

async function call(cli, target, io, method, path, value) {
  let said;
  const client = {
    ...cli.clientOf(target, io),
    refused: (response, bytes) => {
      const answer = parsed(bytes);
      said = { status: response.status, code: answer?.error?.code ?? `http_${response.status}`, message: answer?.error?.message ?? `HTTP ${response.status}` };
      return 1;
    },
  };
  const { bytes, code } = await cli.request(client, { method, path, headers: {}, ...(value === undefined ? {} : { body: Buffer.from(JSON.stringify(value)), type: "application/json" }) });
  return code !== undefined ? { refused: said } : { answer: parsed(bytes) };
}

/** The server's socket for `base` (http or https). */
function dial(base) {
  const secure = base.protocol === "https:";
  const port = Number(base.port || (secure ? 443 : 80));
  const socket = secure ? tls({ host: base.hostname, port, servername: base.hostname }) : tcp({ host: base.hostname, port });
  return { socket, ready: secure ? "secureConnect" : "connect" };
}

/** The status the server's attach route answers a handshake with now: 101 once the run's session is up, 404 before. */
function probe(base, path, token) {
  return new Promise((resolve) => {
    const { socket, ready } = dial(base);
    let settled = false;
    // A session's handshake answered is closed as a WebSocket closes (a masked close, 1000), so the session reads a close
    // and not a reset; anything after it (the session's own close) ends the socket.
    const done = (status) => {
      if (settled) return void socket.destroy();
      settled = true;
      if (status === 101) socket.end(CLOSE_FRAME);
      else socket.destroy();
      resolve(status);
    };
    socket.setTimeout(15_000, () => done(0));
    socket.once("error", () => done(0));
    socket.once(ready, () => {
      socket.write([`GET ${path} HTTP/1.1`, `Host: ${base.host}`, `Authorization: Bearer ${token}`, "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64")}`, "Sec-WebSocket-Version: 13", "", ""].join("\r\n"));
    });
    let head = "";
    socket.on("data", (chunk) => {
      head += chunk.toString("latin1");
      const line = /^HTTP\/1\.1 (\d{3})/.exec(head);
      if (line) done(Number(line[1]));
    });
  });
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
    let again = values.run !== undefined;
    if (runId === undefined) {
      // The agent: --agent; else the one bound to this checkout's GitHub repo; else the default codex agent.
      const repo = values.agent === undefined ? githubRepo(originOf(env)) : undefined;
      const agent = values.agent ?? (repo ? await repoAgent(cli, target, io, repo, env) : env.AGENTRUN_CODEX_AGENT || DEFAULT_AGENT);
      if (!ID.test(agent)) throw cli.fail(REFUSED, `AGENTRUN_CODEX_AGENT ${agent}: not an id.`);
      const body = { input: { content: values.task ?? "Codex session" }, pane: "codex", ...(effort ? { effort } : {}), ...(cap !== undefined ? { max_cost_usd: cap } : {}) };
      const made = await call(cli, target, io, "POST", `/agents/${encodeURIComponent(agent)}/runs`, body);
      if (made.refused) throw cli.fail(1, `The run was not started: ${made.refused.code}: ${made.refused.message}`);
      runId = made.answer?.run_id;
      if (typeof runId !== "string" || !ID.test(runId)) throw cli.fail(1, "The server started a run and named no run id.");
      // The agent's pane already live (one pane per agent): this TUI joins its session, as --run does.
      again = made.answer?.existing === true;
      io.stderr.write(again ? `agentrun codex: joining run ${runId}, the agent's live session (\`agentrun codex resume\` opens an earlier conversation)\n` : `agentrun codex: run ${runId}\n`);
    }
    const base = new URL(target.base);
    const path = `${base.pathname.replace(/\/$/, "")}/runs/${encodeURIComponent(runId)}/attach/codex`;

    // Up when the server's route answers a handshake (the run's session handed over; the route wakes a parked pane and waits
    // for it); over when the run ended first.
    const until = Date.now() + READY_MS;
    let said = "";
    let readAt = 0;
    for (;;) {
      const status = await probe(base, path, target.token);
      if (status === 101) break;
      if (status === 401) throw cli.fail(1, "The server refused this CLI's token for the run's session.");
      if (Date.now() - readAt < READ_MS) {
        await new Promise((resolve) => setTimeout(resolve, PROBE_MS));
        continue;
      }
      readAt = Date.now();
      const read = await call(cli, target, io, "GET", `/runs/${encodeURIComponent(runId)}`);
      if (read.refused) throw cli.fail(1, `GET /runs/${runId}: ${read.refused.code}: ${read.refused.message}`);
      const run = read.answer ?? {};
      if (ENDED.has(run.status)) throw cli.fail(1, `Run ${runId} ended (${run.status}) before its Codex session came up.`);
      const phase = typeof run.phase === "string" ? run.phase : run.status ?? "";
      if (phase && phase !== said) io.stderr.write(`agentrun codex: ${(said = phase)}\n`);
      if (Date.now() > until) throw cli.fail(1, `Run ${runId}'s Codex session did not come up in ${READY_MS / 60_000} minutes (is the pane experiment on for this server?).`);
      await new Promise((resolve) => setTimeout(resolve, PROBE_MS));
    }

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
