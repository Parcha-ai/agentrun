// EXPERIMENTAL (runner/codex-attach.ts): an attached Codex session's model proxy takes its key from app-server alone, as a
// terminal pane's takes it from its CLI (pty-pane-peer.test.mjs). Another local process that holds the key (read from
// app-server's environment) is refused under the host's peer check (AGENTRUN_MODEL_PROXY_PEER_CHECK, peerModeOf), and
// app-server is answered however it is started: on its own, as the pane's jail's child, as the network-only jail's, or on
// an account of its own. A stand-in app-server (fixtures/fake-codex-app-server.mjs) sends one model request at start, to a
// loopback model. Linux alone: the check reads /proc.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { descendantEnvs } from "./fixtures/descendants.mjs";
import { endsWith } from "./fixtures/endings.mjs";

const { startCodexAttach } = await import("../dist/runner/codex-attach.js");

const CALLER = fileURLToPath(new URL("./fixtures/pane-proxy-caller.mjs", import.meta.url));
const APP_SERVER = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
const STAND_IN_JAIL = fileURLToPath(new URL("./fixtures/fake-pane-jail.mjs", import.meta.url));
const NO_JAIL = "/nonexistent/agentrun-jail";
// The stand-ins run on node from their PATH (#!/usr/bin/env node).
const PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;
const MODEL = "gpt-5.4-mini";
const PEER_CHECK = "AGENTRUN_MODEL_PROXY_PEER_CHECK";
const skip = process.platform !== "linux" ? "the peer check reads Linux's /proc" : false;

const scratch = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`));
  endsWith(t, () => rmSync(dir, { recursive: true, force: true }));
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
const script = (dir, name, body) => {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};
const quoted = (value) => JSON.stringify(value);

/** A host with no tier for app-server, whose network-only jail holds: app-server is that jail's child. */
const networkOnlyJail = (dir) => script(dir, "jail-network", `if [ "$2" != --network-only ]; then echo "agentrun-jail: gate: Landlock is not available here; nothing ran" >&2; exit 126; fi\nexec ${quoted(process.execPath)} ${quoted(STAND_IN_JAIL)} "$@"`);
/** A reserved account of uid `uid` (pane-loop's paneSlot). Its helper runs the program in its own place, as this user: a
 *  test can't start a process as another one. */
const reserved = (dir, uid) => {
  const helper = script(dir, "helper", 'shift 3\nexec "$@"');
  return { root: dir, uid, prepare: async () => ({ helper, slot: 0, uid, kill: async () => undefined }), share: async () => false, stopProcesses: async () => undefined, release: async () => undefined };
};

/** A session under the peer check's `setting` (undefined: unset), started with the jail `jail` makes in its folder and,
 *  with `uid`, on a reserved account: app-server's model answer, then the answer to another process of this user's that
 *  sends the key app-server holds. */
async function bothCallers(t, { setting, jail = () => NO_JAIL, uid } = {}) {
  const before = process.env[PEER_CHECK];
  if (setting === undefined) delete process.env[PEER_CHECK];
  else process.env[PEER_CHECK] = setting;
  endsWith(t, () => (before === undefined ? delete process.env[PEER_CHECK] : (process.env[PEER_CHECK] = before)));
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
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  endsWith(t, () => gateway.close());
  const home = join(base, "home");
  const lines = [];
  const session = await startCodexAttach({
    runId: "run-codex-peer",
    // An owner-only server, so a host that can't give a pane its jail still runs one.
    serverFacts: () => ({ host: "127.0.0.1" }),
    claim: { signal: new AbortController().signal, underClaim: (operation) => operation() },
    makeBox: async () => {
      throw new Error("no sandbox in this test");
    },
    home,
    dir: join(base, "dir"),
    model: { model: MODEL, origin: `http://127.0.0.1:${gateway.address().port}`, credential: async () => "not-a-key" },
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => undefined },
    hand: { put: async () => true, drop: async () => undefined },
    binary: APP_SERVER,
    boxBinary: "/fake/codex",
    jail: jail(base),
    ...(uid === undefined ? {} : { paneSlot: reserved(base, uid) }),
    path: PATH,
    log: (line) => lines.push(line),
  });
  endsWith(t, () => session.stop());
  const said = () => lines.slice(-20).join(" | ");
  const log = join(home, "stand-in.log");
  const answered = await until(() => existsSync(log) && /model answered (\S+)/.exec(readFileSync(log, "utf8"))?.[1], "app-server's model answer").catch((error) => {
    throw new Error(`${error.message}; the session said: ${said()}`);
  });
  const asked = requests.length;
  const key = (descendantEnvs(home) ?? []).map((env) => /(?:^|\0)AGENTRUN_SESSION_MODEL_KEY=([^\0]+)/.exec(env)?.[1]).find(Boolean);
  assert.ok(key, "app-server's environment holds the key");
  const url = /base_url = "([^"]+)"/.exec(readFileSync(join(home, "config.toml"), "utf8"))[1];
  const out = join(base, "outsider.json");
  const child = spawn(process.execPath, [CALLER], { env: { PATH, CALLER_API: "responses", CALLER_URL: url, CALLER_KEY: key, CALLER_MODEL: MODEL, CALLER_OUT: out }, stdio: "ignore" });
  endsWith(t, () => child.kill("SIGKILL"));
  const other = await until(() => existsSync(out) && readFileSync(out, "utf8") && JSON.parse(readFileSync(out, "utf8")), "the other process's answer");
  return { appServer: Number(answered), other, reached: requests.length - asked, lines, key, said };
}

