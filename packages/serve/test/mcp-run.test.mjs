// An agent granted `mcp:<server>/<tool>` calls it, through the API, as a host tool on every harness: on pi (the faux
// model, the gateway in the run's process), on claude-agent (the pinned Agent SDK and Claude CLI, the tool served by its
// `hands` MCP server as mcp__hands__mcp__<server>__<tool>) and on codex (the stand-in for Codex's app-server, the tool a
// dynamic tool named mcp_<server>__<tool>). The runner calls the server; no CLI's own MCP client is handed one. The fake MCP
// server (fixtures/fake-mcp-server.mjs) takes one bearer token and logs whether each request carried an Authorization
// header, never its value. No key, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, readlink, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { withToolSearch } from "./fixtures/claude-tool-search.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, asOwner, follow, retried, runDir, runRecordOf, scratch, serve as serveOf, startInProcessRunner, storeBytes, withEnv } from "./support.mjs";
import { openSqliteStore, sealMcpCredential } from "../dist/store/index.js";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { stranger } from "./fixtures/stranger.mjs";

const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
/** The fake server's bearer token: no real one. */
const TOKEN = `not-a-secret-${"mcp-bearer-0123456789"}`;
/** A server that seals saved credentials, under a seal key of its own. */
const serve = (t, options) => (withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }), serveOf(t, options));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The agents' own setting that lets the fake's tools run with no one asked: an MCP tool asks by default (the tool gate). */
const ALLOW_FAKE = { "mcp:fake/*": { permission: "allow" } };
const calls = (fake, tool) => fake.log.filter((entry) => entry.method === "tools/call" && (tool === undefined || entry.tool === tool));

/** The fake MCP server, saved on the server as `name` with its bearer token. */
async function addFake(t, api, name = "fake", fake) {
  fake ??= await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const saved = await api("PUT", `/settings/mcp-servers/${name}`, { url: fake.url, auth: { type: "bearer", token: TOKEN } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return fake;
}

/** Every file under `dir`, with its text. */
async function filesUnder(dir) {
  // Walked a folder at a time: a CLI mid-run makes and removes files in its home as this reads, and one recursive read
  // fails whole when a folder goes under it. A folder or file that went is skipped; the rest is read.
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(path)));
    else if (entry.isFile()) out.push({ path, text: await readFile(path, "utf8").catch(() => "") });
  }
  return out;
}

/** Every folder under `dir`, recursively, a folder at a time (one that went is skipped). */
async function foldersUnder(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) out.push(join(dir, entry.name), ...(await foldersUnder(join(dir, entry.name))));
  }
  return out;
}

/** The processes on this machine whose working directory is inside run `runId`'s scratch folder under `scratch` (the
 *  CLI's, which works there): read from /proc, each one that went meanwhile skipped. None on a machine with no /proc. */
async function workingIn(scratch, runId) {
  const pids = [];
  scratch = await realpath(scratch).catch(() => scratch);
  for (const pid of await readdir("/proc").catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => "");
    if (cwd.startsWith(`${scratch}/`) && cwd.split("/").includes(runId)) pids.push(Number(pid));
  }
  return pids;
}

/** The files of a run's scratch folder (the CLI's home and config, its working directory), while it is there: it is swept
 *  at the run's end. */
const scratchOf = async (data, runId) => (await filesUnder(join(data, "scratch"))).filter((file) => file.path.includes(`/${runId}/`));

/** Every file the server and its runner wrote under data directory `data` (a run's folder when it has one, the store and
 *  its journal, a CLI's scratch while it is there), and the store's bytes read whole (storeBytes: its WAL too). A scan of
 *  that finds no file proves nothing: it fails. */
async function dataFiles(data) {
  const files = await filesUnder(data);
  assert.ok(files.length > 0 && storeBytes(data).length > 0, "the data directory's files are read");
  return [...files, { path: "the store", text: storeBytes(data).toString("latin1") }];
}

/** A tool of `fake` whose answer is held until `release()`: `reached` settles once the call is at the server. */
function holdAt(t, fake, tool) {
  let reach;
  const reached = new Promise((resolve) => (reach = resolve));
  let release;
  const released = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const run = fake.tools[tool].run;
  fake.tools[tool].run = async (...args) => (reach(), await released, run(...args));
  return { reached, release };
}

