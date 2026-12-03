// A runner's memory guard (runner/memory-pressure.ts): what its container holds of its memory limit, read from the
// container's cgroup as the OOM killer reads it (usage less the page cache it can drop), on the gauge line and in its
// claim gate. A runner at 85% of its limit claims nothing until it is below 80%: a claim then could take the container to
// its OOM kill, and every run on it with it.
import assert from "node:assert/strict";
import { test } from "node:test";

const { MEMORY_HIGH, MEMORY_RECLAIM_PCT, MEMORY_REFUSE_PCT, containerMemory, firstRefusal, memoryGate } = await import("../dist/runner/memory-pressure.js");
const { gaugeLine, startRunnerGauge } = await import("../dist/runner/runner-metrics.js");

const MIB = 1024 * 1024;

/** A cgroup file reader over `files` (paths under the root to contents); a path not there throws as a missing file does. */
const cgroup = (files) => (path) => {
  const name = path.replace(/^\/cg\//, "");
  if (!(name in files)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  return files[name];
};

const fieldsOf = (line) => Object.fromEntries(line.split(" ").slice(1).map((pair) => pair.split("=")));

test("cgroup v2: the container's memory is memory.current less the inactive page cache, of memory.max", () => {
  const read = cgroup({
    "memory.current": `${900 * MIB}\n`,
    "memory.max": `${1024 * MIB}\n`,
    "memory.stat": `anon ${700 * MIB}\nfile ${200 * MIB}\nactive_file ${50 * MIB}\ninactive_file ${100 * MIB}\n`,
  });
  assert.deepEqual(containerMemory("/cg", read), { usedBytes: 800 * MIB, limitBytes: 1024 * MIB });
});

test("cgroup v1: memory.usage_in_bytes less total_inactive_file, of memory.limit_in_bytes", () => {
  const read = cgroup({
    "memory/memory.usage_in_bytes": `${600 * MIB}`,
    "memory/memory.limit_in_bytes": `${2048 * MIB}`,
    "memory/memory.stat": `cache ${200 * MIB}\ntotal_inactive_file ${150 * MIB}\n`,
  });
  assert.deepEqual(containerMemory("/cg", read), { usedBytes: 450 * MIB, limitBytes: 2048 * MIB });
});

test("a container with no limit, or no cgroup to read, has no memory to guard", () => {
  assert.equal(containerMemory("/cg", cgroup({ "memory.current": "1000", "memory.max": "max\n", "memory.stat": "inactive_file 0\n" })), undefined);
  assert.equal(containerMemory("/cg", cgroup({ "memory/memory.usage_in_bytes": "1000", "memory/memory.limit_in_bytes": "9223372036854771712", "memory/memory.stat": "" })), undefined);
  assert.equal(containerMemory("/cg", cgroup({})), undefined);
  assert.equal(containerMemory("/cg", cgroup({ "memory.current": "junk", "memory.max": "1024", "memory.stat": "" })), undefined);
});

test("a stat file without the inactive page cache counts all the usage", () => {
  const read = cgroup({ "memory.current": `${512 * MIB}`, "memory.max": `${1024 * MIB}`, "memory.stat": "anon 1\n" });
  assert.deepEqual(containerMemory("/cg", read), { usedBytes: 512 * MIB, limitBytes: 1024 * MIB });
});

test("the gate refuses from 85% of the limit, and claims again only below 80%", async () => {
  assert.equal(MEMORY_REFUSE_PCT, 85);
  assert.equal(MEMORY_RECLAIM_PCT, 80);
  let pct = 84;
  const gate = memoryGate(() => ({ usedBytes: pct * MIB, limitBytes: 100 * MIB }));
  assert.equal(await gate(false), undefined, "84% claims");
  pct = 85;
  assert.equal(await gate(false), MEMORY_HIGH, "85% refuses");
  pct = 92;
  assert.equal(await gate(true), MEMORY_HIGH, "the same words while it refuses, so the runner says the change once");
  pct = 82;
  assert.equal(await gate(false), MEMORY_HIGH, "still refusing between 80% and 85%");
  pct = 80;
  assert.equal(await gate(false), MEMORY_HIGH, "80% is not below 80%");
  pct = 79;
  assert.equal(await gate(false), undefined, "below 80% claims again");
  pct = 82;
  assert.equal(await gate(false), undefined, "and keeps claiming until 85%");
});

test("a container whose memory cannot be read is never refused by the memory gate", async () => {
  assert.equal(await memoryGate(() => undefined)(false), undefined);
  assert.equal(
    await memoryGate(() => {
      throw new Error("EACCES");
    })(false),
    undefined,
  );
});

test("the words say the limit, the two thresholds and why, and no figure that changes between polls", () => {
  assert.match(MEMORY_HIGH, /85%/);
  assert.match(MEMORY_HIGH, /80%/);
  assert.match(MEMORY_HIGH, /OOM/);
  assert.doesNotMatch(MEMORY_HIGH, /MiB/);
});

test("the claim gate is the first refusal of its gates, in order, each asked with the same freshness", async () => {
  const asked = [];
  const gate = (name, words) => async (fresh) => (asked.push([name, fresh]), words);
  assert.equal(await firstRefusal(gate("memory", undefined), gate("disk", "disk words"))(true), "disk words");
  assert.deepEqual(asked, [["memory", true], ["disk", true]]);
  asked.length = 0;
  assert.equal(await firstRefusal(gate("memory", MEMORY_HIGH), gate("disk", "disk words"))(false), MEMORY_HIGH);
  assert.deepEqual(asked, [["memory", false]], "a refusal ends the asking");
  assert.equal(await firstRefusal(gate("memory", undefined), gate("disk", undefined))(false), undefined);
});

test("the gauge line says the container's memory and its share of the limit when it has them", () => {
  const memory = { usedBytes: 870 * MIB, limitBytes: 1024 * MIB };
  assert.deepEqual(fieldsOf(gaugeLine("r1", 2, 4, 300 * MIB, 12, memory)), { event: "runner_gauge", runner: "r1", active: "2", slots: "4", rss_mib: "300", loop_delay_ms: "12", mem_mib: "870", mem_limit_mib: "1024", mem_pct: "85" });
  assert.equal(fieldsOf(gaugeLine("r1", 2, 4, 300 * MIB, 12)).mem_pct, undefined, "none without a limit");
});

test("the running gauge reads the container's memory at each line", async () => {
  const lines = [];
  let used = 512;
  const gauge = startRunnerGauge({ runner: "r1", held: () => 1, slots: 2, write: (line) => lines.push(line), everyMs: 10, rssBytes: () => 0, loopDelayMs: () => 0, memory: () => ({ usedBytes: used * MIB, limitBytes: 1024 * MIB }) });
  await new Promise((resolve) => setTimeout(resolve, 25));
  used = 1000;
  await new Promise((resolve) => setTimeout(resolve, 25));
  gauge.stop();
  assert.equal(fieldsOf(lines[0]).mem_pct, "50");
  assert.equal(fieldsOf(lines.at(-1)).mem_pct, "98");
});

test("a runner's claim gate asks its memory first: at 85% it refuses without reading the disk gate's store, and below it the disk gate decides", async () => {
  const { runnerClaimGate } = await import("../dist/runner/main.js");
  const reads = [];
  const store = { settings: { get: async (key) => (reads.push(key), null) } };
  let pct = 90;
  const gate = runnerClaimGate(store, "/nonexistent-data-dir", {}, "postgres", () => ({ usedBytes: pct * MIB, limitBytes: 100 * MIB }));
  assert.equal(await gate(true), MEMORY_HIGH);
  assert.deepEqual(reads, [], "the memory refusal ends the asking");
  pct = 10;
  const words = await gate(true);
  assert.notEqual(words, MEMORY_HIGH, "below the line the memory gate lets the disk gate decide");
  assert.notDeepEqual(reads, [], "and the disk gate read its store");
});
