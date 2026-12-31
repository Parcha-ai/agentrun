// Which wake a completed run says as missed (run-wake-view.ts), over a stand-in store: what came first, a message or the
// wake's end, is a matter of moments. run-wake-hosted.test.mjs reads the field from a server.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runWakesOf } from "../dist/run-wake-view.js";
import { OFF_BY_PERSON, REMOVED_BY_PERSON, WAKE_ARCHIVED, WAKE_KEPT_TOO_LONG, WAKE_MOVED, WAKE_RESTS, wakeTarget, wakeToldWith } from "../dist/run-wakes.js";
import { WAKE_UNDELIVERED } from "../dist/run-wakes-host.js";
import { teamWakeId } from "../dist/team-workers.js";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const now = Date.now();
const DUE = now - 10 * DAY;
const iso = (ms) => new Date(ms).toISOString();
const run = (more = {}) => ({ run_id: "run-1", agent_id: "a", status: "completed", ...more });
const wake = (id, firings, { disabled = null, enabled = false, updatedAt = firings[0]?.[1], until = now + DAY, source = { kind: "schedule" } } = {}) => ({
  row: { id, agentId: "a", source, enabled, nextAt: enabled && source.kind === "schedule" ? now + HOUR : null, disabled, updatedAt, target: wakeTarget("run-1", { by: "run", reason: "See.", ...(until === null ? {} : { until: iso(until) }) }) },
  firings: firings.map(([status, nominalAt, reason = null, error = null], n) => ({ triggerId: id, key: `${id}-${n}`, status, nominalAt, at: nominalAt, reason, error })),
});
/** `wake_missed` of the run whose wakes are `wakes` and whose messages came at `messages`; `runArchivedAt`, when a person
 *  archived the run itself. */
async function missed(wakes, messages = [], given = run(), values = [], read = [], runArchivedAt = null) {
  const store = {
    triggers: {
      list: async () => wakes.map((one) => one.row),
      pending: async () => wakes.flatMap((one) => one.firings).filter((one) => one.status === "due"),
      wakesAtHost: async () => [],
      firings: async (id) => (read.push(id), wakes.find((one) => one.row.id === id).firings),
    },
    runs: { get: async () => ({ archivedAt: runArchivedAt }) },
    commands: async () => messages.map((one, id) => ({ id, body: { message_id: `m-${id}` }, refused: null, createdAt: one, ...(typeof one === "object" ? one : {}) })),
  };
  return (await runWakesOf(store, [given], async () => ({ values }))).get("run-1")?.wake_missed;
}
const rests = (at, detail) => ({ disabled: { at: iso(at), reason: WAKE_RESTS, detail } });
const NO = "not_ready";

test("a message before a wake's end leaves it missed, one after it does not", async () => {
  const late = DUE + 7 * DAY; // A host keeps a wake for seven days.
  for (const [what, one, end] of [
    ["put to rest two days after it was due", wake("w", [["skipped", DUE, NO]], rests(DUE + 2 * DAY, NO)), DUE + 2 * DAY],
    ["given up at its bound", wake("w", [["skipped", DUE, WAKE_KEPT_TOO_LONG]]), late],
    ["failed", wake("w", [["failed", DUE, null, { code: "unavailable", message: "The host did not answer." }]]), DUE],
  ]) {
    const reason = one.firings[0].reason ?? "The host did not answer.";
    assert.deepEqual(await missed([one]), { at: iso(DUE), reason }, what);
    assert.deepEqual(await missed([one], [end - 1]), { at: iso(DUE), reason }, `${what}, a message just before`);
    assert.equal(await missed([one], [end + 1]), undefined, `${what}, a message just after`);
    assert.deepEqual(await missed([one], [{ createdAt: end + 1, refused: "stopped" }]), { at: iso(DUE), reason }, `${what}, a refused message after`);
  }
});

