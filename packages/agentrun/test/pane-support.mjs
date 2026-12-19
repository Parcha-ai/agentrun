// What the pane CLIs' tests (agy.test.mjs, claude.test.mjs) share: a stand-in server for a pane's start, a command that
// runs a pane's choice as a command of this CLI's, and a git checkout whose origin names a repo.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { runLocal } from "../lib/cli.mjs";

/** A server on `token` with `agents` (one page), their creation and archive (taken off the list), a pane's start
 *  (answered `existing: true` when `existing`; 404 for an agent named in `missing`; `refuse` ({ status, code, message,
 *  ...more of the error }) the refusal every other start gets), and, when `run` is given, a run's read: `run.cap` its cap
 *  (null for none), `run.status` the status it answers instead (a refused read), or `run.stall` no answer at all. With
 *  `panes`, a listed agent's panes read (GET /agents/{id}/panes) answers that body, and an agent not listed the server's
 *  JSON 404; without it, a bare 404 as a server with no such route; `panesRefuse` ({ status, code, message }) the refusal
 *  every panes read gets instead. `seen.requests` in order; the bodies of `seen.agents` and `seen.runs`; the ids of
 *  `seen.archived`. */
export async function projectServer(t, token, { agents = [], existing = false, missing = [], refuse, run, panes, panesRefuse } = {}) {
  const seen = { requests: [], agents: [], runs: [], archived: [] };
  const listed = [...agents];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
    const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    seen.requests.push(`${req.method} ${req.url}`);
    if (req.method === "GET" && req.url.startsWith("/v2/agents?")) return json(200, { agents: listed, next_cursor: null });
    const read = /^\/v2\/runs\/([^/]+)$/.exec(req.url);
    if (req.method === "GET" && read && run) {
      if (run.stall) return;
      if (run.status) return json(run.status, { error: { code: "not_found", message: `no run ${decodeURIComponent(read[1])}` } });
      return json(200, { run_id: decodeURIComponent(read[1]), status: "running", cost: run.cap === null ? { usd: 0.1 } : { usd: 0.1, cap_usd: run.cap } });
    }
    if (req.method === "POST" && req.url === "/v2/agents") {
      const made = JSON.parse(body);
      seen.agents.push(made);
      listed.unshift({ agent_id: made.definition.id, definition: made.definition });
      return json(201, { agent_id: made.definition.id });
    }
    const panesOf = /^\/v2\/agents\/([^/]+)\/panes$/.exec(req.url);
    if (req.method === "GET" && panesRefuse && panesOf) {
      const { status, ...error } = panesRefuse;
      return json(status, { error });
    }
    if (req.method === "GET" && panes && panesOf) {
      const id = decodeURIComponent(panesOf[1]);
      return listed.some((agent) => agent.agent_id === id) ? json(200, panes) : json(404, { error: { code: "not_found", message: `no agent ${id}` } });
    }
    const archive = /^\/v2\/agents\/([^/]+)\/archive$/.exec(req.url);
    if (req.method === "POST" && archive) {
      const id = decodeURIComponent(archive[1]);
      seen.archived.push(id);
      listed.splice(listed.findIndex((agent) => agent.agent_id === id) >>> 0, 1);
      return json(200, { agent_id: id, archived: true });
    }
    const start = /^\/v2\/agents\/([^/]+)\/runs$/.exec(req.url);
    if (req.method === "POST" && start) {
      seen.runs.push({ agent: decodeURIComponent(start[1]), body: JSON.parse(body) });
      if (missing.includes(decodeURIComponent(start[1]))) return json(404, { error: { code: "not_found", message: `no agent ${decodeURIComponent(start[1])}` } });
      if (refuse) {
        const { status, ...error } = refuse;
        return json(status, { error });
      }
      return json(existing ? 200 : 201, { run_id: "run-7", status: existing ? "running" : "queued", ...(existing ? { existing: true } : {}) });
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { seen, base: `http://127.0.0.1:${server.address().port}/v2` };
}

/** `choose` (a pane CLI's choice of its run: agyPane, claudePane) run as a command of this CLI's, its flags as that CLI
 *  takes them and `token` its key, in the git checkout `gitDir` (its GIT_DIR) or none: `{ code, pane, said }`. */
export async function paneOf(choose, token, base, argv, env, gitDir) {
  const said = [];
  const io = { stdout: { write: () => true }, stderr: { write: (text) => (said.push(String(text)), true) } };
  let pane;
  const command = {
    command: ["pane"], pathParams: [], help: [], summary: "", route: "", restArgs: true,
    options: { agent: { type: "string" }, run: { type: "string" }, pane: { type: "string" }, continue: { type: "boolean", short: "c" }, new: { type: "boolean" }, task: { type: "string" }, "max-cost-usd": { type: "string" }, effort: { type: "string" } },
    run: async ({ values, args, env: given, io: out, cli: c }) => ((pane = await choose({ values, args, env: given, io: out, cli: c, target: c.targetOf(values, given) })), 0),
  };
  const code = await runLocal(command, ["pane", ...argv, "--base-url", base], { ...env, AGENTRUN_API_KEY: token, ...(gitDir ? { GIT_DIR: gitDir } : { GIT_DIR: "/nonexistent-git-dir" }) }, io);
  return { code, pane, said: said.join("") };
}

/** A git checkout whose origin is `url`: its .git folder. */
export function checkout(dir, url) {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "remote", "add", "origin", url], { stdio: "ignore" });
  return join(repo, ".git");
}

/** A WebSocket server that takes the handshake, then reads every frame and answers none: a leave's close is never
 *  answered, as a deployed pane's front once left it for 20 s and more. `held` the sockets it took. With `cap` (dollars,
 *  null for none), a run's read (GET /v2/runs/{id}) answers a running run with that cap, `run`'s fields over it, and a
 *  raise (PATCH /v2/runs/{id}) is kept in `patches` and answered with the run; every other request 426. */
export async function silentServer(t, { cap, run = {} } = {}) {
  const held = [];
  const patches = [];
  const server = createServer(async (req, res) => {
    const read = /^\/v2\/runs\/([^/]+)$/.exec(req.url);
    if (cap === undefined || !["GET", "PATCH"].includes(req.method) || !read) return res.writeHead(426).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method === "PATCH") patches.push({ path: req.url, body: JSON.parse(body) });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ run_id: decodeURIComponent(read[1]), status: "running", cost: cap === null ? { usd: 0.1 } : { usd: 0.1, cap_usd: cap }, ...run }));
  });
  server.on("upgrade", (req, socket) => {
    held.push(socket);
    socket.on("data", () => undefined).on("error", () => undefined);
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of held) socket.destroy();
    server.close();
  });
  return { url: `ws://127.0.0.1:${server.address().port}/v2/runs/run-7/attach/claude`, held, patches };
}