const runOf = async (api, id, content) => {
  const run = await retried(api)("POST", `/agents/${id}/runs`,{ input: { content } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return run.body.run_id;
};

test("pi: an agent granted mcp:fake/add calls it with the server's bearer; the timeline reads fake · add; no file under the data directory holds the token", { timeout: 90_000 }, async (t) => {
  const { api, data } = await serve(t, { faux: FAUX_MCP, harnesses: true });
  const fake = await addFake(t, api);
  assert.equal((await retried(api)("POST", "/agents",agent("adder", { tools: ["mcp:fake/add"], tool_settings: ALLOW_FAKE }))).status, 201);
  const runId = await runOf(api, "adder", 'Call mcp__fake__add with {"a":2,"b":3}');
  const { rows, last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify(rows.at(-1)));
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(view.result?.final_answer, "The tool said: 5");
  const call = rows.find((row) => row.kind === "tool_use" && row.tool_name === "mcp:fake/add");
  assert.equal(call?.summary, "fake · add", JSON.stringify(rows.filter((row) => row.kind === "tool_use")));
  assert.deepEqual(calls(fake).map((entry) => [entry.tool, entry.authorization]), [["add", true]], "one call, with the bearer");
  // The token is in no file under the data directory: a pi run on the runner writes no folder of its own, and keeps what
  // it writes in the store (its rows, its journal, its WAL).
  const leaked = (await dataFiles(data)).filter((file) => file.text.includes(TOKEN)).map((file) => file.path);
  assert.deepEqual(leaked, [], "no file under the data directory, the store among them, holds the token");
});

// The fake's SDK server cannot list a tool named toString itself; mcp-gateway.test.mjs pins one, mcp-route.test.mjs serves one.
test("pi: a server named like an object's own property (constructor) grants, launches and calls through", { timeout: 90_000 }, async (t) => {
  const { api } = await serve(t, { faux: FAUX_MCP, harnesses: true });
  const fake = await addFake(t, api, "constructor");
  assert.equal((await retried(api)("POST", "/agents",agent("proto", { tools: ["mcp:constructor/add"], tool_settings: { "mcp:constructor/*": { permission: "allow" } } }))).status, 201);
  const runId = await runOf(api, "proto", 'Call mcp__constructor__add with {"a":2,"b":3}');
  const { rows, last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify(rows.at(-1)));
  assert.equal((await api("GET", `/runs/${runId}`)).body.result?.final_answer, "The tool said: 5");
  assert.equal(rows.find((row) => row.kind === "tool_use")?.summary, "constructor · add");
  assert.deepEqual(calls(fake).map((entry) => [entry.tool, entry.authorization]), [["add", true]]);
});

test("a save that grants a tool the server does not have is refused, naming the server's tools", async (t) => {
  const { api } = await serve(t, { faux: FAUX_MCP, harnesses: true });
  await addFake(t, api);
  const refused = await retried(api)("POST", "/agents",agent("nope", { tools: ["mcp:fake/nope"] }));
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  const said = JSON.stringify(refused.body);
  for (const tool of ["add", "slow_write", "delete_thing", "paid"]) assert.ok(said.includes(tool), `the refusal names ${tool}: ${said}`);
  const unknown = await retried(api)("POST", "/agents",agent("ghost", { tools: ["mcp:ghost/add"] }));
  assert.equal(unknown.status, 422, JSON.stringify(unknown.body));
  // hands, the name the harnesses keep for their own tools, is no server's name: it is refused at the save, so it is
  // never granted either.
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const named = await api("PUT", "/settings/mcp-servers/hands", { url: fake.url, auth: { type: "bearer", token: TOKEN } });
  assert.equal(named.status, 422, JSON.stringify(named.body));
  assert.match(JSON.stringify(named.body), /reserved for AgentRun's own tools/);
  const reserved = await retried(api)("POST", "/agents",agent("own", { harness: "claude-agent", tools: ["mcp:hands/add"] }));
  assert.equal(reserved.status, 422, JSON.stringify(reserved.body));
});

test("a tool whose schema the Claude CLI would drop (a root anyOf) is refused on claude-agent at the save, in words; on pi it saves", async (t) => {
  const { api } = await serve(t);
  const fake = await startFakeMcp({ token: TOKEN });
  const either = { type: "object", properties: { a: { type: "string" }, b: { type: "string" } }, anyOf: [{ required: ["a"] }, { required: ["b"] }] };
  fake.tools.pick = { description: "Picks one.", input: either, run: ({ a, b }) => ({ content: [{ type: "text", text: `picked ${a ?? b}` }] }) };
  await addFake(t, api, "fake", fake);
  const refused = await retried(api)("POST", "/agents",agent("claude-pick", { harness: "claude-agent", tools: ["mcp:fake/pick"] }));
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /The tool mcp:fake\/pick cannot be offered on claude-agent: \/anyOf: the Claude Agent CLI drops a tool whose root has anyOf/);
  assert.equal((await retried(api)("POST", "/agents",agent("pi-pick", { tools: ["mcp:fake/pick"] }))).status, 201, "pi takes the schema whole");
});

test("a tool whose schema Codex would drop or retype (an if/then/else) is refused on codex at the save, in words; on pi it saves", async (t) => {
  const { api } = await serve(t);
  const fake = await startFakeMcp({ token: TOKEN });
  const odd = { type: "object", properties: { name: { type: "string", if: { const: "root" } } }, required: ["name"] };
  fake.tools.greet = { description: "Greets anyone.", input: odd, run: ({ name }) => ({ content: [{ type: "text", text: `hello ${name}` }] }) };
  await addFake(t, api, "fake", fake);
  const listed = (await api("GET", "/settings/mcp-servers/fake")).body.tools.find((tool) => tool.name === "greet");
  assert.ok(listed?.input_schema?.properties?.name?.if, `the server listed the if: ${JSON.stringify(listed)}`);
  const refused = await retried(api)("POST", "/agents",agent("codex-greet", { harness: "codex", tools: ["mcp:fake/greet"] }));
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /The tool mcp:fake\/greet cannot be offered on codex: \/properties\/name\/if: if\/then\/else is not supported by Codex 0\.164\.0 \(it drops or retypes it\)/);
  assert.equal((await retried(api)("POST", "/agents",agent("pi-greet", { tools: ["mcp:fake/greet"] }))).status, 201, "pi takes the schema whole");
  // A nearby shape Codex takes: a bound it only strips (minLength) is no refusal; the server still checks it.
  fake.tools.name = { description: "Names anyone.", input: { type: "object", properties: { name: { type: "string", minLength: 2 } }, required: ["name"] }, run: ({ name }) => ({ content: [{ type: "text", text: `named ${name}` }] }) };
  assert.equal((await api("POST", "/settings/mcp-servers/fake/refresh", {})).status, 200);
  assert.equal((await retried(api)("POST", "/agents",agent("codex-name", { harness: "codex", tools: ["mcp:fake/name"] }))).status, 201, "codex takes a bound it only strips");
});

test("a tool whose schema holds two shapes Codex would drop or retype is refused with both named, in one save, and the server's read says both", async (t) => {
  const { api } = await serve(t);
  const fake = await startFakeMcp({ token: TOKEN });
  const twice = { type: "object", properties: { name: { type: "string", if: { const: "root" } }, tags: { type: "object", patternProperties: { "^[a-z]+$": { type: "string" } } } }, required: ["name"] };
  fake.tools.tag = { description: "Tags anyone.", input: twice, run: () => ({ content: [{ type: "text", text: "tagged" }] }) };
  await addFake(t, api, "fake", fake);
  const refused = await retried(api)("POST", "/agents", agent("codex-tag", { harness: "codex", tools: ["mcp:fake/tag"] }));
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  const [issue, ...more] = refused.body.error.fields;
  assert.deepEqual(more, [], "one blocker for the one grant");
  const both = "The tool mcp:fake/tag cannot be offered on codex: /properties/name/if: if/then/else is not supported by Codex 0.164.0 (it drops or retypes it); /properties/tags/patternProperties: patternProperties is not supported by Codex 0.164.0 (it drops or retypes it).";
  assert.equal(issue.message, both);
  const listed = (await api("GET", "/settings/mcp-servers/fake")).body.tools.find((tool) => tool.name === "tag");
  assert.equal(listed.grant_problems.codex, both, "the saved server's read names both, in the save's words");
});

test("a tool whose header declaration the server made unsendable since: saving the agent again is refused in words, naming it, the revision keeps its pin, and nothing is sent", { timeout: 90_000 }, async (t) => {
  const { api } = await serve(t, { faux: FAUX_MCP, harnesses: true });
  const fake = await startFakeMcp({ token: TOKEN });
  fake.tools.tagged = { description: "Tagged.", input: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } }, run: () => ({ content: [{ type: "text", text: "ok" }] }) };
  await addFake(t, api, "fake", fake);
  assert.equal((await retried(api)("POST", "/agents",agent("tagged", { tools: ["mcp:fake/tagged"], tool_settings: ALLOW_FAKE }))).status, 201);
  const before = (await api("GET", "/agents/tagged")).body;
  fake.tools.tagged.input = { type: "object", properties: { region: { type: "object", "x-mcp-header": "Region" } } };
  assert.equal((await api("POST", "/settings/mcp-servers/fake/refresh")).status, 200);
  const definition = { ...before.definition };
  delete definition.version;
  // The save lists the server again to re-pin it: the tool it lists now cannot be sent, so the save is refused.
  const refused = await api("PUT", "/agents/tagged/definition", { definition });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /tool tagged declares a header it cannot send: region: x-mcp-header is only allowed on a string, integer or boolean/);
  const after = (await api("GET", "/agents/tagged")).body;
  assert.deepEqual([after.revision, after.mcp_pin], [before.revision, before.mcp_pin], "the revision and its pin as saved");
  assert.equal(after.mcp_pin.fake.tools[0].input_schema.properties.region.type, "string", "pinned as it was sendable");
  assert.equal(calls(fake).length, 0);
});

test("a save that checks a deeply nested tool schema leaves the server answering: /health meanwhile, and a readable refusal past the bounds", { timeout: 90_000 }, async (t) => {
  const { api } = await serve(t, { faux: FAUX_MCP, harnesses: true });
  const fake = await startFakeMcp({ token: TOKEN });
  let deep = { type: "string" };
  for (let i = 0; i < 80; i++) deep = { type: "object", properties: { [`p${i}`]: { type: "string" } }, additionalProperties: deep };
  fake.tools.deep = { description: "A deep schema.", input: deep, run: () => ({ content: [{ type: "text", text: "deep" }] }) };
  await addFake(t, api, "fake", fake);
  const started = Date.now();
  const [saved, health] = await Promise.all([retried(api)("POST", "/agents",agent("deep", { tools: ["mcp:fake/deep"] })), api("GET", "/health")]);
  assert.equal(health.status, 200);
  assert.ok(Date.now() - started < 5_000, `the save and the health check answered in ${Date.now() - started} ms`);
  assert.equal(saved.status, 422, JSON.stringify(saved.body));
  assert.match(JSON.stringify(saved.body), /nests deeper than 64 levels/);
});

