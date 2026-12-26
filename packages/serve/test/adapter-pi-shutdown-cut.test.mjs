// pi through the adapter loop: a runner told to stop (a deploy) while a tool runs. The run's journal stays open until its
// computer is let go, so a call that the stop cut could still be written, with the stop's own words, as if the tool had
// answered. A tool that acts is left open instead, as a killed runner leaves it: the next claim's pi finds it, says that it
// was interrupted and may have partially run, and never runs it again. A tool that only reads isn't run again either: the
// model reads that it has no result. A call that ended well beside the stop keeps its answer.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
after(closeOpenSessions);

const RUN = "run-1";
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
const aborted = (signal) => new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", resolve, { once: true })));

/** What the tool does of its stop, what the model is told of the call by the next claim, and whether it only reads: it
 *  runs once either way. */
const CASES = [
  ["throws the stop's error", async (signal) => { await aborted(signal); throw signal.reason; }, /interrupted and may have partially run/],
  ["answers with an error of its own", async (signal) => { await aborted(signal); return { text: "the command was cut off", isError: true }; }, /interrupted and may have partially run/],
  ["ended well as the stop came", async (signal) => { await aborted(signal); return { text: "42 rows written" }; }, /42 rows written/],
  ["only reads", async (signal) => { await aborted(signal); throw signal.reason; }, /"content":"This call was interrupted because the server stopped\. It has no result\. Call it again if you still need it\."/, true],
];

for (const [label, answer, told, reads = false] of CASES) {
  test(`pi: a runner's stop in a tool call that ${label}: the next claim's model is told the truth of it, and it ran once`, { timeout: 60_000 }, async (t) => {
    const opened = await stores({ runners: 2 });
    await queue(opened.server, RUN);
    const requests = [];
    let ran = 0;
    let started = () => {};
    const running = new Promise((resolve) => (started = resolve));
    const tools = { work: { name: "work", replaySafe: reads, ask: false, run: async () => "" } };
    const spec = piAdapterSpec({ script: [{ call: "work" }, { say: "done" }], tools, hooks: quiet }, { requests });
    const createLoop = createAdapterLoop(async (claim, run) => {
      const made = await spec(claim, run);
      const [work] = made.session.tools;
      const call = async (_args, context) => (ran++, started(), await answer(context.signal));
      // Letting the computer go takes a while: the journal takes the run's last commits until it has.
      const beforeRelease = [async () => void (await new Promise((resolve) => setTimeout(resolve, 400)))];
      return { ...made, session: { ...made.session, tools: [{ ...work, call }] }, lifecycle: { beforeRelease } };
    });
    const first = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", ...TIMING });
    t.after(() => first.close().catch(() => {}));
    await running;
    await first.close();
    const second = startRunner({ store: opened.runners[1], createLoop, name: "runner-b", ...TIMING });
    t.after(() => second.close().catch(() => {}));
    await until(async () => (await opened.server.runs.get(RUN)).state === "ended", "the run ends well", 15_000);
    const results = JSON.stringify(requests).match(/tool_result.{0,400}/g) ?? [];
    assert.ok(results.length > 0, "the model was told of the call");
    for (const result of results) {
      assert.match(result, told);
      assert.doesNotMatch(result, /writes nothing more/);
    }
    assert.equal(ran, 1);
  });
}
