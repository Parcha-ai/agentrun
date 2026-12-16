// The router considers every matching path, then picks the method. Pin what
// clients see when the path exists but the method or capability is unavailable.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ROUTES, takesBytes } from "../dist/server.js";
import { call, serve } from "./support.mjs";

const failure = (code, message, extra) => JSON.stringify({
  error: { code, message, retryable: false, request_id: "table", ...extra },
});

async function requests(t) {
  const { port, token } = await serve(t, { runner: false });
  return (method, path, authenticated = false) => call(port, {
    method, path: "/v2" + path,
    ...(authenticated && method !== "GET" ? { body: "{" } : {}),
    headers: { "content-type": "application/json", host: "127.0.0.1:7340", "x-request-id": "table", ...(authenticated ? { authorization: "Bearer " + token } : {}) },
  });
}

test("a method refusal lists only the matching path's methods in declaration order", async (t) => {
  const ask = await requests(t);
  for (const [method, path, allow] of [
    ["PUT", "/runs", "GET, POST"],
    ["PUT", "/runs/missing", "GET, PATCH, DELETE"],
    ["PATCH", "/agents/a/runs", "POST, GET"],
    ["DELETE", "/files", "POST, GET"],
    ["POST", "/files/f", "GET, PUT, DELETE"],
  ]) {
    const reply = await ask(method, path);
    assert.equal(reply.status, 405, path);
    assert.equal(reply.headers.allow, allow, path);
    assert.equal(reply.text, failure("method_not_allowed", `${method} is not a method of ${path}`));
  }
  const head = await ask("HEAD", "/live");
  assert.deepEqual([head.status, head.text], [200, ""]);
  const missing = await ask("GET", "/not-a-route");
  assert.equal(missing.status, 404);
  assert.equal(missing.text, failure("not_found", "no route /not-a-route"));
  const doubled = await ask("GET", "/v2/runs");
  assert.equal(doubled.status, 404);
  assert.equal(doubled.text, failure("not_found", "no route /v2/v2/runs: /v2 is in it twice. A path an answer gives (upload.url, a Location) starts at the server's root: send it to the server's address, not after the /v2 base."));
});

test("capability refusals follow authentication and precede lookup or body parsing", async (t) => {
  const ask = await requests(t);
  for (const [method, path, capability, message] of [
    ["GET", "/agents/missing/home", "home.export", "This server packs no home: an agent's home is read file by file, with GET /agents/{id}/home/files."],
    ["PUT", "/agents/missing/home", "home.import", "This server takes no packed home: an agent's home is written file by file, with PUT /agents/{id}/home/files/{path}."],
    ["POST", "/runs/missing/kill", "runs.kill", "This server does not kill and restart a run: POST /runs/{id}/stop ends its turn, and POST /runs/{id}/cancel ends the run."],
    ["POST", "/quotes", "quotes", "This server has no billing, so it gives no quotes."],
  ]) {
    const refused = await ask(method, path);
    assert.equal(refused.status, 401);
    assert.equal(refused.headers["www-authenticate"], "Bearer");
    assert.equal(refused.text, failure("unauthenticated", "this route needs Authorization: Bearer <the token in the data directory>"));
    const unsupported = await ask(method, path, true);
    assert.equal(unsupported.status, 501);
    assert.equal(unsupported.text, failure("unsupported_here", message, { capability }));
  }
});

test("the page's byte-body exception matches the whole upload path and the exact method", () => {
  for (const [method, path, expected] of [
    ["POST", "/files", true],
    ["PUT", "/files/id", true],
    ["PUT", "/files/a%2Fb", true],
    ["PUT", "/files", false],
    ["POST", "/files/id", false],
    ["POST", "/files/", false],
    ["PUT", "/files/", false],
    ["PUT", "/files/a/b", false],
    ["PUT", "/workspace/disk/files/id", false],
    ["POST", "/agents", false],
    ["POST", "/FILES", false],
    ["post", "/files", false],
    [undefined, "/files", false],
  ]) assert.equal(takesBytes(method, path), expected, `${method} ${path}`);
});

test("the server exports the route table and byte predicate by identity", async () => {
  const http = await import("../dist/http-routes.js");
  assert.strictEqual(ROUTES, http.ROUTES);
  assert.strictEqual(takesBytes, http.takesBytes);
});
