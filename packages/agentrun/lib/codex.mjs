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
// attaches to a run still going, and a message (the console's, `agentrun runs message`, or the next one typed in a TUI
// still open) continues one that ended.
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
import { setTimeout as sleep } from "node:timers/promises";
import { codexGaps } from "./codex-gap.mjs";
import { CODEX_VERSION, codexToRun } from "./codex-pin.mjs";
import { printable, questionOf } from "./follow.mjs";
import { CLI_USER_AGENT } from "./own.mjs";
import { PinError, cacheOf, roomIn, socketIn } from "./pin.mjs";
import { AGENT_ID, againCommand, atCap, attachPath, attachRefusal, backgroundLine, call, ctrlC, dial, endOf, endReason, END_READ_MS, endRead, goOn, ID, joinRun, leastCapOf, notYet, paneUp, PAUSED_WORDS, pausedWait, probe, QUIET, recordPace, REFUSED, refusedMessages, RUN_PAUSED, signalled, silentMsOf, spoken, startingSignals, startPaneRun, targetFlags, terminalSafe, unopened, waitingOn, WATCH_MS } from "./pane.mjs";
export { QUIET, signalled, startingSignals };

/** Run `runId`, started with a task, ended (`status`) before its session came up (a fast first turn): its answer on
 *  stdout, its status and console link, and how to go on with it. 0: the command did what it was asked, whatever the run's own end. */
export async function endedFirst({ cli, target, io, runId, status, flags, say = "agentrun codex" }) {
  const read = await call(cli, target, io, "GET", `/runs/${encodeURIComponent(runId)}`);
  const run = read.answer ?? {};
  const answer = run.result?.final_answer ?? (typeof run.result?.output === "string" ? run.result.output : undefined);
  const shown = typeof answer === "string" ? terminalSafe(answer) : "";
  if (shown) io.stdout.write(shown.endsWith("\n") ? shown : `${shown}\n`);
  const why = typeof run.error?.message === "string" && run.error.message ? `: ${printable(run.error.message)}` : "";
  const link = typeof run.console_url === "string" ? ` ${printable(run.console_url)}` : "";
  io.stderr.write(`${say}: run ${runId} ${printable(run.status ?? status)} before the TUI attached${why}.${link}${goOn(status, `${say} --run ${runId}${flags}`)}\n`);
  return 0;
}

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
const ALT_SCREEN = ["tui", "alternate_screen", '"always"'];
/** Codex asks no outside address which of its features to switch on: by default (since 0.180) it does, signed in or not. */
const NO_GATES = ["features", "statsig_gates", "false"];
/** The keys the session sets inside tables of the person's, each [table, key, value]. */
const SESSION_KEYS = [NO_GATES, ALT_SCREEN];
const heads = (table, line) => new RegExp(`^\\[\\s*${table}\\s*\\]\\s*(#.*)?$`).test(line);

/** The TUI's config.toml: the kept lines of the person's (`own`, their config.toml's text, or undefined), then the
 *  session's. A top-level key is kept when OWN_KEYS has it; a table, with every line under it, when OWN_TABLES matches
 *  its header. Line by line, as Codex writes its config (one key or header per logical line). */
