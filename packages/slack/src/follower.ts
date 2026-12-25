// One follower per run: it reads the run's timeline (SSE, through the client's runs.follow, which resumes a dropped
// connection where it left off) and shows each stretch of work in the run's thread. The agent's words stream into one
// message (thread.post of an async iterable: the SDK's native chat.startStream / appendStream / stopStream, or post and
// edit where Slack offers no stream), each tool call is a task in it and the status line; a wait posts the question, or
// a card that links the approval to the console; the end makes the stream end on the whole final answer, or says the
// run failed or was stopped, in one line. The follower ends with the run's timeline (the server ends the stream once a
// run is over and every row is in); a message to a run that ended starts it again, from where it stopped.
import { Actions, Card, CardText, LinkButton, type Thread } from "chat";
import { pause, type AgentRunLink } from "./agentrun.js";
import { oneLine, safeDelta, slackSafe } from "./escape.js";
import { Projection, rest, type Action, type Page } from "./projection.js";

type Log = (line: string) => void;

/** A chunk the stream takes: text, or a task update for Slack's task list. */
type Chunk = string | { type: "task_update"; id: string; title: string; status: "pending" | "in_progress" | "complete" | "error" };

/** An async iterable that yields what is pushed, until it is closed. */
class Queue<T> implements AsyncIterable<T> {
  readonly #items: T[] = [];
  #wake: (() => void) | undefined;
  #closed = false;
  push(item: T): void {
    if (this.#closed) return;
    this.#items.push(item);
    this.#wake?.();
  }
  close(): void {
    this.#closed = true;
    this.#wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      if (this.#items.length) {
        yield this.#items.shift()!;
        continue;
      }
      if (this.#closed) return;
      await new Promise<void>((resolve) => (this.#wake = resolve));
      this.#wake = undefined;
    }
  }
}

/** The message a stretch of work streams into. */
interface OpenStream {
  kind: "open";
  followUp: number;
  queue: Queue<Chunk>;
  done: Promise<unknown>;
  /** The text pushed so far, unescaped. */
  text: string;
}

type StreamState = { kind: "closed" } | OpenStream | { kind: "failed"; followUp: number };
type StreamEvent = { kind: "chunk" } | { kind: "rejected"; queue: Queue<Chunk> } | { kind: "close" };

interface Followed {
  runId: string;
  projection: Projection;
  /** Where the timeline was read to (its next_after). */
  cursor?: number;
  /** The thread to post in: the one the latest message came from (it names the person the native stream is for). */
  thread: Thread;
  stream: StreamState;
  followUp: number;
  active?: Promise<void>;
  /** A message was sent to the run and its new stretch has not shown up yet: until when to keep looking for it. */
  awaitUntil?: number;
  /** The wait last shown, so a page read again never posts it twice. */
  shownWait?: string;
}

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
/** How long a message to a run that ended waits for the run to start its new stretch. */
const AWAIT_MS = 30_000;

export class Followers {
  readonly #runs = new Map<string, Followed>();
  readonly #link: AgentRunLink;
  readonly #log: Log;
  readonly #stop = new AbortController();

  constructor(link: AgentRunLink, log: Log) {
    this.#link = link;
    this.#log = log;
  }

  /** Whether this bridge follows `runId` now. */
  knows(runId: string): boolean {
    return this.#runs.has(runId);
  }

  /** Follow `runId` in `thread`, a message having just reached it. A run not followed now that is older than that
   *  message (one whose follower ended, or that this bridge followed before it restarted) shows only what comes after
   *  `since`, the firing's time. */
  follow(runId: string, thread: Thread, { since, picked }: { since?: number; picked?: boolean } = {}): void {
    let run = this.#runs.get(runId);
    if (!run) {
      run = { runId, thread, stream: { kind: "closed" }, followUp: 0, projection: new Projection(picked ? { since } : {}) };
      this.#runs.set(runId, run);
    }
    run.thread = thread;
    run.followUp++;
    run.awaitUntil = Date.now() + AWAIT_MS;
    if (!run.active) {
      const followed = run;
      followed.active = this.#follow(followed).finally(() => (followed.active = undefined));
    }
  }

  /** Stops following every run, each stream closed. */
  async close(): Promise<void> {
    this.#stop.abort();
    const runs = [...this.#runs.values()];
    for (const run of runs) if (run.stream.kind === "open") run.stream.queue.close();
    await Promise.allSettled(runs.map((run) => run.active));
    await Promise.allSettled(runs.map((run) => run.stream.kind === "open" ? run.stream.done : undefined));
  }

  async #follow(run: Followed): Promise<void> {
    const signal = this.#stop.signal;
    let failures = 0;
    while (!signal.aborted) {
      try {
        for await (const page of this.#link.client.runs.follow(run.runId, { ...(run.cursor !== undefined ? { after: run.cursor } : {}), signal })) {
          failures = 0;
          run.cursor = page.next_after;
          const actions = run.projection.apply(page as unknown as Page);
          // The message's stretch is under way once the run works again, or once its rows show (a follow-up done
          // between two reads).
          if (!TERMINAL.has(page.status) || actions.length) run.awaitUntil = undefined;
          for (const action of actions) {
            try {
              await this.#show(run, action);
            } catch (error) {
              this.#log(`run ${run.runId}: could not post to Slack: ${(error as Error).message}`);
            }
          }
        }
      } catch (error) {
        if (signal.aborted) break;
        failures++;
        this.#log(`run ${run.runId}: reading its timeline failed: ${(error as Error).message}`);
        if (failures >= 3) {
          this.#forget(run);
          await this.#close(run);
          await this.#post(run, `I lost this run's timeline (${slackSafe(oneLine((error as Error).message))}). <${this.#link.consoleUrl(run.runId)}|Open it in the console>.`);
          return;
        }
        await pause(1_000 * failures, signal);
        continue;
      }
      // The run ended. A message sent to it a moment ago may not have reopened it yet: look again until its new stretch
      // starts, for a while.
      if (run.awaitUntil === undefined || Date.now() >= run.awaitUntil) break;
      await pause(300, signal);
    }
    this.#forget(run);
    await this.#close(run);
  }

  /** A follower that ends lets its run go (no await before it, so a message that comes after it starts a new one): the
   *  next message to the run picks it up as a restarted bridge does, from the firing that reached it. */
  #forget(run: Followed): void {
    if (this.#runs.get(run.runId) === run) this.#runs.delete(run.runId);
  }

  async #show(run: Followed, action: Action): Promise<void> {
    if (action.kind === "text") return this.#push(run, action.text);
    if (action.kind === "task") {
      const title = slackSafe(oneLine(action.title, 120));
      this.#moveStream(run, { kind: "chunk" })?.queue.push({ type: "task_update", id: action.id, title, status: action.status });
      if (action.status === "in_progress") await run.thread.startTyping(`Running ${title}…`).catch(() => undefined);
      return;
    }
    if (action.kind === "wait") {
      await this.#close(run);
      return this.#wait(run);
    }
    if (action.status === "completed") {
      const view = await this.#link.run(run.runId, this.#stop.signal);
      const more = rest(action.streamed, action.answer, view.result?.final_answer);
      if (more) this.#push(run, more);
      await this.#close(run);
      return view.text_not_ready && !action.streamed && !action.answer ? this.#unshown(run, view.text_not_ready.message) : undefined;
    }
    await this.#close(run);
    if (action.status === "cancelled") return this.#post(run, "The run was stopped.");
    const view = await this.#link.run(run.runId, this.#stop.signal);
    if (view.text_not_ready) return this.#unshown(run, view.text_not_ready.message);
    const why = view.error?.message ? `: ${slackSafe(oneLine(view.error.message, 300))}` : ".";
    return this.#post(run, `The run failed${why} <${this.#link.consoleUrl(run.runId)}|Open it in the console>.`);
  }

  /** More of the agent's words, made safe, into the stretch's stream. */
  #push(run: Followed, text: string): void {
    const stream = this.#moveStream(run, { kind: "chunk" });
    if (!stream) return;
    const delta = safeDelta(stream.text, stream.text + text);
    stream.text += text;
    if (delta) stream.queue.push(delta);
  }

