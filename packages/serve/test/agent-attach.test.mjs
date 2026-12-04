// EXPERIMENTAL (agent-attach.ts, runner/codex-attach.ts): a pane's live Codex session for its owner's own Codex TUI.
// The hand-over on the real store under a claim (put, read, the fence, the sealed column, the end's purge); the server's
// proxy against a stand-in session (the session's token in place of the owner's bearer, no Origin, bytes both ways); the
// session's front and config; and its model policy, which admits the tools each request offers. The pane's loop, its
// sandbox and its bridge are pane-loop.test.mjs's.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer as createHttp } from "node:http";
import { createServer as createTcp, connect } from "node:net";
import { once } from "node:events";
import { test } from "node:test";
import { raw } from "./store-target.mjs";
import { proxyAgentAttach, putAgentAttach, readAgentAttach } from "../dist/agent-attach.js";
import { ATTACH_CODEX_INTEGRITY, ATTACH_CODEX_VERSION, attachPolicy, boxCodexScript, offeredToolNames, sessionConfig } from "../dist/runner/codex-attach.js";
import { RECORD_CHARS, quoted, startCodexFront, userShellRecord } from "../dist/runner/codex-front.js";
import { WebSocket, WebSocketServer } from "ws";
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

  await store.agentAttaches.drop(first, "codex");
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

test("the attach Codex (runner and box) is the pinned release, checked against its integrity before it is unpacked, on each platform it ships for", () => {
  assert.equal(ATTACH_CODEX_VERSION, "0.172.0");
  for (const p of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"]) assert.match(ATTACH_CODEX_INTEGRITY[`@openai/codex-${p}`], /^sha512-[A-Za-z0-9+/]{86}==$/, p);
  const script = boxCodexScript("0.172.0", { "@openai/codex-linux-x64": "sha512-AAA", "@openai/codex-linux-arm64": "sha512-BBB" }, '"/cache dir"');
  assert.match(script, /npm pack --silent --json "@openai\/codex@0\.172\.0-\$P"/);
  assert.match(script, /Linux-x86_64\) T=x86_64-unknown-linux-musl; P=linux-x64; I="sha512-AAA"/);
  assert.match(script, /I="sha512-BBB"/);
  assert.match(script, /Darwin-arm64\) T=aarch64-apple-darwin; P=darwin-arm64; I="";;/, "a platform with no pin gets an empty one");
  assert.match(script, /\[ -z "\$I" \] \|\|/, "and an empty pin refuses every tarball");
  assert.match(script, /^D="\/cache dir"\/0\.172\.0$/m, "under the root given");
  const check = script.indexOf('if [ -z "$I" ] || [ "$GOT" != "$I" ]');
  assert.ok(check > 0 && check < script.indexOf("tar -xzf"), "the integrity is checked before tar");
});

test("a box whose image carries the pinned Codex under the baked folder runs that one and fetches nothing; without it, the script fetches", async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const triple = { "linux-x64": "x86_64-unknown-linux-musl", "linux-arm64": "aarch64-unknown-linux-musl", "darwin-x64": "x86_64-apple-darwin", "darwin-arm64": "aarch64-apple-darwin" }[`${process.platform}-${process.arch}`];
  if (!triple) return t.skip("no pinned Codex for this machine");
  const dir = mkdtempSync(join(tmpdir(), "baked-codex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // npm, when called, leaves a mark and fails: the baked case must never reach it.
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "npm"), `#!/bin/sh\ntouch "${join(dir, "npm-called")}"\nexit 9\n`, { mode: 0o755 });
  const baked = join(dir, "opt");
  const binary = join(baked, "0.172.0", "package", "vendor", triple, "bin", "codex");
  const run = () => spawnSync("bash", ["-c", boxCodexScript("0.172.0", ATTACH_CODEX_INTEGRITY, JSON.stringify(join(dir, "home")), JSON.stringify(baked))], { encoding: "utf8", env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin` } });

  const fetched = run();
  assert.notEqual(fetched.status, 0, "no baked Codex: the script goes to npm (which fails here)");
  assert.ok(existsSync(join(dir, "npm-called")), "and npm was called");
  rmSync(join(dir, "npm-called"));
  rmSync(join(dir, "home"), { recursive: true, force: true });

  mkdirSync(join(binary, ".."), { recursive: true });
  writeFileSync(binary, "#!/bin/sh\n", { mode: 0o755 });
  const used = run();
  assert.equal(used.status, 0, used.stderr);
  assert.equal(used.stdout, binary, "the baked binary's path is printed");
  assert.ok(!existsSync(join(dir, "npm-called")), "npm is never called");
  assert.ok(!existsSync(join(dir, "home")), "nothing is written under the root");

  const other = boxCodexScript("0.173.0", ATTACH_CODEX_INTEGRITY, JSON.stringify(join(dir, "home")), JSON.stringify(baked));
  const wrongVersion = spawnSync("bash", ["-c", other], { encoding: "utf8", env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin` } });
  assert.notEqual(wrongVersion.status, 0, "a baked Codex of another version is not the pinned one: the script fetches");
  assert.ok(existsSync(join(dir, "npm-called")));
});

