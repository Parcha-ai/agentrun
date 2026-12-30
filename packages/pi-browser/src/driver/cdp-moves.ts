// The raw-CDP driver's actions that need no snapshot: scroll, wait and back. Each is this file's own page function or a
// browser command, never an agent's code, and answers one line as the actions by id do (vendor/browser-use-pi/ax.ts).
import { BrowserFailureError, refusedError } from "../core/custody.js";
import { browserFailure } from "../core/failures.js";
import { MAX_WAIT_S, SCROLL_TO, type MoveAction } from "../core/moves.js";
import type { AxHelpers } from "../vendor/browser-use-pi/ax.js";
import { CDPConnectionClosedError, type CDP } from "../vendor/browser-use-pi/cdp.js";
import type { Page } from "../vendor/browser-use-pi/page.js";

/** How long back has to show the earlier page. */
const BACK_MS = 30_000;
/** How long the page has to say what it shows, before and after a wait: a busy page holds neither the wait nor a stop. */
const PROBE_MS = 1_000;
/** A page that loads more as it is scrolled often asks for it a moment later: what counts as quiet after a scroll. */
const SCROLL_QUIET_MS = 300;
const SCROLL_SETTLE_MS = 3_000;
/** How much longer a page that a scroll took to its bottom is watched before it is said not to have grown: it may ask for
 *  more after the quiet has passed, or draw what it got later than that. */
const GROWTH_LOOK_MS = 400;
/** How long a page has to hear of its scroll: one that draws no frames (a tab behind another) never does. */
const HEARD_MS = 1_000;
const LOAD_SETTLE_MS = 3_000;

/** A tab's blank starting page, the browser's own new-tab page included: back never lands on it. */
const BLANK = /^($|about:blank|chrome:|chrome-search:)/i;

type Driven = { cdp: CDP; page: Page; ax: AxHelpers; signal: AbortSignal | undefined };

const stopped = () => Object.assign(new Error("the action was stopped"), { name: "AbortError" });
export function throwIfStopped(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw stopped();
}

/** Resolves after `ms`; rejects with an AbortError as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(stopped());
    const abort = () => { clearTimeout(timer); reject(stopped()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** What the page answers within `ms`, else undefined. A stop ends it, and a dropped connection is thrown as one. */
async function soon<T>(answer: Promise<T>, ms: number, signal: AbortSignal | undefined): Promise<T | undefined> {
  const over = new AbortController();
  try {
    return await Promise.race([
      answer.catch((error: unknown) => {
        if (error instanceof CDPConnectionClosedError) throw error;
        return undefined;
      }),
      pause(ms, signal ? AbortSignal.any([signal, over.signal]) : over.signal).then(() => undefined),
    ]);
  } finally {
    over.abort();
  }
}

/** Why a run's scrolls and waits are refused before any of its actions runs, or undefined: a value the schema would not
 *  admit (not every harness checks it), or more waiting than one call may do. */
export function movesRefusal(actions: readonly { op: string }[]): string | undefined {
  let total = 0;
  for (const action of actions as readonly MoveAction[]) {
    if (action.op === "scroll" && !SCROLL_TO.includes(action.to)) return `scroll takes "to": ${SCROLL_TO.map((to) => `"${to}"`).join(", ")}, not ${JSON.stringify(action.to)}. Nothing was run.`;
    if (action.op !== "wait") continue;
    if (typeof action.seconds !== "number" || !(action.seconds >= 0 && action.seconds <= MAX_WAIT_S)) return `wait takes "seconds", a number up to ${MAX_WAIT_S}, not ${JSON.stringify(action.seconds)}. Nothing was run.`;
    total += action.seconds;
  }
  return total > MAX_WAIT_S ? `One run call waits at most ${MAX_WAIT_S} seconds in all, and these actions wait ${total}. Nothing was run. Wait again in another call.` : undefined;
}

export async function wait({ page, ax, signal }: Driven, seconds: number): Promise<string> {
  const before = await soon(ax.probe(page), PROBE_MS, signal);
  await pause(seconds * 1000, signal);
  const after = await soon(ax.probe(page), PROBE_MS, signal);
  // The page moved to another document meanwhile: an id after this names nothing of it, and fails as a stale snapshot.
  if (after && ax.taken && ax.taken.doc !== after.doc) ax.forget();
  return `[ok] wait ${seconds} s -> ${after ? await ax.change(before, after) : "the page is busy and has not answered yet"}`;
}

/**
 * The element to scroll. By id (`this` is its node): the nearest panel that holds it, through shadow roots and same-origin
 * frames, else its document. With none: the document, or, when that does not scroll (it fits, or its overflow is hidden, as
 * an app's shell or a page under a dialog has it), the main panel: the largest that holds what is at the middle of the
 * screen, else the largest in view. Null when nothing scrolls.
 */
