// A server whose event loop is held says which code held it (stall-profile.ts): a worker thread sees the loop stand still,
// profiles this thread while it is held, and the line names the busiest functions with their callers. A loop that turns
// is never profiled, and a run of stalls is profiled once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const { busiest, stallProfileLine, startStallProfile } = await import("../dist/stall-profile.js");
const { heldSnapshot, openStep } = await import("../dist/open-steps.js");

/** A hold of this thread, made as a long render makes one: many calls of one function. */
function rendersOne(text) {
  return JSON.stringify([...text].reverse()).length;
}
function holdsTheLoop(ms) {
  const text = "a long tool result ".repeat(2_000);
  for (const end = performance.now() + ms; performance.now() < end; ) rendersOne(text);
}
const lineWithin = async (lines, ms) => {
  for (const end = Date.now() + ms; !lines.length && Date.now() < end; ) await sleep(50);
  return lines[0];
};

test("a held loop is profiled while it is held: the line names the function that held it, and later stalls in the same spell say no second line", { timeout: 60_000 }, async (t) => {
  const lines = [];
  const watch = startStallProfile({ write: (line) => lines.push(line), afterMs: 300, forMs: 1_000, everyMs: 60_000 });
  t.after(() => watch.stop());
  await sleep(1_000);
  assert.deepEqual(lines, [], "a loop that turns is not profiled");
  holdsTheLoop(3_000);
  const line = await lineWithin(lines, 20_000);
  assert.match(line ?? "no line", /event=server_stall_profile started_after_ms=\d+ samples=\d+ top1="\d+% [^"]*rendersOne stall-profile\.test\.mjs:\d+/);
  assert.match(line, /level=warn$/);
  holdsTheLoop(1_500);
  await sleep(1_500);
  assert.equal(lines.length, 1);
});

test("a profile's busiest functions: idle time left out, each with its share and its callers, node's own frames and a function's calls to itself passed over", () => {
  const node = (id, functionName, url, children = []) => ({ id, callFrame: { functionName, url, lineNumber: 9 }, children });
  const profile = {
    nodes: [node(1, "(root)", "", [2, 3]), node(2, "(idle)", ""), node(3, "serve", "file:///app/dist/a.js", [4, 7]), node(4, "emit", "node:events", [5]), node(5, "walk", "file:///app/dist/b.js", [6]), node(6, "walk", "file:///app/dist/b.js"), node(7, "", "file:///app/dist/c.js")],
    samples: [2, 2, 2, 6, 6, 6, 7],
  };
  assert.deepEqual(busiest(profile), { busy: 4, top: [{ percent: 75, path: "walk b.js:10 < serve a.js:10" }, { percent: 25, path: "(anonymous) c.js:10 < serve a.js:10" }] });
  assert.equal(stallProfileLine({ ...profile, samples: [2, 2] }, 500), undefined, "no work seen, no line");
});

test("a watch whose worker fails says so once, and the process goes on", { timeout: 30_000 }, async (t) => {
  const lines = [];
  const watch = startStallProfile({ write: (line) => lines.push(line), workerUrl: new URL("./no-such-worker.mjs", import.meta.url) });
  t.after(() => watch.stop());
  assert.match((await lineWithin(lines, 10_000)) ?? "no line", /event=server_stall_profile_off why=(?:ERR_)?MODULE_NOT_FOUND level=warn$/);
  await sleep(200);
  assert.equal(lines.length, 1);
});