/** A stand-in app-server: its capability token, a thread whose folder it names, and every message it got. */
async function standInAppServer(t, sessionToken) {
  const got = [];
  /** How each connection ended: its close's code and reason, 1006 for one dropped without a close. */
  const closes = [];
  const conns = [];
  let threads = 0;
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1", verifyClient: ({ req }) => req.headers.authorization === `Bearer ${sessionToken}` });
  wss.on("connection", (ws) => conns.push(ws.on("close", (code, reason) => closes.push([code, reason.toString()]))));
  wss.on("connection", (ws) => ws.on("message", (data) => {
    const message = JSON.parse(data.toString());
    got.push(message);
    // A thread it started has no rollout until a message is sent in it, so its resume is refused as app-server refuses one.
    if (message.method === "thread/start") ws.send(JSON.stringify({ id: message.id, result: { thread: { id: `th-${(threads += 1)}`, environments: [{ environmentId: "box", cwd: "/workspace/app" }] } } }));
    else if (message.method === "thread/resume" && message.params.threadId === "th-full") ws.send(JSON.stringify({ id: message.id, result: { thread: { id: "th-full" } } }));
    else if (message.method === "thread/items/list") ws.send(JSON.stringify({ id: message.id, error: { code: -32601, message: "thread/items/list is not supported yet" } }));
    else if (message.method === "thread/turns/list" && message.params.threadId === "th-full") ws.send(JSON.stringify({ id: message.id, result: { data: [{ id: "turn-1" }], nextCursor: null, backwardsCursor: "b1" } }));
    else if (message.method === "thread/turns/list" && /^th-\d+$/.test(message.params.threadId)) ws.send(JSON.stringify({ id: message.id, error: { code: -32600, message: `thread ${message.params.threadId} is not materialized yet; thread/turns/list is unavailable before first user message` } }));
    else if (message.method === "thread/turns/list") ws.send(JSON.stringify({ id: message.id, error: { code: -32600, message: `thread not found: ${message.params.threadId}` } }));
    else if (message.method === "thread/resume") ws.send(JSON.stringify({ id: message.id, error: { code: -32600, message: /^th-\d+$/.test(message.params.threadId) ? `no rollout found for thread id ${message.params.threadId}` : `thread not found: ${message.params.threadId}` } }));
    else if (message.method === "thread/inject_items") ws.send(JSON.stringify({ id: message.id, result: {} }));
    else if (message.method === "model/list") ws.send(JSON.stringify({ id: message.id, result: { data: [{ id: "gpt-new", model: "gpt-new", isDefault: true, upgrade: null }, { id: "gpt-old", model: "gpt-old", isDefault: false, upgrade: "gpt-new", upgradeInfo: { model: "gpt-new" }, availabilityNux: { message: "try it" } }], nextCursor: "c2" } }));
    else if (message.id !== undefined) ws.send(JSON.stringify({ id: message.id, result: { echoed: message.method } }));
  }));
  await once(wss, "listening");
  t.after(() => wss.close());
  return { port: wss.address().port, got, closes, conns };
}