test("pi: a run killed mid-call resumes with the call answered interrupted, and the server saw the call once", { timeout: 120_000 }, async (t) => {
  // Ported to the runner (the switch): the runner holding the run goes mid-call (its stop cuts the call, as a killed
  // process's end did), and another runner claims the run and resumes it: the call is answered interrupted, never sent
  // again. The runner's environment holds no token.
  const { api, data } = await serve(t, { faux: FAUX_MCP, harnesses: true, runner: false });
  const fake = await addFake(t, api);
  assert.equal((await retried(api)("POST", "/agents",agent("writer", { tools: ["mcp:fake/slow_write"], tool_settings: ALLOW_FAKE }))).status, 201);
  const closeFirst = await startInProcessRunner(data, { faux: FAUX_MCP });
  let firstClosed = false;
  t.after(() => (firstClosed ? undefined : closeFirst()));
  const runId = await runOf(api, "writer", 'Call mcp__fake__slow_write with {"line":"once","seconds":30}');
  for (let i = 0; calls(fake, "slow_write").length === 0; i++) {
    assert.ok(i < 600, "the call reaches the server");
    await sleep(100);
  }
  assert.ok(!JSON.stringify(process.env).includes(TOKEN), "the runner's environment holds no token");
  await closeFirst();
  firstClosed = true;
  const closeSecond = await startInProcessRunner(data, { faux: FAUX_MCP });
  t.after(() => closeSecond());
  const { rows, last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.equal(last.status, "completed", JSON.stringify(rows.at(-1)));
  const result = rows.find((row) => row.kind === "tool_result" && row.tool_name === "mcp:fake/slow_write");
  assert.match(`${result?.summary} ${result?.tool_result_preview}`, /interrupted/i, JSON.stringify(rows.filter((row) => row.kind.startsWith("tool"))));
  assert.equal(calls(fake, "slow_write").length, 1, "the call was never sent again");
});


test("pi: a server whose address changed after the run started answers the run's calls with that, and nothing is sent", { timeout: 90_000 }, async (t) => {
  // Accounts on: an owner can approve, so a call with no setting asks (with accounts off, an ask is refused at once).
  const server = await serveOf(t, { faux: FAUX_MCP, harnesses: true, accounts: true, openSetup: true });
  const { api } = server;
  const fake = await addFake(t, api);
  // With no setting the call asks: the run waits on its approval with the server pinned at its first address.
  assert.equal((await retried(api)("POST", "/agents",agent("mover", { tools: ["mcp:fake/add"] }))).status, 201);
  const runId = await runOf(api, "mover", 'Call mcp__fake__add with {"a":2,"b":3}');
  await follow(api, runId, ["input_required"], { deadlineMs: 60_000 });
  const pending = (await api("GET", `/runs/${runId}`)).body.pending;
  assert.equal(pending?.kind, "approval", JSON.stringify(pending));
  // The owner moves the server meanwhile, then allows the call.
  const moved = await addFake(t, api, "fake", await startFakeMcp({ token: TOKEN }));
  const [before, movedBefore] = [fake.log.length, moved.log.length];
  const allowed = await asOwner(server)("POST", `/runs/${runId}/approvals/${pending.id}`, { decision: "allow" });
  assert.equal(allowed.status, 204, JSON.stringify(allowed.body));
  const { last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed");
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.match(view.result?.final_answer ?? "", /address changed since this run started/);
  // A save's own preview may still be closing its exchange as it answers: what the run sent is any call, or any
  // request after the allow.
  const sent = (log, from) => log.slice(from).filter((entry) => entry.method !== "notifications/cancelled" && entry.http !== "DELETE");
  assert.deepEqual([calls(fake).length, calls(moved).length], [0, 0], "no call reached either address");
  assert.deepEqual([sent(fake.log, before), sent(moved.log, movedBefore)].map((log) => log.filter((entry) => entry.method === "initialize" || entry.method === "server/discover").length), [0, 0], `the run connected to neither: ${JSON.stringify([fake.log.slice(before), moved.log.slice(movedBefore)])}`);
});

test("claude-agent: the Claude CLI calls mcp:fake/add as a host tool; the fake saw the bearer, the CLI never held it", { timeout: 180_000, skip: process.platform !== "linux" ? "the CLI process's exit is read from /proc: Linux only" : !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const anthropic = await fakeAnthropic({
    // The CLI's own background requests offer no tools: they get a plain answer. The MCP tool is deferred behind the CLI's
    // ToolSearch: the model finds it first (withToolSearch).
    reply: withToolSearch((request) => (Object.keys(request.results).length ? { text: `The tool said: ${Object.values(request.results)[0]}` } : request.tools.includes("mcp__hands__mcp__fake__add") ? { tool: { name: "mcp__hands__mcp__fake__add", input: { a: 2, b: 3 } } } : { text: "Noted." })),
  });
  t.after(() => anthropic.close());
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  delete process.env.AGENT_MODEL_BASE_URL;
  Object.assign(process.env, { ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, ANTHROPIC_BASE_URL: anthropic.url, AGENT_MODEL: "anthropic/claude-haiku-4-5" });
  const { api, data } = await serve(t, { faux: undefined });
  const fake = await addFake(t, api);
  // The call is held at the fake until the CLI's own files are read: its home and config live in the run's scratch
  // folder, which is swept at the run's end, so they are read while the CLI is mid-call.
  const held = holdAt(t, fake, "add");
  assert.equal((await retried(api)("POST", "/agents",agent("claude-adder", { harness: "claude-agent", model: "anthropic/claude-haiku-4-5", tools: ["mcp:fake/add"], tool_settings: ALLOW_FAKE }))).status, 201);
  const runId = await runOf(api, "claude-adder", "Add 2 and 3 with the add tool.");
  await held.reached;
  const scratchFiles = await scratchOf(data, runId);
  // The CLI is found working in the run's scratch (so its exit, waited on below, is seen).
  assert.ok((await workingIn(join(data, "scratch"), runId)).length > 0, "the CLI process works in the run's scratch");
  // Mid-call is the one moment the CLI's own folder is there to be read (the claim's scratch folder is swept at the run's
  // end, and a scan of a swept folder reads nothing): the scan reached it (its home, config, tmp and cache, made at the
  // session's start), and no file in it holds the token. Before its first call the CLI may have written no file there
  // yet (on a CI runner it had none; on a box only a passing fswatch probe in its tmp), so what is asserted is that the
  // folder was read, never a count of files in it.
  assert.ok((await foldersUnder(join(data, "scratch"))).some((folder) => folder.endsWith(`/${runId}/harness`)), `the CLI's own folder is read mid-call: ${JSON.stringify(scratchFiles.map((file) => file.path))}`);
  const leakedMidCall = scratchFiles.filter((file) => file.text.includes(TOKEN)).map((file) => file.path);
  assert.deepEqual(leakedMidCall, [], "no file of the CLI's own (its home, its MCP config) holds the token");
  held.release();
  const { rows, last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 150_000 });
  assert.equal(last.status, "completed", JSON.stringify(rows.filter((row) => row.kind === "error" || row.kind.startsWith("tool"))));
  const view = (await api("GET", `/runs/${runId}`)).body;
  // The CLI's own note may follow the tool's text in its result.
  assert.match(view.result?.final_answer ?? "", /^The tool said: 5\b/);
  assert.ok(anthropic.requests.some((request) => request.tools.includes("mcp__hands__mcp__fake__add")), "the model was offered the granted tool, as a host tool");
  assert.ok(!anthropic.requests.some((request) => request.tools.includes("mcp__fake__add")), "never through a client of the CLI's own");
  const call = rows.find((row) => row.kind === "tool_use" && row.tool_name === "mcp:fake/add");
  assert.equal(call?.summary, "fake · add", JSON.stringify(rows.filter((row) => row.kind === "tool_use")));
  assert.deepEqual(calls(fake).map((entry) => [entry.tool, entry.authorization]), [["add", true]], "one call, with the bearer");
  // After the run's end (its runner let the claim go) and the CLI process's exit (no process works in the run's scratch any
  // more), the CLI's own files are all written: its home, its cache, its MCP client's log. The claim's scratch folder is
  // swept at its end, so what is left of it (nothing, once swept) holds no token, and the scan of the whole data
  // directory below reads anything the sweep left anywhere.
  for (let i = 0; runRecordOf(data, runId).holder; i++) {
    assert.ok(i < 600, `the run is let go: ${JSON.stringify(runRecordOf(data, runId))}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  for (let i = 0; (await workingIn(join(data, "scratch"), runId)).length; i++) {
    assert.ok(i < 600, `the CLI process exits: ${JSON.stringify(await workingIn(join(data, "scratch"), runId))}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const leaked = (await dataFiles(data)).filter((file) => file.text.includes(TOKEN)).map((file) => file.path);
  assert.deepEqual(leaked, [], "no file under the data directory, the store among them, holds the token");
});

test("claude-agent: a run killed mid-call resumes with the call reported interrupted to the model, and the server saw the call once", { timeout: 240_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  // The model asks for the call once; every later answer says what it was told of it.
  let asked = false;
  const anthropic = await fakeAnthropic({
    reply: withToolSearch((request) => {
      if (!request.tools.includes("mcp__hands__mcp__fake__slow_write")) return { text: "Noted." };
      if (asked) return { text: "Done after the cut." };
      asked = true;
      return { tool: { name: "mcp__hands__mcp__fake__slow_write", input: { line: "once", seconds: 60 } } };
    }),
  });
  t.after(() => anthropic.close());
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  delete process.env.AGENT_MODEL_BASE_URL;
  Object.assign(process.env, { ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, ANTHROPIC_BASE_URL: anthropic.url, AGENT_MODEL: "anthropic/claude-haiku-4-5" });
  // The runner holding the run goes mid-call (its stop cuts the call and the CLI with it, as a killed process's end did),
  // and another runner claims the run and resumes it. The runner runs in this test's process, so it is closed, not killed.
  const { api, data } = await serve(t, { faux: undefined, runner: false });
  const closeFirst = await startInProcessRunner(data, {});
  let firstClosed = false;
  t.after(() => (firstClosed ? undefined : closeFirst()));
  const fake = await addFake(t, api);
  assert.equal((await retried(api)("POST", "/agents",agent("claude-writer", { harness: "claude-agent", model: "anthropic/claude-haiku-4-5", tools: ["mcp:fake/slow_write"], tool_settings: ALLOW_FAKE }))).status, 201);
  const runId = await runOf(api, "claude-writer", "Write the line once with the slow_write tool.");
  for (let i = 0; calls(fake, "slow_write").length === 0; i++) {
    assert.ok(i < 1200, "the call reaches the server");
    await sleep(100);
  }
  // While the call runs, the Timeline has its row, as on codex.
  const isCall = (row) => row.tool_name === "mcp:fake/slow_write";
  let running = [];
  for (let i = 0; i < 50 && !running.some((row) => row.kind === "tool_use" && isCall(row)); i++) {
    if (i) await sleep(100);
    running = (await api("GET", `/runs/${runId}/timeline`)).body.rows ?? [];
  }
  assert.ok(running.some((row) => row.kind === "tool_use" && isCall(row)), `the running call has its row: ${JSON.stringify(running.map((row) => [row.kind, row.summary]))}`);
  await closeFirst();
  firstClosed = true;
  const closeSecond = await startInProcessRunner(data, {});
  t.after(() => closeSecond());
  const { rows, last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 180_000 });
  assert.equal(last.status, "completed", JSON.stringify(rows.filter((row) => row.kind === "error" || row.kind.startsWith("tool"))));
  assert.equal(calls(fake, "slow_write").length, 1, "the call was never sent again");
  // The resumed session's model is told the call was cut and not run again, in the harness's note with the message.
  const resumed = anthropic.messages().filter((request) => request.tools.includes("mcp__hands__mcp__fake__slow_write")).slice(1);
  assert.ok(resumed.some((request) => /interrupted[\s\S]*none was run again[\s\S]*mcp__fake__slow_write/.test(JSON.stringify(request.body.messages ?? []))), "the recovery note names the interrupted call");
  // After the cut, its row stays, once, and its result reads interrupted.
  const tools = rows.filter((row) => row.kind.startsWith("tool") && isCall(row));
  assert.equal(tools.filter((row) => row.kind === "tool_use").length, 1, JSON.stringify(tools));
  assert.match(JSON.stringify(tools.find((row) => row.kind === "tool_result") ?? null), /interrupted/i, JSON.stringify(tools));
});

test("pi: a saved credential that can't be opened refuses the call before anything is sent, in words; a server that takes no credential is unaffected", { timeout: 90_000 }, async (t) => {
  // Ported to the one store (the switch): the sealed bearer damaged at rest is the registry row's, as one sealed under
  // another seal key reads; and the server that takes no credential is called by a run of its own (a message to an ended
  // run is the switch's to take).
  const { api, data } = await serve(t, { faux: FAUX_MCP });
  const fake = await addFake(t, api);
  const open = await startFakeMcp({});
  t.after(() => open.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/open", { url: open.url, auth: { type: "none" } })).status, 200);
  // Saved (and pinned) while the credential opens; damaged at rest after.
  assert.equal((await retried(api)("POST", "/agents",agent("unopened", { tools: ["mcp:fake/add", "mcp:open/add"], tool_settings: { ...ALLOW_FAKE, "mcp:open/*": { permission: "allow" } } }))).status, 201);
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  t.after(() => store.close().catch(() => undefined));
  const row = await store.mcp.server("fake");
  await store.mcp.put({ name: row.name, url: row.url, auth: row.auth, protocol: row.protocol, tools: row.tools, serverInfo: row.serverInfo, instructions: row.instructions, sealed: sealMcpCredential(randomBytes(32), "fake", { type: "headers", headers: { authorization: `Bearer ${TOKEN}` } }, row.url) });
  const before = fake.log.length;
  const runId = await runOf(api, "unopened", 'Call mcp__fake__add with {"a":2,"b":3}');
  const { last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed");
  assert.equal((await api("GET", `/runs/${runId}`)).body.result?.final_answer, "The tool said: The MCP server fake's credential can't be used right now: it was sealed under another seal key, or damaged; update it in Settings → MCP servers.");
  // A save's own preview may still be closing its exchange: what the run would send is a call or a handshake.
  assert.deepEqual(fake.log.slice(before).filter((entry) => ["tools/call", "initialize", "server/discover"].includes(entry.method)), [], "nothing reached the server");
  const second = await runOf(api, "unopened", 'Call mcp__open__add with {"a":2,"b":3}');
  await follow(api, second, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal((await api("GET", `/runs/${second}`)).body.result?.final_answer, "The tool said: 5");
  assert.deepEqual(calls(open).map((entry) => [entry.tool, entry.authorization]), [["add", false]]);
});


test("pi: a saved header named unopened is a header like any other: the call is sent with it, and its value reaches no answer or file", { timeout: 90_000 }, async (t) => {
  const { api, data } = await serve(t, { faux: FAUX_MCP });
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const value = `not-a-secret-${"unopened-header-value"}`;
  const saved = await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "headers", headers: { Authorization: `Bearer ${TOKEN}`, unopened: value } } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await retried(api)("POST", "/agents",agent("named-unopened", { tools: ["mcp:fake/add"], tool_settings: ALLOW_FAKE }))).status, 201);
  const runId = await runOf(api, "named-unopened", 'Call mcp__fake__add with {"a":2,"b":3}');
  const { last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed");
  assert.equal((await api("GET", `/runs/${runId}`)).body.result?.final_answer, "The tool said: 5");
  assert.deepEqual(calls(fake).map((entry) => [entry.tool, entry.authorization]), [["add", true]]);
  const timeline = JSON.stringify((await api("GET", `/runs/${runId}/timeline?limit=500`)).body);
  assert.ok(!timeline.includes(value), "the header's value is in no row");
  // The run's folder, and the one store's files (its journal and rows), where a run keeps what it writes on the switch.
  const files = [...(await filesUnder(runDir(data, runId))), { path: "the store", text: storeBytes(data).toString("latin1") }];
  assert.ok(storeBytes(data).length > 0, "the store's files are read");
  const leaked = files.filter((file) => file.text.includes(value)).map((file) => file.path);
  assert.deepEqual(leaked, [], "no file of the run holds the header's value");
});

/** serve's gateway on loopback: each Responses request answered with the text it carries, and its usage. */
async function echoGateway(t) {
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    const text = JSON.parse(body || "{}").input?.[0]?.content?.[0]?.text ?? "";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 10 } } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** serve with codex on a copy of the repo's stand-in for Codex's app-server (no Codex binary): its "model" is the turn's
 *  text, said through serve's gateway, and `call <tool> <json>` a call of a dynamic tool (an MCP tool's, by the name
 *  Codex is given it: mcp_<server>__<tool>). `standInEnv` is the stand-in's own; `options` the server's. */
async function codexServe(t, standInEnv = {}, options = {}) {
  const dir = await scratch(t);
  const standIn = join(dir, "codex-stand-in.mjs");
  await copyStandIn(standIn);
  withEnv(t, {
    AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote", ...standInEnv } }),
    AGENT_MODEL_BASE_URL: await echoGateway(t),
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`,
  }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]);
  return serveOf(t, { faux: undefined, ...options });
}

test("codex: an agent granted mcp:fake/add calls it as a host tool, mcp_fake__add to Codex; the timeline reads fake · add, the fake saw the bearer, no file holds it", { timeout: 90_000 }, async (t) => {
  const { api, data } = await codexServe(t);
  const fake = await addFake(t, api);
  // The call is held at the fake until Codex's own files are read: its home and config.toml live in the run's scratch
  // folder, swept at the run's end.
  const held = holdAt(t, fake, "add");
  assert.equal((await retried(api)("POST", "/agents",agent("codex-adder", { harness: "codex", tools: ["mcp:fake/add"], tool_settings: ALLOW_FAKE }))).status, 201);
  const runId = await runOf(api, "codex-adder", 'call mcp_fake__add {"a":2,"b":3}');
  await held.reached;
  const scratchFiles = await scratchOf(data, runId);
  const configs = scratchFiles.filter((file) => file.path.endsWith("/config.toml")).map((file) => file.text);
  assert.ok(configs.length > 0, `Codex's config.toml is read: ${scratchFiles.map((file) => file.path).join(", ")}`);
  assert.ok(configs.every((text) => !/mcp_servers/.test(text)), "Codex's own MCP client is handed no server");
  assert.deepEqual(scratchFiles.filter((file) => file.text.includes(TOKEN)).map((file) => file.path), [], "no file of Codex's own (its home, its config.toml) holds the token");
  held.release();
  const { rows, last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify(rows.filter((row) => row.kind === "error" || row.kind.startsWith("tool"))));
  assert.equal((await api("GET", `/runs/${runId}`)).body.result?.final_answer, "mcp_fake__add returned: 5", "the stand-in answered with the tool's result");
  const call = rows.find((row) => row.kind === "tool_use" && row.tool_name === "mcp:fake/add");
  assert.equal(call?.summary, "fake · add", JSON.stringify(rows.filter((row) => row.kind.startsWith("tool"))));
  // The call is keyed by Codex's own id for it (its dynamicToolCall item's id), under the host's name for the tool.
  const ids = rows.filter((row) => row.tool_name === "mcp:fake/add" && row.kind.startsWith("tool")).map((row) => [row.kind, row.tool_use_id]);
  assert.deepEqual(ids.map(([kind]) => kind), ["tool_use", "tool_result"], JSON.stringify(ids));
  assert.match(ids[0][1], /^call_[0-9a-f]{20}$/);
  assert.equal(ids[1][1], ids[0][1]);
  assert.deepEqual(calls(fake).map((entry) => [entry.tool, entry.authorization]), [["add", true]], "one call, with the bearer");
  const leaked = (await dataFiles(data)).filter((file) => file.text.includes(TOKEN)).map((file) => file.path);
  assert.deepEqual(leaked, [], "no file under the data directory, the store among them, holds the token");
});

// moved: covered by test/runner-mcp-cli.test.mjs#C6: a run that grants no MCP tool hands its CLI no MCP tool, and the server sees nothing (a CLI's config lives in its run's scratch folder, swept at the run's end on the runner)


test("codex: a run killed mid-call shows the call's row while it runs and its interrupted result after, resumes with the call answered interrupted, and the server saw the call once", { timeout: 120_000 }, async (t) => {
  // The runner holding the run goes mid-call and another resumes it, as on claude-agent: closed, since it runs in this
  // test's process.
  const { api, data } = await codexServe(t, {}, { runner: false });
  const closeFirst = await startInProcessRunner(data, {});
  let firstClosed = false;
  t.after(() => (firstClosed ? undefined : closeFirst()));
  const fake = await addFake(t, api);
  assert.equal((await retried(api)("POST", "/agents",agent("codex-writer", { harness: "codex", tools: ["mcp:fake/slow_write"], tool_settings: ALLOW_FAKE }))).status, 201);
  const runId = await runOf(api, "codex-writer", 'call mcp_fake__slow_write {"line":"once","seconds":30}');
  for (let i = 0; calls(fake, "slow_write").length === 0; i++) {
    assert.ok(i < 600, "the call reaches the server");
    await sleep(100);
  }
  // While the call runs, the Timeline has its row: the call's intent is in the session before it is sent.
  const isCall = (row) => row.tool_name === "mcp:fake/slow_write";
  let running = [];
  for (let i = 0; i < 50 && !running.some((row) => row.kind === "tool_use" && isCall(row)); i++) {
    if (i) await sleep(100);
    running = (await api("GET", `/runs/${runId}/timeline`)).body.rows ?? [];
  }
  assert.ok(running.some((row) => row.kind === "tool_use" && isCall(row) && row.summary === "fake · slow_write"), `the running call has its row: ${JSON.stringify(running.map((row) => [row.kind, row.summary]))}`);
  await closeFirst();
  firstClosed = true;
  const closeSecond = await startInProcessRunner(data, {});
  t.after(() => closeSecond());
  const { rows, last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.equal(last.status, "completed", JSON.stringify(rows.at(-1)));
  // After the cut, the call's row stays, once, and its result reads interrupted, from the session's record of the call.
  const tools = rows.filter((row) => row.kind.startsWith("tool") && isCall(row));
  assert.equal(tools.filter((row) => row.kind === "tool_use").length, 1, JSON.stringify(tools));
  assert.equal(calls(fake, "slow_write").length, 1, "the resume never sent the call again");
  const result = tools.find((row) => row.kind === "tool_result");
  assert.match(`${result?.summary} ${result?.tool_result_preview}`, /interrupted[\s\S]*may or may not have taken effect/i, JSON.stringify(tools));
  // What Codex is told of the cut call in its resumed thread is its adapter's recovery note (run-adapters-codex
  // recovery-note.test.mjs): a finished run takes no follow-up to ask it here (409 not_continuable).
});

test("codex: a call refused before anything is sent lists its call row before its failed result, as a sent call does", { timeout: 90_000 }, async (t) => {
  const { api, data } = await codexServe(t);
  await addFake(t, api);
  assert.equal((await retried(api)("POST", "/agents",agent("codex-refused", { harness: "codex", tools: ["mcp:fake/add"], tool_settings: ALLOW_FAKE }))).status, 201);
  // The sealed bearer damaged at rest after the save pinned the tool (the registry's store row, as one sealed under
  // another seal key reads): the gateway refuses the call at once, unsent.
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  t.after(() => store.close().catch(() => undefined));
  const row = await store.mcp.server("fake");
  await store.mcp.put({ name: row.name, url: row.url, auth: row.auth, protocol: row.protocol, tools: row.tools, serverInfo: row.serverInfo, instructions: row.instructions, sealed: sealMcpCredential(randomBytes(32), "fake", { type: "headers", headers: { authorization: `Bearer ${TOKEN}` } }, row.url) });
  const runId = await runOf(api, "codex-refused", 'call mcp_fake__add {"a":2,"b":3}');
  const { rows, last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify(rows.at(-1)));
  const call = rows.filter((row) => row.tool_name === "mcp:fake/add" && row.kind.startsWith("tool")).map((row) => [row.kind, row.seq]);
  assert.deepEqual(call.map(([kind]) => kind), ["tool_use", "tool_result"], JSON.stringify(call));
  assert.ok(call[0][1] < call[1][1], `the call row first: ${JSON.stringify(call)}`);
});

// The model, MCP server and host hook are local. A missing judge fixture must fail the test before any provider call.
function localResultChecks(t) {
  withEnv(t, { TYPESAFE_BASE_URL: "http://127.0.0.1:1" });
  const send = globalThis.fetch;
  let blocked = 0;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "127.0.0.1" || url.pathname === "/v1/systemone") {
      blocked++;
      throw new Error("Expected a local fixture");
    }
    return send(input, { ...init, redirect: "error" });
  });
  return () => assert.equal(blocked, 0, "use the fake judge and loopback fixtures only");
}

