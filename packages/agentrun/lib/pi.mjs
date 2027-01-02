// `agentrun pi`: pi's own TUI (pi-tui.mjs, drawn in this process with pi's components) as a client of one regular run of
// an agent on the pi harness whose computer is a sandbox. The run's loop and tools run in AgentRun, on the run's model and
// cap; each turn typed here goes through the run's door. The TUI reaches the run through the server's
// GET /v2/runs/{run_id}/attach/pi, a WebSocket this command opens with its token in the header (claude.mjs attachOf): the
// TUI holds no key, and runs no command and reads no file of this machine's.
//
// One run is one conversation. Each start is a new run (its input --task, else none: its first turn is the TUI's first
// message), `--run RUN_ID` attaches to one still going, and a new conversation is a new run. The run holds between turns
// while a client is attached and a short while after the last one leaves, then ends as any run does; a message (the
// console's, `agentrun runs message`) continues one that ended. A run held with nothing to do for long enough pauses, and
// the TUI stays open to wake it. The agent is chosen as `agentrun claude` chooses its own
// (pane.mjs startPaneRun), on the pi harness. The server attaches a terminal to a pi run only on a sandbox, so every
// agent this runs is checked for one, and the one made for the person names one (on AgentRun cloud, on PI_MODEL).
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { attachOf, refusal, refusedClose } from "./claude.mjs";
import { endedFirst, runsEnd } from "./codex.mjs";
import { printable, questionOf } from "./follow.mjs";
import { AGENT_ID, againCommand, atCap, attachPath, call, endOf, endReason, endRead, GOES_ON, goOn, ID, joinRun, keepLastRun, notYet, paneUp, PAUSED_POLL_MS, QUIET, READY_MS, REFUSED, refusedMessages, startPaneRun, targetFlags, waitingOn, waitProgress, WATCH_MS } from "./pane.mjs";

/** The model of the agent this command makes on AgentRun cloud when there is none to run, by its provider there: the
 *  cloud takes no bare id on pi. Any other server's own model is the one its agents are made on: it may reach no other. */
export const PI_MODEL = "agent-model/particle-1";
/** How long between two dials of a run that has no session now. */
const AWAY_MS = 2_000;
/** How long a message to a run with no session waits for the server's answer. */
const POST_MS = 15_000;
/** The most rows of a run's timeline its conversation is drawn from, the newest ones: one page of the route's. */
const TALK_ROWS = 500;

/** The newest rows of a run's timeline, `{ rows, cut }` (`cut`: older ones are left out), or undefined when it can't be
 *  read before `signal`. The route pages forward alone, so it is followed to its end; `read(after)` answers one page. A
 *  read of the timeline wakes nothing. */
async function talkOf(read, signal) {
  const rows = new Map();
  let cut = false;
  for (let after = 0; !signal.aborted; ) {
    const page = await read(after);
    if (!Array.isArray(page?.rows)) return undefined;
    if (page.reset === true) rows.clear(), (cut = false);
    for (const id of Array.isArray(page.drop) ? page.drop : []) rows.delete(id);
    for (const row of page.rows) if (row && typeof row === "object") rows.set(row.id, row);
    const kept = [...rows.values()].sort((a, b) => a.seq - b.seq);
    for (const row of kept.splice(0, Math.max(0, kept.length - TALK_ROWS))) rows.delete(row.id), (cut = true);
    if (page.has_more !== true) return { rows: kept, cut };
    if (!(page.next_after > after)) return undefined;
    after = page.next_after;
  }
  return undefined;
}

