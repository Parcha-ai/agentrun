// A served codex run whose runner is replaced between two messages: the next runner counts the reasoning the first one's
// answer sealed at that answer's output, read from the run's record, and the record's hashes are in nothing the server
// serves of the run. The stand-in for Codex's app-server, a gateway on loopback, no network.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { agent, builtConsole, follow, journalOf, scratch, serve, startInProcessRunner } from "./support.mjs";

const SEALED = randomBytes(30_000).toString("base64");
const HASH = createHash("sha256").update(SEALED).digest("base64");

/** A gateway whose first answer seals its reasoning; every answer says one line. */
async function gateway(t) {
  const seen = [];
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body || "{}"));
    const reasoning = seen.length === 1 ? [{ type: "response.output_item.done", item: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: SEALED } }] : [];
    const events = [...reasoning, { type: "response.output_text.delta", delta: "Codex answered." }, { type: "response.completed", response: { usage: { input_tokens: 1000, output_tokens: 100 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { seen, origin: `http://127.0.0.1:${server.address().port}` };
}

/** A share host, on a built console's share page as Vite builds it: its port, and a token of this test's own. */
async function shareHost(t) {
  const console = await builtConsole(t);
  await writeFile(join(console, "share.html"), '<!doctype html><html lang="en"><head><title>Shared run</title></head><body><div id="root"></div></body></html>\n');
  const token = `share-test-${randomBytes(20).toString("hex")}`;
  const { port } = await serve(t, { runner: false, shareHost: true, tokens: [{ id: "alice", token }], publicUrl: "https://agentrun.example", console });
  const send = async (path, init = {}) => {
    const answer = await fetch(`http://127.0.0.1:${port}${path}`, init);
    return { status: answer.status, text: await answer.text() };
  };
  return { send, token };
}

test("a replaced runner counts a served run's sealed reasoning at its answer's output, and serves none of its hashes", { timeout: 180_000 }, async (t) => {
  const gw = await gateway(t);
  const standIn = fileURLToPath(new URL("codex-stand-in.mjs", `file://${await scratch(t)}/`));
  await copyStandIn(standIn);
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, {
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "responses" } }),
    AGENT_MODEL_BASE_URL: gw.origin,
    AGENT_MODEL: "openai/gpt-6.1-sol",
    AGENT_MODEL_API_KEY: "not-a-secret-gateway",
    AGENT_MODEL_PRICE: "1,2,0.5",
  });
  const { api, data } = await serve(t, { faux: undefined, runner: false });
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
  const logged = [];
  const runner = async () => {
    const close = await startInProcessRunner(data, { childRuns: { log: (line) => logged.push(line) } });
    let closed;
    const once = () => (closed ??= close());
    t.after(once);
    return once;
  };

  const first = await runner();
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." }, max_cost_usd: 5 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const { after } = await follow(api, id, ["completed"], { deadlineMs: 60_000 });
  await first();
  await runner();
  const message = await api("POST", `/runs/${id}/messages`, { content: "Say it again." });
  assert.equal(message.status, 202, JSON.stringify(message.body));
  await follow(api, id, ["completed"], { after, deadlineMs: 60_000 });

  assert.ok(gw.seen[1].input.some((item) => item.encrypted_content === SEALED), "the second request carries the sealed piece back");
  // The answer's record keeps the hash, and the next runner counted the piece by it.
  assert.deepEqual(journalOf(data, id).filter((entry) => entry.kind === "runner.turn").map((entry) => entry.data.sealed), [[HASH], undefined]);
  const bounds = logged.join("\n").split("\n").filter((line) => line.includes("input bound"));
  assert.equal(bounds.length, 2, logged.join("\n").slice(-3000));
  assert.match(bounds[1], /matched\W+1\b/);

  // Nothing the server serves of the run says the hash.
  for (const path of [`/runs/${id}`, `/runs/${id}/timeline`, `/runs/${id}/export`, `/runs/${id}/trace`, `/runs/${id}/changes`, `/runs/${id}/usage`, "/runs", "/usage"]) {
    const answer = await api("GET", path);
    const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
    assert.equal(answer.status, 200, `${path}: ${text.slice(0, 300)}`);
    assert.ok(!text.includes(HASH) && !text.includes(JSON.stringify(HASH).slice(1, -1)), path);
  }
  assert.ok(!logged.join("\n").includes(HASH), "nor any log line");

  // The run's exported record, published: the shared run's page and the bundle it draws.
  const exported = await api("GET", `/runs/${id}/export`);
  assert.equal(exported.status, 200);
  const record = typeof exported.body === "string" ? exported.body : JSON.stringify(exported.body);
  assert.match(record, /Codex answered\./, "it is this run's record");
  const host = await shareHost(t);
  const published = await host.send("/r/v2/shares", { method: "POST", headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" }, body: record });
  assert.equal(published.status, 201, published.text);
  const share = JSON.parse(published.text).id;
  for (const path of [`/r/${share}`, `/r/${share}/bundle.json`]) {
    const answer = await host.send(path);
    assert.equal(answer.status, 200, `${path}: ${answer.text.slice(0, 300)}`);
    if (path.endsWith(".json")) assert.match(answer.text, /Codex answered\./);
    assert.ok(!answer.text.includes(HASH) && !answer.text.includes(JSON.stringify(HASH).slice(1, -1)), path);
  }
});
