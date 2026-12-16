// The fetch step: the chunks of a page an objective asks for, with the page guard beside.
import { FeeLedger, type Pay } from "../fees.js";
import type { WebPage, WebRead, WebUnread } from "../fetch.js";
import { clip, type Page } from "../page.js";
import { QUERY_MAX } from "../search.js";
import type { Verdict, WebDecider } from "./decider.js";
import { type PageGuard, type Warned, withheldLine } from "./page-guard.js";
import { passagesOf } from "./passages.js";
import { bounded, byScore, decisionPay, type DecisionRecord, failed, type FailedRecord, ran, relevanceOf, type Scored, type Sift, type Sifted, since, skipped, type StepOptions } from "./record.js";

/** `spans` of `text` judged by `decider` against `need` (its judge request), each scored as passage p1, p2, ... at its
 *  place in the page; `record` the step's record given how many it shows, or `failure` the record of a step that
 *  failed. */
type Judged = { texts: string[]; scored: Scored[]; record: (kept: number) => DecisionRecord };
async function judgeSpans(decider: WebDecider, url: string, need: string, text: string, spans: [number, number][], options: StepOptions): Promise<Judged | { failure: FailedRecord }> {
  const texts = spans.map(([s, e]) => text.slice(s, e));
  const start = performance.now();
  const { got, requests } = await bounded((ctx) => decider.judge(url, need, texts, ctx), options);
  if ("code" in got) return { failure: failed(decider, "fetch", spans.length, since(start), requests, got) };
  const ms = since(start);
  const scored: Scored[] = spans.map(([s, e], i) => ({ id: `p${i + 1}`, score: got.verdicts[i] as Verdict, at: [s, e] }));
  return { texts, scored, record: (kept: number) => ran(decider, "fetch", got, ms, requests, scored, [], kept) };
}

/** The most chunks a page is cut into for an objective (passagesOf), and how many of them an answer shows. */
export const FIND_CHUNKS_MAX = 200;
export const FOUND_CHUNKS = 8;
/** A chunk of a page an objective shows: where it starts in the page (web_fetch's offset), and its text. */
export type FoundChunk = { offset: number; relevance?: number; text: string };
/** A page as an objective answers it: the chunks most likely to hold what the agent wants from it, in page order. */
export type FoundPage = Pick<Page, "ok" | "url" | "status" | "title" | "original_chars" | "beyond_read" | "html_chars" | "cut_bytes" | "cut_reset"> & Pick<WebPage, "via" | "parallel"> & { found: FoundChunk[]; sift: string };

/** The `found` chunks of the whole page `read` most likely to hold `need` (what the agent wants from it), in page
 *  order: its text cut into at most FIND_CHUNKS_MAX chunks, each judged by `decider` with `need` as the task (its judge
 *  request), ranked by score, a refused one after every scored one, ties in page order. A step that fails answers null,
 *  its record saying why. */
export async function findInPage(decider: WebDecider, url: string, read: WebRead, need: string, options: StepOptions, found: number = FOUND_CHUNKS): Promise<Sifted<FoundPage> | { answer: null; classifier: FailedRecord }> {
  const spans = passagesOf(read.text, FIND_CHUNKS_MAX);
  const judged = await judgeSpans(decider, url, need, read.text, spans, options);
  if ("failure" in judged) return { answer: null, classifier: judged.failure };
  const { texts: chunks, scored } = judged;
  const shown = spans
    .map((_, i) => i)
    .sort((a, b) => byScore(scored[a]!.score, scored[b]!.score) || a - b)
    .slice(0, found)
    .sort((a, b) => a - b);
  const answer: FoundPage = {
    ok: true,
    url: read.url,
    status: read.status,
    title: read.title,
    ...(read.length === undefined ? {} : { original_chars: read.length }),
    ...(read.beyond ? { beyond_read: true as const } : {}),
    // The page's text was cut before it was read: its chunks are of the start alone (webFetchText says so).
    ...(read.html_chars === undefined ? {} : { html_chars: read.html_chars }),
    ...(read.cut_bytes === undefined ? {} : { cut_bytes: read.cut_bytes }),
    ...(read.cut_reset ? { cut_reset: true as const } : {}),
    found: shown.map((i) => ({ offset: spans[i]![0], ...relevanceOf(scored[i]!.score), text: chunks[i]! })),
    via: read.via,
    ...(read.parallel ? { parallel: read.parallel } : {}),
    sift: `${decider.id} showed the ${shown.length} of ${spans.length} chunks of the page most likely to hold what your objective asks for (relevance 0 to 1), in page order; to read on from one, call web_fetch with its offset and no objective`,
  };
  return { answer, classifier: judged.record(shown.length) };
}

