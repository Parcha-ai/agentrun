// The MCP endpoint's computer tools (mcp-computers.ts), behind AGENTRUN_MCP_COMPUTERS=1 (ServeOptions.mcpComputers). Off,
// the endpoint has none: tools/list names none of the five, and a call of one is answered as a tool it does not have. On,
// an MCP client ranks the providers here (computers_providers), gets a held computer (computers_start), calls it
// (computers_call), lists it (computers_list) and lets it go (computers_release).
//
// The served cases run on --faux's computers (faux-computers.ts), ranked by a table of the test's own (the
// mcpRouteTable seam, dated from now so no pass ages out), and claimed through the runner's seam (computerForClaim): a
// fake computer over a scratch folder, or a capacity refusal for the provider the test names, so nothing is rented. The
// keyless case runs the real registry's Docker on a server with no model key, a fake `docker` first on PATH for the
// create's check, as computer-held-model-key.test.mjs does: a held run needs no model key.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { PROVIDERS, readBackOf, ROUTE_TABLE } from "@parcha/agentrun-computer";
import { MODEL_KEYS } from "../dist/model.js";
import { scratch, serve, withEnv } from "./support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";

const { capacityEnd } = await import("../dist/computer-capacity.js");
const { computerTools, KEY_SPACE } = await import("../dist/mcp-computers.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { registryHere } = await import("../dist/workspace/index.js");

const COMPUTER_TOOLS = ["computers_providers", "computers_start", "computers_call", "computers_list", "computers_release"];
const INIT = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } };
const DESKTOP_HELLO = { protocol: "0.2", version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["files", "exec", "process", "screen"] };
const SANDBOX_HELLO = { protocol: "0.2", version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["files", "exec", "process"] };
const DAY_MS = 86_400_000;

/** One JSON-RPC message at a time to the endpoint, with the token. */
function mcpClient(server) {
  let id = 0;
  const request = async (method, params) => {
    const sent = ++id;
    const res = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: sent, method, ...(params === undefined ? {} : { params }) }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, `${method}: ${JSON.stringify(body)}`);
    assert.equal(body.id, sent);
    return body;
  };
  /** A tool's result; `ok` false expects an error result (isError). */
  const tool = async (name, args, { ok = true } = {}) => {
    const { result, error } = await request("tools/call", { name, arguments: args });
    assert.equal(error, undefined, `${name}: ${JSON.stringify(error)}`);
    assert.equal(Boolean(result.isError), !ok, `${name}: ${JSON.stringify(result)}`);
    return result;
  };
  return { request, tool };
}

/** The test's table: the faux desktops measured from "us", faux-dial the faster, each passed conformance a day ago. */
function tableNow() {
  const at = new Date(Date.now() - DAY_MS).toISOString();
  return [
    { provider: "faux-dial", kind: "desktop", measuredFrom: "us", measuredAt: at, bootMs: 400, rttMs: 20, conformancePassedAt: at },
    { provider: "faux-desktop", kind: "desktop", measuredFrom: "us", measuredAt: at, bootMs: 900, rttMs: 30, usdPerHour: 0.1, conformancePassedAt: at },
  ];
}

/** The runner's claim-time computer: a capacity refusal for each provider in `full` (nothing made), else a fake desktop
 *  over a scratch folder, counted, its release seen. `opened` counts the computers made, by provider. */
function claimSeam(root, { full = [] } = {}) {
  const seam = { opened: {}, released: [], boxes: [] };
  seam.computerForClaim = async (launch, store) => {
    const revision = await store.agents.revision(launch.revisionId);
    const setting = launch.computer ?? revision?.body?.computer;
    if (full.includes(setting.provider)) throw new Error(capacityEnd(setting.provider === "faux-dial" ? "Faux dial" : "Faux desktop", setting.kind));
    const box = fakeComputer(root, { exec: ({ argv }) => ({ exitCode: 0, stdout: Buffer.from(`ran ${argv.join(" ")}\n`), stderr: new Uint8Array(0), timedOut: false, truncated: false }) });
    seam.boxes.push(box);
    seam.opened[setting.provider] = (seam.opened[setting.provider] ?? 0) + 1;
    return { computer: { kind: setting.kind, computer: box, hello: DESKTOP_HELLO }, release: async () => void seam.released.push(launch.runId) };
  };
  return seam;
}

async function onServer(t, { seam, table = tableNow() } = {}) {
  const root = await scratch(t);
  const claims = seam ?? claimSeam(root);
  const server = await serve(t, { mcpComputers: true, mcpRouteTable: table, computerForClaim: claims.computerForClaim });
  return { server, mcp: mcpClient(server), seam: claims };
}

test("off by default: tools/list names none of the computer tools, a call of one is a tool the server does not have, and the instructions say nothing of them", async (t) => {
  const server = await serve(t);
  const mcp = mcpClient(server);
  const init = await mcp.request("initialize", INIT);
  assert.doesNotMatch(init.result.instructions, /computers_/);
  const { tools } = (await mcp.request("tools/list")).result;
  assert.deepEqual(tools.map((tool) => tool.name).filter((name) => name.startsWith("computers_")), [], "no computer tool is listed");
  assert.equal(tools.length, 10, "the ten tools, as before");
  for (const name of COMPUTER_TOOLS) {
    const called = await mcp.request("tools/call", { name, arguments: { kind: "desktop" } });
    assert.deepEqual(called.error, { code: -32602, message: `no tool ${name}: tools/list names them` }, `${name} answers as an unknown tool`);
  }
  assert.equal((await server.api("GET", "/runs?label=agentrun.mcp:computer")).body.runs.length, 0, "and no run was made");
});

