// The runner API's custody matrix (design T2, T11 and the caps): every route, read from the router's own table so a route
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
import { archilOn } from "./runner-api-proxies-support.mjs";
import { createServer } from "node:http";

const { runnerRoutes } = await import("../dist/runner-api/routes.js");
const { runnerSourcesOf } = await import("../dist/runner-api/auth.js");
const { pinnedAgent, PinMismatch } = await import("../dist/runner-api/tls.js");
const { sealMcpCredential } = await import("../dist/store/index.js");
const { encodeWire } = await import("../dist/runner-api/wire.js");

let made = 0;
/** Every run this file made but `id`: what a claim of `id` alone leaves out. */
const othersThan = (id) => Array.from({ length: made }, (_, i) => `run-${i + 1}`).filter((one) => one !== id);
/** A launch the server's opener reads (run-launch.ts readLaunchBody). */
const LAUNCH = { body: { input: { content: "Hello." }, place: { mode: "runner" }, title: "Hello." } };
/** A run queued on `server` (`launched`: with a launch record) and claimed through the API by `runner`: its claim and its
 *  token. */
async function claimed(server, call, runner = "runner-1", launched = false) {
  const id = `run-${++made}`;
  // A run of the agent granted the MCP server (mcpAgent), launched.
  if (launched === "mcp") await server.runs.create({ id, agentId: "agent-mcp", revisionId: "rev-mcp" }, LAUNCH);
  else if (launched) await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, LAUNCH);
  else await queue(server, id);
  const answer = await call("POST", "/v2/runner/claims:wait", { runner, body: { free: 1, except: othersThan(id) } });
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
  "POST /v2/runner/claims:watch": { watch: true, ok: (body) => Array.isArray(body.woken) && body.fenced.length === 0 },
  "POST /v2/runner/claims/{run}/store/{call}": { call: "runs.get", runArgs: true, ok: (body) => body.answer?.id !== undefined },
  "POST /v2/runner/claims/{run}/journal:commit": { body: { staged: [], batches: [] }, ok: (body) => body.result !== undefined },
  "POST /v2/runner/claims/{run}/journal:mintId": { body: {}, ok: (body) => typeof body.id === "number" },
  "POST /v2/runner/claims/{run}/journal:read": { body: { method: "scanConversations", args: [{}, 1, { $: "u" }] }, ok: (body) => Array.isArray(body.answer?.items) },
  "POST /v2/runner/claims/{run}/journal:close": { body: {}, ok: () => true },
  "POST /v2/runner/claims/{run}/envelope": { launched: true, body: {}, ok: (body) => typeof body.envelope?.keyed === "boolean" },
  "POST /v2/runner/claims/{run}/held/{call}": { launched: true, call: "runZone", body: { args: [] }, ok: (body) => typeof body.answer === "string" },
  // The Archil proxy (archil.ts): the claim's own disk, the agent's, over the fakes archilOn sets up.
  "POST /v2/runner/claims/{run}/archil:open": { launched: true, body: {}, ok: (body) => /^dsk-/.test(body.archil?.disk ?? "") },
  "POST /v2/runner/claims/{run}/archil/{call}": { launched: true, call: "listPage", diskArgs: ["", { recursive: false }], ok: (body) => Array.isArray(body.answer?.objects) },
  "POST /v2/runner/claims/{run}/archil:stage": { launched: true, body: { upload: "custody-upload-1", bytes: encodeWire(Buffer.from("x")) }, ok: (body) => body.size === 1 },
  "POST /v2/runner/claims/{run}/archil:unstage": { launched: true, body: { upload: "custody-upload-1" }, ok: () => true },
  "POST /v2/runner/claims/{run}/archil:mount": { launched: true, body: {}, ok: (body) => typeof body.token === "string" },
  "POST /v2/runner/claims/{run}/archil:revoke": { launched: true, body: {}, ok: () => true },
  "POST /v2/runner/claims/{run}/archil:inherit": { launched: true, body: {}, ok: () => true },
  "POST /v2/runner/claims/{run}/census": { launched: true, body: {}, ok: (body) => "census" in body },
  // The MCP proxy (mcp-proxy.ts): a run of the agent granted the plain upstream mcpUpstream serves.
  "POST /v2/runner/claims/{run}/mcp:open": { launched: "mcp", body: {}, ok: (body) => typeof body.mcp?.servers?.plain?.url === "string" },
  "POST /v2/runner/claims/{run}/mcp:check": { launched: "mcp", body: { server: "plain" }, ok: (body) => typeof body.mcp?.servers?.plain?.url === "string" },
  "POST /v2/runner/claims/{run}/mcp:fresh": { launched: "mcp", body: {}, ok: (body) => typeof body.mcp?.servers?.plain?.url === "string" },
  "POST /v2/runner/claims/{run}/mcp/{call}": { launched: "mcp", call: "plain", body: { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }, ok: (body) => body.result?.answered === true },
};

