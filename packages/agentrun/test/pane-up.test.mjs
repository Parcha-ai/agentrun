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
    await paneUp({ cli, target: cli.targetOf(values, env), io, runId: "run-9", path: "/v2/runs/run-9/attach/claude", name: "claude", label: "Claude Code session", patient });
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
