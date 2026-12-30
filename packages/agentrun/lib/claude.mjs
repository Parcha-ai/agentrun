// `agentrun claude`: the stock Claude Code TUI, pinned and unmodified, as a client of one regular run of an agent on the
// claude-agent harness. The run's loop and tools run in AgentRun, on the run's model and cap; each turn typed here goes
// through the run's door. The TUI runs as `claude --cloud <session>` against claude-shim.mjs, which answers its session
// service on this machine from one WebSocket to the server's GET /v2/runs/{run_id}/attach/claude, opened here with this
// CLI's token (the TUI never holds it).
//
// One run is one conversation. Each start is a new run (its input --task, else none: its first turn is the TUI's first
// message), `--run RUN_ID` attaches to one still going, and a new conversation is a new run. The run holds between turns
// while a client is attached and a short while after the last one leaves, then ends as any run does; a message (the
// console's, `agentrun runs message`) continues one that ended. The agent is chosen as `agentrun codex` chooses its own
// (pane.mjs startPaneRun), on the claude-agent harness.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { claudeLaunch, startClaudeShim } from "./claude-shim.mjs";
import { childSignals, endedFirst, keptTerminal, textMessages } from "./codex.mjs";
import { printable } from "./follow.mjs";
import { AGENT_ID, againCommand, attachPath, attachRefusal, atCap, backgroundLine, call, CLOSE_MS, ctrlC, endOf, endReason, GOES_ON, goOn, ID, joinRun, notYet, paneUp, personMessage, probe, QUIET, recordPace, REFUSED, signalled, silentMsOf, startPaneRun, targetFlags, unopened, waitingOn, WATCH_MS, WATCH_READ_MS, wokenOf } from "./pane.mjs";
import { PinError, cacheOf, pinnedPackage, programToRun, roomIn } from "./pin.mjs";

/** The Agent SDK release the claude-agent harness pins (its versions.ts CLAUDE_AGENT_SDK_VERSION), whose platform packages
 *  hold the Claude Code CLI it bundles, CLAUDE_VERSION (its CLAUDE_CODE_VERSION). A test holds the three equal. */
export const CLAUDE_SDK_VERSION = "0.3.358";
export const CLAUDE_VERSION = "2.1.358";
/** Each platform package's npm integrity at CLAUDE_SDK_VERSION (`@anthropic-ai/claude-agent-sdk-<platform>`, the lockfile's). */
export const CLAUDE_INTEGRITY = Object.freeze({
  "linux-x64": "sha512-bZfCx2UTYBeCTNt/gPRSK+GnlHvqzbtgl0JYMsrWOh5cV71doO4Gg/cC4Qzf3cv+Jzj7Hjg5H4IG/3juMfnGXA==",
  "linux-arm64": "sha512-QsDHgSqk7X3BJf5Vuk3qsPPb1LrvL2U3efaSw3fhiFeIB+XZLW+UbVLf3Yn1NiYLw9IAKuDnAtAKi0VjtBqb/g==",
  "darwin-x64": "sha512-JL6Bu3evsZkuwRsW8B7wLTwZ9Qr2jFcdIqNeT1SDavEIc2Da03N8h9FXgo9Z4igahTg5P90REJ1jjCYbCE5Hew==",
  "darwin-arm64": "sha512-JotRkabD+AyB/ZzADR04TVPAj03CNllYsBbtYiGaPXOHEsY2w/3PVGeeuIaTu14/FPSUwk/ZnqMleAxKaotJ7Q==",
});
/** Where the pinned CLI for `platform` is kept: the package's one file, `package/claude`. */
const pinnedDir = (env, platform) => join(cacheOf(env), "claude", `${CLAUDE_VERSION}-${platform}`);

