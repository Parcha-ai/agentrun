import assert from "node:assert/strict";
import { test } from "node:test";
import { computeTime } from "../dist/usage-time.js";

const env = {
  AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_SAMPLE: "0.0001",
  AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_SAMPLE: "0.00002",
  AGENTRUN_COMPUTE_USD_PER_GPU_SECOND_SAMPLE_FAST: "0.002384",
  AGENTRUN_BROWSER_USD_PER_HOUR_SAMPLE: "0.36",
};
const prices = [
  { resource: "vcpu", gpuType: null, perSecond: 2, rate: 0.0001 },
  { resource: "memory", gpuType: null, perSecond: 1.5, rate: 0.00002 },
  { resource: "gpu", gpuType: "fast", perSecond: 1, rate: 0.002384 },
];
const history = {
  activeEpoch: 1,
  holds: [{ provider: "sample", providerId: "test", from: 0, to: 5000, epoch: 1, prices }],
  through: 5000, env, turns: [{ turnId: "a", afterEpoch: 0 }],
  attempts: [{ epoch: 1, attempt: 1, claimedAt: 0, journalFrom: 1, from: "queued" }],
};
const open = {
  runId: "example", provider: "sample", providerId: "test", startedAt: 0, endedAt: null,
  cpus: 2, memoryMb: 1536, gpuType: "fast", gpuCount: 1, diskGb: null, bookedMs: 0,
};
const resources = (lines) => lines.map(line =>
  [line.resource, line.unit, line.quantity, line.providerMicros, line.unheldQuantity, line.openComputers]);

test("the first sample prices open CPU, memory and GPU through five seconds, before settlement", () => {
  const sample = computeTime(history, [open]);
  assert.equal(sample.complete, true);
  assert.deepEqual(resources(sample.lines), [
    ["vcpu", "vcpu_second", "10", 1000, "0", 1],
    ["memory", "gib_second", "7.5", 150, "0", 1],
    ["gpu", "gpu_second", "5", 11920, "0", 1],
  ]);
  const next = computeTime({ ...history, through: 7500 }, [open]);
  assert.deepEqual(resources(next.lines)[0], ["vcpu", "vcpu_second", "15", 1500, "5", 1]);
  assert.equal(sample.lines[0].sourceLineId, next.lines[0].sourceLineId);
  const closed = computeTime({ ...history, through: 22000 }, [{ ...open, endedAt: 7500 }]);
  assert.deepEqual(resources(closed.lines)[0], ["vcpu", "vcpu_second", "15", 1500, "5", 0]);
});

test("an attachment without saved prices stays incomplete across a settings change", () => {
  const closed = { ...open, endedAt: 5000 };
  for (const rate of ["0.0003", "0"]) {
    const reading = { ...history, env: { ...env, AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_SAMPLE: rate,
      AGENTRUN_COMPUTE_USD_PER_GPU_SECOND_SAMPLE_FAST: rate } };
    const missing = computeTime({ ...reading, holds: [{ ...history.holds[0], prices: undefined }] }, [closed]);
    assert.equal(missing.complete, false);
    assert.deepEqual(resources(missing.lines)[0], ["vcpu", "vcpu_second", "10", null, "0", 0]);
    assert.equal(missing.lines[2].providerMicros, null);
    const recorded = computeTime(reading, [closed]);
    assert.equal(recorded.complete, true);
    assert.deepEqual(recorded.lines.map(line => line.providerMicros), [1000, 150, 11920]);
  }
});

test("claims and logical turns have independent identities across restart", () => {
  const turns = [...history.turns, { turnId: "b", afterEpoch: 3 }];
  const attempts = [...history.attempts,
    { epoch: 3, attempt: 2, claimedAt: 2000, journalFrom: 5 },
    { epoch: 5, attempt: 1, claimedAt: 4000, journalFrom: 9 },
  ];
  const sample = computeTime({ ...history, attempts, turns }, [open]);
  const cpu = sample.lines.filter(one => one.resource === "vcpu");
  assert.deepEqual(cpu.map(one => [one.turnId, one.attempt, one.quantity, one.openComputers]), [
    ["a", 1, "4", 0], ["a", 2, "4", 0], ["b", 1, "2", 1],
  ]);
  assert.equal(new Set(cpu.map(one => one.sourceLineId)).size, 3);
});

