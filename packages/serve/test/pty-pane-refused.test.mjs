// A PTY pane's model proxy tells its runner of each request of the CLI's it refused before it was sent (its policy's
// refusal: PtyPaneCommon.refused), with the status and words the CLI is answered, so the loop journals it as never sent
// (timeline MODEL_REQUEST_UNSENT) and the CLI's own error for it reads as costing nothing. A request it sends tells
// nothing. Real pseudo-terminals, a stand-in CLI (fixtures/pane-proxy-caller.mjs) and the fake Anthropic API behind the
// proxy. Linux alone: the proxy's peer check reads /proc, and a refusal is told only for the session's own process.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { endsWith } from "./fixtures/endings.mjs";

const { startPtyPane } = await import("../dist/runner/pty-pane.js");
const { PTY_WIRE } = await import("../dist/runner/pty-host.js");
const { claudePanePolicy } = await import("../dist/runner/claude-attach.js");
const { CLAUDE_CLI } = await import("../dist/attach-clis.js");

const MODEL = "claude-sonnet-5-5";
const CALLER = fileURLToPath(new URL("./fixtures/pane-proxy-caller.mjs", import.meta.url));
const skip = process.platform !== "linux" ? "the peer check reads Linux's /proc" : false;

async function until(check, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A pane whose stand-in CLI sends one request for `asked`; what its runner was told was refused, the CLI's answer, and
 *  the requests that reached the provider. */
async function paneAsking(t, asked) {
  const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pty-pane-refused-"));
  endsWith(t, () => rmSync(base, { recursive: true, force: true }));
  const model = await fakeAnthropic({ reply: () => ({ text: "ok" }) });
  endsWith(t, () => model.close());
  const route = { model: MODEL, provider: { api: "anthropic-messages", origin: model.url, credential: () => "provider-key", auth: "x-api-key" } };
  const refused = [];
  const lines = [];
  const out = join(base, "cli.json");
  const pane = await startPtyPane({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "run-pane-refused",
    makeBox: async () => {
      throw new Error("no sandbox in this test");
    },
    dir: join(base, "private"),
    route,
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => undefined },
    refused: (refusal) => refused.push(refusal),
    hand: { put: async () => true, drop: async () => undefined },
    cli: CLAUDE_CLI,
    tag: "pane-refused",
    jailed: { probe: process.execPath, path: dirname(process.execPath), read: [dirname(process.execPath), dirname(CALLER)], write: [base] },
    policy: () => claudePanePolicy(route, ["Bash"]),
    configure: async ({ proxy }) => async () => ({
      file: process.execPath,
      args: [CALLER],
      cwd: base,
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, CALLER_URL: proxy.url, CALLER_KEY: proxy.key, CALLER_MODEL: asked, CALLER_OUT: out },
    }),
    jail: "/nonexistent/agentrun-jail",
    log: (line) => lines.push(line),
  });
  endsWith(t, () => pane.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${pane.host.port}`, { headers: { authorization: `Bearer ${pane.host.token}` } });
  endsWith(t, () => ws.terminate());
  await once(ws, "open");
  ws.send(JSON.stringify({ t: "hello", v: PTY_WIRE, cols: 100, rows: 30 }));
  const cli = await until(() => existsSync(out) && readFileSync(out, "utf8") && JSON.parse(readFileSync(out, "utf8")), "the CLI's answer").catch((error) => {
    throw new Error(`${error.message}; the pane said: ${lines.slice(-20).join(" | ")}`);
  });
  return { cli, refused, sent: model.messages().length };
}

test("a request the pane's proxy refuses before it is sent is told to the runner with the status and words the CLI got, and reaches no provider", { skip, timeout: 120_000 }, async (t) => {
  const run = await paneAsking(t, "claude-haiku-4-5");
  assert.equal(run.sent, 0, "nothing reached the provider");
  assert.equal(run.refused.length, 1, JSON.stringify(run));
  const [refusal] = run.refused;
  assert.equal(refusal.status, run.cli.status, "the status the CLI was answered");
  assert.equal(refusal.message, JSON.parse(run.cli.body).error.message, "the words the CLI was answered");
  assert.match(refusal.message, /pinned/, "the policy's own refusal of a model that is not the session's");
});

test("a request the pane's proxy sends tells the runner of no refusal", { skip, timeout: 120_000 }, async (t) => {
  const run = await paneAsking(t, MODEL);
  assert.equal(run.cli.status, 200, JSON.stringify(run.cli));
  assert.deepEqual(run.refused, []);
});
