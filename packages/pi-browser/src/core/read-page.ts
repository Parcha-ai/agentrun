// A fetched HTML page read as its title, its text and its links, without ever holding the event loop. The host's tools
// run in the run's own process, so a read that holds the loop holds the run's heartbeat with it, and a run whose
// heartbeat lapses is fenced: go.dev/dl, 3.15 MB of tables, held it past 240 s in one markdown conversion. So one linear
// pass drops the blocks that hold no readable text, and another the elements the page hides from everyone (page-scan.ts:
// a help pop-up until its link is clicked is not the page's text); what is left is cut at READ_MAX_CHARS (the page is
// then `truncated`, and `html_chars` is its whole length); and a worker thread converts that to markdown, in pieces
// small enough that the converter stays linear (page-markdown.ts), within a deadline. A worker that has not answered by
// then, or that fails, is stopped, and the text is the page's plain text, read on the loop in steps that yield it
// (`converted: "text"`); a worker that ran out of memory is not: the read is refused (PageReadOutOfMemory), since what
// filled the worker's heap would fill the run's own. The links resolved are bounded (READ_LINKS_MAX and
// READ_LINKS_MAX_CHARS, page-scan.ts). browser_read's markdown (htmlMarkdown) goes through the same worker, which drops,
// picks and cuts the live page's HTML itself, since that HTML has no bound; its fallback is the browser's own text.
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { decodeEntities } from "./entities.js";
import { cutHtml, HiddenDrop, InertDrop, type PageHiding, pageHidingOf, PageScan } from "./page-scan.js";
import type { Job } from "./read-page-worker.js";

export { READ_LINKS_MAX, READ_LINKS_MAX_CHARS } from "./page-scan.js";

/** The most of a page's HTML that is read, counted once its script, style, svg, noscript and template blocks and its
 *  comments are dropped. A million characters of go.dev/dl converts in about 0.8 s on a busy 48-core host and gives
 *  590,000 characters of markdown, ten times the 60,000 one web_fetch answer carries. */
export const READ_MAX_CHARS = 1_000_000;
/** How long the worker has for the markdown by default: six times what READ_MAX_CHARS of tables took. */
export const READ_DEADLINE_MS = 5_000;
/** The worker's heap by default, in MB (`heapMb`). */
export const READ_WORKER_HEAP_MB = 1024;
/** The least heap a worker is given, in MB: one of a few MB fails while it starts, and takes its whole process down. */
const WORKER_HEAP_MIN_MB = 16;
/** `n` with its digits in groups of three ("3,154,060"): Intl's first use costs tens of milliseconds on the loop. */
export const thousands = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, ",");
/** How much of the page one step of the plain-text scan reads before it yields the loop. */
const STEP_CHARS = 32_768;

/** `converted`: "markdown", or "text" when the conversion did not finish in time (or failed) and the text is the page's
 *  plain text. `truncated` and `html_chars` (the page's whole length, in characters) when the page was cut at
 *  READ_MAX_CHARS before it was read: the text, the title and the links are then the cut page's. `links_truncated` when
 *  READ_LINKS_MAX or READ_LINKS_MAX_CHARS stopped the links' resolution: `links` are then the page's first ones. */
export type PageRead = { title: string; text: string; links: string[]; links_truncated?: true; converted: "markdown" | "text"; truncated?: true; html_chars?: number };
/** `deadlineMs`: how long the conversion to markdown has (default READ_DEADLINE_MS). `heapMb`: the worker's heap
 *  (default READ_WORKER_HEAP_MB, at least 16). `signal` ends the read, the conversion stopped, with the signal's reason. */
export type ReadPageOptions = { deadlineMs?: number; heapMb?: number; signal?: AbortSignal };
type Read = Pick<PageRead, "title" | "text" | "links" | "links_truncated">;
/** The worker's answer (read-page-worker.ts). */
type Answer = { text: string; title?: string; links?: string[]; links_truncated?: true; truncated?: true; html_chars?: number };
/** The worker ran out of its heap (Node's ERR_WORKER_OUT_OF_MEMORY). */
const OUT_OF_MEMORY = Symbol("out of memory");

/** readPage's refusal of a page whose read filled the worker's heap: it is not read again on the caller's thread. */
export class PageReadOutOfMemory extends Error {
  override readonly name = "PageReadOutOfMemory";
  readonly code = "PAGE_READ_OUT_OF_MEMORY";
  constructor(readonly heapMb: number) {
    super(`the page was not read: reading it filled the reader's ${heapMb} MB heap`);
  }
}

/**
 * An HTML page's title, its text as markdown, and the absolute http(s) URLs it links to (resolved against its
 * `<base href>` or `url`), each once, in page order. The event loop is never held for longer than one linear step of a
 * bounded part of the page (see the file's head and PageRead). Rejects with `signal`'s reason, or with
 * PageReadOutOfMemory when the worker ran out of memory (the page is then not read on this thread).
 */