/** A fetch's answer: the part, or what its objective found; with the guard's warning when it gave one. */
export type FetchAnswer = (((WebPage | Page) & Sift) | FoundPage) & Warned;
/** How a fetch is decided: `find`, the call's objective (none: it asked for a part), and `ignored`, the bounds of the
 *  part it gave beside one ("offset", "max_chars"), which found chunks do not keep to; `chunks`, how many a find shows;
 *  the step's bounds, `pay` and the call's `fees` (FeeLedger). A warning checks the page while ranking runs.
 *  A gate checks the selected answer, including any fallback part. */
export type FetchStep = Pick<StepOptions, "signal" | "ms"> & {
  find?: string | undefined; ignored: readonly string[]; chunks?: number | undefined; pay: Pay; fees: FeeLedger;
  guard?: ((options: StepOptions) => Promise<PageGuard>) | undefined;
  gate?: ((answer: FetchAnswer, options: StepOptions) => Promise<PageGuard>) | undefined;
};

/** A fetch decided: with `find` and a decider, what findInPage finds in the whole page, its sift line naming the part's
 *  bounds it left aside (or the part, saying the objective was not applied, where the step fails); else the part, as
 *  read. The page guard can add a warning or replace the answer with a refusal.
 *  Its fees follow the step's. With no decider the part's sift line explains any skipped objective. */
export async function decideFetch(decider: WebDecider | undefined, url: string, whole: WebRead | WebUnread, part: WebPage, options: FetchStep): Promise<{ answer: FetchAnswer; classifier: DecisionRecord | "off"; guard?: PageGuard }> {
  const step: StepOptions = { signal: options.signal, ms: options.ms, pay: decisionPay(options.pay, options.fees) };
  const guardFees = new FeeLedger();
  const check = { ...step, pay: decisionPay(options.pay, guardFees) };
  const guarding = whole.ok && whole.text ? options.guard?.(check) : undefined;
  const need = options.find ? clip(options.find.trim(), QUERY_MAX) : "";
  const notApplied = (why: string) => ({ ...part, sift: `objective not applied (${why}); this part is in page order` });
  let answer: FetchAnswer = part;
  let classifier: DecisionRecord | "off" = "off";
  if (need && whole.ok && whole.text && decider) {
    const found = await findInPage(decider, url, whole, need, step, options.chunks);
    // What it found is the whole page's, whatever part the call named: the sift line says which of the call's bounds
    // that leaves aside, so a call reading on with an objective is not handed the same chunks as if they were new.
    if (found.answer === null) answer = notApplied(found.classifier.error.code);
    else answer = options.ignored.length ? { ...found.answer, sift: `${found.answer.sift}; ${options.ignored.join(" and ")} ignored: found chunks come from the whole page, each with its offset` } : found.answer;
    classifier = found.classifier;
  } else if (decider) classifier = skipped(decider, "fetch", part.ok && part.text ? "no task" : "no page", part.ok && part.text ? passagesOf(part.text).length : 0);
  else if (need && whole.ok && whole.text) answer = notApplied("no classifier in this run");
  const [observed, checked] = await Promise.all([guarding, options.gate?.(answer, check)]);
  const guard = checked?.withheld ? checked : observed ?? checked;
  options.fees.add(guardFees.lines());
  if (guard?.withheld) {
    const retryable = guard.refusal ? guard.refusal.retryable : guard.injection === "unjudged";
    answer = { ok: false, withheld: true, ...(retryable ? { retryable: true } : {}), url: part.url, status: part.status, title: "", text: "", links: [], refused: guard.refusal?.withheld ?? withheldLine(part.url, retryable) };
  } else if (guard?.warning) answer = { ...answer, warning: guard.warning };
  return { answer, classifier, ...(guard ? { guard } : {}) };
}