/** A client of the front, and every message it got. */
async function frontClient(port, sessionToken) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { authorization: `Bearer ${sessionToken}` } });
  const got = [];
  ws.on("message", (data) => got.push(JSON.parse(data.toString())));
  await once(ws, "open");
  const until = async (check, ms = 5_000) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error(`timed out; got ${JSON.stringify(got).slice(0, 2000)}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  return { ws, got, until, send: (message) => ws.send(JSON.stringify(message)) };
}

test("the session's front runs a person's !command in the box, shows it as Codex does, records it for the model, and passes every other message as it is", { timeout: 30_000 }, async (t) => {
  const sessionToken = token();
  const app = await standInAppServer(t, sessionToken);
  const ran = [];
  const touched = [];
  const front = await startCodexFront({
    upstream: app.port, bind: "127.0.0.1", cwd: "/workspace",
    run: async (command) => (ran.push(command), { exitCode: 3, stdout: "in the box\n", stderr: "", timedOut: false }),
    touch: { start: () => touched.push("start"), end: () => touched.push("end") },
  });
  t.after(() => front.close());
  const client = await frontClient(front.port, sessionToken);
  t.after(() => client.ws.terminate());

  client.send({ id: 1, method: "thread/start", params: { cwd: "/workspace/app" } });
  client.send({ id: 2, method: "account/read", params: {} });
  await client.until(() => client.got.some((m) => m.id === 2));
  assert.deepEqual(client.got.find((m) => m.id === 2), { id: 2, result: { echoed: "account/read" } }, "any other request goes to app-server and its answer comes back as it is");

  client.send({ id: 3, method: "thread/shellCommand", params: { threadId: "th-1", command: "make test 'x'" } });
  await client.until(() => client.got.some((m) => m.method === "turn/completed"));
  assert.ok(!app.got.some((m) => m.method === "thread/shellCommand"), "app-server never sees it: it would refuse it (no local environment), and the TUI would exit");
  assert.deepEqual(ran, [{ argv: ["bash", "-lc", "make test 'x'"], cwd: "/workspace/app", timeoutMs: 30 * 60_000 }], "in the box, in the thread's folder as app-server named it");
  assert.deepEqual(touched, ["start", "start", "end"], "the TUI attached, then its running command: each keeps the pane in use");
  const after = client.got.slice(client.got.findIndex((m) => m.id === 3));
  assert.deepEqual(after.map((m) => m.method ?? `answer ${m.id}`), ["answer 3", "thread/status/changed", "turn/started", "item/started", "item/commandExecution/outputDelta", "item/completed", "thread/status/changed", "turn/completed"], "Codex's own sequence for a person's command");
  assert.deepEqual(after[0], { id: 3, result: {} });
  const done = after.find((m) => m.method === "item/completed").params.item;
  assert.deepEqual([done.type, done.source, done.command, done.cwd, done.exitCode, done.status, done.aggregatedOutput], ["commandExecution", "userShell", `/bin/bash -lc "make test 'x'"`, "/workspace/app", 3, "failed", "in the box\n"]);
  const turns = new Set(after.filter((m) => m.params?.turnId || m.params?.turn).map((m) => m.params.turnId ?? m.params.turn.id));
  assert.equal(turns.size, 1, "one turn holds it");

  await client.until(() => app.got.some((m) => m.method === "thread/inject_items"));
  const inject = app.got.find((m) => m.method === "thread/inject_items");
  assert.equal(inject.params.threadId, "th-1");
  assert.equal(inject.params.items[0].role, "user");
  assert.match(inject.params.items[0].content[0].text, /^<user_shell_command>\n<command>\nmake test 'x'\n<\/command>\n<result>\nExit code: 3\nDuration: \d+\.\d{4} seconds\nOutput:\nin the box\n\n<\/result>\n<\/user_shell_command>$/, "the model is given Codex's own record of it");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(!client.got.some((m) => typeof m.id === "string" && m.id.startsWith("agentrun-front-")), "the front's own answers never reach the TUI");

  client.send({ id: 4, method: "thread/shellCommand", params: { threadId: "th-1", command: "  " } });
  await client.until(() => client.got.some((m) => m.id === 4));
  assert.equal(client.got.find((m) => m.id === 4).error.code, -32602, "no command, no run");
  assert.equal(ran.length, 1);
});

test("the session's front runs a view's command (command/exec: /diff's git) in the box as asked, and refuses one that needs a terminal", { timeout: 30_000 }, async (t) => {
  const sessionToken = token();
  const app = await standInAppServer(t, sessionToken);
  const ran = [];
  const touched = [];
  const front = await startCodexFront({
    upstream: app.port, bind: "127.0.0.1", cwd: "/workspace",
    run: async (command) => (ran.push(command), command.argv[0] === "sleep" ? { exitCode: null, stdout: "", stderr: "", timedOut: true } : { exitCode: 1, stdout: "diff --git a/a.txt b/a.txt\n", stderr: "warn\n", timedOut: false }),
    touch: { start: () => touched.push("start"), end: () => touched.push("end") },
  });
  t.after(() => front.close());
  const client = await frontClient(front.port, sessionToken);
  t.after(() => client.ws.terminate());

  client.send({ id: 1, method: "command/exec", params: { command: ["git", "diff", "--no-color"], cwd: "/workspace/app", env: { GIT_PAGER: "cat", PAGER: null }, outputBytesCap: 4096 } });
  await client.until(() => client.got.some((m) => m.id === 1));
  assert.deepEqual(client.got.find((m) => m.id === 1), { id: 1, result: { exitCode: 1, stdout: "diff --git a/a.txt b/a.txt\n", stderr: "warn\n" } }, "its exit and its two streams, apart");
  assert.deepEqual(ran[0], { argv: ["env", "-u", "PAGER", "git", "diff", "--no-color"], cwd: "/workspace/app", timeoutMs: 10_000, env: { GIT_PAGER: "cat" }, maxOutput: 4096 }, "its folder, environment (a null unset) and bounds, app-server's default time");
  assert.deepEqual(touched, ["start", "start", "end"], "the TUI attached, then its command");

  client.send({ id: 2, method: "command/exec", params: { command: ["sleep", "9"], timeoutMs: 50 } });
  await client.until(() => client.got.some((m) => m.id === 2));
  assert.deepEqual([client.got.find((m) => m.id === 2).result.exitCode, ran[1].cwd, ran[1].timeoutMs], [124, "/workspace", 50], "cut at its time, as a shell's timeout says it; the box's folder when it names none");

  client.send({ id: 3, method: "command/exec", params: { command: ["bash"], processId: "p1", tty: true } });
  client.send({ id: 4, method: "command/exec", params: { command: [] } });
  await client.until(() => client.got.some((m) => m.id === 4));
  assert.deepEqual([3, 4].map((id) => client.got.find((m) => m.id === id).error?.code), [-32602, -32602], "a terminal is refused, said so; an empty argv too");
  assert.equal(ran.length, 2, "neither ran");
  assert.ok(!app.got.some((m) => m.method === "command/exec"), "app-server never sees one: it has no local environment to run it in");
});

test("the session's front passes a close on, either way, with its code: app-server reads the TUI's quit as a close, not a reset; a dropped side drops the other", { timeout: 30_000 }, async (t) => {
  const sessionToken = token();
  const app = await standInAppServer(t, sessionToken);
  const touched = [];
  const front = await startCodexFront({ upstream: app.port, bind: "127.0.0.1", cwd: "/workspace", run: async () => assert.fail("no run"), touch: { start: () => touched.push("start"), end: () => touched.push("end") } });
  t.after(() => front.close());
  const until = async (check) => {
    for (const end = Date.now() + 5_000; !check(); await new Promise((resolve) => setTimeout(resolve, 10))) if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(app.closes)}`);
  };

  const quits = await frontClient(front.port, sessionToken);
  quits.ws.close(1000, "bye");
  await until(() => app.closes.length === 1);
  assert.deepEqual(app.closes[0], [1000, "bye"], "the TUI's close reaches app-server as it was sent");
  assert.deepEqual(touched, ["start", "end"]);

  const told = await frontClient(front.port, sessionToken);
  await until(() => app.conns.length === 2);
  const [code, reason] = await new Promise((resolve) => {
    told.ws.once("close", (c, r) => resolve([c, r.toString()]));
    app.conns[1].close(4001, "session over");
  });
  assert.deepEqual([code, reason], [4001, "session over"], "app-server's close reaches the TUI as it was sent");

  const drops = await frontClient(front.port, sessionToken);
  await until(() => app.conns.length === 3);
  drops.ws._socket.destroy();
  await until(() => app.closes.length === 3);
  assert.equal(app.closes[2][0], 1006, "a TUI gone without a close is dropped at app-server too, never closed for it");
});

