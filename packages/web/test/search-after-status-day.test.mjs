// A search's `after` dates an X or Twitter status that carries no publish date by its status id: the id is a snowflake,
// whose high bits are the ms since 2010-11-04T01:42:54.657Z it was made. The day is the filter's alone: the result keeps
// the fields its provider gave it. A publish date the provider gave wins; a URL that is not a status, or an id from
// before snowflakes, stays undated and is kept.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as web from "./fixtures/web-entries.mjs";

const AFTER = "2026-12-13";
// Status ids made 2026-12-01T12:00:00Z and 2026-12-14T08:00:00Z.
const OLD_ID = "2127734454481846272";
const NEW_ID = "2132385098757046272";
const hit = (url, published) => ({ url, title: "", snippet: "", ...(published ? { published } : {}) });
const kept = (results) => web.resultsAfter({ provider: "parallel", objective: "o", queries: ["o"], results }, AFTER);

test("an undated x.com status older than after is dropped and counted; an undated fresh one is kept as it came", () => {
  const fresh = hit(`https://x.com/someone/status/${NEW_ID}`);
  const answer = kept([hit(`https://x.com/someone/status/${OLD_ID}`), fresh]);
  assert.deepEqual([answer.results, answer.dropped], [[fresh], 1]);
  assert.equal("published" in answer.results[0], false, "the id's day is not written into the result");
});

test("twitter.com, www., mobile. and a status URL's own tail are dated as x.com is", () => {
  const old = [
    `https://twitter.com/someone/status/${OLD_ID}`,
    `https://mobile.twitter.com/someone/status/${OLD_ID}`,
    `https://www.x.com/someone/status/${OLD_ID}/photo/1`,
    `https://mobile.x.com/someone/status/${OLD_ID}?s=20`,
    `https://www.twitter.com/someone/status/${OLD_ID}`,
  ];
  const answer = kept([...old.map((url) => hit(url)), hit(`https://mobile.twitter.com/someone/status/${NEW_ID}`)]);
  assert.deepEqual([answer.results.map(({ url }) => url), answer.dropped], [[`https://mobile.twitter.com/someone/status/${NEW_ID}`], old.length]);
});

test("a publish date the provider gave beats the status id, either way", () => {
  const datedFresh = hit(`https://x.com/someone/status/${OLD_ID}`, "2026-12-14");
  const answer = kept([datedFresh, hit(`https://x.com/someone/status/${NEW_ID}`, "2026-12-01T09:00:00Z")]);
  assert.deepEqual([answer.results, answer.dropped], [[datedFresh], 1]);
});

test("an x.com URL that is not a status, or a status on another host, stays undated and is kept", () => {
  const others = [
    hit("https://x.com/someone"),
    hit(`https://x.com/search?q=${OLD_ID}`),
    hit(`https://x.com/someone/likes/${OLD_ID}`),
    hit(`https://notx.com/someone/status/${OLD_ID}`),
    hit(`https://x.com.example/someone/status/${OLD_ID}`),
  ];
  const answer = kept(others);
  assert.deepEqual([answer.results, "dropped" in answer], [others, false]);
});

test("a status id from before snowflakes stays undated and is kept", () => {
  const first = hit("https://twitter.com/someone/status/20");
  const lastSequential = hit("https://twitter.com/someone/status/29700859246");
  const answer = kept([first, lastSequential]);
  assert.deepEqual([answer.results, "dropped" in answer], [[first, lastSequential], false]);
  // The first snowflake id is dated: 2010-11-04.
  assert.equal(web.resultsAfter({ provider: "parallel", objective: "o", queries: ["o"], results: [hit("https://twitter.com/someone/status/29700859247")] }, "2010-11-05").dropped, 1);
});

test("Parallel's undated X statuses older than after are dropped through the search, and its turn counts them", async () => {
  const send = async () => Response.json({ results: [{ url: `https://x.com/a/status/${OLD_ID}`, title: "", excerpts: ["e"] }, { url: `https://x.com/b/status/${NEW_ID}`, title: "", excerpts: ["e"] }], usage: [{ name: "sku_search", count: 1 }] });
  const w = web.createWeb({ order: { search: ["parallel"], fetch: [] }, keys: { parallel: "parallel-status-canary" }, send: { parallel: send } });
  const { answer, receipt } = await w.search({ objective: "news", after: AFTER });
  assert.deepEqual([answer.results.map(({ url }) => url), answer.dropped], [[`https://x.com/b/status/${NEW_ID}`], 1]);
  assert.deepEqual(receipt.tries.map(({ provider, outcome, dropped }) => [provider, outcome, dropped]), [["parallel", "ok", 1]]);
});
