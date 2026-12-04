// The search step: a search's results scored by the decider, then ranked (the default) or the unlikely ones dropped.
import { clip } from "../page.js";
import { QUERY_MAX, type Search } from "../search.js";
import { type Cost, REQUESTS_AT_ONCE, tokensTogether, type Verdict, type Verdicts, type WebDecider } from "./decider.js";
import { costOf, costTogether } from "./failure.js";
import { cutSnippet, passagesOfSnippet, type Trim } from "./trim.js";
import { bounded, byScore, DECIDE_MS, droppedOf, drops, failed, ran, relevanceOf, type Scored, type Sifted, since, skipped, type StepOptions } from "./record.js";

/** Under ranking, the score at least one result must reach for the search not to be called a miss. */
export const LOW_RELEVANCE = 0.3;

/** What the step does with a search's scores. Ranking (the default): every result kept, the most relevant first, each
 *  labelled with its `relevance`; `rank.trim` cuts each later snippet (Trim). `drop`: those scored below THRESHOLD left
 *  out, the rest in the provider's order. Never both. */
export type Ranking = { rank?: { trim?: Trim }; drop?: never } | { drop: true; rank?: never };

/** A search's results sifted by `decider` as `options` ranks them (Ranking), and `sift` telling the model what was done.
 *  The need judged is the task when one is given, else the search's objective (siftRequest's query). */
export async function siftSearch(decider: WebDecider, answer: Search, options: StepOptions & Ranking): Promise<Sifted<Search & { sift?: string }>> {
  if ("error" in answer || !answer.results.length) return { answer, classifier: skipped(decider, "search", "no results") };
  const start = performance.now();
  const { got, requests } = await bounded((ctx) => decider.sift(answer.objective, answer.results, options.task, ctx), options);
  const n = answer.results.length;
  if ("code" in got) return { answer: { ...answer, sift: `not run (${got.code}); these results are unsifted` }, classifier: failed(decider, "search", n, since(start), requests, got) };
  const scored: Scored[] = answer.results.map((hit, i) => ({ id: hit.url, score: got.verdicts[i] as Verdict }));
  if (!options.drop) {
    const trim = options.rank?.trim;
    const picked = trim ? await bestPassages(decider, answer, scored, trim, options, start) : { best: new Map(), requests: 0, asked: { answered: [], failed: [] } };
    return { answer: ranked(decider.id, answer, scored, options.task, trim, picked.best), classifier: ran(decider, "search", withAsked(got, picked.asked), since(start), requests + picked.requests, scored, []) };
  }
  const results = answer.results.filter((_, i) => !drops(scored[i]!.score));
  return { answer: { ...answer, results, sift: `${decider.id} kept ${results.length} of ${n} results` }, classifier: ran(decider, "search", got, since(start), requests, scored, droppedOf(scored)) };
}

/** Under a trim's "best" pick, for each result it will shorten (by URL; a snippet longer than `chars` that is more
 *  than one passage): its passage the decider scores most likely to hold what the search needs (ties: the earlier), and whether
 *  that is the snippet's first and its last. One judge request per such result, REQUESTS_AT_ONCE at a time, within what
 *  the search step's deadline has left after its sift (`started`). After a failure no more are sent, and the pick waits
 *  for those in flight; then nothing is picked (each such result keeps its snippet's start). `asked`: what every
 *  request answered and what a failed one or the step itself cost, for the step's record. */