test("the session's front answers the TUI's resume of a thread with no message yet, which app-server refuses, with a thread started as that one was, and its turns with none", { timeout: 30_000 }, async (t) => {
  const sessionToken = token();
  const app = await standInAppServer(t, sessionToken);
  const logged = [];
  const front = await startCodexFront({ upstream: app.port, bind: "127.0.0.1", cwd: "/workspace", run: async () => assert.fail("no run"), log: (line) => logged.push(line) });
  t.after(() => front.close());
  const started = { cwd: "/workspace/app", sandbox: "danger-full-access", config: {}, dynamicTools: [{ type: "namespace", name: "codex_tui", tools: [] }] };
  const first = await frontClient(front.port, sessionToken);
  first.send({ id: 1, method: "thread/start", params: started });
  await first.until(() => first.got.some((m) => m.id === 1));
  first.ws.close(1000);

  const back = await frontClient(front.port, sessionToken);
  t.after(() => back.ws.terminate());
  back.send({ id: 7, method: "thread/resume", params: { threadId: "th-1", excludeTurns: true } });
  await back.until(() => back.got.some((m) => m.id === 7));
  assert.deepEqual(back.got.find((m) => m.id === 7).result?.thread?.id, "th-2", `a fresh thread, not the refusal: ${JSON.stringify(back.got)}`);
  assert.deepEqual(app.got.filter((m) => m.method === "thread/start").map((m) => m.params), [started, started], "started as the TUI started the one it replaces, its tools and folder too");
  assert.ok(!back.got.some((m) => typeof m.id === "string" && m.id.startsWith("agentrun-front-")), "the front's own start is never shown to the TUI");
  assert.match(logged.join("\n"), /thread th-1 had no rollout to resume .* goes on in th-2/);

  back.send({ id: 8, method: "thread/resume", params: { threadId: "th-2" } });
  back.send({ id: 9, method: "thread/resume", params: { threadId: "th-full" } });
  back.send({ id: 10, method: "thread/resume", params: { threadId: "gone" } });
  await back.until(() => [8, 9, 10].every((id) => back.got.some((m) => m.id === id)));
  assert.equal(back.got.find((m) => m.id === 8).result?.thread?.id, "th-3", "a thread the front started is started again as it was");
  assert.deepEqual(back.got.find((m) => m.id === 9), { id: 9, result: { thread: { id: "th-full" } } }, "a resume app-server answers passes as it is");
  assert.deepEqual(back.got.find((m) => m.id === 10), { id: 10, error: { code: -32600, message: "thread not found: gone" } }, "any other refusal passes as it is");
  assert.equal(app.got.filter((m) => m.method === "thread/start").length, 3);

  // Its turns, which the TUI lists right after: none, as for a thread with no message; any other answer as it is.
  back.send({ id: 11, method: "thread/turns/list", params: { threadId: "th-2", limit: 5 } });
  back.send({ id: 12, method: "thread/turns/list", params: { threadId: "th-full", limit: 5 } });
  back.send({ id: 13, method: "thread/turns/list", params: { threadId: "gone", limit: 5 } });
  await back.until(() => [11, 12, 13].every((id) => back.got.some((m) => m.id === id)));
  assert.deepEqual(back.got.find((m) => m.id === 11), { id: 11, result: { data: [], nextCursor: null, backwardsCursor: null } });
  assert.deepEqual(back.got.find((m) => m.id === 12), { id: 12, result: { data: [{ id: "turn-1" }], nextCursor: null, backwardsCursor: "b1" } });
  assert.deepEqual(back.got.find((m) => m.id === 13), { id: 13, error: { code: -32600, message: "thread not found: gone" } });

  // The items of a thread the front started, which the TUI lists after a server restart: none, until a turn starts in it.
  back.send({ id: 14, method: "thread/items/list", params: { threadId: "th-2", turnId: null, limit: 100 } });
  back.send({ id: 15, method: "thread/items/list", params: { threadId: "th-full", limit: 100 } });
  await back.until(() => [14, 15].every((id) => back.got.some((m) => m.id === id)));
  assert.deepEqual(back.got.find((m) => m.id === 14), { id: 14, result: { data: [], nextCursor: null, backwardsCursor: null } });
  assert.equal(back.got.find((m) => m.id === 15).error?.message, "thread/items/list is not supported yet", "any other thread's: app-server's answer");
  back.send({ id: 16, method: "turn/start", params: { threadId: "th-2", input: [] } });
  back.send({ id: 17, method: "thread/items/list", params: { threadId: "th-2", limit: 100 } });
  await back.until(() => back.got.some((m) => m.id === 17));
  assert.equal(back.got.find((m) => m.id === 17).error?.message, "thread/items/list is not supported yet", "once a turn started in it, app-server's answer");
});

