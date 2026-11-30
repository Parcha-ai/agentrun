// The server's stop policy on SIGINT and SIGTERM (stop-signals.ts), on a fake clock and timer: one stop per press, a
// later signal stops at once, and a stop past its deadline stops at once. Each exits once, and its line says the cut
// runs resume on the next start. The first signal says one line, naming it, the runs it drains and for how long, so a
// platform's drain shows in the log. cli-stop.test.mjs walks the first two through the real CLI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEADLINE_MARGIN_MS, REPEAT_MS, stopLine, stopOnce, stopOnSignals } from "../dist/stop-signals.js";

function harness({ runs = 1, boundMs = 4_000 } = {}) {
  let clock = 0;
  const timers = [];
  const said = [];
  const codes = [];
  let closes = 0;
  let finish;
  const closed = new Promise((resolve) => (finish = resolve));
  const stop = stopOnSignals({
    close: () => (closes++, closed),
    stopping: () => ({ runs, boundMs }),
    done: (code) => codes.push(code),
    say: (line) => said.push(line),
    now: () => clock,
    setTimer: (run, ms) => timers.push({ run, at: clock + ms }),
  });
  return { stop, said, codes, timers, closes: () => closes, finish, at: (ms) => (clock = ms) };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a repeat within the window is the same stop: one close, and it exits 0 when the close ends", async () => {
  const h = harness();
  h.stop("SIGTERM");
  h.at(REPEAT_MS - 1);
  h.stop("SIGTERM");
  assert.equal(h.closes(), 1);
  assert.deepEqual(h.said, ["SIGTERM: stopping, draining 1 run for up to 4 s"], "the first signal's line alone: the repeat says nothing");
  h.finish();
  await settle();
  assert.deepEqual(h.codes, [0]);
});

test("a signal after the window stops at once with 130, saying the runs resume; the close ending later changes nothing", async () => {
  const h = harness({ runs: 2 });
  h.stop("SIGINT");
  h.at(REPEAT_MS);
  h.stop("SIGINT");
  assert.deepEqual(h.said, ["SIGINT: stopping, draining 2 runs for up to 4 s", "stopping now; runs resume on the next start (2 were running)"]);
  assert.deepEqual(h.codes, [130]);
  h.finish();
  await settle();
  assert.deepEqual(h.codes, [130], "it exits once");
});

test("a stop past its runs' drain bound and the margin stops at once: the deadline is set when the stop begins", async () => {
  const h = harness({ runs: 1, boundMs: 4_000 });
  h.stop("SIGTERM");
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].at, 4_000 + DEADLINE_MARGIN_MS, "its runs' drain bound plus the margin");
  h.at(h.timers[0].at);
  h.timers[0].run();
  assert.deepEqual(h.said, ["SIGTERM: stopping, draining 1 run for up to 4 s", "the stop passed its deadline, stopping now; runs resume on the next start (1 was running)"]);
  assert.deepEqual(h.codes, [130]);
  h.finish();
  await settle();
  assert.deepEqual(h.codes, [130], "a close that ends after the deadline doesn't exit again");
});

test("a stop with no runs left says no count, and a deadline after a clean end does nothing", async () => {
  const h = harness({ runs: 0, boundMs: 0 });
  h.stop("SIGTERM");
  h.finish();
  await settle();
  assert.deepEqual(h.codes, [0]);
  h.timers[0].run();
  assert.deepEqual(h.codes, [0]);
  assert.deepEqual(h.said, ["SIGTERM: stopping, no runs to drain"]);
  const quiet = harness({ runs: 0 });
  quiet.stop("SIGINT");
  quiet.at(REPEAT_MS);
  quiet.stop("SIGINT");
  assert.deepEqual(quiet.said, ["SIGINT: stopping, no runs to drain", "stopping now; runs resume on the next start"]);
});

test("a stop asked earlier (a signal during the start, handed over once the start is done) keeps its own time: a second signal a window after it stops at once", async () => {
  const h = harness();
  h.at(5_000);
  h.stop("SIGTERM", 3_000);
  assert.equal(h.closes(), 1);
  h.at(5_100);
  h.stop("SIGTERM");
  assert.deepEqual(h.codes, [130], "a window past the first signal, though not past the hand-over");
  assert.match(h.said[1], /^stopping now; runs resume on the next start/);
});

test("the first signal says one line before the close begins: the signal, the runs it drains and its bound in whole seconds", async () => {
  let saidAtClose = -1;
  const said = [];
  const stop = stopOnSignals({
    close: () => ((saidAtClose = said.length), new Promise(() => {})),
    stopping: () => ({ runs: 2, boundMs: 44_200 }),
    done: () => {},
    say: (line) => said.push(line),
    now: () => 0,
    setTimer: () => {},
  });
  stop("SIGTERM");
  assert.deepEqual(said, ["SIGTERM: stopping, draining 2 runs for up to 45 s"]);
  assert.equal(saidAtClose, 1, "said before the close, so a drain that hangs still shows its start");
});

test("SIGINT names SIGINT; a repeat inside the window says nothing more, whichever signal it is", () => {
  const h = harness({ runs: 1, boundMs: 6_000 });
  h.stop("SIGINT");
  h.at(REPEAT_MS - 1);
  h.stop("SIGTERM");
  assert.deepEqual(h.said, ["SIGINT: stopping, draining 1 run for up to 6 s"]);
});

test("a signal kept during the start is said once, when the stop it asked for begins, and its repeat inside the window stays silent", () => {
  const h = harness({ runs: 0, boundMs: 0 });
  h.at(3_400);
  h.stop("SIGTERM", 3_000);
  h.at(3_900);
  h.stop("SIGTERM");
  assert.deepEqual(h.said, ["SIGTERM: stopping, no runs to drain"]);
  assert.deepEqual(h.codes, [], "the repeat is the same stop");
});

test("the stop line: the signal, the count in words, the bound rounded up; no runs, no bound", () => {
  assert.equal(stopLine("SIGTERM", 2, 45_000), "SIGTERM: stopping, draining 2 runs for up to 45 s");
  assert.equal(stopLine("SIGINT", 1, 1), "SIGINT: stopping, draining 1 run for up to 1 s");
  assert.equal(stopLine("SIGTERM", 0, 30_000), "SIGTERM: stopping, no runs to drain");
});

test("a command's stop: the first signal says its line and aborts, a repeat within the window is that same stop, a later one exits 130, and nothing listens once unhooked", () => {
  let clock = 0;
  const said = [];
  const codes = [];
  const stop = stopOnce(() => said.push("stopping"), { now: () => clock, exit: (code) => codes.push(code) });
  assert.equal(process.emit("SIGINT"), false, "nothing listens before the hook");
  stop.hook();
  assert.equal(process.emit("SIGINT"), true);
  assert.equal(stop.signal.aborted, true);
  clock = REPEAT_MS;
  process.emit("SIGTERM");
  assert.deepEqual([said, codes], [["stopping"], []], "the launcher's copy of the first signal is not a second stop");
  clock = REPEAT_MS + 1;
  process.emit("SIGINT");
  assert.deepEqual([said, codes], [["stopping"], [130]]);
  stop.unhook();
  assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], [0, 0]);
});
