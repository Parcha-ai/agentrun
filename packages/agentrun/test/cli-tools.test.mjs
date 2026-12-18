// `agentrun tools catalog` (GET /v2/tools/catalog, AgentRun cloud's) and help narrowed to the commands the named server
// serves (its GET /v2/openapi.json). Each test runs the CLI against a loopback server of its own.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { COMMANDS } from "../lib/commands.generated.mjs";
import { refusedPort } from "./support.mjs";

const BIN = new URL("../bin/agentrun.mjs", import.meta.url).pathname;
const KEY = "ar_test_tools_key";

function scratch() {
  const home = mkdtempSync(join(tmpdir(), "cli-tools-"));
  return { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}) };
}

function cli(env, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("error", reject);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, out, err })));
  });
}

/** A loopback server answering `routes[pathname](url, req)` as `{ status, body }`, else 404; each request recorded. */
async function serverOf(t, routes) {
  const requests = [];
  const server = createServer((req, res) => req.resume().on("end", () => {
    const url = new URL(req.url, "http://host");
    requests.push({ method: req.method, url, authorization: req.headers.authorization });
    const answer = routes[url.pathname]?.(url, req) ?? { status: 404, body: { error: { code: "not_found", message: "Nothing is at this path." } } };
    res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}/v2`, requests }; // key-gate: loopback-rule this test's own server
}

/** A document serving `ids`, each at a path of its own; `unsupported` among them marked as a server marks one it answers 501. */
const documentOf = (ids, unsupported = []) => ({
  openapi: "3.1.0",
  paths: Object.fromEntries(ids.map((id) => [`/${id}`, { get: { operationId: id, ...(unsupported.includes(id) ? { "x-agentrun-serve-unsupported": { capability: "x", reason: "off" } } : {}) } }])),
});

const toolkit = (name, connected) => ({ source: "composio", grant: `mcp:composio-${name}/*`, name, auth: "connected_account", connected, connect: connected ? null : { method: "POST", path: `/v2/connections/${name}/link` } });

test("help on a named server lists only the commands its document serves, and help --all lists every one", async (t) => {
  const { base, requests } = await serverOf(t, { "/v2/openapi.json": () => ({ status: 200, body: documentOf(["listAllRuns", "getRun", "listToolCatalog", "getStats"], ["getStats"]) }) });
  const env = { ...scratch(), AGENTRUN_BASE_URL: base };
  const narrowed = await cli(env, ["help"]);
  assert.equal(narrowed.code, 0, narrowed.err);
  assert.match(narrowed.out, /^ {2}runs +.*\bget\b.*\blist\b/m);
  assert.doesNotMatch(narrowed.out, /^ {2}runs +.*\bcancel\b/m, "an operation the document leaves out is not listed");
  assert.doesNotMatch(narrowed.out, /^ {2}stats /m, "an operation the document marks unsupported is not listed");
  assert.doesNotMatch(narrowed.out, /^ {2}agents /m);
  assert.match(narrowed.out, /^ {2}tools +catalog$/m, "a hand-written command whose operation is served stays");
  assert.match(narrowed.out, /^ {2}whoami /m, "a hand-written command with no operation of its own stays");
  const hidden = COMMANDS.filter((entry) => !["listAllRuns", "getRun"].includes(entry.operationId)).length;
  assert.match(narrowed.out, new RegExp(`^${hidden} commands are not listed: the server at ${base.replace(/[.]/g, "\\.")} does not serve them`, "m"));
  // The document answers anyone: help sends no token for it.
  assert.deepEqual(requests.map(({ url, authorization }) => [url.pathname, authorization]), [["/v2/openapi.json", undefined]]);

  const all = await cli(env, ["help", "--all"]);
  assert.equal(all.code, 0, all.err);
  assert.match(all.out, /^ {2}stats /m);
  assert.match(all.out, /^ {2}runs +.*\bcancel\b/m);
  assert.doesNotMatch(all.out, /not listed/);
  assert.equal(requests.length, 1, "help --all reads no document");

  const noun = await cli(env, ["runs"]);
  assert.equal(noun.code, 0, noun.err);
  assert.match(noun.out, /agentrun runs get RUN_ID/);
  assert.doesNotMatch(noun.out, /agentrun runs cancel/);
  assert.match(noun.out, /commands are not listed/);
});

test("help lists every command, saying why, when the named server's document cannot be read", async (t) => {
  const { base } = await serverOf(t, { "/v2/openapi.json": () => ({ status: 500, body: { error: { code: "internal", message: "no" } } }) });
  const failed = await cli({ ...scratch(), AGENTRUN_BASE_URL: base }, ["help"]);
  assert.equal(failed.code, 0, failed.err);
  assert.match(failed.out, /^ {2}stats /m);
  assert.match(failed.out, /Every command is listed: the server at .* did not give its commands \(GET \/openapi\.json answered 500\)\./);
  const port = await refusedPort(t);
  const unreached = await cli({ ...scratch(), AGENTRUN_BASE_URL: `http://127.0.0.1:${port}/v2` }, ["help"]); // key-gate: loopback-rule a port that refuses connections
  assert.equal(unreached.code, 0, unreached.err);
  assert.match(unreached.out, /^ {2}stats /m);
  assert.match(unreached.out, /Every command is listed: the server at http:\/\/127\.0\.0\.1:\d+\/v2 did not give its commands \(ECONNREFUSED\)\./);
});

test("help with no server named reads no document and lists every command", async () => {
  const plain = await cli(scratch(), ["help"]);
  assert.equal(plain.code, 0, plain.err);
  assert.match(plain.out, /^ {2}stats /m);
  assert.doesNotMatch(plain.out, /not listed|Every command is listed/);
});

test("tools catalog prints the server's page, with the flags as its query", async (t) => {
  const page = { tools: [{ source: "builtin", grant: "web_search", name: "web_search", auth: "none", connected: null }], next_cursor: "c1", sources: { builtin: { available: true } } };
  const { base, requests } = await serverOf(t, { "/v2/tools/catalog": () => ({ status: 200, body: page }) });
  const got = await cli({ ...scratch(), AGENTRUN_BASE_URL: base, AGENTRUN_API_KEY: KEY }, ["tools", "catalog", "--source", "builtin,fal", "--q", "web search", "--category", "media", "--limit", "5"]);
  assert.equal(got.code, 0, got.err);
  assert.deepEqual(JSON.parse(got.out), page);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].authorization, `Bearer ${KEY}`);
  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), { source: "builtin,fal", q: "web search", category: "media", limit: "5" });
});

test("tools catalog --connected reads every Composio page and keeps the toolkits connected as asked", async (t) => {
  const pages = { "": { tools: [toolkit("github", true), toolkit("gmail", false)], next_cursor: "p2", sources: { composio: { available: true, loading: true } } }, p2: { tools: [toolkit("slack", true), toolkit("linear", false)], next_cursor: null, sources: { composio: { available: true, loading: false } } } };
  const { base, requests } = await serverOf(t, { "/v2/tools/catalog": (url) => ({ status: 200, body: pages[url.searchParams.get("cursor") ?? ""] }) });
  const env = { ...scratch(), AGENTRUN_BASE_URL: base, AGENTRUN_API_KEY: KEY };
  const connected = await cli(env, ["tools", "catalog", "--connected", "true", "--q", "git"]);
  assert.equal(connected.code, 0, connected.err);
  const printed = JSON.parse(connected.out);
  assert.deepEqual(printed.tools.map((tool) => tool.name), ["github", "slack"]);
  assert.equal(printed.next_cursor, null);
  assert.deepEqual(printed.sources, pages.p2.sources, "the last page's sources");
  assert.deepEqual(requests.map(({ url }) => Object.fromEntries(url.searchParams)), [{ source: "composio", q: "git" }, { source: "composio", q: "git", cursor: "p2" }]);

  const unconnected = await cli(env, ["tools", "catalog", "--connected", "false"]);
  assert.equal(unconnected.code, 0, unconnected.err);
  assert.deepEqual(JSON.parse(unconnected.out).tools.map((tool) => [tool.name, tool.connect.path]), [["gmail", "/v2/connections/gmail/link"], ["linear", "/v2/connections/linear/link"]]);
});

test("tools catalog on a server with no catalog says where a server of your own lists its tools, exit 5", async (t) => {
  const { base } = await serverOf(t, {});
  const got = await cli({ ...scratch(), AGENTRUN_BASE_URL: base, AGENTRUN_API_KEY: KEY }, ["tools", "catalog"]);
  assert.equal(got.code, 5);
  assert.equal(got.out, "");
  assert.match(got.err, /has no tool catalog \(404\).*agentrun server capabilities.*agentrun mcp-servers list/);
});

test("tools catalog refuses a bad filter before any request", async (t) => {
  const env = { ...scratch(), AGENTRUN_BASE_URL: `http://127.0.0.1:${await refusedPort(t)}/v2`, AGENTRUN_API_KEY: KEY }; // key-gate: loopback-rule a port that refuses connections
  for (const [args, said] of [
    [["--source", "web"], /--source takes builtin, fal, monid, composio, contextforge, custom/],
    [["--connected", "yes"], /--connected takes true or false/],
    [["--connected", "true", "--source", "fal"], /--source must include composio/],
    [["--limit", "0"], /--limit takes a whole number from 1 to 100/],
  ]) {
    const got = await cli(env, ["tools", "catalog", ...args]);
    assert.equal(got.code, 2, args.join(" "));
    assert.match(got.err, said);
  }
});

test("local list-mcp-server-names points at tools catalog for what a name alone does not say", async (t) => {
  const { base } = await serverOf(t, { "/v2/settings/mcp-server-names": () => ({ status: 200, body: { names: ["github"] } }) });
  const got = await cli({ ...scratch(), AGENTRUN_BASE_URL: base, AGENTRUN_API_KEY: KEY }, ["local", "list-mcp-server-names"]);
  assert.equal(got.code, 0, got.err);
  assert.deepEqual(JSON.parse(got.out), { names: ["github"] });
  assert.match(got.err, /agentrun tools catalog --source composio lists each toolkit with the auth it needs/);
});