test("zero work is complete, a missing figure stays unknown, and fractions round only at the group", () => {
  assert.deepEqual(computeTime({ ...history, holds: [] }, []), { complete: true, lines: [] });
  const gap = computeTime(history, [{ ...open, cpus: null }]);
  assert.equal(gap.complete, false);
  assert.equal(gap.lines[0].providerMicros, null);
  assert.equal(gap.lines[0].quantity, null);
  const rows = [1, 2, 3].map(n => ({ ...open, providerId: String(n), cpus: 1, startedAt: 4998 }));
  const holds = rows.map(row => ({ ...history.holds[0], providerId: row.providerId, from: row.startedAt }));
  assert.equal(computeTime({ ...history, holds }, rows).lines[0].providerMicros, 1);
});

test("a later creator needs custody even when a kept computer can skip a middle claim", () => {
  const attempts = [...history.attempts, { epoch: 2, attempt: 2, claimedAt: 2000 }, { epoch: 3, attempt: 3, claimedAt: 4000 }];
  const first = { ...history.holds[0], to: 1000 };
  const resumed = { ...first, epoch: 3, from: 4000, to: 5000 };
  const evidence = { ...history, attempts, holds: [first, resumed] };
  const kept = computeTime(evidence, [open]);
  assert.equal(kept.complete, true);
  assert.equal(kept.lines.filter(l => l.resource === "vcpu").reduce((n, l) => n + Number(l.unheldQuantity), 0), 6);
  const later = { ...open, startedAt: 2000 };
  assert.equal(computeTime({ ...evidence, holds: [resumed] }, [later]).complete, false);
  assert.equal(computeTime({ ...evidence, holds: [{ ...first, epoch: 2, from: 2000, to: 3000 }, resumed] }, [later]).complete, true);
});

test("custody from another provider with the same computer ID cannot prove a hold", () => {
  const holds = [{ ...history.holds[0], provider: "other" }];
  assert.equal(computeTime({ ...history, holds }, [open]).complete, false);
});

test("overlapping custody cannot certify a complete sample", () => {
  const holds = [{ ...history.holds[0], to: 4000 }, { ...history.holds[0], from: 3000 }];
  assert.equal(computeTime({ ...history, holds }, [open]).complete, false);
});

test("provider close bounds custody even if the meter stops later", () => {
  const sample = computeTime(history, [{ ...open, endedAt: 4000 }]);
  assert.equal(sample.complete, true);
  assert.deepEqual(resources(sample.lines)[0], ["vcpu", "vcpu_second", "8", 800, "0", 0]);
});

test("an open computer with no price is incomplete even at the instant of creation", () => {
  const sample = computeTime({ ...history, through: 0, holds: [], env: {} }, [open]);
  assert.equal(sample.complete, false);
  assert.deepEqual(sample.lines.map(line => [line.quantity, line.providerMicros]), [["0", null], ["0", null], ["0", null]]);
});

test("a claimed computer that closes at creation costs zero without custody or prices", () => {
  const sample = computeTime({ ...history, holds: [], activeEpoch: null, env: {} }, [{ ...open, endedAt: 0 }]);
  assert.equal(sample.complete, true);
  assert.deepEqual(sample.lines.map(line => [line.quantity, line.providerMicros]), [["0", 0], ["0", 0], ["0", 0]]);
});

test("missing custody on a claimed computer stays incomplete after provider close", () => {
  const sample = computeTime({ ...history, holds: [], activeEpoch: null }, [{ ...open, endedAt: 5000 }]);
  assert.equal(sample.complete, false);
  assert.deepEqual(resources(sample.lines)[0], ["vcpu", "vcpu_second", "10", null, null, 0]);
});