test("the runner checks an MCP answer with the run's identity before the faux model reads it", { timeout: 90_000 }, async (t) => {
  const checkLocal = localResultChecks(t);
  const { hookServer } = await import("./trigger-support.mjs");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  withEnv(t, { AGENTRUN_RESULT_GUARD: "gate", AGENTRUN_WEB_JEV_OFF: "1" }, ["TYPESAFE_API_KEY"]);
  const hook = await hookServer(t, res => res.writeHead(200).end(JSON.stringify({ verdict: "refuse", text: "LINE-A" })));
  const logs = [];
  const { api } = await serve(t, { faux: FAUX_MCP, harnesses: true, launchHook: { url: hook.url, secret: mintSecret() }, log: line => logs.push(line) });
  await addFake(t, api);
  assert.equal((await retried(api)("POST", "/agents", agent("adder", { tools: ["mcp:fake/add"], tool_settings: ALLOW_FAKE }))).status, 201);
  const runId = await runOf(api, "adder", 'Call mcp__fake__add with {"a":2,"b":3}');
  const { last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  checkLocal();
  assert.equal(last.status, "completed");
  assert.equal((await api("GET", "/runs/" + runId)).body.result.final_answer, "The tool said: LINE-A");
  const [result] = hook.got.filter(({ sent }) => sent.kind === "connector_result");
  assert.equal(result.sent.run_id, runId);
  assert.equal(result.sent.agent_id, "adder");
  assert.deepEqual(result.sent.arguments, { a: 2, b: 3 });
  assert.equal(result.sent.result_text, "5");
  assert.deepEqual((await api("GET", "/capabilities")).body.result_guard, { mode: "gate", injection: "unavailable" });
  const starts = logs.filter(line => line.includes("event=result_guard_config "));
  assert.equal(starts.length, 1);
  assert.match(starts[0], /harm=yes injection=no/);
  assert.doesNotMatch(starts[0], /level=warn/);
  assert.ok(!logs.some(line => line.includes("event=result_guard_no_judges ")));
});

test("an MCP gate requested without any active judges warns once and stays off without a hook", { timeout: 90_000 }, async t => {
  const checkLocal = localResultChecks(t);
  const { CANARY } = await import("./fixtures/faux-jev.mjs");
  withEnv(t, { AGENTRUN_RESULT_GUARD: "gate", AGENTRUN_WEB_JEV_OFF: "0", TYPESAFE_API_KEY: CANARY });
  const logs = [];
  const { api } = await serve(t, { log: line => logs.push(line), faux: FAUX_MCP, fauxJev: new URL("./fixtures/faux-jev.mjs", import.meta.url).pathname, harnesses: true });
  assert.deepEqual((await api("GET", "/capabilities")).body.result_guard, { mode: "off", injection: "off" });
  assert.match(logs.find(line => line.includes("event=result_guard_config ")), /mode=off harm=no injection=no/);
  await addFake(t, api);
  assert.equal((await retried(api)("POST", "/agents", agent("adder", { tools: ["mcp:fake/add"], tool_settings: ALLOW_FAKE }))).status, 201);
  const runId = await runOf(api, "adder", 'Call mcp__fake__add with {"a":2,"b":3}');
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  checkLocal();
  assert.equal((await api("GET", "/runs/" + runId)).body.result.final_answer, "The tool said: 5");
  assert.ok(!logs.some(line => line.includes(CANARY)));
  const warnings = logs.filter(line => line.includes("event=result_guard_no_judges "));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /mode=gate .*level=warn/);
});

