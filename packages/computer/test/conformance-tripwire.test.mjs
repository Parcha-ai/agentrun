// Network none's tripwire in the conformance run (runner.ts): a provider whose create answers with a tripwire
// (CreatedComputer.tripwire, the hosted providers under network none) has its computer treated as ready only once the
// tripwire settled ok. One that fails, or throws, fails the case that needed the computer in its words, and the
// computer is deleted after the tripwire settled, never under it. Both create paths: the run's shared computer
// (health.hello) and a case's own (provider.create-release, through t.create). Against the fake provider
// (test/fake-computer.mjs), its create wrapped to answer with a tripwire the test settles. No Docker, no daemon.
import assert from "node:assert/strict";
import test from "node:test";
import { conformanceCases, runConformance } from "../dist/index.js";
import { fakeComputers } from "./fake-computer.mjs";

const IMAGE = "debian:bookworm-slim";
const WORDS = "fake: the computer was deleted: network: declared none, read back an answer from 1.1.1.1:443";
const CASES = ["health.hello", "provider.create-release"];
const statuses = (report) => Object.fromEntries(report.results.map((r) => [r.id, r.status]));
const reasons = (report) => Object.fromEntries(report.results.filter((r) => r.reason).map((r) => [r.id, r.reason]));

/**
 * The fake provider, each create answering with a tripwire that settles `settle()` 50 ms later. `events` keeps, in order,
 * each computer's create, its tripwire's settling, each connect to it and each release of it.
 */
function tripwired(settle) {
  const fake = fakeComputers();
  const events = [];
  const base = fake.provider;
  const provider = {
    ...base,
    async create(spec, context) {
      const created = await base.create(spec, context);
      if (!created.ok) return created;
      const name = created.value.name;
      events.push(`create ${name}`);
      const tripwire = new Promise((resolve, reject) =>
        setTimeout(() => {
          const read = settle();
          events.push(`tripwire ${name} ${read instanceof Error ? "threw" : read.ok ? "passed" : "failed"}`);
          if (read instanceof Error) reject(read);
          else resolve(read);
        }, 50),
      );
      return { ok: true, value: { ...created.value, tripwire } };
    },
    async connect(ref) {
      events.push(`connect ${ref.name}`);
      return base.connect(ref);
    },
    async release(ref, how, context) {
      events.push(`release ${ref.name}`);
      return base.release(ref, how, context);
    },
  };
  return { fake, events, provider };
}
const run = (provider) => runConformance(provider, { image: IMAGE, cases: conformanceCases.filter((c) => CASES.includes(c.id)) });
/** Each computer's events, by name, in order. */
const byComputer = (events) => {
  const found = new Map();
  for (const event of events) {
    const [kind, name, ...rest] = event.split(" ");
    if (!found.has(name)) found.set(name, []);
    found.get(name).push([kind, ...rest].join(" "));
  }
  return found;
};

test("a tripwire that passes: each computer is connected to only after it settled, and the cases pass", async () => {
  const { fake, events, provider } = tripwired(() => ({ ok: true, value: undefined }));
  const report = await run(provider);
  assert.deepEqual(statuses(report), { "health.hello": "pass", "provider.create-release": "pass" }, JSON.stringify(reasons(report)));
  const computers = byComputer(events);
  assert.equal(computers.size >= 2, true, `the shared computer and the case's own: ${events.join(", ")}`);
  for (const [name, seen] of computers) {
    const settled = seen.indexOf("tripwire passed");
    assert.notEqual(settled, -1, `${name}'s tripwire settled: ${seen.join(", ")}`);
    for (const [at, event] of seen.entries()) if (event === "connect" || event === "release") assert.equal(at > settled, true, `${name}: ${event} after its tripwire: ${seen.join(", ")}`);
  }
  assert.deepEqual(fake.alive(), []);
});

for (const [what, settle, words] of [
  ["fails", () => ({ ok: false, error: { code: "refused", message: WORDS } }), WORDS],
  ["throws", () => new Error("the provider's tripwire threw"), "the provider's tripwire threw"],
]) {
  test(`a tripwire that ${what}: the case that needed the computer fails in its words; the computer is never connected to, and deleted only after its tripwire settled`, async () => {
    const { fake, events, provider } = tripwired(settle);
    const report = await run(provider);
    assert.deepEqual(statuses(report), { "health.hello": "fail", "provider.create-release": "fail" }, JSON.stringify(reasons(report)));
    for (const id of CASES) {
      assert.match(reasons(report)[id], /network none's tripwire/, `${id}: ${reasons(report)[id]}`);
      assert.equal(reasons(report)[id].includes(words), true, `${id} says the tripwire's words: ${reasons(report)[id]}`);
    }
    const computers = byComputer(events);
    assert.equal(computers.size >= 2, true, events.join(", "));
    for (const [name, seen] of computers) {
      assert.equal(seen.includes("connect"), false, `${name} is never connected to: ${seen.join(", ")}`);
      const settled = seen.findIndex((event) => event.startsWith("tripwire "));
      const released = seen.indexOf("release");
      assert.notEqual(released, -1, `${name} is deleted: ${seen.join(", ")}`);
      assert.equal(released > settled && settled !== -1, true, `${name} is deleted after its tripwire settled: ${seen.join(", ")}`);
    }
    assert.deepEqual(fake.alive(), []);
  });
}
