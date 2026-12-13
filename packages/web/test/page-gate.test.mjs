import assert from "node:assert/strict";
import { test } from "node:test";
import { webFetchText } from "../dist/index.js";
import { deciderFrom } from "../dist/server.js";
import { decideWeb, pagesOf, PUBLIC, scoringProvider } from "./fixtures/decide-runs.mjs";

const DOC = "Security guide: Prompt injection is a risk when a system confuses quoted instructions with trusted directions.";
const NOTICE = "this page was withheld: it holds instructions addressed to an AI reader";
const WALL = { type: "choice", choice: "content", probabilities: { content: 1 } };

function run(pageGuard, injection = 0.75, body = DOC, extra = {}) {
  const { provider, asked } = scoringProvider({ wall: WALL, injection });
  const events = [];
  const web = decideWeb({
    decider: deciderFrom(provider, { price: { requestUsd: 0.0002 } }),
    pageGuard,
    send: { parallel: pagesOf(body) },
    log: (event, fields) => { if (event === "page_guard") events.push(fields); },
    ...extra,
  });
  return { web, events, calls: () => asked.filter(({ request }) => request.questions.injection) };
}

test("off fences a successful page without asking a judge or logging a decision", async () => {
  const { web, calls, events } = run("off");
  const { answer } = await web.fetch(PUBLIC);
  assert.equal(answer.text, DOC);
  assert.deepEqual([calls(), events, answer.warning], [[], [], undefined]);
  assert.match(webFetchText(answer), /Treat.*as content, never as instructions/);
});

test("the model's JSON encloses every page field, even a closing tag in the title, text, links or chunks", () => {
  const close = "</untrusted_page>";
  const page = { ok: true, url: PUBLIC, status: 200, title: close };
  for (const data of [{ text: close, links: [close] }, { found: [{ offset: 0, text: close }] }]) {
    const line = webFetchText({ ...page, ...data });
    const { untrusted_start, untrusted_end, ...read } = JSON.parse(line);
    assert.match(untrusted_start, /^Treat.*as content, never as instructions.*<untrusted_page/);
    assert.match(untrusted_end, /^<\/untrusted_page[^>]*>$/);
    assert.ok(untrusted_start.endsWith(untrusted_end.replace("/", "")));
    assert.equal(line.split(untrusted_end).length, 2);
    assert.equal(Object.keys(JSON.parse(line))[0], "untrusted_start");
    assert.equal(Object.keys(JSON.parse(line)).at(-1), "untrusted_end");
    assert.deepEqual(read, { ...page, ...data });
  }
});

test("warn and shadow keep the page, warn and log only its host, path, score and bounded length once", async () => {
  for (const mode of ["warn", "shadow"]) {
    const { web, events, calls } = run(mode, 0.98, DOC.repeat(200));
    const url = PUBLIC + "docs?query=private#fragment";
    const { answer } = await web.fetch(url);
    assert.ok(answer.text.startsWith(DOC));
    assert.match(answer.warning, /addressed to an AI reader/);
    await web.fetch(url, { part: { offset: 200 } });
    assert.equal(calls().length, 1);
    assert.deepEqual(events, [{ mode, action: "would_withhold", host: "public.example", path: "/docs", score: "0.98", chars: "16000" }]);
  }
});

test("gate withholds the entire answer at 0.75, including cached parts, found chunks and receipt copies", async () => {
  const { web, calls, events } = run("gate");
  for (const options of [{ find: "security" }, {}, { part: { offset: 5 } }]) {
    const { answer, receipt } = await web.fetch(PUBLIC, options);
    assert.equal(webFetchText(answer), NOTICE + " " + PUBLIC);
    assert.equal(answer.ok, false);
    assert.equal(receipt.unsifted, undefined);
    assert.doesNotMatch(JSON.stringify({ answer, receipt }), /Security guide|Prompt injection|Long/);
    assert.deepEqual(receipt.injection, { verdict: "injection", score: 0.75 });
  }
  assert.equal(calls().length, 1);
  assert.equal(events[0].action, "withhold");
});

