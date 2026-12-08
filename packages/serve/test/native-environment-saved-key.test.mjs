// A key saved on the server (Settings → Model keys, /v2/settings/tool-keys) is the server's, not the person's: it reaches
// the runs it is saved for, never a local CLI. A local CLI's environment (nativeEnvironment) hands back only the sign-in
// keys set where AgentRun was started, so a saved key named like one of them (ANTHROPIC_API_KEY) is not among them. Fake
// values, against a stand-in for Anthropic's key check.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { PROVIDER_KEYS } from "../dist/model.js";
import { nativeEnvironment } from "../dist/native/environment.js";
import { serve, withEnv } from "./support.mjs";

/** Every model setting and key a host may hold: none reaches the server, so its only model key is the one saved. */
const MODEL_ENV = [...new Set([...Object.values(PROVIDER_KEYS).flat(), "AGENT_MODEL_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN"])];

/** Anthropic's key check (GET /v1/models) on loopback, answering 200. */
async function keyCheckStandIn(t) {
  const server = createServer((req, res) => {
    if (req.method === "GET" && new URL(req.url ?? "/", "http://stand-in").pathname === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ type: "model", id: "claude-sonnet-5-5", display_name: "Claude", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: null, last_id: null }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("a model key saved on the server, named as a local CLI's own sign-in key, never reaches a local CLI's environment", { timeout: 60_000 }, async (t) => {
  const canary = `not-a-secret-canary-saved-${process.pid}`;
  withEnv(t, { ANTHROPIC_BASE_URL: await keyCheckStandIn(t) }, MODEL_ENV);
  assert.equal(nativeEnvironment().ANTHROPIC_API_KEY, undefined, "no Anthropic key is set where this test's AgentRun starts");
  const { api } = await serve(t, { faux: undefined, harnesses: false, runner: false });
  const saved = await api("PUT", "/settings/tool-keys/anthropic", { values: { ANTHROPIC_API_KEY: canary } });
  assert.equal(saved.status, 204, `the key is saved on the server: ${JSON.stringify(saved.body)}`);
  const env = nativeEnvironment();
  assert.equal(env.ANTHROPIC_API_KEY, undefined, "the key saved on the server reached the local CLI's environment");
  assert.deepEqual(Object.keys(env).filter((name) => env[name] === canary), [], "no variable of the local CLI's environment holds the saved key");
});
