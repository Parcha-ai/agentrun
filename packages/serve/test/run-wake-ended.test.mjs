// What ends a run's wakes: removal, stop, cancel, archive, replayed stop, broken-off writes, and run deletion.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { RUN_STOPPED, WAKE_REMOVED, WAKE_TURNED_OFF } from "../dist/run-wakes.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { Triggers } from "../dist/triggers.js";
import { scratch, withEnv } from "./support.mjs";
import { notedRequests, REQUESTS_ENV } from "./fixtures/faux-requests.mjs";
import { fakeClock, until } from "./trigger-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { asleep, messages, NOTE, read, serverOn, setIn, wakesOf } from "./run-wake-tool-support.mjs";

const server = serverOn(serverStoreOnTarget);
/** The key the store holds run `run`'s stop under, sent with the Idempotency-Key `sent`. */
const stopKey = (run, sent) => `idk_${createHash("sha256").update(`/runs/${run}/stop\n${sent}`).digest("hex").slice(0, 32)}`;

test("a person's removal, stop, cancel or archive ends a sleeping run's wake, and the wake a person removed is not set again", { timeout: 180_000 }, async (t) => {
  const { api, on } = await server(t);
  const ends = {
    removed: async (run) => assert.equal((await api("DELETE", `/triggers/${(await wakesOf(api, run))[0].id}`)).status, 204),
    stopped: async (run) => assert.equal((await api("POST", `/runs/${run}/stop`)).status, 200),
    cancelled: async (run) => assert.equal((await api("POST", `/runs/${run}/cancel`)).status, 202),
    archived: async (run) => assert.equal((await api("POST", `/runs/${run}/archive`)).status, 200),
  };
  const runs = {};
  for (const [name, end] of Object.entries(ends)) {
    const run = (runs[name] = await asleep(api, name, [setIn()]));
    assert.ok((await read(api, run)).wake, name);
    await end(run);
    assert.equal((await read(api, run)).wake, undefined, name);
  }
  assert.deepEqual(await wakesOf(api, runs.removed), [], "served as gone");
  assert.equal((await wakesOf(api, runs.stopped))[0].disabled.reason, "wake_rests");
  await on(75);
  await sleep(1_500);
  for (const [name, run] of Object.entries(runs)) assert.equal((await api("GET", `/runs/${run}/timeline`)).body.rows.filter(isMessageRow).length, 1, `${name} was woken`);
});

test("a stop sent again with its key ends the wakes the first try left when it broke off, and none set since", { timeout: 120_000 }, async (t) => {
  const { api, store } = await server(t);
  const run = await asleep(api, "worker", [setIn(600)], { hold: join(await scratch(t), "never") });
  await until(async () => (await wakesOf(api, run)).length === 1, 60_000, "the run set its wake");
  const [first] = await wakesOf(api, run);
  // The first try broke off once its stop was written, before the wakes were ended: the store holds the command under its key.
  await store.command(run, { kind: "stop", body: { key: stopKey(run, "stop-1") } });
  await until(async () => (await store.runs.get(run)).state === "stopped", 30_000, "the run is stopped");
  assert.equal((await store.triggers.get(first.id)).disabled, null, "the first try left the wake");
  // A person goes on with the run, and it has a new wake.
  assert.ok((await api("POST", `/runs/${run}/messages`, { content: "Go on." })).status < 300);
  await messages(api, run, 2);
  const { source, target, nextAt } = await store.triggers.get(first.id);
  await store.triggers.create({ id: "trg-later", agentId: "worker", name: "Later", enabled: true, source, target, nextAt, catchupWindowS: 3600 });
  const again = await api("POST", `/runs/${run}/stop`, {}, { "idempotency-key": "stop-1" });
  assert.deepEqual([again.status, again.headers.get("idempotent-replayed")], [200, "true"], JSON.stringify(again.body));
  assert.equal((await store.triggers.get(first.id)).disabled?.reason, "wake_rests", "the wake the stop was sent for");
  assert.equal((await store.triggers.get("trg-later")).disabled, null, "the wake set since stays");
});

/** A run at work with a wake every ten minutes whose first time waits for the turn's end, and a server whose store takes the
 *  write that turns a wake off and not the one that drops the time that waits. `release` ends the turn. */
