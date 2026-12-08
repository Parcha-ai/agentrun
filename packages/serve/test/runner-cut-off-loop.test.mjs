// The runner cuts what a run hands it without holding its event loop, which renews every claim it holds. A cut of a
// write of megabytes made on that loop held it for tens of seconds: every claim ran out unrenewed, and every run the
// runner held was lost with the one that wrote it. So a large text is cut in a worker (a journal stage, a commit's
// carried cut), cut only as far as it is shown (a log line, an error, a summary, a span name, a live view's ids), or not
// shown at all while it runs (a running tool's args). None of these lets a held secret through: past a bound, text is
// dropped for a note that names its size, never shown or stored uncut. These pin:
// - a secret past each bound appears in no record the runner emits: the live view, a journal stage, a log line;
// - a secret that straddles the bound of a shown head is still cut;
// - the work the event loop does for a text of megabytes is bounded: the characters the redaction pipeline reads on it
//   (scanned.chars), and the most characters of one write cut on it (runCuts.inlineMost);
// - fail closed: a stage the worker does not cut within its deadline is refused, and nothing of it comes back.
import assert from "node:assert/strict";
import { test } from "node:test";

const { heldRedactorOf, headCut, leftOutNote, stagedCut, SHOWN_HEAD_CHARS, widestForm } = await import("../dist/runner/redact.js");
const { answersUse, cutOffLoop, heldUse, INLINE_CUT_CHARS, runCuts, RunCutUnserved } = await import("../dist/runner/run-cut-pool.js");
const { cutHeld, LIVE_ARGS_CHARS, LIVE_ID_CHARS, liveArgsNote, withLiveTicker } = await import("../dist/runner/live-ticker.js");
const { journalTarget } = await import("../dist/runner/run-child-host.js");
const { scanned } = await import("../dist/redact/match.js");

/** A value the runner holds as a secret, never in the clear in this file's source. */
const SECRET = `held-cut-${"q".repeat(10)}-${"5".repeat(10)}`;
const MB = 1_048_576;
/** `n` characters of filler that hold no secret and no form of one. */
const filler = (n) => "lorem ipsum dolor sit amet ".repeat(Math.ceil(n / 27)).slice(0, n);

/** Every string in `value` (property names included), joined, to look for the secret in. */
const allText = (value) => JSON.stringify(value) ?? "";

/** A journal stage as a run's process hands it: a tool's call and its answer, the answer `text`. */
const stageOf = (text) => ({ take: [{ id: "c1", name: "fetch", args: { url: "https://example.test/page" }, answer: { content: [{ type: "text", text }] } }] });

/** The stage's cut as the runner's journal makes it (run-child-host.ts journalTarget): off the loop when it is large. */
const cutStage = (cut, staged, timeMs) => cutOffLoop([heldUse(cut), answersUse(cut, (text) => cut(text))], ([held, answered]) => stagedCut(staged, held, answered), timeMs);

test("a secret past each size bound appears in no record the runner emits: live view, journal stage, log line", async () => {
  const cut = heldRedactorOf([SECRET], []);
  const deep = `${filler(2 * MB)} ${SECRET} ${filler(1_000)}`;

  // The live view: a running tool's args past LIVE_ARGS_CHARS are a note of their size, the secret nowhere in the row.
  for (const args of [{ body: deep }, { body: `${SECRET} ${filler(LIVE_ARGS_CHARS)}` }, { [SECRET]: filler(LIVE_ARGS_CHARS + 1) }]) {
    const row = cutHeld({ tools: [{ callId: "c1", name: "write_file", args }] }, [SECRET]);
    assert.equal(row.tools[0].args, liveArgsNote(Buffer.byteLength(Object.entries(args).flat().join(""), "utf8")));
    assert.ok(!allText(row).includes(SECRET), "the live row shows a held secret");
  }
  // Below the bound the args are cut and shown, as before.
  const small = cutHeld({ tools: [{ callId: "c1", name: "write_file", args: { body: `echo ${SECRET}` } }] }, [SECRET]);
  assert.equal(small.tools[0].args.body, "echo [redacted]");

  // A journal stage: cut in the worker, the secret deep in the answer cut there.
  const staged = await cutStage(cut, stageOf(deep));
  assert.ok(!allText(staged).includes(SECRET), "the journal stage holds a held secret");
  assert.ok(allText(staged).includes("[redacted]"), "the journal stage's secret is cut, not dropped with its text");
  assert.equal(staged.take[0].answer.content[0].text.length, deep.length - SECRET.length + "[redacted]".length);

  // A log line, an error, a summary: a head shown, the rest a note of its size, the secret past the head in neither.
  const line = headCut(cut, deep, SHOWN_HEAD_CHARS);
  assert.ok(!line.includes(SECRET), "the log line shows a held secret");
  assert.ok(line.endsWith(leftOutNote(Buffer.byteLength(deep, "utf8"))), "the log line ends with a note of the text's size");
  assert.ok(line.length <= SHOWN_HEAD_CHARS + leftOutNote(Buffer.byteLength(deep, "utf8")).length);
});