/** The pinned Claude Code for `platform`, fetched once and checked (pin.mjs pinnedPackage). Throws PinError. */
export async function pinnedClaude({ env, io, platform = `${process.platform}-${process.arch}`, integrity = CLAUDE_INTEGRITY, get = fetch }) {
  if (!integrity[platform]) throw new PinError(`no pinned Claude Code ${CLAUDE_VERSION} for this machine (${platform}): give one with --claude PATH or CLAUDE_BIN`);
  const name = `claude-agent-sdk-${platform}`;
  return pinnedPackage({ env, io, say: "agentrun claude", label: `Claude Code ${CLAUDE_VERSION}`, platform, path: `/@anthropic-ai/${name}/-/${name}-${CLAUDE_SDK_VERSION}.tgz`, dir: pinnedDir(env, platform), inside: join("package", "claude"), pin: integrity[platform], size: "about 110 MB", get });
}

/** The Claude Code to run as the TUI (pin.mjs programToRun): --claude, else CLAUDE_BIN, else the cached pinned one, else
 *  `claude` on PATH when it says CLAUDE_VERSION, else the pinned one (pinnedClaude). */
export async function claudeToRun({ given, env, io, platform = `${process.platform}-${process.arch}`, get = fetch }) {
  const cached = CLAUDE_INTEGRITY[platform] ? join(pinnedDir(env, platform), "package", "claude") : undefined;
  return programToRun({ given, env, io, name: "claude", variable: "CLAUDE_BIN", version: CLAUDE_VERSION, peer: "the run's harness", platform, cached, pinned: () => pinnedClaude({ env, io, platform, get }) });
}

/** The model a plain `claude` of this person's starts on, as Claude Code reads it: ANTHROPIC_MODEL, else `model` in their
 *  user settings; for none, or `default`, ANTHROPIC_DEFAULT_MODEL. Those settings' `env` goes over the shell's. Its
 *  long-context mark (`[1m]`) is off. */
export function ownModel(env) {
  const named = (value) => {
    const id = typeof value === "string" ? value.replace(/\[1m\]$/i, "").trim() : "";
    return id && id !== "default" ? id : undefined;
  };
  let settings;
  try {
    settings = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json"), "utf8"));
  } catch {
    // No settings, or none that read: none named.
  }
  const over = { ...env, ...settings?.env };
  return named(over.ANTHROPIC_MODEL || settings?.model) ?? named(over.ANTHROPIC_DEFAULT_MODEL);
}

/** How many times attachOf tries a passing failure before the run's first socket, and the first wait between tries
 *  (doubled at each, to ATTACH_WAIT_MS at most). */
const ATTACH_TRIES = 4;
const ATTACH_BACKOFF_MS = 1_000;
const ATTACH_WAIT_MS = 5_000;

/** A client's WebSocket frame: final, masked. */
function frameOf(op, payload) {
  const mask = randomBytes(4);
  const n = payload.length;
  const size = n < 126 ? [0x80 | n] : n < 65536 ? [0xfe, n >> 8, n & 0xff] : [0xff, ...Buffer.from(BigInt(n).toString(16).padStart(16, "0"), "hex")];
  return Buffer.concat([Buffer.from([0x80 | op, ...size]), mask, payload.map((byte, i) => byte ^ mask[i & 3])]);
}

/** The run's socket on `socket`, past its 101 (`rest`, what came after it), as the shim reads one: `send`, `close`,
 *  `readyState`, and `data` (bytes came), `message`, `ping` and `close` events. Text messages in (codex.mjs textMessages),
 *  each ping answered, a close answered; text out. Read from the next turn, once the shim listens. Its `close()` ends the
 *  connection within CLOSE_MS, whatever the server does, so a server gone quiet never holds the CLI's exit. */
