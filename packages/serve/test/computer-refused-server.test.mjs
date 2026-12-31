// A run whose computer is refused at its start, on a whole server and either store: the wait counts no computer time, and
// a stop ends it at once.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fakeDesktopProvider } from "./computer-live-support.mjs";
import { asleep, read, serverOn, setIn } from "./run-wake-tool-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, withEnv } from "./support.mjs";
import { until } from "./trigger-support.mjs";

const server = serverOn(serverStoreOnTarget);
const DESKTOP = { kind: "desktop", provider: "e2b" };
/** A server whose provider refuses its first `refuse` desktops, asked for again after `waitMs`. `asked`: when each was. */
async function refusing(t, refuse, waitMs) {
  withEnv(t, { E2B_API_KEY: "fake-test-key", AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0.01", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_E2B: "0.001" });
  const desktop = fakeDesktopProvider({ resources: { cpus: 2, memoryMb: 4096 } });
  const provider = await desktop.load();
  const asked = [];
  const create = async (spec) => (asked.push(Date.now()) > refuse ? provider.create(spec) : { ok: false, error: { code: "limit", message: "none free" } });
  const { api } = await server(t, { computers: { load: async () => ({ ...provider, create }) }, runnerTiming: { computerBackoffMs: waitMs } });
  return { api, asked };
}

test("no computer time is booked while a run waits for a computer that was refused", { timeout: 180_000 }, async (t) => {
  const { api, asked } = await refusing(t, 1, 3_000);
  const run = await asleep(api, "desk", [setIn()], { cap: 50, computer: DESKTOP });
  assert.equal(asked.length, 2);
  assert.ok(asked[1] - asked[0] >= 3_000);
  const [only, ...more] = await until(async () => {
    const all = (await api("GET", `/runs/${run}/usage`)).body.computer_intervals;
    return all.length > 0 && all.every((one) => one.ended_at) && all;
  }, 30_000, "the computer was let go");
  assert.deepEqual(more, []);
  assert.ok(Date.parse(only.started_at) >= asked[1], `from the start that gave one: ${JSON.stringify([only, asked])}`);
});

test("a stop while a run waits for a computer that was refused ends the wait at once", { timeout: 180_000 }, async (t) => {
  const { api, asked } = await refusing(t, 1_000, 120_000);
  assert.equal((await api("POST", "/agents", agent("desk", { computer: DESKTOP }))).status, 201);
  const { body: { run_id: run } } = await api("POST", "/agents/desk/runs", { input: { content: "Look." } });
  const { computer_wait: wait } = await until(async () => { const now = await read(api, run); return now.computer_wait && now; }, 30_000, "the run waits");
  assert.equal(wait.reason, "capacity");
  assert.equal((await api("POST", `/runs/${run}/stop`)).body.stopped, true);
  const stopped = await until(async () => { const now = await read(api, run); return now.status === "input_required" && now.state === "idle" && now; }, 30_000, "the stop ended the turn");
  assert.deepEqual([stopped.pending.kind, "computer_wait" in stopped], ["stopped", false]);
  await sleep(500);
  assert.equal(asked.length, 1, "nothing asks for a computer after it");
});
