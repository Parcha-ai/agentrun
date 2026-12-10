// The agent's sends through its browser, as a host counts them (BrowserExtensionOptions.sends): a form submitted, a post,
// a message, a signup. A send is an agent input action (an action of `run` that types, clicks, presses, fills or selects,
// marked by the driver: DriverOptions.input) followed, while it runs or within SEND_WINDOW_MS after it, by at least one
// request of resourceType Document, XHR or Fetch whose method is not GET, HEAD or OPTIONS, to any site, the page's own
// included. A form's POST navigation is one such request (a Document POST). One action is one send however many requests
// it starts: the first such request asks the host's meter (SendMeter.admit), and the action's others follow its answer.
// Requests no action precedes (a page's polling, its timers), Ping and beacon requests, and GETs (a GET form included) are
// never sends: the page keeps reading as before.
//
// A meter that may refuse (`holds`) has every Document, XHR and Fetch request paused (Fetch, at its Request stage) until
// it is weighed: a GET, or a request outside an action's window, is let go at once; a send the meter refuses is failed
// before it leaves (BlockedByClient), and its words are kept for the model (told). A meter that never refuses only
// watches (Network), so a browser whose host counts its sends and caps none pauses nothing.
//
// The watch opens its own DevTools socket, attached to every page, frame and worker of the browser as each starts (new
// ones start paused until it is on), beside the driver's: the driver's commands are not seen here, so the driver says when
// an action starts and ends. Nothing about a send leaves this module but its host: never a URL, a path, a header or a body.
import { BrowserFailureError } from "./custody.js";
import { openDial } from "./dial.js";
import { browserFailure } from "./failures.js";
import type { AttachTarget } from "./host.js";

/** What the host's meter is asked of a send: the host it goes to, the hostname of its first request alone. */
export type SendAsk = { readonly host: string };
/** The host's meter of the agent's sends. `admit` answers undefined to let the send go, or the words that refuse it (the
 *  model reads them); it is asked once per action that sends. A throw refuses the send, as unweighed. `holds`: whether it
 *  may ever refuse: false, the browser's requests are only watched, never paused, and its answers are not read. */
export type SendMeter = { readonly holds: boolean; admit(send: SendAsk): Promise<string | undefined> };

/** How long after an action ends a request it started still counts as its send. */
export const SEND_WINDOW_MS = 3_000;
/** What the model is told of a send the meter could not weigh: refused, as unweighed. */
export const SEND_UNWEIGHED = "This browser send could not be counted, so it was not made. Continue without sending, or tell the user.";
/** The resource types a send's request may have: a navigation (a form's POST among them), an XHR, a fetch. */
const SEND_TYPES = ["Document", "XHR", "Fetch"] as const;
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
/** The targets whose requests are watched: what a page runs. */
const WATCHED = new Set(["page", "iframe", "worker", "shared_worker", "service_worker"]);
const EXTENSION = "chrome-extension://";
/** How long one command to the browser may go unanswered while the watch attaches. */
const SETUP_MS = 10_000;
/** A command's failure that says its target is gone (a frame removed, a page closed while it was attached): nothing of it
 *  is left to watch. */
const TARGET_GONE = /session with given id not found|no target with given id|target closed|not attached to an active page/i;
/** What the model is told of an action the driver did not do because the watch was lost. */
export const SEND_WATCH_LOST = "The browser's send watch was lost, so this action was not done: what it sends could not be counted. Call the browser again to reconnect.";

type Message = { id?: number; method?: string; params?: any; result?: any; error?: { message: string }; sessionId?: string };
/** One agent action: from its start until `until` (open while the driver acts), and the meter's answer for its send once
 *  a request asked (true: it goes). */
type Action = { until: number; decision?: Promise<boolean> };

/** A URL's hostname, without a trailing dot; undefined for one that names none. */
function hostOf(url: string): string | undefined {
  try {
    const host = new URL(url).hostname.replace(/\.$/, "");
    return host === "" ? undefined : host;
  } catch {
    return undefined;
  }
}

export class SendWatch {
  private next = 1;
  private readonly pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  private readonly inflight = new Set<Promise<unknown>>();
  private action: Action | null = null;
  private readonly words: string[] = [];
  /** The targets this watch is attached to. */
  private readonly attached = new Set<string>();
  closed = false;

  private constructor(private readonly ws: WebSocket, private readonly meter: SendMeter, private readonly windowMs: number) {}

