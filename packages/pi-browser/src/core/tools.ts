import { setImmediate as yieldToLoop } from "node:timers/promises";
import { BrowserFailureError, QueuedReconnectAbort, FenceRefusal, refusedError, loadedNoPage, passedThrough, type AttachedSession, type BrowserDriver, type CustodyPort, type ToolOutput } from "./custody.js";
import { defaultInline, type EvidenceRecord, type EvidenceSink } from "./evidence.js";
import type { Decisions, PageVerdict } from "./decisions.js";
import { fetchDownloads, type DownloadsWorkspace } from "./downloads.js";
import { asPartial, browserFailure, classifyBrowserError, partialOf, transportFactOf, type BrowserFailure, type PartialRun } from "./failures.js";
import type { WorkspaceFiles } from "./host.js";
import { workspacePathRefusal } from "./files.js";
import { createRepeatGuard, type RepeatGuard } from "./guard.js";
import { regionOf, type Locate } from "./clip.js";
import { captureWithinBudget, SCREENSHOT_MAX_BASE64_BYTES, SCREENSHOT_MAX_EDGE_PX, tilesOf, type BudgetedScreenshot, type Capture, type PictureRule, type ScreenshotOptions } from "./images.js";
import { decodeEntities } from "./entities.js";
import { FrameScan } from "./page-scan.js";
import { dropOnLoop, htmlMarkdown, READ_DEADLINE_MS, READ_MAX_CHARS, shownOnLoop, thousands } from "./read-page.js";
import { orderFacts, receiptFacts, sha256Hex } from "./receipts.js";
import { scrubPageUrl, type Redact } from "./redact.js";
import { UNANSWERED_CALL } from "./unanswered.js";
import { pageNotice, wallFailure, wallOf } from "./web.js";
import type { Geo, PendingEffectFacts, ReleaseReason } from "./host.js";
import { ACTION, RUN_NEEDS_ACTIONS, type MoveAction } from "./moves.js";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...body: string[]) => unknown;

/** How a function expression begins: `function`, `async function`, an arrow's parameter list or single parameter. */
const FUNCTION_START = /^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;

/** `run` code is the body of an async function with `page`, `context` and `browser` in scope. Code written instead as one
 *  function expression (`async () => { ... }`) would only define that function and return nothing, so such code is
 *  called: a function with no parameters is awaited and its value returned, and one that declares parameters fails
 *  with the body form spelled out. The code counts as one function expression when it begins like one and the parser
 *  compiles the whole of it as a single expression (compiled, never run). Any other code reaches the driver unchanged. */
export function runnableCode(code: string): string {
  const expression = code.trim().replace(/;+$/, "").trimEnd();
  if (!FUNCTION_START.test(expression)) return code;
  try { new AsyncFunction(`return (\n${expression}\n);`); } catch { return code; }
  return [
    `const __runCode = (\n${expression}\n);`,
    "if (typeof __runCode === \"function\") {",
    "  if (__runCode.length > 0) throw new TypeError(\"run code is a function that takes parameters. Write the steps as the code itself (the body of a function): page, context and browser are already in scope, and `return` gives a value back.\");",
    "  return await __runCode();",
    "}",
  ].join("\n");
}

/** One action of a run's batch that every driver takes, as the contract's schema admits it. */
export type RunAction =
  | { op: "goto"; url: string }
  | { op: "click"; id: string }
  | { op: "hover"; id: string }
  | { op: "fill"; id: string; value: string }
  | { op: "type"; id: string; text: string; delay?: number }
  | { op: "press"; id: string; key: string }
  | { op: "select"; id: string; values: string | string[] };
/** One action of a run's batch on an actions-only driver (`DriverFactory.actionsOnly`), as its schema admits it. */
export type PageAction = RunAction | MoveAction;

export type PageDriver = BrowserDriver & {
  snapshot(options?: { includeIframes?: boolean }): Promise<string>;
  /** `checked`: an action after the first of a run of several, sent alone (driving-guard sends a batch one action at a time)
   *  after the whole batch was checked against the page's snapshot: the page's address, which the batch's own earlier
   *  actions may have moved (a same-page link), is not checked against the snapshot again. Its ids still are.
   *  `signal`, given to an actions-only driver alone: the run was stopped or a person took the browser over, so a wait ends
   *  (with an AbortError) and no further action starts. */
  run(input: { code?: string; actions?: RunAction[]; checked?: true; rest?: number; signal?: AbortSignal }): Promise<unknown>;
  /** Whether the last `run` moved the driver to another tab (it followed a tab the page opened, or left one that
   *  closed): the batch's actions after it name the old tab's ids, so driving-guard sends none of them. `rest`, given to
   *  `run`, is how many of the batch's actions follow the ones it was sent, for its answer to say they were not run.
   *  Optional: a driver that never changes tabs has neither. */
  movedTab?(): boolean;
  /** The page's URL, cheaply: no page content is read. */
  url(): Promise<string>;
  /** Drops every snapshot's element ids, so an action by an old id fails as a stale snapshot (a person changed the page, whatever its URL). Optional:
   *  a driver without ids has none to drop. */
  forgetSnapshots?(): void;
  /** Checks a run's actions against the page's latest snapshot (every id there, the page still its address) without
   *  sending any, failing as `run` would. Optional: a driver without it sends a run's actions as one batch. */
  checkActions?(actions: RunAction[]): Promise<void>;
  screenshot(options: ScreenshotOptions): Promise<{ data: string; mimeType: string }>;
  /** Where an element or the viewport is now (see clip.ts); an element is scrolled into view first. Absent: no region can be placed. */
  locate?: Locate;
  /** The page as it stands; `contentType` is the document's MIME type (`application/pdf` for Chrome's PDF viewer), when the driver reads it. */
  page(): Promise<{ url: string; title: string; text: string; html: string; contentType?: string }>;
  setInputFiles?(selector: string, file: { name: string; mimeType: string; buffer: Uint8Array }): Promise<void>;
};

export type ToolCall = { callId: string; conversationId: number; signal: AbortSignal | undefined; label: string; redact: Redact; evidence: EvidenceSink; classifyPage?: Decisions["classifyPage"]; guardRead?: Decisions["guardRead"]; workspace?: DownloadsWorkspace; files?: WorkspaceFiles;
  /** The sub-agent calling (BrowserExtensionOptions.caller); absent for the lead. */
  caller?: string;
  /** The browser's driver takes actions only (its factory's own mark): no text the call answers names code, and the driver is given the signal. */
  actionsOnly?: true };
export type ToolImpl<D extends BrowserDriver = BrowserDriver, A = unknown> = (args: A, port: CustodyPort<D>, call: ToolCall) => Promise<ToolOutput>;
/** Each browser tool's arguments, as its contract's schema admits them. */
export type BrowserToolArgs = {
  snapshot: { includeIframes?: boolean };
  run: { code?: string; actions?: PageAction[] };
  screenshot: { fullPage?: boolean; type?: "png" | "jpeg"; quality?: number; ask?: string; clip?: { x: number; y: number; width: number; height: number }; id?: string; selector?: string; save_as?: string };
  browser_read: { what?: (typeof WHATS)[number] };
  browser_release: Record<string, never>;
  browser_relaunch: { verified?: boolean; geolocation?: Geo };
  browser_downloads: Record<string, never>;
  browser_request_handoff: { request_id: string; instruction: string; completion_condition: string };
  browser_upload: { path?: string; selector?: string };
};
export type BrowserToolImpls<D extends BrowserDriver = BrowserDriver> = { [K in keyof BrowserToolArgs]: ToolImpl<D, BrowserToolArgs[K]> };