async function waitsAtWork(t) {
  const noted = join(await scratch(t), "requests");
  withEnv(t, { [REQUESTS_ENV]: noted });
  const { api, store, on } = await server(t);
  const file = join(await scratch(t), "release");
  const run = await asleep(api, "worker", [["wake", { action: "set", reason: NOTE, every_s: 600 }]], { hold: file });
  await until(async () => (await wakesOf(api, run)).length === 1, 60_000, "the run set its wake");
  const [{ id }] = await wakesOf(api, run);
  await on(615);
  await until(async () => (await store.triggers.pending(id)).some((firing) => firing.waitsOn !== null), 30_000, "the wake waits for the turn's end");
  const [{ key }] = await store.triggers.pending(id);
  const { source, target, nextAt } = await store.triggers.get(id);
  const over = (target, own) => new Proxy(target, { get: (of, name) => own[name] ?? (typeof of[name] === "function" ? of[name].bind(of) : of[name]) });
  const gone = over(store, { triggers: over(store.triggers, { settle: async () => assert.fail("the store went away") }) });
  const broken = new Triggers({ store: gone, clock: fakeClock(new Date().toISOString()), wakes: true, settings: () => undefined, targetIssues: async () => [], say: () => {} });
  t.after(() => broken.close());
  const breaksOff = async (end) => {
    await assert.rejects(end(broken), /the store went away/);
    const { enabled, disabled } = await store.triggers.get(id);
    assert.deepEqual([enabled, disabled !== null, (await store.triggers.firing(id, key)).status], [false, true, "due"], "off, its time still due");
  };
  const settled = async () => {
    await on(5);
    await until(async () => (await store.triggers.firing(id, key)).status !== "due", 30_000, "the time that waited is settled");
    const { status, reason } = await store.triggers.firing(id, key);
    return [status, reason];
  };
  /** Another wake of the run, due when the first one's next time was. */
  const another = () => store.triggers.create({ id: "trg-other", agentId: "worker", name: "Other", enabled: true, source, target, nextAt, catchupWindowS: 3600 });
  return { api, store, on, run, id, key, breaksOff, settled, another, requests: () => notedRequests(noted).length, release: () => writeFile(file, "") };
}

for (const [what, end, words] of [
  ["stopped", (engine, run) => engine.restWakes("worker", run, RUN_STOPPED), RUN_STOPPED],
  ["turned off", (engine, _run, wake) => engine.update(wake, { enabled: false }), WAKE_TURNED_OFF],
  ["removed", (engine, _run, wake) => engine.remove(wake), WAKE_REMOVED],
]) {
  test(`a wake that waits for its run's turn and is ${what}, the request broken off once the wake is off, is not told when the run completes later`, { timeout: 180_000 }, async (t) => {
    const { api, store, on, run, id, key, breaksOff, settled, another, requests, release } = await waitsAtWork(t);
    if (what === "stopped") await store.command(run, { kind: "stop", body: { key: stopKey(run, "stop-1") } });
    await breaksOff((engine) => end(engine, run, id));
    let given = 1;
    if (what === "stopped") {
      const again = await api("POST", `/runs/${run}/stop`, {}, { "idempotency-key": "stop-1" });
      assert.deepEqual([again.status, again.headers.get("idempotent-replayed")], [200, "true"], JSON.stringify(again.body));
      await until(async () => (await store.runs.get(run)).state === "stopped", 30_000, "the run is stopped");
      assert.ok((await api("POST", `/runs/${run}/messages`, { content: "Go on." })).status < 300);
      given = 2;
    } else await release();
    await messages(api, run, given);
    const asked = requests();
    assert.deepEqual(await settled(), ["skipped", words]);
    await sleep(1_500);
    assert.equal((await messages(api, run, given)).length, given, "the run is told nothing");
    assert.equal(requests(), asked, "and the model is asked nothing");
    // Another wake of the run tells of itself alone.
    await another();
    await on(615);
    const last = (await messages(api, run, given + 1)).at(-1);
    assert.ok(last.includes("(Wake trg-other, ") && !last.includes(id), last);
    await on(5, { idle: true });
    await sleep(1_500);
    assert.equal((await messages(api, run, given + 1)).length, given + 1, "one turn");
    assert.equal(requests(), asked + 1, "of one request");
    const { status, reason } = await store.triggers.firing(id, key);
    assert.deepEqual([status, reason], ["skipped", words], "the first stays dropped");
  });
}