test("a secret that straddles the bound of a shown head is still cut, whatever character the bound falls on", () => {
  const cut = heldRedactorOf([SECRET], []);
  const keep = 4_096;
  for (let from = keep - SECRET.length - 1; from <= keep + 1; from++) {
    const text = `${filler(from)}${SECRET}${filler(keep * 4)}`;
    const shown = headCut(cut, text, keep);
    // No run of the secret long enough to be told from filler: none of its distinctive middle shows.
    assert.ok(!shown.includes(SECRET.slice(0, 12)) && !shown.includes(SECRET.slice(-12)), `the secret at ${from} shows past the cut`);
    assert.ok(shown.length <= keep + leftOutNote(Buffer.byteLength(text, "utf8")).length);
  }
  // A secret that ends just past the read window is cut too: the window reaches past the head by a held value's widest form.
  const window = keep + widestForm([SECRET]);
  const text = `${filler(window - SECRET.length + 3)}${SECRET}`;
  assert.ok(!headCut(cut, text, keep).includes(SECRET.slice(0, 12)));
  // A live view's id or name over LIVE_ID_CHARS with the secret across the bound.
  const id = `${filler(LIVE_ID_CHARS - 5)}${SECRET}${filler(LIVE_ID_CHARS)}`;
  const row = cutHeld({ tools: [{ callId: id, name: id }] }, [SECRET]);
  assert.ok(!allText(row).includes(SECRET.slice(0, 12)) && !allText(row).includes(SECRET.slice(-12)), "a live id shows the secret across its bound");
});

test("the event loop's work for a text of megabytes is bounded: characters read by the redaction pipeline, and the most cut inline", async () => {
  const cut = heldRedactorOf([SECRET], []);
  const big = `${filler(4 * MB)} ${SECRET}`;
  const counted = async (work) => {
    scanned.chars = 0;
    await work();
    return scanned.chars;
  };
  // The live view of a running tool whose args hold 4 MB: their size is counted, nothing of them is redacted.
  const live = await counted(() => cutHeld({ tools: [{ callId: "c1", name: "write_file", args: { body: big } }] }, [SECRET]));
  assert.ok(live < 64 * 1_024, `the live view's cut of 4 MB of args read ${live} characters on the event loop`);
  // A log line of 4 MB: only its head and the widest form of a held value past it are read, so it reads what a line of
  // twice that window reads, whatever its length.
  const line = await counted(() => headCut(cut, big, SHOWN_HEAD_CHARS));
  const short = await counted(() => headCut(cut, big.slice(0, 2 * (SHOWN_HEAD_CHARS + widestForm([SECRET]))), SHOWN_HEAD_CHARS));
  assert.ok(line <= short * 1.05, `a 4 MB log line read ${line} characters on the event loop, a line of its window ${short}`);
  // A journal stage of 4 MB: cut in the worker, whose reads are its own; the event loop reads none of it to cut it.
  const before = runCuts.inlineMost;
  const pooled = runCuts.pooled;
  const stage = await counted(() => cutStage(cut, stageOf(big)));
  assert.equal(runCuts.pooled, pooled + 1, "the 4 MB stage was not cut in the worker");
  assert.equal(runCuts.inlineMost, before, "the 4 MB stage was cut on the event loop");
  assert.ok(runCuts.inlineMost <= INLINE_CUT_CHARS, `a write of ${runCuts.inlineMost} characters was cut on the event loop`);
  assert.ok(stage < 64 * 1_024, `the 4 MB stage read ${stage} characters on the event loop`);
  // The same amount of text cut on the event loop, for scale: what the bounds above keep off it.
  const whole = await counted(() => cut(`${big} `));
  assert.ok(whole > 100 * line, `a whole cut of 4 MB read ${whole} characters, its head cut ${line}`);
});

