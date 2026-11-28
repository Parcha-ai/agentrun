// EXPERIMENTAL (agent-attach.ts, runner/codex-attach.ts): a held run's live Codex session for its owner's own Codex TUI.
// The hand-over on the real store under a claim (put, read, the fence, the sealed column, the end's purge); the server's
// proxy against a stand-in session (the session's token in place of the owner's bearer, no Origin, bytes both ways); the
// launch's hold_tui; and the session's model policy, which admits the tools each request offers.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer as createHttp } from "node:http";
import { createServer as createTcp, connect } from "node:net";
import { once } from "node:events";
import { test } from "node:test";
import { raw } from "./store-target.mjs";
import { dropAgentAttach, proxyAgentAttach, putAgentAttach, readAgentAttach } from "../dist/agent-attach.js";
import { CODEX_TUI_FLAG } from "../dist/attach-clis.js";
import { holdIssues, holdOf } from "../dist/computer-held.js";
import { attachPolicy, boxCodexScript, offeredToolNames } from "../dist/runner/codex-attach.js";
import { attachCodex } from "../dist/runner/adapter-run-spec.js";
import { queued, storeOn } from "./store-helpers.mjs";

const KEY = randomBytes(32);
const token = () => randomBytes(32).toString("base64url");

async function rawRows(file, runId) {
  const db = await raw(file, { readOnly: true });
  try {
    return await db.all("SELECT * FROM agent_attaches WHERE run_id = ?", runId);
  } finally {
    await db.close();
  }
}
const holds = (rows, text) => rows.some((row) => Object.values(row).some((value) => (value instanceof Uint8Array ? Buffer.from(value).includes(text) : String(value).includes(text))));

test("the hand-over on the real store: put and read round trip sealed; a stale claim writes nothing; drop and the run's end remove it", async (t) => {
  const { store, file } = await storeOn(t);
  await queued(store, "run-1");
  const [first] = await store.runs.claimMany("runner-a", 1, { leaseMs: 60_000 });
  const a = { cli: "codex", port: 41000, token: token() };
  assert.equal(await putAgentAttach(store, KEY, first, a), true);
  const read = await readAgentAttach(store, KEY, "run-1", "codex");
  assert.deepEqual({ cli: read.cli, port: read.port, token: read.token }, a);
  assert.equal(read.host, undefined);
  assert.equal(await readAgentAttach(store, randomBytes(32), "run-1", "codex"), undefined, "another key opens no seal: no session");
  assert.equal(holds(await rawRows(file, "run-1"), a.token), false, "the row holds the sealed token alone");

  // A put replaces the CLI's one row.
  const b = { cli: "codex", port: 41001, token: token(), host: "10.0.0.7" };
  assert.equal(await putAgentAttach(store, KEY, first, b), true);
  assert.equal((await rawRows(file, "run-1")).length, 1);
  assert.equal((await readAgentAttach(store, KEY, "run-1", "codex")).host, "10.0.0.7");

  await dropAgentAttach(store, first, "codex");
  assert.equal(await readAgentAttach(store, KEY, "run-1", "codex"), undefined);

  // Released and claimed again: the first claim's put is fenced, and a row of the older epoch is gone with the claim.
  assert.equal(await putAgentAttach(store, KEY, first, a), true);
  await store.release(first);
  const [second] = await store.runs.claimMany("runner-b", 1, { leaseMs: 60_000 });
  assert.ok(second.epoch > first.epoch);
  assert.equal(await readAgentAttach(store, KEY, "run-1", "codex"), undefined, "the earlier claim's session is not the run's now");
  assert.equal(await putAgentAttach(store, KEY, first, b), false, "fenced");
  assert.equal((await rawRows(file, "run-1")).length, 0, "nothing of it written");
  assert.equal(await putAgentAttach(store, KEY, second, a), true);
  assert.equal((await readAgentAttach(store, KEY, "run-1", "codex")).token, a.token);

  await store.runs.update(second, { state: "ended" });
  assert.deepEqual(await rawRows(file, "run-1"), [], "gone with the end");
});