type Session = AttachedSession<PageDriver>;
/** Where a page tool's evidence was filed. */
type Receipt = { path: string | null; bodyLine: number | null; bodyPath: string | null; sha256: string };
type Read = { body: string; extractor?: EvidenceRecord["facts"]["extractor"]; ext: string };

const WHATS = ["markdown", "text", "html", "url", "title"] as const;
const DROPPED_RUN = "The connection to your browser session dropped; the session is still open, and your next browser call reconnects to it with its pages and cookies. This run may have acted before the drop: take a snapshot to see the page before running again.";
const DROPPED_FOR_GOOD = "The connection to your browser session dropped and could not be re-established, though the session is still open. Call browser_relaunch for a fresh session (its pages and cookies are gone), or use web_fetch.";
const HUNG_PAGE = "After a fresh connection to your browser session, the page still did not answer this call: the page itself is stuck, not the browser. Call browser_relaunch for a fresh session (its pages and cookies are gone), then open the page again.";
const DROPPED_RELEASED = "The connection to your browser session dropped and could not be re-established, so that session was released: a session that stops answering keeps running and billing. Your next browser call opens a fresh one, without the old pages or cookies; browser_relaunch opens it now. Or use web_fetch.";
const KEPT_FOR_PERSON = "The browser is held for a person, and its connection could not be re-established; it is kept for them. Wait for them to finish, or use web_fetch.";
const TAB_DROPPED = "Your browser tab stopped answering and was closed; the session is the run's and stays open. Your next browser call opens a new blank tab in it: navigate there again.";
const RECONNECTED_LATE = browserFailure("browser_unavailable", "The browser reconnected too late for this read. Retry the read on the open session.", { retryable: true });
const RELAUNCH_NEXT = { action: "browser_relaunch" as const, note: "Call browser_relaunch for a fresh session now, or make your next browser call, which opens one." };
/** The same remedy for a session custody did not release (a stuck page, or a release that failed): the next ordinary call would use it. */
const RELAUNCH_ONLY = { action: "browser_relaunch" as const, note: "Call browser_relaunch for a fresh session; this one is still attached, and your next browser call would use it." };
/** A dropped connection the provider still runs is reconnected on a backoff, within one budget: 90 s or the call's own end,
 *  whichever comes first. A try starts only when a whole one still fits (Stagehand's 60 s init deadline plus the attach
 *  around it), so every try that starts ends inside the budget. */
type ReconnectTimings = { budgetMs: number; tryMs: number; backoffMs: readonly number[] };
const RECONNECT: ReconnectTimings = { budgetMs: 90_000, tryMs: 61_000, backoffMs: [1_000, 3_000] };
const pause = (ms: number, signal: AbortSignal | undefined) => new Promise<void>((resolve) => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", done, { once: true });
});
const text = (value: unknown, isError = false): ToolOutput =>
  ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], ...(isError ? { isError: true } : {}) });
const withNews = (news: string, body: string) => (news ? `${news}\n\n${body}` : body);
const cutNotice = "\n\n(The page reached the browser read limit. The rest was not read.)";
const withheldRead = (news: string, delivery: { withheld: string; retryable?: true }, ran = false) => {
  const message = withNews(news, delivery.withheld) + (ran ? "\nThe code already ran. Check its effects before repeating it." : "");
  const out = delivery.retryable ? text(browserFailure("blocked", message, { retryable: true, effect: ran ? "possibly_effected" : "none" }), true) : text(message);
  return ran ? out : { ...out, details: { withheld: true } };
};
const showRead = (body: string, delivery: { limit?: number; show(text: string): string }) =>
  delivery.show(delivery.limit === undefined ? body : body.slice(0, delivery.limit) + cutNotice);
type Lost = { method: string; url: string };
const LOST = Symbol("lost requests");
/** An action's error carries the requests its call lost (`lost` is filled by the flush in the `finally` that follows the
 *  throw), so the failure answer still tells them. */
const withLost = (error: unknown, lost: Lost[]): unknown => {
  const carrier = error !== null && typeof error === "object" ? error : Object.assign(new Error(String(error)), { cause: error });
  Object.defineProperty(carrier, LOST, { value: lost, configurable: true });
  return carrier;
};
const REFUSED_SENDS = Symbol("refused sends");
/** A failed run's error carries the words of the sends its actions had refused (sends.ts) before it failed, so its
 *  failure answer tells them. */
const withRefusedSends = (error: unknown, words: string[]): unknown => {
  if (!words.length) return error;
  const carrier = error !== null && typeof error === "object" ? error : Object.assign(new Error(String(error)), { cause: error });
  Object.defineProperty(carrier, REFUSED_SENDS, { value: words, configurable: true });
  return carrier;
};
const refusedSendsOf = (error: unknown): string[] => (error !== null && typeof error === "object" ? ((error as { [REFUSED_SENDS]?: string[] })[REFUSED_SENDS] ?? []) : []);
const lostOf = (error: unknown): Lost[] => (error !== null && typeof error === "object" ? ((error as { [LOST]?: Lost[] })[LOST] ?? []) : []);
/** Told to a call whose page sent requests the browser lost before they left it (Chrome's network service restarted under
 *  them): they were not sent, so the model may send them again. */
export const lostRequests = (lost: readonly Lost[]): string =>
  `The browser lost ${lost.length === 1 ? "a request" : `${lost.length} requests`} your page made before ${lost.length === 1 ? "the request" : "they"} left the browser: ${lost.map((r) => `${r.method} ${r.url}`).join(", ")}. Chrome's network service restarted while ${lost.length === 1 ? "it was" : "they were"} on ${lost.length === 1 ? "its" : "their"} way, so ${lost.length === 1 ? "the request was" : "the requests were"} not sent. Make ${lost.length === 1 ? "it" : "them"} again if you still need ${lost.length === 1 ? "it" : "them"}.`;

/** Where a screenshot's `save_as` saves it and in which format, or why it is refused: a path relative to the workspace
 *  (workspacePathRefusal), its folders separated by "/" alone (as computer_screenshot's save_as), naming a .png, .jpg
 *  or .jpeg file, whose format agrees with `type` when it is given. A .png name asks for a PNG; a .jpg name leaves the
 *  capture as it was asked (a JPEG unless type says png, which is refused). */
export function savePlanOf(given: unknown, type: "png" | "jpeg" | undefined): { path: string; format: "png" | "jpeg" } | { refused: string } {
  const bad = workspacePathRefusal(given);
  if (bad) return { refused: `save_as: ${bad}` };
  // One separator, so the path the run's gate reads is the path written: a backslash is refused, never read as a "/".
  if ((given as string).includes("\\")) return { refused: `save_as separates folders with "/", never a backslash: not ${JSON.stringify(given)}` };
  const path = (given as string).split("/").filter((part) => part !== "" && part !== ".").join("/");
  const format = /\.png$/i.test(path) ? "png" : /\.jpe?g$/i.test(path) ? "jpeg" : null;
  if (!format || /(^|\/)\.(png|jpe?g)$/i.test(path)) return { refused: `save_as names a .png, .jpg or .jpeg file: not ${JSON.stringify(given)}` };
  if (type !== undefined && type !== format) return { refused: `save_as ${JSON.stringify(given)} names a ${format === "png" ? "PNG" : "JPEG"} file, and type asks for ${type === "png" ? "a PNG" : "a JPEG"}: give a name that matches type, or leave type out` };
  return { path, format };
}

/** The answer to a save_as on a host that gives the browser nowhere to write. */
const NO_WORKSPACE_TO_SAVE = "This host gives the browser no workspace to save a screenshot into, so save_as cannot be used here: the screenshot is not saved to your files. Take it without save_as; it is still filed as evidence.";
/** The last line of a screenshot taken without save_as, where the host could have saved it. */
export const NOT_SAVED_PASS_SAVE_AS = "Not saved to your files: pass save_as to save it.";
/** The same, on a host that gives the browser no workspace to save into. */
export const NOT_SAVED_NO_WORKSPACE = "Not saved to your files: this host gives the browser no workspace to save a screenshot into.";

