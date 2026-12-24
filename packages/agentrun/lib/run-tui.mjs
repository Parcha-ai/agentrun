// A vendor's stock TUI as a client of one run, for the vendors whose TUI speaks a protocol of its own to a process on this
// machine (`agentrun grok`, `agentrun muse`): the command around it. It starts the run or takes the one named, waits for its session, opens
// the helper that answers the TUI from the run's line (run-line.mjs), runs the TUI under its guard, and says how it ended.
// The rules are `agentrun claude`'s (claude.mjs): one run is one conversation, a run this command started whose TUI never
// came to it is cancelled, and leaving cancels nothing.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachOf, closedWords, refusal } from "./claude.mjs";
import { childSignals, endChild, endedFirst, keptTerminal, QUIET, signalled, startingSignals } from "./codex.mjs";
import { printable } from "./follow.mjs";
import { AGENT_ID, againCommand, atCap, attachPath, backgroundLine, call, cancelUnattached, endOf, endRead, goOn, ID, paneUp, REFUSED, refusedMessages, sayCapKept, silentMsOf, startPaneRun, targetFlags, waitingOn, WATCH_MS, wokenOf } from "./pane.mjs";
import { cacheOf, PinError } from "./pin.mjs";
import { inert } from "./run-line.mjs";

/** How long the CLI reads a run whose socket closed, for its status's words alone. */
const END_READ_MS = 2_000;
/** How long the TUI has to connect to its helper, and to exit once its connection has ended: past either it is a TUI with
 *  no run behind it, and is ended. */
const REGISTER_MS = 20_000;
const LEAVE_MS = 2_000;

/** What of the person's env a TUI gets: where programs are found, their terminal and their locale. No key, no proxy, no
 *  setting of the vendor's and no runtime option. */
const TUI_ENV = /^(PATH|TERM|TERM_PROGRAM|TERM_PROGRAM_VERSION|COLORTERM|COLORFGBG|NO_COLOR|TMUX|LANG|LC_[A-Z]+)$/;
export const tuiEnv = (env) => Object.fromEntries(Object.entries(env).filter(([key]) => TUI_ENV.test(key)));

/** A proxy on a port nothing listens on, as a TUI's env names it: a request of the TUI's own fails at once. */
const NOWHERE = "http://127.0.0.1:9";
export const NO_NETWORK = Object.freeze({ ...Object.fromEntries(["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"].flatMap((name) => [[name, NOWHERE], [name.toLowerCase(), NOWHERE]])), NO_PROXY: "", no_proxy: "" });

export const TUI_OPTIONS = Object.freeze({ agent: { type: "string" }, run: { type: "string" }, task: { type: "string" }, "max-cost-usd": { type: "string" } });

/** The guard's lines (tui-guard.mjs), one JSON object each, handed to `on` as they come. */
function linesOf(stream, on) {
  let held = "";
  stream.on("error", () => {}).setEncoding("utf8").on("data", (chunk) => {
    const lines = (held + chunk).split("\n");
    held = lines.pop();
    for (const line of lines) on(JSON.parse(line));
  });
}

/** Makes `work`, the TUI's empty working folder, a git repository of its own. Under a folder of the person's kept in git, a
 *  TUI would take that one for its workspace: Muse Code then refuses to start, and Grok Build asks to trust it. */
function ownRepository(work) {
  for (const path of ["objects", "refs"]) mkdirSync(join(work, ".git", path), { recursive: true, mode: 0o700 });
  writeFileSync(join(work, ".git", "HEAD"), "ref: refs/heads/main\n", { mode: 0o600, flag: "wx" });
}

/**
 * Runs the command. `tui` is the vendor's part:
 * - `name`, `label`, `harness`, `variable`: the command's word, the TUI's name in words, its harness, and the variable
 *   that names an agent;
 * - `program({ env, io })`: the pinned program's path, or a PinError;
 * - `helper({ runId, dir, model, attach, ... })`: answers the TUI from the run (startGrokLeader's shape);
 * - `launch({ program, runId, dir, work, helper, env })`: `{ args, env, stdio }` of the guard, a Node program of ours. It
 *   has the terminal, and its fourth stream is its lifeline to this process.
 */