for (const [when, looked] of [["after the server looked at it", true], ["before the server looked at it", false]]) {
  test(`a wake turned off in a request that broke off and on again ${when} is told ${looked ? "at its next time, once" : "of the time that waited, once, and then at its next time"}`, { timeout: 180_000 }, async (t) => {
    const { api, store, on, run, id, breaksOff, settled, release } = await waitsAtWork(t);
    await breaksOff((engine) => engine.update(id, { enabled: false }));
    const turnOn = async () => assert.equal((await api("PATCH", `/triggers/${id}`, { enabled: true })).status, 200);
    if (!looked) await turnOn();
    await release();
    await messages(api, run, 1);
    assert.deepEqual(await settled(), looked ? ["skipped", WAKE_TURNED_OFF] : ["sent", null]);
    if (looked) await turnOn();
    const before = looked ? 1 : 2;
    assert.equal((await messages(api, run, before)).length, before);
    await on(615);
    assert.equal((await messages(api, run, before + 1)).length, before + 1);
    await on(5, { idle: true });
    await sleep(1_500);
    assert.equal((await messages(api, run, before + 1)).length, before + 1, "once");
    assert.equal((await store.triggers.get(id)).enabled, true);
  });
}

test("a run asleep when its agent is archived says at once that its wake is off, on its read and in the list, and goes on with a message once the agent is back", { timeout: 180_000 }, async (t) => {
  const { api, on } = await server(t);
  const run = await asleep(api, "shelved", [setIn(600), setIn(1200, "Look a second time.")]);
  const taken = await asleep(api, "taken", [setIn(600)]);
  assert.equal((await api("DELETE", `/triggers/${(await wakesOf(api, taken))[0].id}`)).status, 204);
  const last = (await wakesOf(api, run)).map((one) => one.source.at).sort().at(-1);
  assert.equal((await read(api, run)).wake_missed, undefined, "asleep, nothing missed");
  for (const id of ["shelved", "taken"]) assert.equal((await api("POST", `/agents/${id}/archive`)).status, 200);
  const said = { at: new Date(last).toISOString(), reason: "Its agent was archived, so this wake was turned off." };
  const shown = await read(api, run);
  assert.equal(shown.wake, undefined);
  assert.deepEqual(shown.wake_missed, said);
  const listed = (await api("GET", "/agents/shelved/runs?archived=true")).body.runs.find((one) => one.run_id === run);
  assert.deepEqual(listed.wake_missed, said);
  assert.equal((await read(api, taken)).wake_missed, undefined, "a wake a person removed stays unsaid");
  assert.equal((await api("POST", `/runs/${run}/messages`, { content: "Go on." })).status, 409, "an archived agent's run takes no message, so its page doesn't offer one");
  assert.equal((await api("POST", "/agents/shelved/unarchive")).status, 200);
  assert.deepEqual((await read(api, run)).wake_missed, said, "bringing the agent back turns no wake on");
  await on(1300, { idle: true });
  assert.equal((await messages(api, run, 1)).length, 1, "and none comes");
  assert.ok((await api("POST", `/runs/${run}/messages`, { content: "Go on." })).status < 300);
  assert.equal((await messages(api, run, 2)).length, 2);
  assert.equal((await read(api, run)).wake_missed, undefined);
});

test("a deleted run's wakes go with it, the one a person removed too", { timeout: 120_000 }, async (t) => {
  const { api } = await server(t);
  const run = await asleep(api, "sleeper", [setIn(60, "Kept."), setIn(90, "Removed.")]);
  const ids = (await wakesOf(api, run)).map((one) => one.id);
  assert.equal((await api("DELETE", `/triggers/${ids[0]}`)).status, 204);
  assert.equal((await api("DELETE", `/runs/${run}`)).status, 204);
  assert.deepEqual(await wakesOf(api, run), []);
  for (const id of ids) assert.equal((await api("GET", `/triggers/${id}`)).status, 404);
});
