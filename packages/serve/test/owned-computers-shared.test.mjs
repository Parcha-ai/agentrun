// A person's own computer where several servers share one store: what one server takes away, the others and the runner
// that holds the computer for a run let go of too.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { attachDriver, DRIVER_HELLO } from "./fixtures/attach-driver.mjs";
import { scratch, withEnv } from "./support.mjs";
import { until } from "./trigger-support.mjs";

const { AttachHub } = await import("@parcha/agentrun-computer");
const { createAttachRoutes, denyAttach } = await import("../dist/computer-attach.js");
const { startRunnerRelay } = await import("../dist/dial-relay.js");
const { liveReachOf } = await import("../dist/live-reach.js");
const { keepPresence } = await import("../dist/runner/presence.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { PairedPresence } = await import("../dist/workspace/paired-presence.js");
const { readRoute, takeRoute } = await import("../dist/workspace/paired-route.js");

const ADA = { workspace: "team:one", person: "user:ada" };
/** How long a removal at one server may take to cut the computer's line at another. */
const CUT_WITHIN_MS = 10_000;

/** Two servers over one store; the computer's dials land on `to`. */
async function two(t) {
  withEnv(t, { AGENTRUN_OWNED_COMPUTERS: "1" });
  const stops = [];
  t.after(async () => { for (const stop of stops.reverse()) await stop(); });
  const store = await openSqliteStore({ file: join(await scratch(t), "store.sqlite") });
  stops.push(() => store.close());
  const sealKey = randomBytes(32);
  const servers = Object.fromEntries(["a", "b"].map((name) => {
    const hub = new AttachHub();
    const routes = createAttachRoutes({ store, hub, owned: true, machinesOnly: true, runnerApart: true, presence: new PairedPresence(store.settings, name), relay: { runners: store.runners, reach: liveReachOf({}, sealKey) }, log: () => undefined });
    let tick = Promise.resolve();
    // The server's own second.
    const ticks = setInterval(() => void (tick = tick.then(() => routes.tick())), 1000);
    stops.push(async () => { clearInterval(ticks); await tick; await routes.close(); });
    return [name, { hub, routes }];
  }));
  const next = { to: "a" };
  const http = createServer((_req, res) => void res.writeHead(404).end());
  http.on("upgrade", (req, socket, head) => servers[next.to].routes.upgrade(req, socket, head, (status, words, headers) => denyAttach(socket, status, words, headers)));
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  stops.push(() => { http.closeAllConnections(); return new Promise((resolve) => http.close(resolve)); });
  const address = `http://127.0.0.1:${http.address().port}`;
  const { code } = await servers.a.routes.createOwnedPairing(ADA, { account: "ada@example.com", place: "One" });
  const { owner } = await servers.b.routes.readOwnedPairing({ code }, "127.0.0.1");
  const { computer, token } = await servers.b.routes.pairOwned({ code, owner, name: "Ada's PC", hello: DRIVER_HELLO }, "127.0.0.1");
  const driver = attachDriver({ address, token, scale: 0.02 });
  stops.push(() => driver.stop());
  driver.start();
  assert.ok(await until(() => servers.a.hub.online(computer), 10_000), "attached to a");
  return { ...servers, store, sealKey, address, next, computer, driver, stops };
}

/** The computer on a runner of its own, held by a run. */
async function held(all) {
  const { store, sealKey, address, computer, stops } = all;
  const presence = keepPresence(store.runners, "runner-a", null);
  stops.push(() => presence.close());
  const relay = await startRunnerRelay({ store, sealKey, runner: "runner-a", presence, env: { AGENTRUN_PUBLIC_URL: address, AGENTRUN_OWNED_COMPUTERS: "1" }, log: () => undefined });
  stops.push(() => relay.close());
  const took = await takeRoute({ settings: store.settings, runners: store.runners }, computer, { runner: "runner-a", incarnation: relay.incarnation, run: "run-1", until: Date.now() + 3_600_000 });
  assert.equal(took.taken, true, took.why);
  assert.ok(await until(() => relay.dial.hub.online(computer), 20_000), "the runner has it");
  return relay;
}

const ways = {
  "one removed": ({ b, computer }) => b.routes.removeOwned(computer, ADA),
  "its owner's right withdrawn": ({ b }) => b.routes.withdrawOwned(ADA),
};

for (const [what, take] of Object.entries(ways)) {
  test(`${what} at one server is cut at the other that has its line`, { timeout: 60_000 }, async (t) => {
    const all = await two(t);
    const began = Date.now();
    await take(all);
    assert.ok(await until(() => all.driver.stopped, CUT_WITHIN_MS), "cut");
    assert.ok(Date.now() - began < CUT_WITHIN_MS);
    assert.ok([4401].includes(all.driver.stopped.code) || all.driver.stopped.status === 401, JSON.stringify(all.driver.stopped));
    assert.ok(await until(() => !all.a.hub.online(all.computer)));
  });

  test(`${what} at one server is cut on the runner that holds it for a run, relayed by the other`, { timeout: 90_000 }, async (t) => {
    const all = await two(t);
    const relay = await held(all);
    await take(all);
    assert.ok(await until(() => all.driver.stopped, CUT_WITHIN_MS), "cut");
    assert.ok(await until(() => !relay.dial.hub.online(all.computer), CUT_WITHIN_MS), "the runner has it no more");
    assert.ok(await until(async () => (await readRoute(all.store.settings, all.computer)).runner === null, CUT_WITHIN_MS), "its route is gone");
  });
}

test("a person's computer goes to its run's runner and back, whichever server its dials land on", { timeout: 90_000 }, async (t) => {
  const all = await two(t);
  all.next.to = "b";
  const relay = await held(all);
  // Several ticks of the server that never had it: its route stands.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.ok(relay.dial.hub.online(all.computer));
  assert.equal((await readRoute(all.store.settings, all.computer)).run, "run-1");
});
