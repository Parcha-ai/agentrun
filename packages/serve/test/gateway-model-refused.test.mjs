// A gateway that refuses a run's model (OpenRouter's 400 "<id> is not a valid model ID", with its own JSON and a user id)
// ends the run in serve's words naming the model, code run_failed. The model proxy answers the run's harness in those
// words in place of the gateway's body, so the body is written nowhere: not in the run's events, its timeline, its
// error, the store, its files, or the server's log.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { scratchHold } from "../dist/store/scratch-hold.js";
import { scratchFolder } from "../dist/workspace/paths.js";
import { stranger } from "./fixtures/stranger.mjs";
import { agent, follow, serve, serverLog, withEnv } from "./support.mjs";

const SERVED = "anthropic/claude-sonnet-5.5";
const USER_ID = "user_fake0000";

/** A gateway that refuses every model request as OpenRouter refuses a model it does not serve. */
async function refusingGateway(t) {
  const asked = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const server = createServer((req, res) => {
    if (stranger(req, res)) return;
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const model = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null")?.model;
      asked.resolve();
      await reply.promise;
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `${model} is not a valid model ID`, code: 400 }, user_id: USER_ID }));
    });
  });
  server.on("connection", (socket) => t.after(() => socket.destroy()));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, asked: asked.promise, refuse: reply.resolve };
}

/** Every byte under `dir`, each file read as text. */
async function everyFile(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) out.push(await readFile(join(entry.parentPath ?? entry.path, entry.name), "latin1"));
  }
  return out.join("\n");
}

test("a run whose model the gateway refuses fails in serve's words naming the model, run_failed; the gateway's body and user id are in no event, row, error, stored byte or log line", { timeout: 90_000 }, async (t) => {
  const gw = await refusingGateway(t);
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL_API_KEY: "fake-test-key", AGENT_MODEL: SERVED, AGENT_MODEL_PRICE: "1,2" });
  const log = serverLog(t);
  const ended = Promise.withResolvers();
  const { api, data } = await serve(t, { faux: undefined, onEvent(event) {
    if (event.type === "ended") ended.resolve(event);
  } });
  const model = "agent-model/gpt-6.1-sol";
  assert.equal((await api("POST", "/agents", agent("sol", { model }))).status, 201);
  const started = await api("POST", "/agents/sol/runs", { input: { content: "What is six times seven?" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  // The gateway request means the harness has opened its scratch. Hold it through the
  // refusal so the runner cannot sweep it between listing the files and reading them.
  const runId = started.body.run_id;
  await gw.asked;
  const { rows, scratch } = await scratchHold(data, runId)(async () => {
    gw.refuse();
    const rows = await follow(api, runId, ["completed", "failed"]);
    return { rows, scratch: await everyFile(scratchFolder(data, "sol", runId)) };
  });

  const { status, error } = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(status, "failed");
  assert.equal(error.code, "run_failed");
  assert.match(error.message, /the model provider does not serve \S*gpt-6\.1-sol \(HTTP 400\): name a model it serves/);

  const timeline = JSON.stringify(rows);
  assert.match(timeline, /does not serve \S*gpt-6\.1-sol/, "the timeline's error row says it in the same words");
  assert.ok(!timeline.includes("agentrun_proxy") && !timeline.includes("model_refused"), `the timeline reads the words alone, not the proxy's answer around them: ${timeline.slice(0, 2000)}`);
  // The timeline can show the failure while the runner is still moving and removing scratch.
  // Its end event follows release. Keep the server open so the scan includes the live store.
  const event = await ended.promise;
  assert.equal(event.runId, started.body.run_id);
  assert.equal(event.status, "failed");
  for (const [where, text] of [["the run's error", JSON.stringify(error)], ["its timeline", timeline], ["the harness scratch", scratch], ["the store and its files", await everyFile(data)], ["the server's log", log.text()]]) {
    assert.ok(!text.includes(USER_ID), `${where} carries no gateway user id`);
    assert.ok(!text.includes("is not a valid model ID"), `${where} carries none of the gateway's words`);
  }
});

test("a gateway's 400 that refuses something other than the model (a context too long) still reaches the run as the provider's error, not as a model refusal", { timeout: 90_000 }, async (t) => {
  const server = createServer((req, res) => {
    if (stranger(req, res)) return;
    req.resume();
    req.on("end", () => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "This request is longer than the context window", code: "context_length_exceeded", param: "input" } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  withEnv(t, { AGENT_MODEL_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, AGENT_MODEL_API_KEY: "fake-test-key", AGENT_MODEL: SERVED, AGENT_MODEL_PRICE: "1,2" });
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("long", {}))).status, 201);
  const started = await api("POST", "/agents/long/runs", { input: { content: "What is six times seven?" } });
  await follow(api, started.body.run_id, ["completed", "failed"]);
  const { error } = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.doesNotMatch(error.message, /does not serve/);
  assert.match(error.message, /context window/);
});
