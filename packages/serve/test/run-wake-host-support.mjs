import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKOFF_MS } from "../dist/triggers.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { follow, scratch, serve, withEnv } from "./support.mjs";
import { armed, fakeClock, hookServer, LOOK_MS, made, until } from "./trigger-support.mjs";

export const START = "2026-12-01T12:00:00Z";
export const MINUTE = 60_000, DAY = 86_400_000;
export const T = Date.parse(START);
export const iso = (ms) => new Date(ms).toISOString();
export const NOTE = "See whether the build has ended.";
export const answers = (status, body) => (res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
export const TAKEN = answers(202, {});
export const keep = (retry_after_s) => answers(503, { code: "wake_not_yet", wake: "keep", retry_after_s });

/** The name on a hold no server lets go of. */
export const STOPPED = "stopped";

/** A server with wakes on and a launch hook, one run asleep on it, and `say`, what the host answers each hand with. */
export const hostedOn = (storeOnTarget) => async function hosted(t, { wakes = true, cap = 1, definition, ...more } = {}) {
  withEnv(t, wakes ? { AGENTRUN_RUN_WAKES: "1" } : {}, ["AGENTRUN_RUN_WAKES"]);
  await storeOnTarget();
  const host = { say: TAKEN };
  const hook = await hookServer(t, (res, sent, n) => host.say(res, sent, n));
  const data = join(await scratch(t), "agents");
  const clock = fakeClock(START);
  const options = { data, triggerClock: clock, launchHook: { url: hook.url, secret: mintSecret() }, ...more };
  let server = await serve(t, options);
  const set = [];
  /** Each wake's last hand over and let go of in the store: the engine passes over a firing still held, and a server
   *  stopped before that leaves the hold behind until its time runs out. */
  const free = async () => {
    for (const id of set) {
      const mine = { key: "none", holder: "test", kind: "drive" };
      await until(async () => {
        const others = await server.store.triggers.hold(id, mine, { now: clock.now(), until: clock.now() });
        await server.store.triggers.letGo(id, mine);
        return others.every((hold) => hold.holder === STOPPED);
      }, 10_000, `${id} is let go of`);
    }
  };
  await made(server.api, "chat", definition);
  const began = await server.api("POST", "/agents/chat/runs", { input: { content: "Say hello." }, ...(cap === null ? {} : { max_cost_usd: cap }) });
  assert.ok(began.status < 300, JSON.stringify(began.body));
  const run = began.body.run_id;
  await follow(server.api, run, ["completed"]);
  const at = {
    host, hook, clock, run,
    api: (...args) => server.api(...args),
    hands: () => hook.got.map((one) => one.sent),
    /** A wake the run set, due at `due`; with `every_s`, again and again. Its last time is by default ahead of the real
     *  clock too, which is what a run's answer reads it against: one past there is not shown as the run's wake. */
    wake: async (id, { due = T + MINUTE, until: last = Math.max(T, Date.now()) + 30 * DAY, reason = NOTE, every_s } = {}) => {
      const source = every_s ? { kind: "schedule", every_s, start_at: iso(due) } : { kind: "schedule", at: iso(due) };
      await server.store.triggers.create({ id, agentId: "chat", name: `wake ${id}`, enabled: true, source, nextAt: due, catchupWindowS: 3_600, target: { kind: "message_run", run_id: run, input: { content: "Wake." }, wake: { by: "run", reason, ...(last === null ? {} : { until: iso(last) }) } } });
      set.push(id);
    },
    row: (id) => server.store.triggers.get(id),
    store: () => server.store,
    server: () => server,
    /** The trigger's firings, oldest first. */
    fired: async (id) => (await server.store.triggers.firings(id)).sort((a, b) => a.nominalAt - b.nominalAt || a.at - b.at),
    /** The clock moved to `ms` once the last hand is over and the timer is armed, and what falls due by then driven: until
     *  the host has had `n` hands, or, with none named, for 300 ms. The timer is armed anew after each write, so one armed
     *  since is fired too. A look that passes over a firing the engine still has in hand comes again BACKOFF_MS[0] on: here
     *  without that wait. */
    on: async (ms, n) => {
      await free();
      // A restart at ms already looked then. Its next timer can be the next periodic look.
      await armed(clock, ms === clock.now() ? ms + LOOK_MS : ms);
      const end = Date.now() + 300;
      const look = () => {
        clock.to(iso(ms));
        const held = clock.timer;
        if (!held || held.at > ms + BACKOFF_MS[0]) return;
        clock.timer = null;
        held.fire();
      };
      await until(() => (look(), n === undefined ? Date.now() >= end : hook.got.length >= n), 10_000, `hand ${n}, at ${iso(ms)}`);
    },
    deliver: (sent) => server.api("POST", `/runs/${sent.run_id}/messages`, { content: sent.input.content, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } }),
    messages: async (n) => (await follow(server.api, run, ["completed"], { done: (all) => all.filter(isMessageRow).length >= n })).rows.filter(isMessageRow).map((row) => row.text ?? row.summary),
    /** The server stopped, no wake in its hand, and one started on its store, the clock moved to `ms` meanwhile when it is
     *  named, and `left` done as the last thing before the stop. */
    again: async (ms, left) => {
      await free();
      await left?.();
      await server.close();
      if (ms !== undefined) clock.to(iso(ms));
      server = await serve(t, options);
    },
  };
  return at;
};
/** `id`'s one due firing, once it waits for `retryAt`. */
export const waits = async (at, id, retryAt) => {
  const due = async () => (await at.fired(id)).filter((f) => f.status === "due");
  await until(async () => (await due())[0]?.retryAt === retryAt, 10_000, `waits until ${iso(retryAt)}`).catch(async (error) => assert.fail(`${error.message}: ${JSON.stringify(await at.fired(id))}`));
  return (await due())[0];
};
export const settled = async (at, id, n) => {
  await until(async () => { const all = await at.fired(id); return all.length >= n && all.every((f) => f.status !== "due"); }, 10_000);
  return at.fired(id);
};
export const refusal = ({ body }) => body.error?.fields?.[0]?.reason;
export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const atHost = (at, id = "w") => until(async () => (await at.fired(id)).some((f) => f.state.kind === "awaiting_host_delivery"), 10_000, "at the host");
export const UNRUN = answers(409, { code: "wake_unrun", wake: "unrun" });

export const SPENT = answers(409, { code: "wake_tries_spent", wake: "rest", tries_spent: true });
export const HOUR = 60 * MINUTE;
export const NOT_REACHED = "It was tried as often as a wake is, and did not reach the run.";
export const GOES_ON = `${NOT_REACHED} The wake stays on.`;
