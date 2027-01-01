// A paired computer where several servers share one store (AGENTRUN_SHARED_STORE, workspace/paired-presence.ts): its
// driver's dials land on either of two servers in turn, as behind one address, and each knows what the other holds. The
// servers are two attach routes, with a hub and a presence each, over one store in this process; the runner that holds
// the box for a run is a runner's own relay (dial-relay.ts).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { scratch } from "./support.mjs";
import { attachDriver, DRIVER_HELLO } from "./fixtures/attach-driver.mjs";

const { AttachHub } = await import("@parcha/agentrun-computer");
const { createAttachRoutes, denyAttach } = await import("../dist/computer-attach.js");
const { startRunnerRelay } = await import("../dist/dial-relay.js");
const { liveReachOf } = await import("../dist/live-reach.js");
const { keepPresence } = await import("../dist/runner/presence.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { PairedPresence, PRESENCE_MS, PRESENCE_PREFIX } = await import("../dist/workspace/paired-presence.js");
const { dropRoute, readRoute, replaceRoute, seeRoute, takeRoute } = await import("../dist/workspace/paired-route.js");

async function until(what, read, ms = 20_000) {
  for (const end = Date.now() + ms; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
    const value = await read();
    if (value) return value;
    if (Date.now() >= end) assert.fail(`timed out: ${what}`);
  }
}

/** What a test started, stopped last first: the store after all that reads it. */
function ends(t) {
  const stops = [];
  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
  });
  return (stop) => void stops.push(stop);
}

/** Two servers over one store, their dials sent to `next.to`, else to each in turn; `sockets` counts each one's dials.
 *  `onActions` is what the computer does with a run's input before it answers; `onPersonStop` is told each run a Stop
 *  pressed at the computer stops. */