test("the newest wake whose time came speaks for the run", async () => {
  const refused = wake("w", [["skipped", DUE, NO]], rests(DUE, NO));
  assert.deepEqual(await missed([refused, wake("x", [["skipped", DUE + HOUR, "later_code"]], rests(DUE + HOUR, "later_code"))]), { at: iso(DUE + HOUR), reason: "later_code" });
  assert.equal(await missed([refused, wake("x", [["due", DUE + HOUR]])]), undefined, "one that is due may still wake it");
  assert.equal(await missed([refused, wake("x", [["sent", DUE + HOUR]])]), undefined, "one its host has, too");
  assert.equal(await missed([refused, wake("x", [["sent", DUE + HOUR]])], [DUE + HOUR + 1]), undefined, "one that was told");
});

test("a team's wake names the workers whose news it held, each once, with those told with it", async () => {
  const id = teamWakeId("run-1");
  const held = (of) => {
    const one = wake(of, [["skipped", DUE + 2, wakeToldWith(`${of}-1`)], ["skipped", DUE + 3, NO], ["skipped", DUE, wakeToldWith(`${of}-1`)], ["skipped", DUE + 1, wakeToldWith(`${of}-1`)], ["skipped", DUE - DAY, wakeToldWith("another")]], rests(DUE + 4, NO));
    for (const [n, worker] of ["b", "c", "a", "a", "before"].entries()) one.firings[n].attrs = { worker };
    return one;
  };
  assert.deepEqual(await missed([held(id)]), { at: iso(DUE + 3), reason: NO, workers: ["a", "b", "c"] });
  assert.equal(await missed([held(id)], [DUE + 5]), undefined, "gone once the lead goes on");
  assert.deepEqual(await missed([held("w")]), { at: iso(DUE + 3), reason: NO }, "an event at another wake names nobody, whatever it says");
});

test("what ended for another reason than its own is passed over", async () => {
  const refused = wake("w", [["skipped", DUE, NO]], rests(DUE, NO));
  for (const [what, one] of [
    ["removed", wake("x", [["skipped", DUE + HOUR, NO]], { disabled: { reason: REMOVED_BY_PERSON } })],
    ["turned off", wake("x", [["skipped", DUE + HOUR, NO]], { disabled: { reason: OFF_BY_PERSON } })],
    ["archived", wake("x", [["skipped", DUE + HOUR, NO]], rests(DUE + HOUR, WAKE_ARCHIVED))],
    ["told with another", wake("x", [["skipped", DUE + HOUR, wakeToldWith("fir_1")]])],
    ["fired again under a new key", wake("x", [["skipped", DUE + HOUR, WAKE_UNDELIVERED]])],
    ["no news any more", wake("x", [["skipped", DUE + HOUR, WAKE_MOVED]])],
  ]) {
    assert.equal(await missed([one]), undefined, what);
    assert.deepEqual(await missed([refused, one]), { at: iso(DUE), reason: NO }, `${what}: the one before it still speaks`);
  }
});

test("only a completed run that is not archived says it, and its reason is cut of secrets", async () => {
  const refused = wake("w", [["skipped", DUE, "It said made-up-held-value-0123456789."]]);
  for (const given of [run({ status: "working" }), run({ status: "failed" }), run({ archived_at: iso(now) })]) assert.equal(await missed([refused], [], given), undefined, JSON.stringify(given));
  const { reason } = await missed([refused], [], run(), ["made-up-held-value-0123456789"]);
  assert.ok(!reason.includes("made-up-held-value"), reason);
});

/** Forty wakes put to rest an hour after another, as the store may list them: in no order of their ends. */
const rested = () => Array.from({ length: 40 }, (_, n) => (n * 7) % 40).map((n) => wake(`r${n}`, [["skipped", DUE + n * HOUR, `code_${n}`]], rests(DUE + n * HOUR, `code_${n}`)));

test("a run with many wakes put to rest has the firings of the newest five read, no more", async () => {
  const read = [];
  await missed(rested(), [], run(), [], read);
  assert.deepEqual(read.sort(), ["r35", "r36", "r37", "r38", "r39"]);
});