test("a standalone computer has no claim, so its entire interval stays unheld", () => {
  const row = { ...open, gpuType: null, gpuCount: null };
  for (const [through, endedAt, quantity, count] of [
    [5000, null, "10", 1], [8000, null, "16", 1], [10000, 10000, "20", 0], [60000, 10000, "20", 0],
  ]) {
    const sample = computeTime({ ...history, attempts: [], holds: [], activeEpoch: null, through }, [{ ...row, endedAt }]);
    assert.equal(sample.complete, true);
    assert.deepEqual(resources(sample.lines)[0], ["vcpu", "vcpu_second", quantity, Number(quantity) * 100, quantity, count]);
  }
});

import { ratedTurn } from "../dist/turn-budget.js";

function cpuSpend(lines) {
  return ratedTurn({ turnId: "a", unmatched: [], lines: lines.filter(l => l.resource === "vcpu") }).runMicros;
}

test("the cap covers a run-created computer even while all its time is unheld", () => {
  const holds = [{ ...history.holds[0], to: 0 }];
  const sample = computeTime({ ...history, holds, through: 10000 }, [open]);
  assert.equal(sample.complete, true);
  assert.deepEqual(resources(sample.lines)[0], ["vcpu", "vcpu_second", "20", 2000, "20", 1]);
  assert.equal(cpuSpend(sample.lines), 2000);
});

test("free local computers remain priced at zero without size evidence", () => {
  const unknown = { ...open, cpus: null, memoryMb: null, gpuType: null, gpuCount: null };
  const free = computeTime({ ...history, holds: [] }, [{ ...unknown, provider: "docker" }]);
  assert.equal(free.complete, true);
  assert.deepEqual(free.lines.map(line => [line.quantity, line.providerMicros, line.openComputers]),
    [[null, 0, 1], [null, 0, 1]]);
  assert.equal(cpuSpend(free.lines), 0);
  assert.equal(computeTime(history, [unknown]).complete, false);
});

test("a provider billing disk needs its size as well as CPU and memory", () => {
  const read = (provider, diskGb, end = 5000, priced = true) => {
    const recorded = prices.slice(0, 2);
    if (priced) recorded.push({ resource: "disk", gpuType: null, rate: 0.08, perSecond: (diskGb ?? 0) / (730 * 3600) });
    const holds = [{ ...history.holds[0], provider, to: end, prices: recorded }];
    return computeTime({ ...history, holds }, [{ ...open, provider, gpuType: null, gpuCount: null, diskGb, endedAt: end }]);
  };
  const missing = read("agent37", null);
  assert.deepEqual(missing.lines.map(line => [line.resource, line.providerMicros]), [["vcpu", 1000], ["memory", 150]]);
  assert.equal(missing.complete, false);
  const unpriced = read("agent37", null, 5000, false);
  assert.equal(unpriced.complete, true);
  assert.deepEqual(unpriced.lines.map(line => line.providerMicros), [1000, 150]);
  const known = read("agent37", 100);
  assert.equal(known.complete, true);
  assert.deepEqual(known.lines.map(line => line.providerMicros), [1000, 150, 15]);
  const other = read("sample", null);
  assert.equal(other.complete, true);
  assert.deepEqual(other.lines.map(line => line.providerMicros), [1000, 150]);
  const closed = read("agent37", null, 0);
  assert.equal(closed.complete, true);
  assert.deepEqual(closed.lines.map(line => line.providerMicros), [0, 0]);
});

test("missing disk size on a standalone computer matters only with a configured disk price", () => {
  const row = { ...open, provider: "agent37", gpuType: null, gpuCount: null, endedAt: 5000 };
  for (const priced of [false, true]) {
    const settings = {
      AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_AGENT37: "0.0001",
      AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_AGENT37: "0.00002",
      ...(priced && { AGENTRUN_COMPUTE_USD_PER_DISK_GB_MONTH_AGENT37: "0.08" }),
    };
    const result = computeTime({ ...history, holds: [], attempts: [], activeEpoch: null, env: settings }, [row]);
    assert.equal(result.complete, !priced);
    assert.deepEqual(result.lines.map(line => line.providerMicros), [1000, 150]);
  }
});
