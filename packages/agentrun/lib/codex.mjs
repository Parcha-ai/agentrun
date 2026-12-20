// `agentrun codex`: your own Codex TUI on a run of an agent on Codex's harness whose computer is a sandbox. Codex's agent
// loop runs in the run on its runner, on the run's model and cap, and its tools run in the run's sandbox. The TUI here
// is a client alone (`codex --remote`): it holds no model key and runs no command on this machine.
//
// One run is one session: the TUI, the console and MCP are its clients, on one conversation. Each start is a new run (a
// regular run, its input this command's --task, else none: its first turn is the TUI's first message), and a second
// terminal is a second run. The TUI reaches the run's session through the server's GET /v2/runs/{run_id}/attach/codex,
// a WebSocket on this CLI's token. Codex's --remote takes a ws:// address or a unix socket and sends no header of ours,
// so this listens on a private unix socket, and for each connection of the TUI's re-sends its handshake to the server
// with the token (the TUI never sees it), then pipes the bytes both ways. The run holds between turns while a client is
// attached and a short while after the last one leaves, then ends as any run does; `agentrun codex --run RUN_ID`
// attaches to a run still going, and a message (the console's, `agentrun runs message`) continues one that ended.
//
// The agent is the project: run in a checkout whose origin is on GitHub, it runs the agent bound to that repo (its
// `repo`, owner/name), and makes one when there is none. The run keeps one Codex thread: the TUI opens it (Codex's
// `resume --last`) and a new conversation is a new run.
//
// AgentRun cloud (its capabilities' `hosted`) binds no agent to a repo and scopes agent ids to the workspace: there, with
// no --agent, the command runs AGENTRUN_CODEX_AGENT, else the codex agent made for the caller, one each member of the
// workspace (a teammate's plain start never lands on it, though they can name it as any agent), made once (pane.mjs ownAgent).
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { CODEX_VERSION, CodexPinError, cacheOf, codexToRun } from "./codex-pin.mjs";
import { printable } from "./follow.mjs";
import { AGENT_ID, againCommand, attachPath, call, cancelUnattached, checkCodexAgent, dial, endOf, githubRepo, hostedCapabilities, ID, noAgentHint, originOf, ownAgent, paneUp, REFUSED, repoAgent, sayCapKept, startPane, targetFlags, WATCH_MS } from "./pane.mjs";

/** `text` with no terminal control in it: escape sequences (CSI, OSC, DCS and the rest) and every C0 and C1 control but a
 *  line break and a tab, so a run's answer printed to a terminal can't move its cursor, retitle it, or write its clipboard. */
const terminalSafe = (text) =>
  text
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, "")
    .replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|$)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[\s\S]?/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

/** Run `runId`, started with a task, ended (`status`) before its Codex session came up (a fast first turn): its answer on
 *  stdout, its status and console link, and how to go on with it: a message opens it again (an ended run has no session
 *  for `--run` to attach to). 0: the command did what it was asked, whatever the run's own end. */
async function endedFirst({ cli, target, io, runId, status, flags }) {
  const read = await call(cli, target, io, "GET", `/runs/${encodeURIComponent(runId)}`);
  const run = read.answer ?? {};
  const answer = run.result?.final_answer ?? (typeof run.result?.output === "string" ? run.result.output : undefined);
  const shown = typeof answer === "string" ? terminalSafe(answer) : "";
  if (shown) io.stdout.write(shown.endsWith("\n") ? shown : `${shown}\n`);
  const why = typeof run.error?.message === "string" && run.error.message ? `: ${printable(run.error.message)}` : "";
  const link = typeof run.console_url === "string" ? ` ${printable(run.console_url)}` : "";
  io.stderr.write(`agentrun codex: run ${runId} ${printable(run.status ?? status)} before the TUI attached${why}.${link}\n  To continue it: agentrun runs message ${runId} --content TEXT${flags}, or the console\n`);
  return 0;
}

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
/** Codex on its own (alternate) screen, whatever the person's [tui] says: the CLI wipes the exit summary Codex prints
 *  after leaving it (leaveRoom), which holds a command that dies with this CLI. Drawn inline, there would be no line
 *  between the TUI's transcript and the summary. */
