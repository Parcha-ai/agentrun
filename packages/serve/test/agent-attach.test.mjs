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
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { raw } from "./store-target.mjs";
import { attachRoute, paneAttach, proxyAgentAttach, putAgentAttach, readAgentAttach } from "../dist/agent-attach.js";
import { secretRun } from "../dist/onepassword/codex-secrets.js";
import { VaultLease } from "../dist/onepassword/lease.js";
import { LATE, paneSecrets } from "../dist/onepassword/pane-secrets.js";
import { TOKEN_ENV } from "../dist/onepassword/vault.js";
import { putSealedKey } from "../dist/server-keys.js";
import { ATTACH_CODEX_INTEGRITY, ATTACH_CODEX_VERSION, attachPolicy, boxCodexScript, codexPaneSetup, offeredToolNames, sessionConfig } from "../dist/runner/codex-attach.js";
import { RECORD_CHARS, quoted, startCodexFront, userShellRecord } from "../dist/runner/codex-front.js";
import { stopSignalled } from "../dist/runner/run-death.js";
import { startUpstream } from "../dist/runner/codex-upstream.js";
import { wellFormed } from "@parcha/agentrun-harness-codex";
import { WebSocket } from "ws";
import { agentWithRevision, queued, storeOn } from "./store-helpers.mjs";
import { serve } from "./support.mjs";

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

test("an attach waiting for a pane's session gives up as the run ends or stops: no hand-over is coming, and the socket holding it is let go", async () => {
  // The run is a pane being stopped when the attach comes (still running, its session gone), and ends 300 ms later.
  let state = "running";
  const store = { agentAttaches: { of: async () => [] }, runs: { get: async () => ({ state }), launch: async () => ({ body: { pane: "codex" } }), wake: async () => undefined } };
  const from = Date.now();
  setTimeout(() => (state = "stopped"), 300);
  assert.equal(await paneAttach(store, KEY, "run-1", "codex", { waitMs: 5_000 }), undefined);
  assert.ok(Date.now() - from < 2_000, `answered ${Date.now() - from} ms after it asked, not at its 5 s bound`);
});