test("a hand-over that is not a session's is refused before it is written", async (t) => {
  const { store } = await storeOn(t);
  await queued(store, "run-1");
  const [claim] = await store.runs.claimMany("runner-a", 1, { leaseMs: 60_000 });
  await assert.rejects(putAgentAttach(store, KEY, claim, { cli: "claude", port: 1, token: token() }), /CLI/);
  await assert.rejects(putAgentAttach(store, KEY, claim, { cli: "codex", port: 1, token: "short" }), /token/);
  await assert.rejects(putAgentAttach(store, KEY, claim, { cli: "codex", port: 70_000, token: token() }), /port/);
  await assert.rejects(putAgentAttach(store, KEY, claim, { cli: "codex", port: 1, token: token(), host: "a b" }), /host/);
});

test("the server's proxy sends the session's token in place of the owner's bearer, drops Origin, and pipes both ways", async (t) => {
  const sessionToken = token();
  let seen;
  // The stand-in session: reads the handshake, answers 101, then echoes.
  const upstream = createTcp((socket) => {
    let head = "";
    const onData = (chunk) => {
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      seen = head.slice(0, end);
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      const rest = Buffer.from(head.slice(end + 4), "latin1");
      if (rest.length) socket.write(rest);
      socket.pipe(socket);
    };
    socket.on("data", onData);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => upstream.close());
  const server = createHttp();
  server.on("upgrade", (req, socket, head) => proxyAgentAttach(req, socket, head, { cli: "codex", port: upstream.address().port, token: sessionToken }, undefined));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const client = connect(server.address().port, "127.0.0.1");
  await once(client, "connect");
  t.after(() => client.destroy());
  client.write(["GET /v2/runs/r1/attach/codex HTTP/1.1", "Host: x", "Authorization: Bearer OWNER-KEY", "Origin: https://evil.example", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13", "", ""].join("\r\n"));
  let got = "";
  const answered = new Promise((resolve) => client.on("data", (chunk) => { got += chunk.toString("latin1"); if (got.includes("\r\n\r\n")) resolve(); }));
  await answered;
  assert.match(got, /^HTTP\/1\.1 101 /);
  assert.match(seen, new RegExp(`\\r\\nAuthorization: Bearer ${sessionToken}\\r\\n`));
  assert.doesNotMatch(seen, /OWNER-KEY/, "the owner's key never reaches the session");
  assert.doesNotMatch(seen, /^origin:/im, "no Origin");
  got = "";
  const echoed = new Promise((resolve) => client.on("data", () => got.includes("ping") && resolve()));
  client.write("ping");
  await echoed;
});

test("the server's proxy refuses a bad handshake and a session host it does not know", async (t) => {
  const server = createHttp();
  let handover = { cli: "codex", port: 1, token: token() };
  server.on("upgrade", (req, socket, head) => proxyAgentAttach(req, socket, head, handover, undefined));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const ask = async (key) => {
    const c = connect(server.address().port, "127.0.0.1");
    await once(c, "connect");
    c.write(["GET / HTTP/1.1", "Host: x", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${key}`, "Sec-WebSocket-Version: 13", "", ""].join("\r\n"));
    const [chunk] = await once(c, "data");
    c.destroy();
    return chunk.toString("latin1").split("\r\n")[0];
  };
  assert.equal(await ask("not-a-key"), "HTTP/1.1 400 Bad Request");
  handover = { ...handover, host: "10.9.9.9" };
  assert.equal(await ask(randomBytes(16).toString("base64")), "HTTP/1.1 404 Not Found", "a runner host outside the server's reach is never dialled");
});

test("hold_tui: off unless the server's flag is on; one of the CLIs; with hold: true; a sandbox's alone", () => {
  const before = process.env[CODEX_TUI_FLAG];
  try {
    delete process.env[CODEX_TUI_FLAG];
    assert.deepEqual(holdIssues({ hold: true, hold_tui: "codex" }).map((i) => [i.field, i.reason]), [["hold_tui", "not_allowed"]]);
    process.env[CODEX_TUI_FLAG] = "1";
    assert.deepEqual(holdIssues({ hold: true, hold_tui: "codex" }), []);
    assert.deepEqual(holdIssues({ hold: true, hold_tui: "claude" }).map((i) => [i.field, i.reason]), [["hold_tui", "not_an_option"]]);
    assert.deepEqual(holdIssues({ hold_tui: "codex" }).map((i) => [i.field, i.reason]), [["hold_tui", "not_an_option"]]);
    assert.deepEqual(holdOf({ hold: true, hold_tui: "codex" }, "sandbox"), { minutes: holdOf({ hold: true }, "sandbox").minutes, tui: "codex" });
    assert.equal(holdOf({ hold: true, hold_tui: "codex" }, "desktop").field, "hold_tui");
    assert.equal(holdOf({ hold: true }, "sandbox").tui, undefined);
  } finally {
    if (before === undefined) delete process.env[CODEX_TUI_FLAG];
    else process.env[CODEX_TUI_FLAG] = before;
  }
});

test("a claim starts the Codex session only for a held sandbox run that asked, on a Responses route, where the runner opts in", () => {
  const launch = { hold: { minutes: 10, tui: "codex" } };
  const route = { provider: { api: "openai-responses" } };
  const on = { [CODEX_TUI_FLAG]: "1" };
  assert.equal(attachCodex(launch, true, "sandbox", route, on), true);
  assert.equal(attachCodex({ hold: { minutes: 10 } }, true, "sandbox", route, on), false, "not asked");
  assert.equal(attachCodex(launch, false, "sandbox", route, on), false, "not held, or its model refused");
  assert.equal(attachCodex(launch, true, "desktop", route, on), false, "not a sandbox");
  assert.equal(attachCodex(launch, true, "sandbox", { provider: { api: "anthropic-messages" } }, on), false, "not Codex's wire");
  assert.equal(attachCodex(launch, true, "sandbox", route, {}), false, "the runner has it off");
});

test("the session's policy admits the tools each request offers, a namespace's among them, and nothing it does not", () => {
  const body = { tools: [{ type: "function", name: "exec_command" }, { type: "custom", name: "apply_patch" }, { type: "namespace", name: "mcp", tools: [{ type: "function", name: "mcp__x__y" }] }, { type: "web_search" }] };
  assert.deepEqual(offeredToolNames(body), ["exec_command", "apply_patch", "mcp__x__y"]);
  assert.deepEqual(offeredToolNames({}), []);
  const made = [];
  const policy = attachPolicy((tools) => {
    made.push(tools);
    return { id: "codex", routes: [], keyOf: () => "", authHeaders: () => ({}), usageOf: () => undefined, apply: (b) => ({ ...b, admitted: tools }) };
  });
  assert.equal(policy.id, "codex");
  assert.deepEqual(policy.apply(body, { method: "POST", path: "/v1/responses" }).admitted, ["exec_command", "apply_patch", "mcp__x__y"]);
  assert.deepEqual(made[0], [], "the session's fixed parts are a policy that admits no tool");
  const tiered = policy.apply({ ...body, service_tier: "priority" }, { method: "POST", path: "/v1/responses" });
  assert.equal("service_tier" in tiered, false, "the client's tier is dropped: the request goes at the tier the run's price is for");
  const told = [];
  const strict = attachPolicy(() => ({ id: "codex", routes: [], keyOf: () => "", authHeaders: () => ({}), usageOf: () => undefined, apply: () => { throw new Error("no"); } }), (fields) => told.push(fields));
  assert.throws(() => strict.apply({ model: "m", secret_field: "VALUE" }, {}), /no/);
  assert.deepEqual(told, [["model", "secret_field"]], "a refusal names the body's fields, never their values");
});

test("the box's Codex is checked against the pinned integrity before it is unpacked", () => {
  const script = boxCodexScript("0.164.0", { "@openai/codex-linux-x64": "sha512-AAA", "@openai/codex-linux-arm64": "sha512-BBB" });
  assert.match(script, /npm pack --silent --json "@openai\/codex@0\.164\.0-\$P"/);
  assert.match(script, /I="sha512-AAA"/);
  assert.match(script, /I="sha512-BBB"/);
  const check = script.indexOf('if [ "$GOT" != "$I" ]');
  assert.ok(check > 0 && check < script.indexOf("tar -xzf"), "the integrity is checked before tar");
});
