// A hosted server answers a bare 404 `{"detail":"Not Found"}` to a start, and to a read of the saved MCP servers, from a
// key that may only deploy. The CLI says what to do instead, never the bare body; every other 404 keeps its words.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runLocal } from "../lib/cli.mjs";
import { CODEX } from "../lib/codex.mjs";
import { spoken } from "../lib/pane.mjs";
import * as target from "../lib/target.mjs";
import { keptEnv, removeAtEnd } from "./support.mjs";

const BIN = new URL("../bin/agentrun.mjs", import.meta.url).pathname;
const BARE = { detail: "Not Found" };

/** A stand-in server answering every request with `status` and `body` (a string goes as a page); the read of agent a1
 *  or mine answers, as a key that may deploy gets it, and what `more` gives for a request (its method and path) goes in
 *  place of the rest. `sent` lists the requests. */
async function server(t, body, status = 404, more = () => undefined) {
  const sent = [];
  const http = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      sent.push(`${req.method} ${req.url}`);
      const agent = req.method === "GET" && ["/v2/agents/a1", "/v2/agents/mine"].includes(req.url);
      const other = more(req.method, req.url.replace(/^\/v2/, ""));
      if (other) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(other));
      const page = !agent && typeof body === "string";
      res.writeHead(agent ? 200 : status, { "content-type": page ? "text/html" : "application/json" });
      res.end(page ? body : JSON.stringify(agent ? { agent_id: req.url.split("/").at(-1), definition: { harness: "codex", computer: { kind: "sandbox" } } } : body));
    });
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (http.closeAllConnections(), http.close(resolve))));
  const origin = `http://127.0.0.1:${http.address().port}`;
  return { origin, base: `${origin}/v2`, sent };
}

const cli = (args, base) => new Promise((resolve) => {
  const env = { ...keptEnv(), AGENTRUN_BOXES: "none", AGENTRUN_API_KEY: "fake-test-key" };
  const child = spawn(process.execPath, [BIN, ...args, "--base-url", base], { env, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  child.once("close", (code) => resolve({ code, out, err }));
});

const START = ["runs", "start", "a1", "--body", '{"input":{"content":"hi"}}'];

for (const [how, args] of [
  ["runs start", START],
  ["runs start --wait", [...START, "--wait"]],
  ["runs start --wait --timeout", [...START, "--wait", "--timeout", "30"]],
  ["api POST", ["api", "POST", "/agents/a1/runs", "--body", '{"input":{"content":"hi"}}']],
]) {
  test(`${how}: a bare 404 says to start from the console or with another key, and names no key to retry`, async (t) => {
    const { origin, base } = await server(t, BARE);
    const got = await cli(args, base);
    assert.doesNotMatch(got.err, /Not Found|Idempotency-Key/);
    // One JSON line, so a script that parses stderr goes on.
    const { error } = JSON.parse(got.err);
    assert.equal(error.status, 404);
    assert.ok(error.message.includes(`Start the run from the console: ${origin}/#/agents/a1. Or use a key that may start runs.`), error.message);
    assert.equal(got.out, "");
    assert.equal(got.code, 1);
  });
}

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "bare-404-"));
  removeAtEnd(dir);
  return dir;
}

for (const wait of [[], ["--wait"]]) {
  test(`runs start --attach${wait.map((flag) => ` ${flag}`).join("")}: an upload's bare 404 says the start's words, then that nothing was uploaded or started`, async (t) => {
    const { origin, base, sent } = await server(t, BARE);
    const file = join(scratch(), "notes.txt");
    writeFileSync(file, "hi");
    const got = await cli([...START, "--attach", file, ...wait], base);
    assert.doesNotMatch(got.err, /Not Found/);
    const [first, ...rest] = got.err.split("\n");
    const { error } = JSON.parse(first);
    assert.ok(error.message.includes(`Start the run from the console: ${origin}/#/agents/a1. Or use a key that may start runs.`), error.message);
    assert.deepEqual(rest, [`--attach ${file} was not uploaded; no run was started.`, ""]);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^POST \/v2\/files\?/);
    assert.equal(got.out, "");
    assert.equal(got.code, 1);
  });
}

