// The MCP endpoint's computer tools (mcp-computers.ts), on every server (a keyless one's answers: mcp.test.mjs): an MCP
// client ranks the providers here (computers_providers), gets a held computer (computers_start), calls it
// (computers_call), lists it (computers_list) and lets it go (computers_release). Each tool is one of the held
// computers' routes (computers-held.test.mjs holds the routes' walk, needs and keys); what is the tool's own is its
// arguments' names, computers_call's exec timeout and screen shot, and how its answers read.
//
// The served cases run on --faux's computers, claimed through the runner's seam (computers-held-fixture.mjs), so nothing
// is rented. The keyless case runs the real registry's Docker on a server with no model key, a fake `docker` first on
// PATH for the create's check, as computer-held-model-key.test.mjs does: a held run needs no model key.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import Ajv2020 from "ajv/dist/2020.js";
import { checkUiAct, checkUiObserve, readBackOf, tarOf } from "@parcha/agentrun-computer";
import { MODEL_KEYS } from "../dist/model.js";
import { claimSeam, DESKTOP_HELLO, heldServer, letGoSeen, mcpClient, SANDBOX_HELLO } from "./computers-held-fixture.mjs";
import { scratch, serve, withEnv } from "./support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";

const { computerTools, EXEC_MS, MAX_SHOT_BYTES } = await import("../dist/mcp-computers.js");
const { HELD_CAP_WORDS, WALK } = await import("../dist/computers-held.js");
const { runChannelCall } = await import("../dist/runner/computer-channel.js");

const COMPUTER_TOOLS = ["computers_providers", "computers_start", "computers_call", "computers_exec", "computers_push", "computers_volumes", "computers_volume_delete", "computers_port", "computers_list", "computers_release", "computers_search", "computers_code"];
const INIT = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } };

async function onServer(t, options) {
  const { server, seam } = await heldServer(t, options);
  return { server, mcp: mcpClient(server), seam };
}