test("fail closed: a stage the worker does not cut within its deadline is refused, and the next is cut", async () => {
  const cut = heldRedactorOf([SECRET], []);
  const big = `${filler(8 * MB)} ${SECRET}`;
  await assert.rejects(cutStage(cut, stageOf(big), 1), (error) => error instanceof RunCutUnserved && !String(error.message).includes(SECRET));
  const next = await cutStage(cut, stageOf(`${filler(INLINE_CUT_CHARS * 2)} ${SECRET}`));
  assert.ok(!allText(next).includes(SECRET) && allText(next).includes("[redacted]"), "the stage after a refused one was not cut");
});

test("a large stage of a run that carried keys is cut by the runner's cut and then the carried one, both off the loop", async () => {
  // The carried value is held too (HeldRedact.carry), so the runner's cut already changes the text the carried cut reads:
  // each cut is its own pass in the worker, never one walk that guesses what the first cut makes.
  const CARRIED = `carried-key-${"z".repeat(12)}-${"7".repeat(8)}`;
  const cut = heldRedactorOf([SECRET], []);
  cut.carry("run-1", [CARRIED]);
  const written = [];
  const journal = { stage: (staged) => void written.push(staged), commit: async () => ({}), mintId: () => "id-1" };
  const target = journalTarget(journal, cut, () => cut.carried("run-1"));
  const pooled = runCuts.pooled;
  await target("stage", [stageOf(`${filler(2 * MB)} ${SECRET} ${filler(1_000)} ${CARRIED} ${filler(1_000)}`)]);
  await target("commit", [{ take: [] }]);
  assert.equal(written.length, 1, "the stage was refused");
  assert.ok(!allText(written[0]).includes(SECRET) && !allText(written[0]).includes(CARRIED), "the stage holds a secret");
  assert.equal(allText(written[0]).split("[redacted]").length - 1, 2, "each secret is cut, not dropped with its text");
  assert.ok(runCuts.pooled >= pooled + 2, "both cuts were made in the worker");
});

test("a live row whose args are a wide array is cut, and a row whose cut fails stops no other run's live view", async (t) => {
  // An array of hundreds of thousands of members: walked one member at a time, never spread into one call.
  const wide = cutHeld({ tools: [{ callId: "c1", name: "write_file", args: { nums: Array.from({ length: 200_000 }, (_, i) => i) } }] }, [SECRET]);
  assert.equal(wide.tools[0].args.nums.length, 200_000);
  const words = Array.from({ length: 200_000 }, () => SECRET);
  const over = cutHeld({ tools: [{ callId: "c1", name: "write_file", args: { words } }] }, [SECRET]);
  assert.equal(over.tools[0].args, liveArgsNote(Buffer.byteLength(["words", ...words].join(""), "utf8")));

  // One run's held args cannot be read for the cut: its row is written as nothing held, and the other run's row still
  // goes out, cut, at the ticks after it.
  const puts = [];
  const store = { live: { put: async (rows) => void puts.push(...rows), drop: async () => {}, read: async () => [] } };
  const unreadable = new Proxy({}, { ownKeys: () => { throw new Error("unreadable"); } });
  const loopOf = (args, ms) => (deps) => ({
    start: async () => {
      deps.live?.(() => ({ tools: [{ callId: "c1", name: "bash", args }] }));
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { state: "interrupted" };
    },
    command: async () => ({ refused: "no" }),
    stop: async () => {},
  });
  const runs = new Map([["run-bad", loopOf(unreadable, 60)], ["run-ok", loopOf({ command: `echo ${SECRET}` }, 60)]]);
  let next;
  const ticker = withLiveTicker(store, (deps) => runs.get(next)(deps), { tickMs: 10 });
  t.after(() => ticker.close());
  const deps = () => ({ redact: heldRedactorOf([SECRET], []), journal: () => undefined, flush: async () => {}, signal: new AbortController().signal });
  next = "run-bad";
  const bad = ticker.createLoop(deps());
  await bad.start({ runId: "run-bad", runner: "runner-a", epoch: 1, until: Date.now() + 60_000, from: "queued" });
  next = "run-ok";
  const ok = ticker.createLoop(deps());
  await ok.start({ runId: "run-ok", runner: "runner-a", epoch: 1, until: Date.now() + 60_000, from: "queued" });
  await ticker.close();
  assert.ok(puts.some((row) => row.claim.runId === "run-bad" && row.state.tools.length === 0), "the unreadable row was not written as nothing held");
  const shown = puts.filter((row) => row.claim.runId === "run-ok");
  assert.ok(shown.length > 0, "the other run's live view stopped after one row's cut failed");
  assert.equal(shown.at(-1).state.tools[0].args.command, "echo [redacted]");
  assert.ok(!allText(puts).includes(SECRET), "a live row holds the secret");
});