test("the session's front lets app-server judge the token: a wrong one is refused as app-server refuses it, and nothing passes", { timeout: 30_000 }, async (t) => {
  const app = await standInAppServer(t, token());
  const front = await startCodexFront({ upstream: app.port, bind: "127.0.0.1", cwd: "/workspace", run: async () => assert.fail("no run") });
  t.after(() => front.close());
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: { authorization: "Bearer wrong" } });
  const [, response] = await once(ws, "unexpected-response");
  assert.equal(response.statusCode, 401);
  assert.deepEqual(app.got, []);
});

test("a person's command's record for the model keeps at most RECORD_CHARS of its output and says so", () => {
  const text = userShellRecord("cat big", 0, 1234, "x".repeat(RECORD_CHARS + 5));
  assert.match(text, /Duration: 1\.2340 seconds/);
  assert.match(text, /\[\.\.\. 5 more characters not kept\]/);
  assert.match(userShellRecord("kill", null, 1, ""), /Exit code: none \(ended by a signal\)/);
});

test("the session's config names the model by its own id (a gateway's provider/model route stays the proxy's) and carries the run's effort when it has one", () => {
  const config = sessionConfig({ model: "openai/gpt-6.1-sol", effort: "high", proxyUrl: "http://127.0.0.1:9", keyEnv: "K" });
  assert.match(config, /^model = "gpt-6\.1-sol"\nmodel_reasoning_effort = "high"\nmodel_provider = "agentrun"$/m, "Codex shows and sizes the model it knows, at the run's effort");
  assert.match(config, /^base_url = "http:\/\/127\.0\.0\.1:9\/v1"\nenv_key = "K"$/m, "every request through the run's model proxy");
  assert.match(sessionConfig({ model: "gpt-6-luna", proxyUrl: "http://x", keyEnv: "K" }), /^model = "gpt-6-luna"\nmodel_provider = "agentrun"$/m, "no effort: the model's own default, none written");
});