/** Where tile `n` of a full page saved as `path` goes: its number before the extension (shots/home.png, tile 2:
 *  shots/home-2.png), in the same folder. */
export const numbered = (path: string, n: number): string => path.replace(/(\.[^./]+)$/, `-${n}$1`);

/** What became of a screenshot's save_as: saved at `path`, or not, with the reason in a word and in a sentence. */
export type SaveOutcome = { path: string; saved: true } | { path: string; saved: false; reason: "format_changed" | "refused"; message: string };

/** The capture's own bytes (the ones filed as evidence) written at the plan's path through the host's write, unless the
 *  capture came back in another format than the name says (a PNG whose size could not be read is retaken as a JPEG): a
 *  file whose bytes are not what its name says is never written. */
async function saveCapture(plan: { path: string; format: "png" | "jpeg" }, taken: "png" | "jpeg", bytes: Uint8Array, write: NonNullable<WorkspaceFiles["write"]>): Promise<SaveOutcome> {
  if (taken !== plan.format) {
    return { path: plan.path, saved: false, reason: "format_changed", message: `the browser's ${plan.format === "png" ? "PNG" : "JPEG"} could not be used and the capture was taken as a ${taken === "png" ? "PNG" : "JPEG"}, so it was not saved as ${plan.path}; save a .${taken === "png" ? "png" : "jpg"} name, or capture a smaller region (clip, id or selector)` };
  }
  const out = await write(plan.path, bytes).catch((error: unknown): { refused: string } => ({ refused: `${plan.path} could not be written: ${(error as Error)?.message ?? String(error)}` }));
  return "refused" in out ? { path: plan.path, saved: false, reason: "refused", message: out.refused } : { path: out.path, saved: true };
}

/** A read of a browser that has loaded no page yet: it is fresh, and the next step is to navigate, to the replaced
 *  session's last page when there is one. */
function freshBrowser(replaced: AttachedSession<unknown>["replaced"]): BrowserFailure {
  const why = replaced ? `it replaced the session released${replaced.at ? ` at ${replaced.at}` : ""} (${replaced.reason})` : "it was just opened";
  const go = replaced?.lastUrl ? `Navigate to the last page, ${replaced.lastUrl}, with run, then read again.` : "Navigate to the page you need with run, then read again.";
  return { ok: false, code: "not_content", retryable: true, effect: "none", message: `This browser is fresh and has loaded no page yet: ${why}. ${go}`, detail: "", next: { action: "drive_page", note: go } };
}
const pageUrl = (call: ToolCall, raw: string): string => scrubPageUrl(raw, call.redact);

const MAX_FRAMES = 5;
const FRAME_TEXT_CHARS = 200;
const FRAME_TEXT_READ_CHARS = 20_000;
const FRAME_SCAN_CHARS = 2_000_000;
/** How much of the page one step of the frame scan reads before it yields the event loop. */
const FRAME_STEP_CHARS = 32_768;
/** What the judge is shown of the page's frames, in document order: a frame's content is not in the page's text, so a page whose content sits in a challenge frame reads as empty without it. `frames` are the distinct origins (origin only: a
 *  frame's path and query can carry a token; http(s) only; a relative source resolves against the page's `<base href>` when it has one, as the browser does) and `frameText` what the page puts inside the frame elements (the fallback a browser
 *  does not render, where a block page keeps its message), collapsed to one line and cut at 200 characters. A frame is an element: markup inside a script, a comment, a noscript or a template is not one, so it neither counts nor takes one of the five.
 *  The first FRAME_SCAN_CHARS of the page are read in one linear scan (FrameScan), FRAME_STEP_CHARS at a time with the event loop yielded between steps, so a big page never holds it. A page that cannot be read gives none. */
async function framesOf(html: string, pageUrl: string, redact: Redact): Promise<{ frames: string[]; frameText: string[] }> {
  try {
    const scan = new FrameScan(await dropOnLoop(html.slice(0, FRAME_SCAN_CHARS)), decodeEntities, FRAME_TEXT_READ_CHARS);
    while (!scan.step(FRAME_STEP_CHARS)) await yieldToLoop();
    const { frames, base: baseHref } = scan.result();
    let base = pageUrl;
    if (baseHref) { try { base = new URL(baseHref, pageUrl).href; } catch { /* a base that does not parse: the page's own URL stands */ } }
    const origins = new Set<string>();
    const texts = new Set<string>();
    for (const frame of frames) {
      if (origins.size >= MAX_FRAMES && texts.size >= MAX_FRAMES) break;
      const source = frame.src?.trim();
      if (source && origins.size < MAX_FRAMES) {
        try {
          const url = new URL(source, base);
          if (url.protocol === "http:" || url.protocol === "https:") origins.add(redact(url.origin));
        } catch { /* a source that does not parse names no origin */ }
      }
      if (texts.size < MAX_FRAMES) {
        // Redacted WHOLE, then cut: a registered secret the cut split would no longer match, and half of it would reach the judge. The read bound is far past the cut, so nothing the cut keeps can straddle it.
        const text = redact(frame.text.replace(/\s+/g, " ").trim().slice(0, FRAME_TEXT_READ_CHARS)).slice(0, FRAME_TEXT_CHARS);
        if (text) texts.add(text);
      }
    }
    return { frames: [...origins], frameText: [...texts] };
  } catch { return { frames: [], frameText: [] }; }
}
/** The PDF a page shows in place of its text, or null. A document typed application/pdf is the PDF itself. A page with no text whose live
 *  markup (FrameScan over shownOnLoop: no comment, script or template, and no element the page hides) holds an `<embed>` or `<object>` typed application/pdf shows
 *  that element's http(s) source, resolved against the page's base. An element with no fetchable source (Chrome's own viewer,
 *  `src="about:blank"`) names the page itself, but only for a driver that reports no content type: an HTML page with such an element has
 *  no PDF to send anywhere, and is read as it is. */
async function pdfShown(page: { url: string; text: string; html: string; contentType?: string }): Promise<string | null> {
  const type = page.contentType?.split(";")[0].trim().toLowerCase();
  if (type === "application/pdf") return page.url;
  if (page.text.trim()) return null;
  try {
    const scan = new FrameScan(await shownOnLoop(page.html.slice(0, FRAME_SCAN_CHARS)), decodeEntities, 0);
    while (!scan.step(FRAME_STEP_CHARS)) await yieldToLoop();
    const { pdfs, base: baseHref } = scan.result();
    let base = page.url;
    if (baseHref) { try { base = new URL(baseHref, page.url).href; } catch { /* a base that does not parse: the page's own URL stands */ } }
    for (const source of pdfs) {
      try {
        const url = source?.trim() ? new URL(source.trim(), base) : null;
        if (url && (url.protocol === "http:" || url.protocol === "https:")) return url.href;
      } catch { /* a source that does not parse is not fetchable */ }
      if (type === undefined) return page.url;
    }
  } catch { /* a page that cannot be read shows no PDF */ }
  return null;
}
function pdfInViewer(url: string): BrowserFailure {
  const note = `Fetch ${url} with web_fetch, which reads a PDF's text and files it as evidence.`;
  return { ok: false, code: "not_content", retryable: false, effect: "none", message: `The browser is showing a PDF, ${url}, which browser_read cannot read: the page holds none of the document's text. ${note}`, detail: "", next: { action: "other_source", note } };
}
type Cut = NonNullable<Session["interrupted"]>;
/** How a page tool meets custody's journal: a replay-unsafe action carries its key; a look clears a refused cut. */
type Kind = { effect: string } | "look" | "read";
/** An effectful call the page never answered within its deadline: it may have acted, and the identical call is refused until a look. */
const UNANSWERED_EFFECT: Record<string, string> = {
  browser_upload: "The page did not answer your browser_upload in time, so the file may already be set. Look at the page with snapshot or browser_read before you upload it again.",
};
const unansweredEffect = (tool: string) => UNANSWERED_EFFECT[tool] ?? `The page did not answer your ${tool} call in time, so it may already have taken effect. Look at the page with snapshot or browser_read before you repeat it.`;
/** The refusal of an identical replay-unsafe action, by tool. */
const SAME: Record<string, string> = {
  run: "This is the same code, and it may already have taken effect, so it is not run again now: look at the page with snapshot or browser_read before you run this again.",
  browser_upload: "This is the same upload, and it may already have taken effect, so it is not repeated now: look at the page with snapshot or browser_read before you upload it again.",
};