/** A plain MCP upstream on loopback, saved as the server `plain` with a header credential, and an agent granted its one
 *  tool (agent-mcp, rev-mcp): every POST is answered 200 with a JSON-RPC result, only when it bears the credential. */
async function mcpUpstream(t, server, sealKey) {
  const credential = "not-a-secret-custody-plain-bearer";
  const upstream = createServer(async (req, res) => {
    for await (const _ of req);
    const ok = req.headers.authorization === `Bearer ${credential}`;
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify(ok ? { jsonrpc: "2.0", id: 1, result: { answered: true } } : { error: "no credential" }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const url = `http://127.0.0.1:${upstream.address().port}/mcp`;
  await server.mcp.put({ name: "plain", url, auth: "headers", tools: [{ name: "echo", input_schema: { type: "object" } }], sealed: sealMcpCredential(sealKey, "plain", { type: "headers", headers: { Authorization: `Bearer ${credential}` } }, url) });
  await server.agents.create({ id: "agent-mcp", name: "Agent MCP" }, { id: "rev-mcp", kind: "agentic", body: { instructions: "Answer.", tools: ["mcp:plain/echo"] }, mcpPin: { plain: { url, tools: [{ name: "echo", inputSchema: { type: "object" } }] } } });
}

/** A route's path for `runId`, for a command route the command row `commandId`, and for the store route its row's call. */
const pathOf = (route, runId, commandId = 1) => route.path.replace("{run}", runId).replace("{id}", String(commandId)).replace("{call}", PASSES[`${route.method} ${route.path}`]?.call ?? "");

/** A steer written for each run, so each run has a command row of its own: the rows a command route takes or retries. */
const steered = (server, runId) => server.command(runId, { kind: "steer", body: { content: "Go on." } });

test("every route of the runner API refuses a call with no runner key or one it does not hold, a claim route refuses the runner key alone, another run's token, a stale epoch, a lapsed lease and a released claim, and each passes with the right one", { timeout: 120_000 }, async (t) => {
  const { server, clock } = await stores({ runners: 0 });
  const leaseMs = 30_000;
  // The proxies' rows pass over fakes: Archil's control plane and disks (archilOn), a plain MCP upstream (mcpUpstream).
  const archil = await archilOn(t, server);
  await mcpUpstream(t, server, archil.opens.sealKey);
  const { call } = await apiOver(t, server, { leaseMs, opens: archil.opens, proxies: { ...archil.proxies, mcp: { loopback: true } } });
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
        if (row.watch) {
          const claim = await claimed(server, call);
          const other = await claimed(server, call);
          const crossed = await call("POST", route.path, { body: { claims: [{ runId: claim.runId, epoch: claim.epoch, token: other.token }], waitMs: 0 } });
          assert.deepEqual(crossed.body.fenced, [claim.runId], `claims:watch with another run's token: ${JSON.stringify(crossed.body)}`);
          // A steer written while the watch waits wakes it with the run.
          const watching = call("POST", route.path, { body: { claims: [{ runId: claim.runId, epoch: claim.epoch, token: claim.token }], waitMs: 5_000 } });
          await new Promise((resolve) => setTimeout(resolve, 100));
          await steered(server, claim.runId);
          const woke = await watching;
          assert.deepEqual(woke.body.woken, [claim.runId], JSON.stringify(woke.body));
          body = { claims: [{ runId: claim.runId, epoch: claim.epoch, token: claim.token }], waitMs: 0 };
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
      const target = await claimed(server, call, "runner-1", row.launched ?? false);
      const command = row.command ? await steered(server, target.runId) : undefined;
      // The store route's call names its own run in its arguments.
      if (row.runArgs) row.body = { args: [target.runId] };
      // An Archil call names the claim's own disk, as the server told it at archil:open (one per agent: every run here is
      // agent-1's).
      if (row.diskArgs) {
        const opened = await call("POST", `/v2/runner/claims/${target.runId}/archil:open`, { token: target.token, epoch: target.epoch, body: {} });
        row.body = { disk: opened.body.archil.disk, args: encodeWire(row.diskArgs) };
      }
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
      const answer = await call("POST", "/v2/runner/claims:wait", { body: { free: 1, except: othersThan(stale.runId) } });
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
  // Once the first runner says it stopped, the key has room again.
  assert.equal((await call("POST", "/v2/runner/presence:remove", { body: { incarnation: "gone" } })).status, 200);
  assert.equal((await call("POST", "/v2/runner/hello", { runner: "runner-2" })).status, 200);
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