test("on: the five tools are listed with their hints, and computers_providers ranks the ready providers by the table, skipping each other one with why", async (t) => {
  const { mcp } = await onServer(t);
  const init = await mcp.request("initialize", INIT);
  assert.match(init.result.instructions, /computers_start.*computers_release/s);
  const { tools } = (await mcp.request("tools/list")).result;
  assert.deepEqual(tools.map((tool) => tool.name).slice(10), COMPUTER_TOOLS);
  const hints = Object.fromEntries(tools.slice(10).map((tool) => [tool.name, tool.annotations]));
  assert.equal(hints.computers_providers.readOnlyHint, true);
  assert.equal(hints.computers_list.readOnlyHint, true);
  assert.deepEqual([hints.computers_start.readOnlyHint, hints.computers_start.openWorldHint], [false, true]);
  assert.deepEqual([hints.computers_call.openWorldHint, hints.computers_call.destructiveHint], [true, true]);
  assert.deepEqual([hints.computers_release.destructiveHint, hints.computers_release.idempotentHint], [true, true]);

  const desktop = (await mcp.tool("computers_providers", { kind: "desktop" })).structuredContent;
  assert.equal(desktop.kind, "desktop");
  assert.deepEqual(desktop.picks.map((one) => [one.provider, one.unmeasured, one.boot_ms, one.measured_from]), [["faux-dial", false, 400, "us"], ["faux-desktop", false, 900, "us"]], JSON.stringify(desktop));
  assert.equal(desktop.picks[1].usd_per_hour, 0.1);
  assert.ok(desktop.picks.every((one) => typeof one.measured_at === "string" && typeof one.conformance_passed_at === "string"));
  const cheap = (await mcp.tool("computers_providers", { kind: "desktop", prefer: "cheap" })).structuredContent;
  assert.deepEqual(cheap.picks.map((one) => one.provider), ["faux-desktop", "faux-dial"], "a known price ranks before an unknown one");

  const every = (await mcp.tool("computers_providers", {})).structuredContent;
  assert.deepEqual(every.kinds.map((one) => one.kind), ["sandbox", "desktop", "phone"], "no kind: each held kind");
  const sandbox = every.kinds[0];
  assert.deepEqual(sandbox.picks.map((one) => [one.provider, one.unmeasured, one.measured_from]), [["faux-broken", true, null]], "a provider with no row is offered, unmeasured");
  assert.deepEqual(sandbox.skipped.map((one) => one.provider), ["faux-sandbox"]);
  assert.match(sandbox.skipped[0].reason, /FAUX_SANDBOX_KEY/, "skipped for its key, in Settings' words");
  assert.deepEqual(every.kinds[2].picks, [], "no faux provider gives a phone");

  const refused = await mcp.tool("computers_providers", { kind: "browser" }, { ok: false });
  assert.equal(refused.structuredContent.error.fields[0].field, "kind");
});

