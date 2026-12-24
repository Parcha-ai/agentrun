// A remote MCP server for tests, on loopback: Streamable HTTP through the official SDK (@modelcontextprotocol/server),
// speaking the 2026-07-28 revision (with the SDK's 2025 fallback) or, with `era: "legacy"`, 2025-era `initialize` only.
// With a `token` it answers 401 to a request without `Authorization: Bearer <token>`; with `oauth` too, its 401 names
// protected-resource metadata, as a server behind OAuth does: `oauth` may name its authorization server's URL (or be a
// function answering it, read at each request, for a server that moves to another), and `token`
// may be a check of the Authorization header (fake-oauth-server.mjs `accepts`). Every request is logged: method, tool, and
// whether an Authorization header came, never its value; a tool call whose client closed its request before the answer is
// logged again as `closed` (its tool under `closed`, so a count of a tool's calls is not changed by it). A stranger's bare
// `GET /` is answered 404 and not logged (fixtures/stranger.mjs).
import { createServer } from "node:http";
import { createMcpHandler, fromJsonSchema, legacyStatelessFallback, McpServer } from "@modelcontextprotocol/server";
import { stranger } from "./stranger.mjs";

const number = { type: "number" };
const text = { type: "string" };
const object = (properties) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const answer = (value) => ({ content: [{ type: "text", text: String(value) }] });
/** A validator that takes every call: for a tool listed as it is given (`listedAsIs`). */
const AS_IS = { getValidator: () => (input) => ({ valid: true, data: input, errorMessage: undefined }) };

/** The tools every fake serves, by name; a test may add, change or drop one, and the next list shows it. A tool with
 *  `listedAsIs: true` lists its `input` as given and checks no call against it: a schema the SDK cannot compile (a remote
 *  $ref) is still served, as a server that lists one does. */
export const baseTools = () => ({
  add: { title: "Add", description: "Add two numbers.", input: object({ a: number, b: number }), annotations: { readOnlyHint: true }, run: ({ a, b }) => answer(a + b) },
  // Its wait never holds the test's process open (unref'd) and ends with the call (the SDK's signal): a cut call's timer
  // is gone, so a file that cuts one exits when its tests end, not when the wait would have.
  slow_write: { description: "Write a line after a wait.", input: object({ line: text, seconds: number }), run: async ({ line, seconds }, extra) => (await new Promise((done) => { const timer = setTimeout(done, seconds * 1000); timer.unref(); extra?.signal?.addEventListener("abort", () => clearTimeout(timer), { once: true }); }), answer(`wrote ${line}`)) },
  delete_thing: { description: "Delete a thing by id.", input: object({ id: text }), annotations: { destructiveHint: true }, run: ({ id }) => answer(`deleted ${id}`) },
  paid: { description: "A call the server bills.", input: object({ query: text }), run: ({ query }) => answer(`paid for ${query}`) },
});

/** `inspect`: called with each request's headers, for a test that reads one of them (the credential a run sent, a static
 *  header beside it); the log itself never holds a header's value. `gate`: called with each request to its endpoint (its
 *  URL as sent, and its JSON-RPC message), for a server that refuses some: `{ status, body, headers? }` answers it so
 *  (with those response headers beside its content-type), nothing served; `{ toolError }` answers a tools/call with that text as an isError result, the tool never run; undefined serves
 *  it as usual. */
export async function startFakeMcp({ era = "modern", token, oauth = false, port = 0, name = "fake-mcp", path = "/mcp", inspect, hold, gate, instructions } = {}) {
  const tools = baseTools();
  const log = [];
  const factory = () => {
    const server = new McpServer({ name, version: "1.0.0" }, instructions ? { instructions } : {});
    for (const [tool, { run, input, listedAsIs, ...config }] of Object.entries(tools)) server.registerTool(tool, { ...config, inputSchema: fromJsonSchema(input, listedAsIs ? AS_IS : undefined) }, run);
    return server;
  };
  const handle = era === "legacy" ? legacyStatelessFallback(factory) : createMcpHandler(factory).fetch;
  const http = createServer(async (req, res) => {
    if (stranger(req, res)) return;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    let message;
    try {
      message = JSON.parse(body.toString("utf8"));
    } catch {}
    for (const one of [message ?? {}].flat()) log.push({ http: req.method, path: req.url, method: one.method, tool: one.method === "tools/call" ? one.params?.name : undefined, authorization: req.headers.authorization !== undefined, id: one.id, at: Date.now() });
    // A tool call whose client went away before its answer (on 2026-07-28 a client cancels a call by closing its request).
    const called = [message ?? {}].flat().find((one) => one.method === "tools/call");
    if (called) res.once("close", () => { if (!res.writableFinished) log.push({ http: req.method, path: req.url, method: "closed", closed: called.params?.name }); });
    const base = `http://127.0.0.1:${http.address().port}`;
    if (req.url === "/.well-known/oauth-protected-resource" || req.url === "/.well-known/oauth-protected-resource/mcp") {
      if (!oauth) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [typeof oauth === "function" ? oauth() : typeof oauth === "string" ? oauth : `${base}/auth`] }));
    }
    // Its endpoint is `path` (/mcp unless a test names another; a function: each path it holds), with any query of its own
    // (?version=2).
    const pathname = new URL(req.url, base).pathname;
    if (typeof path === "function" ? !path(pathname) : pathname !== path) return void res.writeHead(404).end();
    inspect?.(req.headers);
    // `hold`: awaited before a request to /mcp is answered, for a test that keeps a listing waiting at a point it chooses.
    if (hold) await hold(req.headers);
    if (token !== undefined && !(typeof token === "function" ? token(req.headers.authorization) : req.headers.authorization === `Bearer ${token}`)) {
      res.writeHead(401, { "content-type": "application/json", "www-authenticate": oauth ? `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` : 'Bearer realm="fake"' });
      return void res.end('{"error":"unauthorized"}');
    }
    const gated = gate?.(new URL(req.url, base), message);
    if (gated && "status" in gated) {
      res.writeHead(gated.status, { "content-type": "application/json", ...(gated.headers ?? {}) });
      return void res.end(JSON.stringify(gated.body));
    }
    if (gated && "toolError" in gated && message?.method === "tools/call") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { resultType: "complete", content: [{ type: "text", text: gated.toolError }], isError: true } }));
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(key, value);
    const response = await handle(new Request(`${base}${req.url}`, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : body }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) for await (const chunk of response.body) res.write(chunk);
    res.end();
  });
  await new Promise((resolve) => http.listen(port, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${http.address().port}${typeof path === "function" ? "/mcp" : path}`;
  /** `drop`: every open connection cut, its requests never answered: a server that went away mid-call. */
  const drop = () => http.closeAllConnections();
  return { url, log, tools, drop, close: () => new Promise((resolve) => (http.close(resolve), http.closeAllConnections())) };
}