export const PI = {
  command: ["pi"],
  pathParams: [],
  summary: "pi's TUI as a client of a new run on the pi harness, on a sandbox (its loop and tools run in AgentRun)",
  route: "POST /agents/{agent_id}/runs, GET /runs/{run_id}/attach/pi",
  help: [
    ["--agent AGENT_ID", "Choose a Pi agent for a new run (defaults to your workspace agent on AgentRun cloud, otherwise the repo's agent or pi)."],
    ["--run RUN_ID", "attach to a run on the pi harness, on a sandbox, at its conversation; one that ended goes on with your next message, asked for here"],
    ["--continue", "attach to the run last open in this folder, as --run does"],
    ["--task TEXT", "the run's first message, its first turn (default: none: the run waits for the TUI's first message); with --run or --continue, its next one"],
    ["--max-cost-usd USD", "the run's cap"],
  ],
  options: { agent: { type: "string" }, run: { type: "string" }, continue: { type: "boolean" }, task: { type: "string" }, "max-cost-usd": { type: "string" } },
  /** The TUI's module: all of pi-coding-agent, a second or more to import, so never loaded with the CLI's other commands. */
  loadTui: () => import("./pi-tui.mjs"),
  /** How long the run has to send its first frame (pane.mjs READY_MS; shortened in tests). */
  readyMs: READY_MS,
  /** How long between two dials of a run with no session (AWAY_MS; shortened in tests). */
  awayMs: AWAY_MS,
  /** How long a message to a run with no session waits for the server's answer (POST_MS; shortened in tests). */
  postMs: POST_MS,
  /** How long between two reads of an attached run (pane.mjs WATCH_MS; shortened in tests). */
  watchMs: WATCH_MS,
  /** How long between two reads of a paused run (pane.mjs PAUSED_POLL_MS; shortened in tests). */
  pausedPollMs: PAUSED_POLL_MS,
  /** First backoff between passing dial failures in attachOf (undefined: claude.mjs default; shortened in tests). */
  attachBackoffMs: undefined,
  async run({ values, env, io, cli }) {
    const say = "agentrun pi";
    if (values.agent !== undefined && values.run !== undefined) throw cli.fail(REFUSED, `${say} takes --agent AGENT_ID (a new run) or --run RUN_ID (one already started), not both.`);
    for (const [flag, value, form] of [["--agent", values.agent, AGENT_ID], ["--run", values.run, ID]]) if (value !== undefined && !form.test(value)) throw cli.fail(REFUSED, `${flag} ${value}: not an id.`);
    const cap = values["max-cost-usd"] === undefined ? undefined : Number(values["max-cost-usd"]);
    if (cap !== undefined && !(Number.isFinite(cap) && cap > 0)) throw cli.fail(REFUSED, `--max-cost-usd ${values["max-cost-usd"]}: dollars above 0.`);
    if (!io.stdin?.isTTY || !io.stdout?.isTTY) throw cli.fail(REFUSED, `${say} draws a TUI: run it in a terminal.`);
    const target = cli.targetOf(values, env);
    // The TUI, before anything is asked of the server: one that cannot load starts no run.
    let tui;
    try {
      tui = await this.loadTui();
    } catch (error) {
      throw cli.fail(1, `${say}: pi's TUI did not load: ${printable(error?.message ?? error)}`);
    }
    const { inertPlain, parkOf, runPiTui } = tui;
    // The server's words, as this command prints them: cut as names and refusals are (inertPlain), on one line (printable).
    const shown = (words) => printable(inertPlain(words)).slice(0, 300);
    let runId;
    let agent;
    let ownRun;
    let starting;
    let capLine;
    let sent;
    let over;
    let path;
    try {
      const joined = await joinRun({ cli, target, io, env, name: "pi", values, cap });
      ({ capLine, sent } = joined);
      runId = values.run;
      if (joined.noTerminal) {
        if (joined.other) io.stderr.write(`${joined.other}\n`);
        else io.stderr.write(`\`agentrun pi\` can't open run ${runId}: pi's terminal needs a run in a sandbox.\nagentrun runs message ${runId} --content TEXT${targetFlags(values)}\n`);
        return 1;
      }
      if (runId === undefined) ({ runId, agent, ownRun, starting } = await startPaneRun({ cli, target, io, values, env, name: "pi", harness: "pi", label: "pi", variable: "AGENTRUN_PI_AGENT", madeOn: PI_MODEL }));
      path = attachPath(target, runId, "pi");
      // The wait for the run's session stops at a refusal of the attach route as the TUI's own dial does (a 4xx but 408 and
      // 429), but for its 404: a session not up yet. A --run already waiting on a pending question skips paneUp so the TUI
      // can show and answer it even if the session was released (404).
      if (parkOf(joined.initial)?.park === "question") keepLastRun(env, "pi", target, runId);
      else await paneUp({ cli, target, io, env, joined: values.run !== undefined, sent, runId, path, name: "pi", label: "pi session", flags: targetFlags(values), refusal: (status) => status !== 404 && refusal(status), ...(ownRun ? { refused: () => ownRun() } : {}), ...(values.task !== undefined ? { ended: (status) => void (over = status) } : {}) });
    } catch (error) {
      await ownRun?.("its terminal never attached");
      starting?.off();
      // A failure said by the code the TUI commands share (a refused start, a refused attach) holds the server's words, each
      // cut where it was read (pane.mjs spoken); the line as a whole is printed on one line, inert, as the server's words are.
      throw Number.isInteger(error?.code) && typeof error.message === "string" ? cli.fail(error.code, printable(inertPlain(error.message))) : error;
    }
    if (over !== undefined) {
      starting?.off();
      return await endedFirst({ cli, target, io, runId, status: over, flags: targetFlags(values), say });
    }

    // Stopped while it started (a cancel still out): no TUI.
    if (starting && !starting.go()) return await starting.stopping;
    // While the TUI draws, this command's reads of the run say nothing on the terminal.
    const readRun = (signal) => call(cli, target, QUIET, "GET", `/runs/${encodeURIComponent(runId)}`, undefined, { signal }).catch(() => undefined);
    // The run's end (a stop, a cancel, its cap) ends the TUI, which would only dial again. Each read has WATCH_MS, and any
    // still out when the TUI ends is dropped.
    const reads = new AbortController();
    let end;
    const ended = new Promise((resolve) => (end = resolve));
    // The same reads tell the TUI of a pause it did not hear, and of a paused run woken from elsewhere.
    let pausing;
    let watch;
    const refused = refusedMessages();
    // What the run did not take, read as it ended: the TUI goes with it, so it is said after.
    const unsaid = [];
    const awayMs = this.awayMs ?? AWAY_MS;
    const postMs = this.postMs ?? POST_MS;
    const watchMs = this.watchMs ?? WATCH_MS;
    const pausedPollMs = this.pausedPollMs ?? PAUSED_POLL_MS;
    const attachBackoffMs = this.attachBackoffMs;
    const look = async (first) => {
      const saw = pausing?.looking();
      const answer = (await readRun(AbortSignal.any([reads.signal, AbortSignal.timeout(WATCH_MS)])))?.answer;
      if (reads.signal.aborted) return;
      const status = endOf(answer);
      const endedOut = status && !GOES_ON.has(status);
      for (const line of refused(answer)) endedOut ? unsaid.push(line) : pausing?.told(line);
      if (endedOut) end({ status, run: answer });
      // A run just woken may still read as paused in the first; a completed or stopped run on an open socket closes on its own frame.
      else if (first !== true || (answer?.idle_paused !== true && !GOES_ON.has(status))) saw?.(answer);
      if (pausing?.asleep()) holdUnheard();
      watch = setTimeout(look, pausing?.asleep() ? pausedPollMs : watchMs);
    };
    // The first read, at once, is what later ones are compared with.
    watch = setTimeout(look, 0, true);
    // Whether the run has sent the TUI anything, on any of its connections: until it has, the person never saw the run.
    let heard = false;
    // Time to the run's first frame is bounded by READY_MS (as paneUp is), except while the run is paused or waiting
    // on a person: once it has sent a frame, a lost server is dialed until it is back.
    const readyMs = this.readyMs ?? READY_MS;
    const unheard = new AbortController();
    const unheardWords = `run ${runId}'s pi session did not come up in time.`;
    let unheardAt;
    const holdUnheard = () => {
      clearTimeout(unheardAt);
      unheardAt = undefined;
    };
    const armUnheard = () => {
      if (heard || unheardAt || unheard.signal.aborted) return;
      unheardAt = setTimeout(() => {
        unheardAt = undefined;
        if (!heard && !waiting && !pausing?.asleep()) unheard.abort();
      }, readyMs);
      unheardAt.unref?.();
    };
    // Each dial is claude.mjs attachOf's: this CLI's token in the handshake's header, and a refusal thrown in the server's
    // words, which ends the TUI. Node's WebSocket would close a refused handshake as 1006, which the TUI dials again at.
    // One for the whole TUI: it knows the run was attached, so a server gone for a while is dialed until it is back.
    let dial;
    // What the run waits for while it has no session (waitingOn), said on a leave meanwhile.
    let waiting;
    // The last final_answer shown from a completed or stopped run, so a new turn ending before rejoin is distinguished from it.
    let lastAnswer;
    // A message of the TUI's to the run without its session: undefined once taken, else why not. `send` keeps its key, so the
    // same one sent again after a lost answer is still one message.
    const sendOnce = async (send, signal, again) => {
      const body = { content: send.text, ...(send.asked ? { question_asked_at: send.asked } : {}) };
      const said = await call(cli, target, QUIET, "POST", `/runs/${encodeURIComponent(runId)}/messages`, body, { headers: { "Idempotency-Key": send.key }, signal: AbortSignal.any([signal, AbortSignal.timeout(postMs)]) }).catch(() => undefined);
      if (said?.answer) return;
      const { status, code, message } = said?.refused ?? {};
      const later = notYet(said?.refused);
      // For now only. One sent again after a lost answer keeps its key: this says nothing of the first try.
      if (later) return { ...(again ? { lost: true } : {}), say: `agentrun: ${shown(message)}`, ...later };
      if (!(status < 500) || status === 408 || (status === 409 && code === "idempotency_in_progress")) return { lost: true, say: "agentrun: the server did not answer, and may have your message: send the same words again, and it is still one message", ...(said?.refused ? { words: `agentrun: ${shown(message)}` } : {}) };
      // A 429 comes before the key is looked at: it says nothing of the first try, whose answer was lost.
      return { ...(again && status === 429 ? { lost: true } : {}), say: `agentrun: ${shown(message)}` };
    };
    // One the server can't take yet is kept for the wait it names, then sent once more under its key.
    const post = async (send, signal) => {
      const again = send.key !== undefined;
      send.key ??= randomUUID();
      const why = await sendOnce(send, signal, again);
      if (!why?.ms) return why;
      pausing?.keeping(`${why.say} ${why.sentence}`, why.lost);
      await sleep(why.ms, undefined, { signal }).catch(() => {});
      if (signal.aborted) return why;
      pausing?.keeping();
      const second = await sendOnce(send, signal, again);
      return second && { ...second, say: second.words ?? second.say };
    };
    const attach = async (options) => {
      const progress = waitProgress((words, elapsed, flags) => options.say(words, { ...flags, elapsed }));
      try {
        return await connect(options, progress);
      } finally {
        progress.stop();
      }
    };
    const connect = async ({ signal, say: link, wake, send }, progress) => {
      const on = AbortSignal.any([signal, unheard.signal]);
      if (send) {
        const why = await post(send, on);
        if (signal.aborted) return;
        if (why) return { park: send.park, id: send.id, at: send.at, restore: send.raw, kind: "error", ...why };
        progress.show(undefined, { sent: true });
      }
      if (wake) progress.show();
      const beforeAnswer = send ? lastAnswer : undefined;
      let stale = send ? 5 : 0;
      for (;;) {
        if (unheard.signal.aborted) throw new Error(unheardWords);
        if (!waiting) armUnheard();
        try {
          const ws = await (dial ??= attachOf(target, path, { signal: on, ...(attachBackoffMs !== undefined ? { backoffMs: attachBackoffMs } : {}) }))({ wake });
          ws.addEventListener("message", () => {
            if (unheard.signal.aborted) return;
            heard = true;
            holdUnheard();
          }, { once: true });
          // Open and silent past the bound: closed. Answered (1000) or not (1006, dialed again), it ends in the same words.
          unheard.signal.addEventListener("abort", () => ws.close(), { once: true });
          waiting = undefined;
          return ws;
        } catch (error) {
          if (unheard.signal.aborted) throw new Error(unheardWords);
          if (error?.status !== 404) throw error;
        }
        // A 404: the run has no session now, and its read says why. Paused, completed, stopped, and pending-question runs park the
        // TUI; other ends close it as the watch's does, and a cap is said with its raise.
        // The server has answered Enter's wake: the dials after it are by themselves, and wake nothing.
        wake = false;
        const read = await readRun(AbortSignal.any([on, AbortSignal.timeout(WATCH_MS)]));
        if (unheard.signal.aborted) throw new Error(unheardWords);
        if (read?.refused?.status === 404) throw new Error(`Run ${runId} was not found.`);
        const parked = parkOf(read?.answer);
        if (parked) {
          const old = (GOES_ON.has(parked.park) && (!parked.answer || parked.answer === beforeAnswer)) || (parked.park === "question" && parked.id === send?.id);
          if (!old || stale === 0) {
            if (parked.answer) lastAnswer = parked.answer;
            holdUnheard();
            return parked;
          }
          stale -= 1;
          await sleep(awayMs, undefined, { signal: on }).catch(() => {});
          continue;
        }
        stale = 0;
        const waits = atCap(read?.answer, runId, targetFlags(values));
        if (waits) throw new Error(`run ${runId} ${waits}.`);
        const status = endOf(read?.answer);
        if (status) unsaid.push(...refused(read.answer)), end({ status, run: read.answer });
        else {
          waiting = waitingOn(read?.answer?.pending, shown);
          if (waiting) {
            progress.stop();
            holdUnheard();
            link(waiting, { blocked: true });
          } else {
            armUnheard();
            if (read?.answer || read?.refused?.status === 503) progress.show(read.answer);
            else if (!read) {
              progress.stop();
              link("reconnecting");
            }
          }
        }
        await sleep(awayMs, undefined, { signal: on }).catch(() => {});
      }
    };
    const talk = (signal) => talkOf(async (after) => (await call(cli, target, QUIET, "GET", `/runs/${encodeURIComponent(runId)}/timeline?after=${after}&wait_ms=0`, undefined, { signal }).catch(() => undefined))?.answer, signal);
    const back = againCommand(say, values, runId, agent);
    const parkOnClose = async ({ code, reason }) => {
      if (!runsEnd(code, reason)) return;
      const answer = await endRead(async (signal) => (await readRun(signal))?.answer, true);
      if (endOf(answer) === "stopped" || questionOf(answer)?.pause) return parkOf(answer);
    };
    const running = runPiTui({ runId, back, attach, post, ended, talk, talkMs: watchMs, parkOnClose, pausing: (tui) => (pausing = tui) });
    // The TUI's own handlers are in place (SIGTERM and SIGHUP leave it): the start's are off.
    starting?.off();
    const how = await running;
    holdUnheard();
    clearTimeout(watch);
    reads.abort();
    if ((how.unsentStop || how.unsureStop) && how.ended === undefined && how.closed?.code !== 1000 && how.signal !== "SIGHUP") {
      const outcome = how.unsureStop ? "the run may not have got your stop" : "the stop was not sent";
      io.stderr.write(`${say}: ${outcome}. To stop the run, use agentrun runs stop ${inertPlain(runId)}${targetFlags(values)}\n`);
    }
    // Left by a SIGTERM or SIGHUP: a run this command started that never sent the TUI anything is cancelled too;
    // otherwise the run goes on. A terminal hung up (SIGHUP) takes nothing.
    if (how.left === "signal") {
      if (!heard && ownRun) await ownRun("its terminal never attached", how.signal === "SIGHUP" ? QUIET : io);
      return 1;
    }
    // What became of the last message typed is the last line said.
    const done = (code) => {
      if (how.unsent) io.stderr.write(`${say}: your last message was not sent: the run was not ready.\n`);
      if (how.unsure) io.stderr.write(`${say}: the run may still have taken your last message: read it before you send it again.\n`);
      return code;
    };
    if (capLine) io.stderr.write(`${capLine}\n`);
    // A socket the server closed with 1000: the run's end when its read says so (read for its words alone, END_READ_MS),
    // or the server's close said it.
    let finished = how.ended ?? (GOES_ON.has(how.parked) ? { status: how.parked } : undefined);
    if (how.closed?.code === 1000) {
      const runEnded = how.closed.reason === "the run ended";
      const answer = await endRead(async (signal) => (await readRun(signal))?.answer, runEnded);
      unsaid.push(...refused(answer));
      const status = endOf(answer);
      if (status || runEnded) finished = { status, run: answer };
    }
    for (const line of unsaid) io.stderr.write(`${line}\n`);
    if (finished) {
      io.stderr.write(`${say}: run ${runId} ended${finished.status ? ` (${finished.status})` : ""}: its pi session with it${endReason(finished.run)}${goOn(finished.status, back)}\n`);
      return done(0);
    }
    if (how.paused) {
      io.stderr.write(`${say}: run ${runId} stays paused; a message wakes it. To attach again: ${back}\n`);
      return done(0);
    }
    if (how.closed || how.failed) {
      const { code, reason } = how.closed ?? {};
      const refused = !how.failed && refusedClose(how.closed);
      const words = how.failed ? shown(how.failed.message ?? how.failed).replace(/^agentrun: /, "") : code === 1009 ? "a message was too large for the run's connection, so the server closed it. The run goes on." : refused ? shown(reason) || "Attaching a terminal to this run was refused." : unheard.signal.aborted ? unheardWords : `the server closed the run's connection (${code}${reason ? `: ${shown(reason)}` : ""}).`;
      // Closed before the run sent the TUI anything: a run this command started is cancelled, as at a refused wait.
      const cancelled = !heard && ownRun;
      if (cancelled) await ownRun(unheard.signal.aborted ? "its terminal never attached" : undefined);
      io.stderr.write(`${say}: ${words}\n${cancelled || refused ? "" : `  To attach again: ${back}\n`}`);
      return done(1);
    }
    if (waiting || how.parked === "question") {
      io.stderr.write(`${say}: run ${runId} ${waiting ?? "waits for you in the console"}, and goes on once it has your answer. To attach again then: ${back}\n`);
      return done(0);
    }
    io.stderr.write(`${say}: run ${runId} keeps its conversation, so you can continue with ${back}\n`);
    return done(0);
  },
};
