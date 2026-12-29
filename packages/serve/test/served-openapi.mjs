import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { buffer } from "node:stream/consumers";
import { serve } from "./support.mjs";

const host = "127.0.0.1:7340";
export const snapshot = new URL("./fixtures/openapi.served.json", import.meta.url);
export const serialize = (document) => `${JSON.stringify(document, null, 2)}\n`;

// Use the server's ephemeral loopback socket. The public Host determines
// both the links in a run and the owner cookie name in the served document.
function read(server, path, authenticated, method) {
  const headers = { host, "x-request-id": "extraction-1" };
  if (authenticated) headers.authorization = `Bearer ${server.token}`;
  return new Promise((resolve, reject) => {
    request(server.baseUrl + path, { method, headers, agent: false }, (res) => {
      buffer(res).then((body) => resolve({ status: res.statusCode, headers: res.headers, body }), reject);
    }).on("error", reject).end();
  });
}

export async function response(server, path, status, { authenticated = true, method = "GET" } = {}) {
  const { status: actual, headers, body } = await read(server, path, authenticated, method);
  assert.equal(actual, status, path);
  // Exclude the transport headers added by Node and its wall-clock Date.
  const { date, connection, "transfer-encoding": encoding, ...application } = headers;
  assert.deepEqual(application, {
    "x-request-id": "extraction-1",
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...(status === 401 ? { "www-authenticate": "Bearer" } : {}),
  }, path);
  return body;
}

// The check and the writer use the same public endpoint, cookie host and response assertions.
export async function servedOpenapi(t) {
  const accounts = await serve(t, { runner: false, accounts: true, openSetup: true });
  const body = await response(accounts, "/openapi.json", 200, { authenticated: false });
  const document = JSON.parse(body);
  assert.ok(document?.openapi && document.paths && document.components?.schemas);
  return { accounts, document };
}

function differences(expected, actual) {
  const paths = [];
  function visit(left, right, path) {
    if (Object.is(left, right)) return;
    if (!left || !right || typeof left !== "object" || typeof right !== "object" || Array.isArray(left) !== Array.isArray(right)) {
      paths.push(path);
      return;
    }
    const keys = Object.keys(left);
    const served = Object.keys(right);
    const before = paths.length;
    // An inserted route can shift hundreds of entries in info's operation index.
    const first = path === "$" ? ["paths", "components"] : [];
    for (const key of new Set([...first, ...keys, ...served])) {
      const suffix = Array.isArray(left) ? `[${key}]` : /^[A-Za-z_]\w*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
      visit(left[key], right[key], path + suffix);
      if (paths.length === 5) return;
    }
    if (paths.length === before && keys.some((key, i) => key !== served[i])) paths.push(`${path} (key order)`);
  }
  visit(expected, actual, "$");
  return paths;
}

export async function checkServedOpenapi(document) {
  const update = "Review the change and run npm run -w @parcha/agentrun-serve contract:update";
  let text, expected;
  try {
    text = await readFile(snapshot, "utf8");
    if (text === serialize(document)) return;
    expected = JSON.parse(text);
  } catch (error) {
    assert.fail(`Cannot read openapi.served.json (${error.message}). ${update}`);
  }
  const paths = differences(expected, document);
  assert.fail(`Served OpenAPI changed at ${paths.join(", ") || "$ (formatting)"}. ${update}`);
}
