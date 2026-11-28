// `agentrun codex` (EXPERIMENTAL; the server's AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): your own Codex TUI on a run of an agent
// whose computer is a sandbox. The run holds its computer for you (hold: true) with a live Codex session of its own
// (hold_tui: "codex"): Codex's agent loop runs headless in the run on its runner, on the run's model and cap, and every
// tool call it makes runs in the run's sandbox. The TUI here is a client alone (`codex --remote`): it holds no model key and
// runs no command on this machine.
//
// The TUI reaches the session through the server's GET /v2/runs/{run_id}/attach/codex, a WebSocket on this CLI's token.
// Codex's --remote takes a ws:// address or a unix socket and sends no header of ours, so this listens on a private unix
// socket, and for each connection of the TUI's re-sends its handshake to the server with the token (the TUI never sees
// it), then pipes the bytes both ways. When the TUI exits, the run's computer is released and the run ends, unless --keep
// (then `agentrun codex --run RUN_ID` attaches again, and POST /runs/{run_id}/computer/release ends it).
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect as tcp } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { connect as tls } from "node:tls";

/** Exits: 0 the TUI ended (its run released, or kept with --keep); 1 the session never came up, or the TUI failed;
 *  2 refused (the flags). */
const REFUSED = 2;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** How long the run's session may take to come up: its computer's start and Codex fetched into it, the first time. */
const READY_MS = 10 * 60_000;
/** How often the session's handshake is tried while it comes up, and how often the run itself is read meanwhile (its
 *  phase, and whether it ended first). */
const PROBE_MS = 250;
const READ_MS = 2_000;
/** How often the run is read while the TUI is attached: its end ends the TUI, which would only try to reconnect. */
const WATCH_MS = 5_000;
const ENDED = new Set(["completed", "failed", "cancelled", "expired"]);
/** The agent `agentrun codex` starts a run of when it is given neither --agent nor --run. */
const DEFAULT_AGENT = "codex";

/** Of the person's own Codex config, what the TUI shows and sends the way they set it: how hard and in what voice the
 *  model works, and the TUI's own look and features. Never a sign-in, provider, MCP server, hook, project or permission:
 *  those are this machine's, and the session's are its own. */