test("the session's config turns Codex's sub-agents off, so a V2 model is never told it can spawn agents the policy never offers", () => {
  assert.match(sessionConfig({ model: "openai/gpt-6.1-sol", proxyUrl: "http://x", keyEnv: "K" }), /^\[agents\]\nenabled = false\nmax_depth = 0$/m);
});


test("the session's front answers /model's list with the session's model alone, no upgrade offered: the run's proxy would send any other on the run's model", { timeout: 30_000 }, async (t) => {
  const sessionToken = token();
  const app = await standInAppServer(t, sessionToken);
  const front = await startCodexFront({ upstream: app.port, bind: "127.0.0.1", cwd: "/workspace", model: "gpt-old", run: async () => assert.fail("no run") });
  t.after(() => front.close());
  const client = await frontClient(front.port, sessionToken);
  t.after(() => client.ws.terminate());
  client.send({ id: 1, method: "model/list", params: { includeHidden: true } });
  await client.until(() => client.got.some((m) => m.id === 1));
  assert.deepEqual(client.got.find((m) => m.id === 1).result, { data: [{ id: "gpt-old", model: "gpt-old", isDefault: true, upgrade: null, upgradeInfo: null, availabilityNux: null }], nextCursor: null });
  assert.ok(app.got.some((m) => m.method === "model/list"), "app-server's own entry for it: its name, efforts and the rest");

  const other = await startCodexFront({ upstream: app.port, bind: "127.0.0.1", cwd: "/workspace", model: "not-listed", run: async () => assert.fail("no run") });
  t.after(() => other.close());
  const second = await frontClient(other.port, sessionToken);
  t.after(() => second.ws.terminate());
  second.send({ id: 1, method: "model/list", params: {} });
  await second.until(() => second.got.some((m) => m.id === 1));
  assert.equal(second.got.find((m) => m.id === 1).result.data.length, 2, "a model Codex does not list leaves the list as it is: an empty picker would say less");
});

test("a person's command is quoted as Codex 0.172's app-server quotes one (each case read from it), so the TUI shows the command itself", () => {
  const seen = [
    ["ls", "ls"],
    ["pwd; hostname", "'pwd; hostname'"],
    ["x=1", "'x=1'"],
    ["it's", `"it's"`],
    ["a'b$c", `"a'b"'$c'`],
    ["echo $HOME `date` \\done", `'echo $HOME \`date\` '"\\\\done"`],
    ['printf "def add(a, b):\\n    return a + b\\n" > /dev/null && echo changed', `"printf \\"def add(a, b):\\\\n    return a + b\\\\n\\" > /dev/null && echo changed"`],
    ['grep -r "é" .', `'grep -r "é" .'`],
  ];
  for (const [command, codex] of seen) assert.equal(quoted(command), codex, command);
});
