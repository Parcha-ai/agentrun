import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { makeRevision } from "../dist/agents-store.js";
import { runnerComputers, runEnv } from "../dist/runner/main.js";
import { inWorkspace } from "../dist/workspace-scope.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { embeddedPairingId } from "../dist/workspace/embedded-grant.js";
import { attachDriver, DRIVER_HELLO, pairDriver } from "./fixtures/attach-driver.mjs";
import { scratch, serve, withEnv } from "./support.mjs";
import { hookServer, until } from "./trigger-support.mjs";

const name = "AGENTRUN_EMBEDDED_GRANT";
const workspace = "org:one";
const other = "org:two";
const board = { kind: "embedded", provider: "cmp-abcdefghijkmnpqr" };
const second = { ...board, provider: "cmp-bbbbbbbbbbbbbbbb" };
const grant = JSON.stringify({ workspace, computer: board.provider });
const hello = { kind: "embedded", os: "esp-idf", arch: "xtensa", protocol: "0.3", version: "0.3.0", groups: ["wasm"], features: { "wasm.named": true } };
const definition = (computer) => ({ version: 1, name: "Board task", instructions: "Answer.", skills: [], tools: [], computer, tool_settings: { embedded: { permission: "allow" } } });
const revision = (computer) => makeRevision(definition(computer), {}, undefined);
const digest = (text) => createHash("sha256").update(text).digest("hex");

