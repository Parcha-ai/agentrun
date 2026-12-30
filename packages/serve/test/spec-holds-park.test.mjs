// A park keeps the run's desktop, phone or sandbox for its resume (SpecHolds.release `parked`), except one this claim's
// gate turned off for the rest of the run (RunGate.computerOff): no later claim of the run attaches it, so a keep would
// only bill it for KEEP_MS. It is let go at the park as at the run's end, its Archil mount credential revoked. Each part
// is a fake the test reads, so there is no sleep.
import assert from "node:assert/strict";
import test from "node:test";
import { SpecHolds, specBuilt } from "../dist/runner/spec-holds.js";

/** The parts a claim with a desktop holds, each recording what was asked of it. */
function held(off) {
  const asked = [];
  const holds = new SpecHolds();
  holds.hold({
    tools: { end: async () => void asked.push("tools") },
    computer: { keeps: "desktop", park: async (cause) => (asked.push(`park ${cause}`), true), release: async () => void asked.push("release") },
    archil: { revoke: async () => void asked.push("revoke") },
    computerOff: () => off.now,
  });
  return { holds, asked };
}

test("a park of a claim whose gate turned the desktop off lets it go, its mount credential revoked, and keeps nothing", async () => {
  const off = { now: false };
  const { holds, asked } = held(off);
  // The gate turns the desktop off mid-claim (a deny of its tools); the run then parks on another tool's approval.
  off.now = true;
  assert.deepEqual(await holds.release({ parked: "approval" }), { kind: "released" });
  assert.deepEqual(asked, ["tools", "release", "revoke"], "no keep: the tools ended, the desktop let go, its credential revoked");
});

test("a park of a claim whose desktop is on keeps it, as before: no tools' end, no revoke", async () => {
  const { holds, asked } = held({ now: false });
  assert.deepEqual(await holds.release({ parked: "approval" }), { kind: "kept" });
  assert.deepEqual(asked, ["park approval", "release"]);
});

test("a fulfilled computer release reports success even when it returns a value", async () => {
  const holds = new SpecHolds();
  const lines = [];
  holds.logTo((line) => lines.push(line));
  holds.hold({ computer: { release: async () => ({ kind: "failed", reason: "a fulfillment value" }) } });
  const outcome = await holds.release();
  holds.reportRelease(outcome);
  assert.deepEqual({ outcome, lines }, { outcome: { kind: "released" }, lines: [] });
});

test("a failed computer release returns its outcome after other cleanup, and callers report it once", async () => {
  const holds = new SpecHolds();
  const done = [], lines = [];
  holds.logTo((line) => lines.push(line));
  holds.hold({
    computer: { release: async () => { done.push("release"); throw new Error("vendor did not confirm"); } },
    archil: { revoke: async () => void done.push("revoke") },
    ws: { end: async () => void done.push("workspace") },
  });
  const pending = holds.release();
  assert.strictEqual(holds.release(), pending);
  const outcome = await pending;
  assert.deepEqual(outcome, { kind: "failed", reason: "vendor did not confirm" });
  assert.deepEqual(done, ["release", "revoke", "workspace"]);
  assert.deepEqual(lines, [], "the caller has not reported the outcome yet");
  holds.reportRelease(outcome);
  holds.reportRelease(await holds.release());
  assert.equal(lines.length, 1);
  assert.match(lines[0], /event=claim_computer_release_failed .*vendor did not confirm/);
});

test("a failed spec build reports the computer release outcome and throws its original error", async () => {
  const error = new Error("spec build failed");
  const lines = [];
  await assert.rejects(specBuilt(async (holds) => {
    holds.logTo((line) => lines.push(line));
    holds.hold({ computer: { release: async () => { throw new Error("vendor did not confirm"); } } });
    throw error;
  }), (caught) => caught === error);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /event=claim_computer_release_failed .*vendor did not confirm/);
});

test("at the run's end a computer kept for files its last save left stays, its mount credential with it; else it is let go as at any end", async () => {
  for (const [keeps, kind, after] of [[true, "kept", []], [false, "released", ["revoke"]]]) {
    const asked = [];
    const holds = new SpecHolds();
    holds.hold({
      computer: { keeps: "sandbox", park: async () => (asked.push("park"), true), parkUnsaved: async () => (asked.push("parkUnsaved"), keeps), release: async () => void asked.push("release") },
      archil: { revoke: async () => void asked.push("revoke") },
    });
    assert.deepEqual(await holds.release(), { kind });
    assert.deepEqual(asked, ["parkUnsaved", "release", ...after]);
  }
});

test("a computer that could not be kept at the run's end is let go, and the log says so", async () => {
  const lines = [];
  const asked = [];
  const holds = new SpecHolds();
  holds.logTo((line) => lines.push(line));
  holds.hold({ computer: { keeps: "sandbox", parkUnsaved: async () => { throw new Error("no answer"); }, release: async () => void asked.push("release") } });
  assert.deepEqual(await holds.release(), { kind: "released" });
  assert.deepEqual(asked, ["release"]);
  assert.match(lines.join("\n"), /could not be kept for its files: no answer/);
});