const tool = (name) => computerTools().find((one) => one.name === name);
const answered = (body, status = 200) => ({ status, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
/** A tool's context whose every call is recorded and answered `answer` (a 200 {} by default). */
const recording = (answer = () => answered({})) => {
  const sent = [];
  return { sent, context: { call: async (request) => (sent.push(request), answer(request)), origin: "http://serve.test", version: "0", requestId: "req_test" } };
};

test("computer output schemas validate tool results, including MCP additions and refusals", async (t) => {
  const { mcp } = await onServer(t);
  const { tools } = (await mcp.request("tools/list")).result;
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const schemas = new Map();
  for (const name of COMPUTER_TOOLS) {
    const { outputSchema } = tools.find((one) => one.name === name);
    assert.equal(outputSchema?.type, "object", name);
    const valid = ajv.compile(outputSchema);
    assert.equal(valid({}), false, name);
    assert.ok(valid({ error: { code: "input_invalid", message: "invalid argument" } }), name);
    schemas.set(name, valid);
  }
  const check = async (name, args, answer) => {
    const result = answer ? await tool(name).run(args, { ...recording(() => answered(answer)).context, client: {} }) : await mcp.tool(name, args);
    const valid = schemas.get(name);
    assert.ok(valid(result.structuredContent), `${name}: ${JSON.stringify(valid.errors)}`);
    return result.structuredContent;
  };
  await check("computers_providers", {});
  const ranked = await check("computers_providers", { kind: "desktop" });
  const { id, network } = await check("computers_start", { kind: "desktop" });
  assert.equal(network.mode, "allow");
  assert.ok(network.hosts.includes("pypi.org"));
  assert.deepEqual(network, ranked.picks[0].network);
  assert.deepEqual((await check("computers_list", {})).computers.find(one => one.id === id).network, network);
  for (const name of ["computers_start", "computers_providers"]) {
    const listing = tools.find(one => one.name === name);
    assert.match(listing.description, /80\/443/);
    assert.ok(listing.description.length <= 400);
    if (name === "computers_start") assert.match(listing.description, /computers_providers before paying for a GPU/);
    else assert.doesNotMatch(listing.description, /^Check computers_providers/);
    assert.equal(listing.inputSchema.properties.network, undefined);
  }
  assert.match(tools.find(one => one.name === "computers_call").description, /download\.blender\.org/);
  await check("computers_call", { id, method: "screen.shot" }, { ok: true, value: { size: 8, data: "iVBORw0KGgo=", eof: true } });
  await check("computers_call", { id, method: "process.wait", params: { timeoutMs: 90_000 } }, { ok: true, value: {} });
  const long = await check("computers_call", { id, method: "files.list" }, { ok: true, value: { path: "x".repeat(70_000) } });
  assert.equal(long.truncated, true);
  await check("computers_exec", { id, argv: ["true"] }, { id, process_id: "p1", pid: 1 });
  await check("computers_push", { id, to: "/app", tar_base64: "eA==" }, { id, to: "/app", files_hash: "a".repeat(64), files: 1, bytes: 1, entries: 1, unchanged: false });
  await check("computers_port", { id, port: 80 }, { id, port: 80, url: "https://example.test", auth: { type: "provider_token", header: "x-token", value: "test" } });
  await check("computers_volumes", {}, { volumes: [{ name: "data", provider: "fake", size_bytes: null, created_at: new Date().toISOString(), mounted_by: [id] }] });
  await check("computers_volume_delete", { name: "data" }, { name: "data", provider: "fake", deleted: true });
  await check("computers_release", { id }, { id, released: true, run_status: "cancelled", processes: [{ process_id: "p1", argv: ["true"], started_at: 1000, exit_code: 0, signal: null, ended_by: "itself" }] });
  const release = tool("computers_release");
  const requested = await release.run({ id }, { call: () => new Promise(() => {}), timing: { startMs: 1 } });
  assert.equal(requested.structuredContent.released, "requested");
  assert.ok(schemas.get("computers_release")(requested.structuredContent));
  await check("computers_release", { id });
  assert.match((await check("computers_search", { query: "start" })).text, /computers/);
  assert.match((await check("computers_code", { code: "return 42;" })).text, /42/);
});

test("each tool sends exactly its route: its arguments as the route's query, body and Idempotency-Key", async () => {
  const gpu = { type: "H100", count: 2 };
  // computers_providers reads Settings → Computers after the ranking, for the providers with no keys here (unconfigured).
  const VIEW = { method: "GET", path: "/computers" };
  const cases = [
    ["computers_providers", { kind: "sandbox", prefer: "cheap", region: "us", image: "cuda", isolation: "vm", gpu }, { method: "GET", path: "/computers/providers", query: { kind: "sandbox", prefer: "cheap", region: "us", image: "cuda", isolation: "vm", gpu_type: "H100", gpu_count: 2 } }, VIEW],
    ["computers_providers", {}, { method: "GET", path: "/computers/providers", query: {} }, VIEW],
    ["computers_providers", { live: true }, { method: "GET", path: "/computers/providers", query: { live: "true" } }, VIEW],
    ["computers_start", { kind: "sandbox", provider: "modal", prefer: "fast", region: "us", minutes: 5, max_cost_usd: 2, gpu, image: "cuda", isolation: "gvisor", idempotency_key: "job-1" }, { method: "POST", path: "/computers/held", body: { kind: "sandbox", provider: "modal", prefer: "fast", region: "us", max_cost_usd: 2, needs: { gpu, image: "cuda", isolation: "gvisor" }, hold_minutes: 5 }, headers: { "idempotency-key": "job-1" } }],
    // A sandbox's size: by name, or CPUs and memory at least, beside GPUs; the route's own names under needs.
    ["computers_providers", { kind: "sandbox", size: "cpu-4x8" }, { method: "GET", path: "/computers/providers", query: { kind: "sandbox", size: "cpu-4x8" } }, VIEW],
    ["computers_providers", { kind: "sandbox", cpus: 8, memory_gb: 16, gpu }, { method: "GET", path: "/computers/providers", query: { kind: "sandbox", cpus: 8, memory_gb: 16, gpu_type: "H100", gpu_count: 2 } }, VIEW],
    ["computers_start", { kind: "sandbox", gpu, cpus: 16, memory_gb: 64, idempotency_key: "job-2" }, { method: "POST", path: "/computers/held", body: { kind: "sandbox", needs: { gpu, cpus: 16, memory_gb: 64 } }, headers: { "idempotency-key": "job-2" } }],
    ["computers_start", { kind: "sandbox", gpu: [gpu, { type: "T4", count: 1 }], idempotency_key: "order" }, { method: "POST", path: "/computers/held", body: { kind: "sandbox", needs: { gpu: [gpu, { type: "T4", count: 1 }] } }, headers: { "idempotency-key": "order" } }],
    ["computers_start", { kind: "sandbox", size: "cpu-4x8", idempotency_key: "job-3" }, { method: "POST", path: "/computers/held", body: { kind: "sandbox", needs: { size: "cpu-4x8" } }, headers: { "idempotency-key": "job-3" } }],
    ["computers_call", { id: "run/1", method: "files.list", params: { path: "/" } }, { method: "POST", path: "/computers/held/run%2F1/call", body: { method: "files.list", params: { path: "/" } } }],
    ["computers_list", {}, { method: "GET", path: "/computers/held" }, { method: "GET", path: "/runs", query: { label: "agentrun.mcp:computer", limit: 100 } }],
    ["computers_release", { id: "run-1" }, { method: "DELETE", path: "/computers/held/run-1" }],
    // Named volumes: needs.volumes on a start, the same map as volumes=true on a ranking, and their own list and delete.
    ["computers_start", { kind: "sandbox", volumes: { "/data": "cache-1" }, idempotency_key: "job-4" }, { method: "POST", path: "/computers/held", body: { kind: "sandbox", needs: { volumes: { "/data": "cache-1" } } }, headers: { "idempotency-key": "job-4" } }],
    ["computers_providers", { kind: "sandbox", volumes: { "/data": "cache-1" } }, { method: "GET", path: "/computers/providers", query: { kind: "sandbox", volumes: "true" } }, VIEW],
    ["computers_volumes", {}, { method: "GET", path: "/computers/volumes" }],
    ["computers_volume_delete", { name: "cache-1" }, { method: "DELETE", path: "/computers/volumes/cache-1" }],
    // A push: the archive's bytes as the body, its folder, patterns (comma-joined) and force as the query.
    ["computers_push", { id: "run-1", to: "/app", tar_base64: Buffer.from("tar!").toString("base64"), ignore: ["node_modules", "*.pyc"], force: true }, { method: "POST", path: "/computers/held/run-1/push", query: { to: "/app", ignore: "node_modules,*.pyc", force: "true" }, raw: Buffer.from("tar!"), headers: { "content-type": "application/octet-stream" } }],
  ];
  for (const [name, args, ...routes] of cases) {
    const { sent, context } = recording();
    await tool(name).run(args, context);
    assert.deepEqual(sent, routes, `${name} ${JSON.stringify(args)}`);
  }
  // A start given no idempotency_key is sent under one it made, so a retry can move it on.
  const { sent, context } = recording();
  await tool("computers_start").run({ kind: "desktop" }, context);
  assert.equal(sent.length, 1);
  assert.deepEqual({ ...sent[0], headers: undefined }, { method: "POST", path: "/computers/held", body: { kind: "desktop" }, headers: undefined });
  assert.match(sent[0].headers["idempotency-key"], /^mcp-[0-9a-f-]{36}$/);
  // An argument the route can't carry is the tool's to refuse, by its own name, with nothing sent.
  for (const [name, args, field] of [["computers_push", { id: "r", to: "/a" }, "tar_base64"], ["computers_push", { id: "r", to: "/a", tar_base64: "eA==", url: "https://x.test/a.tar" }, "url"], ["computers_push", { id: "r", to: "/a", url: "http://x.test/a.tar" }, "url"], ["computers_push", { id: "r", to: "/a", tar_base64: "not base64!" }, "tar_base64"], ["computers_push", { id: "r", to: "/a", tar_base64: "eA==", ignore: ["a,b"] }, "ignore"], ["computers_providers", { volumes: "yes" }, "volumes"], ["computers_providers", { gpu: "H100" }, "gpu"], ["computers_providers", { gpu: { type: "H100", count: 1, vram: 80 } }, "gpu"], ["computers_start", { kind: "desktop", gpu: [1] }, "gpu"], ["computers_start", { kind: "desktop", idempotency_key: "k".repeat(201) }, "idempotency_key"]]) {
    const { sent, context } = recording();
    await assert.rejects(tool(name).run(args, context), (error) => error.field === field, `${name} ${JSON.stringify(args)}`);
    assert.deepEqual(sent, []);
  }
});

test("computers_providers takes computers_start's volumes map: one with a volume keeps the providers that keep named volumes, an empty one asks nothing, anything else is wrong_type in words", async () => {
  // The needs a start is given rank the providers as they are: a map with a volume is volumes=true, an empty map no filter.
  for (const [volumes, query] of [[{ "/data": "x" }, { volumes: "true" }], [{ "/data": "x", "/models": "y" }, { volumes: "true" }], [{}, {}]]) {
    const { sent, context } = recording();
    await tool("computers_providers").run({ volumes }, context);
    assert.deepEqual(sent[0], { method: "GET", path: "/computers/providers", query }, JSON.stringify(volumes));
  }
  // The old true, a string, an array, null or a map of something but names: refused on volumes, nothing sent.
  for (const volumes of [true, false, "x", ["/data"], null, { "/data": 1 }]) {
    const { sent, context } = recording();
    await assert.rejects(tool("computers_providers").run({ volumes }, context), (error) => {
      assert.equal(error.field, "volumes");
      assert.equal(error.reason, "wrong_type");
      assert.equal(error.message, `volumes is computers_start's map of named volumes by path, {"/data": "my-cache"}: only providers that keep named volumes are listed`);
      return true;
    }, JSON.stringify(volumes));
    assert.deepEqual(sent, []);
  }
  // The schema is computers_start's own.
  assert.equal(tool("computers_providers").inputSchema.properties.volumes.type, "object");
  assert.deepEqual(tool("computers_providers").inputSchema.properties.volumes.additionalProperties, tool("computers_start").inputSchema.properties.volumes.additionalProperties);
});

test("a route's input_invalid is the tool's error with its fields named as the tool's arguments: minutes, gpu, image, isolation", async () => {
  const refusal = (fields) => () => answered({ error: { code: "input_invalid", message: fields[0].message, retryable: false, request_id: "req_test", fields } }, 422);
  const start = recording(refusal([{ field: "hold_minutes", reason: "not_an_option", message: "m" }, { field: "needs.gpu", reason: "wrong_type", message: "g" }, { field: "needs.image", reason: "wrong_type", message: "i" }, { field: "needs.isolation", reason: "not_an_option", message: "s" }, { field: "needs.size", reason: "not_allowed", message: "z" }, { field: "needs.cpus", reason: "wrong_type", message: "c" }, { field: "needs.memory_gb", reason: "wrong_type", message: "g" }, { field: "kind", reason: "missing", message: "k" }]));
  const started = await tool("computers_start").run({ kind: "desktop" }, start.context);
  assert.equal(started.isError, true);
  assert.deepEqual(started.structuredContent.error.fields.map((one) => one.field), ["minutes", "gpu", "image", "isolation", "size", "cpus", "memory_gb", "kind"]);
  assert.equal(started.content[0].text, JSON.stringify(started.structuredContent));
  // A part of an argument is named under the tool's argument too: an ordered gpu list's choice and its fields.
  const parts = recording(refusal([{ field: "needs.gpu[1]", reason: "not_an_option", message: "1" }, { field: "needs.gpu[2].count", reason: "wrong_type", message: "2" }, { field: "needs.gpuish", reason: "wrong_type", message: "3" }]));
  const named = await tool("computers_start").run({ kind: "sandbox" }, parts.context);
  assert.deepEqual(named.structuredContent.error.fields.map((one) => one.field), ["gpu[1]", "gpu[2].count", "needs.gpuish"]);
  const ranked = await tool("computers_providers").run({}, recording(refusal([{ field: "gpu_count", reason: "wrong_type", message: "c" }, { field: "prefer", reason: "not_an_option", message: "p" }])).context);
  assert.deepEqual(ranked.structuredContent.error.fields.map((one) => one.field), ["gpu", "prefer"]);
  // Any other refusal is the route's as it is, but for the providers with no keys here, one unconfigured list.
  const other = { error: { code: "computer_unavailable", message: "none", retryable: false, request_id: "req_test", details: { skipped: [{ provider: "e2b", reason: "save E2B_API_KEY" }, { provider: "docker", reason: "no daemon" }] } } };
  const view = { kinds: [{ kind: "desktop", providers: [{ id: "e2b", required: ["computer.e2b.E2B_API_KEY"], secrets: [{ name: "computer.e2b.E2B_API_KEY", set: false }] }, { id: "docker", required: [], secrets: [] }] }] };
  const refused = recording((request) => (request.path === "/computers" ? answered(view) : answered(other, 409)));
  assert.deepEqual((await tool("computers_start").run({ kind: "desktop" }, refused.context)).structuredContent, { error: { ...other.error, details: { skipped: [{ provider: "docker", reason: "no daemon" }], unconfigured: ["e2b"] } } });
});

test("the computer tools are listed with their hints, and computers_providers ranks the ready providers by the table, skipping each other one with why", async (t) => {
  const { mcp } = await onServer(t);
  const init = await mcp.request("initialize", INIT);
  assert.match(init.result.instructions, /computers_start.*computers_release/s);
  const { tools } = (await mcp.request("tools/list")).result;
  assert.deepEqual(tools.map((one) => one.name).filter((name) => name.startsWith("computers_")), COMPUTER_TOOLS);
  const hints = Object.fromEntries(tools.slice(10).map((one) => [one.name, one.annotations]));
  assert.equal(hints.computers_providers.readOnlyHint, true);
  assert.equal(hints.computers_list.readOnlyHint, true);
  assert.deepEqual([hints.computers_start.readOnlyHint, hints.computers_start.openWorldHint], [false, true]);
  assert.deepEqual([hints.computers_call.openWorldHint, hints.computers_call.destructiveHint], [true, true]);
  assert.deepEqual([hints.computers_release.destructiveHint, hints.computers_release.idempotentHint], [true, true]);
  assert.deepEqual([hints.computers_exec.readOnlyHint, hints.computers_exec.destructiveHint, hints.computers_exec.openWorldHint], [false, true, true]);
  assert.match(init.result.instructions, /computers_exec/, "the instructions name the command in the background");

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
  // Ready as a held computer's start reads it (the run's start check, with no run folder), not Settings' ready: faux-broken
  // binds a folder of this machine and is no box here, so its start would be refused, and it is skipped in those words.
  assert.deepEqual(sandbox.picks, [], JSON.stringify(sandbox));
  // faux-sandbox has no key saved here: one name in unconfigured, never a row saying to save it in Settings.
  assert.deepEqual([sandbox.skipped.map((one) => one.provider), sandbox.unconfigured], [["faux-broken"], ["faux-sandbox"]], JSON.stringify(sandbox));
  assert.equal(sandbox.skipped[0].reason, "This agent's computer is a Faux broken sandbox, and this server cannot run it: faux-broken is not a box this server has.");
  assert.deepEqual(every.kinds[2].picks, [], "no faux provider gives a phone");

  const refused = await mcp.tool("computers_providers", { kind: "browser" }, { ok: false });
  assert.equal(refused.structuredContent.error.fields[0].field, "kind");
  const gpu = await mcp.tool("computers_providers", { kind: "sandbox", gpu: { type: "H100" } }, { ok: false });
  assert.equal(gpu.structuredContent.error.fields[0].field, "gpu", "the route's gpu_count, by the tool's name");
});

test("computers_start takes the first pick, and when it is at capacity lets its run go and takes the next; then computers_call runs on it, computers_list shows it, and computers_release lets it go", { timeout: 240_000 }, async (t) => {
  const seam = claimSeam(await scratch(t), { full: ["faux-dial"] });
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
  assert.deepEqual([second.computer?.provider, second.computer?.held?.state, second.labels["agentrun.mcp"], second.labels[WALK.first]], ["faux-desktop", "waiting", "computer", first.run_id], JSON.stringify(second));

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
  assert.deepEqual(listed.computers.map((one) => [one.id, one.provider, one.kind, one.state, one.gpu, one.size_text]), [
    [got.id, "faux-desktop", "desktop", "waiting", null, null],
    [first.run_id, "faux-dial", "desktop", "ended", null, null],
  ], JSON.stringify(listed));
  assert.equal(typeof listed.computers[0].until, "string");

  const released = (await mcp.tool("computers_release", { id: got.id })).structuredContent;
  assert.deepEqual(released, { id: got.id, released: true, run_status: "cancelled", processes: [] }, `the release answers its run ended, never the "queued" an unstarted hold reads: ${JSON.stringify(released)}`);
  const ended = (await server.api("GET", `/runs/${got.id}`)).body;
  assert.deepEqual([ended.status, ended.computer?.held?.state], ["cancelled", "released"], `the run itself ended, no run row left queued: ${JSON.stringify(ended)}`);
  const listedEnded = (await mcp.tool("computers_list", {})).structuredContent.computers;
  assert.deepEqual(listedEnded.map((one) => [one.state, one.ended_by, one.name, one.gpu_seconds]), [["ended", "release", null, 0], ["ended", "start_failed", null, 0]], `a released computer is listed ended for a day: ${JSON.stringify(listedEnded)}`);
  const again = (await mcp.tool("computers_release", { id: got.id })).structuredContent;
  assert.deepEqual(again, { id: got.id, released: true, run_status: "cancelled", processes: [] }, "a second release answers released too");
  assert.ok(await letGoSeen(seam, got.id), "the claim let the computer go");
});

test("a refusal is answered at once, with no provider tried and no run made: a cap asked (no cap ends a held computer, so computers_start offers none and refuses one sent anyway in its words), a minutes not right", async (t) => {
  const { server, mcp } = await onServer(t);
  const start = tool("computers_start");
  assert.equal(start.inputSchema.properties.max_cost_usd, undefined, "no cap is offered");
  assert.doesNotMatch(start.description, /its cap/, "nor named as what a refusal may be");
  const refused = await mcp.tool("computers_start", { kind: "desktop", max_cost_usd: 2 }, { ok: false });
  assert.equal(refused.structuredContent.error.code, "input_invalid", JSON.stringify(refused.structuredContent));
  assert.deepEqual([refused.structuredContent.error.fields[0].field, refused.structuredContent.error.fields[0].reason, refused.structuredContent.error.fields[0].message], ["max_cost_usd", "not_allowed", HELD_CAP_WORDS]);
  assert.equal(refused.structuredContent.tried, undefined, "nothing was tried");
  assert.equal((await server.api("GET", "/runs?label=agentrun.mcp:computer")).body.runs.length, 0, "no run was made");
  const minutes = await mcp.tool("computers_start", { kind: "desktop", minutes: 0 }, { ok: false });
  assert.equal(minutes.structuredContent.error.fields[0].field, "minutes");
});

test("a named provider is tried alone: at capacity, the start fails naming it, and its run is let go", { timeout: 120_000 }, async (t) => {
  const seam = claimSeam(await scratch(t), { full: ["faux-dial"] });
  const { server, mcp } = await onServer(t, { seam });
  const failed = (await mcp.tool("computers_start", { kind: "desktop", provider: "faux-dial" }, { ok: false })).structuredContent;
  assert.equal(failed.error.code, "computer_unavailable");
  assert.deepEqual(failed.error.details.tried.map((one) => [one.provider, one.code, one.left]), [["faux-dial", "computer_unavailable", "nothing"]], JSON.stringify(failed));
  assert.equal(seam.opened["faux-desktop"], undefined, "no other provider was tried");
  const runs = (await server.api("GET", "/runs?label=agentrun.mcp:computer")).body.runs;
  assert.deepEqual(runs.map((one) => one.status), ["failed"]);
});

test("computers_start with an idempotency_key, retried, answers the computer the first call got and makes no new run; another computer under the key is refused; once it is let go, the key starts none", { timeout: 240_000 }, async (t) => {
  const seam = claimSeam(await scratch(t), { full: ["faux-dial"] });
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

test("computers_providers prices a phone without inventing a benchmark, and both tools explain when the plan's only phone is in use", async (t) => {
  const bin = await scratch(t);
  await writeFile(join(bin, "adb"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  withEnv(t, { PATH: [bin, process.env.PATH].join(delimiter), PHONE_HARNESS_API_KEY: "fake", PHONE_HARNESS_SESSION_LIMIT: "1" });
  const server = await serve(t, { faux: undefined, computerForClaim: async () => { throw new Error("no phone should be rented"); } });
  const mcp = mcpClient(server);
  const provider = "phone-harness";
  const phones = async () => (await mcp.tool("computers_providers", { kind: "phone" })).structuredContent;
  const ledger = server.store.computerLedger;
  const deadline = new Date(Date.now() + 60_000).toISOString();
  await ledger.put(provider, "released", {}, { deadline, released: new Date().toISOString() });
  await ledger.put(provider, "expired", {}, { deadline: new Date(0).toISOString() });
  const { picks: [pick] } = await phones();
  await t.test("the list price without a measurement", () => {
    assert.deepEqual([pick.provider, pick.usd_per_hour, pick.unmeasured, pick.boot_ms], [provider, 3, true, null]);
  });

  await ledger.put(provider, "occupied", {}, { deadline });
  const full = await phones();
  assert.deepEqual(full.picks, []);
  const words = /one phone.*in use/i;
  assert.match(full.skipped.find((one) => one.provider === provider).reason, words);
  for (const asked of ["auto", provider]) {
    const { error } = (await mcp.tool("computers_start", { kind: "phone", provider: asked }, { ok: false })).structuredContent;
    assert.equal(error.code, "computer_unavailable");
    assert.match(error.message, words);
  }
  delete process.env.PHONE_HARNESS_SESSION_LIMIT;
  assert.equal((await phones()).picks[0].provider, provider, "do not assume an account limit for other plans");
  process.env.PHONE_HARNESS_SESSION_LIMIT = "1";
  await ledger.remove(provider, "occupied");
  assert.equal((await phones()).picks[0].provider, provider);
});

test("on a server whose operator names E2B's template and Daytona's snapshot: computers_providers takes and lists them, the providers being as a run's start reads them", async (t) => {
  const NAMED_IMAGES = { AGENTRUN_E2B_TEMPLATE: "my-template", AGENTRUN_DAYTONA_SNAPSHOT: "my-snapshot" };
  // Their keys left out: neither can run here, so the route skips each for that, never for the image, and the tool names
  // each among the unconfigured.
  withEnv(t, NAMED_IMAGES, [...Object.keys(NAMED_IMAGES), "E2B_API_KEY", "DAYTONA_API_KEY"]);
  const server = await serve(t, { faux: undefined });
  const mcp = mcpClient(server);
  for (const [image, provider] of [["my-template", "e2b"], ["my-snapshot", "daytona"]]) {
    const routed = (await server.api("GET", `/computers/providers?kind=sandbox&image=${image}`)).body;
    const why = [...routed.picks.map((one) => [one.provider, `a pick, images ${one.images.join(", ")}`]), ...routed.skipped.map((one) => [one.provider, one.reason])].find(([id]) => id === provider)?.[1];
    assert.ok(why !== undefined, JSON.stringify(routed));
    assert.doesNotMatch(why, /has no sandbox image/, `${provider} takes ${image}: ${why}`);
    assert.ok((await mcp.tool("computers_providers", { kind: "sandbox", image })).structuredContent.unconfigured.includes(provider), provider);
  }
});

test("a plain POST /runs under the same Idempotency-Key as a start's is left as it is: the start under that idempotency_key gets a computer of its own, and its retry answers that one", { timeout: 240_000 }, async (t) => {
  const { server, mcp, seam } = await onServer(t);
  // Another caller's run under "job-7": a desktop held for its own owner, with no MCP label.
  const plain = await server.api("POST", "/runs", { external: { source: "test", kind: "job", id: "plain-held", version: "1" }, definition: { name: "A job of its own", instructions: "Hold a desktop.", tools: [], computer: { kind: "desktop", provider: "faux-desktop" } }, input: { content: "hold it" }, hold: true }, { "idempotency-key": "job-7" });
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
  assert.equal((await server.api("POST", "/runs", {}, { "idempotency-key": "job-7", "agentrun-replay-only": "true" })).body.run_id, plainId, "its key still names it alone");
  const refused = await mcp.tool("computers_release", { id: plainId }, { ok: false });
  assert.equal(refused.structuredContent.error.code, "not_found", "a hold no start made is not the tools' to let go");
  await mcp.tool("computers_release", { id: got.id });
  await server.api("POST", `/runs/${plainId}/computer/release`, {});
});

/** computers_call over a fake computer whose screen.shot is `bytes` in chunks of `chunk` (screen.read by offset). */
function shotServer(bytes, chunk) {
  const reads = [];
  const call = async ({ path, body }) => {
    assert.equal(path, "/computers/held/run-1/call");
    if (body.method === "screen.shot") return answered({ ok: true, value: { id: "shot-1", size: bytes.length, data: bytes.subarray(0, chunk).toString("base64"), eof: bytes.length <= chunk, width: 2, height: 1, scale: 1 } });
    assert.equal(body.method, "screen.read");
    reads.push(body.params.offset);
    const part = bytes.subarray(body.params.offset, body.params.offset + chunk);
    return answered({ ok: true, value: { data: part.toString("base64"), eof: body.params.offset + chunk >= bytes.length } });
  };
  return { reads, context: { call, origin: "http://serve.test", version: "0", requestId: "req_test" } };
}

test("computers_call shows common input.actions shapes in the listing and docs", () => {
  const { description, docs } = tool("computers_call");
  for (const words of [description, docs]) {
    assert.match(words, /desktop input\.actions .*scroll.*dy:1,unit:"clicks".*phone.*tap.*swipe/i);
    assert.match(words, /input\.actions .*click.*at: \[x, y\].*type.*text.*key.*keys.*scroll.*dy.*unit.*drag.*path/);
  }
});

const actions = [{ type: "click", at: [10, 20] }, { type: "type", text: "hello" }];
const inputBatch = (body) => tool("computers_call").run(
  { id: "run-1", method: "input.actions", params: { actions } },
  recording(() => answered(body)).context,
);

for (const index of [0, 1]) {
  test(`computers_call reports an input.actions error at index ${index} with the completed count`, async () => {
    const failed = { index, kind: "invalid", message: "invalid input" };
    const body = { ok: true, value: { done: index, failed, note: "Check the screen" } };
    const result = await inputBatch(body);
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, body);
    assert.match(result.content[0].text, new RegExp(`index ${index}.*invalid input.*done: ${index}`));
  });
}

test("computers_call cuts an oversized input.actions key error at 64 KiB", async () => {
  const keys = ["x".repeat(80 << 10)];
  const failed = { index: 1, kind: "invalid", message: `action 1: "${keys[0]}" is not a key` };
  const body = { ok: true, value: { done: 0, failed } };
  const result = await tool("computers_call").run(
    { id: "run-1", method: "input.actions", params: { actions: [actions[0], { type: "key", keys }] } },
    recording(() => answered(body)).context,
  );
  assert.equal(result.isError, true);
  const text = result.content[0].text;
  assert.equal(result.structuredContent.truncated, true);
  assert.deepEqual(result.structuredContent, { truncated: true, text });
  assert.equal(Buffer.byteLength(text.split("\n\n[cut at 64 KiB")[0]), 64 << 10);
  assert.match(text, /"done":0.*"index":1.*"invalid"/);
});

test("computers_call returns a completed input.actions batch as JSON", async () => {
  const body = { ok: true, value: { done: actions.length } };
  const result = await inputBatch(body);
  assert.ok(!result.isError);
  assert.deepEqual(result.structuredContent, body);
  assert.deepEqual(JSON.parse(result.content[0].text), body);
});

test("computers_call lists screen examples that pass the protocol checks", () => {
  const { description, docs } = tool("computers_call");
  for (const words of [description, docs]) {
    const act = words.match(/ui\.act (\{.*?\]\})/);
    assert.ok(act, "show ui.act with its steps as JSON");
    const params = JSON.parse(act[1]);
    assert.deepEqual(checkUiAct(params), { ok: true, value: params });
    assert.ok(params.steps.some(step => step.press));
    const observe = words.match(/ui\.observe (\{\})/);
    assert.ok(observe, "show ui.observe with empty params");
    assert.deepEqual(checkUiObserve(JSON.parse(observe[1])), { ok: true, value: {} });
    if (words === docs) {
      assert.ok(params.steps.some(step => step.type && step.into));
      assert.ok(params.steps.some(step => step.scroll && step.dy));
    }
  }
  assert.match(docs, /verified: false.*no change.*ui\.observe.*screen\.shot/i);
  assert.match(docs, /scroll.*foreground: true.*swipe/i);
});

test("computers_call: an exec.run that names no timeoutMs is sent with EXEC_MS (the computer refuses one without); one it names, and other methods' params, go as given", async () => {
  assert.equal(EXEC_MS, 50_000);
  const { sent, context } = recording(() => answered({ ok: true, value: {} }));
  const argv = ["sh", "-c", "true"];
  await tool("computers_call").run({ id: "run-1", method: "exec.run", params: { argv } }, context);
  await tool("computers_call").run({ id: "run-1", method: "exec.run", params: { argv, timeoutMs: 5_000 } }, context);
  await tool("computers_call").run({ id: "run-1", method: "exec.run" }, context);
  await tool("computers_call").run({ id: "run-1", method: "files.list", params: { path: "/" } }, context);
  await tool("computers_call").run({ id: "run-1", method: "process.start", params: { argv } }, context);
  assert.deepEqual(sent.map((one) => one.body), [
    { method: "exec.run", params: { argv, timeoutMs: EXEC_MS } },
    { method: "exec.run", params: { argv, timeoutMs: 5_000 } },
    { method: "exec.run", params: { timeoutMs: EXEC_MS } },
    { method: "files.list", params: { path: "/" } },
    { method: "process.start", params: { argv } },
  ]);
  assert.match(tool("computers_call").docs, new RegExp(`timeoutMs is ${EXEC_MS} when left out and at most ${EXEC_MS}`));
});

test("computers_call: a screen shot bigger than its first answer is read whole with screen.read and answered as one image; one over the limit is refused in words", async () => {
  const bytes = Buffer.from(Array.from({ length: 10 }, (_, i) => i + 1));
  const server = shotServer(bytes, 4);
  const shot = await tool("computers_call").run({ id: "run-1", method: "screen.shot" }, server.context);
  assert.deepEqual(shot.content[0], { type: "image", data: bytes.toString("base64"), mimeType: "image/png" }, JSON.stringify(shot));
  assert.deepEqual(server.reads, [4, 8], "the rest read from where the bytes so far end");
  assert.equal(shot.structuredContent.value.eof, true);

  const big = shotServer(Buffer.alloc(MAX_SHOT_BYTES + 1), 512 * 1024);
  const refused = await tool("computers_call").run({ id: "run-1", method: "screen.shot" }, big.context);
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.error.code, "screen_too_big", JSON.stringify(refused.structuredContent));
  assert.deepEqual(big.reads, [], "nothing more is read of one too big");
});

test("computers_call: a screen shot whose data is not the PNG it says it is (a redaction's words, or short) is refused in words, never an image the client would throw away", async () => {
  for (const value of [
    { id: "shot-1", size: 155008, data: "[redacted]", eof: true, width: 1024, height: 768 },
    { id: "shot-1", size: 12, data: Buffer.from("only 8 bytes").subarray(0, 8).toString("base64"), eof: true, width: 2, height: 1 },
  ]) {
    const result = await tool("computers_call").run({ id: "run-1", method: "screen.shot" }, recording(() => answered({ ok: true, value })).context);
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.ok(!result.content.some((one) => one.type === "image"), "no image block");
    assert.equal(result.structuredContent.error.code, "screen_unreadable", JSON.stringify(result.structuredContent));
  }
});

for (const [where, childRuns] of [["in the runner", undefined], ["in a process of its own", {}]]) {
  test(`a held desktop's programs open on the screen its hello names, its run ${where}: exec.run and process.start, over HTTP and the MCP tools, get that DISPLAY under the caller's own env`, { timeout: 240_000 }, async (t) => {
    const seam = claimSeam(await scratch(t), { hello: { ...DESKTOP_HELLO, display: ":99" } });
    const { server, mcp } = await onServer(t, { seam, childRuns });
    const { id } = (await mcp.tool("computers_start", { kind: "desktop" })).structuredContent;
    const argv = ["xdg-open", "https://example.com"];
    const own = { DISPLAY: ":7", A: "x" };
    /** The env the computer was sent with the one start `send` makes. */
    const sent = async (send) => {
      const [box] = seam.boxes;
      box.clear();
      await send();
      const starts = box.calls.filter(([method]) => method === "exec.run" || method === "process.start");
      assert.equal(starts.length, 1, JSON.stringify(box.calls));
      return starts[0][1].env;
    };
    const http = (path, body) => async () => {
      const answer = await server.api("POST", `/computers/held/${id}/${path}`, body);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
    };
    const doors = {
      "/call exec.run": (env) => http("call", { method: "exec.run", params: { argv, timeoutMs: 5_000, ...env } }),
      "/call process.start": (env) => http("call", { method: "process.start", params: { argv, ...env } }),
      "/exec": (env) => http("exec", { argv, ...env }),
      "computers_call exec.run": (env) => () => mcp.tool("computers_call", { id, method: "exec.run", params: { argv, ...env } }),
      "computers_call process.start": (env) => () => mcp.tool("computers_call", { id, method: "process.start", params: { argv, ...env } }),
      computers_exec: (env) => () => mcp.tool("computers_exec", { id, argv, ...env }),
    };
    for (const [door, send] of Object.entries(doors)) {
      assert.equal((await sent(send({})))?.DISPLAY, ":99", door);
      const kept = await sent(send({ env: own }));
      assert.deepEqual([kept.DISPLAY, kept.A], [":7", "x"], `${door}: the caller's env wins`);
    }
    await mcp.tool("computers_release", { id });
  });
}

test("a computer whose hello names no display gets no DISPLAY: a sandbox's and a screenless computer's exec.run and process.start go as sent", async () => {
  for (const method of ["exec.run", "process.start"]) {
    for (const [kind, hello] of [["sandbox", SANDBOX_HELLO], ["desktop", DESKTOP_HELLO]]) {
      const calls = [];
      const client = { call: async (...args) => (calls.push(args), { ok: true, value: {} }) };
      await runChannelCall({ kind, client, hello }, { method, params: { argv: ["true"] } }, AbortSignal.timeout(5_000));
      assert.deepEqual(calls[0].slice(0, 2), [method, { argv: ["true"] }], `${kind} ${method}`);
    }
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
  const server = await serve(t, { faux: undefined, computerForClaim });
  const mcp = mcpClient(server);
  const got = (await mcp.tool("computers_start", { kind: "sandbox", provider: "docker" })).structuredContent;
  assert.deepEqual([got.provider, got.kind, got.why], ["docker", "sandbox", "named"], JSON.stringify(got));
  const listed = (await mcp.tool("computers_call", { id: got.id, method: "files.list", params: { path: "/workspace" } })).structuredContent;
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual((await mcp.tool("computers_release", { id: got.id })).structuredContent, { id: got.id, released: true, run_status: "cancelled", processes: [] });
  for (let at = Date.now(); !released.includes(got.id) && Date.now() - at < 30_000;) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(released.includes(got.id), "the claim let the sandbox go");
});

test("a push over HTTP lands on the held computer through its tar.push, and computers_push of the same files answers unchanged with nothing sent; a run that is no held computer is 404", { timeout: 240_000 }, async (t) => {
  const { server, mcp, seam } = await onServer(t);
  const got = (await mcp.tool("computers_start", { kind: "desktop", minutes: 5 })).structuredContent;
  const tar = tarOf([{ name: "app", type: "dir", mode: 0o755, mtime: 1 }, { name: "app/main.py", type: "file", mode: 0o644, mtime: 1, body: Buffer.from("print('hi')\n") }, { name: "app/node_modules/x.js", type: "file", mode: 0o644, mtime: 1, body: Buffer.from("x") }]);
  const push = (id, query) => fetch(`${server.baseUrl}/computers/held/${id}/push?${query}`, { method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/gzip" }, body: gzipSync(tar) });
  const res = await push(got.id, "to=/workspace/code&ignore=node_modules");
  const pushed = await res.json();
  assert.equal(res.status, 200, JSON.stringify(pushed));
  assert.deepEqual({ ...pushed, files_hash: undefined }, { id: got.id, to: "/workspace/code", files_hash: undefined, files: 1, bytes: 12, unchanged: false, entries: 2 });
  assert.equal(seam.boxes[0].calls.filter(([method]) => method === "tar.push.end").length, 1);
  const read = (await mcp.tool("computers_call", { id: got.id, method: "files.read", params: { path: "/workspace/code/app/main.py" } })).structuredContent;
  assert.deepEqual([read.value.data, read.value.encoding], ["print('hi')\n", "utf8"], "its bytes, as text");

  const again = (await mcp.tool("computers_push", { id: got.id, to: "/workspace/code", tar_base64: tar.toString("base64"), ignore: ["node_modules"] })).structuredContent;
  assert.deepEqual([again.unchanged, again.entries, again.files_hash], [true, 0, pushed.files_hash]);
  assert.equal(seam.boxes[0].calls.filter(([method]) => method === "tar.push.begin").length, 1, "nothing sent the second time");

  const none = await push("run_not_held", "to=/workspace/code");
  assert.equal(none.status, 404, await none.text());
  await mcp.tool("computers_release", { id: got.id });
});

test("computers_push's url is downloaded (https only) and sent as the push's body; a download that fails is the tool's refusal on url, nothing sent", async () => {
  const fetched = [];
  const tools = computerTools(async (url) => (fetched.push(url), Buffer.from("tar from url")));
  const { sent, context } = recording();
  await tools.find((one) => one.name === "computers_push").run({ id: "run-1", to: "/app", url: "https://bucket.test/code.tar.gz" }, context);
  assert.deepEqual(fetched, ["https://bucket.test/code.tar.gz"]);
  assert.deepEqual(sent, [{ method: "POST", path: "/computers/held/run-1/push", query: { to: "/app" }, raw: Buffer.from("tar from url"), headers: { "content-type": "application/octet-stream" } }]);

  const failing = computerTools(async () => { throw new Error("refused: the host is private"); });
  const refused = recording();
  await assert.rejects(failing.find((one) => one.name === "computers_push").run({ id: "run-1", to: "/app", url: "https://10.0.0.1/a.tar" }, refused.context), (error) => (assert.equal(error.field, "url"), assert.match(error.message, /the host is private/), true));
  assert.deepEqual(refused.sent, []);
});

test("computers_push's url cut on its way is the tool's answer, unavailable and retryable, with the request's id; any other failure is still the refusal on url", async () => {
  const { BrowserFailureError } = await import("@parcha/pi-browser");
  const failure = (retryable, message) => new BrowserFailureError({ ok: false, code: retryable ? "command_failed" : "refused", retryable, effect: "none", message });
  const push = (error) => computerTools(async () => { throw error; }).find((one) => one.name === "computers_push");
  const url = "https://bucket.test/code.tar.gz";
  // A read to make again: answered, not thrown, so tools/call hands it to the model as the tool's result.
  const cut = recording();
  const answer = await push(failure(true, "the file ended before its gzip stream did")).run({ id: "run-1", to: "/app", url }, cut.context);
  assert.equal(answer.isError, true);
  assert.deepEqual(answer.structuredContent, { error: { code: "unavailable", message: `the archive at ${url} was not downloaded: the file ended before its gzip stream did; call computers_push again`, retryable: true, request_id: "req_test" } });
  assert.deepEqual(JSON.parse(answer.content[0].text), answer.structuredContent);
  assert.deepEqual(cut.sent, [], "nothing sent");
  // The same tool's request id, whichever request it is.
  const other = recording();
  const again = await push(failure(true, "the file ended before its last chunk")).run({ id: "run-1", to: "/app", url }, { ...other.context, requestId: "req_other" });
  assert.equal(again.structuredContent.error.request_id, "req_other");
  // Not a read to make again (a refusal, a failure that says it is not retryable, any other error): the refusal on url.
  for (const error of [failure(false, "refused: the file is over 512 MiB"), new BrowserFailureError({ ok: false, code: "command_failed", retryable: false, effect: "none", message: "no" }), new Error("the host answered 404")]) {
    const refused = recording();
    await assert.rejects(push(error).run({ id: "run-1", to: "/app", url }, refused.context), (thrown) => (assert.equal(thrown.field, "url"), assert.equal(thrown.reason, "wrong_type"), assert.equal(thrown.message, `the archive at url was not downloaded: ${error.message}`), true), error.message);
    assert.deepEqual(refused.sent, []);
  }
});

test("over MCP, computers_push's refusal on url is still the 422 input_invalid", async (t) => {
  // The server's own download refuses an http address before it reads anything: the tool's 422, not a JSON-RPC error.
  const { mcp } = await onServer(t);
  const answer = (await mcp.request("tools/call", { name: "computers_push", arguments: { id: "run-1", to: "/app", url: "https://127.0.0.1/a.tar" } })).result;
  assert.equal(answer.isError, true);
  assert.equal(answer.structuredContent.error.code, "input_invalid");
  assert.equal(answer.structuredContent.error.retryable, false);
  assert.equal(answer.structuredContent.error.fields[0].field, "url");
});