test("an attach that comes as its pane parks wakes it still: the park's release, after the attach's wake, does not leave it parked", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "" }, pane: "codex" } });
  // The pane parks as its loop does: the park written under the claim, the claim let go after.
  const [held] = await store.runs.claimMany("runner-a", 1, { leaseMs: 60_000 });
  await store.runs.update(held, { state: "parked" });
  const attach = paneAttach(store, KEY, "run-1", "codex", { waitMs: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await store.release(held);
  // A runner, as one polls: the run claimed once it is claimable, its session handed over.
  const session = { cli: "codex", port: 41002, token: token() };
  const runner = (async () => {
    for (const end = Date.now() + 5_000; Date.now() < end;) {
      const [claim] = await store.runs.claimMany("runner-b", 1, { leaseMs: 60_000 });
      if (claim) return putAgentAttach(store, KEY, claim, session);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
  const handed = await attach;
  await runner;
  assert.equal(handed?.port, session.port, "the attach found the woken pane's session");
});

test("a hand-over that is not a session's is refused before it is written", async (t) => {
  const { store } = await storeOn(t);
  await queued(store, "run-1");
  const [claim] = await store.runs.claimMany("runner-a", 1, { leaseMs: 60_000 });
  await assert.rejects(putAgentAttach(store, KEY, claim, { cli: "cursor", port: 1, token: token() }), /CLI/);
  await assert.rejects(putAgentAttach(store, KEY, claim, { cli: "codex", port: 1, token: "short" }), /token/);
  await assert.rejects(putAgentAttach(store, KEY, claim, { cli: "codex", port: 70_000, token: token() }), /port/);
  await assert.rejects(putAgentAttach(store, KEY, claim, { cli: "codex", port: 1, token: token(), host: "a b" }), /host/);
});

test("the attach route names a run and a CLI a run attaches: Codex's, pi's and a Claude Code pane's, nothing else", () => {
  assert.deepEqual(attachRoute("/v2/runs/r1/attach/codex"), ["/v2/runs/r1/attach/codex", "r1", "codex"]);
  assert.deepEqual(attachRoute("/v2/runs/r1/attach/pi")?.slice(1), ["r1", "pi"]);
  assert.deepEqual(attachRoute("/v2/runs/r1/attach/claude")?.slice(1), ["r1", "claude"]);
  for (const path of ["/v2/runs/r1/attach/cursor", "/v2/runs/r1/attach/", "/v2/runs/r1/attach/pi/x", "/v2/runs/a/b/attach/pi", "/runs/r1/attach/pi"]) assert.equal(attachRoute(path), undefined, path);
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

test("the server's proxy turns Nagle off on both of its sockets, so a person's keystrokes cross at once, never held for an ACK", async (t) => {
  // The stand-in session answers 101 and stays: only the sockets' options are looked at.
  const upstream = createTcp((socket) => socket.once("data", () => socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => upstream.close());
  const dialled = [];
  const accepted = [];
  const server = createHttp();
  server.on("upgrade", (req, socket, head) => {
    const set = socket.setNoDelay.bind(socket);
    socket.setNoDelay = (on) => (accepted.push(on), set(on));
    proxyAgentAttach(req, socket, head, { cli: "codex", port: upstream.address().port, token: token() }, undefined, undefined, (options) => (dialled.push(options), connect(options)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const client = connect(server.address().port, "127.0.0.1");
  await once(client, "connect");
  t.after(() => client.destroy());
  client.write(["GET /v2/runs/r1/attach/codex HTTP/1.1", "Host: x", "Authorization: Bearer OWNER-KEY", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13", "", ""].join("\r\n"));
  await once(client, "data");
  assert.equal(dialled.length, 1);
  assert.equal(dialled[0].noDelay, true, "the session's socket is dialled with Nagle off");
  assert.deepEqual(accepted, [true], "the person's socket has Nagle off");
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

test("an unknown Codex or pi pane gets 403 in a workspace or with a required workspace missing, and 404 unscoped", async (t) => {
  const [scoped, free] = [token(), token()];
  const before = process.env.AGENTRUN_EXPERIMENTAL_CODEX_TUI;
  process.env.AGENTRUN_EXPERIMENTAL_CODEX_TUI = "1";
  t.after(() => (before === undefined ? delete process.env.AGENTRUN_EXPERIMENTAL_CODEX_TUI : (process.env.AGENTRUN_EXPERIMENTAL_CODEX_TUI = before)));
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "scoped", token: scoped }, { id: "free", token: free }], workspaceTokens: ["scoped"] });
  const { port } = new URL(server.url);
  const status = async (bearer, extra = [], cli = "codex") => {
    const client = connect(Number(port), "127.0.0.1");
    await once(client, "connect");
    client.write([`GET /v2/runs/run-none/attach/${cli} HTTP/1.1`, `Host: 127.0.0.1:${port}`, `Authorization: Bearer ${bearer}`, ...extra, "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13", "", ""].join("\r\n"));
    let text = "";
    client.on("data", (chunk) => (text += chunk));
    await once(client, "close");
    return text.split("\r\n")[0];
  };
  assert.equal(await status(scoped), "HTTP/1.1 403 Forbidden", "a token that must name a workspace, naming none");
  assert.equal(await status(scoped, ["AgentRun-Workspace: org-1"]), "HTTP/1.1 403 Forbidden", "that token, naming one");
  assert.equal(await status(free, ["AgentRun-Workspace: org-1"]), "HTTP/1.1 403 Forbidden", "a free token naming one");
  assert.equal(await status(free), "HTTP/1.1 404 Not Found", "a free token naming none reaches the run's lookup (no such run)");
  // pi's attach is the same route, refused the same way.
  assert.equal(await status(scoped, [], "pi"), "HTTP/1.1 403 Forbidden", "pi: a token that must name a workspace, naming none");
  assert.equal(await status(scoped, ["AgentRun-Workspace: org-1"], "pi"), "HTTP/1.1 403 Forbidden", "pi: that token, naming one");
  assert.equal(await status(free, ["AgentRun-Workspace: org-1"], "pi"), "HTTP/1.1 403 Forbidden", "pi: a free token naming one");
  assert.equal(await status(free, [], "pi"), "HTTP/1.1 404 Not Found", "pi: a free token naming none reaches the run's lookup");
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

test("a fetch npm refuses says npm's reason, with no credential a URL or token in it held, and leaves nothing behind", async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, rmSync } = await import("node:fs");
  const { join, dirname } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  if (!["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"].includes(`${process.platform}-${process.arch}`)) return t.skip("no pinned Codex for this machine");
  const dir = mkdtempSync(join(tmpdir(), "codex-fetch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "bin"));
  // npm as it fails with --silent --json: its error on stdout, nothing on stderr, exit 1.
  const failing = (answer) => writeFileSync(join(dir, "bin", "npm"), `#!/bin/sh\nprintf '%s\\n' '${answer}'\nexit 1\n`, { mode: 0o755 });
  const home = join(dir, "home");
  const run = () => spawnSync("bash", ["-c", boxCodexScript("0.172.0", ATTACH_CODEX_INTEGRITY, JSON.stringify(home), JSON.stringify(join(dir, "none")))], { encoding: "utf8", env: { PATH: `${join(dir, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin` } });
  // A token and auth settings built from parts, so that no one literal in this source reads as a secret to the import redactor.
  const npmToken = ["npm", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("_");
  const authSetting = (value) => ["_auth", "Token=", value].join("");
  const secrets = ["s3cr3t-pass", npmToken, "hunter2", "detail-secret", "sig=abc"];
  // A user and password in the address, built so that no one literal reads as a credential URL (export:source credential_url).
  const authUrl = `https://${["someone", "s3cr3t-pass"].join(":")}@registry.example.com/@openai%2fcodex?sig=abc`;
  failing(JSON.stringify({ error: { code: "E401", summary: `Unable to authenticate at ${authUrl} with ${npmToken} (${authSetting("hunter2")})`, detail: authSetting("detail-secret") } }));
  const refused = run();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /^npm could not fetch the pinned Codex: E401: Unable to authenticate at https:\/\/\*\*\*@registry\.example\.com\/@openai%2fcodex with \*\*\* \(_authToken=\*\*\*\)$/m, refused.stderr);
  for (const secret of secrets) assert.equal(refused.stderr.includes(secret) || refused.stdout.includes(secret), false, `${secret} never shown`);
  assert.deepEqual(readdirSync(join(home, "0.172.0")), [], "no pack.json or tarball left");
  // A connection refused, as npm says it: its words.
  failing(JSON.stringify({ error: { code: "ECONNREFUSED", summary: "FetchError: request to http://127.0.0.1:9/@openai%2fcodex failed, reason: connect ECONNREFUSED 127.0.0.1:9" } }));
  assert.match(run().stderr, /^npm could not fetch the pinned Codex: ECONNREFUSED: FetchError: request to http:\/\/127\.0\.0\.1:9\/@openai%2fcodex failed, reason: connect ECONNREFUSED 127\.0\.0\.1:9$/m);
  // No JSON at all: said so.
  failing("not json");
  assert.match(run().stderr, /^npm could not fetch the pinned Codex: no reason given$/m);
  assert.equal(existsSync(join(home, "0.172.0", "pack.json")), false);
  // npm ended by a machine's stop's signal: the script exits with its status (143), never npm's failure (5), so the
  // runner reads the stop (run-death.ts stopSignalled) and hands the pane back while it closes.
  writeFileSync(join(dir, "bin", "npm"), "#!/bin/sh\nkill -TERM $$\nsleep 5\n", { mode: 0o755 });
  const stopped = run();
  assert.equal(stopped.status, 143, stopped.stderr);
  assert.match(stopped.stderr, /^npm was ended by signal 15$/m);
  assert.doesNotMatch(stopped.stderr, /npm could not fetch/);
  assert.equal(stopSignalled(Object.assign(new Error("Codex 0.172.0 on the runner: npm was ended by signal 15"), { cause: { code: stopped.status, signal: null, killed: false } })), true);
});

test("fetches into one cache at once: one refused never touches another's download, and a package in place is never moved, so a printed path stays good", async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } = await import("node:fs");
  const { join, dirname } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { execFileSync, spawn } = await import("node:child_process");
  const { createHash } = await import("node:crypto");
  const target = { "linux-x64": "x86_64-unknown-linux-musl", "linux-arm64": "aarch64-unknown-linux-musl", "darwin-x64": "x86_64-apple-darwin", "darwin-arm64": "aarch64-apple-darwin" };
  const platform = `${process.platform}-${process.arch}`;
  if (!target[platform]) return t.skip("no pinned Codex for this machine");
  const dir = mkdtempSync(join(tmpdir(), "codex-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A package of the platform's shape, and its integrity, pinned for this test.
  mkdirSync(join(dir, "src", "package", "vendor", target[platform], "bin"), { recursive: true });
  writeFileSync(join(dir, "src", "package", "vendor", target[platform], "bin", "codex"), "#!/bin/sh\n", { mode: 0o755 });
  execFileSync("tar", ["-czf", join(dir, "codex.tgz"), "-C", join(dir, "src"), "package"]);
  const integrity = `sha512-${createHash("sha512").update(readFileSync(join(dir, "codex.tgz"))).digest("base64")}`;
  // npm: "slow" puts the tarball and its answer where it runs, then takes 600 ms to end; "refuse" fails at once.
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "npm"), [
    "#!/bin/sh",
    `if [ "$FAKE_NPM" = refuse ]; then printf '%s\\n' '{"error":{"code":"E404","summary":"not found"}}'; exit 1; fi`,
    `cp ${JSON.stringify(join(dir, "codex.tgz"))} ./openai-codex-0.172.0.tgz`,
    `printf '%s\\n' '[{"integrity":"${integrity}","filename":"openai-codex-0.172.0.tgz"}]'`,
    "sleep 0.6",
  ].join("\n") + "\n", { mode: 0o755 });
  const home = join(dir, "home");
  const script = boxCodexScript("0.172.0", { [`@openai/codex-${platform}`]: integrity }, JSON.stringify(home), JSON.stringify(join(dir, "none")));
  const run = (mode) => new Promise((resolve) => {
    const child = spawn("bash", ["-c", script], { env: { PATH: `${join(dir, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`, FAKE_NPM: mode } });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (status) => resolve({ status, out, err }));
  });
  const slow = run("slow");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const refused = await run("refuse");
  const fetched = await slow;
  assert.notEqual(refused.status, 0, "the refused fetch fails");
  assert.equal(fetched.status, 0, `the other runs: ${fetched.err}`);
  assert.equal(fetched.out, join(home, "0.172.0", "pinned", "vendor", target[platform], "bin", "codex"));
  assert.deepEqual(readdirSync(join(home, "0.172.0")), ["pinned"], "each fetch's own files are gone, the package kept");
  // A package an earlier version left half unpacked in place (no binary), and two good fetches at once: neither moves
  // anything out of place, so the path each prints stays good, and the half-done folder is left alone, never read.
  rmSync(join(home, "0.172.0", "pinned"), { recursive: true });
  mkdirSync(join(home, "0.172.0", "package", "vendor"), { recursive: true });
  const first = run("slow");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const second = run("slow");
  const one = await first;
  assert.equal(one.status, 0, one.err);
  assert.equal(one.out, fetched.out);
  assert.ok(existsSync(one.out), "the first's path is there while the second still runs");
  const two = await second;
  assert.equal(two.status, 0, two.err);
  assert.equal(two.out, fetched.out);
  assert.ok(existsSync(one.out), "and after it ends");
  assert.deepEqual(readdirSync(join(home, "0.172.0")).sort(), ["package", "pinned"]);
  assert.deepEqual(readdirSync(join(home, "0.172.0", "package")), ["vendor"], "the half-done folder is untouched");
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

/** A stand-in app-server on its stdio (the one connection the front shares, codex-upstream.ts): a thread whose folder
 *  it names, and every message it got but the connection's own initialize. `end` ends its output, as its exit does. */
async function standInAppServer(t) {
  const got = [];
  const input = new PassThrough();
  const output = new PassThrough();
  const say = (message) => output.write(`${JSON.stringify(message)}\n`);
  let partial = "";
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      if (message.id === "agentrun-upstream-initialize") {
        say({ id: message.id, result: { userAgent: "stand-in" } });
        continue;
      }
      if (message.method === "initialized" && !got.length) continue;
      got.push(message);
      if (message.method === "thread/start" && message.params.cwd === "/workspace/nowhere") say({ id: message.id, error: { code: -32600, message: "no such folder" } });
      else if (message.method === "thread/start") say({ id: message.id, result: { thread: { id: "th-1", environments: [{ environmentId: "box", cwd: "/workspace/app" }] } } });
      else if (message.method === "thread/resume") say({ id: message.id, result: { thread: { id: message.params.threadId } } });
      else if (message.method === "thread/inject_items") say({ id: message.id, result: {} });
      else if (message.method === "model/list") say({ id: message.id, result: { data: [{ id: "gpt-new", model: "gpt-new", isDefault: true, upgrade: null }, { id: "gpt-old", model: "gpt-old", isDefault: false, upgrade: "gpt-new", upgradeInfo: { model: "gpt-new" }, availabilityNux: { message: "try it" } }], nextCursor: "c2" } });
      else if (message.id !== undefined && message.method !== undefined) say({ id: message.id, result: { echoed: message.method } });
    }
  });
  const upstream = startUpstream({ input, output, version: ATTACH_CODEX_VERSION, wellFormed });
  await upstream.ready;
  t.after(() => upstream.close());
  return { upstream, got, say, end: () => output.end() };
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
  const app = await standInAppServer(t);
  const ran = [];
  const touched = [];
  const front = await startCodexFront({
    upstream: app.upstream, token: sessionToken, bind: "127.0.0.1", cwd: "/workspace",
    run: async (command) => (ran.push(command), { exitCode: 3, stdout: "in the box\n", stderr: "", timedOut: false }),
    clock: { attach: { start: () => touched.push("attach"), end: () => touched.push("detach") }, work: { start: () => touched.push("work"), end: () => touched.push("done") } },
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
  assert.deepEqual(ran.map(({ signal, ...rest }) => rest), [{ argv: ["bash", "-lc", "make test 'x'"], cwd: "/workspace/app", timeoutMs: 30 * 60_000 }], "in the box, in the thread's folder as app-server named it");
  assert.ok(ran[0].signal instanceof AbortSignal && !ran[0].signal.aborted, "with the signal a person's interrupt stops it by");
  assert.deepEqual(touched, ["attach", "work", "done"], "the TUI attached, then its running command: work on the clock while it runs");
  const after = client.got.slice(client.got.findIndex((m) => m.id === 3));
  assert.deepEqual(after.map((m) => m.method ?? `answer ${m.id}`), ["answer 3", "thread/status/changed", "turn/started", "item/started", "item/commandExecution/outputDelta", "item/completed", "thread/status/changed", "turn/completed"], "Codex's own sequence for a person's command");
  assert.deepEqual(after[0], { id: 3, result: {} });
  const done = after.find((m) => m.method === "item/completed").params.item;
  assert.deepEqual([done.type, done.source, done.command, done.cwd, done.exitCode, done.status, done.aggregatedOutput], ["commandExecution", "userShell", `/bin/bash -lc "make test 'x'"`, "/workspace/app", 3, "failed", "in the box\n"]);
  const turns = new Set(after.filter((m) => m.params?.turnId || m.params?.turn).map((m) => m.params.turnId ?? m.params.turn.id));
  assert.equal(turns.size, 1, "one turn holds it");

  const record = (m) => m.method === "thread/inject_items" && m.params.items[0].type === "message";
  await client.until(() => app.got.some(record));
  const inject = app.got.find(record);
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

test("a person's interrupt of their own !command stops it in the box: the front answers it, app-server never sees it, and the turn ends interrupted; an interrupt of a model turn goes to app-server", { timeout: 30_000 }, async (t) => {
  const sessionToken = token();
  const app = await standInAppServer(t);
  const signals = [];
  const front = await startCodexFront({
    upstream: app.upstream, token: sessionToken, bind: "127.0.0.1", cwd: "/workspace",
    // A command that runs until its signal stops it, as the computer's exec.run does when its call is cancelled.
    run: (command) => new Promise((resolve, reject) => {
      signals.push(command.signal);
      command.signal?.addEventListener("abort", () => reject(new Error("computer exec.run: aborted")), { once: true });
    }),
  });
  t.after(() => front.close());
  const client = await frontClient(front.port, sessionToken);
  t.after(() => client.ws.terminate());

  client.send({ id: 1, method: "thread/shellCommand", params: { threadId: "th-1", command: "sleep 600" } });
  await client.until(() => client.got.some((m) => m.method === "turn/started"));
  const turnId = client.got.find((m) => m.method === "turn/started").params.turn.id;
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, false, "running");

  client.send({ id: 2, method: "turn/interrupt", params: { threadId: "th-1", turnId } });
  await client.until(() => client.got.some((m) => m.method === "turn/completed"));
  assert.deepEqual(client.got.find((m) => m.id === 2), { id: 2, result: {} }, "the front answers the interrupt of its own turn");
  assert.equal(signals[0].aborted, true, "the command's signal is aborted: the computer stops it");
  const done = client.got.find((m) => m.method === "turn/completed").params.turn;
  assert.deepEqual([done.id, done.status], [turnId, "interrupted"]);
  const item = client.got.find((m) => m.method === "item/completed").params.item;
  assert.match(item.aggregatedOutput, /interrupted/);
  assert.ok(!app.got.some((m) => m.method === "turn/interrupt"), "app-server never sees an interrupt of a turn it never had");

  client.send({ id: 3, method: "turn/interrupt", params: { threadId: "th-1", turnId: "model-turn-7" } });
  await client.until(() => app.got.some((m) => m.method === "turn/interrupt"));
  assert.equal(app.got.find((m) => m.method === "turn/interrupt").params.turnId, "model-turn-7", "a model turn's interrupt is app-server's");
});

// Hold the first saved connection after its row was read. A later command must read its own row.
async function heldConnectionFront(t, output) {
  const { store } = await storeOn(t);
  const save = (value) => putSealedKey(store, KEY, TOKEN_ENV, value);
  await save(token());
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const get = store.sealedKeys.get;
  t.mock.method(store.sealedKeys, "get", async (name) => {
    const row = await get(name);
    started.resolve();
    await release.promise;
    return row;
  }, { times: 1 });
  const lease = new VaultLease({ store, sealKey: KEY, env: {}, maker: async () => assert.fail("no vault request") });
  const audit = [], ran = [];
  const secrets = paneSecrets({
    agentId: "coder", tokenInBox: new AbortController().signal, settings: store.settings,
    lease: () => lease, carry() {}, audit: (lines) => audit.push(...lines),
  });
  const grant = t.mock.method(secrets, "grant");
  const app = await standInAppServer(t), sessionToken = token();
  const front = await startCodexFront({
    upstream: app.upstream, token: sessionToken, bind: "127.0.0.1", cwd: "/workspace",
    run: secretRun(async (command) => {
      ran.push(command);
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...output?.(command.env[TOKEN_ENV]) };
    }, secrets),
  });
  t.after(() => front.close());
  const client = await frontClient(front.port, sessionToken);
  t.after(() => client.ws.terminate());
  return { client, app, started: started.promise, release: release.resolve, ran, audit, grant, save };
}

for (const outer of ["stdout", "stderr"]) {
  test(`the Codex front masks three alternating fragments starting on ${outer} in exec output and the injected thread`, { timeout: 15_000 }, async (t) => {
    const middle = outer === "stdout" ? "stderr" : "stdout";
    const { client, app, release, ran } = await heldConnectionFront(t, (value) => ({
      [outer]: `before ${value.slice(0, 7)}${value.slice(15)} after`,
      [middle]: `other ${value.slice(7, 15)} stream`,
    }));
    release();
    client.send({ id: 1, method: "command/exec", params: { command: ["pwd"] } });
    await client.until(() => client.got.some((m) => m.id === 1));
    client.send({ id: 2, method: "thread/shellCommand", params: { command: "pwd", threadId: "th-1" } });
    const record = () => app.got.find((m) => m.method === "thread/inject_items" && m.params.items[0].type === "message");
    await client.until(() => record() && client.got.some((m) => m.method === "turn/completed"));
    const expected = { [outer]: "before " + "*".repeat(ran[0].env[TOKEN_ENV].length - 8) + " after", [middle]: "other ******** stream" };
    const text = expected.stdout + expected.stderr;
    const { result } = client.got.find((m) => m.id === 1);
    assert.deepEqual(result, { exitCode: 0, ...expected });
    assert.equal(client.got.find((m) => m.method === "item/completed").params.item.aggregatedOutput, text);
    assert.ok(record().params.items[0].content[0].text.includes(`Output:\n${text}\n</result>`));
  });
}

// What a front command prints, as its response and the thread item injected for it show it.
async function frontShows(t, output) {
  const { client, app, release, ran } = await heldConnectionFront(t, output);
  release();
  client.send({ id: 1, method: "command/exec", params: { command: ["pwd"] } });
  await client.until(() => client.got.some((m) => m.id === 1));
  client.send({ id: 2, method: "thread/shellCommand", params: { command: "pwd", threadId: "th-1" } });
  const record = () => app.got.find((m) => m.method === "thread/inject_items" && m.params.items[0].type === "message");
  await client.until(() => record() && client.got.some((m) => m.method === "turn/completed"));
  return {
    length: ran[0].env[TOKEN_ENV].length,
    assertShown(expected) {
      const text = expected.stdout + expected.stderr;
      assert.deepEqual(client.got.find((m) => m.id === 1).result, { exitCode: 0, ...expected });
      assert.equal(client.got.find((m) => m.method === "item/completed").params.item.aggregatedOutput, text);
      assert.ok(record().params.items[0].content[0].text.includes(`Output:\n${text}\n</result>`));
    },
  };
}

// A value split across streams, its first and last fragments on one with a colour code or a line break between them,
// is masked from its first fragment to its last; on one stream, only the value is masked.
for (const [between, gap] of [["a colour code", "\x1b[31m"], ["a line break", "\n"], ["an indented line break", "\n  "], ["a carriage return", "\r"]]) {
  for (const split of ["across streams", "on one stream"]) {
    test(`the Codex front masks a value ${split} with ${between} inside it in exec output and the injected thread`, { timeout: 15_000 }, async (t) => {
      const { length, assertShown } = await frontShows(t, (value) => split === "across streams"
        ? { stdout: `before ${value.slice(0, 7)}${gap}${value.slice(15)} after`, stderr: `other ${value.slice(7, 15)} stream` }
        : { stdout: `before ${value.slice(0, 9)}${gap}${value.slice(9)} after`, stderr: "other stream" });
      assertShown(split === "across streams"
        ? { stdout: `before ${"*".repeat(length - 8 + gap.length)} after`, stderr: "other ******** stream" }
        : { stdout: `before *********${gap}${"*".repeat(length - 9)} after`, stderr: "other stream" });
    });
  }
}

test("command/exec spends its timeout on a stalled 1Password lookup and a later command gets only the rotated token", { timeout: 15_000 }, async (t) => {
  const { client, started, release, ran, audit, grant, save } = await heldConnectionFront(t);
  const at = performance.now();
  client.send({ id: 1, method: "command/exec", params: { command: ["pwd"], timeoutMs: 1_000 } });
  await started;
  await client.until(() => client.got.some((m) => m.id === 1), 2_500);
  assert.ok(performance.now() - at >= 900, "the lookup had the command's time to answer");
  assert.deepEqual(client.got.find((m) => m.id === 1).result, { exitCode: 124, stdout: "", stderr: "" });
  assert.equal(ran.length, 0);

  const rotated = token();
  await save(rotated);
  client.send({ id: 2, method: "command/exec", params: { command: ["pwd"] } });
  await client.until(() => grant.mock.callCount() === 2);
  release();
  await client.until(() => client.got.some((m) => m.id === 2));
  assert.equal(client.got.find((m) => m.id === 2).result.exitCode, 0);
  assert.deepEqual(ran.map((command) => command.env[TOKEN_ENV]), [rotated]);
  assert.deepEqual(audit.map((line) => [line.outcome, line.reason]), [["refused", LATE], ["granted", undefined]]);
});

test("turn/interrupt ends a shell command during a stalled 1Password lookup without dispatching it", { timeout: 15_000 }, async (t) => {
  const { client, started, release, ran, grant } = await heldConnectionFront(t);
  client.send({ id: 1, method: "thread/shellCommand", params: { threadId: "th-1", command: "pwd" } });
  await started;
  await client.until(() => client.got.some((m) => m.method === "turn/started"));
  const turnId = client.got.find((m) => m.method === "turn/started").params.turn.id;
  client.send({ id: 2, method: "turn/interrupt", params: { threadId: "th-1", turnId } });
  await client.until(() => client.got.some((m) => m.method === "turn/completed"), 1_000);
  assert.equal(client.got.find((m) => m.method === "turn/completed").params.turn.status, "interrupted");
  assert.match(client.got.find((m) => m.method === "item/completed").params.item.aggregatedOutput, /interrupted/);
  release();
  assert.ok("refused" in await grant.mock.calls[0].result);
  assert.equal(ran.length, 0);
});

test("the session's front runs a view's command (command/exec: /diff's git) in the box as asked, and refuses one that needs a terminal", { timeout: 30_000 }, async (t) => {
  const sessionToken = token();
  const app = await standInAppServer(t);
  const ran = [];
  const touched = [];
  const front = await startCodexFront({
    upstream: app.upstream, token: sessionToken, bind: "127.0.0.1", cwd: "/workspace",
    run: async (command) => (ran.push(command), command.argv[0] === "sleep" ? { exitCode: null, stdout: "", stderr: "", timedOut: true } : { exitCode: 1, stdout: "diff --git a/a.txt b/a.txt\n", stderr: "warn\n", timedOut: false }),
    clock: { attach: { start: () => touched.push("attach"), end: () => touched.push("detach") }, work: { start: () => touched.push("work"), end: () => touched.push("done") } },
  });
  t.after(() => front.close());
  const client = await frontClient(front.port, sessionToken);
  t.after(() => client.ws.terminate());

  client.send({ id: 1, method: "command/exec", params: { command: ["git", "diff", "--no-color"], cwd: "/workspace/app", env: { GIT_PAGER: "cat", PAGER: null }, outputBytesCap: 4096 } });
  await client.until(() => client.got.some((m) => m.id === 1));
  assert.deepEqual(client.got.find((m) => m.id === 1), { id: 1, result: { exitCode: 1, stdout: "diff --git a/a.txt b/a.txt\n", stderr: "warn\n" } }, "its exit and its two streams, apart");
  assert.deepEqual(ran[0], { argv: ["env", "-u", "PAGER", "git", "diff", "--no-color"], cwd: "/workspace/app", timeoutMs: 10_000, env: { GIT_PAGER: "cat" }, maxOutput: 4096 }, "its folder, environment (a null unset) and bounds, app-server's default time");
  assert.deepEqual(touched, ["attach", "work", "done"], "the TUI attached, then its command");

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

test("the session's front: a TUI's end leaves app-server's connection to the others, its attach ended on the clock; app-server's end closes every TUI's, said why", { timeout: 30_000 }, async (t) => {
  const sessionToken = token();
  const app = await standInAppServer(t);
  const touched = [];
  const front = await startCodexFront({ upstream: app.upstream, token: sessionToken, bind: "127.0.0.1", cwd: "/workspace", run: async () => assert.fail("no run"), clock: { attach: { start: () => touched.push("attach"), end: () => touched.push("detach") }, work: { start: () => touched.push("work"), end: () => touched.push("done") } } });
  t.after(() => front.close());

  const quits = await frontClient(front.port, sessionToken);
  const stays = await frontClient(front.port, sessionToken);
  const drops = await frontClient(front.port, sessionToken);
  quits.ws.close(1000, "bye");
  drops.ws._socket.destroy();
  for (const end = Date.now() + 5_000; touched.filter((x) => x === "detach").length < 2; await new Promise((resolve) => setTimeout(resolve, 10))) if (Date.now() > end) throw new Error(`timed out: ${touched}`);
  assert.deepEqual(touched, ["attach", "attach", "attach", "detach", "detach"], "each TUI an attach, each end its detach, once");
  stays.send({ id: 1, method: "account/read", params: {} });
  await stays.until(() => stays.got.some((m) => m.id === 1));
  assert.equal(stays.got.find((m) => m.id === 1).result.echoed, "account/read", "the TUI left still reaches app-server");

  const [code, reason] = await new Promise((resolve) => {
    stays.ws.once("close", (c, r) => resolve([c, r.toString()]));
    app.end();
  });
  assert.equal(code, 1011);
  assert.match(reason, /^app-server ended: /);
  assert.deepEqual(touched.slice(-1), ["detach"]);
});

test("the session's front gives each thread the TUI starts its rollout at once (an item Codex keeps from the model), so the TUI can resume it after its connection drops", { timeout: 30_000 }, async (t) => {
  const sessionToken = token();
  const app = await standInAppServer(t);
  const front = await startCodexFront({ upstream: app.upstream, token: sessionToken, bind: "127.0.0.1", cwd: "/workspace", run: async () => assert.fail("no run") });
  t.after(() => front.close());
  const client = await frontClient(front.port, sessionToken);
  t.after(() => client.ws.terminate());
  const injects = () => app.got.filter((m) => m.method === "thread/inject_items");

  client.send({ id: 1, method: "thread/start", params: { cwd: "/workspace/app" } });
  await client.until(() => client.got.some((m) => m.id === 1));
  assert.equal(client.got.find((m) => m.id === 1).result.thread.id, "th-1", "the start's answer passes as it is");
  client.send({ id: 2, method: "turn/start", params: { threadId: "th-1", input: [] } });
  await client.until(() => client.got.some((m) => m.id === 2));
  assert.deepEqual(injects().map((m) => m.params), [{ threadId: "th-1", items: [{ type: "other" }] }], "one item of type other, the one Codex never sends the model");
  assert.ok(app.got.indexOf(injects()[0]) < app.got.findIndex((m) => m.method === "turn/start"), "sent before anything the TUI sends about the thread");

  // A start app-server refuses, a resume's answer and a thread/started notice name no new thread of the TUI's: no item.
  client.send({ id: 3, method: "thread/start", params: { cwd: "/workspace/nowhere" } });
  client.send({ id: 4, method: "thread/resume", params: { threadId: "th-9" } });
  await client.until(() => [3, 4].every((id) => client.got.some((m) => m.id === id)));
  assert.equal(client.got.find((m) => m.id === 3).error.message, "no such folder");
  assert.equal(client.got.find((m) => m.id === 4).result.thread.id, "th-9");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(injects().length, 1);
  assert.ok(!client.got.some((m) => typeof m.id === "string" && m.id.startsWith("agentrun-front-")), "app-server's answer to the item never reaches the TUI");
});

test("the session's front judges the token itself (app-server listens on nothing): a wrong one is refused 401, and nothing passes", { timeout: 30_000 }, async (t) => {
  const app = await standInAppServer(t);
  const front = await startCodexFront({ upstream: app.upstream, token: token(), bind: "127.0.0.1", cwd: "/workspace", run: async () => assert.fail("no run") });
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
  assert.match(userShellRecord("pwd", undefined, 1, "result unavailable"), /Exit code: unknown/);
});

test("a person's command's record is cut at a whole character: an emoji the cut would split is left out whole, and counted", () => {
  const emoji = "\u{1F600}";
  const split = userShellRecord("cat notes.md", 0, 1, `${"a".repeat(RECORD_CHARS - 1)}${emoji}tail`);
  assert.equal(split.isWellFormed(), true, "no half character, which app-server would refuse with the whole record");
  assert.match(split, new RegExp(`\\n${"a".repeat(RECORD_CHARS - 1)}\\n\\[\\.\\.\\. 6 more characters not kept\\]`), "the emoji and the rest are counted as not kept");
  const fits = userShellRecord("cat notes.md", 0, 1, `${"a".repeat(RECORD_CHARS - 2)}${emoji}tail`);
  assert.match(fits, new RegExp(`${emoji}\\n\\[\\.\\.\\. 4 more characters not kept\\]`), "an emoji that fits whole is kept");
  const lone = userShellRecord("cat notes.md", 0, 1, `${"a".repeat(RECORD_CHARS - 1)}\ud83dbc`);
  assert.match(lone, /\[\.\.\. 2 more characters not kept\]/, "half a character already in the output is no pair: the cut stays where it was");
});

test("the session's config names the model by its own id (a gateway's provider/model route stays the proxy's) and carries the run's effort when it has one", () => {
  const config = sessionConfig({ model: "openai/gpt-6.1-sol", effort: "high", proxyUrl: "http://127.0.0.1:9", keyEnv: "K" });
  assert.match(config, /^model = "gpt-6\.1-sol"\nmodel_reasoning_effort = "high"\nmodel_provider = "agentrun"$/m, "Codex shows and sizes the model it knows, at the run's effort");
  assert.match(config, /^base_url = "http:\/\/127\.0\.0\.1:9\/v1"\nenv_key = "K"$/m, "every request through the run's model proxy");
  assert.match(sessionConfig({ model: "gpt-6-luna", proxyUrl: "http://x", keyEnv: "K" }), /^model = "gpt-6-luna"\nmodel_provider = "agentrun"$/m, "no effort: the model's own default, none written");
});

test("the session's config turns Codex's sub-agents off with no setting or one that says off, so a V2 model is never told it can spawn agents the policy never offers", () => {
  assert.match(sessionConfig({ model: "openai/gpt-6.1-sol", proxyUrl: "http://x", keyEnv: "K" }), /^\[agents\]\nenabled = false\nmax_depth = 0$/m);
  const off = sessionConfig({ model: "openai/gpt-6.1-sol", proxyUrl: "http://x", keyEnv: "K", subagents: { enabled: false, maxDepth: 1, maxThreads: 4 } });
  assert.match(off, /^\[agents\]\nenabled = false\nmax_depth = 0\n$/m);
  assert.doesNotMatch(off, /max_concurrent_threads_per_session/);
});

test("the session's config turns Codex's sub-agents on from the setting: depth and Codex 0.172's thread cap (sub-agents at once, the root not counted)", () => {
  const on = sessionConfig({ model: "openai/gpt-6.1-sol", proxyUrl: "http://x", keyEnv: "K", subagents: { enabled: true, maxDepth: 1, maxThreads: 3 } });
  assert.match(on, /^\[agents\]\nenabled = true\nmax_depth = 1\nmax_concurrent_threads_per_session = 3\n$/m);
  assert.equal(on.match(/^\[agents\]$/gm).length, 1, "one agents table");
});

test("a session's sub-agents setting reaches both its proxy's policy and its config.toml (codexPaneSetup, what codexAttach runs on its options): Codex's collaboration tools only when on, for a code-mode model too", async () => {
  const { codexPolicy } = await import("@parcha/agentrun-harness-codex");
  const carrier = { type: "additional_tools", id: "at_1", role: "developer", tools: [
    { type: "namespace", name: "functions", description: "", tools: [{ type: "custom", name: "exec", format: { type: "text" } }, { type: "function", name: "wait", parameters: {} }] },
    { type: "namespace", name: "collaboration", description: "", tools: ["spawn_agent", "wait_agent", "send_message", "followup_task", "interrupt_agent", "list_agents"].map((name) => ({ type: "function", name, parameters: {} })) },
  ] };
  const body = { model: "gpt-6.1-sol", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }, carrier], tools: [{ type: "function", name: "spawn_agent", parameters: {} }], stream: true };
  const setupOf = (subagents) => codexPaneSetup({ model: { model: "gpt-6.1-sol" }, ...(subagents ? { subagents } : {}) }, codexPolicy);
  const namespaces = (setup) => attachPolicy(setup.policy).apply(body, { method: "POST", path: "/v1/responses" }, undefined)
    .input.find((item) => item.type === "additional_tools").tools.map((namespace) => [namespace.name, namespace.tools.map((tool) => tool.name)]);
  const agents = (setup) => setup.config("http://127.0.0.1:1/v1", "KEY").split("\n[agents]\n")[1].split("\n\n")[0].split("\n");
  const off = setupOf({ enabled: false, maxDepth: 1, maxThreads: 4 });
  assert.deepEqual(namespaces(off), [["functions", ["exec", "wait"]]], "off: as before, exec and wait alone");
  assert.deepEqual(agents(off), ["enabled = false", "max_depth = 0"]);
  const none = setupOf(undefined);
  assert.deepEqual(namespaces(none), [["functions", ["exec", "wait"]]], "no setting: as before");
  assert.deepEqual(agents(none), ["enabled = false", "max_depth = 0"]);
  const on = setupOf({ enabled: true, maxDepth: 1, maxThreads: 6 });
  assert.deepEqual(namespaces(on), [["functions", ["exec", "wait"]], ["collaboration", ["spawn_agent", "wait_agent", "send_message", "followup_task", "interrupt_agent", "list_agents"]]]);
  assert.deepEqual(agents(on), ["enabled = true", "max_depth = 1", "max_concurrent_threads_per_session = 6"]);
  // The caller's own policy maker (a test's) stands in for Codex's, setting or not.
  const own = () => ({ apply: (b) => b });
  assert.equal(codexPaneSetup({ model: { model: "gpt-6.1-sol" }, subagents: { enabled: true, maxDepth: 1, maxThreads: 4 }, policy: own }, codexPolicy).policy, own);
});


test("the session's front answers /model's list with the session's model alone, no upgrade offered: the run's proxy would send any other on the run's model", { timeout: 30_000 }, async (t) => {
  const sessionToken = token();
  const app = await standInAppServer(t);
  const front = await startCodexFront({ upstream: app.upstream, token: sessionToken, bind: "127.0.0.1", cwd: "/workspace", model: "gpt-old", run: async () => assert.fail("no run") });
  t.after(() => front.close());
  const client = await frontClient(front.port, sessionToken);
  t.after(() => client.ws.terminate());
  client.send({ id: 1, method: "model/list", params: { includeHidden: true } });
  await client.until(() => client.got.some((m) => m.id === 1));
  assert.deepEqual(client.got.find((m) => m.id === 1).result, { data: [{ id: "gpt-old", model: "gpt-old", isDefault: true, upgrade: null, upgradeInfo: null, availabilityNux: null }], nextCursor: null });
  assert.ok(app.got.some((m) => m.method === "model/list"), "app-server's own entry for it: its name, efforts and the rest");

  const other = await startCodexFront({ upstream: app.upstream, token: sessionToken, bind: "127.0.0.1", cwd: "/workspace", model: "not-listed", run: async () => assert.fail("no run") });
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