test("on: a conformance pass more than 14 days before the table's newest row drops its provider; a row with no pass is offered last, demoted saying why", async (t) => {
  const old = new Date(Date.now() - 20 * DAY_MS).toISOString();
  const table = tableNow().map((row) => (row.provider === "faux-dial" ? { ...row, conformancePassedAt: old } : row));
  const { mcp } = await onServer(t, { table });
  const desktop = (await mcp.tool("computers_providers", { kind: "desktop" })).structuredContent;
  assert.deepEqual(desktop.picks.map((one) => one.provider), ["faux-desktop"]);
  assert.match(desktop.skipped.find((one) => one.provider === "faux-dial").reason, /last passed conformance on .*days before the table's newest measurement .*more than 14/);
  assert.equal(desktop.picks[0].demoted, null);

  const unpassed = tableNow().map((row) => (row.provider === "faux-dial" ? { ...row, conformancePassedAt: undefined } : row));
  const demoted = (await (await onServer(t, { table: unpassed })).mcp.tool("computers_providers", { kind: "desktop" })).structuredContent;
  assert.deepEqual(demoted.picks.map((one) => [one.provider, one.demoted]), [["faux-desktop", null], ["faux-dial", "its desktop has no conformance pass on record"]], JSON.stringify(demoted));
  assert.deepEqual(demoted.skipped.filter((one) => one.provider === "faux-dial"), []);
});

test("computers_providers on a server whose clock is past the shipped table's date: modal and daytona still lead, and each pick shows its age_days", async () => {
  const later = new Date("2027-06-01T00:00:00Z");
  const server = needsServer({}, undefined, undefined, { table: ROUTE_TABLE, now: () => later });
  const sandbox = (await server.tool("computers_providers").run({ kind: "sandbox" }, server.context)).structuredContent;
  assert.deepEqual(sandbox.picks.map((one) => [one.provider, one.unmeasured, one.age_days]), [["modal", false, 177], ["daytona", false, 177], ["e2b", true, null]], JSON.stringify(sandbox));
  assert.deepEqual(sandbox.skipped.filter((one) => /conformance/.test(one.reason)), [], "no provider is skipped for its pass's age");
  const modal = ROUTE_TABLE.find((row) => row.provider === "modal");
  assert.deepEqual([sandbox.picks[0].measured_at, sandbox.picks[0].conformance_passed_at, sandbox.picks[0].demoted], [modal.measuredAt, modal.conformancePassedAt, null]);
  // The same answer at the table's own date, but for age_days.
  const fresh = needsServer({}, undefined, undefined, { table: ROUTE_TABLE, now: () => new Date("2026-12-06T00:00:00Z") });
  const then = (await fresh.tool("computers_providers").run({ kind: "sandbox" }, fresh.context)).structuredContent;
  assert.deepEqual(then.picks.map((one) => [one.provider, one.age_days]), [["modal", 0], ["daytona", 0], ["e2b", null]]);
  assert.deepEqual(then.picks.map(({ age_days, ...rest }) => rest), sandbox.picks.map(({ age_days, ...rest }) => rest));
});

test("on: computers_start takes the first pick, and when it is at capacity lets its run go and takes the next; then computers_call runs on it, computers_list shows it, and computers_release lets it go", { timeout: 240_000 }, async (t) => {
  const root = await scratch(t);
  const seam = claimSeam(root, { full: ["faux-dial"] });
  const { server, mcp } = await onServer(t, { seam });

  const started = await mcp.tool("computers_start", { kind: "desktop", minutes: 5 });
  const got = started.structuredContent;
  assert.equal(got.provider, "faux-desktop", JSON.stringify(got));
  assert.equal(got.kind, "desktop");
  assert.equal(got.why.provider, "faux-desktop", "why is the pick's numbers");
  assert.equal(got.why.boot_ms, 900);
  assert.deepEqual(got.tried.map((one) => [one.provider, one.outcome === "up" ? "up" : one.code, one.reason ?? null, one.left ?? null]), [["faux-dial", "computer_unavailable", "capacity", "nothing"], ["faux-desktop", "up", null, null]], JSON.stringify(got.tried));
  assert.equal(typeof got.until, "string");

  // Nothing of the first is left: its run ended failed for capacity, its hold reads released, and no computer was made.
  const first = (await server.api("GET", `/runs/${got.tried[0].run_id}`)).body;
  assert.equal(first.status, "failed", JSON.stringify(first));
  assert.deepEqual([first.error?.code, first.error?.details?.reason], ["computer_unavailable", "capacity"]);
  assert.equal(first.computer?.held?.state, "released", JSON.stringify(first.computer));
  assert.equal(seam.opened["faux-dial"], undefined, "no faux-dial computer was ever made");
  assert.equal(seam.opened["faux-desktop"], 1);
  const second = (await server.api("GET", `/runs/${got.id}`)).body;
  assert.deepEqual([second.computer?.provider, second.computer?.held?.state, second.labels], ["faux-desktop", "waiting", { "agentrun.mcp": "computer" }], JSON.stringify(second));

  const ran = (await mcp.tool("computers_call", { id: got.id, method: "exec.run", params: { argv: ["sh", "-c", "echo hi"], timeoutMs: 5_000 } })).structuredContent;
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.deepEqual([ran.value.exitCode, ran.value.stdout, ran.value.encoding], [0, "ran sh -c echo hi\n", "utf8"], "stdout as text");
  assert.ok(seam.boxes[0].calls.some(([method]) => method === "exec.run"), "the call ran on the claim's computer");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
  seam.boxes[0].overrides["screen.shot"] = () => ({ id: "shot-1", size: 8, data: png, eof: true, width: 1, height: 1 });
  const shot = await mcp.tool("computers_call", { id: got.id, method: "screen.shot" });
  assert.deepEqual(shot.content[0], { type: "image", data: png, mimeType: "image/png" }, "a whole shot is the result's image");
  assert.equal(shot.structuredContent.value.width, 1);
  assert.doesNotMatch(JSON.stringify(shot.structuredContent), new RegExp(png.replace(/[+/=]/g, "\\$&")), "its bytes are not repeated as text");
  const unknown = await mcp.tool("computers_call", { id: got.id, method: "no.such" }, { ok: false });
  assert.equal(unknown.structuredContent.error.code, "input_invalid", "a method the protocol does not have is the route's 422");

  const listed = (await mcp.tool("computers_list", {})).structuredContent;
  assert.deepEqual(listed.computers.map((one) => [one.id, one.provider, one.kind, one.state]), [[got.id, "faux-desktop", "desktop", "waiting"]], JSON.stringify(listed));
  assert.equal(typeof listed.computers[0].until, "string");

  const released = (await mcp.tool("computers_release", { id: got.id })).structuredContent;
  assert.deepEqual(released, { id: got.id, released: true, run_status: "cancelled" }, `the release answers its run ended, never the "queued" an unstarted hold reads: ${JSON.stringify(released)}`);
  const ended = (await server.api("GET", `/runs/${got.id}`)).body;
  assert.deepEqual([ended.status, ended.computer?.held?.state], ["cancelled", "released"], `the run itself ended, no run row left queued: ${JSON.stringify(ended)}`);
  assert.deepEqual((await mcp.tool("computers_list", {})).structuredContent.computers, [], "a released computer is not listed");
  const again = (await mcp.tool("computers_release", { id: got.id })).structuredContent;
  assert.deepEqual(again, { id: got.id, released: true, run_status: "cancelled" }, "a second release answers released too");
  for (let at = Date.now(); !seam.released.includes(got.id) && Date.now() - at < 30_000;) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(seam.released.includes(got.id), "the claim let the computer go");
});

test("on: a refusal of the run's create is answered at once, with no other provider tried and no run made", async (t) => {
  const { server, mcp } = await onServer(t);
  const refused = await mcp.tool("computers_start", { kind: "desktop", max_cost_usd: -1 }, { ok: false });
  assert.equal(refused.structuredContent.error.code, "input_invalid", JSON.stringify(refused.structuredContent));
  assert.equal(refused.structuredContent.error.fields[0].field, "max_cost_usd");
  assert.equal(refused.structuredContent.tried, undefined, "nothing was tried");
  assert.equal((await server.api("GET", "/runs?label=agentrun.mcp:computer")).body.runs.length, 0, "no run was made");
  const minutes = await mcp.tool("computers_start", { kind: "desktop", minutes: 0 }, { ok: false });
  assert.equal(minutes.structuredContent.error.fields[0].field, "minutes");
});

test("on: a named provider is tried alone: at capacity, the start fails naming it, and its run is let go", { timeout: 120_000 }, async (t) => {
  const root = await scratch(t);
  const seam = claimSeam(root, { full: ["faux-dial"] });
  const { server, mcp } = await onServer(t, { seam });
  const failed = (await mcp.tool("computers_start", { kind: "desktop", provider: "faux-dial" }, { ok: false })).structuredContent;
  assert.equal(failed.error.code, "computer_unavailable");
  assert.deepEqual(failed.error.details.tried.map((one) => [one.provider, one.code, one.left]), [["faux-dial", "computer_unavailable", "nothing"]], JSON.stringify(failed));
  assert.equal(seam.opened["faux-desktop"], undefined, "no other provider was tried");
  const runs = (await server.api("GET", "/runs?label=agentrun.mcp:computer")).body.runs;
  assert.deepEqual(runs.map((one) => one.status), ["failed"]);
});

test("on: computers_start with an idempotency_key, retried, answers the computer the first call got and makes no new run; another computer under the key is refused; once it is let go, the key starts none", { timeout: 240_000 }, async (t) => {
  const root = await scratch(t);
  const seam = claimSeam(root, { full: ["faux-dial"] });
  const { server, mcp } = await onServer(t, { seam });
  const runs = async () => (await server.api("GET", "/runs?label=agentrun.mcp:computer")).body.runs.length;

  const first = (await mcp.tool("computers_start", { kind: "desktop", minutes: 5, idempotency_key: "job-42" })).structuredContent;
  assert.deepEqual(first.tried.map((one) => [one.provider, one.outcome === "up" ? "up" : one.code]), [["faux-dial", "computer_unavailable"], ["faux-desktop", "up"]], JSON.stringify(first));
  assert.equal(await runs(), 2);

  const again = (await mcp.tool("computers_start", { kind: "desktop", minutes: 5, idempotency_key: "job-42" })).structuredContent;
  assert.deepEqual([again.id, again.provider, again.why], [first.id, "faux-desktop", "replayed"], JSON.stringify(again));
  assert.deepEqual(again.tried.map((one) => [one.provider, one.run_id]), first.tried.map((one) => [one.provider, one.run_id]), "the first call's runs, read in its order");
  assert.equal(await runs(), 2, "no new run");
  assert.deepEqual(seam.opened, { "faux-desktop": 1 }, "no new computer");

  const other = await mcp.tool("computers_start", { kind: "sandbox", idempotency_key: "job-42" }, { ok: false });
  assert.equal(other.structuredContent.error.code, "idempotency_mismatch", JSON.stringify(other.structuredContent));
  assert.match(other.structuredContent.error.message, /started a desktop on faux-dial, not a sandbox computer/);
  const isolated = await mcp.tool("computers_start", { kind: "desktop", isolation: "vm", idempotency_key: "job-42" }, { ok: false });
  assert.equal(isolated.structuredContent.error.code, "idempotency_mismatch", "a faux computer is isolated by nothing: the first call's needs were others");
  assert.match(isolated.structuredContent.error.message, /not a desktop computer, isolated by vm or more/);

  assert.equal((await mcp.tool("computers_release", { id: first.id })).structuredContent.released, true);
  const gone = await mcp.tool("computers_start", { kind: "desktop", minutes: 5, idempotency_key: "job-42" }, { ok: false });
  assert.equal(gone.structuredContent.error.code, "computer_unavailable", JSON.stringify(gone.structuredContent));
  assert.match(gone.structuredContent.error.message, /let go, or never came up.*A new key starts another/);
  assert.equal(await runs(), 2, "still no new run");

  const fresh = (await mcp.tool("computers_start", { kind: "desktop", minutes: 5, idempotency_key: "job-43" })).structuredContent;
  assert.notEqual(fresh.id, first.id, "a new key starts another");
  assert.equal(await runs(), 4);
  await mcp.tool("computers_release", { id: fresh.id });
});

/** computers_start over a scripted server (the tool's context.call): each run's reads follow `script[provider]`, a list of
 *  the run's reads in turn (its last repeated); a release and a cancel are recorded, and a cancel ends the run. */
function scripted(script) {
  const calls = [];
  const runs = new Map();
  const answer = (status, body) => ({ status, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
  const call = async ({ method, path, body }) => {
    calls.push(`${method} ${path}`);
    if (path === "/computers") return answer(200, { kinds: [{ kind: "desktop", providers: [{ id: "faux-desktop", ready: true, runs_refused: null }, { id: "faux-dial", ready: true, runs_refused: null }] }] });
    if (method === "POST" && path === "/runs") {
      const run = { id: `run-${runs.size + 1}`, provider: body.definition.computer.provider, reads: 0, cancelled: false };
      runs.set(run.id, run);
      return answer(202, { run_id: run.id });
    }
    const [, runId, rest] = path.match(/^\/runs\/([^/]+)(.*)$/);
    const run = runs.get(runId);
    if (rest === "/cancel") return (run.cancelled = true), answer(200, {});
    if (rest === "/computer/release") return answer(200, { held: { state: "released" } });
    if (run.cancelled) return answer(200, { run_id: runId, status: "cancelled", computer: { kind: "desktop", provider: run.provider, held: { state: "released" } } });
    const reads = script[run.provider];
    return answer(200, { run_id: runId, ...reads[Math.min(run.reads++, reads.length - 1)] });
  };
  return { calls, context: { call, origin: "http://serve.test", version: "0", requestId: "req_test" } };
}

const STARTING = { status: "queued", computer: { kind: "desktop", held: { state: "starting" } } };
const WAITING = { status: "queued", computer: { kind: "desktop", provider: "faux-desktop", held: { state: "waiting", until: "2026-12-06T01:00:00.000Z" } } };
const startTool = (timing) => computerTools({ providers: async () => fauxComputers().kinds.PROVIDERS, table: tableNow(), now: () => new Date(), timing }).find((tool) => tool.name === "computers_start");

test("computers_start: a provider whose computer is not up in time has its run cancelled, read until it ended, and the next is taken", async () => {
  const server = scripted({ "faux-dial": [STARTING], "faux-desktop": [STARTING, WAITING] });
  const got = (await startTool({ pollMs: 5, startMs: 60 }).run({ kind: "desktop" }, server.context)).structuredContent;
  assert.equal(got.provider, "faux-desktop", JSON.stringify(got));
  assert.deepEqual(got.tried.map((one) => [one.provider, one.outcome, one.left ?? null]), [["faux-dial", "its computer was not up within 0.06 s", "nothing"], ["faux-desktop", "up", null]]);
  assert.ok(server.calls.includes("POST /runs/run-1/cancel"), "the first run was cancelled");
  assert.ok(!server.calls.includes("POST /runs/run-1/computer/release"), "a hold still starting has no computer to release");
  assert.ok(!server.calls.some((one) => one.startsWith("POST /runs/run-2/")), "the second is left held");
});

test("computers_start: a start that fails for any reason before the computer is up tries the next; when every pick failed, the error names each", async () => {
  const failed = { status: "failed", error: { code: "run_failed", message: "Faux dial could not start a desktop computer" }, computer: { kind: "desktop", held: { state: "released" } } };
  const server = scripted({ "faux-dial": [failed], "faux-desktop": [failed] });
  const result = await startTool({ pollMs: 5, startMs: 1_000 }).run({ kind: "desktop" }, server.context);
  assert.equal(result.isError, true);
  const { error } = result.structuredContent;
  assert.equal(error.code, "computer_unavailable");
  assert.deepEqual(error.details.tried.map((one) => [one.provider, one.code, one.left]), [["faux-dial", "run_failed", "nothing"], ["faux-desktop", "run_failed", "nothing"]]);
  assert.match(error.message, /faux-dial \(run_failed: Faux dial could not start/);
  assert.ok(!server.calls.some((one) => one.endsWith("/cancel")), "a run already ended is not cancelled");
});

test("computers_start: a run whose end could not be read stops the fallback: no other provider is tried, and the error names the run", async () => {
  const server = scripted({ "faux-dial": [STARTING], "faux-desktop": [WAITING] });
  let reads = 0;
  const context = { ...server.context, call: async (request) => {
    // run-1's first read (not up yet) answers; every read after it, the cleanup's, fails.
    if (request.method === "GET" && request.path === "/runs/run-1" && reads++ > 0) return { status: 503, headers: {}, bytes: Buffer.from(JSON.stringify({ error: { code: "unavailable", message: "the store is not answering" } })), tooBig: false };
    return server.context.call(request);
  } };
  const result = await startTool({ pollMs: 5, startMs: 20 }).run({ kind: "desktop" }, context);
  assert.equal(result.isError, true, JSON.stringify(result));
  const { error } = result.structuredContent;
  assert.equal(error.code, "computer_cleanup_unconfirmed", JSON.stringify(error));
  assert.equal(error.details.id, "run-1");
  assert.deepEqual(error.details.tried.map((one) => [one.provider, one.left]), [["faux-dial", "the store is not answering"]]);
  assert.equal(server.calls.filter((one) => one === "POST /runs").length, 1, `one run made, no other provider tried: ${JSON.stringify(server.calls)}`);
});

/** The tools over the computer package's own providers (their descriptors' GPUs and isolation; `providers`, as a server
 *  has them), with a scripted server whose Settings view says each of `ready` is ready for a sandbox, and whose runs read
 *  `script[provider]` in turn. */
function needsServer(script, ready = ["daytona", "e2b", "modal"], providers = async () => PROVIDERS, { table = [], now = () => new Date() } = {}) {
  const calls = [];
  const bodies = [];
  const runs = new Map();
  const answer = (status, body) => ({ status, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
  const call = async ({ method, path, body }) => {
    calls.push(`${method} ${path}`);
    if (path === "/computers") return answer(200, { kinds: [{ kind: "sandbox", providers: ready.map((id) => ({ id, ready: true, runs_refused: null })) }] });
    if (method === "POST" && path === "/runs") {
      bodies.push(body);
      const run = { id: `run-${runs.size + 1}`, computer: body.definition.computer, reads: 0 };
      runs.set(run.id, run);
      return answer(202, { run_id: run.id });
    }
    const [, runId] = path.match(/^\/runs\/([^/]+)/);
    const run = runs.get(runId);
    const reads = script[run.computer.provider];
    const read = reads[Math.min(run.reads++, reads.length - 1)];
    return answer(200, { run_id: runId, ...read, computer: { ...run.computer, ...read.computer } });
  };
  const tools = computerTools({ providers, table, now, timing: { pollMs: 5, startMs: 1_000 } });
  const tool = (name) => tools.find((one) => one.name === name);
  return { calls, bodies, tool, context: { call, origin: "http://serve.test", version: "0", requestId: "req_test" } };
}

const UP = { status: "queued", computer: { held: { state: "waiting", until: "2026-12-06T01:00:00.000Z" } } };

test("computers_providers: with needs, only the providers that give them are picks, each other one skipped saying why; each pick says what it offers", async () => {
  const server = needsServer({});
  const plain = (await server.tool("computers_providers").run({ kind: "sandbox" }, server.context)).structuredContent;
  const offers = Object.fromEntries(plain.picks.map((one) => [one.provider, { isolation: one.isolation, gpu: one.gpu, images: one.images }]));
  assert.deepEqual(offers.modal.isolation, "vm");
  assert.equal(offers.modal.gpu.max, 8);
  assert.ok(offers.modal.gpu.types.includes("A100-80GB") && offers.modal.gpu.types.includes("H100"), JSON.stringify(offers.modal));
  assert.equal(offers.modal.gpu.isolation, "gvisor", "a GPU computer's own isolation");
  assert.deepEqual(offers.daytona.gpu, { types: ["H100"], max: 1, images: ["daytona-gpu", "default"] });
  assert.deepEqual([offers.daytona.isolation, offers.e2b.isolation, offers.e2b.gpu, offers.e2b.images], ["container", "microvm", null, []]);

  const h100 = (await server.tool("computers_providers").run({ kind: "sandbox", gpu: { type: "H100", count: 2 } }, server.context)).structuredContent;
  assert.deepEqual(h100.picks.map((one) => [one.provider, one.isolation]), [["modal", "gvisor"]], "Modal's GPU computer is gVisor's");
  const why = Object.fromEntries(h100.skipped.map((one) => [one.provider, one.reason]));
  assert.match(why.daytona, /^Daytona: gpu.count 2 is not a whole number from 1 to 1/);
  assert.match(why.e2b, /^E2B: this provider offers no GPU/);

  const vm = (await server.tool("computers_providers").run({ kind: "sandbox", isolation: "vm" }, server.context)).structuredContent;
  assert.deepEqual(vm.picks.map((one) => one.provider), ["e2b", "modal"], "a microVM meets vm");
  assert.equal(vm.skipped.find((one) => one.provider === "daytona").reason, "Daytona: its sandbox is isolated by container, less than vm");

  for (const [args, field] of [[{ gpu: { type: "H100" } }, "gpu"], [{ gpu: "H100" }, "gpu"], [{ isolation: "firecracker" }, "isolation"], [{ image: "" }, "image"]]) {
    await assert.rejects(server.tool("computers_providers").run({ kind: "sandbox", ...args }, server.context), (error) => error.field === field, JSON.stringify(args));
  }
});

test("computers_start: needs pick the provider, go into the run's computer setting, and the answer says what the run reads it got; a named provider that can't is refused in words, no run made", async () => {
  const server = needsServer({ modal: [UP] });
  const got = (await server.tool("computers_start").run({ kind: "sandbox", gpu: { type: "H100", count: 2 } }, server.context)).structuredContent;
  assert.equal(got.provider, "modal", JSON.stringify(got));
  assert.deepEqual([got.gpu, got.image], [{ type: "H100", count: 2 }, null], "as GET /runs/{id} reads them");
  assert.deepEqual(server.bodies[0].definition.computer, { kind: "sandbox", provider: "modal", gpu: { type: "H100", count: 2 } });
  assert.match(server.bodies[0].external.id, /^sandbox-modal-[0-9a-f]{12}$/, "an agent of its own for each computer setting");
  assert.deepEqual(server.calls.filter((one) => one === "POST /runs").length, 1, "Daytona (one GPU) and E2B (none) were never tried");

  const plain = needsServer({ modal: [UP] }, ["modal"]);
  await plain.tool("computers_start").run({ kind: "sandbox" }, plain.context);
  assert.deepEqual([plain.bodies[0].external.id, plain.bodies[0].definition.computer], ["sandbox-modal", { kind: "sandbox", provider: "modal" }], "no needs: the agent as before");

  const none = await server.tool("computers_start").run({ kind: "sandbox", gpu: { type: "H100", count: 1 }, isolation: "vm" }, server.context);
  assert.equal(none.isError, true);
  assert.equal(none.structuredContent.error.code, "computer_unavailable");
  assert.equal(none.structuredContent.error.message, "no provider can give a sandbox computer with 1 H100, isolated by vm or more here");
  assert.deepEqual(none.structuredContent.error.details.skipped.filter((one) => ["daytona", "e2b", "modal"].includes(one.provider)).map((one) => one.reason).sort(), ["Daytona: its sandbox with GPUs is isolated by container, less than vm", "E2B: this provider offers no GPU: ask a provider that declares one (capabilities().gpu) for a GPU computer", "Modal: its sandbox with GPUs is isolated by gvisor, less than vm"]);

  const before = server.calls.length;
  const named = await server.tool("computers_start").run({ kind: "sandbox", provider: "e2b", gpu: { type: "H100", count: 1 } }, server.context);
  assert.equal(named.isError, true);
  assert.equal(named.structuredContent.error.code, "computer_unavailable");
  assert.match(named.structuredContent.error.message, /^e2b can't give a sandbox computer with 1 H100: E2B: this provider offers no GPU/);
  assert.deepEqual(server.calls.slice(before), [], "nothing was called: no run made");
});

/** The computer package's providers as a server has them with E2B's template and Daytona's snapshot named (registryHere,
 *  the reader a run's start resolves its setting with). */
const NAMED_IMAGES = { AGENTRUN_E2B_TEMPLATE: "my-template", AGENTRUN_DAYTONA_SNAPSHOT: "my-snapshot" };
const namedHere = async () => (await registryHere({ PROVIDERS }, async (name) => NAMED_IMAGES[name])).PROVIDERS;

test("computers_providers and computers_start: an image the operator names here (E2B's template, Daytona's snapshot) is offered first, routed by and started, as a run's start takes it", async () => {
  const server = needsServer({ e2b: [UP], daytona: [UP] }, ["daytona", "e2b", "modal"], namedHere);
  const plain = (await server.tool("computers_providers").run({ kind: "sandbox" }, server.context)).structuredContent;
  const images = Object.fromEntries(plain.picks.map((one) => [one.provider, one.images]));
  assert.deepEqual([images.e2b, images.daytona, images.modal], [["my-template"], ["my-snapshot"], []], JSON.stringify(images));

  const template = (await server.tool("computers_providers").run({ kind: "sandbox", image: "my-template" }, server.context)).structuredContent;
  assert.deepEqual(template.picks.map((one) => [one.provider, one.isolation, one.images]), [["e2b", "microvm", ["my-template"]]], JSON.stringify(template));
  assert.equal(template.skipped.find((one) => one.provider === "daytona").reason, 'Daytona has no sandbox image "my-template": its sandbox images are my-snapshot');
  const snapshot = (await server.tool("computers_providers").run({ kind: "sandbox", image: "my-snapshot" }, server.context)).structuredContent;
  assert.deepEqual(snapshot.picks.map((one) => one.provider), ["daytona"], JSON.stringify(snapshot));

  const named = (await server.tool("computers_start").run({ kind: "sandbox", provider: "e2b", image: "my-template" }, server.context)).structuredContent;
  assert.deepEqual([named.provider, named.image], ["e2b", "my-template"], JSON.stringify(named));
  assert.deepEqual(server.bodies[0].definition.computer, { kind: "sandbox", provider: "e2b", image: "my-template" }, "the run's setting names it, as an agent's may");
  const auto = (await server.tool("computers_start").run({ kind: "sandbox", image: "my-snapshot" }, server.context)).structuredContent;
  assert.deepEqual([auto.provider, auto.image, auto.gpu], ["daytona", "my-snapshot", null], "the snapshot selects the default configuration");
  assert.deepEqual(plain.picks.find((one) => one.provider === "daytona").gpu.images, ["daytona-gpu", "default"], "the images its GPU computers start from");

  // Daytona's GPU computers start from its GPU snapshot or its default alone (its check()), and every Daytona computer
  // here starts from the operator's snapshot: an H100 from it, or from no image named, is no Daytona's.
  const made = server.bodies.length;
  const h100 = { type: "H100", count: 1 };
  const fromSnapshot = await server.tool("computers_start").run({ kind: "sandbox", image: "my-snapshot", gpu: h100 }, server.context);
  assert.equal(fromSnapshot.structuredContent.error.code, "computer_unavailable", JSON.stringify(fromSnapshot.structuredContent));
  assert.equal(fromSnapshot.structuredContent.error.details.skipped.find((one) => one.provider === "daytona").reason, 'Daytona: a GPU computer here starts from daytona-gpu or default alone, not "my-snapshot"');
  const namedDaytona = await server.tool("computers_start").run({ kind: "sandbox", provider: "daytona", gpu: h100 }, server.context);
  assert.equal(namedDaytona.structuredContent.error.message, `daytona can't give a sandbox computer with 1 H100: Daytona: a GPU computer here starts from daytona-gpu or default alone, not "my-snapshot"`);
  assert.equal(server.bodies.length, made, "no run made for either");
  const gpuPicks = (await server.tool("computers_providers").run({ kind: "sandbox", gpu: h100 }, server.context)).structuredContent;
  assert.deepEqual(gpuPicks.picks.map((one) => one.provider), ["modal"], JSON.stringify(gpuPicks));

  // On the descriptors alone, neither is an image of theirs: the raw view refused what a run here takes.
  const raw = needsServer({ e2b: [UP] });
  const refused = (await raw.tool("computers_providers").run({ kind: "sandbox", image: "my-template" }, raw.context)).structuredContent;
  assert.deepEqual(refused.picks, []);
  assert.match(refused.skipped.find((one) => one.provider === "e2b").reason, /^E2B has no sandbox image "my-template"/);
  const none = await raw.tool("computers_start").run({ kind: "sandbox", provider: "e2b", image: "my-template" }, raw.context);
  assert.equal(none.structuredContent.error.code, "computer_unavailable");
  assert.deepEqual(raw.bodies, [], "no run made");
});

test("on a server whose operator names E2B's template and Daytona's snapshot: computers_providers takes and lists them, the providers being as a run's start reads them", async (t) => {
  // Their keys left out: neither can run here, so each is skipped for that, never for the image.
  withEnv(t, NAMED_IMAGES, [...Object.keys(NAMED_IMAGES), "E2B_API_KEY", "DAYTONA_API_KEY"]);
  const server = await serve(t, { faux: undefined, mcpComputers: true });
  const mcp = mcpClient(server);
  for (const [image, provider] of [["my-template", "e2b"], ["my-snapshot", "daytona"]]) {
    const routed = (await mcp.tool("computers_providers", { kind: "sandbox", image })).structuredContent;
    const why = [...routed.picks.map((one) => [one.provider, `a pick, images ${one.images.join(", ")}`]), ...routed.skipped.map((one) => [one.provider, one.reason])].find(([id]) => id === provider)?.[1];
    assert.ok(why !== undefined, JSON.stringify(routed));
    assert.doesNotMatch(why, /has no sandbox image/, `${provider} takes ${image}: ${why}`);
  }
});

test("computers_start: a run found under its key that is no computer it holds (an ordinary job, a hold of another caller's, a labelled run that holds none) is refused in words, never released or cancelled; its keys are in a space no header can name", async () => {
  const reads = [
    { status: "running", computer: { kind: "desktop", provider: "faux-desktop" } },
    { status: "queued", computer: { kind: "desktop", provider: "faux-desktop", held: { state: "waiting", until: "2026-12-06T01:00:00.000Z" } } },
    { status: "running", labels: { "agentrun.mcp": "computer" }, computer: { kind: "desktop", provider: "faux-desktop" } },
  ];
  for (const read of reads) {
    const calls = [];
    const keys = [];
    const answer = (status, body) => ({ status, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
    const context = {
      origin: "http://serve.test", version: "0", requestId: "req_test",
      call: async ({ method, path, headers }) => {
        calls.push(`${method} ${path}`);
        if (method === "POST" && path === "/runs") return keys.push(headers["idempotency-key"]), answer(200, { run_id: "run-job" });
        return answer(200, { run_id: "run-job", ...read });
      },
    };
    const result = await startTool({ pollMs: 5, startMs: 60 }).run({ kind: "desktop", idempotency_key: "job" }, context);
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.equal(result.structuredContent.error.code, "idempotency_mismatch", JSON.stringify(result.structuredContent));
    assert.match(result.structuredContent.error.message, /^the run under this idempotency_key, run-job, is no computer computers_start holds, so it was left as it is/);
    assert.deepEqual(calls, ["POST /runs", "GET /runs/run-job"], `read, nothing else: ${JSON.stringify(read)}`);
    assert.deepEqual(keys, [`${KEY_SPACE}job:1`]);
  }
  assert.ok(KEY_SPACE.startsWith("\n") && KEY_SPACE.endsWith("\n"), "a line feed, which no HTTP header value carries");
});

test("on: a plain POST /runs under the Idempotency-Key a start's first try would have had is left as it is: the start under that idempotency_key gets a computer of its own, and its retry answers that one", { timeout: 240_000 }, async (t) => {
  const { server, mcp, seam } = await onServer(t);
  // Another caller's run under "job-7:1": a desktop held for its own owner, with no MCP label.
  const plain = await server.api("POST", "/runs", { external: { source: "test", kind: "job", id: "plain-held", version: "1" }, definition: { name: "A job of its own", instructions: "Hold a desktop.", tools: [], computer: { kind: "desktop", provider: "faux-desktop" } }, input: { content: "hold it" }, hold: true }, { "idempotency-key": "job-7:1" });
  assert.equal(plain.status, 202, JSON.stringify(plain.body));
  const plainId = plain.body.run_id;
  for (let at = Date.now(); (await server.api("GET", `/runs/${plainId}`)).body.computer?.held?.state !== "waiting";) {
    assert.ok(Date.now() - at < 60_000, "the plain run's computer came up held");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const got = (await mcp.tool("computers_start", { kind: "desktop", minutes: 5, idempotency_key: "job-7" })).structuredContent;
  assert.notEqual(got.id, plainId, JSON.stringify(got));
  assert.notEqual(got.why, "replayed");
  assert.equal(got.provider, "faux-dial");
  const again = (await mcp.tool("computers_start", { kind: "desktop", minutes: 5, idempotency_key: "job-7" })).structuredContent;
  assert.deepEqual([again.id, again.why], [got.id, "replayed"], "a retry answers the start's own computer");

  const left = (await server.api("GET", `/runs/${plainId}`)).body;
  assert.deepEqual([left.status, left.computer?.held?.state, left.labels ?? {}], ["queued", "waiting", {}], `the plain run is as it was: ${JSON.stringify(left)}`);
  assert.deepEqual(seam.opened, { "faux-desktop": 1, "faux-dial": 1 }, "one computer each: the plain run's and the start's");
  assert.equal((await server.api("POST", "/runs", {}, { "idempotency-key": "job-7:1", "agentrun-replay-only": "true" })).body.run_id, plainId, "its key still names it alone");
  await mcp.tool("computers_release", { id: got.id });
  await mcp.tool("computers_release", { id: plainId });
});

/** computers_call over a fake computer whose screen.shot is `bytes` in chunks of `chunk` (screen.read by offset). */
function shotServer(bytes, chunk) {
  const reads = [];
  const answer = (body) => ({ status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
  const call = async ({ path, body }) => {
    assert.equal(path, "/runs/run-1/computer/call");
    if (body.method === "screen.shot") return answer({ ok: true, value: { id: "shot-1", size: bytes.length, data: bytes.subarray(0, chunk).toString("base64"), eof: bytes.length <= chunk, width: 2, height: 1, scale: 1 } });
    assert.equal(body.method, "screen.read");
    reads.push(body.params.offset);
    const part = bytes.subarray(body.params.offset, body.params.offset + chunk);
    return answer({ ok: true, value: { data: part.toString("base64"), eof: body.params.offset + chunk >= bytes.length } });
  };
  return { reads, context: { call, origin: "http://serve.test", version: "0", requestId: "req_test" } };
}
const callTool = () => computerTools({ providers: async () => fauxComputers().kinds.PROVIDERS, table: tableNow(), now: () => new Date() }).find((tool) => tool.name === "computers_call");

/** computers_release over a server whose run-1 reads `reads` in turn (its last repeated) after the release's POST. */
function releaseServer(reads) {
  const calls = [];
  let read = 0;
  const answer = (status, body) => ({ status, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
  const call = async ({ method, path }) => {
    calls.push(`${method} ${path}`);
    if (method === "POST" && path === "/runs/run-1/computer/release") return answer(200, { held: { state: "released" } });
    assert.equal(`${method} ${path}`, "GET /runs/run-1");
    return answer(200, { run_id: "run-1", ...reads[Math.min(read++, reads.length - 1)] });
  };
  return { calls, context: { call, origin: "http://serve.test", version: "0", requestId: "req_test" } };
}
const releaseTool = (timing) => computerTools({ providers: async () => fauxComputers().kinds.PROVIDERS, table: tableNow(), now: () => new Date(), timing }).find((tool) => tool.name === "computers_release");
const RELEASED = (status) => ({ status, computer: { kind: "desktop", provider: "faux-desktop", held: { state: "released" } } });

test("computers_release: once the hold reads released, the run is read until it ended, and the answer is its status then", async () => {
  const server = releaseServer([RELEASED("queued"), RELEASED("queued"), RELEASED("cancelled")]);
  const result = await releaseTool({ pollMs: 5 }).run({ id: "run-1" }, server.context);
  assert.deepEqual(result.structuredContent, { id: "run-1", released: true, run_status: "cancelled" }, JSON.stringify(result));
  assert.equal(server.calls.filter((one) => one === "GET /runs/run-1").length, 3, "read until the run ended");
});

test("computers_release: a released hold whose run has not ended in time answers released with the status it reads, not an error", async () => {
  const server = releaseServer([RELEASED("queued")]);
  const result = await releaseTool({ pollMs: 5, releaseMs: 30 }).run({ id: "run-1" }, server.context);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual(result.structuredContent, { id: "run-1", released: true, run_status: "queued" });
});

test("computers_release: a hold that never reads released is refused as not released", async () => {
  const server = releaseServer([{ status: "queued", computer: { kind: "desktop", provider: "faux-desktop", held: { state: "waiting" } } }]);
  const result = await releaseTool({ pollMs: 5, releaseMs: 30 }).run({ id: "run-1" }, server.context);
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent.error.code, "computer_not_released");
});

test("computers_call: an exec.run that names no timeoutMs is sent with EXEC_MS (the computer refuses one without); one it names, and other methods' params, go as given", async () => {
  const { EXEC_MS, EXEC_MAX_MS } = await import("../dist/mcp-computers.js");
  assert.deepEqual([EXEC_MS, EXEC_MAX_MS], [120_000, 1_785_000]);
  const sent = [];
  const context = { call: async ({ body }) => (sent.push(body), { status: 200, headers: {}, bytes: Buffer.from(JSON.stringify({ ok: true, value: {} })), tooBig: false }), origin: "http://serve.test", version: "0", requestId: "req_test" };
  const argv = ["sh", "-c", "true"];
  await callTool().run({ id: "run-1", method: "exec.run", params: { argv } }, context);
  await callTool().run({ id: "run-1", method: "exec.run", params: { argv, timeoutMs: 5_000 } }, context);
  await callTool().run({ id: "run-1", method: "exec.run" }, context);
  await callTool().run({ id: "run-1", method: "files.list", params: { path: "/" } }, context);
  await callTool().run({ id: "run-1", method: "process.start", params: { argv } }, context);
  assert.deepEqual(sent, [
    { method: "exec.run", params: { argv, timeoutMs: EXEC_MS } },
    { method: "exec.run", params: { argv, timeoutMs: 5_000 } },
    { method: "exec.run", params: { timeoutMs: EXEC_MS } },
    { method: "files.list", params: { path: "/" } },
    { method: "process.start", params: { argv } },
  ]);
  assert.match(callTool().description, new RegExp(`timeoutMs is ${EXEC_MS} when left out, at most ${EXEC_MAX_MS}`));
});

test("computers_call: a screen shot bigger than its first answer is read whole with screen.read and answered as one image; one over the limit is refused in words", async () => {
  const bytes = Buffer.from(Array.from({ length: 10 }, (_, i) => i + 1));
  const server = shotServer(bytes, 4);
  const shot = await callTool().run({ id: "run-1", method: "screen.shot" }, server.context);
  assert.deepEqual(shot.content[0], { type: "image", data: bytes.toString("base64"), mimeType: "image/png" }, JSON.stringify(shot));
  assert.deepEqual(server.reads, [4, 8], "the rest read from where the bytes so far end");
  assert.equal(shot.structuredContent.value.eof, true);

  const { MAX_SHOT_BYTES } = await import("../dist/mcp-computers.js");
  const big = shotServer(Buffer.alloc(MAX_SHOT_BYTES + 1), 512 * 1024);
  const refused = await callTool().run({ id: "run-1", method: "screen.shot" }, big.context);
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.error.code, "screen_too_big", JSON.stringify(refused.structuredContent));
  assert.deepEqual(big.reads, [], "nothing more is read of one too big");
});

test("computers_call: a screen shot whose data is not the PNG it says it is (a redaction's words, or short) is refused in words, never an image the client would throw away", async () => {
  const answer = (value) => ({ status: 200, headers: {}, bytes: Buffer.from(JSON.stringify({ ok: true, value })), tooBig: false });
  const context = (value) => ({ call: async () => answer(value), origin: "http://serve.test", version: "0", requestId: "req_test" });
  for (const value of [
    { id: "shot-1", size: 155008, data: "[redacted]", eof: true, width: 1024, height: 768 },
    { id: "shot-1", size: 12, data: Buffer.from("only 8 bytes").subarray(0, 8).toString("base64"), eof: true, width: 2, height: 1 },
  ]) {
    const result = await callTool().run({ id: "run-1", method: "screen.shot" }, context(value));
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.ok(!result.content.some((one) => one.type === "image"), "no image block");
    assert.equal(result.structuredContent.error.code, "screen_unreadable", JSON.stringify(result.structuredContent));
  }
});

test("on a server with no model key: computers_start holds a Docker sandbox (the inline held run needs no model), and computers_release lets it go", { timeout: 120_000 }, async (t) => {
  const KEYLESS = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_API_KEY", "AGENT_MODEL_GATEWAY_IDS", "AGENTRUN_SERVE_DEFAULT_MODEL", "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL", "PARALLEL_API_KEY", "AGENTRUN_BOXES", ...MODEL_KEYS.map((row) => row.field)];
  const bin = join(await scratch(t), "bin");
  await mkdir(bin);
  await writeFile(join(bin, "docker"), "#!/bin/sh\nif [ \"$1\" = version ]; then echo 27.0.0-fake; fi\nexit 0\n", { mode: 0o755 });
  withEnv(t, { PATH: [bin, process.env.PATH ?? ""].join(delimiter) }, KEYLESS);
  const released = [];
  const computerForClaim = async (launch, _store, deps) => {
    const spec = await deps.workspace.mountSpec();
    if (spec?.kind !== "bind") throw new Error(`the fake sandbox binds a folder of this machine (Mode 1), not ${JSON.stringify(spec)}`);
    return { computer: { kind: "sandbox", computer: fakeComputer(spec.path), hello: SANDBOX_HELLO, check: { readBackOf } }, release: async () => void released.push(launch.runId) };
  };
  const server = await serve(t, { faux: undefined, mcpComputers: true, computerForClaim });
  const mcp = mcpClient(server);
  const got = (await mcp.tool("computers_start", { kind: "sandbox", provider: "docker" })).structuredContent;
  assert.deepEqual([got.provider, got.kind, got.why], ["docker", "sandbox", "named"], JSON.stringify(got));
  const listed = (await mcp.tool("computers_call", { id: got.id, method: "files.list", params: { path: "/workspace" } })).structuredContent;
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual((await mcp.tool("computers_release", { id: got.id })).structuredContent, { id: got.id, released: true, run_status: "cancelled" });
  for (let at = Date.now(); !released.includes(got.id) && Date.now() - at < 30_000;) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(released.includes(got.id), "the claim let the sandbox go");
});