/** The same, for a browser that takes actions only. */
const SAME_ACTIONS = "These are the same actions, and they may already have taken effect, so they are not run again now: look at the page with snapshot or browser_read before you run them again.";
const sameOf = (tool: string, call: ToolCall) => (tool === "run" && call.actionsOnly ? SAME_ACTIONS : SAME[tool] ?? SAME.run);

/** A cut `run` that was observed and sent nothing that left the browser is safe to run again. */
const harmlessRun = (p: Cut) => p.observed === true && !(p.sent ?? []).some((r) => r.held !== "denied");
/** A cut upload is never harmless: it sets a file into an input, which changes the page without any request, so an observer that saw none says nothing about whether the file is set. */
const harmlessUpload = (_p: Cut) => false;
const harmless = (p: Cut) => (p.tool === "browser_upload" ? harmlessUpload : harmlessRun)(p);

function interruptedNotice(p: Cut, now: string): string {
  const where = `Your ${p.tool ?? "run"} call ${p.callId}${p.url ? ` on ${p.url}` : ""}`;
  const sent = (p.sent ?? []).filter((r) => r.held !== "denied").map((r) => `${r.method} ${r.origin}${r.path}`);
  if (p.finished) {
    const head = `${where} ran, but the process stopped before its answer reached you`;
    if (harmless(p)) return `${head}; it sent no request that changes anything, so it is safe to run again. The page is now ${now}.`;
    if (sent.length) return `${head}, after it sent ${sent.join(", ")}; the page is now ${now}. Check on the page whether that landed before acting again, and do not send it again if it did.`;
    return `${head}, so what it did has taken effect; the page is now ${now}. Look at it with snapshot before acting again.`;
  }
  const head = `${where} was interrupted`;
  if (harmless(p)) return `${head} before it sent any request that changes anything; it is safe to run again. The page is now ${now}.`;
  if (sent.length) return `${head} after it sent ${sent.join(", ")}; the page is now ${now}. Check on the page whether that landed before acting again, and do not send it again if it did.`;
  return `${head} and may have taken effect; the page is now ${now}. Check it with snapshot before acting again.`;
}

const factsOf = (p: Cut, now: string): PendingEffectFacts => ({
  callId: p.callId, urlAtDispatch: p.url, urlNow: now, observed: p.observed === true,
  sent: p.watched ? (p.sent ?? []).map((r) => ({ method: r.method, url: `${r.origin}${r.path}`, held: r.held })) : null,
});

/** The page's main content as markdown (its first article, else main, else body: htmlMarkdown, off the event loop); the
 *  browser's own text when the conversion gives nothing, fails or runs past `deadlineMs`. A page cut before it was read
 *  says so on its last line. Rejects only with `signal`'s reason. */
async function markdown(html: string, fallback: string, signal: AbortSignal | undefined, deadlineMs: number): Promise<Read> {
  const read = await htmlMarkdown(html, { main: true, deadlineMs, ...(signal ? { signal } : {}) });
  if (!read?.text.trim()) return { body: fallback, extractor: "inner-text", ext: "txt" };
  const cut = read.truncated ? `\n\n(Cut: the page is ${thousands(read.html_chars!)} characters of HTML, and only the first ${thousands(READ_MAX_CHARS)} of its main content, scripts and styles aside, were read as markdown. browser_read with what: "text" gives all of its text.)` : "";
  return { body: read.text + cut, extractor: "readability-md", ext: "md" };
}

