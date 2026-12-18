import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gpuDecision } from "../dist/gpu-room.js";

const { context, cases } = JSON.parse(readFileSync(new URL("./fixtures/gpu_room_v1.json", import.meta.url), "utf8"));
assert.equal(Object.keys(cases).length, 20);
assert.equal(context.W_seconds, 50);
for (const [name, { given = {}, request, reading: room, expect }] of Object.entries(cases)) test(name, () => {
  const observedAt = Date.parse(context.as_of), now = Date.parse(given.now ?? context.as_of);
  const prior = given.persisted;
  const result = gpuDecision(request, room, { now, observedAt, sequence: request.usage_sequence,
    complete: given.cut_complete ?? true, validUntil: observedAt + 15000,
    cap: given.cap_remaining_micros, guard: given.guard_remaining_micros,
    previous: prior && { revision: prior.room_revision, sequence: prior.usage_sequence, at: observedAt + 1000 * prior.deadline_seconds } });
  const deadline_seconds = result.at === undefined ? undefined : (result.at - observedAt) / 1000;
  const actual = prior ? { deadline_seconds, changed: result.changed,
    ...(result.action === "release" ? { action: "interrupt_and_release_now, no balance stop" } : {}) }
    : { deadline_seconds, decision: result.action, ...(result.action === "allow" ? { deadline_at_offset_seconds: (result.at - now) / 1000 } : {}) };
  const { note, ...expected } = expect;
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
});

test("extending a deadline requires both a fresh usage cut and a fresh room reading", () => {
  const { request, reading, given: { persisted } } = cases.stale_valid_until_never_extends;
  const observedAt = Date.parse(context.as_of), now = Date.parse(reading.valid_until);
  const previous = { revision: persisted.room_revision, sequence: persisted.usage_sequence,
    at: observedAt + 1000 * persisted.deadline_seconds };
  const decide = (cutUntil, roomUntil) => gpuDecision(request, { ...reading, valid_until: new Date(roomUntil).toISOString() },
    { now, observedAt, sequence: request.usage_sequence, complete: true, validUntil: cutUntil, previous });
  const unchanged = { action: "keep", changed: false, at: previous.at };
  assert.deepEqual(decide(now, now + 1), unchanged, "usage cut expired");
  assert.deepEqual(decide(now + 1, now), unchanged, "room reading expired");
  assert.deepEqual(decide(now + 1, now + 1), { action: "keep", changed: true, at: observedAt + 788000 });
});
