// A backend can reserve only the id the operator configured. A board presents a code, never a server token.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { DEFAULT_SHED } from "../dist/load-shed.js";
import { mintSecret, verify } from "../dist/standard-webhooks.js";
import { fakeClock, firings, hookServer, until } from "./trigger-support.mjs";
import { lab, other as neighbor, board, second, sensor, thermometer } from "./device-support.mjs";
import { agent, client, follow, printed, scratch, serve, withEnv } from "./support.mjs";
import { scriptJailPath } from "./script-jail-support.mjs";

const workspace = "studio:one";
const computer = "cmp-abcdefghijkmnpqr";
const grant = { workspace, computer };
const hello = {
  protocol: "0.3", version: "0.3.0", os: "esp-idf", kind: "embedded", arch: "xtensa",
  groups: ["wasm"], device: { maker: "M5Stack", model: "StackChan K151" },
  features: { "wasm.named": true, "wasm.mic_event": true },
};
const path = "/embedded-device";
const scope = { "agentrun-workspace": workspace };
const secret = () => randomBytes(32).toString("hex");

async function fixture(t, config = grant, options = {}) {
  const setting = Array.isArray(config) ? "AGENTRUN_EMBEDDED_GRANTS" : "AGENTRUN_EMBEDDED_GRANT";
  withEnv(t, { [setting]: JSON.stringify(config) }, ["AGENTRUN_EMBEDDED_GRANT", "AGENTRUN_EMBEDDED_GRANTS"]);
  const token = secret();
  const other = secret();
  const server = await serve(t, {
    apiOnly: true, runner: false, tokens: [{ id: "backend", token }, { id: "ordinary", token: other }],
    workspaceTokens: ["backend"], ...options,
  });
  const api = client(server.baseUrl, token);
  const board = client(server.baseUrl);
  const issue = () => api("POST", path + "/pairings", { provider: computer }, scope);
  const status = () => api("GET", path, undefined, scope);
  const revoke = () => api("DELETE", path + "/" + computer, undefined, scope);
  const pair = (code, fields = {}, headers = {}) => board("POST", path + "/pair", { code, name: "Board", hello, ...fields }, headers);
  return { server, api, board, issue, pair, status, revoke, token, other };
}