export async function runTui(tui, { values, env, io, cli }) {
  const say = `agentrun ${tui.name}`;
  if (values.agent !== undefined && values.run !== undefined) throw cli.fail(REFUSED, `${say} takes --agent AGENT_ID (a new run) or --run RUN_ID (one already started), not both.`);
  for (const [flag, value, form] of [["--agent", values.agent, AGENT_ID], ["--run", values.run, ID]]) if (value !== undefined && !form.test(value)) throw cli.fail(REFUSED, `${flag} ${value}: not an id.`);
  const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
  if (cap !== undefined && !(Number.isFinite(cap) && cap > 0)) throw cli.fail(REFUSED, `--max-cost-usd ${values["max-cost-usd"]}: dollars above 0.`);
  const target = cli.targetOf(values, env);
  const flags = targetFlags(values);
  // The program, before anything is asked of the server: one that cannot run starts no run.
  let program;
  try {
    program = await tui.program({ env, io });
  } catch (error) {
    if (error instanceof PinError) throw cli.fail(1, `${say}: ${error.message}`);
    throw error;
  }
  let runId = values.run;
  if (runId !== undefined && values.task !== undefined) io.stderr.write(`${say}: --task is not sent with --run: send it with agentrun runs message RUN_ID --content TEXT\n`);
  let agent;
  let model;
  let made = false;
  if (runId === undefined) ({ runId, made, agent, model } = await startPaneRun({ cli, target, io, values, env, name: tui.name, harness: tui.harness, label: tui.label, variable: tui.variable }));
  const capLine = values.run !== undefined ? await sayCapKept({ cli, target, io, say, runId, cap }) : undefined;
  const path = attachPath(target, runId, tui.name);
  // A run this command started whose TUI never comes to it is cancelled while it holds no work but this command's: once,
  // whichever way that happens, and a later call waits on the same cancel.
  let cancelled;
  const ownMessages = values.task?.replace(/\uFEFF/g, "").trim() ? 1 : 0;
  const ownRun = made ? (why, said = io) => (cancelled ??= cancelUnattached({ cli, target, io: said, say, runId, ownMessages, ...(why ? { why } : {}) })) : undefined;
  const starting = ownRun ? startingSignals((signal) => ownRun("its terminal never attached", signal === "SIGHUP" ? QUIET : io)) : undefined;
  let over;
  const waitRefusal = (status) => status !== 404 && refusal(status);
  try {
    await paneUp({ cli, target, io, runId, path, name: tui.name, label: `${tui.label} session`, flags, refusal: waitRefusal, ...(ownRun ? { refused: () => ownRun() } : {}), ...(values.task !== undefined && values.run === undefined ? { ended: (status) => void (over = status) } : {}) });
  } catch (error) {
    await ownRun?.("its terminal never attached");
    throw error;
  }
  if (over !== undefined) return await endedFirst({ cli, target, io, runId, status: over, flags, say });

  // While the TUI draws, this command's reads of the run say nothing on the terminal.
  const readRun = (signal) => call(cli, target, QUIET, "GET", `/runs/${encodeURIComponent(runId)}`, undefined, { signal }).then((read) => read?.answer, () => undefined);
  const attaching = new AbortController();
  const readNow = () => readRun(AbortSignal.any([attaching.signal, AbortSignal.timeout(WATCH_MS)]));
  const state = async () => {
    const read = await readNow();
    return { paused: read?.idle_paused === true, cap: atCap(read, runId, flags, "send your message here"), over: endOf(read) !== undefined, waits: waitingOn(read?.pending, (tool) => printable(inert(String(tool ?? ""))).slice(0, 100)) };
  };
  // Every file the TUI writes is in this folder, removed once the TUI has exited; the helper's socket is in it too.
  // Not under a temp folder: a TUI reads the settings of a project it finds in any folder above its own, and in a shared
  // one another user of this machine could leave some.
  const cache = cacheOf(env);
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const dir = realpathSync(mkdtempSync(join(cache, `${tui.name}-`)));
  const work = join(dir, "work");
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  starting?.also(cleanup);
  let helper;
  let launch;
  try {
    ownRepository(work);
    helper = await tui.helper({ runId, dir, model, silentMs: silentMsOf(env), attach: attachOf(target, path, { signal: attaching.signal }), state });
    launch = tui.launch({ program, runId, dir, work, helper, env });
  } catch (error) {
    attaching.abort();
    helper?.close();
    cleanup();
    await ownRun?.("its terminal never attached");
    throw cli.fail(1, `${say}: ${printable(error.message).replace(/^agentrun: /, "").slice(0, 300) || "the run's conversation was not read."}`);
  }

  // Stopped while it started (a cancel still out): no TUI. From here to the TUI's start nothing waits.
  if (starting && !starting.go()) return await starting.stopping;
  const terminal = keptTerminal(io.stdout);
  const guard = spawn(process.execPath, launch.args, { stdio: launch.stdio, cwd: work, env: launch.env });
  // A SIGTERM or SIGHUP is passed on to the TUI, through its guard.
  const signals = childSignals(guard);
  starting?.off();
  let pid; // the TUI's, from its guard
  let out; // how it exited, from its guard
  linesOf(guard.stdio[3], (line) => (line.pid !== undefined ? (pid = line.pid) : (out = line)));
  // Why the TUI was closed here: the run's end (`{ status }`, from a read), the socket's final close (closedWords), or a
  // TUI with no helper.
  let ended;
  let closed;
  let lost = false;
  let exited = false;
  const close = () => endChild(guard);
  const why = () => exited || ended || closed || lost;
  helper.closed.then((how) => !why() && ((closed = how), close()));
  const unregistered = setTimeout(() => !why() && ((lost = true), close()), REGISTER_MS);
  helper.attached.then(() => clearTimeout(unregistered));
  helper.gone.then(() => setTimeout(() => !why() && close(), LEAVE_MS).unref());
  const reads = new AbortController();
  const refused = refusedMessages();
  // What the run did not take, read as it ended: the TUI goes with it, so it is said after.
  const unsaid = [];
  const look = async () => {
    const answer = await readRun(AbortSignal.any([reads.signal, AbortSignal.timeout(WATCH_MS)]));
    const status = endOf(answer);
    if (!status && helper.line.paused && wokenOf(answer)) helper.line.woken();
    if (!why()) for (const line of refused(answer)) status ? unsaid.push(line) : helper.line.note(line);
    if (status && !why()) (ended = { status }), close();
  };
  // The first read, at once, is what later ones are compared with.
  void look();
  const watch = setInterval(look, WATCH_MS);
  // Its lifeline is read to its end before how it exited is.
  const { code, signal } = await new Promise((resolve) => {
    guard.once("error", (error) => guard.pid === undefined && ((out = { code: 1, error: error.code ?? "failed" }), resolve({ code: 1 })));
    guard.once("close", (exit, by) => resolve({ code: exit ?? 1, signal: by }));
  });
  exited = true;
  // The guard alone was killed: the TUI goes too, never left with no guard.
  if (!out && pid !== undefined) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
  clearTimeout(unregistered);
  clearInterval(watch);
  reads.abort();
  attaching.abort();
  signals.off();
  helper.close();
  cleanup();
  const cut = signal ?? out?.signal;
  if (signals.by) {
    if (cut && signals.by !== "SIGHUP") terminal?.restore();
    return signalled(signals.by);
  }
  if (cut) terminal?.restore();
  if (out?.error || lost) {
    io.stderr.write(`${say}: ${out?.error ? `${tui.label} did not start (${printable(out.error)})` : `${tui.label} did not connect to this command in ${REGISTER_MS / 1000} s, so it was closed: a setting of this machine's may keep it from running as a client`}\n`);
    await ownRun?.("its terminal never started");
    return 1;
  }
  if (capLine) io.stderr.write(`${capLine}\n`);
  const back = againCommand(say, values, runId, agent);
  // A session closed for good: a run that waits at its cap when its read says so, else the run's end, by its read or
  // that close.
  const runEnded = closed?.code === 1000 && closed.reason === "the run ended";
  const read = closed && (await endRead(() => readRun(AbortSignal.timeout(END_READ_MS)), runEnded));
  for (const line of [...unsaid, ...refused(read)]) io.stderr.write(`${line}\n`);
  const waits = atCap(read, runId, flags);
  if (closed && !waits) {
    const status = endOf(read);
    if (status || runEnded) ended = { status };
  }
  if (ended) {
    io.stderr.write(`${say}: run ${runId} ended${ended.status ? ` (${ended.status})` : ""}: its ${tui.label} session with it${goOn(ended.status, runId, flags)}\n`);
    return 0;
  }
  if (closed) {
    io.stderr.write(`${say}: ${waits ? `run ${runId} ${waits}` : closedWords(closed)}\n  To attach again: ${back}\n`);
    return 1;
  }
  if (helper.line.paused || helper.line.away?.startsWith("the run ")) {
    io.stderr.write(`${say}: ${helper.line.paused ? `run ${runId} stays paused; a message wakes it` : helper.line.away.replace("the run", `run ${runId}`)}. To attach again: ${back}\n`);
    return 0;
  }
  io.stderr.write(`${say}: run ${runId} holds a short while for a client, then ends; its conversation is kept. To attach again meanwhile: ${back}\n  To continue it later: agentrun runs message ${runId}${flags} --content TEXT, or the console\n  ${backgroundLine(runId, values)}\n`);
  return code === 0 ? 0 : 1;
}