async function pair(t, onActions, onPersonStop) {
  const after = ends(t);
  const store = await openSqliteStore({ file: join(await scratch(t), "store.sqlite") });
  after(() => store.close());
  const sealKey = randomBytes(32);
  const names = ["a", "b"];
  /** The servers' clock, `ahead` ms past this one. */
  const clock = { ahead: 0 };
  const servers = Object.fromEntries(names.map((name) => {
    const hub = new AttachHub();
    const presence = new PairedPresence(store.settings, name);
    const events = [];
    const routes = createAttachRoutes({ store, hub, runnerApart: true, presence, relay: { runners: store.runners, reach: liveReachOf({}, sealKey) }, onPersonStop, now: () => Date.now() + clock.ahead, log: (event) => void events.push(event) });
    let tick = Promise.resolve();
    const ticks = setInterval(() => void (tick = tick.then(() => routes.tick())), 50);
    let closed;
    const close = () => (closed ??= (clearInterval(ticks), tick.then(() => routes.close())));
    return [name, { hub, routes, presence, events, dials: 0, close }];
  }));
  const next = { to: undefined };
  let turn = 0;
  const http = createServer((_req, res) => void res.writeHead(404).end());
  http.on("upgrade", (req, socket, head) => {
    const server = servers[next.to ?? names[turn++ % 2]];
    server.dials += 1;
    server.socket = socket;
    server.routes.upgrade(req, socket, head, (status, words, headers) => denyAttach(socket, status, words, headers));
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = `http://127.0.0.1:${http.address().port}`;
  after(async () => {
    for (const server of Object.values(servers)) await server.close();
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  });
  const { code } = await servers.a.routes.createPairing();
  // Paired through one server, a computer is the store's: the other takes its dials.
  const { computer, token } = await servers.b.routes.pair({ code, name: "desk-1", hello: DRIVER_HELLO }, "127.0.0.1");
  const driver = attachDriver({ address, token, scale: 0.02, onActions });
  after(() => driver.stop());
  return { after, store, sealKey, address, ...servers, clock, next, computer, driver };
}

/** A runner's relay over `store`, as a runner apart has one. */
async function runnerOf({ after, store, sealKey, address }, runner) {
  const presence = keepPresence(store.runners, runner, null);
  after(() => presence.close());
  const relay = await startRunnerRelay({ store, sealKey, runner, presence, env: { AGENTRUN_PUBLIC_URL: address }, log: () => undefined });
  after(() => relay.close());
  return relay;
}

const rowOf = (store, id) => store.settings.get(PRESENCE_PREFIX + id);

test("a paired computer attached to one server is online on the other, until it goes", { timeout: 60_000 }, async (t) => {
  const { store, a, b, next, computer, driver } = await pair(t);
  assert.equal(await b.routes.elsewhere(computer), undefined, "attached nowhere");
  next.to = "a";
  driver.start();
  await until("b knows the computer is on a", async () => (await b.routes.elsewhere(computer)) === "hub");
  assert.ok(a.hub.online(computer) && !b.hub.online(computer));
  assert.equal(await a.routes.elsewhere(computer), undefined, "its own is not elsewhere");
  driver.stop();
  await until("b knows it went", async () => (await b.routes.elsewhere(computer)) === undefined);
  assert.equal(await rowOf(store, computer), undefined, "its row is gone");
});

test("a run takes a paired computer whichever server its dials land on: its route is never noted as not attached nor dropped by the server that does not hold it, on the way there, held, and back", { timeout: 120_000 }, async (t) => {
  const all = await pair(t);
  const { store, a, b, next, computer, driver } = all;
  const relay = await runnerOf(all, "runner-a");
  const mine = { runner: "runner-a", incarnation: relay.incarnation };
  const notes = [];
  let watching = true;
  const watch = (async () => {
    while (watching) {
      const route = await readRoute(store.settings, computer);
      if (route.refused !== null) notes.push(route.refused);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  })();
  next.to = "a";
  driver.start();
  await until("the computer on a", () => a.hub.online(computer));
  // Each round's dials land on the server that did not have it last.
  for (const [n, to] of ["b", "a", "b", "a"].entries()) {
    next.to = to;
    const took = await takeRoute({ settings: store.settings, runners: store.runners }, computer, { ...mine, run: `run-${n}`, until: Date.now() + 3_600_000 });
    assert.equal(took.taken, true, took.why);
    await until(`round ${n}: the runner has the computer`, () => relay.dial.hub.online(computer));
    const other = to === "a" ? b : a;
    await until(`round ${n}: the other server knows it is relayed`, async () => (await other.routes.elsewhere(computer)) === "relayed");
    // Several ticks of the server that holds nothing: the route stands.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await readRoute(store.settings, computer)).run, `run-${n}`);
    next.to = to === "a" ? "b" : "a";
    assert.equal(await dropRoute(store.settings, computer, mine), true);
    await until(`round ${n}: the computer back on a server`, () => other.hub.online(computer));
  }
  watching = false;
  await watch;
  assert.deepEqual(notes, [], "no server called it missing");
});

test("Stop pressed at a computer whose run moved to a runner reached through the other server stops that run once, a stop that fails tried again; the runner's hub knows it as stopped, and the run's route says so", { timeout: 60_000 }, async (t) => {
  const stops = [];
  const all = await pair(t, undefined, async (run, held) => {
    stops.push([run, held]);
    if (stops.length === 1) throw new Error("the store did not answer");
  });
  const { store, a, b, next, computer, driver } = all;
  const first = await runnerOf(all, "runner-a");
  const second = await runnerOf(all, "runner-b");
  next.to = "a";
  driver.start();
  const take = async (relay, runner) => assert.equal((await takeRoute({ settings: store.settings, runners: store.runners }, computer, { runner, incarnation: relay.incarnation, run: "run-1", until: Date.now() + 3_600_000 })).taken, true);
  await take(first, "runner-a");
  await until("the first runner has the computer", () => first.dial.hub.online(computer));
  next.to = "b";
  await take(second, "runner-b");
  await until("the second runner has it, through b", () => second.dial.hub.online(computer) && b.routes.relayedTo(computer) === "runner-b");
  driver.pressStop();
  await until("the run is stopped", () => stops.length === 2);
  assert.deepEqual(stops, [["run-1", true], ["run-1", true]]);
  await until("the runner's hub has it stopped", () => second.dial.hub.stopped(computer) && !second.dial.hub.online(computer));
  await until("the route says why", async () => /pressed Stop there/.test((await readRoute(store.settings, computer)).refused ?? ""));
  await until("no server has it", async () => (await a.routes.elsewhere(computer)) === undefined && b.routes.relayedTo(computer) === undefined);
  assert.equal(stops.length, 2);
});

test("Stop pressed while the run is between two runners: its first runner gone and its route dropped, the Stop still names that run, as one that no longer holds the computer; with no run it names none", { timeout: 60_000 }, async (t) => {
  const stops = [];
  const all = await pair(t, undefined, async (run, held) => void stops.push([run, held]));
  const { store, a, next, computer, driver } = all;
  next.to = "a";
  driver.start();
  await until("the computer on a", () => a.hub.online(computer));
  // The route of a runner that is not running: the box is moved for it, its dial is refused, and it comes back to the hub.
  const { seen } = await seeRoute(store.settings, computer);
  assert.equal(await replaceRoute(store.settings, computer, seen, { runner: "runner-gone", incarnation: "inc-1", run: "run-1", until: Date.now() + 3_600_000, refused: null }), true);
  await until("the route is dropped, and the computer is back on a", async () => (await readRoute(store.settings, computer)).runner === null && a.hub.online(computer));
  driver.pressStop();
  await until("the run is stopped", () => stops.length === 1);
  assert.deepEqual(stops, [["run-1", false]]);
  await until("a let it go", () => !a.hub.online(computer));

  driver.start();
  await until("the person allowed it again", () => a.hub.online(computer) && !a.hub.stopped(computer));
  driver.stop();
  await until("it quit", () => !a.hub.online(computer));
  await until("its note is gone", async () => (await store.settings.get(`paired_route:${computer}`)) === undefined);
  driver.start();
  await until("attached with no note", () => a.hub.online(computer));
  driver.pressStop();
  await until("it stopped", () => a.hub.stopped(computer));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(stops.length, 1, "no run to stop");
});

for (const [how, left] of [["quits", null], ["is stopped again", /pressed Stop there/]]) test(`a computer let in again after a Stop that ${how} before its server has read the note: ${left === null ? "the note goes" : "the new Stop's note stays"}`, { timeout: 60_000 }, async (t) => {
  const { store, a, next, computer, driver } = await pair(t, undefined, async () => undefined);
  const note = async () => (await readRoute(store.settings, computer)).refused;
  next.to = "a";
  driver.start();
  await until("the computer on a", () => a.events.includes("computer_attached"));
  const dropped = () => store.settings.put(`paired_route:${computer}`, { runner: null, incarnation: null, run: "run-1", until: Date.now() + 60_000, refused: null });
  await dropped();
  driver.pressStop();
  await until("the Stop's note", async () => /pressed Stop there/.test((await note()) ?? ""));
  await until("a let it go", () => !a.hub.online(computer));
  // The server's reads after the hello wait until the computer has gone again.
  const [asked, gone] = [Promise.withResolvers(), Promise.withResolvers()];
  t.after(() => gone.resolve());
  const seen = store.pairedComputers.seen.bind(store.pairedComputers);
  store.pairedComputers.seen = async (...row) => (asked.resolve(), await gone.promise, await seen(...row));
  const told = () => a.events.filter((event) => event === "computer_stopped_by_person").length;
  const attached = () => a.events.filter((event) => event === "computer_attached").length;
  driver.start();
  await asked.promise;
  if (left === null) driver.stop();
  else {
    await dropped();
    driver.pressStop();
    await until("the second Stop is told", () => told() === 2);
    await until("the second Stop's note", async () => left.test((await note()) ?? ""));
  }
  await until("it went", () => !a.hub.online(computer));
  gone.resolve();
  await until("its attach is done", () => attached() === 2);
  if (left === null) assert.equal(await note(), null);
  else assert.match(await note(), left);
});

for (const back of ["a", "b"]) test(`a Stop that lands only once the person has let the computer in again, on server ${back}, leaves no word of it`, { timeout: 60_000 }, async (t) => {
  const [asked, landed] = [Promise.withResolvers(), Promise.withResolvers()];
  t.after(() => landed.resolve());
  const all = await pair(t, undefined, async () => (asked.resolve(), await landed.promise));
  const { store, a, next, computer, driver } = all;
  next.to = "a";
  driver.start();
  await until("the computer on a", () => a.hub.online(computer));
  // The note a route leaves once its runner went.
  await store.settings.put(`paired_route:${computer}`, { runner: null, incarnation: null, run: "run-1", until: Date.now() + 60_000, refused: null });
  driver.pressStop();
  await asked.promise;
  await until("a let it go", () => !a.hub.online(computer));
  next.to = back;
  driver.start();
  await until("the person let it in again", async () => all[back].hub.online(computer) && !all[back].hub.stopped(computer) && (await rowOf(store, computer))?.server === back);
  landed.resolve();
  await until("the Stop is told", () => a.events.includes("computer_stopped_by_person"));
  await until("no note of it is left", async () => (await store.settings.get(`paired_route:${computer}`)) === undefined, 5_000);
  assert.ok(all[back].hub.online(computer));
});

test("a Stop pressed after the run between two runners is no longer the computer's names no run: another run took it and let it go, or the row's time was over; within it, the box dialing twice changes nothing", { timeout: 60_000 }, async (t) => {
  const stops = [];
  const { store, a, next, computer, driver } = await pair(t, undefined, async (run, held) => void stops.push([run, held]));
  next.to = "a";
  let told = 0;
  /** Starts the driver, waits for its socket on a, and presses Stop once `before` is done. */
  const pressed = async (before) => {
    driver.start();
    await until("the computer on a", () => a.hub.online(computer) && !a.hub.stopped(computer));
    await before?.();
    told += 1;
    driver.pressStop();
    await until("a let it go", () => !a.hub.online(computer) && a.hub.stopped(computer));
    await until("the Stop is told", () => a.events.filter((event) => event === "computer_stopped_by_person").length === told);
  };
  /** The note a route leaves once its runner went, naming run-1 until `until`. */
  const dropped = async (until) => {
    await store.settings.remove(`paired_route:${computer}`);
    assert.equal(await replaceRoute(store.settings, computer, undefined, { runner: null, incarnation: null, run: "run-1", until, refused: "runner runner-gone is gone" }), true);
  };

  await dropped(Date.now() + 60_000);
  await pressed();
  await until("the Stop's note", async () => /pressed Stop there/.test((await readRoute(store.settings, computer)).refused ?? ""));
  assert.deepEqual(stops, [["run-1", false]], "in the note's time, and no other run had it: run-1 is stopped");

  await dropped(Date.now() + 60_000);
  driver.start();
  await until("the row's words gone, its run kept", async () => a.hub.online(computer) && (await readRoute(store.settings, computer)).refused === null);
  assert.equal((await readRoute(store.settings, computer)).run, "run-1");
  driver.stop();
  await until("it quit", () => !a.hub.online(computer));
  await pressed();
  await until("the Stop's note", async () => /pressed Stop there/.test((await readRoute(store.settings, computer)).refused ?? ""));
  assert.deepEqual(stops, [["run-1", false], ["run-1", false]], "it dialed twice since: run-1 is stopped");

  await dropped(Date.now() + 60_000);
  await pressed(async () => {
    const mine = { runner: "runner-b", incarnation: "inc-b", run: "run-2" };
    assert.equal((await takeRoute({ settings: store.settings, runners: store.runners }, computer, { ...mine, until: Date.now() + 3_600_000 })).taken, true);
    assert.equal(await dropRoute(store.settings, computer, mine), true);
    await until("the computer on a, after any move", () => a.hub.online(computer));
  });
  assert.equal(stops.length, 2, "run-2 took it and let it go: run-1 goes on");

  await dropped(Date.now() - 1);
  await pressed();
  assert.equal(stops.length, 2, "the row's time was over: run-1 goes on");
  await dropped(Date.now() + 200);
  driver.start();
  await until("the row goes once its time is over", async () => a.hub.online(computer) && (await store.settings.get(`paired_route:${computer}`)) === undefined);
});

test("a runner gone, the computer dials back, its line drops and it dials again: a Stop then names the run within its two minutes, and none after them", { timeout: 60_000 }, async (t) => {
  const stops = [];
  const { store, a, clock, next, computer, driver } = await pair(t, undefined, async (run, held) => void stops.push([run, held]));
  next.to = "a";
  const twice = async (run) => {
    const { seen } = await seeRoute(store.settings, computer);
    assert.equal(await replaceRoute(store.settings, computer, seen, { runner: "runner-gone", incarnation: "inc-1", run, until: Date.now() + 3_600_000, refused: null }), true);
    driver.start();
    await until("first dial: the route dropped, its words gone, the run kept", async () => {
      const route = await readRoute(store.settings, computer);
      return a.hub.online(computer) && route.runner === null && route.refused === null && route.run === run;
    });
    const dials = a.dials;
    a.socket.destroy();
    await until("second dial", () => a.dials > dials && a.hub.online(computer));
    assert.equal((await readRoute(store.settings, computer)).run, run);
  };
  const press = async (nth) => {
    driver.pressStop();
    await until("the Stop is told", () => a.events.filter((event) => event === "computer_stopped_by_person").length === nth);
  };

  await twice("run-1");
  clock.ahead = 100_000;
  await press(1);
  await until("the Stop's note", async () => /pressed Stop there/.test((await readRoute(store.settings, computer)).refused ?? ""));
  assert.deepEqual(stops, [["run-1", false]], "100 s after the runner went");

  clock.ahead = 0;
  await twice("run-2");
  clock.ahead = 121_000;
  await press(2);
  assert.equal(stops.length, 1, "two minutes and a second after: run-2 goes on");
});

test("a paired computer removed through one server is closed on the other, and its driver stops", { timeout: 60_000 }, async (t) => {
  const { a, b, next, computer, driver } = await pair(t);
  next.to = "a";
  driver.start();
  await until("the computer on a", () => a.hub.online(computer));
  await b.routes.remove(computer);
  await until("a lets it go", () => !a.hub.online(computer));
  await until("its driver is told", () => driver.closes.includes(4401));
});

test("a server's stop hands its paired computers over: the others count one as on its way, not missing, and hold it once it dials", { timeout: 60_000 }, async (t) => {
  const { store, a, b, next, computer, driver } = await pair(t);
  next.to = "a";
  driver.start();
  await until("the computer on a", async () => (await b.routes.elsewhere(computer)) === "hub");
  driver.stop();
  await until("it went", () => !a.hub.online(computer));
  driver.start();
  await until("the computer on a again", async () => (await b.routes.elsewhere(computer)) === "hub");
  next.to = "b";
  await a.close();
  await until("the computer on b", () => b.hub.online(computer));
  await until("b's row", async () => (await rowOf(store, computer))?.server === "b");
});

test("a server moves a computer only once the others are told, trying again at its next tick; a dial is relayed even if they are not", { timeout: 60_000 }, async (t) => {
  const all = await pair(t);
  const { store, a, b, next, computer, driver } = all;
  const relay = await runnerOf(all, "runner-a");
  next.to = "b";
  driver.start();
  await until("the computer on b", () => b.hub.online(computer));
  let failed = 0;
  const { moving } = b.presence;
  b.presence.moving = (...args) => (++failed <= 3 ? Promise.reject(new Error("the store did not answer")) : moving.apply(b.presence, args));
  a.presence.moving = () => Promise.reject(new Error("the store did not answer"));
  // What the others read as it closes: told first, so none calls it missing.
  let toldFirst;
  const watch = setInterval(async () => { if (toldFirst === undefined && driver.closes.length) toldFirst = failed; }, 1);
  t.after(() => clearInterval(watch));
  next.to = "a";
  assert.equal((await takeRoute({ settings: store.settings, runners: store.runners }, computer, { runner: "runner-a", incarnation: relay.incarnation, run: "run-1", until: Date.now() + 3_600_000 })).taken, true);
  await until("b lets it go and a relays it", () => relay.dial.hub.online(computer) && a.routes.relayedTo(computer) === "runner-a");
  assert.equal(toldFirst, 4, "closed by the try that told them");
});

test("a dial that ends while its server tells the others is no dial: the route is noted as not attached", { timeout: 60_000 }, async (t) => {
  const all = await pair(t);
  const { store, a, b, next, computer, driver } = all;
  const relay = await runnerOf(all, "runner-a");
  // The one server left judges the route alone.
  await b.close();
  next.to = "a";
  let telling;
  let tell;
  a.presence.moving = () => new Promise((resolve) => ((telling = true), (tell = resolve)));
  assert.equal((await takeRoute({ settings: store.settings, runners: store.runners }, computer, { runner: "runner-a", incarnation: relay.incarnation, run: "run-1", until: Date.now() + 3_600_000 })).taken, true);
  driver.start();
  await until("its dial is being told", () => telling);
  driver.stop();
  const ended = once(a.socket, "close");
  a.socket.destroy();
  await ended;
  tell();
  await until("a note put back to none", async () => {
    const { seen, route } = await seeRoute(store.settings, computer);
    return replaceRoute(store.settings, computer, seen, { ...route, refused: null });
  });
  await until("the route noted", async () => /not attached/.test((await readRoute(store.settings, computer)).refused ?? ""), 5_000);
});

test("a server that goes away while a run acts on its paired computer: the action fails as gone and is never sent again, and the run goes on through the other server", { timeout: 60_000 }, async (t) => {
  let finish;
  const all = await pair(t, () => new Promise((resolve) => (finish = resolve)));
  const { store, a, b, next, computer, driver } = all;
  const relay = await runnerOf(all, "runner-a");
  const sent = (text) => driver.calls.filter((call) => call.method === "input.actions" && call.params.actions[0].text === text).length;
  const typing = (text) => run.client.call("input.actions", { actions: [{ type: "text", text }] });
  next.to = "a";
  driver.start();
  assert.equal((await takeRoute({ settings: store.settings, runners: store.runners }, computer, { runner: "runner-a", incarnation: relay.incarnation, run: "run-1", until: Date.now() + 3_600_000 })).taken, true);
  await until("a relays the computer to the run's runner", () => relay.dial.hub.online(computer) && a.routes.relayedTo(computer) === "runner-a");
  const run = relay.dial.hub.connection(computer);

  const acting = typing("pay the invoice");
  await until("the computer has the action in hand", () => sent("pay the invoice") === 1);
  next.to = "b";
  a.socket.destroy();
  assert.equal((await acting).error?.code, "gone", "the run is told, not left to guess");
  finish();

  await until("b relays it to the same runner", () => relay.dial.hub.online(computer) && b.routes.relayedTo(computer) === "runner-a");
  // What the run saw before the drop may be out of date, so its next call is refused before it is sent.
  assert.equal((await typing("look first")).error?.code, "gone");
  assert.equal(sent("look first"), 0);
  const after = typing("go on");
  await until("the computer has the next action", () => sent("go on") === 1);
  finish();
  assert.equal((await after).ok, true);
  assert.equal(sent("pay the invoice"), 1, "done once");
});

test("PairedPresence: a row counts until its end, is renewed by its server alone, and a newer socket elsewhere wins it", async (t) => {
  const store = await openSqliteStore({ file: join(await scratch(t), "store.sqlite") });
  t.after(() => store.close());
  let now = 1_000_000;
  const [a, b] = ["a", "b"].map((name) => new PairedPresence(store.settings, name, () => now));
  await a.attached("cmp-1", false, () => true);
  assert.deepEqual([...(await b.allElsewhere()).keys()], ["cmp-1"]);
  // A server that died renews nothing: its row ends by itself, and another sweeps it.
  now += PRESENCE_MS;
  assert.equal(await b.elsewhere("cmp-1"), undefined);
  await b.allElsewhere();
  assert.equal(await rowOf(store, "cmp-1"), undefined);
  // One that was only slow writes its row again.
  assert.deepEqual(await a.renew(), []);
  assert.equal((await b.elsewhere("cmp-1"))?.server, "a");
  // The computer dials b while a still has its old socket: a's next renewal says so, and a's close leaves b's row.
  await b.attached("cmp-1", true, () => true);
  now += PRESENCE_MS / 2;
  assert.deepEqual(await a.renew(), ["cmp-1"]);
  await a.gone("cmp-1");
  assert.equal((await a.elsewhere("cmp-1"))?.server, "b");
  // A socket that closed before its word was written writes none; a move's row outlives the close it makes.
  await a.attached("cmp-2", false, () => false);
  assert.equal(await rowOf(store, "cmp-2"), undefined);
  // One whose write failed is written by the next renewal.
  const put = store.settings.put;
  store.settings.put = () => Promise.reject(new Error("the store did not answer"));
  await assert.rejects(a.attached("cmp-4", false, () => true));
  store.settings.put = put;
  now += PRESENCE_MS / 2;
  await a.renew();
  assert.equal((await b.elsewhere("cmp-4"))?.state, "attached");
  // Nor is a server's own word that the computer was on its way a newer connection's.
  await a.moving("cmp-5", 60_000);
  store.settings.put = () => Promise.reject(new Error("the store did not answer"));
  await assert.rejects(a.attached("cmp-5", true, () => true));
  store.settings.put = put;
  now += PRESENCE_MS / 2;
  assert.deepEqual(await a.renew(), []);
  assert.deepEqual([(await b.elsewhere("cmp-5"))?.state, (await b.elsewhere("cmp-5"))?.relayed], ["attached", true]);
  await a.attached("cmp-3", false, () => true);
  await a.moving("cmp-3", 5_000);
  await a.gone("cmp-3");
  assert.equal((await b.elsewhere("cmp-3"))?.state, "moving");
});
