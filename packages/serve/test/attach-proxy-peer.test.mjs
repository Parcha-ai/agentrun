// A Codex pane's and a pi pane's model proxy take their key from the pane's own process alone (runner/codex-attach.ts:
// app-server; runner/pi-attach.ts: pi), as a terminal pane's does (pty-pane-peer.test.mjs). Another local process that
// holds the key (read from that process's environment) is refused where the host enforces the proxy's peer check
// (AGENTRUN_MODEL_PROXY_PEER_CHECK=enforce); the pane's process is answered, Codex's on its own or in the pane's jail,
// which starts it as its child. Stand-ins for app-server (fixtures/fake-codex-app-server.mjs) and pi
// (fixtures/fake-pi-proxy-caller.mjs), each sending one model request at start, and a loopback model. Linux alone: the
// check reads /proc.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { descendantEnvs } from "./fixtures/descendants.mjs";

const { startCodexAttach } = await import("../dist/runner/codex-attach.js");
const { startPiAttach } = await import("../dist/runner/pi-attach.js");

const CALLER = fileURLToPath(new URL("./fixtures/pane-proxy-caller.mjs", import.meta.url));
const APP_SERVER = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
const PI = fileURLToPath(new URL("./fixtures/fake-pi-proxy-caller.mjs", import.meta.url));
const STAND_IN_JAIL = fileURLToPath(new URL("./fixtures/fake-pane-jail.mjs", import.meta.url));
// The stand-ins and the stand-in jail run on node from their PATH (#!/usr/bin/env node).
const PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;
const skip = process.platform !== "linux" ? "the peer check reads Linux's /proc" : false;