function socketOf(socket, rest) {
  const ws = new EventTarget();
  const fire = (type, fields) => ws.dispatchEvent(Object.assign(new Event(type), fields));
  let why = { code: 1006, reason: "" };
  const shut = () => {
    if (ws.readyState === 1) socket.write(frameOf(8, Buffer.from([0x03, 0xe8])));
    ws.readyState = 2;
    socket.end();
    setTimeout(() => socket.destroy(), CLOSE_MS).unref();
  };
  ws.readyState = 1;
  ws.send = (text) => void (ws.readyState === 1 && socket.write(frameOf(1, Buffer.from(text))));
  ws.close = () => void (ws.readyState === 1 && shut());
  const read = textMessages((data) => fire("message", { data }), { lost: () => socket.destroy(), onClose: (code, reason) => ((why = { code, reason }), shut()), onPing: (payload) => (socket.write(frameOf(10, payload)), fire("ping", {})) });
  socket.on("error", () => {}).once("close", () => ((ws.readyState = 3), fire("close", why)));
  socket.pause();
  setImmediate(() => (read(rest), socket.on("data", (chunk) => (fire("data", {}), read(chunk))).resume()));
  return ws;
}

/** A refusal of the run's socket, said in the server's words: a 4xx but 408 and 429, which pass. */
export const refusal = (status) => status >= 400 && status < 500 && status !== 408 && status !== 429;

/** The shim's `attach` (startClaudeShim) for the route at `path`: the run's WebSocket, its handshake pane.mjs probe's
 *  with this CLI's token in its header (the TUI never sees it), the socket kept. A refusal (a 4xx but 408 and 429) throws
 *  at once, in the server's words (attachRefusal); a passing failure (no connection, a 5xx, no answer in time) is tried
 *  again, `backoffMs`, then twice that, apart: `tries` times in all before the first socket, then throws; after one, for as
 *  long as the TUI is open (a network gone for a minute, a laptop asleep). The shim takes a throw as final. */
export function attachOf(target, path, { tries = ATTACH_TRIES, backoffMs = ATTACH_BACKOFF_MS, signal } = {}) {
  const base = new URL(target.base);
  let attached = false;
  return async ({ wake = false } = {}) => {
    for (let n = 1; ; n++) {
      // `signal`, once the TUI has exited: no try left out, and no wait between, to hold the command.
      if (signal?.aborted) throw new Error("the TUI has exited.");
      const { status, message, socket, rest } = await probe(base, path, target.token, signal, { refusal, keep: true, wake });
      if (socket) return (attached = true), socketOf(socket, rest);
      if (refusal(status)) throw Object.assign(new Error(attachRefusal(status, message)), { status });
      if (!attached && n >= tries) throw new Error(`the server did not take the run's connection after ${tries} tries${status ? ` (its last answer HTTP ${status})` : ""}.`);
      await sleep(Math.min(backoffMs * 2 ** (n - 1), Math.max(backoffMs, ATTACH_WAIT_MS)), undefined, signal ? { signal } : {}).catch(() => {});
    }
  };
}

/** Whether a close of the run's socket refused the terminal: attaching again would be refused too. A failed redial
 *  (`error`) is not one. */
export const refusedClose = ({ code, error }) => !error && [1008, 4401, 4403].includes(code);

/** What the server closes the run's socket with, said once the TUI is gone: the close frame's code and reason, or the
 *  shim's error when its redial failed. The run's end (1000) is said apart. */
export function closedWords(closed) {
  const { code, reason, error } = closed;
  if (error) return printable(error.message).replace(/^agentrun: /, "");
  if (code === 1009) return "a message was too large for the run's connection, so the server closed it. The run goes on.";
  if (refusedClose(closed)) return printable(reason).slice(0, 300) || "Attaching a terminal to this run was refused.";
  return `the server closed the run's connection (${code}${reason ? `: ${printable(reason).slice(0, 300)}` : ""}).`;
}

/** How long the CLI reads a run whose socket closed, for its words alone. The server writes a run's end just after it
 *  closes the session for it, so a run whose session closed so is read again until it says its end, for END_WRITTEN_MS. */
