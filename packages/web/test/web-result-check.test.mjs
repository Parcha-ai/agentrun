import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { webFetchText } from "../dist/index.js";
import { deciderFrom } from "../dist/server.js";
import { pagesOf, scoringProvider } from "./fixtures/decide-runs.mjs";
import { fakeWeb, PUBLIC } from "./fixtures/web-runs.mjs";

const text = "PAGE-A";
const page = { url: PUBLIC, text, form: "text" };
const wall = { type: "choice", choice: "content", probabilities: { content: 1 } };
const decider = () => deciderFrom(scoringProvider({ wall, injection: 0 }).provider, { price: { requestUsd: 0.0002 } });

function watchRejections(t) {
  const errors = [];
  const caught = error => errors.push(error);
  process.on("unhandledRejection", caught);
  t.after(async () => {
    await tick();
    process.off("unhandledRejection", caught);
    assert.deepEqual(errors, []);
  });
}

async function read(web, tool) {
  if (tool === "web_fetch") {
    const { answer, receipt } = await web.fetch(PUBLIC);
    if (answer.withheld) {
      assert.equal(receipt.unsifted, undefined);
      assert.doesNotMatch(JSON.stringify(answer), /PAGE-A|CHECK-A/);
    }
    return { message: webFetchText(answer), retryable: answer.retryable };
  }
  const reply = await web.guardRead(page);
  return { message: reply.withheld ?? reply.show(text), retryable: reply.retryable };
}

for (const tool of ["web_fetch", "browser_read"]) {
  for (const mode of ["gate", "shadow", "warn"]) {
    test(`${tool} in ${mode} handles a rejected result check without leaking its error`, async t => {
      watchRejections(t);
      const events = [];
      const make = checkResult => fakeWeb({
        judge: { decider: decider(), pageGuard: mode, checkResult },
        send: { parallel: pagesOf(text) },
        log(event, fields) { if (event === "result_guard") events.push(fields); },
      });
      const expected = await read(make(), tool);
      assert.match(expected.message, /PAGE-A/);
      let checks = 0;
      const web = make(async () => { if (++checks === 1) throw new Error("CHECK-A"); });
      const first = await read(web, tool);
      if (mode === "gate") {
        assert.equal(first.retryable, true);
        assert.match(first.message, /page guard is unavailable.*retry/i);
        assert.doesNotMatch(first.message, /PAGE-A|CHECK-A/);
        assert.deepEqual(await read(web, tool), expected);
        assert.equal(checks, 2);
      } else {
        assert.deepEqual(first, expected);
        assert.equal(checks, 1);
      }
      assert.deepEqual(events, [{ mode, surface: "web", tool, harm: "unjudged", action: mode === "gate" ? "withhold" : "would_withhold" }]);
    });
  }
}

test("a rejected shared page check leaves no unhandled cleanup promise or cached failure", async t => {
  watchRejections(t);
  let attempts = 0;
  const web = fakeWeb({ judge: { pageGuard: "gate", decider() {
    if (++attempts === 1) throw new Error("JUDGE-A");
    return decider();
  } } });
  await assert.rejects(web.guardRead(page), /JUDGE-A/);
  await tick();
  assert.match((await web.guardRead(page)).show(text), /PAGE-A/);
});

test("a logging failure cannot release a gated page or interrupt shadow delivery", async t => {
  watchRejections(t);
  for (const pageGuard of ["gate", "shadow"]) {
    const web = fakeWeb({
      judge: { decider: decider(), pageGuard, checkResult() { throw new Error("CHECK-A"); } },
      log(event) { if (event === "result_guard") throw new Error("LOG-A"); },
    });
    const reply = await web.guardRead(page);
    if (pageGuard === "gate") assert.equal(reply.retryable, true);
    else assert.match(reply.show(text), /PAGE-A/);
  }
});