  /** Owns the Slack post and queue for the current stretch. The timeline cursor stays at the pages we read. */
  #moveStream(run: Followed, event: StreamEvent): OpenStream | undefined {
    const stream = run.stream;
    switch (event.kind) {
      case "close":
        run.stream = { kind: "closed" };
        if (stream.kind !== "open") return;
        stream.queue.close();
        return stream;
      case "rejected":
        if (stream.kind !== "open" || stream.queue !== event.queue) return;
        run.stream = { kind: "failed", followUp: stream.followUp };
        stream.queue.close();
        return;
      case "chunk": {
        if (stream.kind === "open") return stream;
        // A failed post may already be visible in Slack. A newer follow-up can start a new post for new chunks.
        if (stream.kind === "failed" && stream.followUp === run.followUp) return;
        const queue = new Queue<Chunk>();
        const followUp = run.followUp;
        const done = run.thread.post(queue as AsyncIterable<string>).catch((error: Error) => {
          this.#moveStream(run, { kind: "rejected", queue });
          this.#log(`run ${run.runId}: streaming to Slack failed: ${error.message}`);
        });
        const opened: OpenStream = { kind: "open", queue, done, followUp, text: "" };
        run.stream = opened;
        return opened;
      }
    }
  }

  /** The stretch's stream ended, once Slack has it all. */
  async #close(run: Followed): Promise<void> {
    const stream = this.#moveStream(run, { kind: "close" });
    if (stream) await stream.done;
  }

  async #post(run: Followed, text: string): Promise<void> {
    await run.thread.post(text).catch((error: Error) => this.#log(`run ${run.runId}: posting to Slack failed: ${error.message}`));
  }

  /** Words of the run's that can't be shown yet: `said`, and where they are read once they can. */
  async #unshown(run: Followed, said: string): Promise<void> {
    return this.#post(run, `${slackSafe(oneLine(said, 300))} <${this.#link.consoleUrl(run.runId)}|Open it in the console>.`);
  }

  /** What the run waits on, posted once: a question to answer in the thread, or a card that opens the run in the console
   *  (an approval, its spend cap, a browser hand-over). */
  async #wait(run: Followed): Promise<void> {
    // The projection has counted this wait as shown, so no later page brings it again: the read rides out an outage,
    // and one it cannot ride out is said, with the run's link, rather than leaving the run waiting unseen.
    let view;
    try {
      view = await this.#link.run(run.runId, this.#stop.signal);
    } catch (error) {
      if (this.#stop.signal.aborted) return;
      this.#log(`run ${run.runId}: reading what it waits on failed: ${(error as Error).message}`);
      return this.#post(run, `The run waits on you, but I could not read on what (${slackSafe(oneLine((error as Error).message, 300))}). <${this.#link.consoleUrl(run.runId)}|Open it in the console>.`);
    }
    if (view.status !== "input_required") return;
    const pending = view.pending;
    const key = pending ? `${pending.kind}:${"id" in pending ? pending.id : "asked_at" in pending ? pending.asked_at : "at" in pending ? pending.at : ""}` : `stopped:${view.updated_at}`;
    if (run.shownWait === key) return;
    run.shownWait = key;
    if (view.text_not_ready) return this.#unshown(run, view.text_not_ready.message);
    const open = Actions([LinkButton({ url: this.#link.consoleUrl(run.runId), label: "Open in console" })]);
    if (pending?.kind === "question") return this.#post(run, `*Question:* ${slackSafe(pending.question)}\nReply in this thread to answer.`);
    if (pending?.kind === "approval") {
      const what = pending.summary ?? pending.args_preview;
      await run.thread.post(Card({
        title: "Needs approval",
        children: [
          CardText(`The run wants to use *${slackSafe(oneLine(pending.tool, 120))}*${pending.destructive ? ", which can change or delete things" : ""}.`),
          ...(what ? [CardText(slackSafe(oneLine(what, 500)))] : []),
          CardText("Approve or deny it in the console; the run goes on once you do."),
          open,
        ],
      }));
      return;
    }
    if (pending?.kind === "budget") {
      await run.thread.post(Card({ title: "Waiting on its spend cap", children: [CardText(slackSafe(oneLine(pending.said, 500))), open] }));
      return;
    }
    if (pending?.kind === "browser") {
      await run.thread.post(Card({ title: "Waiting on you in its browser", children: [CardText(slackSafe(oneLine(pending.instruction, 500))), open] }));
      return;
    }
    return this.#post(run, "The run stopped and waits. Reply in this thread to go on.");
  }
}