const SCROLLER_JS = `function(byId){
  const styleOf = (e) => e.ownerDocument.defaultView.getComputedStyle(e);
  const rootOf = (d) => d.scrollingElement || d.documentElement;
  const tall = (e) => e.clientHeight > 0 && e.scrollHeight - e.clientHeight > 1;
  // The viewport takes the root's overflow, or the body's where the root's is visible.
  const rolls = (d) => {
    const html = styleOf(d.documentElement).overflowY;
    const view = html === 'visible' && d.body ? styleOf(d.body).overflowY : html;
    return !/hidden|clip/.test(view) && tall(rootOf(d));
  };
  const panel = (e) => {
    const d = e.ownerDocument;
    if (!tall(e) || e === d.documentElement || e === rootOf(d)) return false;
    if (e === d.body && styleOf(d.documentElement).overflowY === 'visible') return false;
    if (!byId && e.tagName === 'TEXTAREA') return false;
    return /auto|scroll|overlay/.test(styleOf(e).overflowY);
  };
  const up = (n) => n.assignedSlot || n.parentElement || n.getRootNode().host || null;
  const holders = (node) => {
    const found = [];
    for (let at = node; at; ) {
      for (let n = at; n; n = up(n)) if (n.nodeType === 1 && panel(n)) found.push(n);
      const d = at.ownerDocument, frame = d.defaultView.frameElement;
      if ((frame || byId) && rolls(d)) found.push(rootOf(d));
      at = frame;
    }
    return found;
  };
  if (byId) return holders(this)[0] || null;
  if (rolls(document)) return rootOf(document);
  const seen = (e) => {
    const box = e === rootOf(e.ownerDocument) ? e.ownerDocument.defaultView.frameElement : e;
    const r = box.getBoundingClientRect(), w = box.ownerDocument.defaultView;
    return Math.max(0, Math.min(r.right, w.innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, w.innerHeight) - Math.max(r.top, 0));
  };
  const within = (root) => [...root.querySelectorAll('*')].flatMap((e) => (e.shadowRoot ? [e, ...within(e.shadowRoot)] : [e]));
  const largest = (list) => list.reduce((best, e) => (best && seen(best) >= seen(e) ? best : e), null);
  let x = innerWidth / 2, y = innerHeight / 2, hit = document.elementFromPoint(x, y);
  for (let depth = 0; hit && depth < 50; depth++) {
    let inner = hit.shadowRoot ? hit.shadowRoot.elementFromPoint(x, y) : null;
    if ((!inner || inner === hit) && hit.contentDocument) {
      const r = hit.getBoundingClientRect();
      x -= r.x + hit.clientLeft;
      y -= r.y + hit.clientTop;
      inner = hit.contentDocument.elementFromPoint(x, y);
    }
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return largest(hit ? holders(hit) : []) || largest(within(document).filter((e) => panel(e) && seen(e) > 0 && e.checkVisibility({ checkVisibilityCSS: true })));
}`;

/** Where a scroller is: how far from its top, its content's height, and how much of it shows. A column-reverse panel (a
 *  chat) counts its scrollTop down from 0 at its bottom, so its top is at `lo`. */
const PLACE = `
  const d = this.ownerDocument, w = d.defaultView, root = this === (d.scrollingElement || d.documentElement);
  const style = w.getComputedStyle(this);
  const lo = !root && /flex/.test(style.display) && style.flexDirection === 'column-reverse' ? this.clientHeight - this.scrollHeight : 0;
  const place = () => ({ top: this.scrollTop - lo, height: this.scrollHeight, view: this.clientHeight });`;
const PLACE_JS = `function(){${PLACE}
  return this.isConnected ? place() : null;
}`;
/** Moves the scroller once, at once whatever the page's smooth scrolling says: about a screen, or to its top or bottom as
 *  they are now. The page hears of it at its next frame (waited for at most HEARD_MS), and what it does a moment
 *  later runs on its own timers: a slow page is late with both, so the quiet's length is waited out on the page's clock. */