test("a runner's watch names its lines for the runner: runner_stall_profile with its name, and its off line the same", { timeout: 60_000 }, async (t) => {
  const lines = [];
  const watch = startStallProfile({ write: (line) => lines.push(line), afterMs: 300, forMs: 1_000, everyMs: 60_000, event: "runner_stall_profile", fields: { runner: "pod-1-r1" } });
  t.after(() => watch.stop());
  // The worker up and watching before the loop is held, as in the first test: a hold it starts after is never seen.
  await sleep(1_000);
  holdsTheLoop(3_000);
  // The naming is what this checks; which frame V8 names (rendersOne, or the test's own function it was inlined into) is
  // the first test's to pin down.
  assert.match((await lineWithin(lines, 20_000)) ?? "no line", /event=runner_stall_profile runner=pod-1-r1 started_after_ms=\d+ samples=\d+ top1="\d+% [^"]* stall-profile\.test\.mjs:\d+/);
  const off = [];
  const failed = startStallProfile({ write: (line) => off.push(line), workerUrl: new URL("./no-such-worker.mjs", import.meta.url), event: "runner_stall_profile", fields: { runner: "pod-1-r1" } });
  t.after(() => failed.stop());
  assert.match((await lineWithin(off, 10_000)) ?? "no line", /event=runner_stall_profile_off runner=pod-1-r1 why=(?:ERR_)?MODULE_NOT_FOUND level=warn$/);
});

test("a runner's line says what its thread had open, its memory and how many values it held, both at the last beat before the hold and when the loop came back", { timeout: 60_000 }, async (t) => {
  const lines = [];
  let heldValues = 2;
  const watch = startStallProfile({ write: (line) => lines.push(line), afterMs: 300, forMs: 1_000, everyMs: 60_000, event: "runner_stall_profile", fields: { runner: "pod-1-r1" }, snapshot: () => heldSnapshot(() => heldValues) });
  t.after(() => watch.stop());
  const sync = openStep("run_1", "computer.sync");
  t.after(() => sync.close());
  sync.bytes = 4_096;
  await sleep(1_000);
  holdsTheLoop(1_500);
  // Taken while the loop was held: the last beat before it never saw these bytes, and the first one after it does.
  sync.bytes = 8_192;
  heldValues = 3;
  const line = (await lineWithin(lines, 20_000)) ?? "no line";
  assert.match(line, /event=runner_stall_profile runner=pod-1-r1 started_after_ms=\d+ samples=\d+ top1="/);
  assert.match(line, / held_ms=(\d+) before_steps=run_1:computer\.sync:4096 before_open=1 before_rss_mib=\d+ before_heap_mib=\d+ before_external_mib=\d+ before_held_values=2 after_steps=run_1:computer\.sync:8192 after_open=1 after_rss_mib=\d+ after_heap_mib=\d+ after_external_mib=\d+ after_held_values=3 level=warn$/);
  assert.ok(Number(/ held_ms=(\d+)/.exec(line)[1]) >= 1_500, "the hold's length");
});

test("a server's line, with no snapshot to take, carries none", { timeout: 60_000 }, async (t) => {
  const lines = [];
  const watch = startStallProfile({ write: (line) => lines.push(line), afterMs: 300, forMs: 1_000, everyMs: 60_000 });
  t.after(() => watch.stop());
  await sleep(1_000);
  holdsTheLoop(1_500);
  const line = (await lineWithin(lines, 20_000)) ?? "no line";
  assert.doesNotMatch(line, / (?:held_ms|before_\w+|after_\w+)=/);
});

test("a runner's held_values is how many values its redactor holds: each once, a short one not, and none of their text", async () => {
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const redact = heldRedactor((text) => text);
  const keys = ["sk-held-value-one-0123456789", "sk-held-value-two-0123456789"];
  assert.equal(redact.heldCount(), 0);
  redact.hold(keys);
  redact.hold([keys[0], "short"]);
  redact.carry("run_1", ["sk-carried-value-0123456789"]);
  redact.dropCarried("run_1");
  const taken = heldSnapshot(redact.heldCount);
  assert.equal(taken.held_values, 3, "a carried value stays held after its run lets go, and counts");
  const said = JSON.stringify(taken);
  for (const value of [...keys, "sk-carried-value-0123456789"]) assert.ok(!said.includes(value), said);
  assert.equal(heldSnapshot().held_values, undefined, "a server's snapshot, given no redactor, has no count");
});