test("among many ended wakes the newest missed one is still the one said, whether put to rest, spent, or still to come again", async () => {
  assert.deepEqual(await missed(rested()), { at: iso(DUE + 39 * HOUR), reason: "code_39" });
  const spent = wake("s", [["skipped", DUE + 50 * HOUR, "not_heard"]]);
  assert.deepEqual(await missed([spent, ...rested()]), { at: iso(DUE + 50 * HOUR), reason: "not_heard" });
  const again = wake("e", [["skipped", DUE + 60 * HOUR, "not_today"]], { enabled: true, updatedAt: DUE - DAY });
  assert.deepEqual(await missed([...rested(), spent, again]), { at: iso(DUE + 60 * HOUR), reason: "not_today" });
  const late = wake("d", [["skipped", DUE + 50 * HOUR, "not_heard"], ["due", DUE + 70 * HOUR]], { updatedAt: DUE - DAY });
  assert.equal(await missed([...rested(), late]), undefined, "one that is due may still wake it");
});

const PULL = { kind: "github", pull_request: { repository: "acme/widgets", number: 12 } };
const UNHEARD = "Nothing was heard of its pull request by then.";
/** A wake on a pull request, on, its last time `until` (null: none). */
const pull = (firings = [], { until = DUE, ...more } = {}) => wake("p", firings, { enabled: true, source: PULL, updatedAt: DUE - DAY, until, ...more });
const unheard = { at: iso(DUE), reason: UNHEARD };

test("a pull-request wake whose last time passed with no news is missed", async () => {
  assert.deepEqual(await missed([pull()]), unheard, "no firing");
  assert.deepEqual(await missed([pull([["skipped", DUE - HOUR, WAKE_MOVED]])]), unheard, "a check of a commit a push replaced");
});

test("a quiet pull-request wake speaks over an earlier missed one, and gives way to a later one", async () => {
  const earlier = wake("w", [["skipped", DUE - HOUR, NO]], rests(DUE - HOUR, NO));
  assert.deepEqual(await missed([earlier, pull()]), unheard);
  const later = wake("x", [["skipped", DUE + HOUR, NO]], rests(DUE + HOUR, NO));
  assert.deepEqual(await missed([pull(), later]), { at: iso(DUE + HOUR), reason: NO });
});

test("a message after its last time takes a quiet pull-request wake away, one before does not", async () => {
  assert.deepEqual(await missed([pull()], [DUE - 1]), unheard);
  assert.equal(await missed([pull()], [DUE + 1]), undefined);
});

test("a pull-request wake says nothing while its last time is to come, or when it has none", async () => {
  assert.equal(await missed([pull([], { until: now + DAY })]), undefined, "to come");
  assert.equal(await missed([pull([], { until: null })]), undefined, "no last time");
});

test("a pull-request wake that brought news is not said as unheard", async () => {
  for (const [what, firing] of [
    ["sent", ["sent", DUE - HOUR]],
    ["due", ["due", DUE - HOUR]],
    ["told with another wake", ["skipped", DUE - HOUR, wakeToldWith("fir_1")]],
  ]) assert.equal(await missed([pull([firing])]), undefined, what);
});

test("a pull-request wake a person or an archive ended, and a repeating wake, are not said as unheard", async () => {
  for (const [what, one] of [
    ["removed", pull([], { enabled: false, disabled: { reason: REMOVED_BY_PERSON } })],
    ["turned off", pull([], { enabled: false, disabled: { reason: OFF_BY_PERSON } })],
    ["archived", pull([], { enabled: false, ...rests(DUE, WAKE_ARCHIVED) })],
    ["repeating", wake("e", [], { enabled: true, source: { kind: "schedule", every_s: 3600 }, updatedAt: DUE - DAY, until: DUE })],
  ]) assert.equal(await missed([one]), undefined, what);
});

test("a later wake that was sent leaves a quiet pull-request wake unsaid", async () => {
  assert.equal(await missed([pull(), wake("x", [["sent", DUE + HOUR]])]), undefined);
});

const ARCHIVED = now - HOUR;
const GONE = "Its agent was archived, so this wake was turned off.";
const off = { enabled: false, disabled: { at: iso(ARCHIVED), reason: "agent_archived", detail: "The agent a is archived: unarchive it, then turn the trigger on." } };
const at = (ms) => ({ kind: "schedule", at: iso(ms) });
/** A run whose agent was archived, as every read serves it. */
const shelved = run({ archived_at: iso(ARCHIVED) });

