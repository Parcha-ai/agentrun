// DeepSeek on the run's key, through createWeb: its search and its fetch, each paid at its list price only where DeepSeek
// bills it. DeepSeek is a fake HTTP server on loopback; the key is a canary.
import assert from "node:assert/strict";
import { test } from "node:test";
import { keyedServer, ok, refused } from "./fixtures/fake-keyed.mjs";
import { capOf } from "./fixtures/fee-cap.mjs";
import { fakeWeb, PUBLIC } from "./fixtures/web-runs.mjs";

const KEY = "sk-deepseek-canary-0123456789";
const ROWS = [
  { url: "https://first.example/a#overview#1", title: "First", summary: "The long summary.", snippet: "short", date: "2026-12-02T00:00:00+08:00" },
  { url: "https://first.example/a#overview#2", title: "First again", summary: "Another passage.", snippet: "", date: null },
  { url: "https://second.example/b#1", title: "Second", summary: "", snippet: "Only a snippet.", date: null },
  { title: "no url" },
];

async function made(t, answer) {
  const deepseek = await keyedServer(t, answer);
  const { pay, booked } = capOf();
  const w = fakeWeb({ order: { search: ["deepseek"], fetch: ["deepseek"] }, keys: { deepseek: KEY }, endpoints: { deepseek: deepseek.url }, pay });
  return { deepseek, w, charges: () => booked.map(({ by, settled }) => [by, settled]) };
}

test("a search sends the first query with the after operator and the objective, and gives each page once at its own URL", async (t) => {
  const { deepseek, w, charges } = await made(t, () => ok({ results: ROWS }));
  const { answer } = await w.search({ objective: "who funds widgets", queries: ["widgets funding"], after: "2026-10-01", n: 5 });
  assert.equal(deepseek.got[0].path, "/v1/tools/search");
  assert.equal(deepseek.got[0].headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(deepseek.got[0].body, { query: "widgets funding after:2026-10-01", count: 5, ori_question: "who funds widgets" });
  assert.deepEqual(answer.results, [
    { url: "https://first.example/a#overview", title: "First", snippet: "The long summary.", published: "2026-12-02" },
    { url: "https://second.example/b", title: "Second", snippet: "Only a snippet." },
  ]);
  assert.deepEqual(charges(), [["deepseek", 0.00075]]);
  assert.ok(!JSON.stringify(answer).includes(KEY));
});

test("what DeepSeek does not bill is charged nothing: no results, and a failure", async (t) => {
  const empty = await made(t, () => ok({ results: [] }));
  await empty.w.search({ objective: "widgets" });
  assert.deepEqual(empty.charges(), [["deepseek", 0]]);
  const down = await made(t, () => refused(500, {}));
  const { answer } = await down.w.search({ objective: "widgets" });
  assert.match(answer.error, /DeepSeek's search answered 500/);
  assert.deepEqual(down.charges(), [["deepseek", 0]]);
});

test("a fetch reads the page's markdown; a page DeepSeek cannot read, or may not, does not refuse the key", async (t) => {
  const answers = [ok({ title: "Notes", content: "# Notes\n\nForty-two." }), refused(404, {}), refused(403, {}), ok({ title: "", content: "Later." })];
  const { deepseek, w, charges } = await made(t, () => answers.shift());
  const first = await w.fetch(PUBLIC);
  assert.equal(first.answer.ok, true);
  assert.match(first.answer.text, /Forty-two/);
  assert.deepEqual(deepseek.got[0].body, { url: PUBLIC });
  assert.match(JSON.stringify((await w.fetch(`${PUBLIC}2`)).receipt), /could not read the page/);
  assert.match(JSON.stringify((await w.fetch(`${PUBLIC}3`)).receipt), /policy/);
  assert.equal((await w.fetch(`${PUBLIC}4`)).answer.ok, true, "the key still works after a 403");
  assert.deepEqual(charges().map(([, usd]) => usd), [0.00075, 0, 0, 0.00075]);
});

test("a 401 refuses the key for the run, and nothing more is sent", async (t) => {
  const { deepseek, w } = await made(t, () => refused(401, {}));
  await w.search({ objective: "widgets" });
  const { answer } = await w.search({ objective: "more widgets" });
  assert.match(answer.error, /refused this run's key/);
  assert.equal(deepseek.got.length, 1);
});
