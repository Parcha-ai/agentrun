// The host's say on a run's second computer (offload-check.ts): on a server with a launch hook each one is asked about
// before it is made, and the host is told once it is gone. The hook's host is a server of this machine's; the vendor and
// the ledger are fakes.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { claimOf, heldBy, ledgerOf, started, until, vendor } from "./offload-support.mjs";
import { storeOn, T0 } from "./store-helpers.mjs";
import { hookServer } from "./trigger-support.mjs";

const { offloadCheckOf } = await import("../dist/offload-check.js");
const { besideLearningJudge, LEARNING_JUDGE_KEY, startLearningRelay, writeLearningJudge } = await import("../dist/learning-judge.js");
const { computeLinesOf } = await import("../dist/run-usage.js");
const { mintSecret } = await import("../dist/standard-webhooks.js");

const KEY = randomBytes(32);
const answers = (status, body) => (res) => res.writeHead(status, { "content-type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body));
const OF = { run_id: "run-1", workspace: "ws-1", caller: "user:u-1", call_id: "call-1" };

/** A run held at epoch 1 on a server whose hook's host answers `host.say`, beside its runner; `relay`: a runner apart. */
async function setUp(t, { say = answers(200, { verdict: "allow" }), relay = false, relayKey = KEY, on } = {}) {
  const { store: real } = await storeOn(t);
  await started(real);
  const store = heldBy(real, { "run-1": { epoch: 1, runner: "runner-1" } });
  const host = { say };
  const hook = await hookServer(t, (res, sent) => sent.kind === "computer_ended" ? answers(200, {})(res) : host.say(res, sent));
  const data = `offload-check-${randomBytes(6).toString("hex")}`;
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  const url = { url: hook.url, secret: mintSecret() };
  if (relay) {
    const up = startLearningRelay({ settings: store.settings, hook: url, pollMs: 20, sealKey: relayKey });
    t.after(() => up.close());
  } else t.after(besideLearningJudge(data, url, undefined, undefined, undefined, KEY));
  const account = vendor(on);
  const clock = { at: T0 };
  const claim = await claimOf(store, account, { ledger: ledgerOf().ledger, clock });
  const check = (of = OF) => offloadCheckOf(store.settings, KEY, relay ? undefined : data, of, relay ? { pollMs: 20 } : {});
  const asks = (kind) => hook.got.map((one) => one.sent).filter((sent) => sent.kind === kind);
  return { store, real, host, hook, account, clock, claim, check, asks, rows: () => store.computerIntervals.forRun("run-1") };
}

for (const relay of [false, true]) test(`asked before each one is made, ${relay ? "through the store" : "in the server's process"}: a yes makes it, and the host is told once it is gone`, async (t) => {
  const one = await setUp(t, { relay });
  for (const [n, size] of [[1, 8], [2, 16]]) {
    const got = await one.claim.offload.take(size, undefined, one.check());
    assert.equal(got.ok, true, got.words);
    assert.equal(one.asks("computer_check").length, n, "a second one asks again: a yes is never used twice");
    one.clock.at += n === 1 ? 90_000 : 61 * 60_000;
    await one.claim.offload.letGo("its command is over");
    await until(() => one.asks("computer_ended").length === n, "the host hears that it is gone");
  }
  const [first, second] = one.asks("computer_check");
  const { event_id, ...said } = first;
  assert.deepEqual(said, { kind: "computer_check", ...OF, provider: "modal", cpus: 8, memory_mb: 32768, max_seconds: 3600 }, "neither the command nor a file's name");
  assert.notEqual(event_id, second.event_id);
  assert.equal(one.hook.got[0].headers["webhook-id"], event_id);
  const { event_id: _id, ...ended } = one.asks("computer_ended")[0];
  assert.deepEqual(ended, { kind: "computer_ended", run_id: "run-1", workspace: "ws-1", call_id: "call-1", provider: "modal", seconds: 90 }, "the time it is billed for, in whole seconds");
  assert.equal(one.asks("computer_ended")[1].seconds, 3600, "never above the longest it lives");
  const held = (await one.rows()).map((row) => computeLinesOf([row], one.clock.at, new Map(), (from, to) => [{ at: { attempt: null, billable: true }, ms: to - from }]).find((line) => line.resource === "vcpu")).map((line) => line.quantity - line.unheld_quantity);
  assert.deepEqual(held, one.asks("computer_ended").map((sent, n) => sent.seconds * [8, 16][n]), "the held part of its usage line");
});

test("a refusal is given in the host's words, and any answer that is no yes makes no computer", async (t) => {
  const one = await setUp(t);
  for (const [say, words] of [
    [answers(200, { verdict: "refuse", message: "Your balance is too low for this." }), /^Your balance is too low for this\.$/],
    [answers(200, { verdict: "refuse" }), /host refused a second computer/],
    [answers(201, { verdict: "allow" }), /answered 201.*none was made/],
    [answers(422, { code: "unknown_kind" }), /answered 422.*none was made/],
    [answers(500, "no"), /answered 500.*none was made/],
    [answers(200, { verdict: "keep" }), /none was made/],
    [answers(200, "yes"), /none was made/],
  ]) {
    one.host.say = say;
    const got = await one.claim.offload.take(4, undefined, one.check());
    assert.equal(got.ok, false);
    assert.match(got.words, words);
  }
  assert.equal(one.account.names().includes("create"), false);
  assert.deepEqual(await one.rows(), []);
  assert.deepEqual(one.asks("computer_ended"), [], "nothing was allowed, so nothing ended");
});

test("a host that never answers makes none within the hook's time, nor does one asked when the run is stopped", { timeout: 60_000 }, async (t) => {
  const one = await setUp(t);
  let asked = 0;
  one.host.say = () => void (asked += 1);
  assert.match((await one.claim.offload.take(4, undefined, one.check())).words, /did not answer within \d+ s\), so none was made/);
  const stop = new AbortController();
  one.host.say = (res) => (stop.abort(), answers(200, { verdict: "allow" })(res));
  assert.equal((await one.claim.offload.take(4, stop.signal, one.check())).ok, false);
  assert.equal(asked, 1);
  assert.deepEqual([one.account.names(), await one.rows()], [[], []]);
  await until(() => one.asks("computer_ended").length === 1, "the host hears that none came of its yes");
});

test("a yes is taken only as this server sealed it, only within a minute, and what it allowed is given back where nothing was made", async (t) => {
  const forged = await setUp(t, { relay: true, relayKey: randomBytes(32) });
  const got = await forged.claim.offload.take(4, undefined, forged.check());
  assert.match(got.words, /not sealed by this server/);
  assert.equal(forged.account.machines.size, 0);

  const refused = await setUp(t, { on: { create: async () => ({ ok: false, error: { code: "limit", message: "full" } }) } });
  assert.equal((await refused.claim.offload.take(4, undefined, refused.check())).ok, false);
  await until(() => refused.asks("computer_ended").length === 1, "the host hears that none came of its yes");
  assert.equal("seconds" in refused.asks("computer_ended")[0], false, "nothing ran");

  const unwritten = await setUp(t);
  assert.equal((await unwritten.claim.offload.take(4, undefined, unwritten.check())).ok, true);
  t.mock.method(unwritten.real.computerIntervals, "booked", async () => { throw new Error("down"); });
  unwritten.clock.at += 60_000;
  await unwritten.claim.offload.letGo("its command is over");
  await until(() => unwritten.asks("computer_ended").length === 1, "the host hears that it is gone");
  assert.equal("seconds" in unwritten.asks("computer_ended")[0], false, "a booked time its row lacks is no figure");

  const late = await setUp(t);
  const check = late.check();
  const get = late.real.runs.get;
  late.real.runs.get = async (id) => {
    // The run's row is read between the yes and the create: that read takes a minute.
    if (late.asks("computer_check").length) late.clock.at += 60_000;
    return get.call(late.real.runs, id);
  };
  assert.match((await late.claim.offload.take(4, undefined, check)).words, /took too long to be allowed/);
  assert.equal(late.account.names().includes("create"), false);
});

test("a caller or workspace the server doesn't know is left out; a server with no launch hook asks nobody, one whose row can't be read makes none", async (t) => {
  const one = await setUp(t);
  await one.check({ run_id: "run-1" }).ask({ provider: "modal", cpus: 4, memory_mb: 16384, max_seconds: 3600 });
  assert.deepEqual(Object.keys(one.asks("computer_check")[0]).sort(), ["cpus", "event_id", "kind", "max_seconds", "memory_mb", "provider", "run_id"]);
  await one.store.settings.put(LEARNING_JUDGE_KEY, { v: 1, judged: false, relay: "yes" });
  assert.match(await one.check().ask({ provider: "modal", cpus: 4, memory_mb: 16384, max_seconds: 3600 }), /could not be read, so none was made/);
  await writeLearningJudge(one.store.settings, { judged: false, relay: false });
  assert.equal(await one.check().ask({ provider: "modal", cpus: 4, memory_mb: 16384, max_seconds: 3600 }), undefined);
  assert.equal(one.asks("computer_check").length, 1);
});
