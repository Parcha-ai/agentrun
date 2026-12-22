// The wait for a pane's session (paneUp) while a TUI is attached (patient): a server being redeployed answers through its
// gateway for a while, a 502 or a 504 on the run's read, and the wait goes on as it does for a server it cannot reach,
// so an attached terminal attaches again when the server is back. Without patience (the first attach) such an answer
// still fails the wait, as a server it cannot reach does.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { runLocal } from "../lib/cli.mjs";
import { paneUp } from "../lib/pane.mjs";
import { scratch } from "./support.mjs";

const TOKEN = "pane-up-test-token-0123456789";

/** A server whose run read answers `gateway` (its status, the gateway's page) the first time, then the run running; the
 *  attach route opens once the run has been read running. */
async function redeployed(t, gateway) {
  let reads = 0;
  let up = false;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    if (req.method === "GET" && req.url === "/v2/runs/run-9") {
      reads += 1;
      if (reads === 1) return res.writeHead(gateway, { "content-type": "text/html" }).end("<html><body>Bad Gateway</body></html>");
      up = true;
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ run_id: "run-9", status: "running", phase: "ready" }));
    }
    res.writeHead(404).end();
  });
  server.on("upgrade", (_req, socket) => socket.end(up ? "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n" : "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"));
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}/v2`, reads: () => reads };
}

const wait = (patient) => ({
  command: ["wait"], pathParams: [], help: [], options: {}, summary: "", route: "",
  run: async ({ values, env, io, cli }) => {
    await paneUp({ cli, target: cli.targetOf(values, env), io, runId: "run-9", path: "/v2/runs/run-9/attach/codex", name: "codex", label: "Codex session", patient });
    return 0;
  },
});

for (const gateway of [502, 504]) {
  test(`an attached pane's wait goes on through a ${gateway} on the run's read (a server being redeployed) and attaches when it is back; the first attach's wait fails on it`, { timeout: 30_000 }, async (t) => {
    const { env } = scratch(`pane-up-${gateway}`);
    const said = [];
    const io = { stdout: { write: () => true }, stderr: { write: (text) => (said.push(String(text)), true) } };
    const patient = await redeployed(t, gateway);
    assert.equal(await runLocal(wait(true), ["wait", "--base-url", patient.base], { ...env, AGENTRUN_API_KEY: TOKEN }, io), 0, said.join(""));
    assert.ok(patient.reads() >= 2, `the run read again after the ${gateway}: ${patient.reads()} reads`);
    assert.doesNotMatch(said.join(""), new RegExp(`http_${gateway}`), "the gateway's answer is not a failure said");
    said.length = 0;
    const first = await redeployed(t, gateway);
    assert.equal(await runLocal(wait(false), ["wait", "--base-url", first.base], { ...env, AGENTRUN_API_KEY: TOKEN }, io), 1);
    // A gateway's 5xx with no AgentRun error is the CLI's `unavailable`, naming the status it answered.
    assert.match(said.join(""), new RegExp(`GET /runs/run-9: unavailable: The server's gateway answered ${gateway}`));
  });
}

// The attach route's answers, raw, one per connection in turn (the last again): what paneUp's probe reads and how long.
async function attachAnswers(t, answers) {
  const { createServer: createNet } = await import("node:net");
  let i = 0;
  const server = createNet((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => answers[Math.min(i++, answers.length - 1)](socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/v2`;
}
const switched = (socket) => socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
const answered = (status) => (socket) => socket.end(`HTTP/1.1 ${status} X\r\nContent-Length: 0\r\n\r\n`);
const dropped = (socket) => socket.destroy();
const bare = { fail: (code, text) => Object.assign(new Error(text), { code }) };
const quiet = { stderr: { write() {} } };

test("an answer on the upgrade that is no refusal (none at all, 429, 502, 503, a 404 before the session is up) never runs the refusal's undoing: the wait goes on to 101", { timeout: 30_000 }, async (t) => {
  const base = await attachAnswers(t, [dropped, answered(429), answered(502), answered(503), answered(404), switched]);
  let undone = 0;
  await paneUp({ cli: bare, target: { base, token: TOKEN }, io: quiet, runId: "r", path: "/v2/runs/r/attach/codex", name: "codex", label: "Codex session", patient: true, refused: async () => void (undone += 1) });
  assert.equal(undone, 0);
});

test("a keep-alive 403 with Content-Length is read at its length, never waited out", { timeout: 30_000 }, async (t) => {
  const body = JSON.stringify({ error: { message: "Said at its length." } });
  const base = await attachAnswers(t, [(socket) => socket.write(`HTTP/1.1 403 Forbidden\r\nContent-Length: ${body.length}\r\nConnection: keep-alive\r\n\r\n${body}`)]);
  let undone = 0;
  const started = Date.now();
  await assert.rejects(paneUp({ cli: bare, target: { base, token: TOKEN }, io: quiet, runId: "r", path: "/p", name: "codex", label: "Codex session", refused: async () => void (undone += 1) }), /Said at its length\./);
  // Below the 2 s the probe waits a refusal's body out: read at its length, not at the wait's end.
  assert.ok(Date.now() - started < 1_900, `took ${Date.now() - started} ms`);
  assert.equal(undone, 1);
});

test("a refusal past 16 KiB is cut at the bound, never waited out, and says the plain line", { timeout: 30_000 }, async (t) => {
  const base = await attachAnswers(t, [(socket) => socket.write(`HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\n\r\nea60\r\n${"y".repeat(60_000)}`)]);
  const started = Date.now();
  await assert.rejects(paneUp({ cli: bare, target: { base, token: TOKEN }, io: quiet, runId: "r", path: "/p", name: "codex", label: "Codex session" }), /refused \(403\)/);
  assert.ok(Date.now() - started < 1_900, `took ${Date.now() - started} ms`);
});

test("a wait for a session says once why the run's read says it waits, and goes on until the session is up", { timeout: 30_000 }, async (t) => {
  let reads = 0;
  const server = createServer((req, res) => {
    reads += 1;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ run_id: "run-9", status: "running", phase: "starting", waiting: { message: "waiting for a free runner" } }));
  });
  server.on("upgrade", (_req, socket) => socket.end(reads > 1 ? "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n" : "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { env } = scratch("pane-up-waiting");
  const said = [];
  const io = { stdout: { write: () => true }, stderr: { write: (text) => (said.push(String(text)), true) } };
  const code = await runLocal(wait(false), ["wait", "--base-url", `http://127.0.0.1:${server.address().port}/v2`], { ...env, AGENTRUN_API_KEY: TOKEN }, io);
  assert.equal(code, 0, said.join(""));
  assert.equal(said.join("").split("waiting for a free runner").length, 2, said.join(""));
});