const SCROLL_JS = `async function(to){${PLACE}
  const from = place(), screen = Math.max(1, Math.round(Math.min(this.clientHeight, w.innerHeight) * 0.9));
  const top = { down: from.top + screen, up: from.top - screen, top: 0, bottom: from.height - from.view }[to];
  let done;
  const heard = new Promise((resolve) => { done = resolve; });
  w.addEventListener('scroll', done, { capture: true, once: true });
  this.scrollTo({ top: top + lo, behavior: 'instant' });
  let drew = false;
  if (Math.abs(place().top - from.top) >= 1) {
    setTimeout(done, ${HEARD_MS});
    drew = (await heard) !== undefined;
    await new Promise((resolve) => setTimeout(resolve, ${SCROLL_QUIET_MS}));
  }
  w.removeEventListener('scroll', done, { capture: true });
  const label = (this.getAttribute('aria-label') || this.id || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
  return { from, heard: drew, at: place(), panel: root && !w.frameElement ? null : (root ? 'frame' : this.tagName.toLowerCase()) + (label ? ' ' + JSON.stringify(label) : '') };
}`;
/** Ends at the first frame whose content is taller than \`height\`, or after \`ms\`. */
const GROWTH_JS = `async function([height, ms]){
  const w = this.ownerDocument.defaultView;
  await new Promise((resolve) => {
    let over = false;
    const end = () => { over = true; resolve(); };
    const timer = setTimeout(end, ms);
    const look = () => {
      if (over) return;
      if (this.isConnected && this.scrollHeight - height <= 1) return void w.requestAnimationFrame(look);
      clearTimeout(timer);
      end();
    };
    look();
  });
}`;
type Place = { top: number; height: number; view: number };

const placeWords = ({ top, height, view }: Place): string => {
  const [above, below] = [Math.max(0, Math.round(top)), Math.max(0, Math.round(height - view - top))];
  if (below <= 1) return `at the bottom, ${above} px down`;
  return above <= 1 ? `at the top, ${below} px more below` : `${above} px down, ${below} px more below`;
};