export async function readPage(html: string, url: string, { deadlineMs = READ_DEADLINE_MS, heapMb = READ_WORKER_HEAP_MB, signal }: ReadPageOptions = {}): Promise<PageRead> {
  signal?.throwIfAborted();
  // What the page hides from everyone who reads it (a help pop-up until its link is clicked, a closed dialog) is not
  // its text: what its own live style elements declare is read from those the inert drop took out.
  const kept = await shownOnLoop(html, signal);
  const read = cutHtml(kept, READ_MAX_CHARS);
  const cut = read.length < kept.length ? { truncated: true as const, html_chars: html.length } : {};
  await yieldToLoop();
  signal?.throwIfAborted();
  const markdown = await inWorker({ html: read, url }, deadlineMs, heapMb, signal);
  if (markdown === OUT_OF_MEMORY) throw new PageReadOutOfMemory(Math.max(WORKER_HEAP_MIN_MB, heapMb));
  if (markdown) return { title: markdown.title ?? "", text: markdown.text, links: markdown.links ?? [], ...(markdown.links_truncated ? { links_truncated: true as const } : {}), converted: "markdown", ...cut };
  return { ...(await plainRead(read, url, signal)), converted: "text", ...cut };
}

/**
 * `html`'s markdown, made in the worker within `deadlineMs` (default READ_DEADLINE_MS): of its first article, else its
 * main, else its body element when `main` (mainOf), once its inert blocks are dropped, cut at READ_MAX_CHARS (then
 * `truncated`, and `html_chars` is the page's whole length). Null when the worker has not answered in time, failed (ran
 * out of memory included), or could not start. The event loop does no more than hand the worker the page. Rejects only
 * with `signal`'s reason.
 */
export async function htmlMarkdown(html: string, { main = false, deadlineMs = READ_DEADLINE_MS, heapMb = READ_WORKER_HEAP_MB, signal }: { main?: boolean } & ReadPageOptions = {}): Promise<{ text: string; truncated?: true; html_chars?: number } | null> {
  signal?.throwIfAborted();
  const answer = await inWorker({ html, main, max: READ_MAX_CHARS }, deadlineMs, heapMb, signal);
  // Out of memory too: the caller's fallback is the browser's own text, never this HTML read on its thread.
  if (!answer || answer === OUT_OF_MEMORY) return null;
  return { text: answer.text, ...(answer.truncated ? { truncated: true as const, html_chars: answer.html_chars! } : {}) };
}

/** The worker's answer to `job`, OUT_OF_MEMORY when it ran out of its `heapMb` heap, or null when it has not answered
 *  within `deadlineMs`, failed otherwise, or could not start. */
function inWorker(job: Job, deadlineMs: number, heapMb: number, signal: AbortSignal | undefined): Promise<Answer | typeof OUT_OF_MEMORY | null> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    // execArgv: none of the host's own flags (a test runner's --import, say) reach the worker.
    try { worker = new Worker(new URL("./read-page-worker.js", import.meta.url), { workerData: job, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: Math.max(WORKER_HEAP_MIN_MB, heapMb) } }); } catch { resolve(null); return; }
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      void worker.terminate().catch(() => undefined);
      finish();
    };
    const onAbort = () => settle(() => reject(signal!.reason));
    const timer = setTimeout(() => settle(() => resolve(null)), deadlineMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (answer: Partial<Answer> & { error?: string }) => settle(() => resolve(typeof answer?.text === "string" ? answer as Answer : null)));
    worker.once("error", (error: Error & { code?: string }) => settle(() => resolve(error?.code === "ERR_WORKER_OUT_OF_MEMORY" ? OUT_OF_MEMORY : null)));
    worker.once("exit", () => settle(() => resolve(null)));
  });
}

/** `html` without its inert blocks (InertDrop), STEP_CHARS at a time with the loop yielded between steps. */
export async function dropOnLoop(html: string, signal?: AbortSignal): Promise<string> {
  const drop = new InertDrop(html);
  await stepsOnLoop(drop, signal);
  return drop.result();
}

/** `html` as a reader sees it: without its inert blocks and comments (dropOnLoop) and without the elements it hides from
 *  everyone (HiddenDrop, with what its own live styles declare), each pass STEP_CHARS at a time with the loop yielded. */
export async function shownOnLoop(html: string, signal?: AbortSignal): Promise<string> {
  const inert = new InertDrop(html);
  await stepsOnLoop(inert, signal);
  return await dropHiddenOnLoop(inert.result(), pageHidingOf(inert.styles()), signal);
}

/** Runs `pass` STEP_CHARS at a time, the loop yielded between steps, to its end. */
async function stepsOnLoop(pass: { step(chars: number): boolean }, signal?: AbortSignal): Promise<void> {
  while (!pass.step(STEP_CHARS)) {
    await yieldToLoop();
    signal?.throwIfAborted();
  }
}

/** `html` without the elements it hides from everyone (HiddenDrop), with `page` what its own live styles declare
 *  (pageHidingOf), STEP_CHARS at a time with the loop yielded between steps. */
async function dropHiddenOnLoop(html: string, page: PageHiding, signal?: AbortSignal): Promise<string> {
  const drop = new HiddenDrop(html, page, decodeEntities);
  await stepsOnLoop(drop, signal);
  return drop.result();
}

/** `html`'s plain text, title and links, scanned STEP_CHARS at a time with the loop yielded between steps. */
async function plainRead(html: string, url: string, signal: AbortSignal | undefined): Promise<Read> {
  // Decoded here without node-html-parser, whose first load would hold the loop (entities.ts).
  const scan = new PageScan(html, url, decodeEntities, true);
  while (!scan.step(STEP_CHARS)) {
    await yieldToLoop();
    signal?.throwIfAborted();
  }
  const { title, text, links, linksCut } = scan.result();
  return { title, text, links, ...(linksCut ? { links_truncated: true as const } : {}) };
}
