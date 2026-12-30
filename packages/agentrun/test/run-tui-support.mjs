// What the tests of a vendor's stock TUI on a run share (grok.test.mjs, muse.test.mjs): a stand-in for the run's socket, and a
// stand-in server with one run.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocketServer } from "ws";

export const TOKEN = "tui-cli-test-token-0123456789";
export const BIN = new URL("../bin/agentrun.mjs", import.meta.url).pathname;
export const until = async (check, what, ms = 20_000) => {
  for (const end = Date.now() + ms; ; await sleep(10)) {
    const found = await check();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
};
export const quiet = { stderr: { write: () => true } };
export const user = (content) => ({ role: "user", content });
export const said = (text) => ({ role: "assistant", content: [{ type: "text", text }] });

/** The run's socket: what the helper sends on it (`sent`), what the run says (`say`), and its close (`end`). */
export class RunSocket extends EventTarget {
  readyState = 1;
  sent = [];
  constructor(first) {
    super();
    setImmediate(() => this.say(first));
  }
  say(frame) {
    this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(frame) }));
  }
  event(message) {
    this.say({ message });
  }
  send(text) {
    this.sent.push(JSON.parse(text));
    if (this.answer !== undefined) this.say({ ack: this.sent.at(-1).ack, ...this.answer });
  }
  end(code, reason = "") {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
  close(code = 1000) {
    if (this.readyState === 1) this.end(code);
  }
}

/** An `attach` for a run's line (run-line.mjs) whose every dial opens a RunSocket on `first`, or its own of `firsts`: `sockets`
 *  are those opened, `dials` how each was asked for; `refuse(n)` says the nth finds no session. */
export function dialed(first, { firsts, refuse } = {}) {
  const sockets = [];
  const dials = [];
  const attach = async (how) => {
    dials.push(how);
    if (refuse?.(dials.length)) throw Object.assign(new Error("no session"), { status: 404 });
    const socket = new RunSocket(firsts?.[sockets.length] ?? first);
    socket.answer = {};
    sockets.push(socket);
    return socket;
  };
  return { attach, sockets, dials };
}

/** The server: the agent `harness` on that harness, the run run-7, and its attach, whose run answers each message with a
 *  turn. */
export async function standIn(t, harness, { onCreate } = {}) {
  const seen = { creates: [], upgrades: [], cancels: 0, reads: 0, messages: [], status: "running" };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = (code, value) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    if (req.method === "GET" && req.url === `/v2/agents/${harness}`) return json(200, { agent_id: harness, definition: { harness, model: "agent-model/m-1" }, home_etag: '"r"' });
    if (req.method === "GET" && req.url === "/v2/agents/coder") return json(200, { agent_id: "coder", definition: { harness: "codex" }, home_etag: '"r"' });
    if (req.method === "POST" && req.url === `/v2/agents/${harness}/runs`) {
      const entry = JSON.parse(body);
      seen.creates.push(entry);
      if (onCreate) return onCreate(entry, { req, res, json, seen });
      return json(201, { run_id: "run-7", status: "queued" });
    }
    if (req.method === "GET" && req.url === "/v2/runs/run-7") {
      seen.reads += 1;
      if (seen.last === null) return json(503, { error: { message: "read refused" } });
      return json(200, seen.old > 0 ? (seen.old--, { run_id: "run-7", status: "running" }) : { run_id: "run-7", status: seen.status, refused_messages: seen.refused, ...seen.last });
    }
    if (req.method === "GET" && req.url.startsWith("/v2/runs/run-7/timeline?")) return json(200, { rows: [], has_more: false, next_after: 0 });
    if (req.method === "POST" && req.url === "/v2/runs/run-7/cancel") return (seen.cancels += 1), json(202, { already_terminal: false });
    res.writeHead(404).end();
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (ws, req) => {
    seen.upgrades.push({ url: req.url, authorization: req.headers.authorization });
    ws.send(JSON.stringify({ history: [], open: false, model: "m-1" }));
    ws.on("message", (data) => {
      const { event, ack } = JSON.parse(data);
      seen.messages.push(event);
      ws.send(JSON.stringify({ ack }));
      for (const message of [{ type: "agent_start" }, { type: "message_end", message: user(event.message) }, { type: "message_end", message: said("hi") }, { type: "agent_settled" }]) ws.send(JSON.stringify({ message }));
    });
  });
  // The run ends as the server ends one: its session is closed first, and the run's next `old` reads still say it goes on.
  seen.end = (old) => ((seen.old = old), sockets.clients.forEach((ws) => ws.close(1000, "the run ended")));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => (sockets.clients.forEach((ws) => ws.terminate()), server.closeAllConnections(), server.close()));
  return { seen, base: `http://127.0.0.1:${server.address().port}/v2` };
}

/** A run whose reads list messages it did not take, on a TUI that stays (`start` runs its command, `drawn()` is what the
 *  TUI was sent since it opened the run): each is said once, by its id, and one read as the run ends is said after. */
export async function saysRefused({ seen, start, drawn }) {
  const one = (id) => ({ message_id: id, reason: `The run was stopped, so ${id} did not run.`, refused_at: "2026-12-24T05:00:00Z" });
  seen.refused = [one("before")];
  const running = start();
  await until(() => seen.reads > 0 && drawn() !== undefined, "the first read, and the TUI on its run");
  const from = seen.reads;
  await until(() => seen.reads > from, "a read more");
  seen.refused = [one("before"), one("m-1")];
  await until(() => drawn().includes("message m-1 to this run: The run was stopped, so m-1 did not run."), "the line");
  const said = seen.reads;
  await until(() => seen.reads > said, "the same list read again");
  [seen.refused, seen.status] = [[one("before"), one("m-1"), one("m-2")], "cancelled"];
  const out = await running;
  assert.equal(drawn().split("message m-1 to this run").length, 2, "said once");
  assert.match(out.err, /^agentrun: message m-2 to this run: The run was stopped, so m-2 did not run\.$/m);
  assert.doesNotMatch(drawn() + out.err, /message before/);
  assert.deepEqual(seen.messages, [], "nothing sent again");
}

/** A run whose session is closed before its end is written: the message it did not take is said, with how it ended. */
export async function saysRefusedAtClose({ seen, start, up }) {
  const running = start();
  await until(() => seen.reads > 0 && up(), "the first read, and the TUI on its run");
  [seen.refused, seen.status] = [[{ message_id: "m-3", reason: "The run was cancelled, so it did not run.", refused_at: "2026-12-24T05:00:00Z" }], "cancelled"];
  seen.end(3);
  const out = await running;
  assert.equal(out.code, 0, out.err);
  assert.equal(seen.old, 0, "read past the reads that came too early");
  assert.match(out.err, /^agentrun: message m-3 to this run: The run was cancelled, so it did not run\.$/m);
  assert.match(out.err, /run run-7 ended \(cancelled\)/);
}

export const gone = (pid) => {
  try {
    return process.kill(pid, 0), false;
  } catch {
    return true;
  }
};

