import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { mintSecret, verify } from "../dist/standard-webhooks.js";
import { follow, serve, withEnv } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";

const url = "http://public.example/notes.txt";
const flow = {
  v: 2, name: "read-notes",
  schemas: {
    In: { type: "object", required: ["website"], properties: { website: { type: "string" } } },
    Page: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Page", path: "notes" },
  root: { node: "chain", steps: [
    { node: "call", label: "Read notes", via: "tool", tool: "web_fetch", args: { url: "{website}" }, out: "Page", as: "notes", deadline_s: 60 },
  ] },
};

// A faux run has no model key. The host still receives its shadow result check, even with page and MCP checks off.
for (const child of [false, true]) {
  for (const workflow of [false, true]) {
    const kind = workflow ? "workflow" : "agent";
    test(`${kind} fetch uses a signed result check with the run's identity in the ${child ? "child" : "local"} runner`, { timeout: 120_000 }, async t => {
      withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_PAGE_GUARD: "off", AGENTRUN_RESULT_GUARD: "off" });
      const secret = mintSecret();
      const hook = await hookServer(t, res => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ verdict: "allow" })));
      const { api } = await serve(t, {
        fauxWeb: new URL("./fixtures/faux-web.mjs", import.meta.url).pathname,
        launchHook: { url: hook.url, secret },
        ...(child ? { childRuns: {} } : {}),
      });
      const id = "reader";
      const definition = {
        id, name: id, tools: ["web_fetch"], tool_settings: { web_fetch: { provider: "kernel" } },
        ...(workflow ? { workflow: flow } : { instructions: "Read." }),
      };
      const saved = await api("POST", "/agents", { definition });
      assert.equal(saved.status, 201, JSON.stringify(saved.body));
      const input = workflow ? { website: url } : { content: `Fetch these pages with web_fetch: ${JSON.stringify([url])}` };
      const labels = { batch: "blue" };
      const started = await api("POST", `/agents/${id}/runs`, { input, labels });
      assert.equal(started.status, 202, JSON.stringify(started.body));
      const runId = started.body.run_id;
      await follow(api, runId, ["completed"], { deadlineMs: 60_000 });
      const results = hook.got.filter(({ sent }) => sent.kind === "connector_result");
      assert.equal(results.length, 1);
      const [{ headers, body, sent }] = results;
      assert.equal(verify(secret, headers, body, Date.now()), undefined);
      assert.deepEqual(sent, {
        event_id: headers["webhook-id"], kind: "connector_result", agent_id: id, run_id: runId, labels,
        tool: "web_fetch", arguments: { host: "public.example", path: "/notes.txt" },
        result_text: "Plain notes.", result_chars: 12,
      });
    });
  }
}
