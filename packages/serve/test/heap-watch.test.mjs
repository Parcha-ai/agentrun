// The heap watch says a line while the heap climbs toward its limit, naming the work under way, so an out-of-memory end
// is preceded by lines that say which request took the memory (the gauge reads the heap once a minute).
import assert from "node:assert/strict";
import { test } from "node:test";
import { HeapWatch, heapLine, startHeapWatch } from "../dist/heap-watch.js";
import { LoopDoing } from "../dist/loop-doing.js";

const MIB = 1024 * 1024;
const LIMIT = 2_000 * MIB;
const watch = () => new HeapWatch({ highShare: 0.6, stepBytes: 256 * MIB, windowMs: 10_000 });
const at = (seconds, mib) => ({ at: seconds * 1000, used: mib * MIB, limit: LIMIT });

test("a steady heap says nothing", () => {
  const w = watch();
  for (let s = 0; s < 120; s++) assert.equal(w.read(at(s, 500 + (s % 3) * 50)), undefined);
});

test("a heap that grows a step within the window says growing, then again only a step further, then high past the share", () => {
  const w = watch();
  assert.equal(w.read(at(0, 500)), undefined);
  assert.equal(w.read(at(4, 700)), undefined);
  assert.deepEqual(w.read(at(8, 780)), { why: "growing", grew: 280 * MIB });
  assert.equal(w.read(at(9, 900)), undefined, "not a step past the last line");
  assert.equal(w.read(at(10, 1_000)), undefined);
  assert.deepEqual(w.read(at(11, 1_300)), { why: "high", grew: 600 * MIB });
  assert.equal(w.read(at(12, 1_400)), undefined);
  assert.equal(w.read(at(13, 1_560))?.why, "high");
});

test("growth spread past the window says nothing until the heap is high, and a heap that fell a step says again", () => {
  const w = watch();
  for (let s = 0; s <= 100; s += 10) assert.equal(w.read(at(s, 500 + s * 6)), undefined, `at ${s}s`);
  assert.equal(w.read(at(110, 1_200))?.why, "high");
  assert.equal(w.read(at(120, 1_250)), undefined, "high still, not a step further");
  assert.equal(w.read(at(130, 900)), undefined, "fell a step: no line");
  assert.equal(w.read(at(140, 1_210))?.why, "high", "high again after falling says again");
});

test("the line names the heap, its limit, its growth and the work that overlapped the window", () => {
  const line = heapLine(at(0, 1_300), { why: "high", grew: 300 * MIB }, [{ label: "GET /v2/runs/run-1/timeline", ms: 13_800 }]);
  assert.match(line, /event=server_heap_high/);
  assert.match(line, /why=high/);
  assert.match(line, /heap_used_mib=1300/);
  assert.match(line, /heap_limit_mib=2000/);
  assert.match(line, /grew_mib=300/);
  assert.match(line, /GET \/v2\/runs\/run-1\/timeline 13800ms/);
  assert.match(line, /level=warn/);
});

test("the watch reads the heap on its timer and writes the line naming the requests under way", async (t) => {
  let clock = 0;
  const doing = new LoopDoing(() => clock);
  doing.begin("GET /v2/runs/run-1/timeline");
  const readings = [500, 500, 900, 1_300];
  const lines = [];
  const running = startHeapWatch({ write: (line) => lines.push(line), doing, everyMs: 5, now: () => (clock += 1000), heap: () => ({ used_heap_size: (readings.shift() ?? 1_300) * MIB, heap_size_limit: LIMIT }) });
  t.after(() => running.stop());
  while (lines.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  running.stop();
  assert.match(lines[0], /why=growing/);
  assert.match(lines[0], /doing="?GET \/v2\/runs\/run-1\/timeline/);
  assert.match(lines[1], /why=high/);
});