export function tuiConfig(own) {
  const kept = [];
  let table;
  for (const line of configLines(own)) {
    if (/^\s*\[/.test(line)) {
      table = OWN_TABLES.test(line.trim());
      if (table) kept.push("", line.trim());
      continue;
    }
    const key = /^\s*("[^"]*"|[A-Za-z0-9_.-]+)\s*=/.exec(line);
    // The person's own value of a session's key, the key bare or quoted (the same TOML key): the session's replaces it.
    const head = table && key ? kept.findLast((k) => k.startsWith("[")) : undefined;
    if (head && SESSION_KEYS.some(([name, its]) => key[1].replace(/^"(.*)"$/, "$1") === its && heads(name, head))) continue;
    if (table === undefined ? key && OWN_KEYS.has(key[1]) : table && key) kept.push(line.trim());
  }
  const top = [];
  const rest = [];
  let inTable = false;
  for (const line of kept) {
    if (line.startsWith("[")) inTable = true;
    (inTable || line === "" ? rest : top).push(line);
  }
  // Each at the end of the person's table, or in a table of its own: a second one of the name is a config Codex refuses.
  for (const [name, key, value] of SESSION_KEYS) {
    const at = rest.findIndex((line) => heads(name, line));
    if (at < 0) {
      rest.push("", `[${name}]`, `${key} = ${value}`);
      continue;
    }
    const next = rest.findIndex((line, i) => i > at && line.startsWith("["));
    let end = next < 0 ? rest.length : next;
    while (end > at + 1 && rest[end - 1] === "") end -= 1;
    rest.splice(end, 0, `${key} = ${value}`);
  }
  return [...top, SESSION_CONFIG.trimEnd(), "", "[analytics]", "enabled = false", ...rest, ""].join("\n");
}

/** Match comments and strings whole before counting brackets or line breaks. */
const TOML_TOKENS = /#.*|"""(?:\\[\s\S]|[^\\])*?"""|'''[\s\S]*?'''|"""[\s\S]*|'''[\s\S]*|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|\[|\]|\n/g;

/** Split only outside lists. An unfinished list or string never yields a line. */
function* configLines(own) {
  const text = (own ?? "").replace(/\r\n/g, "\n") + "\n";
  let start = 0;
  let depth = 0;
  for (const { 0: token, index } of text.matchAll(TOML_TOKENS)) {
    if (token === "[") depth++;
    if (token === "]") depth--;
    if (token === "\n" && depth === 0) {
      yield text.slice(start, index);
      start = index + 1;
    }
  }
}

/** The person's own top-level setting `key`, a one-line string, in their Codex config (`own`), its key bare or quoted, or
 *  undefined. A line inside a multi-line string, a comment or a table is no setting. */
function ownSetting(own, key) {
  const setting = new RegExp(`^[ \\t]*(["']?)${key}\\1[ \\t]*=[ \\t]*(["'])([^"'\\n]+)\\2`);
  for (const line of configLines(own)) {
    if (/^\s*\[/.test(line)) break;
    const match = setting.exec(line);
    if (match) return match[3];
  }
}

/** The run's effort from the person's own Codex config (model_reasoning_effort): a run takes low, medium or high, so
 *  minimal goes as low and xhigh as high; none, or another word, leaves the agent's. */
export const ownEffort = (own) => ({ minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "high" })[ownSetting(own, "model_reasoning_effort")];

/** The model the person's own Codex config names (model), or undefined. */
export const ownModel = (own) => ownSetting(own, "model");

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

/** What a woken run's TUI is given of `args`, the first start's: the folder and the screen they asked for, then the run's
 *  conversation. A prompt is never sent twice, and a resume refuses a setting's override, which the thread has already. */
export function wakeArgs(args) {
  const end = args.indexOf("--");
  const flags = end < 0 ? args : args.slice(0, end);
  const kept = flags.flatMap((arg, i) => (arg === "-C" || arg === "--cd" ? flags.slice(i, i + 2) : /^(-C|--cd)=/.test(arg) || arg === "--no-alt-screen" ? [arg] : []));
  return [...kept, ...comeBack([])];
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

/** How long a TUI has to end after a SIGTERM or SIGHUP passed on to it, or one of this command's own, before a SIGKILL. */
const KILL_MS = 5_000;
/** How long a message typed while the run has no session waits for the server's answer. */
const POST_MS = 15_000;
/** How often it is sent, under one key, while no answer comes, and the wait between. */
const POSTS = 3;
const POST_AGAIN_MS = 1_000;
/** How long one still out when Codex is left has for its answer. */
const POST_LEFT_MS = 3_000;

/** `child` asked to end (`signal`), then made to after `killMs`: a TUI that hangs, or takes no SIGTERM, never holds this
 *  command and its folder. */
export function endChild(child, signal = "SIGTERM", killMs = KILL_MS) {
  child.kill(signal);
  setTimeout(() => child.kill("SIGKILL"), killMs).unref();
}

/** While `child`, a TUI on this terminal, runs. Ctrl-C is its own: the terminal sends SIGINT to the whole group, and this
 *  process waits. A SIGTERM or SIGHUP to this process, or to its group (a closed terminal, a dropped connection), is
 *  passed on to the TUI, with a SIGKILL after `killMs`, so this process outlives it and removes its folder once it has
 *  exited. `off()` once it has; `by`, the first signal passed on, if any. */
export function childSignals(child, killMs = KILL_MS) {
  const ignore = () => {};
  const signals = { by: undefined };
  const pass = (signal) => {
    signals.by ??= signal;
    endChild(child, signal, killMs);
  };
  process.on("SIGINT", ignore);
  process.on("SIGTERM", pass);
  process.on("SIGHUP", pass);
  signals.off = () => (process.off("SIGINT", ignore), process.off("SIGTERM", pass), process.off("SIGHUP", pass));
  return signals;
}

/** The server's close of a session for its run's end, a person's stop or cancel (serve's codex-front.ts RUN_ENDED): the
 *  TUI has nothing to attach to again, though the run may read ended only once its runner has let its sandbox go. */
const RUN_ENDED = { code: 1000, reason: "the run ended" };

/** The close codes a server refuses an attach with after its 101 (policy, or an application's 401 and 403). */
const REFUSED_CLOSES = new Set([1008, 4401, 4403]);

/** A reader of the server's side of a connection (from its 101 on) that calls `onEnd()` at a close frame for the run's
 *  end (RUN_ENDED), and `onRefused(reason, unattached)` at one refusing the attach (REFUSED_CLOSES), its reason as the
 *  server gave it, `unattached` when the close came before any message of the session's on that connection; and
 *  `onHeard()` at each message of the session's. Bytes that are not WebSocket end the reading, and nothing is said. */
export function runEndTap(onEnd, onRefused = () => {}, onHeard = () => {}, onPaused = () => {}, onPing = () => {}) {
  let heard = false;
  return textMessages(() => {}, {
    handshake: true,
    wanted: () => ((heard = true), onHeard(), false),
    lost: () => {},
    onPing: () => onPing(),
    onClose: (code, reason) => {
      if (code === RUN_ENDED.code && reason === RUN_ENDED.reason) onEnd();
      else if (code === RUN_PAUSED.code && reason === RUN_PAUSED.reason) onPaused();
      else if (REFUSED_CLOSES.has(code)) onRefused(reason, !heard);
    },
  });
}

/** The largest WebSocket message read whole. */
const TAP_MAX = 32 * 1024 * 1024;

/** The text messages of one direction of a WebSocket, however its bytes are cut: `onText` for each whole one that
 *  `wanted()` asked for as it began, `onClose(code, reason)` for a close frame, and `onPing(payload)` for a ping. After an
 *  HTTP handshake first when `handshake` (the server's side, from its 101).
 *  Binary, control and unwanted frames are passed over without being kept. A wanted message past TAP_MAX, or bytes that
 *  are not WebSocket, end the reading and call `lost()`. Never throws. */
export function textMessages(onText, { handshake = false, wanted = () => true, lost, onClose, onPing }) {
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
        if (op === 9) onPing?.(payload);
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

/** Whether a close the server sent is one the TUI is to have (the run ended or paused, the attach refused). Any other is
 *  its session going away: a gap (codex-gap.mjs). */
export const serversClose = (code, reason) => (code === RUN_PAUSED.code && reason === RUN_PAUSED.reason) || REFUSED_CLOSES.has(code);
/** Whether it is the one for the run's end. */
export const runsEnd = (code, reason) => code === RUN_ENDED.code && reason === RUN_ENDED.reason;

/** A refusal of a redial that no later dial changes: a 4xx but 404 (a session not up yet, or a run that is gone: the
 *  run's read says which), 408 and 429. */
const finalRefusal = (status) => status >= 400 && status < 500 && status !== 404 && status !== 408 && status !== 429;

/** What run `answer` (GET /runs/{id}) waits for, for the TUI of a session it has none of (codex-gap.mjs): a person's
 *  answer to its question, the message that goes on with a finished run (with `stays`, a stopped one too), or an answer
 *  given elsewhere. */
export function waitsFor(answer, stays) {
  if (answer?.status === "completed") return { words: "The run is finished. Your next message here goes on with it.", takes: { ended: "completed" } };
  if (stays && endOf(answer) === "stopped") return { words: "The run was stopped. Your next message here goes on with it.", takes: { ended: "stopped" } };
  if (answer?.status !== "input_required") return undefined;
  const { question, questions, id, asked_at: at } = questionOf(answer) ?? {};
  // The run read gives the words (including choices) and asked_at, currently no Codex item id.
  if (at) return { question: { id, text: question }, words: `The run asks: ${printable(question ?? "")} Your next message here is the answer.`, short: "Your next message here is the answer.", takes: { at, ...(questions ? { questions } : {}) } };
  const words = waitingOn(answer.pending, (tool) => printable(tool ?? "").slice(0, 100));
  return words && { words: `The run ${words}.` };
}

/** A message meant for a run that had ended, which asks or waits for something by now. */
export const NO_ANSWER = "Not sent: the run waits for something else by now, and this message would be taken as the answer.";
/** One a run still ending takes in no way yet. */
export const STILL_ENDING = "Not sent: the run is still ending. Send it again once it has ended.";
const UNSURE = "Not confirmed: no answer came, and the run may have it. Look before you send it again.";

/** Whether a refusal says as little as no answer does of whether the message is written: a fault of the server's, or the
 *  first send under its key still at work. */
const unsaid = (refused) => refused.status >= 500 || refused.status === 408 || refused.code === "idempotency_in_progress";

/** Hands text or picker answers from the TUI to a run with no session (codex-gap.mjs `post`; `takes`, waitsFor's). While no answer
 *  says whether the run has it, it is sent again under the same key, so the run has it once. Once Codex is left (`left`),
 *  the send under way has POST_LEFT_MS more, and there is no other.
 *
 *  `takes.next`, a message meant for a run that had ended, says how it may be taken (`expect_mode`), so the server never
 *  writes it as an answer: `follow_up` first; `steer` where the run is at work by then (with the message before it, say).
 *  A run still ending reads as at work while a message waits in it, and takes no steer: why is then `ending`, nothing
 *  written. A refused follow_up leaves its key free for the steer. A refused steer's is settled as never written, so the
 *  caller sends the message again under another. */
export function messagePost({ cli, target, io, runId, againMs = POST_AGAIN_MS }) {
  const unconfirmed = new Map(); // the keys of messages left not confirmed, each with the mode it was sent with last
  return async (message, { at, next }, key, left) => {
    const body = Array.isArray(message) ? { answers: message } : { content: message };
    // Sent again under its key, it is the same request: another body under one key is refused.
    let as = unconfirmed.has(key) ? unconfirmed.get(key) : next ? "follow_up" : undefined;
    const late = new AbortController();
    let timer;
    const onLeave = () => {
      timer = setTimeout(() => late.abort(), POST_LEFT_MS).unref();
    };
    const send = () => call(cli, target, io, "POST", `/runs/${encodeURIComponent(runId)}/messages`, { ...body, ...(at ? { question_asked_at: at } : {}), ...(as ? { expect_mode: as } : {}) }, { headers: { "idempotency-key": key }, signal: AbortSignal.any([late.signal, AbortSignal.timeout(POST_MS)]) }).catch(() => ({}));
    left?.addEventListener("abort", onLeave, { once: true });
    try {
      for (let n = 1; ; n++) {
        const { answer, refused } = await send();
        if (answer) return undefined;
        if (as && refused?.details?.reason === "mode_not_expected") {
          const { mode } = refused.details;
          unconfirmed.delete(key);
          if (mode === "answer") return { words: NO_ANSWER, moved: true };
          if (as === "steer" || left?.aborted) return { words: STILL_ENDING, ending: true };
          if (mode === "steer") {
            as = mode;
            n = 0;
            continue;
          }
        }
        // A temporary refusal cannot settle an earlier send. Give the terminal back at once for a named wait.
        const again = unconfirmed.has(key);
        const later = (n === 1 || again) && refused?.code !== "idempotency_in_progress" ? notYet(refused) : undefined;
        if (later && again) return { words: `${UNSURE} The server can't take it yet: wait about ${later.about} first.`, unsure: true };
        if (later) return { words: `Not sent: ${printable(refused.message).slice(0, 300)} Send it again in about ${later.about}.` };
        if (refused && !unsaid(refused) && !(refused.status === 429 && (n > 1 || again))) return { words: `Not sent: ${printable(refused.message).slice(0, 300)}` };
        if (n < POSTS) await sleep(againMs, undefined, { signal: left }).catch(() => {});
        if (n === POSTS || left?.aborted) return unconfirmed.set(key, as), { words: UNSURE, unsure: true };
      }
    } finally {
      left?.removeEventListener("abort", onLeave);
      clearTimeout(timer);
    }
  };
}

/** One dial of run `runId`'s session while it is away (codex-gap.mjs): "up", "away", what the run waits for (waitsFor), or
 *  "over", the TUI then closed through `onRefused(words)`, or `onEnd(run)` with the read of a run that waits at its cap or ended for good.
 *  `stays()`: whether the TUI stays at a stopped run (codexGaps). */
function sessionDial({ cli, target, io, runId, path, onRefused, onEnd, stays }) {
  const base = new URL(target.base);
  return async (signal) => {
    const { status, message } = await probe(base, path, target.token, signal, { refusal: finalRefusal });
    if (signal.aborted || status === 101) return "up";
    if (finalRefusal(status)) return onRefused(attachRefusal(status, message), false), "over";
    const read = await call(cli, target, io, "GET", `/runs/${encodeURIComponent(runId)}`, undefined, { signal: AbortSignal.any([signal, AbortSignal.timeout(WATCH_MS)]) }).catch(() => undefined);
    if (read?.refused && [401, 403, 404, 410].includes(read.refused.status)) return onRefused(read.refused.status === 404 ? `Run ${runId} was not found.` : read.refused.message, false), "over";
    // Paused at its cap, it has no session until the cap is raised: said, never waited out.
    if (atCap(read?.answer, runId, "")) return onEnd(read.answer), "over";
    const waits = waitsFor(read?.answer, stays());
    if (waits) return waits;
    return endOf(read?.answer) ? (onEnd(read.answer), "over") : "away";
  };
}

/** A unix socket the TUI dials, each connection re-sent to the server's `path` with the token. What the server sends is
 *  read for the run's end (runEndTap: `onEnd`), never changed. While the run's session is away the TUI's connection is
 *  held (codex-gap.mjs `gaps`). */
function relay(sock, base, path, token, onEnd, onRefused, onHeard, onPaused, gaps, silentMs) {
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
      const kept = lines.filter((line) => !/^(host|authorization|origin|cookie|user-agent):/i.test(line));
      // The TUI gone first: no connection is made for it.
      const gone = new AbortController();
      local.on("error", () => local.destroy());
      local.once("close", () => gone.abort());
      dial(base, gone.signal).then((remote) => {
        if (local.destroyed) return void remote.destroy();
        const link = gaps.link(local, remote);
        remote.on("error", () => remote.destroy());
        remote.on("close", () => link.dropped());
        local.on("close", () => link.gone());
        remote.write([`GET ${path} HTTP/1.1`, `Host: ${base.host}`, `Authorization: Bearer ${token}`, `User-Agent: ${CLI_USER_AGENT}`, ...kept, "", ""].join("\r\n"));
        if (rest.length) remote.write(rest);
        // Bytes from the server alone (our own writes say nothing of the line). Once it has pinged, silence for `silentMs` (a
        // sleep's clock jump counts) is a lost line: destroyed, which is the drop of any other (link.dropped, redialed).
        let heard = Date.now();
        let pinged = false;
        remote.on("data", () => (heard = Date.now()));
        remote.on("data", runEndTap(onEnd, onRefused, onHeard, onPaused, () => (pinged = true)));
        // Not read because the TUI reads slowly (codex-gap.mjs pass pauses `remote` till the TUI drains): the line is not quiet.
        const watch = setInterval(() => (remote.isPaused() ? (heard = Date.now()) : pinged && Date.now() - heard >= silentMs && remote.destroy()), Math.max(1, silentMs / 4)).unref();
        remote.once("close", () => clearInterval(watch));
        remote.on("data", link.fromServer);
        local.on("data", link.fromClient);
        local.resume();
      }, () => local.destroy());
    };
    local.on("data", onData);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sock, () => resolve(server));
  });
}

