// pi through the adapter loop: a runner told to stop (a deploy) while a tool runs. The run's journal stays open until its
// computer is let go, so a call that the stop cut could still be written, with the stop's own words, as if the tool had
// answered. A tool that acts is left open instead, as a killed runner leaves it: the next claim's pi finds it, says that it
// was cut off and that its work may still be running, and never runs it again. A tool that only reads isn't run again either: the
// model reads that it has no result. A call that ended well beside the stop keeps its answer.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { runViewOverStore } = await import("../dist/store-view.js");
const { CUT_OFF_TEXT, cutOffTold } = await import("../dist/runner/adapters/pi.js");
after(closeOpenSessions);

const RUN = "run-1";
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
const aborted = (signal) => new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", resolve, { once: true })));

/** The model is told that the work may go on, and to look before it repeats any. */
const TOLD = /interrupted before it reported an outcome.*may still be running, or may have ended.*Look first/;

/** What the tool does of its stop, what the model is told of the call by the next claim, and whether it only reads: it
 *  runs once either way. */
const CASES = [
  ["never began its work and throws the stop's error", async (signal) => { await aborted(signal); throw signal.reason; }, TOLD],
  ["answers with an error of its own", async (signal) => { await aborted(signal); return { text: "the command was cut off", isError: true }; }, TOLD],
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

// The work of a call the stop cut is its own process: it can outlive the runner, or end before the next claim, and the next
// claim cannot know which. The model is told so either way, and nothing runs the call again.
for (const [label, livesOn] of [["lives on past the hand-over", true], ["ended before the next claim", false]]) {
  test(`pi: a command that ${label}: the next claim's model is told to look first, and the command ran once`, { timeout: 60_000 }, async (t) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pi-cut-off-"));
    const file = join(dir, "steps.txt");
    const steps = () => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
    const opened = await stores({ runners: 2 });
    await queue(opened.server, RUN);
    const requests = [];
    const seenAt = [];
    const tools = { work: { name: "work", replaySafe: false, ask: false, run: async () => "" } };
    const hold = { release: undefined };
    const spec = piAdapterSpec({ script: [{ call: "work" }, { say: "done" }], tools, hooks: quiet }, { requests: { push: (body) => (seenAt.push(steps()), requests.push(body)) } });
    const createLoop = createAdapterLoop(async (claim, run) => {
      const made = await spec(claim, run);
      const [work] = made.session.tools;
      const call = async (_args, context) => {
        const child = spawn("bash", ["-c", `echo began >> "$0"; ${livesOn ? "read -r _" : "sleep 0.2"}; echo ended >> "$0"`, file], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
        hold.release = () => child.stdin.end();
        await aborted(context.signal);
        throw context.signal.reason;
      };
      return { ...made, session: { ...made.session, tools: [{ ...work, call }] } };
    });
    t.after(() => { hold.release?.(); rmSync(dir, { recursive: true, force: true }); });
    const first = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", ...TIMING });
    t.after(() => first.close().catch(() => {}));
    await until(() => steps().includes("began"), "the command at work");
    await first.close();
    if (!livesOn) await until(() => steps().includes("ended"), "the command's end");
    const second = startRunner({ store: opened.runners[1], createLoop, name: "runner-b", ...TIMING });
    t.after(() => second.close().catch(() => {}));
    await until(async () => (await opened.server.runs.get(RUN)).state === "ended", "the run ends well", 15_000);
    assert.equal(requests.length, 2, "one request more, and no other");
    assert.match(JSON.stringify(requests[1]), TOLD);
    assert.equal(seenAt[1], livesOn ? "began\n" : "began\nended\n", "what stood as the model was told");
    hold.release();
    await until(() => steps().includes("ended"), "the command's own end");
    assert.equal(steps(), "began\nended\n", "it ran once, and the hand-over did not end it");
  });
}

// A model request under way as its runner is told to stop is the next runner's, whatever ends it here while the run's
// computer is being let go: its provider breaks it off as the runner begins to close, before its answer, right after the
// answer's first event, or once its first words have come through. The release is held for three seconds.
const HALF = "half of an answer";
const sse = (events) => new TextEncoder().encode(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
const BEGUN = [{ type: "message_start", message: { id: "msg_cut", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } }];
const WORDS = [...BEGUN, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: HALF } }];
for (const [moment, came, breaks] of [["before its answer"], ["in its answer", BEGUN, () => Promise.resolve()], ["after its first words", WORDS, () => new Promise((resolve) => setTimeout(resolve, 200))]]) {
  test(`pi: a model request that breaks off ${moment} as its runner closes is asked by the next runner, and the run ends with its answer`, { timeout: 60_000 }, async (t) => {
    const opened = await stores({ runners: 2 });
    await queue(opened.server, RUN);
    const script = [{ call: "work" }, { say: "done" }];
    const tools = { work: { name: "work", replaySafe: false, ask: false, run: async () => "worked" } };
    const requests = [];
    const answers = scriptedOrigin(script, requests);
    let first, closing;
    const spec = piAdapterSpec({ script, tools, hooks: quiet }, {
      fetch: async (...request) => {
        if (requests.length !== 1 || closing) return await answers(...request);
        closing = first.close();
        if (!came) throw new TypeError("terminated");
        const body = new ReadableStream({ start: (stream) => (stream.enqueue(sse(came)), void breaks().then(() => stream.error(new TypeError("terminated")))) });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });
    const createLoop = createAdapterLoop(async (claim, run) => {
      const beforeRelease = [async () => void (claim.epoch === 1 && (await new Promise((resolve) => setTimeout(resolve, 3_000))))];
      return { ...(await spec(claim, run)), lifecycle: { beforeRelease } };
    });
    first = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", ...TIMING });
    t.after(() => first.close().catch(() => {}));
    await until(() => closing !== undefined, "the second request under way");
    await closing;
    assert.equal(requests.length, 1, "no request reached the model after the stop");
    const second = startRunner({ store: opened.runners[1], createLoop, name: "runner-b", ...TIMING });
    t.after(() => second.close().catch(() => {}));
    const row = await until(async () => {
      const now = await opened.server.runs.get(RUN);
      return ["ended", "failed"].includes(now.state) && now;
    }, "the run's end", 15_000);
    assert.equal(row.state, "ended", row.summary);
    assert.equal(requests.length, 2, "the next runner asked it, once");
    const { view } = await runViewOverStore(opened.server, RUN, { origin: "", serverSecrets: () => [], sealKey: undefined });
    assert.equal(view.result.final_answer, "done");
    assert.ok(!JSON.stringify(requests[1]).includes(HALF), "what had come of it is no answer in the next request");
    const records = await journalRecords(opened.server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
    const said = records.entries.flatMap((entry) => entry.model ?? []).filter((message) => message.role === "assistant");
    assert.deepEqual(said.filter((message) => JSON.stringify(message.content).includes(HALF)).map((message) => message.stopReason), came === WORDS ? ["aborted"] : [], "nor one on the run's record");
    assert.equal(said.filter((message) => JSON.stringify(message.content).includes('"done"')).length, 1, "the answer stands once");
  });
}

test("a cut-off call's result: each way pi says it reads as one that may still be running, its output kept; every other result as it stands", () => {
  const result = (text, ...before) => ({ role: "toolResult", toolCallId: "c1", toolName: "work", content: [...before, { type: "text", text }], isError: true });
  const kept = { type: "text", text: "line 1\n" };
  for (const words of ["Tool work was interrupted and may have partially run", "Tool work was interrupted by a restart and may have partially run", "Tool work was interrupted once; it is not run again", "Tool work was interrupted 3 times in a row; it is not run again"]) {
    assert.deepEqual(cutOffTold(result(`<harness>\n[error] ${words}\n[info] cut\n</harness>`, kept)), result(`<harness>\n[error] ${CUT_OFF_TEXT}\n[info] cut\n</harness>`, kept));
  }
  for (const other of [result("<harness>\n[error] Tool work was aborted\n</harness>"), result("<harness>\n[error] Tool work was not started: its caller ended with a restart\n</harness>"), result("[error] Tool work was interrupted and may have partially run"), { role: "user", content: "Tool work was interrupted and may have partially run" }]) assert.equal(cutOffTold(other), other);
});