type Best = Map<string, { text: string; first: boolean; last: boolean }>;
type Asked = { answered: Verdicts[]; failed: Cost[] };
async function bestPassages(decider: WebDecider, answer: Extract<Search, { results: unknown }>, scored: Scored[], trim: Trim, options: StepOptions, started: number): Promise<{ best: Best; requests: number; asked: Asked }> {
  const best: Best = new Map();
  const none = { best, requests: 0, asked: { answered: [], failed: [] } };
  if (trim.pick !== "best" || !trim.chars) return none;
  const cut = trim.chars;
  const order = answer.results.map((hit, i) => ({ hit, score: scored[i]!.score })).sort((a, b) => byScore(a.score, b.score));
  const asking = order
    .slice(trim.keepWhole)
    .filter(({ hit }) => hit.snippet.length > cut)
    .map(({ hit }) => ({ url: hit.url, passages: passagesOfSnippet(hit.snippet, cut) }))
    .filter((one) => one.passages.length > 1);
  const left = Math.floor((options.ms ?? DECIDE_MS) - (performance.now() - started));
  if (!asking.length || left <= 0) return none;
  const need = options.task ?? answer.objective;
  const got: Verdicts[] = [];
  const failed: Cost[] = [];
  const { got: step, requests } = await bounded(async (ctx) => {
    let next = 0;
    const work = async () => {
      while (next < asking.length && !failed.length && !ctx.signal.aborted) {
        const k = next++;
        try {
          got[k] = await decider.judge(asking[k]!.url, need, asking[k]!.passages, ctx);
        } catch (thrown) {
          failed.push(costOf(thrown));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(REQUESTS_AT_ONCE, asking.length) }, work));
    ctx.signal.throwIfAborted();
  }, { ...options, ms: left });
  const asked = { answered: got.filter(Boolean), failed: step && "code" in step ? [...failed, step.cost] : failed };
  if (asked.failed.length) return { best, requests, asked };
  asking.forEach((one, k) => {
    const verdicts = got[k]!.verdicts;
    let at = 0;
    verdicts.forEach((v, i) => {
      if ((v ?? -1) > (verdicts[at] ?? -1)) at = i;
    });
    best.set(one.url, { text: one.passages[at]!, first: at === 0, last: at === one.passages.length - 1 });
  });
  return { best, requests, asked };
}

/** The sift's verdicts with what the passage requests answered and cost: their tokens (unknown where one failed), cost
 *  and question hashes added after the sift's. */
function withAsked(got: Verdicts, asked: Asked): Verdicts {
  if (!asked.answered.length && !asked.failed.length) return got;
  return {
    ...got,
    tokens: [...asked.answered.map((one) => one.tokens), ...asked.failed.map(() => null)].reduce(tokensTogether, got.tokens),
    cost: [...asked.answered.map((one) => one.cost), ...asked.failed].reduce(costTogether, got.cost),
    questions_sha256: [...got.questions_sha256, ...asked.answered.flatMap((one) => one.questions_sha256)],
  };
}

/** `answer`'s results, every one, the most relevant first (a stable sort: ties in the provider's order, a refused one
 *  last), each scored one with `relevance`, its score to two places. Under `trim`, each result past the first
 *  `keepWhole` keeps at most `chars` characters of its snippet: its passage in `picked`, else its start. The sift line
 *  says which, and that nothing looks relevant to the need when no result reaches LOW_RELEVANCE. */
function ranked(id: string, answer: Extract<Search, { results: unknown }>, scored: Scored[], task: string | undefined, trim?: Trim, picked: Best = new Map()): Search & { sift: string } {
  const pairs = answer.results.map((hit, i) => ({ hit, score: scored[i]!.score })).sort((a, b) => byScore(a.score, b.score));
  const cut = trim?.chars ?? 0;
  let shortened = 0;
  const results = pairs.map(({ hit, score }, i) => {
    if (!trim || i < trim.keepWhole) return { ...hit, ...relevanceOf(score) };
    const pick = picked.get(hit.url);
    const snippet = pick ? `${pick.first ? "" : "… "}${cutSnippet(pick.text, cut)}${pick.last ? "" : " …"}` : cutSnippet(hit.snippet, cut);
    if (snippet !== hit.snippet) shortened += 1;
    return { ...hit, snippet, ...relevanceOf(score) };
  });
  const best = Math.max(...scored.map((item) => item.score ?? 0));
  const miss = best < LOW_RELEVANCE ? `; nothing here looks relevant to ${JSON.stringify(clip(task ?? answer.objective, QUERY_MAX))}; consider rephrasing` : "";
  const shown = !cut ? "no text" : picked.size ? "only its passage most relevant to the search" : "only the start of its text";
  const short = trim && shortened ? `; past the first ${trim.keepWhole}, a result shows ${shown}: web_fetch its url to read it` : "";
  return { ...answer, results, sift: `${id} ordered ${results.length} results by relevance, how likely each holds what the search asks for (0 to 1)${short}${miss}` };
}