const OWN_KEYS = new Set(["model_reasoning_effort", "model_reasoning_summary", "model_verbosity", "plan_mode_reasoning_effort", "personality", "hide_agent_reasoning", "show_raw_agent_reasoning", "file_opener", "disable_paste_burst"]);
const OWN_TABLES = /^\[\s*(tui|features|notice)(\s*\]|\.)/;
/** The session's own settings, last in the TUI's config so none of the person's replaces them: no sandbox or approval of
 *  Codex's own (the box is the sandbox, and no command runs here), no update check, no analytics of its own. */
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
      table = OWN_TABLES.test(line) && !/^\s*\[\s*(analytics)\b/.test(line);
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
    const done = (status) => (socket.destroy(), resolve(status));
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
 *  them (the box is the sandbox), and Codex refuses a thread's resume that carries one. `again`: an attach to a run
 *  already held, which with no arguments of its own opens the session's latest conversation where it was left
 *  (`resume --last`, which starts a new one when the session has none), as `codex resume` does on this machine. */
export function tuiArgs(args, again = false) {
  const has = (...flags) => args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
  return [...(has("-C", "--cd") ? [] : ["-C", "/workspace"]), ...(again && !args.length ? ["resume", "--last"] : args)];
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
  route: "POST /agents/{agent_id}/runs (hold, hold_tui), GET /runs/{run_id}/attach/codex, POST /runs/{run_id}/computer/release",
  help: [
    ["--agent AGENT_ID", "start a run of this agent (its computer a sandbox, its model a Responses one) and attach (default: AGENTRUN_CODEX_AGENT, else the agent codex)"],
    ["--run RUN_ID", "attach to a run already started with hold_tui: \"codex\" (kept, unless --release)"],
    ["--task TEXT", "the run's input, as its record names it (default: \"Codex session\")"],
    ["--hold-minutes N", "how long the run waits with no call before it lets its computer go (default the server's)"],
    ["--max-cost-usd USD", "the run's cap"],
    ["--effort LEVEL", "low, medium or high (default: model_reasoning_effort in your Codex config, else the agent's)"],
    ["--keep", "leave the run held when the TUI exits (a new run's default is to release it)"],
    ["--release", "release the run when the TUI exits (an attached --run's default is to keep it)"],
    ["--codex PATH", "the Codex CLI to run (default: CODEX_BIN, else codex on PATH); the session runs Codex 0.172.0"],
    ["-- ARGS", "passed to codex after --remote (default -C /workspace unless given)"],
  ],
  options: { agent: { type: "string" }, run: { type: "string" }, task: { type: "string" }, "hold-minutes": { type: "string" }, "max-cost-usd": { type: "string" }, effort: { type: "string" }, keep: { type: "boolean" }, release: { type: "boolean" }, codex: { type: "string" } },
  restArgs: true,
  async run({ values, args, env, io, cli }) {
    if (values.agent !== undefined && values.run !== undefined) throw cli.fail(REFUSED, "agentrun codex takes --agent AGENT_ID (a new run) or --run RUN_ID (one already held), not both.");
    if (values.run === undefined) values = { ...values, agent: values.agent ?? (env.AGENTRUN_CODEX_AGENT || DEFAULT_AGENT) };
    for (const [flag, value] of [["--agent", values.agent], ["--run", values.run]]) if (value !== undefined && !ID.test(value)) throw cli.fail(REFUSED, `${flag} ${value}: not an id.`);
    if (values.keep && values.release) throw cli.fail(REFUSED, "--keep and --release are each other's opposite: give one.");
    const target = cli.targetOf(values, env);
    let runId = values.run;
    if (values.agent !== undefined) {
      const minutes = values["hold-minutes"] === undefined ? undefined : Number(values["hold-minutes"]);
      if (minutes !== undefined && !Number.isSafeInteger(minutes)) throw cli.fail(REFUSED, `--hold-minutes ${values["hold-minutes"]}: a whole number of minutes.`);
      const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
      if (cap !== undefined && !(Number.isFinite(cap) && cap > 0)) throw cli.fail(REFUSED, `--max-cost-usd ${values["max-cost-usd"]}: dollars above 0.`);
      const effort = values.effort ?? ownEffort(ownConfig(env));
      if (effort !== undefined && !["low", "medium", "high"].includes(effort)) throw cli.fail(REFUSED, `--effort ${effort}: low, medium or high.`);
      const body = { input: { content: values.task ?? "Codex session" }, hold: true, hold_tui: "codex", ...(effort ? { effort } : {}), ...(minutes !== undefined ? { hold_minutes: minutes } : {}), ...(cap !== undefined ? { max_cost_usd: cap } : {}) };
      const made = await call(cli, target, io, "POST", `/agents/${encodeURIComponent(values.agent)}/runs`, body);
      if (made.refused) throw cli.fail(1, `The run was not started: ${made.refused.code}: ${made.refused.message}`);
      runId = made.answer?.run_id;
      if (typeof runId !== "string" || !ID.test(runId)) throw cli.fail(1, "The server started a run and named no run id.");
      io.stderr.write(`agentrun codex: run ${runId}\n`);
    }
    const release = values.agent !== undefined ? !values.keep : values.release === true;
    const base = new URL(target.base);
    const path = `${base.pathname.replace(/\/$/, "")}/runs/${encodeURIComponent(runId)}/attach/codex`;

    // Up when the server's route answers a handshake (the run's session handed over); over when the run ended first.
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
      const phase = typeof run.phase === "string" ? run.phase : run.computer?.held?.state ?? run.status ?? "";
      if (phase && phase !== said) io.stderr.write(`agentrun codex: ${(said = phase)}\n`);
      if (Date.now() > until) throw cli.fail(1, `Run ${runId}'s Codex session did not come up in ${READY_MS / 60_000} minutes (is hold_tui on for this server and agent?).`);
      await new Promise((resolve) => setTimeout(resolve, PROBE_MS));
    }

    // Not under a temp folder: Codex refuses to set its helper commands up in a CODEX_HOME there, and says so on screen.
    const cache = join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "agentrun");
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
    const codex = spawn(values.codex ?? env.CODEX_BIN ?? "codex", ["--remote", `unix://${sock}`, ...tuiArgs(args, values.run !== undefined)], { stdio: "inherit", cwd: work, env: { ...childEnv, CODEX_HOME: env.AGENTRUN_CODEX_HOME ?? home } });
    const ignore = () => {};
    process.on("SIGINT", ignore);
    // The run's end (a release elsewhere, the hold's lapse, a cancel) ends the session: the TUI is closed, said why.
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
    if (release) {
      const released = await call(cli, target, io, "POST", `/runs/${encodeURIComponent(runId)}/computer/release`, {});
      io.stderr.write(released.refused ? `agentrun codex: run ${runId} not released: ${released.refused.code}: ${released.refused.message}\n` : `agentrun codex: run ${runId} released\n`);
    } else {
      io.stderr.write(`agentrun codex: run ${runId} kept. To reconnect, run:\n  agentrun codex --run ${runId}\n`);
    }
    return code === 0 ? 0 : 1;
  },
};