const scratch = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
async function until(check, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const enforce = (t) => {
  const before = process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK;
  process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = "enforce";
  t.after(() => (before === undefined ? delete process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK : (process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = before)));
};
/** The value of `name` in the environment of a process of this test's that holds `match` (the pane's process). */
const keyOf = (match, name) => (descendantEnvs(match) ?? []).map((env) => new RegExp(`(?:^|\\0)${name}=([^\\0]+)`).exec(env)?.[1]).find(Boolean);
/** The stand-in caller run as another local process (not the pane's), with the pane's key: its answer. */
async function outsider(t, base, env) {
  const out = join(base, "outsider.json");
  const child = spawn(process.execPath, [CALLER], { env: { PATH, ...env, CALLER_OUT: out }, stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  return until(() => existsSync(out) && readFileSync(out, "utf8") && JSON.parse(readFileSync(out, "utf8")), "the outsider's answer");
}
const refusedLogged = (lines, key) => {
  assert.ok(lines.some((line) => /refused the session's key from a process that is not the session's/.test(line)), "the refusal is logged");
  assert.ok(!lines.join("\n").includes(key), "never with the key");
};

for (const [where, jail] of [["on its own", "/nonexistent/agentrun-jail"], ["in the pane's jail", STAND_IN_JAIL]]) {
  test(`a Codex pane's model proxy answers app-server, ${where}, and refuses another local process that holds its key`, { skip, timeout: 120_000 }, async (t) => {
    enforce(t);
    const base = scratch(t, "codex-attach-peer");
    const requests = [];
    const gateway = createServer(async (req, res) => {
      for await (const _ of req);
      if (req.method !== "POST" || !req.url.endsWith("/responses")) return void res.writeHead(404).end();
      requests.push(req.url);
      const events = [
        { type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } },
        { type: "response.completed", response: { id: "r1", object: "response", status: "completed", usage: { input_tokens: 10, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } } },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
    await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => gateway.close(resolve)));
    const home = join(base, "home");
    const lines = [];
    const session = await startCodexAttach({
      runId: "run-codex-peer",
      makeBox: async () => {
        throw new Error("no sandbox in this test");
      },
      home,
      dir: join(base, "dir"),
      model: { model: "gpt-5.4-mini", origin: `http://127.0.0.1:${gateway.address().port}`, credential: async () => "not-a-key" },
      hooks: { beforeRequest: async () => ({}), afterRequest: async () => undefined },
      hand: { put: async () => true, drop: async () => undefined },
      binary: APP_SERVER,
      boxBinary: "/fake/codex",
      jail,
      path: PATH,
      log: (line) => lines.push(line),
    });
    t.after(() => session.stop());
    assert.match(lines.join("\n"), jail === STAND_IN_JAIL ? /codex-attach: pane_isolation: B\b/ : /codex-attach: pane_isolation: none\b/);
    const log = join(home, "stand-in.log");
    const answered = await until(() => existsSync(log) && /model answered .*/.exec(readFileSync(log, "utf8"))?.[0], "app-server's model answer").catch((error) => {
      throw new Error(`${error.message}; the pane said: ${lines.slice(-20).join(" | ")}`);
    });
    assert.match(answered, /^model answered 200 /, `app-server is answered: ${answered}; ${lines.filter((line) => /model/.test(line)).join(" | ")}`);
    const asked = requests.length;
    const key = keyOf(home, "AGENTRUN_SESSION_MODEL_KEY");
    assert.ok(key, "app-server's environment holds the key");
    const url = /base_url = "([^"]+)"/.exec(readFileSync(join(home, "config.toml"), "utf8"))[1];
    const other = await outsider(t, base, { CALLER_API: "responses", CALLER_URL: url, CALLER_KEY: key, CALLER_MODEL: "gpt-5.4-mini" });
    assert.equal(other.status, 403, `another process with the key is refused: ${JSON.stringify(other)}`);
    assert.equal(requests.length, asked, "nothing of its request reached the provider");
    refusedLogged(lines, key);
  });
}

test("a pi pane's model proxy answers pi and refuses another local process that holds its key", { skip, timeout: 120_000 }, async (t) => {
  enforce(t);
  const base = scratch(t, "pi-attach-peer");
  const model = await fakeAnthropic({ reply: () => ({ text: "ok" }) });
  t.after(() => model.close());
  const agentDir = join(base, "agent");
  mkdirSync(agentDir, { recursive: true });
  const lines = [];
  const MODEL = "claude-sonnet-4-5";
  const session = await startPiAttach({
    runId: "run-pi-peer",
    makeBox: async () => {
      throw new Error("no sandbox in this test");
    },
    agentDir,
    dir: join(base, "dir"),
    route: { provider: { api: "anthropic-messages", origin: model.url, credential: () => "provider-key", auth: "x-api-key" }, model: MODEL },
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => undefined },
    hand: { put: async () => true, drop: async () => undefined },
    binary: PI,
    path: PATH,
    log: (line) => lines.push(line),
  });
  t.after(() => session.stop());
  const out = join(agentDir, "caller.json");
  const pi = await until(() => existsSync(out) && readFileSync(out, "utf8") && JSON.parse(readFileSync(out, "utf8")), "pi's model answer").catch((error) => {
    throw new Error(`${error.message}; the pane said: ${lines.slice(-20).join(" | ")}`);
  });
  assert.equal(pi.status, 200, `pi is answered: ${JSON.stringify(pi)}; ${lines.filter((line) => /model/.test(line)).join(" | ")}`);
  const asked = model.messages().length;
  const key = keyOf(agentDir, "AGENTRUN_PANE_MODEL_KEY");
  assert.ok(key, "pi's environment holds the key");
  const url = Object.values(JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")).providers)[0].baseUrl;
  const other = await outsider(t, base, { CALLER_URL: url, CALLER_KEY: key, CALLER_MODEL: MODEL });
  assert.equal(other.status, 403, `another process with the key is refused: ${JSON.stringify(other)}`);
  assert.equal(model.messages().length, asked, "nothing of its request reached the provider");
  refusedLogged(lines, key);
});