test("agentrun codex: a start's bare 404 for an agent that is there says these words whole, never to choose an agent", { timeout: 30_000 }, async (t) => {
  const { origin, base, sent } = await server(t, BARE);
  const dir = scratch();
  // No GitHub checkout, whatever folder the tests run in; the program is never run.
  const env = { HOME: dir, CODEX_HOME: join(dir, "codex"), PATH: process.env.PATH ?? "", GIT_DIR: join(dir, "none"), AGENTRUN_API_KEY: "fake-test-key", AGENTRUN_CODEX_AGENT: "mine" };
  let err = "";
  const io = { stdin: { isTTY: true }, stdout: { isTTY: true, write: () => true }, stderr: { isTTY: false, write: (text) => ((err += text), true) } };
  const code = await runLocal(CODEX, ["codex", "--codex", process.execPath, "--base-url", base], env, io);
  assert.ok(sent.includes("POST /v2/agents/mine/runs"), `${sent.join("\n")}\n${err}`);
  assert.doesNotMatch(err, /not_found|Not Found|--agent|AGENTRUN_CODEX_AGENT|checkout/);
  assert.ok(err.includes(`Start the run from the console: ${origin}/#/agents/mine. Or use a key that may start runs.`), err);
  assert.ok(err.endsWith("check the server's address.\n"), err);
  assert.equal(code, 1);
});

test("race start: a lane's bare 404 links the agents, for the lane's own agent is archived", async (t) => {
  const { origin, base, sent } = await server(t, BARE, 404, (method, path) =>
    path === "/capabilities" ? { tools: [], places: { default_place: { mode: "runner" } } }
    : path === "/computers" ? { kinds: [] }
    : method === "POST" && !path.endsWith("/runs") ? {} : undefined);
  const got = await cli(["race", "start", "--lane", "pi/one", "--lane", "pi/two", "--task", "x", "--label", "l"], base);
  assert.doesNotMatch(got.err, /Not Found|#\/agents\/race/);
  assert.equal(got.err.split(`Start the run from the console: ${origin}/#/agents. Or use a key that may start runs.`).length, 3, got.err);
  assert.deepEqual(sent.filter((one) => one.endsWith("/archive")).sort(), ["POST /v2/agents/race-l-1-1/archive", "POST /v2/agents/race-l-2-1/archive"]);
  assert.equal(got.code, 1);
});

const startWords = (agent) => target.bare404Words(`${target.CLOUD_URL}/v2`, "POST", `/agents/${agent}/runs`, 404, BARE);

test("the words fit whole in a pane's line with AgentRun cloud's console and an agent id of 40 characters", () => {
  const words = startWords("a".repeat(40));
  assert.ok(words.includes(`${target.CLOUD_CONSOLE}/#/agents/${"a".repeat(40)}. `), words);
  assert.equal(spoken(words), words);
});

test("an agent whose id is new or connect is linked by its Runs tab, not the console's setup form", () => {
  for (const id of ["new", "connect"]) assert.ok(startWords(id).includes(`${target.CLOUD_CONSOLE}/#/agents/${id}/runs. `), startWords(id));
  assert.ok(startWords("newer").includes("/#/agents/newer. "), startWords("newer"));
});

for (const args of [["mcp-servers", "list"], ["mcp-servers", "get", "linear"], ["api", "GET", "/settings/mcp-servers"]]) {
  test(`${args.join(" ")}: a bare 404 says to see them in the console or use another key`, async (t) => {
    const { origin, base } = await server(t, BARE);
    const got = await cli(args, base);
    assert.doesNotMatch(got.err, /Not Found/);
    const { error } = JSON.parse(got.err);
    assert.ok(error.message.includes(`See them in the console: ${origin}/#/settings/mcp. Or use a key that may read them.`), error.message);
    assert.equal(got.out, "");
    assert.equal(got.code, 1);
  });
}

for (const [kind, body] of [
  ["AgentRun's error", { error: { code: "not_found", message: "Nothing here has that id." } }],
  ["a proxy's JSON", { message: "Not Found" }],
  ["a page", "<html>404 Not Found</html>"],
  ["a detail of its own", { detail: "no such thing" }],
]) {
  test(`a 404 with ${kind} keeps its words`, async (t) => {
    const { base } = await server(t, body);
    const words = typeof body === "string" ? body : JSON.stringify(body);
    for (const args of [START, ["mcp-servers", "list"]]) {
      const got = await cli(args, base);
      assert.ok(got.err.startsWith(`${words}\n`), got.err);
      assert.equal(got.code, 1);
    }
  });
}

test("a bare 404 on another route keeps its words", async (t) => {
  const { base } = await server(t, BARE);
  const got = await cli(["runs", "get", "r1"], base);
  assert.equal(got.err, `${JSON.stringify(BARE)}\n`);
});