  /** Attached to every page, frame and worker of `target`'s browser, those that start later included (each paused until it
   *  is watched). A watch that cannot attach throws, and holds nothing. */
  static async open(target: AttachTarget, meter: SendMeter, { windowMs = SEND_WINDOW_MS }: { windowMs?: number } = {}): Promise<SendWatch> {
    const ws = openDial(target);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("the browser's send watch could not reach the browser"));
    });
    const watch = new SendWatch(ws, meter, windowMs);
    // A throw in a socket listener ends the process: a frame the watch cannot read is dropped.
    ws.onmessage = (event) => { try { watch.receive(JSON.parse(String(event.data))); } catch {} };
    ws.onclose = () => {
      watch.closed = true;
      for (const p of watch.pending.values()) p.reject(new Error("the browser's send watch closed"));
      watch.pending.clear();
    };
    try {
      // New targets start paused, so nothing they send leaves before they are watched; the pages already open are attached
      // here, those the auto-attach did not reach.
      await watch.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: meter.holds, flatten: true });
      await new Promise((r) => setTimeout(r, 150));
      const listed = ((await watch.send("Target.getTargets")) as { targetInfos?: Array<{ targetId: string; type: string }> } | undefined)?.targetInfos;
      for (const t of Array.isArray(listed) ? listed : []) {
        if (t.type === "page" && !watch.attached.has(t.targetId)) await watch.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
      }
      // The pages open now are watched before the watch is used: one whose requests could not be held closed it.
      await watch.settled(SETUP_MS);
      if (watch.closed) throw new Error("the browser's send watch could not hold a page's requests");
      return watch;
    } catch (error) {
      watch.close();
      throw error;
    }
  }

  /** An agent input action starts now: a request it starts counts as its send until the returned end, and SEND_WINDOW_MS
   *  after it. A later action replaces it. */
  input(): () => void {
    // A lost watch counts nothing: the action is not done, and the session is attached again at the next call.
    if (this.closed) throw new BrowserFailureError(browserFailure("browser_unavailable", SEND_WATCH_LOST, { retryable: true }));
    const action: Action = { until: Number.POSITIVE_INFINITY };
    this.action = action;
    return () => {
      if (action.until === Number.POSITIVE_INFINITY) action.until = Date.now() + this.windowMs;
    };
  }

  /** Resolves once every send asked so far is weighed, or `ms` passes. */
  async settled(ms = 5_000): Promise<void> {
    if (!this.inflight.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled([...this.inflight]), new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
    clearTimeout(timer);
  }

  /** The words of each send refused since the last call, once each. */
  told(): string[] {
    return [...new Set(this.words.splice(0))];
  }

  close(): void {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }

  private send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`the browser did not answer ${method}`)); }, SETUP_MS);
      this.pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
      try { this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error as Error); }
    });
  }

  private receive(m: Message): void {
    if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) p?.reject(new Error(m.error.message)); else p?.resolve(m.result);
      return;
    }
    if (m.method === "Target.attachedToTarget") this.track(this.setup(m.params));
    else if (m.method === "Fetch.requestPaused") this.track(this.paused(m.sessionId!, m.params));
    else if (m.method === "Network.requestWillBeSent" && !m.params.redirectResponse) this.track(this.seen(m.params));
  }

  /** Every command is sent before any answer is awaited, and the resume goes last: a paused target answers commands only
   *  after it resumes. */
  private async setup({ sessionId, targetInfo, waitingForDebugger }: { sessionId: string; targetInfo: { targetId: string; type: string; url: string }; waitingForDebugger: boolean }): Promise<void> {
    const { targetId, type, url } = targetInfo;
    this.attached.add(targetId);
    const watched = WATCHED.has(type) && !url.startsWith(EXTENSION);
    const steps: Array<Promise<unknown>> = [];
    // A dedicated worker's requests are paused in the page that runs it, as the effect observer holds them.
    const held = watched && this.meter.holds && type !== "worker";
    if (held) steps.push(this.send("Fetch.enable", { patterns: SEND_TYPES.map((resourceType) => ({ urlPattern: "*", resourceType, requestStage: "Request" })) }, sessionId));
    else if (watched && !this.meter.holds) steps.push(this.send("Network.enable", {}, sessionId));
    if (WATCHED.has(type) || type === "tab") steps.push(this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: this.meter.holds, flatten: true }, sessionId));
    if (waitingForDebugger) steps.push(this.send("Runtime.runIfWaitingForDebugger", {}, sessionId));
    const [hold] = await Promise.allSettled(steps);
    // A live target whose requests could not be held would send past the meter: the watch is lost, and the browser is
    // attached again (with a new watch) before anything else is done in it. A target already gone holds nothing.
    if (held && hold?.status === "rejected" && !this.closed && !TARGET_GONE.test(String((hold.reason as Error)?.message ?? hold.reason))) this.close();
  }

  /** The action a request at `now` is a send of, if any: a send-shaped request inside the latest action's window. */
  private actionOf(method: string, resourceType: string | undefined, now: number): Action | null {
    if (SAFE.has(method.toUpperCase()) || !(SEND_TYPES as readonly (string | undefined)[]).includes(resourceType)) return null;
    const action = this.action;
    return action && now <= action.until ? action : null;
  }

  /** Whether `action`'s send goes: the meter is asked once, at its first request to a host; its other requests follow. */
  private decide(action: Action, url: string): Promise<boolean> {
    if (!action.decision) {
      const host = hostOf(url);
      action.decision = (async () => {
        let refused: string | undefined;
        try {
          refused = host === undefined ? SEND_UNWEIGHED : await this.meter.admit({ host });
        } catch {
          refused = SEND_UNWEIGHED;
        }
        if (refused !== undefined && this.meter.holds) this.words.push(refused);
        return refused === undefined;
      })();
    }
    return action.decision;
  }

  private async paused(sessionId: string, p: { requestId: string; resourceType?: string; request: { method: string; url: string } }): Promise<void> {
    const action = this.actionOf(p.request.method, p.resourceType, Date.now());
    let go = true;
    try {
      if (action) go = await this.decide(action, p.request.url);
    } finally {
      // A request the watch paused is always answered: one it cannot weigh is refused, never left waiting.
      await this.send(go ? "Fetch.continueRequest" : "Fetch.failRequest", go ? { requestId: p.requestId } : { requestId: p.requestId, errorReason: "BlockedByClient" }, sessionId).catch(() => undefined);
    }
  }

  private async seen(p: { type?: string; request: { method: string; url: string } }): Promise<void> {
    const action = this.actionOf(p.request.method, p.type, Date.now());
    if (action) await this.decide(action, p.request.url);
  }

  private track(work: Promise<unknown>): void {
    const done = work.catch(() => undefined).finally(() => this.inflight.delete(done));
    this.inflight.add(done);
  }
}
