// The runner API's custody matrix (its key, its claim tokens and the caps): every route, read from the router's own table so a route
// added without its row here fails this file, is called with no runner key, a key the server does not hold, and, on a
// route of one run, with the runner key alone, another run's claim token, a stale epoch, a lapsed lease and a released
// claim. Each is refused, and the right call passes. A source outside AGENTRUN_RUNNER_HOSTS is refused before its key is
// read, a runner past the claim cap or a key past the live cap is refused and counted, and a runner that pins another key
// sends nothing. On SQLite, and on Postgres with AGENTRUN_TEST_PG_URL (npm run test:pg).
import assert from "node:assert/strict";
import { test } from "node:test";
import { fetch } from "undici";
import { apiOver, runnerKey, tlsPair } from "./runner-api-support.mjs";
import { queue, stores } from "./runner-support.mjs";

const { runnerRoutes } = await import("../dist/runner-api/routes.js");
const { runnerSourcesOf } = await import("../dist/runner-api/auth.js");
const { pinnedAgent, PinMismatch } = await import("../dist/runner-api/tls.js");
const { RUNNER_STALE_MS } = await import("../dist/store/store.js");

let made = 0;
/** A run queued on `server` and claimed through the API by `runner`: its claim and its token. */
async function claimed(server, call, runner = "runner-1") {
  const id = `run-${++made}`;
  await queue(server, id);
  const answer = await call("POST", "/v2/runner/claims:wait", { runner, body: { free: 1, except: [] } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const one = answer.body.claims.find((each) => each.claim.runId === id);
  assert.ok(one, `the API claimed ${id}: ${JSON.stringify(answer.body)}`);
  return { ...one.claim, token: one.token };
}

/** Each route's passing call, by "METHOD path" as the router lists it. A route with no row here fails the matrix. */
const PASSES = {
  "POST /v2/runner/hello": { body: {}, ok: (body) => typeof body.store?.kind === "string" && body.leaseMs > 0 },
  "POST /v2/runner/presence:put": { body: { row: { runner: "runner-1", incarnation: "inc-1", refused: null, slots: 2 } }, ok: (body) => body.put === true },
  "POST /v2/runner/presence:renew": { body: { incarnation: "inc-1" }, ok: (body) => typeof body.renewed === "boolean" },
  "POST /v2/runner/presence:remove": { body: { incarnation: "inc-1" }, ok: () => true },
  "POST /v2/runner/claims:wait": { queue: true, body: { free: 1 }, ok: (body) => body.claims.length === 1 && typeof body.claims[0].token === "string" },
  "POST /v2/runner/claims:held": { body: {}, ok: (body) => Array.isArray(body.claims) },
  "POST /v2/runner/claims:renew": { renew: true, ok: (body) => body.claims.length === 1 && body.claims[0].fenced !== true },
  "POST /v2/runner/claims/{run}:release": { body: {}, ok: () => true },
  "POST /v2/runner/claims:commands": { commandsOf: true, ok: (body) => Array.isArray(body.fenced) && body.fenced.length === 0 && typeof body.commands === "object" },
  "POST /v2/runner/claims/{run}/commands": { body: { after: 0 }, ok: (body) => Array.isArray(body.commands) },
  "POST /v2/runner/claims/{run}/commands/{id}:take": { command: true, body: {}, ok: () => true },
  "POST /v2/runner/claims/{run}/commands/{id}:retry": { command: true, body: {}, ok: (body) => body.tries === 1 },
};

/** A route's path for `runId`, and for a command route the command row `commandId`. */
const pathOf = (route, runId, commandId = 1) => route.path.replace("{run}", runId).replace("{id}", String(commandId));

/** A steer written for each run, so each run has a command row of its own: the rows a command route takes or retries. */
const steered = (server, runId) => server.command(runId, { kind: "steer", body: { content: "Go on." } });

test("every route of the runner API refuses a call with no runner key or one it does not hold, a claim route refuses the runner key alone, another run's token, a stale epoch, a lapsed lease and a released claim, and each passes with the right one", { timeout: 120_000 }, async (t) => {
  const { server, clock } = await stores({ runners: 0 });
  const leaseMs = 30_000;
  const { call } = await apiOver(t, server, { leaseMs });
  // The router's own table: what the server serves, listed by the code that serves it.
  const { routes, close } = runnerRoutes({ store: server, caps: { maxClaims: 1, maxLive: 1 }, leaseMs, log: () => {}, schema: { kind: "sqlite", known: 0 } });
  close();
  const listed = routes.map((route) => `${route.method} ${route.path}`);
  assert.deepEqual(listed.filter((name) => !(name in PASSES)), [], "a route with no row in this matrix: add its passing call and its refusals here");
  assert.deepEqual(Object.keys(PASSES).filter((name) => !listed.includes(name)), [], "a row for a route the router no longer lists");
  for (const route of routes) {
    const name = `${route.method} ${route.path}`;
    const row = PASSES[name];
    await t.test(name, async () => {
      if (route.scope === "runner") {
        for (const key of [null, runnerKey()]) {
          const refused = await call(route.method, route.path, { key, body: row.body ?? {} });
          assert.equal(refused.status, 401, `${name} with ${key === null ? "no runner key" : "a key the server does not hold"}: ${JSON.stringify(refused.body)}`);
        }
        if (row.queue) await queue(server, `run-${++made}`);
        let body = row.body;
        if (row.commandsOf) {
          const claim = await claimed(server, call);
          const other = await claimed(server, call);
          await steered(server, claim.runId);
          // Another run's token in the right run's place is fenced, and none of its rows is read.
          const crossed = await call("POST", route.path, { body: { claims: [{ runId: claim.runId, epoch: claim.epoch, token: other.token, after: 0 }] } });
          assert.equal(crossed.status, 200);
          assert.deepEqual([crossed.body.fenced, crossed.body.commands], [[claim.runId], {}], `claims:commands with another run's token: ${JSON.stringify(crossed.body)}`);
          body = { claims: [{ runId: claim.runId, epoch: claim.epoch, token: claim.token, after: 0 }] };
        }
        if (row.renew) {
          const claim = await claimed(server, call);
          // Another run's token in the right run's place is fenced, never renewed.
          const other = await claimed(server, call);
          const crossed = await call("POST", route.path, { body: { claims: [{ runId: claim.runId, epoch: claim.epoch, token: other.token }] } });
          assert.equal(crossed.status, 200);
          assert.equal(crossed.body.claims[0].fenced, true, `claims:renew with another run's token: ${JSON.stringify(crossed.body)}`);
          body = { claims: [{ runId: claim.runId, epoch: claim.epoch, token: claim.token }] };
        }
        const passed = await call(route.method, route.path, { body });
        assert.equal(passed.status, 200, `${name}: ${JSON.stringify(passed.body)}`);
        assert.ok(row.ok(passed.body), `${name} answered ${JSON.stringify(passed.body)}`);
        return;
      }
      // A route of one run: each wrong proof refused, on a claim of its own each time.
      const target = await claimed(server, call);
      const command = row.command ? await steered(server, target.runId) : undefined;
      for (const key of [null, runnerKey()]) {
        const refused = await call(route.method, pathOf(route, target.runId), { key, token: target.token, epoch: target.epoch, body: row.body });
        assert.equal(refused.status, 401, `${name} with ${key === null ? "no runner key" : "a key the server does not hold"}`);
      }
      const keyOnly = await call(route.method, pathOf(route, target.runId), { body: row.body });
      assert.equal(keyOnly.status, 401, `${name} with the runner key alone: ${JSON.stringify(keyOnly.body)}`);
      const other = await claimed(server, call);
      const crossed = await call(route.method, pathOf(route, target.runId), { token: other.token, epoch: target.epoch, body: row.body });
      assert.equal(crossed.status, 409, `${name} with another run's token: ${JSON.stringify(crossed.body)}`);
      const otherRunner = await call(route.method, pathOf(route, target.runId), { runner: "runner-2", token: target.token, epoch: target.epoch, body: row.body });
      assert.equal(otherRunner.status, 409, `${name} named by another runner: ${JSON.stringify(otherRunner.body)}`);
      // A stale epoch: the run released and claimed again through the API, its new token sent with the old epoch, and
      // the old token with the new one.
      const stale = await claimed(server, call);
      await server.release({ ...stale, until: 0, from: "running" });
      const answer = await call("POST", "/v2/runner/claims:wait", { body: { free: 1 } });
      const again = answer.body.claims.find((each) => each.claim.runId === stale.runId);
      assert.ok(again && again.claim.epoch > stale.epoch, `the run was claimed again at a later epoch: ${JSON.stringify(answer.body)}`);
      for (const [token, epoch, what] of [[again.token, stale.epoch, "the current token at the old epoch"], [stale.token, again.claim.epoch, "the old token at the current epoch"], [stale.token, stale.epoch, "the old token at the old epoch"]]) {
        const refused = await call(route.method, pathOf(route, stale.runId), { token, epoch, body: row.body });
        assert.equal(refused.status, 409, `${name} with ${what}: ${JSON.stringify(refused.body)}`);
      }
      // A lapsed lease: the store's clock past the claim's until.
      const lapsing = await claimed(server, call);
      clock.skewMs += leaseMs + 1_000;
      try {
        const lapsed = await call(route.method, pathOf(route, lapsing.runId), { token: lapsing.token, epoch: lapsing.epoch, body: row.body });
        assert.equal(lapsed.status, 409, `${name} past the lease: ${JSON.stringify(lapsed.body)}`);
      } finally {
        clock.skewMs -= leaseMs + 1_000;
      }
      // A released claim: given back through the API, then called again with its token.
      const released = await claimed(server, call);
      // Parked, so it is no later claim's: each case here claims the run it just queued.
      assert.equal((await call("POST", `/v2/runner/claims/${released.runId}:release`, { token: released.token, epoch: released.epoch, body: { state: "parked" } })).status, 200);
      const after = await call(route.method, pathOf(route, released.runId), { token: released.token, epoch: released.epoch, body: row.body });
      assert.equal(after.status, 409, `${name} after its claim's release: ${JSON.stringify(after.body)}`);
      // And the right call passes.
      const passed = await call(route.method, pathOf(route, target.runId, command?.id), { token: target.token, epoch: target.epoch, body: row.body });
      assert.equal(passed.status, 200, `${name} with its own claim's token: ${JSON.stringify(passed.body)}`);
      assert.ok(row.ok(passed.body), `${name} answered ${JSON.stringify(passed.body)}`);
    });
  }
});

test("a release through the API gives the run back: no runner, the epoch moved, and the token no longer holds anything", async (t) => {
  const { server } = await stores({ runners: 0 });
  const { call } = await apiOver(t, server);
  const claim = await claimed(server, call);
  assert.equal((await server.runs.get(claim.runId)).runner, "runner-1");
  assert.equal((await call("POST", `/v2/runner/claims/${claim.runId}:release`, { token: claim.token, epoch: claim.epoch, body: { state: "parked" } })).status, 200);
  const row = await server.runs.get(claim.runId);
  assert.deepEqual([row.runner, row.state, row.epoch > claim.epoch], [null, "parked", true]);
  const renewed = await call("POST", "/v2/runner/claims:renew", { body: { claims: [{ runId: claim.runId, epoch: claim.epoch, token: claim.token }] } });
  assert.equal(renewed.body.claims[0].fenced, true, "a released claim's token renews nothing");
});

test("a source outside AGENTRUN_RUNNER_HOSTS is refused before its runner key is read, on every route; the refusal is counted", async (t) => {
  const { server } = await stores({ runners: 0 });
  const { call, api } = await apiOver(t, server, { hosts: "10.200.0.0/16,runners.invalid" });
  const { routes, close } = runnerRoutes({ store: server, caps: { maxClaims: 1, maxLive: 1 }, leaseMs: 30_000, log: () => {}, schema: { kind: "sqlite", known: 0 } });
  close();
  for (const route of routes) {
    const refused = await call(route.method, route.path.replace("{run}", "run-x"), { body: {} });
    assert.equal(refused.status, 403, `${route.method} ${route.path} from loopback: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error.code, "source");
  }
  assert.equal(api.refusals.get("source"), routes.length);
  assert.equal(api.refusals.get("runner_key"), undefined, "no key was read");
});

test("the runners' hosts take IPv4 addresses, IPv4 blocks and host names (resolved), and IPv4 sources mapped into IPv6; nothing else", async () => {
  const sources = runnerSourcesOf("10.1.2.3, 10.20.0.0/16, runner.internal.test", "AGENTRUN_RUNNER_HOSTS", async (host) => (host === "runner.internal.test" ? ["192.168.7.9"] : []));
  const allowed = [];
  for (const source of ["10.1.2.3", "::ffff:10.1.2.3", "10.20.255.1", "192.168.7.9", "10.1.2.4", "10.21.0.1", "127.0.0.1", "::1", "fe80::1", undefined]) {
    if (await sources.allows(source)) allowed.push(source);
  }
  assert.deepEqual(allowed, ["10.1.2.3", "::ffff:10.1.2.3", "10.20.255.1", "192.168.7.9"]);
  assert.throws(() => runnerSourcesOf("", "AGENTRUN_RUNNER_HOSTS"), /names no runner host/);
  assert.throws(() => runnerSourcesOf("0.0.0.0/0", "AGENTRUN_RUNNER_HOSTS"), /names no runner host/, "a block wider than a /8 is no runners' network");
});

test("the claim cap: a runner holding AGENTRUN_RUNNER_MAX_CLAIMS claims is handed no more, whatever room it says it has; the live cap: a key keeps AGENTRUN_RUNNER_MAX_LIVE runners, and the next one's hello is refused; both counted", async (t) => {
  const { server } = await stores({ runners: 0 });
  const { call, api } = await apiOver(t, server, { caps: { maxClaims: 2, maxLive: 1 } });
  for (let i = 0; i < 3; i++) await queue(server, `capped-${i}`);
  const first = await call("POST", "/v2/runner/claims:wait", { body: { free: 5 } });
  assert.equal(first.status, 200);
  assert.equal(first.body.claims.length, 2, "at most the cap, though it asked for 5");
  const more = await call("POST", "/v2/runner/claims:wait", { body: { free: 1 } });
  assert.equal(more.status, 429, JSON.stringify(more.body));
  assert.equal(more.body.error.code, "claim_cap");
  assert.equal((await server.runs.get("capped-2")).state, "queued", "the third run stays for another runner");
  assert.equal(api.refusals.get("claim_cap"), 1);
  const second = await call("POST", "/v2/runner/hello", { runner: "runner-2" });
  assert.equal(second.status, 429, JSON.stringify(second.body));
  assert.equal(second.body.error.code, "live_cap");
  assert.equal(api.refusals.get("live_cap"), 1);
  // A runner that says it left while it still holds runs keeps its slot: no room for another beside it.
  assert.equal((await call("POST", "/v2/runner/presence:remove", { body: { incarnation: "gone" } })).status, 200);
  assert.equal((await call("POST", "/v2/runner/hello", { runner: "runner-2" })).status, 429, "its claims still held");
  // Once its runs are given back, its leaving makes room.
  for (const one of first.body.claims) assert.equal((await call("POST", `/v2/runner/claims/${one.claim.runId}:release`, { token: one.token, epoch: one.claim.epoch, body: { state: "parked" } })).status, 200);
  assert.equal((await call("POST", "/v2/runner/presence:remove", { body: { incarnation: "gone" } })).status, 200);
  assert.equal((await call("POST", "/v2/runner/hello", { runner: "runner-2" })).status, 200);
  // Two waits at once for one runner never claim past its cap between them.
  await queue(server, "capped-3");
  await queue(server, "capped-4");
  const both = await Promise.all([call("POST", "/v2/runner/claims:wait", { runner: "runner-2", body: { free: 2 } }), call("POST", "/v2/runner/claims:wait", { runner: "runner-2", body: { free: 2 } })]);
  const won = both.flatMap((one) => (one.status === 200 ? one.body.claims : []));
  assert.equal(won.length, 2, `at most the cap between two waits at once: ${JSON.stringify(both.map((one) => one.status))}`);
});

test("the live cap holds while a runner holds claims: a runner unheard past RUNNER_STALE_MS keeps its slot until its claims are given back or lapse, so a key never gathers more runners' claims by changing names", async (t) => {
  const { server, clock } = await stores({ runners: 0 });
  const leaseMs = 600_000;
  let heardAt = Date.now();
  const { call } = await apiOver(t, server, { caps: { maxClaims: 1, maxLive: 1 }, leaseMs, now: () => heardAt });
  const silent = RUNNER_STALE_MS + 1_000;
  const a = await claimed(server, call, "runner-a");
  // runner-a goes quiet past the stale mark while its claim's lease runs on: its slot is still taken.
  heardAt += silent;
  const refused = await call("POST", "/v2/runner/hello", { runner: "runner-b" });
  assert.equal(refused.status, 429, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "live_cap");
  // Its claim lapses on the store's clock: the slot is free, and runner-b takes it.
  clock.skewMs += leaseMs + 1_000;
  t.after(() => void (clock.skewMs -= leaseMs + 1_000));
  assert.deepEqual((await server.runs.claimsOf("runner-a")).map((one) => one.runId), [], `${a.runId}'s lease lapsed`);
  assert.equal((await call("POST", "/v2/runner/hello", { runner: "runner-b" })).status, 200);
  // runner-b claims (runner-a's lapsed run comes first) and goes quiet; once it gives its run back, a third runner takes
  // its place.
  const took = await call("POST", "/v2/runner/claims:wait", { runner: "runner-b", body: { free: 1 } });
  assert.deepEqual(took.body.claims.map((one) => one.claim.runId), [a.runId], JSON.stringify(took.body));
  const b = { ...took.body.claims[0].claim, token: took.body.claims[0].token };
  heardAt += silent;
  assert.equal((await call("POST", "/v2/runner/hello", { runner: "runner-c" })).status, 429, "runner-b still holds its run");
  assert.equal((await call("POST", `/v2/runner/claims/${b.runId}:release`, { runner: "runner-b", token: b.token, epoch: b.epoch, body: { state: "parked" } })).status, 200);
  assert.equal((await call("POST", "/v2/runner/hello", { runner: "runner-c" })).status, 200);
});

test("the live cap holds across a restart: for one lease after the API starts, a runner that holds claims and has not been heard since takes a slot, so a new name never gets it while those claims and tokens run on", async (t) => {
  const { server, clock } = await stores({ runners: 0 });
  const leaseMs = 600_000;
  const keys = [runnerKey()];
  const before = await apiOver(t, server, { keys, caps: { maxClaims: 1, maxLive: 1 }, leaseMs });
  const a = await claimed(server, before.call, "runner-a");
  await before.api.close();
  // A new process over the same store: it has heard no runner, while runner-a's claim and token are still good.
  let heardAt = Date.now();
  const after = await apiOver(t, server, { keys, caps: { maxClaims: 1, maxLive: 1 }, leaseMs, now: () => heardAt });
  const refused = await after.call("POST", "/v2/runner/hello", { runner: "runner-b" });
  assert.equal(refused.status, 429, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "live_cap");
  // runner-a takes its slot back, and renews with the token it was handed before the restart.
  assert.equal((await after.call("POST", "/v2/runner/hello", { runner: "runner-a" })).status, 200);
  const renewed = await after.call("POST", "/v2/runner/claims:renew", { runner: "runner-a", body: { claims: [{ runId: a.runId, epoch: a.epoch, token: a.token }] } });
  assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
  assert.equal((await after.call("POST", "/v2/runner/hello", { runner: "runner-b" })).status, 429, "runner-a is counted under its key now");
  // Past one lease, a holder nobody heard no longer counts: its claim lapsed, or it renewed here and is counted already.
  const restarted = await apiOver(t, server, { keys, caps: { maxClaims: 1, maxLive: 1 }, leaseMs, now: () => heardAt });
  assert.equal((await restarted.call("POST", "/v2/runner/hello", { runner: "runner-c" })).status, 429, "within the lease, runner-a's claim holds the slot");
  heardAt += leaseMs + 1_000;
  clock.skewMs += leaseMs + 1_000;
  t.after(() => void (clock.skewMs -= leaseMs + 1_000));
  assert.equal((await restarted.call("POST", "/v2/runner/hello", { runner: "runner-c" })).status, 200);
});

test("the live cap holds across a long claims:wait: a wait whose runner lost its slot meanwhile claims nothing, and the run stays queued", async (t) => {
  const { server } = await stores({ runners: 0 });
  let heardAt = Date.now();
  const { call } = await apiOver(t, server, { caps: { maxClaims: 1, maxLive: 1 }, now: () => heardAt, waitMaxMs: 10_000 });
  // runner-a waits with nothing to claim, then goes quiet past the stale mark holding no claim: runner-b takes the slot.
  const waiting = call("POST", "/v2/runner/claims:wait", { runner: "runner-a", body: { free: 1, waitMs: 10_000 } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  heardAt += RUNNER_STALE_MS + 1_000;
  assert.equal((await call("POST", "/v2/runner/hello", { runner: "runner-b" })).status, 200);
  // A run queued now wakes runner-a's wait, which is refused before it claims.
  await queue(server, "long-wait");
  const answer = await waiting;
  assert.equal(answer.status, 429, JSON.stringify(answer.body));
  assert.equal(answer.body.error.code, "live_cap");
  assert.equal((await server.runs.get("long-wait")).state, "queued", "the run stays for runner-b");
});

test("the claim cap holds a revival too: a runner that let a claim lapse, claimed another in its place and then revives the first is answered fenced for it; with room again, the revival renews it", async (t) => {
  const { server, clock } = await stores({ runners: 0 });
  const leaseMs = 30_000;
  const { call } = await apiOver(t, server, { caps: { maxClaims: 1, maxLive: 1 }, leaseMs });
  await queue(server, "revive-a");
  await queue(server, "revive-b");
  const first = await call("POST", "/v2/runner/claims:wait", { body: { free: 1 } });
  assert.equal(first.body.claims.length, 1, JSON.stringify(first.body));
  const a = first.body.claims[0];
  // A's lease lapses on the store's clock: it no longer counts against the cap, so the runner may claim another.
  clock.skewMs += leaseMs + 1_000;
  t.after(() => void (clock.skewMs -= leaseMs + 1_000));
  const second = await call("POST", "/v2/runner/claims:wait", { body: { free: 1, except: [a.claim.runId] } });
  assert.equal(second.body.claims.length, 1, JSON.stringify(second.body));
  const b = second.body.claims[0];
  const revive = () => call("POST", "/v2/runner/claims:renew", { body: { revive: true, claims: [{ runId: a.claim.runId, epoch: a.claim.epoch, token: a.token }] } });
  const past = await revive();
  assert.equal(past.status, 200, JSON.stringify(past.body));
  assert.deepEqual(past.body.claims, [{ runId: a.claim.runId, epoch: a.claim.epoch, fenced: true }], "the revival would hold two claims under a cap of one");
  assert.deepEqual((await call("POST", "/v2/runner/claims:held")).body.claims.map((one) => one.runId), [b.claim.runId]);
  // B given back: the cap has room, and the same revival renews A.
  assert.equal((await call("POST", `/v2/runner/claims/${b.claim.runId}:release`, { token: b.token, epoch: b.claim.epoch, body: { state: "parked" } })).status, 200);
  const within = await revive();
  assert.equal(within.body.claims[0].fenced, undefined, JSON.stringify(within.body));
  assert.ok(within.body.claims[0].until > 0);
});

test("a runner that pins another key than the server's sends nothing: the connection is refused at its handshake", async (t) => {
  const { server } = await stores({ runners: 0 });
  const { url, api, keys } = await apiOver(t, server);
  const other = tlsPair(t);
  const agent = pinnedAgent(other.pin);
  t.after(() => agent.close());
  await assert.rejects(fetch(`${url}/v2/runner/hello`, { method: "POST", headers: { authorization: `Bearer ${keys[0]}`, "agentrun-runner": "runner-1" }, body: "{}", dispatcher: agent }), (error) => {
    const cause = error.cause ?? error;
    assert.ok(cause instanceof PinMismatch, String(cause));
    return true;
  });
  assert.equal(api.refusals.size, 0, "no request reached the API");
});