/** app-server answered; the other process refused, nothing of its request sent on, and the refusal logged without the key. */
function onlyAppServer({ appServer, other, reached, lines, key, said }) {
  assert.equal(appServer, 200, `app-server is answered: ${said()}`);
  assert.equal(other.status, 403, `another process with the key is refused: ${JSON.stringify(other)}`);
  assert.equal(reached, 0, "nothing of its request reached the provider");
  assert.ok(lines.some((line) => /^codex-attach model: .*refused the session's key from a process that is not the session's/.test(line)), `the refusal is logged: ${said()}`);
  assert.ok(!lines.join("\n").includes(key), "never with the key");
}

for (const [where, jail, isolation] of [
  ["on its own", undefined, /pane_isolation: none\b/],
  ["in the pane's jail", () => STAND_IN_JAIL, /pane_isolation: B\b/],
  ["in the network-only jail", networkOnlyJail, /pane_isolation: none \(.*TCP to its own ports on loopback alone/],
]) {
  test(`an attached Codex session's model proxy answers app-server, ${where}, and refuses another local process that holds its key`, { skip, timeout: 120_000 }, async (t) => {
    const run = await bothCallers(t, { setting: "enforce", jail });
    assert.match(run.lines.join("\n"), isolation);
    onlyAppServer(run);
  });
}

// A slot's uid is never the runner's. Here app-server runs as this user all the same, so both are held to the process check.
test("an attached Codex session's model proxy answers app-server on a reserved account, and refuses another local process that holds its key", { skip, timeout: 120_000 }, async (t) => {
  onlyAppServer(await bothCallers(t, { setting: "enforce", uid: process.getuid() + 1 }));
});

test("with no setting, an attached Codex session's model proxy refuses another local process that holds its key, as every model proxy does", { skip, timeout: 120_000 }, async (t) => {
  onlyAppServer(await bothCallers(t, {}));
});

test("with the setting on log, an attached Codex session's model proxy answers app-server and the other local process", { skip, timeout: 120_000 }, async (t) => {
  const { appServer, other, said } = await bothCallers(t, { setting: "log" });
  assert.equal(appServer, 200, said());
  assert.equal(other.status, 200, JSON.stringify(other));
});
