// An API-only server (AGENTRUN_API_ONLY=1) with no launch hook (triggers.ts hostOnly): a start_run firing fails in
// HOOKLESS words, never started on the server's own keys. Such a server refuses to make or turn on a trigger that would
// start runs, but one kept from before (made while the hook was set, or before the profile) is still on after a restart
// without the hook's settings, and its firings came due. A full server, and an API-only one with the hook, are as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mintSecret } from "../dist/standard-webhooks.js";
import { FAILURES_TO_PAUSE, HOOKLESS, Triggers } from "../dist/triggers.js";
import { storeOn } from "./store-helpers.mjs";
import { serve } from "./support.mjs";
import { fakeClock, firings, hookServer, made, schedule, until } from "./trigger-support.mjs";

const NIGHTLY = (at) => ({ name: "nightly", source: { kind: "schedule", every_s: 600, start_at: at }, target: { kind: "start_run", agent_id: "a", input: { content: "Hello." }, max_cost_usd: 0.5 } });

/** An engine on a store of its own holding agent `a`, its clock at 00:00, its starts counted in `started`. `deps` are the
 *  engine's own (hostOnly, launchHook) over the test's fakes. */
async function engine(t, deps = {}) {
  const at = "2026-06-01T00:00:00Z";
  const clock = fakeClock(at);
  const { store } = await storeOn(t, { clock: { get now() { return clock.now(); } } });
  await store.agents.create({ id: "a", name: "a" }, { id: "rev-a", kind: "agentic", body: {} });
  const started = [];
  const triggers = new Triggers({
    store,
    targetIssues: async () => [],
    statusOf: async () => null,
    runOf: async () => null,
    notify: () => "queued",
    say: () => {},
    settings: () => ({ mint: () => "unused", remove: () => {} }),
    message: async () => undefined,
    clock,
    ...deps,
    start: async (target, input, origin) => {
      const id = `run-${started.length + 1}`;
      started.push(origin.firing_key);
      await store.triggers.fire({ triggerId: origin.id, key: origin.firing_key }, { id, agentId: target.agent_id, revisionId: "rev-a" });
      return { run_id: id };
    },
  });
  t.after(() => triggers.close());
  await triggers.start();
  /** The trigger's firings once it holds `n` and none is due, the clock moved to its next time whenever none is. */
  const settled = async (id, n) => {
    let kept = [];
    await until(async () => {
      kept = (await triggers.firings(id)).firings;
      const settledAll = kept.every((f) => f.status !== "due");
      if (kept.length >= n && settledAll) return true;
      // The next time only once each firing so far has settled, so a firing still being handed is never passed by.
      if (settledAll && clock.timer) clock.to(new Date(clock.timer.at).toISOString());
      return false;
    }, 10_000, `${n} settled firings`);
    return kept;
  };
  return { store, clock, triggers, started, settled };
}

test("an API-only engine with no launch hook fails each start_run firing in HOOKLESS words, never starting it, and the trigger turns itself off at the streak", async (t) => {
  const { triggers, started, settled } = await engine(t, { hostOnly: true });
  const made = await triggers.create(NIGHTLY("2026-06-01T00:10:00Z"));
  const kept = await settled(made.id, FAILURES_TO_PAUSE);
  assert.deepEqual(started, [], "no run started");
  for (const firing of kept) {
    assert.equal(firing.status, "failed", JSON.stringify(firing));
    assert.deepEqual(firing.error, { code: "unsupported_here", message: HOOKLESS });
    assert.equal(firing.attempts, undefined, "never retried: one try each");
  }
  const trigger = await triggers.get(made.id);
  assert.equal(trigger.enabled, false, `off after ${FAILURES_TO_PAUSE} failures in a row: ${JSON.stringify(trigger)}`);
  assert.match(HOOKLESS, /AGENTRUN_API_ONLY=1.*AGENTRUN_LAUNCH_HOOK_URL and AGENTRUN_LAUNCH_HOOK_SECRET/);
});

test("the same firing on a full server's engine starts its run; on an API-only engine with the hook it is handed to the host and starts none here", async (t) => {
  const full = await engine(t);
  const onFull = await full.triggers.create(NIGHTLY("2026-06-01T00:10:00Z"));
  const ran = await full.settled(onFull.id, 1);
  assert.ok(ran.every((f) => f.status === "started" && /^run-\d+$/.test(f.run_id)), JSON.stringify(ran));
  assert.equal(full.started.length, ran.length, "each firing started its run");

  const hook = await hookServer(t);
  const hooked = await engine(t, { hostOnly: true, launchHook: { url: hook.url, secret: mintSecret() } });
  const onHooked = await hooked.triggers.create(NIGHTLY("2026-06-01T00:10:00Z"));
  const handed = await hooked.settled(onHooked.id, 1);
  assert.ok(handed.every((f) => f.status === "sent" && f.run_id === null), JSON.stringify(handed));
  assert.equal(hook.got.length, handed.length, "each firing handed to the host");
  assert.deepEqual(hooked.started, [], "no run started here");
});

test("a schedule trigger made on a server that is restarted API-only with no launch hook fails its firing in HOOKLESS words and starts no run on the server's keys", { timeout: 120_000 }, async (t) => {
  const before = fakeClock("2026-06-01T00:00:00Z");
  const whole = await serve(t, { runner: false, triggerClock: before });
  await made(whole.api, "nightly");
  const created = await whole.api("POST", "/triggers", schedule("nightly", { every_s: 600, start_at: "2026-06-01T00:10:00Z" }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  await whole.stop();

  const clock = fakeClock("2026-06-01T00:05:00Z");
  const server = await serve(t, { apiOnly: true, runner: false, data: whole.data, triggerClock: clock });
  clock.to("2026-06-01T00:10:00Z");
  const [firing] = await firings(server.api, created.body.id, 1);
  assert.deepEqual([firing.status, firing.run_id, firing.error], ["failed", null, { code: "unsupported_here", message: HOOKLESS }], JSON.stringify(firing));
  assert.deepEqual(await server.store.runs.list({ agentId: "nightly" }), [], "no run of the agent in the store");
});
