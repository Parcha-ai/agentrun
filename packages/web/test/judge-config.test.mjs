// WebConfig.judge (JudgeConfig): the decider and everything done with its scores, in one place. A search's scored
// results are ranked (the default) or the unlikely ones dropped, never both; a trim of later snippets is written only
// under ranking; the page guard and a find's chunk count sit beside the decider they need. A fetch asks for a part
// ({ part }) or for what an objective finds ({ find }, with the part answered when nothing can be found), never both.
// A caller still on the flat fields of before is refused with words naming the new place, so nothing is read silently
// another way.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as web from "../dist/index.js";
import { createWeb } from "../dist/index.js";
import { deciderFrom } from "../dist/server.js";
import { A, LONG, pagesOf, PUBLIC, scoringProvider } from "./fixtures/decide-runs.mjs";
import { fakeWeb } from "./fixtures/web-runs.mjs";

const priced = (provider) => deciderFrom(provider, { price: { requestUsd: 0.0002 } });
const broken = { id: "fake", needs: [], decide: async () => { throw Object.assign(new Error("down"), { code: "provider_error" }); } };
const order = { search: [], fetch: [] };
/** A web on the fakes with the long page and `judge` as its JudgeConfig, its decider the scoring fake unless given. */
const judged = (judge = {}, scores) => fakeWeb({ send: { parallel: pagesOf(LONG) }, judge: { decider: priced(scoringProvider(scores).provider), ...judge } });
const ORDERED = "fake ordered 4 results by relevance, how likely each holds what the search asks for (0 to 1)";

test("judge: { decider } ranks a search's results, the most relevant first, each labelled", async () => {
  const { answer, receipt } = await judged().search({ objective: "widgets delaware" }, { n: 4 });
  assert.equal(answer.sift, ORDERED);
  assert.deepEqual(answer.results.map((hit) => hit.relevance), [0.9, 0.21, 0.2, 0.05]);
  assert.equal(receipt.classifier.ran, true);
});

test("judge: { decider, drop: true } leaves out the results scored unlikely, the rest in the provider's order", async () => {
  const { answer } = await judged({ drop: true }).search({ objective: "widgets delaware" }, { n: 4 });
  assert.equal(answer.sift, "fake kept 2 of 4 results");
});

test("judge: { decider, rank: { trim } } keeps the first keepWhole results whole and cuts each later snippet to chars", async () => {
  // Each later result's snippet is "Excerpt N." (10 characters): cut to 5 on no word, it ends with "…".
  const { answer } = await judged({ rank: { trim: { keepWhole: 1, chars: 5, pick: "start" } } }).search({ objective: "widgets delaware" }, { n: 4 });
  assert.match(answer.sift, /past the first 1, a result shows only the start of its text: web_fetch its url to read it$/);
  assert.deepEqual(answer.results.slice(1).map((hit) => hit.snippet), ["Excer…", "Excer…", "Excer…"]);
});

test("judge: { decider, find: { chunks } } shows that many chunks for an objective", async () => {
  const { answer } = await judged({ find: { chunks: 2 } }).fetch(PUBLIC, { find: "where widgets are registered" });
  assert.equal(answer.found.length, 2);
});

test("a fetch asks for a part or for what an objective finds; the part answered when nothing can be found", async () => {
  const w = judged();
  const part = await w.fetch(PUBLIC, { part: { offset: A.length, maxChars: 600 } });
  assert.equal(part.answer.offset, A.length);
  assert.equal(part.answer.chars <= 600, true);
  assert.equal(part.receipt.classifier.skipped, "no task");
  const found = await w.fetch(PUBLIC, { find: "where widgets are registered" });
  assert.equal(found.answer.found.length, 3);
  const failing = await judged({ decider: priced(broken) }).fetch(PUBLIC, { find: "where widgets are registered", fallback: { maxChars: 600 } });
  assert.equal(failing.answer.sift, "objective not applied (provider_error); this part is in page order");
  assert.equal(failing.answer.chars <= 600, true);
  const none = await fakeWeb({ send: { parallel: pagesOf(LONG) } }).fetch(PUBLIC, { find: "where widgets are registered" });
  assert.equal(none.answer.sift, "objective not applied (no classifier in this run); this part is in page order");
});

test("the page guard sits in judge, beside the decider it asks", async () => {
  const { asked, provider } = scoringProvider();
  await fakeWeb({ send: { parallel: pagesOf(LONG) }, judge: { decider: priced(provider), pageGuard: true } }).fetch(PUBLIC);
  assert.equal(asked.filter(({ request }) => Object.hasOwn(request.questions, "wall")).length, 1);
});

test("a judge a JavaScript caller writes wrong is refused when the web is made", () => {
  const decider = priced(scoringProvider().provider);
  assert.throws(() => createWeb({ order, judge: {} }), /judge needs a decider/);
  assert.throws(() => createWeb({ order, judge: { decider, drop: true, rank: {} } }), /judge ranks or drops, not both/);
  assert.throws(() => createWeb({ order, judge: { decider, rank: { trim: { keepWhole: 2, chars: 300 } } } }), /trim needs keepWhole, chars and pick/);
  assert.throws(() => createWeb({ order, judge: { decider, pageGuard: "yes" } }), /pageGuard must be true or false/);
});

test("the flat fields of before are refused when the web is made, naming judge", () => {
  const decider = priced(scoringProvider().provider);
  assert.throws(() => createWeb({ order, decider }), /decider moved into judge/);
  assert.throws(() => createWeb({ order, policy: "rerank+label" }), /policy moved into judge/);
  assert.throws(() => createWeb({ order, pageGuard: true }), /pageGuard moved into judge/);
});

test("a fetch's flat options of before, or a part beside a find, are refused before anything is fetched", async () => {
  const w = judged();
  for (const [options, words] of [
    [{ objective: "x" }, /objective is now \{ find: objective \}/],
    [{ lookingFor: "x" }, /lookingFor is now \{ find: objective \}/],
    [{ task: "x" }, /a fetch takes no task/],
    [{ offset: 5 }, /offset is now \{ part: \{ offset, maxChars \} \}/],
    [{ maxChars: 500 }, /maxChars is now \{ part: \{ offset, maxChars \} \}/],
    [{ part: {}, find: "x" }, /a fetch asks for a part or finds, not both/],
  ]) await assert.rejects(w.fetch(PUBLIC, options), words, JSON.stringify(options));
});

test("the label policy, judgePart, policyOf and the named Jev setups are gone; jevWebDecider gives a decider and its model", () => {
  for (const name of ["judgePart", "JEV_SETUPS", "DEFAULT_JEV_SETUP"]) assert.equal(Object.hasOwn(web, name), false, name);
  const made = web.jevWebDecider({ key: "k", jevProvider: () => scoringProvider().provider, price: { requestUsd: 0 } });
  assert.deepEqual(Object.keys(made).sort(), ["decider", "model"]);
  assert.equal(Object.hasOwn(made.decider, "setup"), false);
});
