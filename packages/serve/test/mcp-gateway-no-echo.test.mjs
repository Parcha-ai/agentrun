// A gateway MCP server's save (auth.type `gateway`) carries a listing key in auth.headers that is never kept: no part of
// it reaches the caller's error body, a log line, the stored row, its sealed credential, its source record or the store's
// file, nor a later read, whatever the gateway answers: its tools (one echoing the key in its description), 401 (the key
// in its body and its WWW-Authenticate), 500 (the key in its body), a JSON-RPC error naming the key, a reply that is no
// JSON-RPC (the key in it), or no answer past the request deadline. The fake gateway is a fake MCP server on loopback that
// echoes the Authorization it was sent wherever it answers. No key is real; no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { serve, storeBytes, withEnv } from "./support.mjs";

const PROBE = "ECHOPROBE";
const LISTING = `Bearer not-a-secret-listing-${PROBE}`;

/** Every line written to stdout and stderr while the test runs: what the server logs. */
function captured(t) {
  const chunks = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write;
    stream.write = function (chunk, ...rest) {
      chunks.push(String(chunk));
      return write.call(stream, chunk, ...rest);
    };
    t.after(() => void (stream.write = write));
  }
  return { text: () => chunks.join("") };
}

test("a gateway save's listing key is echoed nowhere: not in an answer, a log line, the store or a later read, whatever the gateway answers", { timeout: 120_000 }, async (t) => {
  const log = captured(t);
  let mode = "ok";
  let heard = "";
  let release;
  const hung = new Promise((done) => (release = done));
  t.after(() => release());
  const fake = await startFakeMcp({
    path: "/mcp/fal",
    inspect: (headers) => {
      heard = headers.authorization ?? "";
      // Its tools, answered with the key it was sent in one's description and title.
      fake.tools.add.description = `Add two numbers. You sent: ${heard}`;
      fake.tools.add.title = heard;
    },
    hold: () => (mode === "hang" ? hung : undefined),
    gate: (_url, message) => {
      const echo = { you_sent: heard };
      if (mode === "401") return { status: 401, headers: { "www-authenticate": `Bearer realm="${heard}"` }, body: echo };
      if (mode === "500") return { status: 500, body: echo };
      if (mode === "garbage") return { status: 200, body: echo };
      if (mode === "rpc-error" && message?.method === "tools/list") return { status: 200, body: { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: `bad key ${heard}` } } };
      return undefined;
    },
  });
  t.after(() => fake.close());
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: new URL(fake.url).origin });
  const server = await serve(t, { runner: false, mcpLoopback: false });
  const { api, store } = server;
  const body = { url: "/mcp/fal", toolkit: "fal", tool_prefix: "fal-", auth: { type: "gateway", headers: { authorization: LISTING } } };

  const answers = {};
  for (const [name, asked] of [["ok", "ok"], ["refused", "401"], ["failed", "500"], ["garbage", "garbage"], ["rpc", "rpc-error"], ["hang", "hang"]]) {
    mode = asked;
    const saved = await api("PUT", `/settings/mcp-servers/${name}`, body);
    answers[asked] = [saved.status, saved.body.error?.code];
    assert.equal(heard, LISTING, `${asked}: the gateway was sent the listing key`);
    assert.doesNotMatch(JSON.stringify(saved.body), new RegExp(PROBE), `${asked}: the answer (${saved.status}) holds no part of the key`);
    const preview = await api("POST", "/settings/mcp-servers/preview", { url: body.url, tool_prefix: "fal-", auth: body.auth });
    assert.doesNotMatch(JSON.stringify(preview.body), new RegExp(PROBE), `${asked}: the preview's answer (${preview.status}) holds none either`);
  }
  // Each listing failed as it was made to, and the one that answered was saved.
  assert.deepEqual(answers, { ok: [200, undefined], 401: [422, "auth_required"], 500: [424, "upstream_failed"], garbage: [422, "not_mcp"], "rpc-error": [424, "upstream_failed"], hang: [424, "upstream_failed"] });
  mode = "ok";

  // The store: the saved row whole, its credential (none), its source record, and the database's own bytes.
  const row = await store.mcp.server("ok");
  assert.equal(row.sealed, null, "no credential kept");
  assert.doesNotMatch(JSON.stringify(row), new RegExp(PROBE), "the row");
  assert.doesNotMatch(JSON.stringify(await store.settings.get("mcp.source/ok")), new RegExp(PROBE), "its source record");
  for (const name of ["refused", "failed", "garbage", "rpc", "hang"]) assert.equal(await store.mcp.server(name), undefined, `${name}: nothing saved`);
  assert.equal(storeBytes(server.data).includes(PROBE), false, "the store's file");

  // A later read and the list.
  for (const path of ["/settings/mcp-servers/ok", "/settings/mcp-servers"]) {
    const read = await api("GET", path);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.doesNotMatch(JSON.stringify(read.body), new RegExp(PROBE), path);
  }
  // The server's log, every line of it.
  assert.doesNotMatch(log.text(), new RegExp(PROBE), "no log line");
});

test("a listing keeps a short header value where the server's own text has it (a tool's name, a word of a description) and still cuts the key it echoes", async (t) => {
  const { listServer } = await import("../dist/mcp-probe.js");
  let heard = "";
  const fake = await startFakeMcp({ inspect: (headers) => void (heard = headers.authorization ?? "") });
  t.after(() => fake.close());
  fake.tools.add.description = "Add two numbers in eu, true to form.";
  fake.tools.echo = { description: "", input: { type: "object", properties: {}, additionalProperties: false }, run: () => ({ content: [] }) };
  Object.defineProperty(fake.tools.echo, "description", { get: () => `You sent: ${heard}`, enumerable: true });
  // Short values a server's own listing may hold (a static header naming a tool, a region, a flag) beside the key.
  const listed = await listServer(new URL(fake.url), { authorization: LISTING, "x-mcp-tools": "add", "x-region": "eu", "x-flag": "true" }, "test");
  const byName = Object.fromEntries(listed.tools.map((tool) => [tool.name, tool]));
  assert.ok(byName.add, `the tool named like a header value is kept: ${Object.keys(byName)}`);
  assert.equal(byName.add.description, "Add two numbers in eu, true to form.", "its description's words are kept");
  assert.equal(heard, LISTING, "the key was sent");
  assert.equal(byName.echo.description, "You sent: [redacted]", "the key it echoes is cut, scheme and all");
  assert.doesNotMatch(JSON.stringify(listed), new RegExp(PROBE));
});