test("a wake its agent's archive turned off is said from the archive on, whatever it waited for", async () => {
  const time = now + 5 * HOUR;
  assert.deepEqual(await missed([wake("w", [], { ...off, source: at(time) })], [], shelved), { at: iso(time), reason: GONE }, "one time, still to come");
  for (const [what, source] of [
    ["again and again", { kind: "schedule", every_s: 3600 }], ["a pull request", PULL],
    ["a connection", { kind: "connection", connection: { name: "calendar", event: "calendar_change" } }],
  ]) assert.deepEqual(await missed([wake("w", [], { ...off, source })], [], shelved), { at: iso(ARCHIVED), reason: GONE }, what);
  assert.deepEqual(await missed([wake("w", [], { ...off, source: at(time) })]), { at: iso(time), reason: GONE }, "its agent brought back, the wake still off");
});

test("a wake for a pull request whose last time came before the archive ends as it had: unheard, or silent once it brought news", async () => {
  const over = (firings, until) => pull(firings, { ...off, until });
  assert.deepEqual(await missed([over([], DUE)], [], shelved), unheard, "nothing was heard");
  assert.equal(await missed([over([["sent", DUE - HOUR]], DUE)], [], shelved), undefined, "it brought news");
  const refused = over([["skipped", DUE - HOUR, NO]], DUE);
  assert.deepEqual(await missed([refused], [], shelved), { at: iso(DUE - HOUR), reason: NO }, "its news was refused");
  assert.equal(await missed([refused], [DUE + 1], shelved), undefined, "and the run went on before the archive");
  assert.deepEqual(await missed([over([["sent", DUE - HOUR]], now + HOUR)], [], shelved), { at: iso(ARCHIVED), reason: GONE }, "still waiting for more");
});

test("a run whose agent was archived says one wake, however many stood", async () => {
  const two = [wake("w", [], { ...off, source: at(now + HOUR) }), wake("x", [], { ...off, source: PULL })];
  assert.deepEqual(await missed(two, [], shelved), { at: iso(now + HOUR), reason: GONE });
  assert.deepEqual(await missed(two.toReversed(), [], shelved), { at: iso(now + HOUR), reason: GONE });
});

test("a wake missed after the archive is said, however late the time was that the archived one was set for", async () => {
  const shelvedOne = wake("w", [], { ...off, source: at(now + DAY) });
  const later = wake("x", [["skipped", now - HOUR / 4, NO]], rests(now - HOUR / 4, NO));
  const earlier = wake("y", [["skipped", ARCHIVED - HOUR, NO]], rests(ARCHIVED - HOUR, NO));
  for (const order of [(all) => all, (all) => all.toReversed()]) {
    assert.deepEqual(await missed(order([shelvedOne, later]), [ARCHIVED + HOUR / 2]), { at: iso(now - HOUR / 4), reason: NO }, "the agent came back, the run went on and missed another");
    assert.deepEqual(await missed(order([shelvedOne, earlier]), [], shelved), { at: iso(now + DAY), reason: GONE }, "one missed before the archive gives way to it");
  }
});

test("a message after the archive takes it away, one before does not", async () => {
  const one = wake("w", [], { ...off, source: at(now + HOUR) });
  assert.equal((await missed([one], [ARCHIVED - 1], shelved))?.reason, GONE);
  assert.equal(await missed([one], [ARCHIVED + 1], shelved), undefined);
});

test("an archived agent's run says nothing of a wake that was taken away, came before, or whose run a person archived", async () => {
  const source = at(now + HOUR);
  for (const [what, wakes] of [
    ["none was set", []],
    ["removed", [wake("w", [], { source, disabled: { at: iso(DUE), reason: REMOVED_BY_PERSON } })]],
    ["turned off", [wake("w", [], { source, disabled: { at: iso(DUE), reason: OFF_BY_PERSON } })]],
    ["came and was told", [wake("w", [["sent", DUE]], { source: at(DUE) })]],
  ]) assert.equal(await missed(wakes, [], shelved), undefined, what);
  assert.equal(await missed([wake("w", [], { ...off, source })], [], shelved, [], [], DUE), undefined, "the run itself was archived");
});