const ALT_SCREEN = 'alternate_screen = "always"';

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
    // The person's alternate_screen, bare or quoted (the same TOML key): ALT_SCREEN replaces it.
    if (table && key && key[1].replace(/^"(.*)"$/, "$1") === "alternate_screen" && /^\[\s*tui\s*\]/.test(kept.findLast((k) => k.startsWith("[")))) continue;
    if (table === undefined ? key && OWN_KEYS.has(key[1]) : table && key) kept.push(line.trim());
  }
  const top = [];
  const rest = [];
  let inTable = false;
  for (const line of kept) {
    if (line.startsWith("[")) inTable = true;
    (inTable || line === "" ? rest : top).push(line);
  }
  // ALT_SCREEN at the end of the person's [tui] table, or in a [tui] of its own: a second [tui] is a config Codex refuses.
  const tui = rest.findIndex((line) => /^\[\s*tui\s*\]\s*(#.*)?$/.test(line));
  if (tui < 0) rest.push("", "[tui]", ALT_SCREEN);
  else {
    const next = rest.findIndex((line, i) => i > tui && line.startsWith("["));
    let end = next < 0 ? rest.length : next;
    while (end > tui + 1 && rest[end - 1] === "") end -= 1;
    rest.splice(end, 0, ALT_SCREEN);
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

/** What Codex is given after --remote, before tuiArgs: `args` as given; none, the run's one conversation (`resume
 *  --last`), which the session answers with its thread, a new run's too: a new conversation is a new run. */
export function comeBack(args) {
  return args.length === 0 ? ["resume", "--last"] : args;
}

/** The TUI's arguments: `args`, with the box's folder (/workspace) for the working folder each thread starts in, unless
 *  they name one (the TUI would send this machine's). No sandbox or approval flag is added: the session's own config has
 *  them (the box is the sandbox), and Codex refuses a thread's resume that carries one. As `codex` on this machine: with
 *  no arguments a new conversation, beside any other open in the session; `resume` opens an earlier one. */
export function tuiArgs(args) {
  const has = (...flags) => args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
  return [...(has("-C", "--cd") ? [] : ["-C", "/workspace"]), ...args];
}

/** Rows Codex's exit summary takes at `columns`, at most, when attached through `sock` (codex-rs exit_summary.rs): the
 *  disconnect line, "To reconnect, run:", its resume command, the stop line with its agents command, token usage. Each
 *  wraps at the terminal's width; a thread id is 36 characters, a key's label and the token counts are given room. */
export function summaryRows(sock, columns) {
  const remote = `codex --remote unix://${sock}`.length + 2;
  const lines = [58, 18, 2 + remote + 8 + 36, 27 + remote + 7 + 32 + 24, 140];
  return lines.reduce((rows, length) => rows + Math.ceil(length / Math.max(columns, 1)), 0);
}

/** Room under the cursor for what Codex prints once it leaves its screen, on a terminal (`out` a TTY) where Codex draws on
 *  its own screen (no --no-alt-screen, and the TUI's config is the CLI's: no `ownHome`): `rows` blank rows (the summary's, bounded by the terminal's height), the cursor
 *  back at their top and saved there (DECSC). Codex enters its screen from that cursor and is put back on it as it
 *  leaves. `wipe()` returns there and erases down (DECRC, ED): the summary, with nothing above it. A summary longer than
 *  the room scrolls the screen, and the rows wiped are then its last ones: what the terminal showed before is kept
 *  either way. Undefined where there is no such room to keep. */
export function leaveRoom(out, args, sock, ownHome) {
  // A Codex home of the person's own (AGENTRUN_CODEX_HOME) has its own config, not ALT_SCREEN: Codex may draw inline.
  if (out?.isTTY !== true || args.includes("--no-alt-screen") || ownHome) return undefined;
  const rows = Math.min(summaryRows(sock, out.columns || 80), Math.max((out.rows || 24) - 2, 0));
  if (rows < 1) return undefined;
  out.write(`${"\n".repeat(rows)}\x1b[${rows}A\x1b7`);
  return { wipe: () => out.write("\x1b8\x1b[J") };
}

/** What a Codex a signal ended leaves on the terminal, undone: Codex 0.172 puts nothing back on SIGTERM, SIGHUP or SIGINT.
 *  Its keyboard flags popped on its own screen (each screen keeps its own), that screen left, any flags pushed before it
 *  popped, the cursor shown, mouse, focus and bracketed paste reports off, colors reset. */
const SCREEN_BACK = "\x1b[<u\x1b[?1049l\x1b[<u\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[0m";

/** The terminal as the TUI found it, where stdin is one: its tty mode (`stty -g`). `restore()` after a Codex a signal ended:
 *  the mode back (Codex leaves it raw, which runs each later line into the next) and SCREEN_BACK written to `out`.
 *  Undefined off a terminal. `run`: spawnSync, or a stand-in. */
export function keptTerminal(out, stdin = process.stdin, run = spawnSync) {
  if (stdin?.isTTY !== true) return undefined;
  const read = run("stty", ["-g"], { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8" });
  const mode = read?.status === 0 ? String(read.stdout).trim() : "";
  return {
    restore() {
      if (mode) run("stty", [mode], { stdio: ["inherit", "ignore", "ignore"] });
      out.write(SCREEN_BACK);
    },
  };
}

/** How long the CLI reads a run the server closed the session of for its end, for its status's words alone. */
const END_READ_MS = 2_000;

/** The server's close of a session for its run's end, a person's stop or cancel (serve's codex-front.ts RUN_ENDED): the
 *  TUI has nothing to attach to again, though the run may read ended only once its runner has let its sandbox go. */
const RUN_ENDED = { code: 1000, reason: "the run ended" };

/** The close codes a server refuses an attach with after its 101 (policy, or an application's 401 and 403). */
const REFUSED_CLOSES = new Set([1008, 4401, 4403]);

/** A reader of the server's side of a connection (from its 101 on) that calls `onEnd()` at a close frame for the run's
 *  end (RUN_ENDED), and `onRefused(reason, unattached)` at one refusing the attach (REFUSED_CLOSES), its reason as the
 *  server gave it, `unattached` when the close came before any message of the session's on that connection; and
 *  `onHeard()` at each message of the session's. Bytes that are not WebSocket end the reading, and nothing is said. */
export function runEndTap(onEnd, onRefused = () => {}, onHeard = () => {}) {
  let heard = false;
  return textMessages(() => {}, {
    handshake: true,
    wanted: () => ((heard = true), onHeard(), false),
    lost: () => {},
    onClose: (code, reason) => {
      if (code === RUN_ENDED.code && reason === RUN_ENDED.reason) onEnd();
      else if (REFUSED_CLOSES.has(code)) onRefused(reason, !heard);
    },
  });
}

/** The largest WebSocket message read whole. */
const TAP_MAX = 32 * 1024 * 1024;

/** The text messages of one direction of a WebSocket, however its bytes are cut: `onText` for each whole one that
 *  `wanted()` asked for as it began, and `onClose(code, reason)` for a close frame. After an HTTP handshake first when
 *  `handshake` (the server's side, from its 101).
 *  Binary, control and unwanted frames are passed over without being kept. A wanted message past TAP_MAX, or bytes that
 *  are not WebSocket, end the reading and call `lost()`. Never throws. */
function textMessages(onText, { handshake = false, wanted = () => true, lost, onClose }) {
  let list = [];
  let have = 0;
  let need = 0;
  let head = handshake;
  let drop = 0;
  let parts = [];
  let size = 0;
  let text = false;
  let dead = false;
  const die = () => ((dead = true), (list = []), (parts = []), lost());
  return (chunk) => {
    if (dead) return;
    try {
      if (drop > 0) {
        const n = Math.min(drop, chunk.length);
        drop -= n;
        chunk = chunk.subarray(n);
      }
      // Kept as a list until a frame is whole: one copy per frame, however many chunks it came in.
      list.push(chunk);
      have += chunk.length;
      if (have < need) return;
      let buf = list.length === 1 ? list[0] : Buffer.concat(list, have);
      list = [];
      have = 0;
      need = 0;
      const wait = (n) => ((list = [buf]), (have = buf.length), (need = n));
      if (head) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return buf.length > 65536 ? die() : wait(0);
        buf = buf.subarray(end + 4);
        head = false;
      }
      for (;;) {
        if (buf.length < 2) return wait(2);
        const fin = (buf[0] & 0x80) !== 0;
        const op = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let length = buf[1] & 0x7f;
        let at = 2;
        if (length === 126) {
          if (buf.length < 4) return wait(4);
          length = buf.readUInt16BE(2);
          at = 4;
        } else if (length === 127) {
          if (buf.length < 10) return wait(10);
          const big = buf.readBigUInt64BE(2);
          if (big > BigInt(Number.MAX_SAFE_INTEGER)) return die();
          length = Number(big);
          at = 10;
        }
        const keyAt = at;
        if (masked) at += 4;
        if (buf.length < at) return wait(at);
        // A text or binary frame begins a message; a continuation (op 0) goes on with one; op 8 and up are control frames.
        if (op === 1 || op === 2) (parts = []), (size = 0), (text = op === 1 && wanted());
        if (op < 8 && (!text || size + length > TAP_MAX)) {
          if (text) return die();
          // Not read: passed over without being kept.
          const n = Math.min(buf.length - at, length);
          drop = length - n;
          buf = buf.subarray(at + n);
          if (drop > 0) return;
          continue;
        }
        if (buf.length < at + length) return wait(at + length);
        const key = masked ? buf.subarray(keyAt, keyAt + 4) : undefined;
        let payload = buf.subarray(at, at + length);
        buf = buf.subarray(at + length);
        if (key && op <= 8) payload = Buffer.from(payload.map((byte, i) => byte ^ key[i & 3]));
        if (op === 8 && onClose) onClose(payload.length >= 2 ? payload.readUInt16BE(0) : 1005, payload.subarray(2).toString("utf8"));
        if (op >= 8) continue;
        parts.push(payload);
        size += payload.length;
        if (fin) {
          const whole = Buffer.concat(parts);
          (parts = []), (size = 0), (text = false);
          onText(whole.toString("utf8"));
        }
      }
    } catch {
      die();
    }
  };
}

/** A unix socket the TUI dials, each connection re-sent to the server's `path` with the token. What the server sends is
 *  read for the run's end (runEndTap: `onEnd`), never changed. */
function relay(sock, base, path, token, onEnd, onRefused, onHeard) {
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
        remote.on("data", runEndTap(onEnd, onRefused, onHeard));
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
  summary: "Your own Codex TUI on a new run whose agent loop and tools run in AgentRun (its tools in the run's sandbox)",
  route: "POST /agents/{agent_id}/runs, GET /runs/{run_id}/attach/codex",
  help: [
    ["--agent AGENT_ID", "the agent to start a run of, on Codex's harness (its computer a sandbox, its model a Responses one) (default: in a checkout whose origin is on GitHub, the agent bound to that repo, made when there is none; elsewhere AGENTRUN_CODEX_AGENT, else the agent codex; on AgentRun cloud, AGENTRUN_CODEX_AGENT, else the codex agent made for you in the workspace (one each member, keyed by your key), made when there is none; teammates in the workspace can run it like any agent)"],
    ["--run RUN_ID", "attach to a run on Codex's harness that is still going, at its conversation"],
    ["--task TEXT", "the run's first message, its first turn (default: none: the run waits for the TUI's first message)"],
    ["--max-cost-usd USD", "the run's cap"],
    ["--effort LEVEL", "low, medium or high (default: model_reasoning_effort in your Codex config, else the agent's)"],
    ["--codex PATH", `the Codex CLI to run (default: CODEX_BIN, else codex on PATH when it is the session's version, ${CODEX_VERSION}, else that version's npm package, fetched once into ~/.cache/agentrun/codex/ and checked against its pinned integrity)`],
    ["-- ARGS", "passed to codex after --remote (default -C /workspace unless given). None: the run's conversation (`resume --last`)"],
  ],
  options: { agent: { type: "string" }, run: { type: "string" }, task: { type: "string" }, "max-cost-usd": { type: "string" }, effort: { type: "string" }, codex: { type: "string" } },
  restArgs: true,
  async run({ values, args, env, io, cli }) {
    if (values.agent !== undefined && values.run !== undefined) throw cli.fail(REFUSED, "agentrun codex takes --agent AGENT_ID (a new run) or --run RUN_ID (one already started), not both.");
    for (const [flag, value, form] of [["--agent", values.agent, AGENT_ID], ["--run", values.run, ID]]) if (value !== undefined && !form.test(value)) throw cli.fail(REFUSED, `${flag} ${value}: not an id.`);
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
    // --task is a new run's first message: a run already started is sent none.
    if (values.run !== undefined && values.task !== undefined) io.stderr.write("agentrun codex: --task is not sent with --run: send it with agentrun runs message RUN_ID --content TEXT\n");
    // The agent the start resolved.
    let agent;
    // Whether this command made the run: a run it joined (one the server answered with as existing) is not its own.
    let made = false;
    if (runId === undefined) {
      // The agent: --agent; else the one bound to this checkout's GitHub repo; else the default codex agent. On AgentRun
      // cloud, which binds no repo and scopes ids to the workspace: AGENTRUN_CODEX_AGENT, else the caller's own.
      const repo = values.agent === undefined ? githubRepo(originOf(env)) : undefined;
      const fallback = env.AGENTRUN_CODEX_AGENT || DEFAULT_AGENT;
      const hosted = values.agent === undefined && (repo || !env.AGENTRUN_CODEX_AGENT) ? await hostedCapabilities({ cli, target, io }) : undefined;
      agent = values.agent ?? (hosted ? env.AGENTRUN_CODEX_AGENT || (await ownAgent({ cli, target, io, name: "codex", harness: "codex", label: "Codex", capabilities: hosted, flags: targetFlags(values) })) : repo ? await repoAgent({ cli, target, io, repo, name: "codex", harness: "codex", fallback }) : fallback);
      if (!AGENT_ID.test(agent)) throw cli.fail(REFUSED, `AGENTRUN_CODEX_AGENT ${agent}: not an id.`);
      // The default agent, chosen with no checkout to go by: a server without it is told how to name one.
      const missing = values.agent === undefined && !repo && !hosted ? noAgentHint("codex", "AGENTRUN_CODEX_AGENT") : undefined;
      // Every agent but the repo's (which repoAgent checked from the list it read) is read before any run, the caller's own
      // on AgentRun cloud too, and refused in words unless it runs Codex's harness in a sandbox, where the TUI's commands
      // run. A read that fails refuses: no run starts unchecked.
      const repoChecked = values.agent === undefined && !hosted && Boolean(repo);
      if (!repoChecked) await checkCodexAgent({ cli, target, io, say: "agentrun codex", agent, missing });
      // A regular run, a new one at each start: its input the task, else none (its first turn the TUI's first message, which
      // the run waits for). A run with a task may answer and end before the TUI attaches: said below, never an error.
      // The repo's agent's run names the checkout's repository (launch.repo): a GitHub URL in the task never picks another.
      const body = { input: { content: values.task ?? "" }, ...(repoChecked ? { repo } : {}), ...(effort ? { effort } : {}), ...(cap !== undefined ? { max_cost_usd: cap } : {}) };
      const started = await startPane({ cli, target, io, say: "agentrun codex", agent, body, missing });
      runId = started.runId;
      made = !started.existing;
      io.stderr.write(`agentrun codex: run ${runId}\n`);
    }
    // A run this command did not start keeps the cap it has: a --max-cost-usd given is said not applied.
    const capLine = values.run !== undefined ? await sayCapKept({ cli, target, io, say: "agentrun codex", runId, cap }) : undefined;
    const base = new URL(target.base);
    const path = attachPath(target, runId, "codex");

    // Up when the server's route answers a handshake (the run's session handed over; the route waits for it); over when the
    // run ended first.
    // A run this command started with a task that answered and ended before its session came up: its answer (else its
    // status) and its link, and how to go on with it. Any other end before the session is the command's failure.
    let over;
    // A refused attach leaves no run of this command's going, billed with nobody there: one it started is cancelled while it
    // holds no work but what this command gave it, its task's message if it had one (cancelUnattached counts its
    // messages first). A task that says nothing (spaces, a byte-order mark) is no message: the server takes it as no input.
    // A run named with --run is the person's own, never cancelled here.
    const ownRun = made ? () => cancelUnattached({ cli, target, io, say: "agentrun codex", runId, ownMessages: values.task?.replace(/\uFEFF/g, "").trim() ? 1 : 0 }) : undefined;
    await paneUp({ cli, target, io, runId, path, name: "codex", label: "Codex session", ...(ownRun ? { refused: ownRun } : {}), ...(values.task !== undefined && values.run === undefined ? { ended: (status) => void (over = status) } : {}) });
    if (over !== undefined) return await endedFirst({ cli, target, io, runId, status: over, flags: targetFlags(values) });

    // Not under a temp folder: Codex refuses to set its helper commands up in a CODEX_HOME there, and says so on screen.
    const cache = cacheOf(env);
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(cache, "codex-"));
    const sock = join(dir, "codex.sock");
    // The run's end (a stop, a cancel, its cap) ends the session: the TUI is closed, said why. At the server's close for it
    // (RUN_ENDED), at once, its status read after; or at a read of the run that finds it ended.
    let ended;
    let end = () => {};
    // A refusal the server closes the TUI's socket with (its reason): the TUI is closed, never left to attach again, and
    // the refusal is said once it is gone, ahead of anything else (a run that ends meanwhile among them).
    let refusedWith;
    // Refused before the session sent the TUI anything on any connection of this command's (never attached): only then is
    // the run this command made cancelled. A close later in a session (its access lost, a recheck the server could not
    // answer), on that connection or on a reconnect after it, leaves the run as it is.
    let refusedUnattached = false;
    // Whether this command has heard a message of the session's, on any connection: once it has, the TUI was attached.
    let heardOnce = false;
    let refuse = () => {};
    const server = await relay(sock, base, path, target.token, () => end(), (reason, unattached) => {
      if (refusedWith === undefined) refusedUnattached = unattached && !heardOnce;
      refusedWith ??= reason;
      refuse();
    }, () => void (heardOnce = true));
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
    const room = leaveRoom(io.stdout, args, sock, env.AGENTRUN_CODEX_HOME !== undefined);
    // The terminal as Codex found it, put back when a signal ends Codex (it puts back nothing itself).
    const terminal = keptTerminal(io.stdout);
    const codex = spawn(program, ["--remote", `unix://${sock}`, ...tuiArgs(comeBack(args))], { stdio: "inherit", cwd: work, env: { ...childEnv, CODEX_HOME: env.AGENTRUN_CODEX_HOME ?? home } });
    const ignore = () => {};
    process.on("SIGINT", ignore);
    end = (status) => {
      if (ended) return;
      ended = { status };
      codex.kill("SIGTERM");
    };
    refuse = () => void codex.kill("SIGTERM");
    // Refused before Codex was started: it is closed at once.
    if (refusedWith !== undefined) refuse();
    const readRun = (signal) => call(cli, target, io, "GET", `/runs/${encodeURIComponent(runId)}`, undefined, signal ? { signal } : {}).catch(() => undefined);
    const watch = setInterval(async () => {
      const read = await readRun();
      const over = endOf(read?.answer);
      if (over) end(over);
    }, WATCH_MS);
    const { code, signal } = await new Promise((resolve) => {
      codex.once("error", (error) => (io.stderr.write(`agentrun codex: ${error.code === "ENOENT" ? "no codex to run (--codex PATH, or CODEX_BIN)" : error.message}\n`), resolve({ code: 1 })));
      codex.once("exit", (exit, by) => resolve({ code: exit ?? 1, signal: by }));
    });
    clearInterval(watch);
    process.off("SIGINT", ignore);
    server.close();
    rmSync(dir, { recursive: true, force: true });
    if (signal) terminal?.restore();
    if (refusedWith !== undefined) {
      if (refusedUnattached) await ownRun?.();
      if (capLine) io.stderr.write(`${capLine}\n`);
      io.stderr.write(`agentrun codex: ${printable(refusedWith).slice(0, 300) || "Attaching a terminal to this run was refused."}\n`);
      return 1;
    }
    if (ended) {
      // Ended at the server's close: its status once the run reads ended, else the end alone. That read is for the words
      // only, given END_READ_MS: a server slow to answer (one restarting) never holds the shell.
      const status = ended.status ?? endOf((await readRun(AbortSignal.timeout(END_READ_MS)))?.answer);
      if (capLine) io.stderr.write(`${capLine}\n`);
      io.stderr.write(`agentrun codex: run ${runId} ended${status ? ` (${status})` : ""}: its Codex session with it\n`);
      return 0;
    }
    // A plain exit: the summary Codex printed under the cursor names this machine's socket and a command that dies with
    // this CLI; this line replaces it. Anything else (an error, a run that ended) leaves what Codex said.
    if (code === 0) room?.wipe();
    // Said before Codex drew its screen, which hid it: said again, now the TUI is gone.
    if (capLine) io.stderr.write(`${capLine}\n`);
    const back = againCommand("agentrun codex", values, runId, agent);
    io.stderr.write(`agentrun codex: run ${runId} holds a short while for a client, then ends; its conversation is kept. To attach again meanwhile: ${back}\n  To continue it later: agentrun runs message ${runId} --content TEXT, or the console\n`);
    return code === 0 ? 0 : 1;
  },
};