/** `node`: the backend node id that the action's snapshot id names. */
export async function scroll({ page, ax, signal }: Driven, { to, id }: { to: (typeof SCROLL_TO)[number]; id?: string }, node: number | undefined): Promise<string> {
  const held: string[] = [];
  const on = async (objectId: string, fn: string, argument: unknown, returnByValue: boolean) => {
    const answer = await page.cdp("Runtime.callFunctionOn", { objectId, functionDeclaration: fn, arguments: [{ value: argument }], returnByValue, awaitPromise: true });
    if (answer.exceptionDetails) throw new Error(`scroll failed: ${String(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text).split("\n")[0]}`);
    return answer.result;
  };
  const handle = (object: { objectId?: string }) => { if (object.objectId) held.push(object.objectId); return object.objectId; };
  const said = `scroll ${to}${id ? ` at [${id}]` : ""}`;
  try {
    let scroller: string | undefined;
    if (node === undefined) {
      const answer = await page.cdp("Runtime.evaluate", { expression: `(${SCROLLER_JS}).call(null, false)`, timeout: page.connection.timeoutMs });
      if (answer.exceptionDetails) throw new Error(`scroll failed: ${String(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text).split("\n")[0]}`);
      scroller = handle(answer.result);
    } else {
      const element = handle((await page.cdp<{ object: { objectId?: string } }>("DOM.resolveNode", { backendNodeId: node })).object);
      if (!element) throw new Error(`${said} failed: Node unavailable.`);
      scroller = handle(await on(element, SCROLLER_JS, true, false));
    }
    if (!scroller) return `[ok] ${said} -> nothing moved: ${id ? "nothing that holds this element scrolls" : "nothing on this page scrolls"}`;
    // Requests are followed and dialogs answered from here on: what the page starts as it scrolls is seen.
    await ax.settle({ capMs: 0 });
    const since = Date.now();
    const { from, at, panel, heard } = (await on(scroller, SCROLL_JS, to, true)).value as { from: Place; at: Place; panel: string | null; heard: boolean };
    const deadline = Date.now() + SCROLL_SETTLE_MS;
    const left = () => Math.max(0, deadline - Date.now());
    const settle = (heldSince?: number) => ax.settle({ capMs: left(), quietMs: SCROLL_QUIET_MS, since, heldSince });
    await settle();
    const what = panel ? "panel" : "page";
    const moved = Math.abs(at.top - from.top) >= 1;
    const measure = () => on(scroller, PLACE_JS, undefined, true).then((result) => result.value as Place | null, (error: unknown) => {
      if (error instanceof CDPConnectionClosedError) throw error;
      return null;
    });
    let now = await measure();
    // A tab that draws no frames never heard of the scroll, so nothing in it answers one: it is not watched longer.
    if (to === "bottom" && !panel && heard && now && now.height - from.height <= 1) {
      const ms = Math.min(GROWTH_LOOK_MS, left());
      const looked = Date.now();
      await soon(on(scroller, GROWTH_JS, [from.height, ms], true), ms, signal);
      now = await measure();
      // A page that grew, or had a request at work during the look, is waited for until it is quiet, and what it asked for
      // during the look until it is answered. A page that only keeps changing is not: it did not grow.
      const { pending, net = 0 } = await ax.settle({ capMs: 0 });
      if (now && (now.height - from.height > 1 || pending || net >= looked)) {
        await soon(settle(looked), left(), signal);
        now = await measure();
      }
    }
    if (!now) return `[ok] ${said} -> the page replaced what was scrolled: take a snapshot`;
    const grew = Math.round(now.height - from.height);
    return `[ok] ${said} -> the ${what}${panel ? ` (${panel})` : ""} ${moved ? "is now" : "did not move: it is"} ${placeWords(now)}; the ${what} ${grew > 1 ? `grew by ${grew} px` : "did not grow"}`;
  } finally {
    for (const objectId of held) void page.cdp("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

type Entry = { id: number; url: string };
type History = { currentIndex: number; entries: Entry[] };

/**
 * Goes back one entry of this tab's history. Chrome can answer the command, and name the earlier entry as the current one,
 * before the navigation commits, so the move is known by the page's own event: a new document (one restored from the
 * back/forward cache too), or, in a single-page app, the same document at the earlier address. A form's result comes from
 * the browser's copy; Chrome sends no form again here, and shows an error page when it kept none.
 */
export async function back({ cdp, page, ax, signal }: Driven, openerUrl: () => Promise<string | undefined>): Promise<string> {
  const deadline = Date.now() + BACK_MS;
  const history = () => page.cdp<History>("Page.getNavigationHistory");
  const { currentIndex, entries } = await history();
  const [from, to] = [entries[currentIndex], entries[currentIndex - 1]];
  if (!from || !to || entries.slice(0, currentIndex).every((entry) => BLANK.test(entry.url))) {
    const opener = await openerUrl();
    throw refusedError(`There is no earlier page in this tab, so back left the page where it is.${opener && !BLANK.test(opener) ? ` Another tab opened this one, from ${opener}: to return to that page, open it with a goto action.` : ""}`);
  }
  const before = await soon(ax.probe(page), PROBE_MS, signal);
  const { frameTree } = await page.cdp<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
  // Dialogs are answered from here on (a beforeunload would hold the navigation), by the observer the listener below wraps.
  await ax.settle({ capMs: 0 });
  throwIfStopped(signal);

  const previous = cdp.observeEvent;
  const over = new AbortController();
  const landed = new Promise<{ shown: boolean }>((resolve) => {
    cdp.observeEvent = (method, raw, session) => {
      previous?.(method, raw, session);
      if (session !== page.sessionId) return;
      // Two entries at one address are one page whose frame, or whose state alone, moves back.
      if (method === "Page.frameNavigated") {
        const { frame } = raw as { frame: { parentId?: string; unreachableUrl?: string } };
        if (!frame.parentId || from.url === to.url) resolve({ shown: !frame.unreachableUrl });
      } else if (method === "Page.navigatedWithinDocument") {
        const { frameId, url } = raw as { frameId: string; url: string };
        if (from.url === to.url || (frameId === frameTree.frame.id && url === to.url)) resolve({ shown: true });
      }
    };
  });
  let arrived: { shown: boolean } | undefined;
  ax.forget();
  try {
    const sent = page.cdp("Page.navigateToHistoryEntry", { entryId: to.id });
    arrived = await Promise.race([
      landed,
      sent.then(() => landed),
      pause(deadline - Date.now(), signal ? AbortSignal.any([signal, over.signal]) : over.signal).then(() => undefined),
    ]);
  } finally {
    over.abort();
    cdp.observeEvent = previous;
    // Stopped, or out of time: the navigation is dropped, so it does not move the page later, under the next call.
    if (!arrived) await soon(page.cdp("Page.stopLoading"), PROBE_MS, undefined).catch(() => undefined);
  }
  if (!arrived) {
    // The history can name the earlier entry while the page still shows the later one, so it never makes this a success.
    const now = await soon(history(), PROBE_MS, signal);
    const where = now?.entries[now.currentIndex]?.id === from.id ? "so the page is where it was" : "and the tab may show either page: take a snapshot before you act";
    throw Object.assign(new Error(`back: ${to.url} did not load within ${BACK_MS / 1000} s, ${where}.`), { name: "TimeoutError" });
  }
  if (!arrived.shown) {
    throw new BrowserFailureError(browserFailure("command_failed", `back reached ${to.url}, but the browser could not show it. If it was the result of a submitted form, the form was not sent again, and reloading this page would send it: open the page you need with a goto action instead.`, { effect: "possibly_effected" }));
  }

  let ready: string | undefined;
  while (Date.now() < deadline) {
    ready = await soon(page.evaluate(() => document.readyState as string), PROBE_MS, signal);
    if (ready && ready !== "loading") break;
    await pause(100, signal);
  }
  const left = Math.min(LOAD_SETTLE_MS, Math.max(0, deadline - Date.now()));
  const settled = await soon(ax.settle({ capMs: left }), left + PROBE_MS, signal);
  const after = settled?.probe ?? (await soon(ax.probe(page), PROBE_MS, signal));
  return `[ok] back -> ${after ? await ax.change(before, after) : `navigated to ${to.url}`}${ready && ready !== "loading" ? "" : " (still loading)"}`;
}
