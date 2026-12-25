// pi summarises a long conversation by its model's own window (runner/compaction.ts), whatever its size, and goes on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { answerReserve, summaryRoom, resultsEnd } from "@parcha/agentrun-kernel/process";
import { maxTokens, seen, sized } from "./fixtures/faux-compacts.mjs";
import { agent, serve } from "./support.mjs";
import { until } from "./trigger-support.mjs";

test("the room a summary is made in, by window", () => {
  const at = (window) => { const { free, kept } = summaryRoom(window); return [window - free, kept]; };
  assert.deepEqual([32_000, 65_536, 128_000, 131_072, 272_000, 400_000].map(at), [[17_600, 4_800], [36_045, 9_830], [95_232, 19_200], [98_304, 19_660], [208_000, 40_000], [336_000, 40_000]]);
  for (const window of [1_000, 8_192, 32_000, 32_768, 65_535, 65_536, 65_537, 72_817, 72_818, 72_819, 128_000, 131_071, 131_072, 131_073, 200_000, 272_000, 400_000, 1_048_576]) {
    const { free, kept } = summaryRoom(window);
    assert.ok(resultsEnd(window) - (window - free) >= Math.floor(0.8 * answerReserve(window)), `${window}: a turn's results still have room past the point the summary is made at`);
    assert.ok(kept + 0.8 * free < window - free, `${window}: what a summary leaves is under the point the next is made at`);
  }
});

// The faux model's route holds a window at 200,000: the larger ones run in translated-route-window.test.mjs.
for (const window of [32_000, 128_000, 200_000]) {
  test(`pi on a window of ${window}: past its summary, and a follow-up`, { timeout: 120_000 }, async (t) => {
    const step = Math.floor(window / 20);
    sized({ contextWindow: window, maxTokens: 32_000, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, step, steps: 20 });
    const { api } = await serve(t, { faux: new URL("./fixtures/faux-compacts.mjs", import.meta.url).pathname });
    assert.equal((await api("POST", "/agents", agent("long"))).status, 201);
    const { status, body } = await api("POST", "/agents/long/runs", { input: { content: "Work through it." } });
    assert.ok(status < 300, JSON.stringify(body));
    const run = body.run_id;
    const answered = (turns) => until(async () => {
      const { body: now } = await api("GET", `/runs/${run}`);
      return (now.status === "failed" || (now.status === "completed" && now.completed_turn >= turns)) && now;
    }, 90_000, `turn ${turns} ends`);
    const first = await answered(1);
    assert.equal(first.status, "completed", JSON.stringify(first.error));
    const before = seen.length;
    const more = await api("POST", `/runs/${run}/messages`, { content: "And the rest." });
    assert.ok(more.status < 300, JSON.stringify(more.body));
    const second = await answered(first.completed_turn + 1);
    assert.equal(second.status, "completed", JSON.stringify(second.error));
    assert.ok(seen.length > before, "the follow-up was answered");
    const { free, kept } = summaryRoom(window);
    const at = window - free;
    const work = seen.filter((request) => !request.summary);
    const made = seen.flatMap((request, i) => (request.summary ? [i] : []));
    assert.ok(made.length >= 1, "a summary was made");
    assert.ok(work.every((request) => request.tokens <= at + 1_500), `no request past ${at}`);
    for (const i of made) {
      assert.ok(seen[i - 1].tokens + 1.2 * step > at, `the summary was made near ${at}, after ${seen[i - 1].tokens}`);
      assert.ok(seen[i].most >= Math.min(0.8 * free, maxTokens) - 1, `the summary may take ${seen[i].most}`);
      assert.ok(seen[i + 1].told && seen[i + 1].tokens <= kept + step + 6_000, `what is kept: ${seen[i + 1].tokens}`);
    }
  });
}