async function fixture(t, config = grant, launchHook) {
  withEnv(t, { [name]: config });
  const token = randomBytes(24).toString("hex");
  const scopedToken = randomBytes(24).toString("hex");
  const server = await serve(t, {
    apiOnly: true, runner: false, launchHook, tokens: [{ id: "backend", token }, { id: "scoped", token: scopedToken }], workspaceTokens: ["scoped"],
  });
  const status = async (scope = workspace, headers = {}) => {
    const response = await fetch(server.baseUrl + "/embedded-device", {
      headers: { authorization: `Bearer ${scopedToken}`, ...(scope && { "agentrun-workspace": scope }), ...headers },
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  const send = async (scope, path, body) => {
    const response = await fetch(server.baseUrl + path, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(scope ? { "agentrun-workspace": scope } : {}) },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status, text: await response.text() };
  };
  async function pair(computer = board, device = hello, pairingId = "pair-" + computer.provider) {
    const id = computer.provider;
    const credential = "art_" + randomBytes(32).toString("base64url");
    const paired = server.store.pairedComputers;
    await paired.addCode(pairingId, digest(id), Date.now() + 60_000);
    assert.ok(await paired.pair(digest(id), { id, name: "Private board", hello: device, labels: { workspace: other }, tokenSha256: digest(credential) }));
    return (hello = device) => {
      const driver = attachDriver({ address: server.url, token: credential, hello });
      t.after(() => driver.stop());
      driver.start();
      return driver;
    };
  }
  return { server, send, pair, status, scopedToken };
}

async function reconnect(server, dial) {
  // The hub goes online before the server rechecks revocation. Only then does it save this socket's hello.
  const updated = { ...hello, version: "0.3.1" };
  const driver = dial(updated);
  await until(async () => (await server.store.pairedComputers.get(board.provider)).driver === updated.version, 5000, "reconnected");
  assert.equal(server.attachHub.online(board.provider), true);
  return driver;
}

test("the scoped backend sees only its granted board and its confirmed attachment, until revoked", async (t) => {
  const { server, send, pair, status } = await fixture(t);
  async function absent(scope) {
    const answer = await status(scope);
    assert.equal(answer.status, 404);
    assert.equal(answer.body.error.code, "not_found");
    assert.doesNotMatch(JSON.stringify(answer.body), /cmp-|Private board|art_/);
    return answer.body.error.message;
  }
  async function read(online) {
    const answer = await status();
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.headers.get("agentrun-workspace"), workspace);
    assert.equal(answer.headers.get("cache-control"), "no-store");
    assert.deepEqual(answer.body, { provider: board.provider, online });
  }
  const missing = await absent(workspace);
  await pair(second);
  assert.equal(await absent(workspace), missing);
  const dial = await pair();
  await read(false);
  const driver = dial();
  await until(() => server.attachHub.online(board.provider), 5000, "hello accepted");
  await read(true);
  assert.equal(await absent(other), missing);
  assert.equal((await send(undefined, "/embedded-device")).status, 404);
  assert.equal((await send(workspace, "/embedded-device")).status, 404, "an unrestricted token cannot read the board");
  assert.equal((await status("")).status, 403, "the scoped token still requires its workspace");
  assert.equal((await status(workspace, { authorization: "Bearer invalid" })).status, 400);
  assert.equal((await status(workspace, { "agentrun-caller": "person" })).status, 404);
  driver.stop();
  await until(() => !server.attachHub.online(board.provider), 5000, "socket closed");
  await read(false);
  await reconnect(server, dial);
  assert.equal(await server.store.pairedComputers.revoke(board.provider), true);
  assert.equal(server.attachHub.online(board.provider), true, "the pairing must be checked even with a live socket");
  assert.equal(await absent(workspace), missing);
});

test("one workspace can save its embedded computer, without access to pairing or the operator list", async (t) => {
  const { server, send, pair } = await fixture(t);
  await assert.rejects(server.saveable(revision(board), null, { workspace }), /paired with this server/);
  await pair();
  await pair(second);
  const save = (scope, computer) => send(scope, "/agents", { definition: definition(computer) });
  for (const [scope, computer] of [[other, board], [workspace, second], [workspace, { ...board, kind: "desktop" }]]) {
    const answer = await save(scope, computer);
    assert.equal(answer.status, 422, answer.text);
    assert.doesNotMatch(answer.text, /Private board/);
  }
  await assert.rejects(inWorkspace(workspace, () => server.saveable(revision(board), null, { workspace: other })), /paired with this server/);
  const saved = await save(workspace, board);
  assert.equal(saved.status, 201, saved.text);
  const list = await send(workspace, "/computers");
  assert.ok([200, 403, 404].includes(list.status), list.text);
  assert.doesNotMatch(list.text, /cmp-|Private board/);
  assert.ok([403, 404].includes((await send(workspace, "/computers/pairings", {})).status));
  assert.ok([403, 404].includes((await send(workspace, "/computers/pair", {})).status));
  const held = await send(workspace, "/computers/held", { kind: "desktop", provider: board.provider, wait: false });
  assert.equal(held.status, 422, held.text);
  const offline = await send(workspace, `/agents/${JSON.parse(saved.text).agent_id}/runs`, { input: { content: "Go." } });
  assert.equal(offline.status, 409, offline.text);
  assert.match(offline.text, /not attached/);
});

test("a first inline device run uses the incoming workspace before the agent exists", async (t) => {
  const { server, send, pair } = await fixture(t);
  (await pair())();
  await until(() => server.attachHub.online(board.provider), 5000, "attached");
  const start = (scope, id) => send(scope, "/runs", {
    external: { source: "crm", kind: "expert", id, version: "one" },
    definition: { ...definition(board), version: undefined }, input: { content: "Report." },
  });
  assert.equal((await start(other, "wrong")).status, 422);
  for (const scope of [workspace, undefined]) {
    const answer = await start(scope, scope ? "granted" : "operator");
    assert.equal(answer.status, 202, answer.text);
    assert.equal(await server.store.agents.workspace(JSON.parse(answer.text).agent_id), scope ?? null);
  }
});

test("an operator can hold a paired desktop before its first agent exists", async (t) => {
  const server = await serve(t, { runner: false });
  const pairing = await server.api("POST", "/computers/pairings", {});
  assert.equal(pairing.status, 201, JSON.stringify(pairing.body));
  const paired = await pairDriver({ address: server.url, code: pairing.body.code, name: "desk" });
  assert.equal(paired.status, 201, JSON.stringify(paired.body));
  const { computer, token } = paired.body;
  const driver = attachDriver({ address: server.url, token });
  t.after(() => driver.stop());
  driver.start();
  await until(() => server.attachHub.online(computer), 5000, "attached");
  const started = await server.api("POST", "/computers/held", { kind: "desktop", provider: computer, wait: false });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.ok(started.body.id);
});

test("only the granted backend restores a device subscription when unarchiving its agent", async (t) => {
  const hook = await hookServer(t);
  const { server, pair, scopedToken } = await fixture(t, grant, { url: hook.url, secret: mintSecret() });
  await pair(board, { ...hello, device: { maker: "M5Stack", model: "StackChan K151" },
    features: { "wasm.named": true, "wasm.mic_event": true } }, embeddedPairingId(JSON.parse(grant)));
  const post = (path, body, extra) => server.api("POST", path, body, {
    authorization: "Bearer " + scopedToken, "agentrun-workspace": workspace, ...extra,
  });
  const saved = await post("/agents", { definition: definition(board) });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const id = saved.body.agent_id;
  const made = await post("/triggers", {
    name: "Clap", source: { kind: "device", event: "board.double_clap", computer: board.provider },
    target: { kind: "start_run", agent_id: id, input: { content: "Report." }, max_cost_usd: 1 },
  });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const enabled = async () => (await server.store.triggers.get(made.body.id)).enabled;
  assert.equal(await enabled(), true);
  for (const backend of [true, false]) {
    assert.equal((await post("/agents/" + id + "/archive")).status, 200);
    assert.equal(await enabled(), false);
    const back = await post("/agents/" + id + "/unarchive", undefined, backend ? {} : { "agentrun-caller": "member" });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(await enabled(), backend);
  }
});

test("API-only accepts only the granted device's own connection and checks persisted ownership again on start and claim", async (t) => {
  const { server, send, pair } = await fixture(t);
  const dial = await pair();
  const denied = (await pair(second))();
  const driver = dial();
  await until(() => denied.stopped && (server.attachHub.online(board.provider) || driver.stopped), 5000, "both upgrades answered");
  assert.equal(denied.stopped.status, 401);
  assert.equal(server.attachHub.online(board.provider), true);
  const store = server.store;
  const ids = ["agent-one", "agent-two"];
  for (const [i, id] of ids.entries()) {
    await store.agents.create({ id, name: id, workspace: i ? other : workspace }, revision(board));
  }
  const start = (id) => send(undefined, `/agents/${id}/runs`, { input: { content: "Go." } });
  const wrong = await start(ids[1]);
  assert.equal(wrong.status, 409, wrong.text);
  assert.doesNotMatch(wrong.text, /Private board/);
  const held = await send(workspace, `/agents/${ids[0]}/runs`, { input: { content: "Go." }, hold: true });
  assert.ok([409, 422].includes(held.status), held.text);
  const good = await start(ids[0]);
  assert.equal(good.status, 202, good.text);
  const runId = JSON.parse(good.text).run_id;
  const launch = { runId, epoch: 1, server: "0123456789ab", startedAt: Date.now(), agentId: ids[0], revisionId: (await store.runs.get(runId)).revisionId };
  const sealKey = randomBytes(32);
  const deps = { ...runnerComputers(store, runEnv(), sealKey, { hub: server.attachHub }).computerDeps,
    mode: 1, sealKey, workspace: localWorkspace(await scratch(t)) };
  const claim = (changes = {}, options = {}, source = store) => computerForClaim({ ...launch, ...changes }, source, { ...deps, ...options });
  const refused = { code: "computer_unavailable" };
  await assert.rejects(claim({}, { embeddedGrant: undefined }), refused);
  await assert.rejects(claim({ agentId: ids[1] }), refused);
  await assert.rejects(claim({ agentId: undefined }), refused);
  await assert.rejects(claim({ runId: "missing" }), refused);
  await assert.rejects(claim({ computer: second }), refused);
  await assert.rejects(claim({ computer: { ...board, kind: "desktop" } }), refused);
  await assert.rejects(claim({}, { noFolder: true }), refused);
  await assert.rejects(claim({}, {}, { ...store, runs: { ...store.runs, workspace: async () => other } }), refused);
  const got = await claim();
  assert.equal(got.computer.kind, "embedded");
  await got.release();
  driver.stop();
  await until(() => !server.attachHub.online(board.provider), 5000, "offline");
  await assert.rejects(claim(), refused);
  const connected = await reconnect(server, dial);
  // Revoke in storage while the hub still holds the socket. Readiness alone would allow the device.
  assert.equal(await store.pairedComputers.revoke(board.provider), true);
  assert.equal(server.attachHub.online(board.provider), true);
  await assert.rejects(server.saveable(revision(board), null, { workspace }), /paired with this server/);
  assert.equal((await start(ids[0])).status, 409);
  await assert.rejects(claim(), refused);
  connected.stop();
  const removed = dial();
  assert.equal((await until(() => removed.stopped)).status, 401);
});

test("a matching id cannot grant a desktop even if the setting says embedded", async (t) => {
  const { server, send, pair, status } = await fixture(t);
  const driver = (await pair(board, DRIVER_HELLO))();
  assert.equal((await status()).status, 404);
  await server.store.agents.create({ id: "agent-desktop", name: "Desktop", workspace }, revision(board));
  const start = await send(workspace, "/agents/agent-desktop/runs", { input: { content: "Go." } });
  assert.equal(start.status, 409, start.text);
  assert.match(start.text, /paired with this server/);
  assert.doesNotMatch(start.text, /Private board/);
  await assert.rejects(server.saveable(revision(board), null, { workspace }), /paired with this server/);
  assert.equal((await until(() => driver.stopped)).status, 401);
});

test("a disabled grant refuses a previously saved scoped agent before reporting device readiness", async (t) => {
  const { server, send, pair, status } = await fixture(t, "");
  const driver = (await pair())();
  assert.equal((await status()).status, 404);
  assert.equal((await until(() => driver.stopped)).status, 401);
  await assert.rejects(server.saveable(revision(board), null, { workspace }), /paired with this server/);
  const injected = runnerComputers(server.store, { [name]: grant }, randomBytes(32), { hub: server.attachHub });
  assert.equal(injected.computerDeps.embeddedGrant, undefined);
  await server.store.agents.create({ id: "agent-old", name: "Old", workspace }, revision(board));
  const denied = await send(workspace, "/agents/agent-old/runs", { input: { content: "Go." } });
  assert.equal(denied.status, 409, denied.text);
  assert.match(denied.text, /paired with this server/);
  assert.doesNotMatch(denied.text, /Private board/);
});

test("the operator grant never reaches the run environment and accepts exactly one workspace and computer", async () => {
  assert.equal(runEnv({ [name]: grant })[name], undefined);
  const { embeddedGrantFrom } = await import("../dist/workspace/embedded-grant.js");
  assert.deepEqual(embeddedGrantFrom(grant), JSON.parse(grant));
  for (const bad of [undefined, "", "{", "null", "true", "[]", `[${grant}]`, grant.replace(workspace, "*"), grant.replace(workspace, "a b"),
    grant.replace(workspace, "x".repeat(129)), grant.replace(board.provider, "cmp-x"), grant.replace(board.provider, "docker"),
    grant.replace(board.provider, "cmp-0000000000000000"), grant.replace(board.provider, board.provider.toUpperCase()),
    JSON.stringify({ workspace: [workspace], computer: board.provider }), JSON.stringify({ workspace, computer: [board.provider] }),
    grant.replace("}", ',"extra":true}'), grant.replace("{", '{"workspace":"other",')]) {
    assert.equal(embeddedGrantFrom(bad), undefined);
  }
});
