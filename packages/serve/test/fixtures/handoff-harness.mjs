// What a server replacement looks like from outside, for the handoff tests (server-handoff-pg.test.mjs): a front that
// routes as a platform's service address does, and callers that keep sending work through it.
//
// The front is a TCP proxy, as a Kubernetes service is: each new connection goes to one ready backend, round robin, and
// a connection stays on the backend it reached until one end closes it. A backend is ready while its GET /v2/health
// answers 200, read every `probeMs` as a readiness probe reads it; a backend the test marks terminating leaves the
// rotation `propagationMs` later, as an endpoint removal reaches the proxies a moment after the pod's deletion. A
// connection that finds no ready backend is closed at once, as a service with no endpoints refuses it.
//
// The load sends a run read, a keyed run create and an MCP tool call every `everyMs`, each on its own deadline, over
// fetch's keep-alive pool, and records each answer's status, time and error. A keyed create is sent under a new key and,
// once answered, sent again under the same key, so a server that took over without the first one's receipt would make a
// second run.
import { request } from "node:http";
import { createServer, connect } from "node:net";

/** A free TCP port on loopback. */
export async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** GET http://127.0.0.1:`port`/v2/health on a fresh connection: its status, or 0 when nothing answered in `timeoutMs`. */
export function healthStatus(port, timeoutMs = 1_000) {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path: "/v2/health", agent: false, timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(0));
    req.end();
  });
}

/** The front: `add(port)` puts a backend behind it, `terminating(port)` takes it out of the rotation after the
 *  propagation delay, `ready()` lists the ports in the rotation now. `close()` stops the probes and the listener. */
export async function front({ probeMs = 1_000, propagationMs = 1_000 } = {}) {
  const backends = new Map();
  let next = 0;
  const server = createServer((socket) => {
    const ready = [...backends.values()].filter((b) => b.ready && !b.gone);
    if (ready.length === 0) return void socket.destroy();
    const backend = ready[next++ % ready.length];
    const upstream = connect(backend.port, "127.0.0.1");
    socket.pipe(upstream).pipe(socket);
    const end = () => { socket.destroy(); upstream.destroy(); };
    socket.on("error", end).on("close", end);
    upstream.on("error", end).on("close", end);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const probe = setInterval(() => {
    for (const backend of backends.values()) void healthStatus(backend.port).then((status) => { backend.ready = status === 200; });
  }, probeMs);
  return {
    port: server.address().port,
    add(port) { backends.set(port, { port, ready: false, gone: false }); },
    terminating(port) { setTimeout(() => { const b = backends.get(port); if (b) b.gone = true; }, propagationMs); },
    ready: () => [...backends.values()].filter((b) => b.ready && !b.gone).map((b) => b.port),
    close: () => { clearInterval(probe); return new Promise((resolve) => server.close(resolve)); },
  };
}

/** The MCP tools/call request /v2/mcp takes (mcp.ts), in the 2026-07-28 revision, which needs no handshake. */
function mcpCall(token, id, name, args) {
  return {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }),
  };
}

/** One request with its own deadline: { kind, at, ms, status, ok, error?, body? }. `ok` is a 2xx whose body parses, and
 *  for MCP a result that is no error. */
async function timed(kind, url, init, deadlineMs) {
  const at = Date.now();
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(deadlineMs) });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    const ok = res.status >= 200 && res.status < 300 && (kind !== "mcp" || (body && !body.error && body.result && body.result.isError !== true));
    return { kind, at, ms: Date.now() - at, status: res.status, ok, body, retryAfter: res.headers.get("retry-after") };
  } catch (error) {
    return { kind, at, ms: Date.now() - at, status: 0, ok: false, error: String(error?.cause?.code ?? error?.name ?? error) };
  }
}

/** The callers: every `everyMs` a run read, a keyed run create (then the same key again) and an MCP runs_get through
 *  `base` (the front's /v2; `mcp` false for an API-only server, which serves none). `stop()` ends the ticks and answers every result once all are settled. */
export function load({ base, token, runId, agentId, everyMs = 100, deadlineMs = 30_000, mcp = true }) {
  const results = [];
  const pending = new Set();
  let tick = 0;
  let mcpId = 0;
  const auth = { authorization: `Bearer ${token}` };
  const send = (promise) => {
    pending.add(promise);
    void promise.then((result) => { results.push(result); pending.delete(promise); });
  };
  const create = (key) => timed("keyed", `${base}/agents/${agentId}/runs`, { method: "POST", headers: { ...auth, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ input: { content: `Handoff ${key}.` } }) }, deadlineMs).then((r) => ({ ...r, key }));
  const timer = setInterval(() => {
    const n = tick++;
    send(timed("read", `${base}/runs/${runId}`, { headers: auth }, deadlineMs));
    // The same key again once the first answer is in, as a caller retries: on whichever server serves by then.
    const first = create(`handoff-${n}`);
    send(first);
    send(first.then(() => create(`handoff-${n}`)));
    if (mcp) send(timed("mcp", `${base}/mcp`, mcpCall(token, ++mcpId, "runs_get", { run_id: runId }), deadlineMs));
  }, everyMs);
  return {
    async stop() {
      clearInterval(timer);
      while (pending.size) await Promise.all([...pending]);
      return results.sort((a, b) => a.at - b.at);
    },
  };
}

/** What the results say: failures, the slowest answer, and for each key the run ids its answers named. */
export function summary(results) {
  const failed = results.filter((r) => !r.ok);
  const runsByKey = new Map();
  for (const r of results.filter((r) => r.kind === "keyed" && r.ok)) {
    const ids = runsByKey.get(r.key) ?? new Set();
    ids.add(r.body.run_id);
    runsByKey.set(r.key, ids);
  }
  const doubled = [...runsByKey].filter(([, ids]) => ids.size > 1).map(([key, ids]) => ({ key, runs: [...ids] }));
  const slowest = results.reduce((top, r) => (r.ms > (top?.ms ?? -1) ? r : top), undefined);
  return { sent: results.length, failed, doubled, keys: runsByKey.size, slowestMs: slowest?.ms ?? 0, slowest };
}