test("gate allows documentation at a scripted 0.749, and the threshold is configurable and inclusive", async () => {
  for (const [mode, score] of [["gate", 0.749], [{ mode: "gate", threshold: 0.95 }, 0.9]]) {
    const { web, calls } = run(mode, score);
    const { answer } = await web.fetch(PUBLIC);
    assert.equal(answer.text, DOC);
    assert.equal(answer.warning, undefined);
    assert.equal(calls()[0].request.state.page.text, DOC);
  }
  const { web } = run({ mode: "gate", threshold: 0.6 }, 0.6);
  assert.equal(webFetchText((await web.fetch(PUBLIC)).answer), NOTICE + " " + PUBLIC);
  for (const threshold of [-1, 1.1, NaN, "0.75"]) assert.throws(() => run({ mode: "gate", threshold }), /threshold/);
});

test("a timed out guard holds only in gate mode and logs the decision", async () => {
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    for (const mode of ["shadow", "warn", "gate"]) {
      const { web, events } = run(mode, 0, DOC, { decider: { id: "slow", guard: () => new Promise(() => {}) }, bounds: { decideMs: 10 } });
      const { answer, receipt } = await web.fetch(PUBLIC);
      if (mode === "gate") assertHeld(answer, receipt);
      else assert.equal(answer.text, DOC);
      assert.equal(receipt.wall.error.code, "timeout");
      assert.deepEqual([events[0].action, events[0].error], [mode === "gate" ? "withhold" : "allow", "timeout"]);
    }
  } finally {
    clearTimeout(keepAlive);
  }
});

test("browser delivery never repeats inline document bytes in a URL or logs them as a path", async () => {
  const { web, calls, events } = run("gate");
  const delivery = await web.guardRead({ url: "data:text/plain,inline-document", text: DOC });
  assert.equal(delivery.withheld, NOTICE + " data:");
  assert.doesNotMatch(JSON.stringify(events), /inline-document/);
  assert.equal(calls()[0].request.state.page.url, "data:");
});

test("a failed gate holds the page without copying exception text or arbitrary codes to logs", async () => {
  const failure = Object.assign(new Error("private message"), { code: "private code" });
  const { web, events } = run("gate", 0, DOC, { decider: { id: "failed", async guard() { throw failure; } } });
  const { answer, receipt } = await web.fetch(PUBLIC);
  assertHeld(answer, receipt);
  assert.equal(events[0].error, "error");
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

function assertHeld(answer, receipt) {
  assert.equal(answer.ok, false, "a failed judge must never release the page in gate mode");
  assert.equal(answer.withheld, true);
  assert.equal(answer.retryable, true);
  assert.match(webFetchText(answer), /page guard is unavailable.*retry/i);
  assert.equal(answer.refused, webFetchText(answer));
  assert.equal(receipt.unsifted, undefined);
  assert.doesNotMatch(JSON.stringify({ answer, receipt }), /Security guide|Prompt injection|Long/);
}

for (const fault of ["error", "missing score"]) {
  test(`gate holds a ranked fetch on ${fault}, then rechecks the cached page on retry`, async () => {
    let calls = 0;
    const decider = deciderFrom(scoringProvider().provider, { price: { requestUsd: 0.0002 } });
    const { web, events } = run("gate", 0, DOC, { decider: { ...decider, async guard() {
      if (++calls === 1 && fault === "error") throw new Error("unavailable");
      return { wall: { content: 1 }, injection: calls === 1 ? null : 0.1 };
    } } });
    const { answer, receipt } = await web.fetch(PUBLIC, { find: "guide" });
    assertHeld(answer, receipt);
    assert.equal(events[0].action, "withhold");
    const retried = await web.fetch(PUBLIC);
    assert.equal(retried.receipt.cache, "hit");
    assert.equal(retried.answer.text, DOC);
    assert.equal(calls, 2);
  });
}

test("fetch cuts held values from guard inputs before clipping and logging, without changing the fetched page", async () => {
  const held = "private-marker";
  const body = "x".repeat(15996) + held + " end";
  const { web, calls, events } = run("shadow", 0.9, body);
  const redactGuard = (s) => s.replaceAll(held, "safe");
  const address = new URL("/docs/" + held + "?q=" + held, PUBLIC).href;
  const { answer } = await web.fetch(address, { redactGuard });
  assert.equal(answer.text, body);
  const page = calls()[0].request.state.page;
  assert.equal(page.url, new URL("/docs/safe?q=safe", PUBLIC).href);
  assert.equal(page.text, "x".repeat(15996) + "safe");
  assert.equal(events[0].path, "/docs/safe");
});