/** Dollars as `$0.50`, with as many places as the figure needs. */
const dollars = (usd) => (Number(usd.toFixed(2)) === usd ? usd.toFixed(2) : String(usd));

/** A start refused for its cap, in the flag's words, from the refusal (call's `refused`): the server's sentence about
 *  `max_cost_usd` with --max-cost-usd for the field, and the least amount it names apart (`details.least_usd`). Undefined
 *  for a refusal that is not about the cap. */
export function capRefusalWords({ message, fields, details }) {
  const field = Array.isArray(fields) ? fields.find((one) => one?.field === "max_cost_usd") : undefined;
  const least = Number.isFinite(details?.least_usd) ? details.least_usd : undefined;
  if (!field && least === undefined && !/\bmax_cost_usd\b/.test(message)) return undefined;
  const said = spoken(field?.message ?? message).replace(/\bmax_cost_usd\b/g, "--max-cost-usd").replace(/[.!?]?$/, (end) => end || ".");
  if (least !== undefined) return `${said} Set --max-cost-usd ${dollars(least)} or more.`;
  return said.includes("--max-cost-usd") ? said : `${said} The cap is set with --max-cost-usd.`;
}

export const CODEX = {
  command: ["codex"],
  pathParams: [],
  summary: "Your own Codex TUI on a new run whose agent loop and tools run in AgentRun (its tools in the run's sandbox)",
  route: "POST /agents/{agent_id}/runs, GET /runs/{run_id}/attach/codex",
  help: [
    ["--agent AGENT_ID", "the agent to start a run of, on Codex's harness (its computer a sandbox, its model a Responses one) (default: in a checkout whose origin is on GitHub, the agent bound to that repo, made when there is none; elsewhere AGENTRUN_CODEX_AGENT, else the agent codex; on AgentRun cloud, AGENTRUN_CODEX_AGENT, else the codex agent made for you in the workspace (one each member, keyed by your key), on the model your Codex config names when the server offers it, made when there is none; teammates in the workspace can run it like any agent)"],
    ["--run RUN_ID", "attach to a run on Codex's harness at its conversation; one that ended goes on with your next message, asked for here"],
    ["--continue", "attach to the run last open in this folder, as --run does"],
    ["--task TEXT", "the run's first message, its first turn (default: none: the run waits for the TUI's first message); with --run or --continue, its next one"],
    ["--max-cost-usd USD", "the run's cap; the server has a least cap"],
    ["--effort LEVEL", "low, medium or high (default: model_reasoning_effort in your Codex config, else the agent's)"],
    ["--codex PATH", `the Codex CLI to run (default: CODEX_BIN, else codex on PATH when it is the session's version, ${CODEX_VERSION}, else that version's npm package, fetched once into ~/.cache/agentrun/codex/ and checked against its pinned integrity)`],
    ["-- ARGS", "passed to codex after --remote (default -C /workspace unless given). None: the run's conversation (`resume --last`)"],
  ],
  options: { agent: { type: "string" }, run: { type: "string" }, continue: { type: "boolean" }, task: { type: "string" }, "max-cost-usd": { type: "string" }, effort: { type: "string" }, codex: { type: "string" } },
  restArgs: true,
  async run({ values, args, plain, env, io, cli }) {
    if (values.agent !== undefined && values.run !== undefined) throw cli.fail(REFUSED, "agentrun codex takes --agent AGENT_ID (a new run) or --run RUN_ID (one already started), not both.");
    for (const [flag, value, form] of [["--agent", values.agent, AGENT_ID], ["--run", values.run, ID]]) if (value !== undefined && !form.test(value)) throw cli.fail(REFUSED, `${flag} ${value}: not an id.`);
    const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
    if (cap !== undefined && !(Number.isFinite(cap) && cap > 0)) throw cli.fail(REFUSED, `--max-cost-usd ${values["max-cost-usd"]}: dollars above 0.`);
    if (values.effort !== undefined && !["low", "medium", "high"].includes(values.effort)) throw cli.fail(REFUSED, `--effort ${values.effort}: low, medium or high.`);
    const effort = values.run === undefined && !values.continue ? values.effort ?? ownEffort(ownConfig(env)) : undefined;
    const target = cli.targetOf(values, env);
    // What cannot work is refused before anything is fetched or a run is made.
    const newRun = values.run === undefined && !values.continue;
    const flags = targetFlags(values);
    // A new run's Codex would list that run alone to resume or fork. After `--`, the word is the person's own to pass.
    if (newRun && plain > 0 && ["resume", "fork"].includes(args[0])) throw cli.fail(REFUSED, `agentrun codex: ${args[0]} would start a new run whose list holds only that run, so no run was started; to go back to a run use \`agentrun codex --run RUN_ID${flags}\` (\`agentrun runs list${flags}\` lists yours).`);
    if (!(io.stdin?.isTTY && io.stdout?.isTTY)) {
      const without = newRun
        ? `so no run was started; without one, start a run with \`agentrun runs start ${values.agent ?? "AGENT_ID"}${cap === undefined ? "" : ` --max-cost-usd ${cap}`}${values.effort === undefined ? "" : ` --effort ${values.effort}`} --body '{"input":{"content":"TASK"}}'${flags}\``
        : `so no run was started and nothing was sent; without one, send the run a message with \`agentrun runs message ${values.run ?? "RUN_ID"} --content TEXT${flags}\``;
      throw cli.fail(REFUSED, `agentrun codex: a terminal is needed (stdin and stdout), ${without}.`);
    }
    try {
      roomIn(cacheOf(env), "XDG_CACHE_HOME");
    } catch (error) {
      if (error instanceof PinError) throw cli.fail(1, `agentrun codex: ${error.message}`);
      throw error;
    }
    // The TUI's Codex, before a run is made or sent anything: one that cannot run starts no run.
    let program;
    const fetchCodex = async () => {
      try {
        program = await codexToRun({ given: values.codex, env, io });
      } catch (error) {
        if (error instanceof PinError) throw cli.fail(1, `agentrun codex: ${error.message}`);
        throw error;
      }
    };
    // A new run's is fetched once the server has said what it can of the start: its least cap here, then its agent
    // (startPaneRun's beforeStart).
    if (!newRun) await fetchCodex();
    else if (cap !== undefined) {
      const least = await leastCapOf({ cli, target, io });
      if (least !== undefined && cap < least) throw cli.fail(REFUSED, `agentrun codex: --max-cost-usd ${values["max-cost-usd"]} is below this server's least cap of $${dollars(least)}, so no run was started.`);
    }
    const { capLine, sent } = await joinRun({ cli, target, io, env, name: "codex", values, cap, kept: [["--effort", values.effort, "effort"]] });
    let runId = values.run;
    // The agent the start resolved, and the cancel/signal handle for a run this command made (undefined for --run or existing).
    let agent;
    let ownRun;
    let starting;
    if (runId === undefined) ({ runId, agent, ownRun, starting } = await startPaneRun({ cli, target, io, values, env, name: "codex", harness: "codex", label: "Codex", variable: "AGENTRUN_CODEX_AGENT", model: ownModel(ownConfig(env)), extra: effort ? { effort } : {}, beforeStart: fetchCodex, refusedWords: capRefusalWords }));
    const base = new URL(target.base);
    const path = attachPath(target, runId, "codex");

    // Up when the server's route answers a handshake (the run's session handed over; the route waits for it); over when the
    // run ended first.
    // A run this command started with a task that answered and ended before its session came up: its answer (else its
    // status) and its link, and how to go on with it. Any other end before the session is the command's failure.
    let over;
    const pace = recordPace();
    await paneUp({ cli, target, io, env, joined: values.run !== undefined, sent, runId, path, pace, name: "codex", label: "Codex session", flags: targetFlags(values), ...(ownRun ? { refused: () => ownRun() } : {}), ...(values.task !== undefined ? { ended: (status) => void (over = status) } : {}) });
    if (over !== undefined) return await endedFirst({ cli, target, io, runId, status: over, flags: targetFlags(values) });

    // Not under a temp folder: Codex refuses to set its helper commands up in a CODEX_HOME there, and says so on screen.
    const cache = cacheOf(env);
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(cache, "codex-"));
    const socket = socketIn(dir, "codex.sock");
    const sock = socket.path;
    const remove = () => (rmSync(dir, { recursive: true, force: true }), socket.remove());
    starting?.also(remove);
    // The run's end (a stop, a cancel, its cap) ends the session: the TUI is closed, said why. At the server's close for it
    // (RUN_ENDED), at once, its status read after; or at a read of the run that finds it ended, or that finds it waiting at
    // its cap (`run`, that read).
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
    // The run paused with nothing to do: the TUI is closed, and started again in this terminal once it is woken.
    let pause = () => {};
    const onRefused = (reason, unattached) => {
      if (refusedWith === undefined) refusedUnattached = unattached && !heardOnce;
      refusedWith ??= reason;
      refuse();
    };
    const finished = async () => {
      const read = await endRead(async (signal) => (await readRun(signal))?.answer, true).catch(() => undefined);
      const over = endOf(read);
      // One its host paused at its question asks it still. With a message of the TUI's to go on with it, a stopped run
      // stays too, and one whose end is not read yet.
      if (over === "completed" || questionOf(read)?.pause || (gaps.stays() && (over === "stopped" || (over === undefined && !atCap(read, runId, ""))))) return true;
      return end(undefined, read), false;
    };
    const gaps = codexGaps({
      dialSession: sessionDial({ cli, target, io, runId, path, onRefused, onEnd: (run) => end(undefined, run), stays: () => gaps.stays() }),
      post: messagePost({ cli, target, io, runId }),
      over: serversClose,
      // At the run's end a TUI with its conversation stays where the run is finished, for its next message; any other end, or
      // one that is never written, closes it.
      atEnd: (code, reason) => (runsEnd(code, reason) ? finished() : undefined),
    });
    const server = await relay(sock, base, path, target.token, () => gaps.holds() || end(), onRefused, () => void (heardOnce = true), () => pause(), gaps, silentMsOf(env));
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
    const readRun = (signal) => call(cli, target, io, "GET", `/runs/${encodeURIComponent(runId)}`, undefined, signal ? { signal } : {}).catch(() => undefined);
    let room, terminal, signals, code, signal, paused;
    // What the run did not take, said in the TUI once it can draw a line, else as this command ends.
    const refused = refusedMessages();
    let unsaid = [];
    const sayLeft = (answer) => [...unsaid, ...refused(answer)].forEach((line) => io.stderr.write(`${line}\n`));
    // The signal that ended a paused run's wait (Ctrl-C among them).
    let left;
    for (let again = false; ; again = true) {
      const asked = again ? wakeArgs(args) : args;
      // A gap the TUI before this one was closed in is not this one's to be told of.
      gaps.fresh();
      room = leaveRoom(io.stdout, asked, sock, env.AGENTRUN_CODEX_HOME !== undefined);
      // The terminal as Codex found it, put back when a signal ends Codex (it puts back nothing itself).
      terminal = keptTerminal(io.stdout);
      // Stopped while it started (a cancel still out): no Codex, and the stop removes the folder and ends the command.
      if (starting && !starting.go()) return await starting.stopping;
      const codex = spawn(program, ["--remote", `unix://${sock}`, ...tuiArgs(comeBack(asked))], { stdio: "inherit", cwd: work, env: { ...childEnv, CODEX_HOME: env.AGENTRUN_CODEX_HOME ?? home } });
      signals = childSignals(codex);
      starting?.off();
      paused = false;
      end = (status, run) => {
        if (ended) return;
        ended = { status, run };
        endChild(codex);
      };
      refuse = () => endChild(codex);
      pause = () => {
        if (paused || ended) return;
        paused = true;
        endChild(codex);
      };
      // Refused before Codex was started: it is closed at once.
      if (refusedWith !== undefined) refuse();
      // Each watching read has WATCH_MS, and any still out when Codex exits is dropped: a server gone quiet never holds
      // the shell.
      const reads = new AbortController();
      const look = async (first) => {
        if (!pace.due(first)) return;
        const read = await pace.read(() => readRun(AbortSignal.any([reads.signal, AbortSignal.timeout(WATCH_MS)])));
        unsaid.push(...refused(read?.answer));
        const over = endOf(read?.answer);
        // At its end the TUI goes with the run: said after.
        if (!over) unsaid = unsaid.filter((line) => !gaps.say(line));
        if (over && !(over === "completed" ? gaps.holds() : over === "stopped" && gaps.stays())) end(over, read.answer);
        // Paused while this terminal was not connected to hear it (a laptop asleep): as at the server's close for it.
        else if (first !== true && read?.answer?.idle_paused === true) pause();
      };
      // The first read, at once, is what later ones are compared with. A run just woken may still read as paused in it.
      void look(true);
      const watch = setInterval(() => void look(), WATCH_MS);
      ({ code, signal } = await new Promise((resolve) => {
        codex.once("error", (error) => (io.stderr.write(`agentrun codex: ${error.code === "ENOENT" ? "no codex to run (--codex PATH, or CODEX_BIN)" : error.message}\n`), resolve({ code: 1 })));
        codex.once("exit", (exit, by) => resolve({ code: exit ?? 1, signal: by }));
      }));
      clearInterval(watch);
      reads.abort();
      // Codex gave up on a lost connection before a watching read came: a run paused meanwhile is told as one.
      if (!paused && code !== 0 && !signals.by && !ended && refusedWith === undefined) paused = (await readRun(AbortSignal.timeout(END_READ_MS)))?.answer?.idle_paused === true;
      // Left with a message on its way: settled before anything is said of the run, and said if the run may not have it.
      const typed = signals.by ? undefined : await gaps.left();
      if (typed) unsaid.push(`agentrun codex: your last message: ${printable(typed)}`);
      // Left while the run was finished, or stopped: told as ended.
      if (gaps.waits()?.ended) ended ??= { status: gaps.waits().ended };
      if (!paused || signals.by || ended || refusedWith !== undefined) {
        signals.off();
        break;
      }
      terminal?.restore();
      io.stderr.write(`agentrun codex: run ${runId} is ${PAUSED_WORDS}\n  Press Enter to wake it, or Ctrl-C to leave it paused.\n`);
      const waiting = pausedWait({ read: async () => (await readRun(AbortSignal.timeout(WATCH_MS)))?.answer });
      // Off once the wait's own are in place: a signal that met no handler between would leave the folder behind.
      signals.off();
      const next = await waiting;
      if (next.over) ended = { status: next.over, run: next.run };
      if (next.left) left = next.left;
      if (!next.wake) break;
      // Stopped while it wakes: the relay and the folder go, and the run is left as it is.
      starting = startingSignals((by) => by !== "SIGHUP" && io.stderr.write(`agentrun codex: to attach again: ${againCommand("agentrun codex", values, runId, agent)}\n`));
      starting.also(() => server.close());
      starting.also(remove);
      try {
        await paneUp({ cli, target, io, runId, path, pace, name: "codex", label: "Codex session", patient: true, ended: (status, run) => void (ended = { status, run }) });
      } catch (error) {
        // Not attached again (access lost, the run gone, no answer): the relay closed, or it holds the shell after the error.
        starting.off();
        server.close();
        remove();
        throw error;
      }
      if (ended) {
        starting.off();
        break;
      }
    }
    server.close();
    remove();
    // Stopped by a signal passed on: nothing more said. A hung-up terminal (SIGHUP) takes nothing at all.
    if (signals.by) {
      if (signal && signals.by !== "SIGHUP") terminal?.restore();
      return signalled(signals.by);
    }
    if (signal && !paused) terminal?.restore();
    // Ended by itself with nobody having seen the run (no terminal to draw on, another version); a Ctrl-C is the person's own.
    if (code !== 0 && !ctrlC(signal ?? code) && !heardOnce && !paused && !ended && refusedWith === undefined) {
      io.stderr.write(`agentrun codex: ${unopened("Codex", signal ?? code, io)}\n`);
      await (ownRun ? ownRun("its terminal never started") : io.stderr.write(`  To attach again: ${againCommand("agentrun codex", values, runId, agent)}\n`));
      return 1;
    }
    if (left) {
      if (left !== "SIGHUP") sayLeft();
      if (left !== "SIGHUP") io.stderr.write(`agentrun codex: run ${runId} stays paused; a message wakes it. To attach again: ${againCommand("agentrun codex", values, runId, agent)}\n`);
      return signalled(left);
    }
    if (refusedWith !== undefined) {
      if (refusedUnattached) await ownRun?.();
      sayLeft();
      if (capLine) io.stderr.write(`${capLine}\n`);
      io.stderr.write(`agentrun codex: ${printable(refusedWith).slice(0, 300) || "Attaching a terminal to this run was refused."}\n`);
      return 1;
    }
    if (ended) {
      // Ended at the server's close: its status once the run reads ended, else the end alone. That read is for the words
      // only, given END_READ_MS: a server slow to answer (one restarting) never holds the shell.
      const read = ended.status ? undefined : (ended.run ?? (await endRead(async (signal) => (await readRun(signal))?.answer, true)));
      const status = ended.status ?? endOf(read);
      sayLeft(read);
      if (capLine) io.stderr.write(`${capLine}\n`);
      // Stopped at its cap, it waits there: its session is closed as at a run's end.
      const waits = atCap(read, runId, targetFlags(values));
      if (waits) {
        io.stderr.write(`agentrun codex: run ${runId} ${waits}\n  To attach again: ${againCommand("agentrun codex", values, runId, agent)}\n`);
        return 1;
      }
      io.stderr.write(`agentrun codex: run ${runId} ended${status ? ` (${status})` : ""}: its Codex session with it${endReason(ended.run ?? read)}${goOn(status, againCommand("agentrun codex", values, runId, agent))}\n`);
      return 0;
    }
    // A plain exit: the summary Codex printed under the cursor names this machine's socket and a command that dies with
    // this CLI; this line replaces it. Anything else (an error, a run that ended) leaves what Codex said.
    if (code === 0) room?.wipe();
    sayLeft();
    // Said before Codex drew its screen, which hid it: said again, now the TUI is gone.
    if (capLine) io.stderr.write(`${capLine}\n`);
    const back = againCommand("agentrun codex", values, runId, agent);
    io.stderr.write(`agentrun codex: run ${runId} keeps its conversation, so you can continue with ${back}\n  ${backgroundLine(runId, values)}\n`);
    return code === 0 ? 0 : 1;
  },
};