test("only the trusted workspace backend can issue a code for its reservation", async (t) => {
  const { api, issue, status, other } = await fixture(t);
  assert.equal((await status()).status, 404);
  const issued = await issue();
  assert.equal(issued.status, 201);
  assert.deepEqual(Object.keys(issued.body).sort(), ["code", "expires_at"]);
  assert.match(issued.body.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.ok(Date.parse(issued.body.expires_at) > Date.now());
  assert.equal(issued.headers.get("cache-control"), "no-store");
  assert.equal(issued.headers.get("agentrun-workspace"), workspace);
  assert.equal((await status()).status, 404);
  const create = (headers, body = { provider: computer }) => api("POST", path + "/pairings", body, headers);
  assert.equal((await create({})).status, 403);
  assert.equal((await create({ ...scope, authorization: `Bearer ${other}` })).status, 404);
  assert.equal((await create({ ...scope, "agentrun-caller": "member" })).status, 404);
  assert.equal((await create({ "agentrun-workspace": "studio:two" })).status, 404);
  assert.equal((await create(scope, {})).status, 422);
  assert.equal((await create(scope, { provider: computer, name: "extra" })).status, 422);
  assert.equal((await create(scope, { provider: "cmp-bbbbbbbbbbbbbbbb" })).status, 404);
  for (const route of ["/computers/pairings", "/computers/pair"]) {
    assert.equal((await api("POST", route, {}, scope)).status, 403);
  }
});

test("only the current code pairs a K151, once, under the reserved id", async (t) => {
  const { issue, pair, status, token, other } = await fixture(t);
  const first = await issue();
  const second = await issue();
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  const { code } = second.body;
  assert.equal((await pair(first.body.code)).status, 404);
  assert.equal((await pair(code, { provider: computer })).status, 422);
  for (const headers of [{ authorization: `Bearer ${other}` }, { "agentrun-caller": "member" }, scope, { ...scope, authorization: `Bearer ${token}` }]) {
    assert.ok([400, 403, 404].includes((await pair(code, {}, headers)).status));
  }
  const attempts = await Promise.all([pair(code), pair(code)]);
  assert.deepEqual(attempts.map((a) => a.status).sort(), [201, 404]);
  const winner = attempts.find((a) => a.status === 201);
  assert.deepEqual(Object.keys(winner.body).sort(), ["computer", "token"]);
  assert.equal(winner.body.computer, computer);
  assert.match(winner.body.token, /^art_[A-Za-z0-9_-]{43}$/);
  assert.equal(winner.headers.get("cache-control"), "no-store");
  assert.equal((await pair(code)).status, 404);
  assert.equal((await issue()).status, 409);
  assert.deepEqual((await status()).body, { provider: computer, online: false });
});

test("the board exchange rejects other drivers before consumption and keeps the native rate limit", async (t) => {
  const { issue, pair } = await fixture(t);
  const { code } = (await issue()).body;
  for (const changed of [
    { kind: "desktop" }, { os: "linux" }, { arch: "arm64" }, { protocol: "0.2" }, { protocol: "0.4" },
    { groups: ["wasm", "exec"] }, { device: { maker: "M5Stack", model: "Other" } },
    { features: { "wasm.named": true } }, { features: { "wasm.mic_event": true } },
  ]) {
    assert.equal((await pair(code, { hello: { ...hello, ...changed } })).status, 422);
  }
  assert.equal((await pair(code)).status, 201);
  const limited = await pair(code);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

/** Speak the board protocol on loopback. An HTTP refusal returns only its status. */
async function dial(t, server, token, { headers, device = hello, onRun, onPing } = {}) {
  const socket = new WebSocket(server.baseUrl.replace(/^http/, "ws") + path + "/attach", "agentrun.computer.0.3", {
    headers: { authorization: `Bearer ${token}`, ...headers }, handshakeTimeout: 10_000,
  });
  const opened = Promise.withResolvers();
  socket.once("unexpected-response", (req, res) => {
    opened.resolve(res.statusCode);
    req.destroy();
  });
  socket.once("error", opened.reject);
  socket.once("open", () => {
    t.after(() => socket.terminate());
    opened.resolve({ closed: once(socket, "close").then(([code]) => code) });
  });
  socket.on("message", (data) => {
    const { jsonrpc, method, id, params } = JSON.parse(data);
    if (method === "ping") onPing?.();
    const result = method === "hello" ? device : method === "wasm.run" ? onRun?.(params) : {};
    socket.send(JSON.stringify({ jsonrpc, id, result }));
  });
  return opened.promise;
}

const reservations = path + "/reservations";

test("one reservation read shows only this workspace in grant order, including a pending code and a revoked device", async (t) => {
  const { server, owner, issue, enroll, revoke, status } = await lab(t);
  const token = await enroll(board);
  await enroll(sensor);
  assert.equal((await issue(second)).status, 201);
  const read = () => owner("GET", reservations);
  const first = await read();
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.deepEqual(first.body, { devices: [
    { provider: board.computer, profile: "board.v1", status: "offline" },
    { provider: sensor.computer, profile: "thermometer.v1", status: "offline" },
    { provider: second.computer, profile: "board.v1", status: "unpaired" },
  ] });
  await dial(t, server, token);
  await until(async () => (await status(board)).body.online, 5000, "accepted hello");
  assert.equal((await revoke(sensor)).status, 204);
  assert.deepEqual((await read()).body, { devices: [
    { provider: board.computer, profile: "board.v1", status: "online" },
    { provider: sensor.computer, profile: "thermometer.v1", status: "retired" },
    { provider: second.computer, profile: "board.v1", status: "unpaired" },
  ] });
  assert.deepEqual((await owner("GET", reservations, undefined, { "agentrun-workspace": neighbor.workspace })).body,
    { devices: [{ provider: neighbor.computer, profile: "thermometer.v1", status: "unpaired" }] });
  assert.equal((await owner("GET", path)).status, 404, "single lookup remains ambiguous");
});

test("one reservation read serves 16 grants to the same workspace backend as the single lookup on an API-only server", async (t) => {
  const records = Array.from("rqpnmkjihgfedcba", (letter) => ({
    ...grant, computer: "cmp-" + letter.repeat(16), profile: "board.v1",
  }));
  const { api, board, other } = await fixture(t, records, { runnerApart: true, shed: { ...DEFAULT_SHED, callerReads: 1 } });
  const provider = records[0].computer;
  const issued = await api("POST", path + "/pairings", { provider }, scope);
  assert.equal(issued.status, 201);
  const paired = await board("POST", path + "/pair", { code: issued.body.code, name: "Board", hello });
  assert.equal(paired.status, 201);
  const single = path + "?provider=" + provider;
  assert.deepEqual((await api("GET", single, undefined, scope)).body, { provider, online: false });
  const all = await api("GET", reservations, undefined, scope);
  assert.equal(all.status, 200);
  assert.equal(all.headers.get("agentrun-workspace"), workspace);
  assert.deepEqual(all.body, { devices: records.map(({ computer, profile }, i) => ({
    provider: computer, profile, status: i === 0 ? "offline" : "unpaired",
  })) });
  for (const route of [single, reservations]) {
    const read = (headers) => api("GET", route, undefined, headers);
    assert.equal((await read({})).status, 403);
    assert.equal((await read({ "agentrun-workspace": "studio:none" })).status, 404);
    assert.equal((await read({ ...scope, authorization: "Bearer " + other })).status, 404);
    assert.equal((await read({ ...scope, "agentrun-caller": "member" })).status, 404);
    assert.equal((await board("GET", route, undefined, { authorization: "Bearer " + paired.body.token })).status, 404);
  }
  assert.equal((await api("GET", reservations + "?provider=" + provider, undefined, scope)).status, 400);
  assert.equal((await api("HEAD", reservations, undefined, scope)).status, 405);
  assert.equal((await api("POST", reservations, {}, scope)).status, 404);
});

test("a reservation read excludes legacy grants and treats changed live and revoked grants as unavailable", async (t) => {
  const data = await scratch(t);
  await t.test("legacy grant", async (t) => {
    const { api } = await fixture(t);
    assert.equal((await api("GET", reservations, undefined, scope)).status, 404);
  });
  await t.test("original assignments", async (t) => {
    const { enroll, revoke } = await lab(t, { data });
    await enroll(board);
    await enroll(sensor);
    assert.equal((await revoke(sensor)).status, 204);
  });
  const { owner } = await lab(t, { data }, [
    { ...board, profile: sensor.profile },
    { ...sensor, workspace: neighbor.workspace },
  ]);
  assert.deepEqual((await owner("GET", reservations)).body, {
    devices: [{ provider: board.computer, profile: sensor.profile, status: "unavailable" }],
  });
  assert.deepEqual((await owner("GET", reservations, undefined, { "agentrun-workspace": neighbor.workspace })).body, {
    devices: [{ provider: sensor.computer, profile: sensor.profile, status: "unavailable" }],
  });
});

test("the dedicated socket admits only the granted board and only its backend can revoke it", { timeout: 120_000 }, async (t) => {
  const { server, issue, pair, status, api, revoke, other } = await fixture(t);
  const { code } = (await issue()).body;
  const paired = await pair(code);
  assert.equal(paired.status, 201);
  const { token } = paired.body;
  const machine = await server.dial.tokens.mint("computer-0000000000d1", {
    os: "linux", kind: "linux", arch: "amd64", expiresAt: new Date(Date.now() + 60_000),
  });
  assert.equal(await dial(t, server, machine), 401);
  assert.equal(await dial(t, server, other), 401);
  assert.equal(await dial(t, server, token, { headers: scope }), 403);
  assert.equal(await dial(t, server, token, { headers: { "agentrun-caller": "member" } }), 403);
  const impostor = await dial(t, server, token, { device: { ...hello, features: {} } });
  assert.equal(await impostor.closed, 4400);
  assert.deepEqual((await status()).body, { provider: computer, online: false });
  const live = await dial(t, server, token);
  await until(async () => (await status()).body.online, 5000, "accepted hello");
  const rejected = await dial(t, server, token, { device: { ...hello, device: { maker: "M5Stack", model: "Other" } } });
  assert.equal(await rejected.closed, 4400);
  assert.equal((await status()).body.online, true, "a rejected hello does not replace the live socket");
  const target = path + "/" + computer;
  assert.equal((await api("DELETE", path, undefined, scope)).status, 404, "there is no bare DELETE route");
  assert.equal((await api("DELETE", path + "/cmp-bbbbbbbbbbbbbbbb", undefined, scope)).status, 404);
  assert.equal((await api("DELETE", target, undefined, { "agentrun-workspace": "studio:two" })).status, 404);
  assert.equal((await api("DELETE", target, undefined, { ...scope, "agentrun-caller": "member" })).status, 404);
  assert.equal((await api("DELETE", target, undefined, { ...scope, authorization: `Bearer ${other}` })).status, 404);
  assert.equal((await api("DELETE", target)).status, 403);
  assert.deepEqual((await status()).body, { provider: computer, online: true });
  const removed = await revoke();
  assert.equal(removed.status, 204);
  assert.equal(removed.body, "");
  assert.equal(await live.closed, 4401);
  assert.equal((await status()).status, 404);
  assert.equal((await revoke()).status, 404);
  assert.equal(await dial(t, server, token), 401);
  assert.equal((await issue()).status, 409);
  assert.equal((await pair(code)).status, 404);
});

// After-hooks run in registration order, including on test timeout. Register before the data directory.
function runnerCleanup(t) {
  let stop;
  t.after(() => stop?.());
  return runner => {
    const exited = once(runner, "exit");
    stop = async () => {
      if (runner.exitCode === null && runner.signalCode === null) runner.kill();
      await exited;
    };
  };
}

async function closeCode(board) {
  let timer;
  try {
    return await Promise.race([board.closed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out waiting for the board to disconnect")), 60_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

test("a reserved K151 pairs, reconnects to a separate runner and answers its Wasm call", { timeout: 180_000 }, async (t) => {
  const model = fileURLToPath(new URL("./fixtures/faux-board-dance.mjs", import.meta.url));
  const ownRunner = runnerCleanup(t);
  const { server, issue, pair, status, api, revoke } = await fixture(t, grant, { runnerApart: true, faux: model });
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const runner = spawn(process.execPath, [cli, "runner", "--data", server.data, "--faux", model], {
    env: { ...process.env, AGENTRUN_SCRIPT_JAIL_PATH: await scriptJailPath(t), AGENTRUN_TELEMETRY: "0", AGENTRUN_PUBLIC_URL: server.url, AGENTRUN_EMBEDDED_GRANT: JSON.stringify(grant) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  ownRunner(runner);
  await printed(runner, /^Runner .* ready: /m);
  const issued = await issue();
  assert.equal(issued.status, 201);
  const paired = await pair(issued.body.code);
  assert.equal(paired.status, 201);
  const { token } = paired.body;
  const idle = await dial(t, server, token);
  await until(async () => (await status()).body.online, 10_000, "the board is ready");
  const owner = (method, route, body) => api(method, route, body, scope);
  const saved = await owner("POST", "/agents", agent("studio-dance", {
    computer: { kind: "embedded", provider: computer }, place: { mode: "runner" }, tool_settings: { embedded: { permission: "allow" } },
  }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const run = await owner("POST", "/agents/studio-dance/runs", { input: { content: "Dance once." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.equal(await closeCode(idle), 1001, "the server releases the board to the runner");
  const calls = [];
  // Simulate a receipt without executing the guest or applying any device effects.
  const active = await dial(t, server, token, { onRun({ module, tool }) {
    const bytes = Buffer.from(module, "base64");
    calls.push([tool, bytes.subarray(0, 4).toString("hex")]);
    return {
      tool, moduleSha256: createHash("sha256").update(bytes).digest("hex"), moduleBytes: bytes.length,
      sequence: calls.length, elapsedMs: 1, runtimeUs: 20, outcome: "completed", result: 42, effects: [], effectsApplied: false,
    };
  } });
  const { last, rows } = await follow(owner, run.body.run_id, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify(last.error));
  assert.deepEqual(calls, [["dance", "0061736d"]]);
  const receipt = rows.find((row) => row.kind === "tool_result" && row.tool_name === "computer_wasm_run");
  assert.equal(JSON.parse(receipt.tool_result_preview).result, 42);
  assert.equal((await revoke()).status, 204);
  // A completed run may already have handed the board back to the server.
  assert.ok([1001, 4401].includes(await closeCode(active)));
  assert.equal(await dial(t, server, token), 401);
});

test("pending codes cannot cross grant changes or the ordinary operator pairing routes", { timeout: 180_000 }, async (t) => {
  const data = await scratch(t);
  let reserved;
  let ordinary;
  await t.test("issue for a fresh reservation", async (t) => {
    const { issue } = await fixture(t, grant, { data });
    const issued = await issue();
    assert.equal(issued.status, 201);
    reserved = issued.body.code;
  });
  await t.test("an ordinary server cannot redeem the reservation", async (t) => {
    withEnv(t, { AGENTRUN_EMBEDDED_GRANT: JSON.stringify(grant) });
    const local = await serve(t, { data, runner: false });
    const request = { code: reserved, name: "Board", hello };
    assert.equal((await local.api("POST", "/computers/pair", request)).status, 404);
    assert.equal((await local.api("POST", path + "/pair", request)).status, 404);
    assert.equal((await local.api("POST", path + "/pairings", { provider: computer })).status, 404);
    assert.equal(await dial(t, local, secret()), 404);
    const issued = await local.api("POST", "/computers/pairings", {});
    assert.equal(issued.status, 201);
    ordinary = issued.body.code;
  });
  for (const [label, config] of [
    ["no valid grant", null], ["different workspace", { ...grant, workspace: "studio:two" }],
    ["different computer", { ...grant, computer: "cmp-bbbbbbbbbbbbbbbb" }],
  ]) {
    await t.test(label, async (t) => {
      const { issue, pair, status, revoke, server } = await fixture(t, config, { data });
      assert.equal((await issue()).status, 404);
      assert.equal((await pair(reserved)).status, 404);
      assert.equal((await status()).status, 404);
      assert.equal((await revoke()).status, 404);
      if (!config) assert.equal(await dial(t, server, secret()), 404);
    });
  }
  await t.test("only the issuing grant can consume the reserved code", async (t) => {
    const { pair, board } = await fixture(t, grant, { data });
    assert.equal((await pair(ordinary)).status, 404);
    assert.equal((await board("POST", "/computers/pair", { code: ordinary, name: "Board", hello })).status, 404);
    assert.equal((await pair(reserved)).status, 201);
  });
});

const clap = { type: "board.double_clap", id: "0123456789abcdef0123456789abcdef", gap_ms: 380, peak: 1200 };
const source = { kind: "device", event: clap.type, computer };
const clapTrigger = (name) => ({
  name: "On double clap", source,
  target: { kind: "start_run", agent_id: name, input: { content: "Report." }, max_cost_usd: 0.5 },
});

async function clapHost(t, withHook = true, triggerClock) {
  const hook = await hookServer(t);
  const key = mintSecret();
  const host = await fixture(t, grant, withHook ? { triggerClock, launchHook: { url: hook.url, secret: key } } : {});
  const paired = await host.pair((await host.issue()).body.code);
  const { token } = paired.body;
  await dial(t, host.server, token);
  await until(async () => (await host.status()).body.online, 5000, "attached before creating the agent");
  const owner = (method, route, data, extra) => host.api(method, route, data, { ...scope, authorization: `Bearer ${host.token}`, ...extra });
  const created = await owner("POST", "/agents", agent("clapper", {
    computer: { kind: "embedded", provider: computer }, place: { mode: "runner" }, tool_settings: { embedded: { permission: "allow" } },
  }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const report = (data = clap, headers = {}) => host.board("POST", path + "/events", data, { authorization: `Bearer ${token}`, ...headers });
  return { ...host, hook, key, owner, report };
}

test("a reserved clap enters the launch hook once and can only start the assigned agent", async (t) => {
  const { api, report, owner, hook, key, token } = await clapHost(t);
  const made = await owner("POST", "/triggers", clapTrigger("clapper"));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const route = "/triggers/" + made.body.id;
  assert.equal((await owner("POST", route + "/fire", {}, { "idempotency-key": "no-manual-event" })).status, 422);
  assert.equal((await owner("PATCH", route, { source: { ...source, computer: "cmp-aaaaaaaaaaaaaaaa" } })).status, 422);
  assert.equal((await owner("POST", "/agents", agent("plain"))).status, 201);
  assert.equal((await owner("POST", "/triggers", clapTrigger("plain"))).status, 422);
  assert.equal((await owner("PATCH", route, { target: clapTrigger("plain").target })).status, 422);
  assert.equal((await report({ ...clap, audio: "samples" })).status, 400);
  assert.equal((await report(clap, scope)).status, 400);
  assert.equal((await report(clap, { "agentrun-caller": "someone" })).status, 400);
  assert.equal((await report(clap, { authorization: "Bearer " + token })).status, 403, "a workspace token requires its scope before routing");
  assert.equal((await report(clap, { authorization: "Bearer art_" + "z".repeat(43) })).status, 401);
  assert.ok((await api("POST", "/computers/events", clap)).status >= 400);
  for (const sent of await Promise.all([report(), report()])) {
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.deepEqual(sent.body, { accepted: true });
    assert.equal(sent.headers.get("cache-control"), "no-store");
  }
  await until(() => hook.got.length > 0, 5000, "signed launch");
  const [{ headers, body }] = hook.got;
  assert.equal(verify(key, headers, body, Date.now()), undefined);
  const event = JSON.parse(body);
  assert.equal(event.agent_id, "clapper");
  assert.equal(event.source_kind, "device");
  assert.match(JSON.stringify(event.input), /untrusted/);
  assert.match(JSON.stringify(event.input), new RegExp(clap.id));
  const launch = () => owner("POST", "/agents/clapper/runs", { input: event.input, max_cost_usd: 0.5,
    trigger_firing: { trigger_id: event.trigger_id, firing_id: event.firing_id } });
  const run = await launch();
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.equal((await report()).status, 202);
  assert.equal((await launch()).body.run_id, run.body.run_id);
  assert.equal(hook.got.length, 1);
  assert.equal((await owner("GET", route + "/firings")).body.firings.length, 1);
});

test("a single reservation keeps attributed installation starts but refuses a workspace member's start", async (t) => {
  const { api, owner, report, hook, other } = await clapHost(t);
  assert.equal((await owner("POST", "/triggers", clapTrigger("clapper"))).status, 201);
  assert.equal((await report()).status, 202);
  await until(() => hook.got.length === 1, 5000, "one reserved clap");
  const { input, trigger_id, firing_id } = hook.got[0].sent;
  const body = { input, max_cost_usd: 0.5, trigger_firing: { trigger_id, firing_id } };
  const path = "/agents/clapper/runs";
  const caller = { "agentrun-caller": "member" };
  assert.equal((await owner("POST", path, body, caller)).status, 422);
  const started = await api("POST", path, body, { ...caller, authorization: `Bearer ${other}` });
  assert.equal(started.status, 202, JSON.stringify(started.body));
});

test("a reserved clap cannot be admitted after revocation or disabled enrollment", async (t) => {
  const { report, revoke, owner, hook } = await clapHost(t);
  const made = await owner("POST", "/triggers", clapTrigger("clapper"));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await report()).status, 202);
  await until(() => hook.got.length > 0, 5000, "sent before revocation");
  const event = JSON.parse(hook.got[0].body);
  assert.equal((await revoke()).status, 204);
  assert.equal((await report()).status, 401);
  const start = await owner("POST", "/agents/clapper/runs", { input: event.input, max_cost_usd: 0.5,
    trigger_firing: { trigger_id: event.trigger_id, firing_id: event.firing_id } });
  assert.ok(start.status >= 400, JSON.stringify(start.body));
  assert.equal((await owner("PATCH", "/triggers/" + made.body.id, { enabled: false })).status, 200);
  assert.equal((await owner("PATCH", "/triggers/" + made.body.id, { enabled: true })).status, 422);
});

test("a standalone installation keeps the reserved board event behind its normal sign-in check", async (t) => {
  const { api, baseUrl } = await serve(t, { runner: false });
  const entry = path + "/events";
  assert.equal((await client(baseUrl)("POST", entry, clap)).status, 401);
  assert.equal((await api("POST", entry, clap)).status, 404);
});

test("an API-only installation without a launch hook never admits a board event", async (t) => {
  const { report, owner } = await clapHost(t, false);
  assert.equal((await owner("POST", "/triggers", clapTrigger("clapper"))).status, 422);
  assert.equal((await report()).status, 404);
});

test("only the workspace backend can publish an initially disabled clap subscription", async (t) => {
  const clock = fakeClock("2026-06-01T00:00:00Z");
  const { owner, hook, report } = await clapHost(t, true, clock);
  const create = { ...clapTrigger("clapper"), enabled: false };
  assert.equal((await owner("POST", "/triggers", create, { "agentrun-caller": "member" })).status, 422);
  const made = await owner("POST", "/triggers", create);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.enabled, false);
  assert.equal((await report()).status, 202);
  const path = "/triggers/" + made.body.id;
  assert.equal((await owner("GET", path + "/firings")).body.firings.length, 0);
  const member = { "agentrun-caller": "member" };
  assert.equal((await owner("PATCH", path, { enabled: true }, member)).status, 422);
  assert.equal((await owner("PATCH", path, { max_active_runs: 2 }, member)).status, 422);
  assert.equal((await owner("PATCH", path, { max_active_runs: 1 })).status, 200);
  assert.equal((await owner("PATCH", path, { enabled: true })).status, 200);
  assert.equal((await report()).status, 202);
  // Receiving the POST precedes the store setting the start deadline. Keep the clock fixed until it does.
  const [first] = await firings(owner, made.body.id, 1);
  assert.equal(first.status, "sent");
  assert.equal(hook.got.length, 1);
  assert.equal((await owner("PATCH", path, { enabled: false })).status, 200);
  const launch = (event) => owner("POST", "/agents/clapper/runs", { input: event.input, max_cost_usd: 0.5,
    trigger_firing: { trigger_id: event.trigger_id, firing_id: event.firing_id } });
  const prior = JSON.parse(hook.got[0].body);
  assert.equal((await launch(prior)).status, 422);
  assert.equal((await owner("PATCH", path, { enabled: true })).status, 200);
  assert.equal((await launch(prior)).status, 422, "re-enabling cannot revive an earlier handoff");
  // The first handoff still holds the concurrency slot until its ten-minute start window closes.
  clock.to("2026-06-01T00:11:00Z");
  assert.equal((await report({ ...clap, id: "a".repeat(32) })).status, 202);
  await until(() => hook.got.length === 2, 5000, "fresh clap after re-enabling");
  assert.equal((await launch(JSON.parse(hook.got[1].body))).status, 202);
});

test("only the same reservation's backend can distinguish retired from unused after a restart", async (t) => {
  const data = await scratch(t);
  await t.test("revoke", async (t) => {
    const owner = await fixture(t, grant, { data });
    assert.equal((await owner.status()).body.error.details, undefined);
    assert.equal((await owner.pair((await owner.issue()).body.code)).status, 201);
    assert.equal((await owner.revoke()).status, 204);
  });
  await t.test("read the same provider after restart", async (t) => {
    const again = await fixture(t, grant, { data });
    const retired = await again.status();
    assert.equal(retired.status, 404);
    assert.deepEqual(retired.body.error.details, { reason: "reservation_retired", provider: computer });
    for (const headers of [{ ...scope, "agentrun-caller": "user" }, { "agentrun-workspace": "studio:other" }]) {
      const hidden = await again.api("GET", path, undefined, headers);
      assert.equal(hidden.status, 404);
      assert.equal(hidden.body.error.details, undefined);
    }
  });
  await t.test("a new workspace has no access to the retired reservation", async (t) => {
    const workspace = "studio:other";
    const next = await fixture(t, { ...grant, workspace }, { data });
    const answer = await next.api("GET", path, undefined, { "agentrun-workspace": workspace });
    assert.equal(answer.status, 404);
    assert.equal(answer.body.error.details, undefined);
  });
  await t.test("issue for the new provider", async (t) => {
    const provider = "cmp-bbbbbbbbbbbbbbbb";
    const rotated = await fixture(t, { ...grant, computer: provider }, { data });
    assert.equal((await rotated.status()).body.error.details, undefined);
    assert.equal((await rotated.api("POST", path + "/pairings", { provider }, scope)).status, 201);
  });
});

test("an events-only reservation can announce presence but cannot change profiles at attach", async (t) => {
  const { server, enroll, status, revoke } = await lab(t);
  const token = await enroll(sensor);
  let admitted = false;
  const live = await dial(t, server, token, { device: thermometer, onPing: () => { admitted = true; } });
  await until(() => admitted, 5000, "the server admits the thermometer after hello");
  await until(async () => (await status(sensor)).body.online, 5000, "sensor hello");
  const mismatch = await dial(t, server, token, { device: hello });
  assert.equal(await closeCode(mismatch), 4400);
  assert.equal((await status(sensor)).body.online, true);
  assert.equal((await revoke(sensor)).status, 204);
  assert.equal(await closeCode(live), 4401);
});

test("a signed temperature crossing can operate a separately authorized Board through a CLI runner", { timeout: 180000 }, async (t) => {
  const model = fileURLToPath(new URL("./fixtures/faux-board-dance.mjs", import.meta.url));
  const hook = await hookServer(t);
  const key = mintSecret();
  const ownRunner = runnerCleanup(t);
  const { owner, driver, server, enroll, status, revoke } = await lab(t, {
    runnerApart: true, faux: model, launchHook: { url: hook.url, secret: key },
  });
  const runner = spawn(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "runner", "--data", server.data, "--faux", model], {
    env: { ...process.env, AGENTRUN_SCRIPT_JAIL_PATH: await scriptJailPath(t), AGENTRUN_TELEMETRY: "0", AGENTRUN_PUBLIC_URL: server.url }, stdio: ["ignore", "pipe", "pipe"],
  });
  ownRunner(runner);
  await printed(runner, /^Runner .* ready: /m);
  const sensorToken = await enroll(sensor);
  const output = await enroll(board);
  const idle = await dial(t, server, output);
  await until(async () => (await status(board)).body.online, 10000, "output attached");
  const create = {
    name: "Cooling notice",
    source: { kind: "device", computer: sensor.computer, event: "sensor.reading", metric: "temperature", unit: "F", above: 85 },
    target: { kind: "start_run", agent_id: "notice", input: { content: "Dance once." }, max_cost_usd: 0.5 },
  };
  const definition = (name, permission) => agent(name, {
    computer: { kind: "embedded", provider: board.computer }, place: { mode: "runner" },
    tool_settings: { embedded: { permission } },
  });
  assert.equal((await owner("POST", "/agents", definition("denied", "deny"))).status, 201);
  assert.equal((await owner("POST", "/triggers", { ...create, target: { ...create.target, agent_id: "denied" } })).status, 422);
  assert.equal((await owner("POST", "/agents", definition("notice", "allow"))).status, 201);
  const watch = await owner("POST", "/triggers", create);
  assert.equal(watch.status, 201, JSON.stringify(watch.body));
  const report = (value, observed_at) => driver("POST", path + "/events", {
    type: "sensor.reading", metric: "temperature", unit: "F", value, observed_at, id: randomBytes(16).toString("hex"),
  }, { authorization: "Bearer " + sensorToken });
  const now = Date.now() - 100;
  assert.deepEqual((await report(84, now)).body, { firings: [] });
  const crossing = await report(86.5, now + 1);
  await until(() => hook.got.length, 10000, "signed start");
  const [{ headers, body, sent }] = hook.got;
  assert.equal(verify(key, headers, body, Date.now()), undefined);
  assert.deepEqual(crossing.body, { firings: [{ key: sent.firing_id }] });
  const run = await owner("POST", "/agents/notice/runs", { input: sent.input, max_cost_usd: 0.5,
    trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  assert.equal(await closeCode(idle), 1001);
  const calls = [];
  await dial(t, server, output, { onRun({ module, tool }) {
    const bytes = Buffer.from(module, "base64");
    calls.push(tool);
    return { tool, moduleSha256: createHash("sha256").update(bytes).digest("hex"), moduleBytes: bytes.length,
      sequence: calls.length, elapsedMs: 1, runtimeUs: 20, outcome: "completed", result: 42, effects: [], effectsApplied: false };
  } });
  const { last, rows } = await follow(owner, run.body.run_id, ["completed", "failed", "cancelled", "input_required"], { deadlineMs: 60000 });
  assert.equal(last.status, "completed", JSON.stringify(last.error));
  assert.deepEqual(calls, ["dance"]);
  assert.equal(hook.got.length, 1);
  const receipt = rows.find((row) => row.kind === "tool_result" && row.tool_name === "computer_wasm_run");
  assert.equal(JSON.parse(receipt.tool_result_preview).result, 42);
  assert.equal((await revoke(sensor)).status, 204);
  assert.equal((await status(board)).status, 200);
});