const END_READ_MS = 2_000;
const END_WRITTEN_MS = 5_000;
/** How long a message sent without a session waits for its answer: less than the 30 s the TUI waits. */
const POST_MS = 20_000;
/** How long the TUI waits to open for a read of the run's effort, when none was made on the way. */
const EFFORT_READ_MS = 2_000;

/** What moves with each end of run `answer` (GET /runs/{id}): its end time, or for a stopped run, which has none, its last
 *  change. */
const movedAt = (answer) => answer.ended_at ?? answer.updated_at;

export const CLAUDE = {
  command: ["claude"],
  pathParams: [],
  summary: "The Claude Code TUI, pinned and unmodified, as a client of a new run on the claude-agent harness (its loop and tools run in AgentRun)",
  route: "POST /agents/{agent_id}/runs, GET /runs/{run_id}/attach/claude",
  help: [
    ["--agent AGENT_ID", "the agent to start a run of, on the claude-agent harness (default: in a checkout whose origin is on GitHub, the agent bound to that repo, made when there is none; elsewhere AGENTRUN_CLAUDE_AGENT, else the agent claude; on AgentRun cloud, AGENTRUN_CLAUDE_AGENT, else the claude agent made for you in the workspace, made when there is none, on the model your Claude Code settings name when the server offers it)"],
    ["--run RUN_ID", "attach to a run on the claude-agent harness at its conversation; one that ended goes on with your next message, asked for here"],
    ["--continue", "attach to the run last open in this folder, as --run does"],
    ["--task TEXT", "the run's first message, its first turn (default: none: the run waits for the TUI's first message); with --run or --continue, its next one"],
    ["--max-cost-usd USD", "the run's cap"],
    ["--claude PATH", `the Claude Code CLI to run (default: CLAUDE_BIN, else claude on PATH when it is the harness's version, ${CLAUDE_VERSION}, else that version's npm package, fetched once into ~/.cache/agentrun/claude/ and checked against its pinned integrity)`],
  ],
  options: { agent: { type: "string" }, run: { type: "string" }, continue: { type: "boolean" }, task: { type: "string" }, "max-cost-usd": { type: "string" }, claude: { type: "string" } },
  async run({ values, env, io, cli }) {
    const say = "agentrun claude";
    if (values.agent !== undefined && values.run !== undefined) throw cli.fail(REFUSED, `${say} takes --agent AGENT_ID (a new run) or --run RUN_ID (one already started), not both.`);
    for (const [flag, value, form] of [["--agent", values.agent, AGENT_ID], ["--run", values.run, ID]]) if (value !== undefined && !form.test(value)) throw cli.fail(REFUSED, `${flag} ${value}: not an id.`);
    const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
    if (cap !== undefined && !(Number.isFinite(cap) && cap > 0)) throw cli.fail(REFUSED, `--max-cost-usd ${values["max-cost-usd"]}: dollars above 0.`);
    const target = cli.targetOf(values, env);
    // The TUI's Claude Code, before anything is asked of the server: one that cannot run starts no run.
    let program;
    try {
      roomIn(tmpdir(), "TMPDIR");
      program = await claudeToRun({ given: values.claude, env, io });
    } catch (error) {
      if (error instanceof PinError) throw cli.fail(1, `${say}: ${error.message}`);
      throw error;
    }
    // The body of a read of this run made on the way to the TUI (sayCapKept's, paneUp's, or this command's own): its
    // effort is the footer's.
    let runRead;
    let runId;
    const noting = {
      ...cli,
      request: async (client, asked) => {
        const got = await cli.request(client, asked);
        if (asked.method === "GET" && asked.path === `/runs/${encodeURIComponent(runId ?? values.run)}` && got.code === undefined && !got.late) runRead = got.bytes;
        return got;
      },
    };
    const { capLine, sent } = await joinRun({ cli: noting, target, io, env, name: "claude", values, cap });
    runId = values.run;
    let agent;
    let model;
    let ownRun;
    let starting;
    if (runId === undefined) ({ runId, agent, model, ownRun, starting } = await startPaneRun({ cli, target, io, values, env, name: "claude", harness: "claude-agent", label: "Claude Code", variable: "AGENTRUN_CLAUDE_AGENT", model: ownModel(env) }));
    const path = attachPath(target, runId, "claude");
    let over;
    // The wait for the run's session stops at a refusal of the attach route as the shim's own does (a 4xx but 408 and
    // 429), but for its 404: a session not up yet.
    const waitRefusal = (status) => status !== 404 && refusal(status);
    const pace = recordPace();
    try {
      await paneUp({ cli: noting, target, io, env, joined: values.run !== undefined, sent, runId, path, pace, name: "claude", label: "Claude Code session", flags: targetFlags(values), refusal: waitRefusal, ...(ownRun ? { refused: () => ownRun() } : {}), ...(values.task !== undefined ? { ended: (status) => void (over = status) } : {}) });
    } catch (error) {
      await ownRun?.("its terminal never attached");
      throw error;
    }
    if (over !== undefined) return await endedFirst({ cli, target, io, runId, status: over, flags: targetFlags(values), say });
    const readRun = (signal, through = cli) => call(through, target, io, "GET", `/runs/${encodeURIComponent(runId)}`, undefined, signal ? { signal } : {}).catch(() => undefined);
    let shim;
    const attaching = new AbortController();
    // The TUI is open: from here a 429 on a read the shim asks for is waited out, as it says nothing of the run.
    let open = false;
    // The run's effort, read now if nothing read the run yet; a read that fails or is slow leaves it unnamed.
    const effortRead = runRead ?? readRun(AbortSignal.any([attaching.signal, AbortSignal.timeout(EFFORT_READ_MS)]), noting).then((read) => void (read?.refused?.status === 429 && pace.hold(read.refused.waitMs || WATCH_READ_MS)));
    try {
      // Claude Code's own id for it: a dotted version ("claude-opus-5.5") it would read as the model before (Opus 5).
      const readOnce = () => readRun(AbortSignal.any([attaching.signal, AbortSignal.timeout(WATCH_MS)]));
      const readNow = async () => {
        while (open && !attaching.signal.aborted) {
          if (pace.held()) await sleep(Math.min(pace.held(), 60_000), undefined, { signal: attaching.signal }).catch(() => undefined);
          else {
            const read = await pace.read(readOnce);
            if (read?.refused?.status !== 429) return read;
          }
        }
        return await readOnce();
      };
      // What was said in the run, oldest first, from its timeline: each message a person sent it and each answer of its
      // agent (never a sub-agent's). Read once for each of the run's ends, on from where the last read stopped.
      // Undefined when it can't be read to its end in time.
      const saidRows = new Map();
      let readTo = 0;
      let readFor;
      const talkOf = async (run) => {
        const end = movedAt(run);
        const signal = AbortSignal.any([attaching.signal, AbortSignal.timeout(WATCH_MS)]);
        while (readFor !== end) {
          const page = (await call(cli, target, io, "GET", `/runs/${encodeURIComponent(runId)}/timeline?after=${readTo}&wait_ms=0`, undefined, { signal }).catch(() => undefined))?.answer;
          if (!Array.isArray(page?.rows)) return undefined;
          // From the first row again, by another count: another server answers.
          if (page.reset === true) saidRows.clear(), (readTo = 0);
          for (const id of page.drop ?? []) saidRows.delete(id);
          for (const row of page.rows) {
            const type = row?.parent_tool_use_id ? undefined : personMessage(row) ? "user" : row?.kind === "final_answer" && row.text?.trim() ? "assistant" : undefined;
            // A row can come again as another kind: an answer its turn went on from is none.
            if (type) saidRows.set(row.id, { type, text: row.text.trim(), id: row.id, seq: row.seq });
            else saidRows.delete(row?.id);
          }
          if (page.has_more !== true) readFor = end;
          else if (!(page.next_after > readTo)) return undefined;
          if (page.next_after > readTo) readTo = page.next_after;
        }
        // A page has its rows as they changed: their place in the run is `seq`.
        return [...saidRows.values()].sort((a, b) => a.seq - b.seq);
      };
      // Why the run has no session, by its read; `{}` while its next one isn't up yet, `{ unread }` when no answer
      // came. A run this terminal may not read, or that is gone, has none to wait for.
      const awayOf = async ({ answer: run, refused } = {}) => {
        if ([401, 403, 404].includes(refused?.status)) return { over: true };
        if (!run) return { unread: true };
        const cap = atCap(run, runId, targetFlags(values), "send your message here");
        if (cap) return { cap };
        if (run?.idle_paused === true) return { paused: true };
        const status = endOf(run);
        if (status && !GOES_ON.has(status)) return { over: true };
        if (status) {
          const talk = await talkOf(run);
          // A stop is told from the next one by the last thing said before it.
          return { ended: status, end: run.ended_at ?? talk?.at(-1)?.id, movedAt: movedAt(run), answer: typeof run.result?.final_answer === "string" ? run.result.final_answer : undefined, talk };
        }
        if (run?.pending?.kind === "question") return { asks: printable(run.pending.question).slice(0, 500), id: run.pending.asked_at ?? run.pending.question, at: run.pending.asked_at, questions: run.pending.questions };
        return { waits: waitingOn(run?.pending, (tool) => printable(String(tool ?? "")).slice(0, 100)) };
      };
      // The mode each message goes by after a run refused it as a follow-up: sent again under its key, it says the same.
      const modes = new Map();
      const post = async (content, key, was) => {
        // An answer names its question. A message to go on after an end names its mode, so that a run which asks by now
        // refuses it rather than take it for the answer.
        const mode = was.asks ? undefined : modes.has(key) ? modes.get(key) : "follow_up";
        const said = await call(cli, target, io, "POST", `/runs/${encodeURIComponent(runId)}/messages`, { ...(typeof content === "string" ? { content } : content), ...(was.at ? { question_asked_at: was.at } : {}), ...(mode ? { expect_mode: mode } : {}) }, { headers: { "idempotency-key": key }, signal: AbortSignal.timeout(POST_MS) }).catch(() => undefined);
        if (said?.answer) return { id: said.answer.message_id };
        // The run takes it otherwise by now. One that works again after its end takes it as a word to it. One still ending,
        // with no end read yet, takes it naming no mode, and goes on with it once it has stopped: a steer would be refused.
        const takes = said?.refused?.status === 412 ? said.refused.details?.mode : undefined;
        if (takes === "steer" && mode === "follow_up") return modes.set(key, was.ended ? "steer" : undefined), post(content, key, was);
        // The run is past the question the person saw, or asks one they haven't: these words never answer another.
        if (said?.refused?.status === 412) return { moved: true, ...(takes === "answer" ? { asks: true } : {}) };
        const later = notYet(said?.refused);
        if (said?.refused?.status < 500 || later) return { refused: printable(said.refused.message), ...later };
        const again = typeof content === "string" ? "your message: send the same words again, and it is still one message" : "what you picked. If the question opens again, pick again: it is still one answer";
        return { refused: `the server did not answer, and may have ${again}`, unsure: true, ...(said?.refused ? { words: printable(said.refused.message) } : {}) };
      };
      shim = await startClaudeShim({ runId, silentMs: silentMsOf(env), attach: attachOf(target, path, { signal: attaching.signal }), state: async () => awayOf(await readNow()), post, started: model?.split("/").at(-1).replace(/^(claude-[a-z]+-\d+)\.(\d+)$/, "$1-$2") });
    } catch (error) {
      // The dials the shim was still making (a first history that never came in time): none goes on after.
      attaching.abort();
      await ownRun?.("its terminal never attached");
      throw cli.fail(1, `${say}: ${printable(error.message).replace(/^agentrun: /, "").slice(0, 300) || "the run's conversation was not read."}`);
    }

    await effortRead;
    let effort;
    try {
      effort = JSON.parse(runRead).effort;
    } catch {
      // No read of the run, or none that parses: the TUI's own default.
    }
    // Stopped while it started (a cancel still out): no TUI, and no launch folder. From here to the TUI's start nothing
    // waits, so no signal comes between; one that lands meanwhile goes to the TUI (startingSignals' handlers stay till off).
    if (starting && !starting.go()) return await starting.stopping;
    // Every file the TUI writes is in the launch folder (claudeLaunch), removed once the TUI has exited: what it wrote in
    // its working folder (an /export) is copied to this one first, and the folder stays when a copy fails.
    const launch = claudeLaunch(shim, { env, effort });
    // The terminal as the TUI found it, put back when a signal ends the TUI.
    const terminal = keptTerminal(io.stdout);
    open = true;
    const tui = spawn(program, launch.args, { stdio: "inherit", cwd: launch.cwd, env: launch.env });
    // Ctrl-C is the TUI's; a SIGTERM or SIGHUP is passed on to it, and its folder is removed once it has exited.
    const signals = childSignals(tui);
    starting?.off();
    // Why the TUI was closed here: the run's end (`{ status }`, from a read), the socket's final close (closedWords), or
    // the person left it.
    let ended;
    let closed;
    let left = false;
    let exited = false;
    // A SIGKILL: at any end it can handle, Claude Code prints `claude --cloud <session>`, which cannot reach the run.
    const close = () => tui.kill("SIGKILL");
    shim.closed.then((how) => !exited && !ended && (how.left ? (left = true) : (closed = how), close()));
    // Each watching read has WATCH_MS, and any still out when the TUI exits is dropped: a server gone quiet never holds
    // the shell.
    const reads = new AbortController();
    // Calls a stopped turn cut are drawn as interrupted once the run reads idle: the two ticks after it read anyway.
    let cut = false;
    let soon = 0;
    const watch = setInterval(async () => {
      if (shim.cut !== cut) soon = (cut = !cut) ? 2 : 0;
      if (!pace.due(soon > 0)) return;
      if (soon) soon--;
      const answer = (await pace.read(() => readRun(AbortSignal.any([reads.signal, AbortSignal.timeout(WATCH_MS)]))))?.answer;
      const status = endOf(answer);
      // A paused or ended run a message woke: the shim dials it again, and the TUI shows it, its end too if it was short,
      // and a later end than the one it was told.
      if (shim.paused && wokenOf(answer) && !(status && shim.ended && movedAt(answer) === shim.movedAt)) shim.woken();
      if (!answer || exited || closed || ended) return;
      // A message typed here that the run refused after it had it is said in the TUI, or once the TUI is gone if the run ended.
      if (status && !GOES_ON.has(status)) return (ended = { status, run: answer }), close();
      for (const line of shim.refusedHere(answer.refused_messages)) shim.note(`agentrun: ${line}`);
      // A completed run cut no call: one with no result here ran, and its end never reached this terminal.
      if (answer.state === "idle" && status !== "completed") shim.rested();
    }, WATCH_MS);
    // Its exit, never only a spawn error: a TUI that started is gone before its folder is removed.
    const { code, signal, unstarted } = await new Promise((resolve) => {
      tui.once("error", (error) => (io.stderr.write(`${say}: ${error.code === "ENOENT" ? "no claude to run (--claude PATH, or CLAUDE_BIN)" : printable(error.message)}\n`), tui.pid === undefined && resolve({ code: 1, unstarted: true })));
      tui.once("exit", (exit, by) => resolve({ code: exit ?? 1, signal: by }));
    });
    exited = true;
    clearInterval(watch);
    reads.abort();
    attaching.abort();
    signals.off();
    shim.close();
    const kept = launch.keep(".");
    if (!kept.left.length) launch.cleanup();
    const sayKept = () => {
      if (kept.saved.length) io.stderr.write(`  Saved in this folder: ${kept.saved.map((name) => printable(name)).join(", ")}\n`);
      if (kept.left.length) io.stderr.write(`  Not saved in this folder, still at: ${kept.left.map((path) => printable(path)).join(", ")}\n`);
      // Last, so that one of these is the command's last line.
      if (shim.unsure) io.stderr.write(`${say}: the run may still have taken your message "${shim.unsure}": read it before you send it again\n`);
      for (const words of shim.unsent) io.stderr.write(`${say}: your message "${words}" was not sent: the terminal closed before the run was back\n`);
    };
    if (unstarted) {
      await ownRun?.("its terminal never started");
      return 1;
    }
    // Stopped by a signal passed on: nothing more said. A hung-up terminal (SIGHUP) takes nothing at all.
    if (signals.by) {
      if (signal && signals.by !== "SIGHUP") terminal?.restore();
      return signalled(signals.by);
    }
    // Ended by itself with nobody having seen the run (no terminal to draw on, another version); a Ctrl-C is the person's own.
    if (code !== 0 && !ctrlC(signal ?? code) && !shim.opened && !ended && !closed) {
      io.stderr.write(`${say}: ${unopened("Claude Code", signal ?? code, io)}\n`);
      await (ownRun ? ownRun("its terminal never started") : io.stderr.write(`  To attach again: ${againCommand(say, values, runId, agent)}\n`));
      return 1;
    }
    // A row of our own: a killed TUI leaves the cursor where it was, in its input box.
    if (signal && terminal) {
      // The cursor kept: leaving the other screen, when none is open, returns to the last one kept.
      io.stdout.write("\x1b7");
      terminal.restore();
      // Claude Code's own modes off and its title cleared, then the new row.
      io.stdout.write("\x1b[>4m\x1b[?2031l\x1b[?1016l\x1b[?7h\x1b]0;\x07\r\n\x1b[J");
    }
    if (capLine) io.stderr.write(`${capLine}\n`);
    const back = againCommand(say, values, runId, agent);
    // A person who left with a message typed here gets one read too, as the run may have refused it since the last one; so
    // does one who left a run with no session, which may have ended.
    // A session closed for good: a run that waits at its cap when its read says so (read for its words alone,
    // END_READ_MS), whose session the server may close as a run's end; else the run's end, by its read or that close.
    const endRead = async () => (await readRun(AbortSignal.timeout(END_READ_MS)))?.answer;
    const runEnded = closed?.code === 1000 && closed.reason === "the run ended";
    let read = (closed || (!ended && (shim.typedHere || shim.paused))) && (await endRead());
    for (const until = Date.now() + END_WRITTEN_MS; runEnded && !endOf(read) && !atCap(read, runId, "") && Date.now() < until; read = (await endRead()) ?? read) await sleep(250);
    const waits = atCap(read, runId, targetFlags(values));
    for (const line of shim.refusedHere((ended?.run ?? read)?.refused_messages)) io.stderr.write(`${say}: ${line}\n`);
    if (!waits) {
      const status = endOf(read);
      if (status || runEnded) ended = { status, run: read };
    }
    if (ended) {
      io.stderr.write(`${say}: run ${runId} ended${ended.status ? ` (${ended.status})` : ""}: its Claude Code session with it${endReason(ended.run)}${goOn(ended.status, back)}\n`);
      sayKept();
      return 0;
    }
    if (closed) {
      io.stderr.write(`${say}: ${waits ? `run ${runId} ${waits}` : closedWords(closed)}\n${!waits && refusedClose(closed) ? "" : `  To attach again: ${back}\n`}`);
      sayKept();
      return 1;
    }
    io.stderr.write(`${say}: run ${runId} keeps its conversation, so you can continue with ${back}\n  ${backgroundLine(runId, values)}\n`);
    sayKept();
    return left || code === 0 ? 0 : 1;
  },
};