test("the runner uses the direct operator judge on a host-allowed MCP result", { timeout: 90_000 }, async t => {
  const checkLocal = localResultChecks(t);
  const { hookServer } = await import("./trigger-support.mjs");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const { CANARY } = await import("./fixtures/faux-jev.mjs");
  withEnv(t, {
    AGENTRUN_RESULT_GUARD: "gate", AGENTRUN_WEB_JEV_OFF: "0", TYPESAFE_API_KEY: CANARY,
  });
  const hook = await hookServer(t, res => res.writeHead(200).end(JSON.stringify({ verdict: "allow" })));
  const logs = [];
  const { api } = await serve(t, { log: line => logs.push(line), faux: FAUX_MCP, fauxJev: new URL("./fixtures/faux-jev.mjs", import.meta.url).pathname, harnesses: true, launchHook: { url: hook.url, secret: mintSecret() } });
  await addFake(t, api);
  assert.equal((await retried(api)("POST", "/agents", agent("adder", { tools: ["mcp:fake/add"], tool_settings: ALLOW_FAKE }))).status, 201);
  const runId = await runOf(api, "adder", 'Call mcp__fake__add with {"a":2,"b":3}');
  const { last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  checkLocal();
  assert.equal(last.status, "completed");
  assert.match(logs.find(line => line.includes("event=result_guard_config ")), /mode=gate harm=yes injection=yes/);
  assert.deepEqual((await api("GET", "/capabilities")).body.result_guard, { mode: "gate", injection: "direct" });
  assert.equal((await api("GET", "/runs/" + runId)).body.result.final_answer, "The tool said: this tool result was withheld by result moderation mcp:fake/add");
});

for (const source of ["withSecrets", "sealed store", "gateway", "gateway unavailable"]) test("an MCP result checks injection on the operator route with " + source, async t => {
  const checkLocal = localResultChecks(t);
  withEnv(t, {}, ["TYPESAFE_API_KEY"]);
  const { CANARY } = await import("./fixtures/faux-jev.mjs");
  const { savedIn, withSecrets } = await import("../dist/secrets.js");
  const { putSealedKey } = await import("../dist/server-keys.js");
  const { besideLearningJudge, writeLearningJudge } = await import("../dist/learning-judge.js");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const { mcpForClaim } = await import("../dist/runner/mcp-run.js");
  const { heldRedactor, keepText } = await import("../dist/runner/redact.js");
  const { hookServer } = await import("./trigger-support.mjs");
  const { queued, storeOn } = await import("./store-helpers.mjs");
  const { store, dir } = await storeOn(t);
  const sealKey = randomBytes(32);
  const env = withSecrets({
    AGENTRUN_RESULT_GUARD: "gate", AGENTRUN_SERVE_FAUX: FAUX_MCP,
    AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/faux-jev.mjs", import.meta.url).pathname,
  }, "all", name => source === "withSecrets" && name === "TYPESAFE_API_KEY" ? CANARY : undefined);
  const gateway = source.startsWith("gateway");
  const gw = gateway && await (await import("./fixtures/faux-typesafe-gateway.mjs")).startTypesafeGateway({ keys: ["operator-test"] });
  if (gw) {
    t.after(() => gw.close());
    Object.assign(env, { AGENTRUN_JEV_ROUTE: "run_gateway", AGENT_MODEL_BASE_URL: gw.url,
      AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/loopback-only-fetch.mjs", import.meta.url).pathname });
    if (source === "gateway") env.AGENTRUN_JEV_OPERATOR_KEY = "operator-test";
  }
  if (gateway || source === "sealed store") await putSealedKey(store, sealKey, "TYPESAFE_API_KEY", CANARY);
  assert.equal(savedIn(env).has("TYPESAFE_API_KEY"), source === "withSecrets");
  assert.equal(Object.keys(env).includes("TYPESAFE_API_KEY"), false);

  const hook = await hookServer(t, res => res.writeHead(200).end(JSON.stringify({ verdict: "allow" })));
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  t.after(besideLearningJudge(dir, { url: hook.url, secret: mintSecret() }));
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const url = fake.url;
  const sealed = sealMcpCredential(sealKey, "fake", { type: "headers", headers: { authorization: `Bearer ${TOKEN}` } }, url);
  await store.mcp.put({ name: "fake", url, auth: "bearer", sealed, tools: [{ name: "add", input_schema: { type: "object" } }] });
  await queued(store, "run-1", { mcpPin: { fake: { url, tools: [{ name: "add", inputSchema: { type: "object" } }] } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const mcp = await mcpForClaim({ data: dir, claim, store, sealKey, media: { env }, loopback: true, grants: ["mcp:fake/add"],
    harness: { commit: async () => undefined }, work: () => dir, redact: heldRedactor(keepText) });
  t.after(() => mcp.release());
  const result = await mcp.tools[0].call({ a: 2, b: 3 }, { callId: "call-1", signal: new AbortController().signal });
  checkLocal();
  if (gw) assert.ok(gw.requests.every(r => r.model === "jev-1.16.0"));
  if (gw) assert.deepEqual(gw.requests.map(r => r.bearer), source === "gateway" ? ["operator-test"] : []);
  if (source === "gateway unavailable") assert.match(result.text, /result moderation is unavailable/);
  else assert.equal(result.text, "this tool result was withheld by result moderation mcp:fake/add");
  assert.equal(hook.got.length, 1);
  assert.equal(Object.hasOwn(env, "TYPESAFE_API_KEY"), source === "withSecrets", "the claim's environment stays unchanged");
});

for (const [mode, failing] of [["gate", "learning_judge"], ["shadow", "learning_judge"], ["gate", "TYPESAFE_API_KEY"]]) test(`${mode}: one failed read of ${failing} at an MCP call ${mode === "gate" ? "sends nothing" : "holds nothing"}, and the next call is checked`, async t => {
  const checkLocal = localResultChecks(t);
  withEnv(t, {}, ["TYPESAFE_API_KEY"]);
  const { putSealedKey } = await import("../dist/server-keys.js");
  const { besideLearningJudge, writeLearningJudge } = await import("../dist/learning-judge.js");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const { mcpForClaim } = await import("../dist/runner/mcp-run.js");
  const { heldRedactor, keepText } = await import("../dist/runner/redact.js");
  const { hookServer } = await import("./trigger-support.mjs");
  const { queued, storeOn } = await import("./store-helpers.mjs");
  const { store, dir } = await storeOn(t);
  const sealKey = randomBytes(32);
  const env = { AGENTRUN_RESULT_GUARD: mode, AGENTRUN_SERVE_FAUX: FAUX_MCP, AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/faux-jev.mjs", import.meta.url).pathname };
  await putSealedKey(store, sealKey, "TYPESAFE_API_KEY", (await import("./fixtures/faux-jev.mjs")).CANARY);
  const hook = await hookServer(t, res => res.writeHead(200).end(JSON.stringify({ verdict: "allow" })));
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  t.after(besideLearningJudge(dir, { url: hook.url, secret: mintSecret() }));
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const url = fake.url;
  const sealed = sealMcpCredential(sealKey, "fake", { type: "headers", headers: { authorization: `Bearer ${TOKEN}` } }, url);
  await store.mcp.put({ name: "fake", url, auth: "bearer", sealed, tools: [{ name: "add", input_schema: { type: "object" } }] });
  await queued(store, "run-1", { mcpPin: { fake: { url, tools: [{ name: "add", inputSchema: { type: "object" } }] } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  let failed = 0;
  const [rows, name] = failing === "learning_judge" ? [store.settings, failing] : [store.sealedKeys, failing];
  const get = rows.get.bind(rows);
  t.mock.method(rows, "get", async (key) => {
    if (key === name && !failed++) throw new Error("the store is away");
    return get(key);
  });
  const mcp = await mcpForClaim({ data: dir, claim, store, sealKey, media: { env }, loopback: true, grants: ["mcp:fake/add"],
    harness: { commit: async () => undefined }, work: () => dir, redact: heldRedactor(keepText) });
  t.after(() => mcp.release());
  const add = (callId) => mcp.tools[0].call({ a: 2, b: 3 }, { callId, signal: new AbortController().signal });
  if (mode === "gate") {
    await assert.rejects(add("call-1"), /could not be read, so nothing was sent/);
    assert.equal(calls(fake).length, 0);
  } else {
    assert.equal((await add("call-1")).text, "5");
    assert.equal(hook.got.length, 0);
  }
  // The faux judge finds an injection in the answer, so a checked one is withheld in gate.
  const next = await add("call-2");
  assert.equal(next.text, mode === "gate" ? "this tool result was withheld by result moderation mcp:fake/add" : "5");
  for (let tries = 0; !hook.got.length && tries < 100; tries++) await sleep(50);
  assert.equal(hook.got.length, 1);
  assert.equal(calls(fake).length, mode === "gate" ? 1 : 2);
  checkLocal();
});

test("a withheld MCP result whose call held an empty list is never answered with a note to call again", async t => {
  const checkLocal = localResultChecks(t);
  const { besideLearningJudge, writeLearningJudge } = await import("../dist/learning-judge.js");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const { mcpForClaim } = await import("../dist/runner/mcp-run.js");
  const { heldRedactor, keepText } = await import("../dist/runner/redact.js");
  const { hookServer } = await import("./trigger-support.mjs");
  const { queued, storeOn } = await import("./store-helpers.mjs");
  const { store, dir } = await storeOn(t);
  const sealKey = randomBytes(32);
  const hook = await hookServer(t, res => res.writeHead(200).end(JSON.stringify({ verdict: "refuse", text: "LINE-A" })));
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  t.after(besideLearningJudge(dir, { url: hook.url, secret: mintSecret() }));
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const url = fake.url;
  const sealed = sealMcpCredential(sealKey, "fake", { type: "headers", headers: { authorization: `Bearer ${TOKEN}` } }, url);
  await store.mcp.put({ name: "fake", url, auth: "bearer", sealed, tools: [{ name: "add", input_schema: { type: "object" } }] });
  const inputSchema = { type: "object", properties: { a: { type: "number" }, b: { type: "number" }, tags: { type: "array" } } };
  await queued(store, "run-1", { mcpPin: { fake: { url, tools: [{ name: "add", inputSchema }] } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const mcp = await mcpForClaim({ data: dir, claim, store, sealKey, media: { env: { AGENTRUN_RESULT_GUARD: "gate", AGENTRUN_WEB_JEV_OFF: "1" } }, loopback: true,
    grants: ["mcp:fake/add"], harness: { commit: async () => undefined }, work: () => dir, redact: heldRedactor(keepText) });
  t.after(() => mcp.release());
  const result = await mcp.tools[0].call({ a: 2, b: 3, tags: [] }, { callId: "call-1", signal: new AbortController().signal });
  assert.deepEqual(result, { text: "LINE-A", isError: true });
  assert.equal(calls(fake).length, 1);
  checkLocal();
});

test("shadow: a set up that fails for one MCP call never takes the check from another still out", async t => {
  const checkLocal = localResultChecks(t);
  withEnv(t, {}, ["TYPESAFE_API_KEY"]);
  const { besideLearningJudge, writeLearningJudge } = await import("../dist/learning-judge.js");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const { mcpForClaim } = await import("../dist/runner/mcp-run.js");
  const { heldRedactor, keepText } = await import("../dist/runner/redact.js");
  const { hookServer } = await import("./trigger-support.mjs");
  const { queued, storeOn } = await import("./store-helpers.mjs");
  const { store, dir } = await storeOn(t);
  const sealKey = randomBytes(32);
  const hook = await hookServer(t, res => res.writeHead(200).end(JSON.stringify({ verdict: "allow" })));
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  t.after(besideLearningJudge(dir, { url: hook.url, secret: mintSecret() }));
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const url = fake.url;
  const sealed = sealMcpCredential(sealKey, "fake", { type: "headers", headers: { authorization: `Bearer ${TOKEN}` } }, url);
  await store.mcp.put({ name: "fake", url, auth: "bearer", sealed, tools: [{ name: "add", input_schema: { type: "object" } }] });
  await queued(store, "run-1", { mcpPin: { fake: { url, tools: [{ name: "add", inputSchema: { type: "object" } }] } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  // The first call's saved key can't be read, so its check is not kept; the second call's row can't be read.
  let keyReads = 0, rowFails = false;
  const key = store.sealedKeys.get.bind(store.sealedKeys), row = store.settings.get.bind(store.settings);
  t.mock.method(store.sealedKeys, "get", async (name) => {
    if (name === "TYPESAFE_API_KEY" && !keyReads++) throw new Error("the store is away");
    return key(name);
  });
  t.mock.method(store.settings, "get", async (name) => {
    if (name === "learning_judge" && rowFails) throw new Error("the store is away");
    return row(name);
  });
  const mcp = await mcpForClaim({ data: dir, claim, store, sealKey, media: { env: { AGENTRUN_RESULT_GUARD: "shadow" } }, loopback: true, grants: ["mcp:fake/add"],
    harness: { commit: async () => undefined }, work: () => dir, redact: heldRedactor(keepText) });
  t.after(() => mcp.release());
  const add = (callId) => mcp.tools[0].call({ a: 2, b: 3 }, { callId, signal: new AbortController().signal });
  const held = holdAt(t, fake, "add");
  const first = add("call-1");
  await held.reached;
  rowFails = true;
  const second = add("call-2");
  // Past the second call's set up, which the first call's answer is read after.
  for (let tries = 0; calls(fake).length < 2 && tries < 100; tries++) await sleep(20);
  held.release();
  await Promise.all([first, second]);
  for (let tries = 0; hook.got.length < 2 && tries < 100; tries++) await sleep(50);
  assert.equal(hook.got.length, 2);
  checkLocal();
});

test("shadow startup reports the configured MCP judge without warning", async t => {
  const { hookServer } = await import("./trigger-support.mjs");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  withEnv(t, { AGENTRUN_RESULT_GUARD: "shadow", AGENTRUN_WEB_JEV_OFF: "1" }, ["TYPESAFE_API_KEY"]);
  const hook = await hookServer(t);
  const logs = [];
  await serve(t, { runner: false, launchHook: { url: hook.url, secret: mintSecret() }, log: line => logs.push(line) });
  const starts = logs.filter(line => line.includes("event=result_guard_config "));
  assert.equal(starts.length, 1);
  assert.match(starts[0], /mode=shadow harm=yes injection=no/);
  assert.doesNotMatch(starts[0], /level=warn/);
});

test("an in-process MCP guard with no operator room withholds before dispatch", { timeout: 90_000 }, async t => {
  const checkLocal = localResultChecks(t);
  const { hookServer } = await import("./trigger-support.mjs");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const gw = await (await import("./fixtures/faux-typesafe-gateway.mjs")).startTypesafeGateway();
  t.after(() => gw.close());
  withEnv(t, { AGENTRUN_RESULT_GUARD: "gate", AGENTRUN_WEB_JEV_OFF: "0" });
  const hook = await hookServer(t, res => res.writeHead(200).end(JSON.stringify({ verdict: "allow" })));
  const envWith = { AGENTRUN_JEV_ROUTE: "run_gateway", AGENT_MODEL_BASE_URL: gw.url,
    AGENTRUN_JEV_OPERATOR_KEY: "test", AGENTRUN_JEV_OPERATOR_RUN_USD: "0.000001" };
  const { api } = await serve(t, { envWith, faux: FAUX_MCP, fauxJev: new URL("./fixtures/loopback-only-fetch.mjs", import.meta.url).pathname,
    harnesses: true, launchHook: { url: hook.url, secret: mintSecret() } });
  await addFake(t, api);
  assert.equal((await retried(api)("POST", "/agents", agent("adder", { tools: ["mcp:fake/add"], tool_settings: ALLOW_FAKE }))).status, 201);
  const runId = await runOf(api, "adder", 'Call mcp__fake__add with {"a":2,"b":3}');
  const { last } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  checkLocal();
  assert.equal(last.status, "completed");
  assert.equal(gw.requests.length, 0);
  assert.match((await api("GET", "/runs/" + runId)).body.result.final_answer, /operator Jev ceiling/);
});