export function pageTools({ guards = new Map<number | string, RepeatGuard>(), reconnect: timings = RECONNECT, readDeadlineMs = READ_DEADLINE_MS, pictures }: {
  /** Each conversation's repeat guard; a host that owns the conversation's lifecycle passes it to evict one. */
  guards?: Map<number | string, RepeatGuard>;
  /** The reconnect timings, for tests; hosts keep the defaults. */
  reconnect?: ReconnectTimings;
  /** How long browser_read's markdown has before the browser's own text stands in (default READ_DEADLINE_MS), for tests. */
  readDeadlineMs?: number;
  /** What the host lets a screenshot be: none, in the words the model is answered with, or each within a limit. */
  pictures?: PictureRule;
} = {}): Pick<BrowserToolImpls<PageDriver>, "snapshot" | "run" | "screenshot" | "browser_read" | "browser_upload" | "browser_downloads"> {
  const limit = pictures && "maxBytes" in pictures ? pictures : undefined;
  // What one caller repeated says nothing of another: each sub-agent has a guard of its own.
  const guardOf = ({ conversationId, caller, redact, actionsOnly }: ToolCall) => {
    const key = caller === undefined ? conversationId : `${conversationId}\n${caller}`;
    return guards.get(key) ?? guards.set(key, createRepeatGuard(redact, actionsOnly)).get(key)!;
  };

  async function failureOf(error: unknown, effectful: boolean, port: CustodyPort<PageDriver>, call: ToolCall, action?: string): Promise<BrowserFailure> {
    if (error instanceof BrowserFailureError) return error.failure;
    const facts = { aborted: call.signal?.aborted === true, action, redact: call.redact };
    const first = classifyBrowserError(error, effectful, facts);
    if (first.code === "aborted" || first.code === "auth" || !(await port.ended().catch(() => false))) return first;
    return classifyBrowserError(error, effectful, { ...facts, sessionEnded: true });
  }

  /** A replay-unsafe action is journaled before it acts and marked finished after; the entry stays until a later call
   *  settles it, so a process that dies before pi commits the answer leaves a cut for the resumed run. A fence refusal
   *  before the driver receives a run or upload settles the entry as unsent, even if the driver validated the batch. */
  async function dispatched(tool: string, port: CustodyPort<PageDriver>, call: ToolCall, s: Session, key: string, action: () => Promise<ToolOutput>): Promise<ToolOutput> {
    const turn = () => journaled(tool, port, call, s, key, action);
    return port.exclusive ? port.exclusive(turn) : turn();
  }

  async function journaled(tool: string, port: CustodyPort<PageDriver>, call: ToolCall, s: Session, key: string, action: () => Promise<ToolOutput>): Promise<ToolOutput> {
    await port.dispatching({ callId: call.callId, ...(tool === "browser_upload" ? { tool } : {}), codeSha: key, url: s.record.lastUrl, observed: s.effects?.holding === true, watched: s.effects != null });
    const before = passedThrough(s.driver);
    let notSent = false;
    try { return await action(); } catch (error) {
      notSent = error instanceof FenceRefusal && before !== null && passedThrough(s.driver) === before;
      throw error;
    } finally { await (notSent ? port.settle(call.callId) : port.mark("finished", call.callId)).catch(() => undefined); }
  }

  /** Reconnects a dropped session: the first try at once, then each backoff step while a whole try still fits in the budget
   *  and the call lasts. A refusal that is not a dropped browser (an abort, credentials) ends the tries. */
  async function reconnect(port: CustodyPort<PageDriver>, call: ToolCall): Promise<{ session: Session } | { error: unknown } | { failure: BrowserFailure }> {
    const until = Date.now() + timings.budgetMs;
    let error: unknown = null;
    for (const wait of [0, ...timings.backoffMs]) {
      if (wait > 0) {
        // The next try must fit whole after its pause: a try is not bounded on our side, so one that could not finish in
        // the budget never starts.
        if (call.signal?.aborted || until - (Date.now() + wait) < timings.tryMs) break;
        await pause(wait, call.signal);
        if (call.signal?.aborted) break;
      }
      // The try's attach is bounded by what is left of the budget: one that waits on the browser (a connection held on
      // the way) stops there instead of running past it. The timer is a ref'd one, cleared when the try ends, so a
      // reconnect in progress keeps the process alive (AbortSignal.timeout's timer does not, and Node 22 then drains).
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(new DOMException("the reconnect's budget ran out", "TimeoutError")), Math.max(0, until - Date.now()));
      try {
        const session = await port.session(call.signal ? AbortSignal.any([call.signal, deadline.signal]) : deadline.signal);
        if (call.signal?.aborted) break;
        // An adapter can deliver a working session after the deadline. Keep it, but do not retry the read.
        if (deadline.signal.aborted || Date.now() >= until) return { failure: RECONNECTED_LATE };
        return { session };
      } catch (failed) { error = failed; } finally { clearTimeout(timer); }
      if (deadline.signal.aborted && !call.signal?.aborted) {
        // Checking an untried session for release would queue behind the very same busy turn.
        if (error instanceof QueuedReconnectAbort) return { failure: browserFailure("browser_unavailable", "The read timed out waiting for its turn to reconnect. Retry the read.", { retryable: true }) };
        error = new BrowserFailureError(browserFailure("browser_unavailable", "The browser did not answer a reconnect within its budget."));
        break;
      }
      if (notDropped(error)) break;
    }
    // A call cancelled while it reconnects ends aborted, whatever the last try failed with: the session is the run's, not
    // the cancelled call's, so it is never released for that.
    if (call.signal?.aborted) return { error: Object.assign(new Error("the call was cancelled while it reconnected"), { name: "AbortError" }) };
    return { error };
  }
  /** A failure no reconnect can help: an abort, credentials, a refusal, a replaced session, one held for a person. A
   *  provider that fails the attach (command_failed, timeout, rate_limited, browser_unavailable) is tried again. */
  const FINAL = new Set<string>(["aborted", "auth", "refused", "session_replaced", "waiting_for_human"]);
  const notDropped = (error: unknown) => FINAL.has(error instanceof BrowserFailureError ? error.failure.code : classifyBrowserError(error, false).code);

  async function perform(tool: string, args: unknown, port: CustodyPort<PageDriver>, call: ToolCall, kind: Kind, body: (s: Session, news: string) => Promise<ToolOutput>): Promise<ToolOutput> {
    const effect = typeof kind === "object" ? kind.effect : null;
    const effectful = effect !== null;
    const action = !effectful ? undefined : tool !== "run" ? `Your ${tool} call` : call.actionsOnly ? ACTION : undefined;
    const guard = guardOf(call);
    const refused = guard.check(tool, args);
    if (refused) return text(refused, true);
    // A cut is told once, on the call after it, whatever that call ends in. An identical action is refused until a look
    // that follows the refusal settles the cut.
    let news = "";
    let cut: Cut | null = null;
    let facts: PendingEffectFacts | null = null;
    // The first call after a release the model did not ask for: by what and when, beside the notice that says it.
    let previous: { released: true; reason: ReleaseReason; at: string | null } | null = null;
    const tell = (out: ToolOutput): ToolOutput => (facts || previous ? { ...out, details: { ...(out.details as object | undefined), ...(facts ? { pendingEffect: facts } : {}), ...(previous ? { previous_session: previous } : {}) } } : out);
    const done = (out: ToolOutput) => { guard.note(tool, args, null); return tell(out); };
    // The notice leads a failure, never after its own keys: a call told nothing else first reads it.
    // A run of several actions that dropped partway (driving-guard's partway): its failure says how many ran.
    let partial: PartialRun | undefined;
    // Requests the failed action's call lost: told in the failure's message and listed in details, as on success.
    let lostOnError: Lost[] = [];
    // The words of sends refused before the failed action's call failed: told in the failure's message too.
    let refusedOnError: string[] = [];
    const fail = (given: BrowserFailure) => {
      const failure = partial ? asPartial(given, partial) : given;
      guard.note(tool, args, failure);
      const extra = [...(lostOnError.length ? [lostRequests(lostOnError)] : []), ...refusedOnError];
      const told = extra.length ? { ...failure, message: [failure.message, ...extra].join(" ") } : failure;
      const out = tell(text(news ? { notice: news, ...(previous ? { previous_session: previous } : {}), ...told } : told, true));
      return lostOnError.length ? { ...out, details: { ...(out.details as object | undefined), lost: lostOnError } } : out;
    };
    let cuts: Cut[] = [];
    // A look after a refusal settles every refused cut in the chain whose warning a saved answer had already told; one this call is
    // telling stays until a later look, so a process that dies before this answer is saved tells it again.
    const looked = async (out: ToolOutput) => {
      if (kind === "look" && !out.details?.withheld) { guard.looked(); for (const each of cuts) if (each.refused && each.told) await port.settle(each.callId); }
      return done(out);
    };
    try {
      const s = await port.session();
      // A send the page made after an earlier call had answered, refused since (sends.ts), is told first.
      news = [s.notice ?? "", ...(s.sends?.told() ?? [])].filter(Boolean).join(" ");
      if (s.notice && s.replaced) previous = { released: true, reason: s.replaced.reason, at: s.replaced.at };
      cut = s.interrupted;
      cuts = s.cuts ?? (cut ? [cut] : []);
      // A cut that sent nothing, told by an answer that was saved, is over.
      if (cut?.told && harmless(cut)) { await port.settle(cut.callId); cuts = cuts.filter((each) => each !== cut); cut = null; }
      // The cut this action would repeat: any in the chain. A repeat of a newer one while an older is still to be told is
      // refused about itself, with its own notice and facts; the older one is told by the next call.
      const repeated = effect === null ? null : cuts.find((each) => each.codeSha === effect && !harmless(each)) ?? null;
      if (repeated && repeated !== cut) {
        facts = factsOf(repeated, pageUrl(call, await s.driver.url().catch(() => "gone")));
        if (!repeated.told) {
          news = [news, interruptedNotice(repeated, facts.urlNow)].filter(Boolean).join(" ");
          await port.mark("told", repeated.callId, call.callId);
        }
        await port.mark("refused", repeated.callId);
        return done(text(browserFailure("effect_unknown", `${news ? `${news} ` : ""}${sameOf(tool, call)}`, { retryable: true, effect: "possibly_effected" }), true));
      }
      const same = repeated !== null;
      // The same action as one the page never answered in this process: refused like a cut, until a look.
      const held = effect !== null && guard.held(tool, effect);
      if (cut && (!cut.told || same)) facts = factsOf(cut, pageUrl(call, await s.driver.url().catch(() => "gone")));
      if (cut && !cut.told) {
        news = [news, interruptedNotice(cut, facts!.urlNow)].filter(Boolean).join(" ");
        // Told by this call: it counts once this call's answer, carrying the facts, is saved, so a process that dies first
        // leaves the cut to be told again.
        await port.mark("told", cut.callId, call.callId);
      }
      if ((cut && same) || held) {
        if (cut && same) await port.mark("refused", cut.callId);
        return done(text(browserFailure("effect_unknown", `${news ? `${news} ` : ""}${sameOf(tool, call)}`, { retryable: true, effect: "possibly_effected" }), true));
      }
      return await looked(effect === null ? await body(s, news) : await dispatched(tool, port, call, s, effect, () => body(s, news)));
    } catch (error) {
      partial = partialOf(error);
      lostOnError = lostOf(error);
      refusedOnError = refusedSendsOf(error);
      const failure = await failureOf(error, effectful, port, call, action);
      if (failure.code !== "browser_unavailable" || error instanceof BrowserFailureError) return fail(failure);
      // A dropped CDP connection to a session the provider still runs: a read reconnects and runs once more; a run, which
      // may have acted, is not repeated.
      await port.dropped().catch(() => undefined);
      if (effectful && transportFactOf(error).errorName === UNANSWERED_CALL) {
        guard.hold(tool, effect!);
        return fail({ ...failure, effect: "possibly_effected", retryable: true, message: unansweredEffect(tool) });
      }
      if (effectful) return fail({ ...failure, retryable: true, message: DROPPED_RUN });
      const reconnected = await reconnect(port, call);
      if ("failure" in reconnected) return fail(reconnected.failure);
      if ("session" in reconnected) {
        try { return await looked(await body(reconnected.session, news)); } catch (retried) {
          const failure = await failureOf(retried, effectful, port, call, action);
          // The browser answered the reconnect, so a call it leaves unanswered again is the page's, not an unreachable browser.
          return fail(failure.code === "browser_unavailable" && transportFactOf(retried).errorName === UNANSWERED_CALL ? { ...failure, retryable: false, message: HUNG_PAGE, next: RELAUNCH_ONLY } : failure);
        }
      }
      const refused = await failureOf(reconnected.error, effectful, port, call, action);
      if (refused.code === "aborted" || refused.code === "auth") return fail(refused);
      // Release an unreachable session unless a person needs it or another call has already reconnected.
      const left = await port.unreachable().catch(() => null);
      if (left?.reconnected) return fail(RECONNECTED_LATE);
      if (left?.kept) return fail({ ...refused, code: "browser_unavailable", retryable: false, message: KEPT_FOR_PERSON });
      if (left?.tabClosed) return fail({ ...refused, code: "browser_unavailable", retryable: true, message: TAB_DROPPED });
      return fail({ ...refused, code: "browser_unavailable", retryable: false, message: left?.released ? DROPPED_RELEASED : DROPPED_FOR_GOOD, next: left?.released ? RELAUNCH_NEXT : RELAUNCH_ONLY });
    }
  }

  async function file(s: Session, call: ToolCall, record: Omit<EvidenceRecord, "facts"> & { facts: Omit<EvidenceRecord["facts"], "sha256"> }): Promise<Receipt> {
    const facts = orderFacts({ ...record.facts, ...receiptFacts({ body: record.body, session: s.record, recorded: s.recorded }) });
    const filed = await call.evidence.file(call.label, { ...record, facts });
    return { path: filed?.path ?? null, bodyLine: filed?.bodyLine ?? null, bodyPath: filed?.bodyPath ?? null, sha256: facts.sha256 };
  }

  return {
    snapshot: (args, port, call) => perform("snapshot", args ?? {}, port, call, "look", async (s, news) => {
      const snapshot = await s.driver.snapshot(args ?? {});
      if (!call.guardRead) return text(withNews(news, snapshot));
      const body = call.redact(snapshot);
      const delivery = await call.guardRead({ callId: call.callId, url: pageUrl(call, await s.driver.url()), form: "snapshot", text: body }, call.signal);
      if ("withheld" in delivery) return withheldRead(news, delivery);
      return text(withNews(news, showRead(body, delivery)));
    }),

    run: async (args, port, call) => {
      if ((args?.code === undefined) === (args?.actions === undefined)) {
        return text(browserFailure("refused", call.actionsOnly ? RUN_NEEDS_ACTIONS : "run requires exactly one of code or actions"), true);
      }
      const codeSha = sha256Hex(JSON.stringify(args.code ?? args.actions));
      return perform("run", args, port, call, { effect: codeSha }, async (s, news) => {
        const sent: Array<{ method: string; url: string; held: string | null }> = [];
        const lost: Lost[] = [];
        const stop = s.effects?.record((row) => { sent.push({ method: row.method, url: call.redact(`${row.origin}${row.path}`), held: row.held }); return port.journal(row); },
          (request) => { lost.push({ method: request.method, url: call.redact(`${request.origin}${request.path}`) }); }, call.signal);
        let value: unknown;
        try {
          // The schema offers scroll, wait and back for an actions-only driver alone.
          const input = args.code !== undefined ? { code: runnableCode(args.code) } : { actions: args.actions as RunAction[] | undefined };
          value = await s.driver.run(call.actionsOnly && call.signal ? { ...input, signal: call.signal } : input);
        } catch (error) {
          // A send refused before a later action failed is told in the failure, not left for a call that may not come.
          await s.sends?.settled();
          throw withRefusedSends(withLost(error, lost), s.sends?.told() ?? []);
        } finally {
          await s.effects?.flush(call.signal).catch(() => undefined);
          stop?.();
        }
        // What the actions sent and the host refused (sends.ts): weighed before the answer, and told in it.
        await s.sends?.settled();
        const refusedSends = s.sends?.told() ?? [];
        const url = await s.driver.url().catch(() => null);
        // Compared as custody keeps it, so a page with a query value never looks new on every run.
        if (url && scrubPageUrl(url, call.redact) !== s.record.lastUrl) { guardOf(call).moved(); await port.navigated(url); }
        const reported = args.actions !== undefined && value && typeof value === "object" && typeof (value as { url?: unknown }).url === "string" ? { ...(value as object), url: pageUrl(call, (value as { url: string }).url) } : value;
        let shown = typeof reported === "string" ? reported : reported === undefined ? "(run completed; the code returned no value: end it with `return <value>` to get one back)" : JSON.stringify(reported, null, 2) ?? String(reported);
        const notices = [...(lost.length ? [lostRequests(lost)] : []), ...refusedSends];
        const details = sent.length || lost.length ? { details: { ...(sent.length ? { sent } : {}), ...(lost.length ? { lost } : {}) } } : {};
        if (args.code !== undefined && call.guardRead && shown && (typeof reported === "string" || (reported !== null && typeof reported === "object"))) {
          const body = call.redact(shown);
          const page = { callId: call.callId, url: url ? pageUrl(call, url) : "", form: "run", text: body };
          let delivery;
          try {
            delivery = await call.guardRead(page, call.signal);
          } catch {
            delivery = { withheld: "this page was withheld: the page guard is unavailable. Retry the read.", retryable: true } as const;
          }
          if ("withheld" in delivery) {
            const notice = [news, ...notices].filter(Boolean).join("\n\n");
            return { ...withheldRead(notice, delivery, true), ...details };
          }
          shown = showRead(body, delivery);
        }
        return { ...text(withNews(news, [shown, ...notices].join("\n\n"))), ...details };
      });
    },

    screenshot: (args, port, call) => {
      if (pictures && "refused" in pictures) return Promise.resolve(text(browserFailure("refused", pictures.refused), true));
      const { ask: asked, clip: wantedClip, id: wantedId, selector: wantedSelector, save_as: saveAs, ...asks } = args ?? {};
      const ask = typeof asked === "string" && asked.trim() ? asked.trim() : undefined;
      // A save_as is checked before any browser call, so a refused one captures and files nothing.
      const plan = saveAs === undefined ? undefined : savePlanOf(saveAs, asks.type);
      if (plan && "refused" in plan) return Promise.resolve(text(browserFailure("refused", plan.refused), true));
      const write = call.files?.write?.bind(call.files);
      if (plan && !write) return Promise.resolve(text(browserFailure("refused", NO_WORKSPACE_TO_SAVE), true));
      const requested = plan?.format === "png" ? { ...asks, type: "png" as const } : asks;
      return perform("screenshot", args ?? {}, port, call, "read", async (s, news) => {
        const capture: Capture = (options) => s.driver.screenshot(options);
        // A region goes through the same capture as the whole page, so whatever guards a capture guards a clipped one.
        const region = await regionOf({ clip: wantedClip, id: wantedId, selector: wantedSelector, fullPage: requested.fullPage }, s.driver.locate?.bind(s.driver));
        // A full page over the long edge is captured as tiles, on a driver that says how big the page is (and so takes a
        // pageClip); on any other, it is shrunk as captureWithinBudget shrinks it.
        const size = !region && requested.fullPage && s.driver.locate ? (await s.driver.locate()).page : undefined;
        const tiles = size ? tilesOf(size, undefined, undefined, limit) : null;
        const most = limit ? `${limit.maxWidthPx}x${limit.maxHeightPx} px a picture may be here` : "2,000 px long edge budget";
        const { fullPage: _whole, ...look } = requested;
        const parts: Array<{ options: ScreenshotOptions; args: Record<string, unknown> }> = tiles
          ? tiles.tiles.map((tile, i) => ({ options: { ...look, pageClip: tile, ...(tiles.scale === undefined ? {} : { scale: tiles.scale }) }, args: { ...requested, tile: { n: i + 1, of: tiles.tiles.length, y: tile.y, height: tile.height } } }))
          : [{ options: region ? { ...requested, fullPage: false, clip: region.clip } : requested, args: region ? { ...requested, clip: region.clip, ...region.of } : requested }];
        // A file saved into the workspace is never sent to a model, so it is held to the long edge alone (and to the host's
        // limit): a .png name keeps its PNG. What the model sees is held to the size budget too (below).
        const shownBudget = { maxEdgePx: SCREENSHOT_MAX_EDGE_PX, maxBase64Bytes: SCREENSHOT_MAX_BASE64_BYTES, ...(limit ? { pictures: limit } : {}) };
        const budget = plan ? { ...shownBudget, maxBase64Bytes: Number.POSITIVE_INFINITY } : shownBudget;
        let url: string | undefined;
        const taken: Array<{ shot: BudgetedScreenshot; receipt: Receipt; saved?: SaveOutcome }> = [];
        // A tile after the first that cannot be taken (the call was cancelled, or its capture, filing or save failed on the
        // page) ends the tiles there: the answer reports the tiles already taken and saved, and says where it stopped. The first
        // capture's failure is the call's failure, since nothing was taken.
        let stopped: { n: number; why: string } | undefined;
        for (const [i, part] of parts.entries()) {
          if (i > 0 && call.signal?.aborted) { stopped = { n: i + 1, why: "the call was cancelled" }; break; }
          try {
            const shot = await captureWithinBudget(capture, part.options, budget);
            url ??= pageUrl(call, await s.driver.url());
            const bytes = Buffer.from(shot.data, "base64");
            const receipt = await file(s, call, { tool: "screenshot", args: part.args, status: "ok", facts: { final_url: url }, body: bytes, ext: shot.size.type === "png" ? "png" : "jpg" });
            const saved = plan && write ? await saveCapture({ path: parts.length === 1 ? plan.path : numbered(plan.path, i + 1), format: plan.format }, shot.size.type, bytes, write) : undefined;
            taken.push({ shot, receipt, ...(saved ? { saved } : {}) });
          } catch (error) {
            // A dropped connection, an ended session, a cancel or a refused credential is the call's failure, so perform
            // detaches the dead driver and reconnects (a screenshot is a read: it is taken again) as for any other call.
            const kept = ["command_failed", "timeout"].includes(classifyBrowserError(error, false, { aborted: call.signal?.aborted === true, action: "screenshot", redact: call.redact }).code);
            if (i === 0 || !kept) throw error;
            stopped = { n: i + 1, why: call.redact(error instanceof Error ? error.message : String(error)) };
            break;
          }
        }
        // The image the model sees: the first capture, or, when it is a saved file over the size budget, the same region
        // taken again within it (and filed, so the image seen has its receipt too). Its failure names the files already
        // saved, so a failed answer never hides a saved one.
        let shown = taken[0]!;
        if (Buffer.byteLength(shown.shot.data, "utf8") > SCREENSHOT_MAX_BASE64_BYTES) {
          try {
            const shot = await captureWithinBudget(capture, { ...parts[0]!.options, type: "jpeg", quality: 40 }, shownBudget);
            const receipt = await file(s, call, { tool: "screenshot", args: { ...parts[0]!.args, shown: true }, status: "ok", facts: { final_url: url! }, body: Buffer.from(shot.data, "base64"), ext: shot.size.type === "png" ? "png" : "jpg" });
            shown = { shot, receipt };
          } catch (error) {
            const savedPaths = taken.flatMap((t) => (t.saved?.saved ? [t.saved.path] : []));
            if (!savedPaths.length || !(error instanceof Error)) throw error;
            error.message = `${error.message} The capture was saved before this failure: ${savedPaths.join(", ")}.`;
            throw error;
          }
        }
        const shot = shown.shot;
        const lines: Array<string | undefined | null | false> = [news, `url: ${url}`, `evidence: ${[...taken, ...(shown === taken[0] ? [] : [shown])].map((t) => t.receipt.path ?? "(not filed)").join(", ")}`];
        if (tiles) {
          const n = taken.length;
          const device = (edge: number) => Math.round(edge * tiles.page.scale);
          const first = taken[0]!.shot.size;
          lines.push(`tiles: the full page (${device(tiles.page.width)}x${device(tiles.page.height)}) is over the ${most}, so it was captured from the top as ${n} tile${n === 1 ? "" : "s"}, each the page's full width and up to ${tiles.step} CSS px of its height (tile 1 is ${first.width}x${first.height}); the image here is tile 1 (y 0 to ${tiles.tiles[0]!.height})`);
          if (stopped) lines.push(`stopped: tile ${stopped.n} of ${tiles.tiles.length} was not taken (${stopped.why}), so only the ${n} tile${n === 1 ? "" : "s"} above ${n === 1 ? "was" : "were"} captured, down to y ${tiles.tiles[n - 1]!.y + tiles.tiles[n - 1]!.height}.`);
          else if (tiles.cutAt !== null) lines.push(`cut off: the page is ${tiles.page.height} CSS px high, and only its first ${n} tiles were captured, down to y ${tiles.cutAt}. For the rest, scroll down past y ${tiles.cutAt} with run and take another screenshot.`);
        } else {
          const first = shot.adjusted?.first;
          const over = shot.adjusted?.why === "long_edge" ? `was over the ${most}` : shot.adjusted?.why === "base64_bytes" ? "was over the size budget" : "could not be measured";
          const what = shot.options.clip ? "the clip" : shot.options.fullPage ? "the full page" : "the viewport";
          const scaled = shot.options.scale !== undefined && shot.options.scale < 1 ? ", scaled down" : "";
          lines.push(shot.adjusted && `adjusted: the first capture${first ? ` (${first.width}x${first.height})` : ""} ${over}; this is ${what} at ${shot.size.width}x${shot.size.height}${scaled}`);
        }
        if (shown !== taken[0]) lines.push(`shown: the saved file is over the size budget of an image you are shown, so the image here is the same capture taken again as a ${shot.size.width}x${shot.size.height} JPEG`);
        if (plan) for (const { saved } of taken) lines.push(saved && (saved.saved ? `saved: ${saved.path}` : `not saved: ${saved.message}`));
        else lines.push(write ? NOT_SAVED_PASS_SAVE_AS : NOT_SAVED_NO_WORKSPACE);
        const media = { kind: "screenshot", path: shown.receipt.bodyPath, mime: shot.mimeType, bytes: Buffer.from(shot.data, "base64").byteLength, width: shot.size.width, height: shot.size.height, ...(region ? { clip: region.clip, ...region.of } : {}), ...(tiles ? { tile: 1, tiles: tiles.tiles.length } : {}), ...(ask ? { ask } : {}) };
        const tileRows = tiles && taken.map((t, i) => ({ y: tiles.tiles[i]!.y, height: tiles.tiles[i]!.height, width: t.shot.size.width, image_height: t.shot.size.height, mime: t.shot.mimeType, evidence: t.receipt.path, path: t.receipt.bodyPath, sha256: t.receipt.sha256, ...(t.saved ? { save_as: t.saved } : {}) }));
        const details = { evidence: shown.receipt.path, sha256: shown.receipt.sha256, media, ...(tiles && tileRows ? { tiles: tileRows, ...(stopped ? { stopped: { tile: stopped.n, why: stopped.why } } : tiles.cutAt !== null ? { cut_at: tiles.cutAt } : {}) } : taken[0]!.saved ? { save_as: taken[0]!.saved } : {}) };
        return { content: [{ type: "text", text: lines.filter(Boolean).join("\n") }, { type: "image", data: shot.data, mimeType: shot.mimeType }], details };
      });
    },

    browser_read: (args, port, call) => {
      const what = args?.what && WHATS.includes(args.what) ? args.what : "markdown";
      return perform("browser_read", { what }, port, call, "look", async (s, news) => {
        const page = await s.driver.page();
        // A browser that has loaded no page yet, on an about:blank nothing has written into, is fresh, not walled: it says
        // so, and where to go. A script that wrote a title or text into about:blank made a page, which is read.
        if (page.url === "about:blank" && loadedNoPage(s.record) && !page.title.trim() && !page.text.trim()) throw new BrowserFailureError(freshBrowser(s.replaced ?? null));
        const pdf = what === "markdown" || what === "html" || what === "text" ? await pdfShown(page) : null;
        if (pdf) throw new BrowserFailureError(pdfInViewer(pageUrl(call, pdf)));
        const read: Read = what === "markdown" ? await markdown(page.html, page.text, call.signal, readDeadlineMs)
          : what === "html" ? { body: page.html, extractor: "raw", ext: "html" }
          : what === "text" ? { body: page.text, extractor: "inner-text", ext: "txt" }
          : { body: what === "url" ? pageUrl(call, page.url) : page.title, ext: "txt" };
        const url = pageUrl(call, page.url);
        let title = call.redact(page.title);
        let body = call.redact(read.body);
        const heading = `title: ${title}\n---\n`;
        const delivery = await call.guardRead?.({ callId: call.callId, url, form: what, text: heading + body }, call.signal);
        if (delivery && "withheld" in delivery) return withheldRead(news, delivery);
        if (delivery?.limit !== undefined) {
          title = title.slice(0, Math.max(0, delivery.limit - "title: ".length));
          body = body.slice(0, Math.max(0, delivery.limit - heading.length)) + cutNotice;
        }
        const { frames, frameText } = await framesOf(page.html, page.url, call.redact);
        const verdict = call.classifyPage ? await call.classifyPage({ url, status: null, contentType: "text/html", text: call.redact(page.text), ...(frames.length ? { frames } : {}), ...(frameText.length ? { frameText } : {}) }).catch((): PageVerdict => ({ wall: "unjudged", injection: null, confidence: null })) : null;
        const wall = wallOf(verdict);
        const facts = { final_url: url, title, ...(read.extractor ? { extractor: read.extractor } : {}), via: "browser", ...(verdict?.guard ? { page_guard: call.redact(verdict.guard) } : {}) };
        const receipt = await file(s, call, { tool: "browser_read", args: { what }, status: wall ? "failed" : "ok", facts, body, ext: read.ext });
        if (wall) throw new BrowserFailureError({ ...wallFailure(`The browser is on ${url}`, wall, delivery ? body : call.redact(page.text)), evidence: receipt.path });
        const prefix = `${news ? `${news}\n\n` : ""}url: ${url}\ntitle: ${title}\n${pageNotice(verdict)}evidence: ${receipt.path ?? "(not filed)"}\n---\n`;
        let shown = call.evidence.inline ? call.evidence.inline(body, { path: receipt.path, bodyLine: receipt.bodyLine, prefix, filed: body }) : defaultInline(body, { path: receipt.path, prefix });
        if (delivery?.limit !== undefined && !shown.includes(cutNotice)) shown += cutNotice;
        return { content: [{ type: "text", text: delivery ? delivery.show(shown) : shown }], details: { evidence: receipt.path, sha256: receipt.sha256, url } };
      });
    },

    browser_upload: async (args, port, call) => {
      const asked = typeof args?.path === "string" ? args.path : "";
      const selector = typeof args?.selector === "string" ? args.selector.trim() : "";
      if (!call.files) return text(browserFailure("refused", "This host gives the browser no workspace to upload from."), true);
      if (!selector) return text(browserFailure("refused", "selector must name the page's file input."), true);
      // The host resolves the path before any browser call, so a refused file never reaches the page.
      const file = await call.files.resolve(asked);
      if ("refused" in file) return text(browserFailure("refused", `browser_upload refused the file: ${file.refused}.`), true);
      const uploaded = { name: file.name, bytes: file.bytes.byteLength, sha256: sha256Hex(file.bytes) };
      const codeSha = sha256Hex(JSON.stringify({ upload: selector, sha256: uploaded.sha256 }));
      // A page can send the file once its input changes: an upload is journaled like a run and never repeated.
      return perform("browser_upload", { path: asked, selector }, port, call, { effect: codeSha }, async (s, news) => {
        if (!s.driver.setInputFiles) throw refusedError("This browser driver cannot set a file input.");
        const sent: Array<{ method: string; url: string; held: string | null }> = [];
        const lost: Lost[] = [];
        const stop = s.effects?.record((row) => { sent.push({ method: row.method, url: call.redact(`${row.origin}${row.path}`), held: row.held }); return port.journal(row); },
          (request) => { lost.push({ method: request.method, url: call.redact(`${request.origin}${request.path}`) }); }, call.signal);
        try {
          await s.driver.setInputFiles(selector, { name: file.name, mimeType: file.mime, buffer: file.bytes });
        } catch (error) {
          throw withLost(error, lost);
        } finally {
          await s.effects?.flush(call.signal).catch(() => undefined);
          stop?.();
        }
        const notice = [news, lost.length ? lostRequests(lost) : ""].filter(Boolean).join(" ");
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, uploaded, selector, ...(notice ? { notice } : {}) }) }], details: { uploaded, ...(sent.length ? { sent } : {}), ...(lost.length ? { lost } : {}) } };
      });
    },

    browser_downloads: (args, port, call) => perform("browser_downloads", {}, port, call, "read", async (s, news) => {
      if (!call.workspace) throw refusedError("This host gives the browser no workspace to copy downloads into.");
      if (!s.downloads) throw refusedError("This browser provider cannot list the files its sessions download.");
      const result = await fetchDownloads({ provider: { downloads: s.downloads }, ref: { id: s.sessionId, tag: s.tag }, session: s.sessionId, workspace: call.workspace, redact: call.redact });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, ...result, ...(news ? { notice: news } : {}) }) }], details: { downloads: result } };
    }),
  };
}
