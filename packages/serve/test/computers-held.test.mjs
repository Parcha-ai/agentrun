// The held computers' routes (computers-held.ts): GET /v2/computers/providers, POST /v2/computers/held (the walk over
// the router's picks, its Idempotency-Key, `wait`), GET /v2/computers/held and /held/{id}, POST /held/{id}/call and
// DELETE /held/{id}.
//
// The served cases run on --faux's computers, claimed through the runner's seam (computers-held-fixture.mjs), so nothing
// is rented. The walk's edges (a computer not up in time, every pick failing, a let-go run whose end is not seen, needs,
// an operator's named images, a key that names another run, a release's reads) run over a fake of the routes the held
// routes call (its Dispatch): GET /computers, POST /runs (honoring run_id and the key), GET /runs/{id}, cancel and release.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PROVIDERS } from "@parcha/agentrun-computer";
import { claimSeam, DAY_MS, heldServer, letGoSeen, tableNow } from "./computers-held-fixture.mjs";
import { scratch, startRun } from "./support.mjs";

const { attemptId, heldComputersRoute, KEY_SPACE, WALK } = await import("../dist/computers-held.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { registryHere } = await import("../dist/workspace/index.js");

const LABEL = "agentrun.mcp:computer";
const runsLabelled = async (server) => (await server.api("GET", `/runs?label=${LABEL}`)).body.runs;

// ---- Over HTTP ----

test("GET /computers/providers ranks as computers_providers does: the same answer, by kind or for each kind; a parameter not right is 422 naming it", async (t) => {
  const { server } = await heldServer(t);
  const mcp = async (args) => {
    const res = await fetch(`${server.baseUrl}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${server.token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "computers_providers", arguments: args } }) });
    return (await res.json()).result.structuredContent;
  };
  const desktop = await server.api("GET", "/computers/providers?kind=desktop");
  assert.equal(desktop.status, 200, JSON.stringify(desktop.body));
  assert.equal(desktop.headers.get("cache-control"), "no-store");
  assert.deepEqual(desktop.body.picks.map((one) => one.provider), ["faux-dial", "faux-desktop"]);
  assert.deepEqual(desktop.body, await mcp({ kind: "desktop" }), "the tool's answer is the route's");
  const cheap = await server.api("GET", "/computers/providers?kind=desktop&prefer=cheap");
  assert.deepEqual(cheap.body.picks.map((one) => one.provider), ["faux-desktop", "faux-dial"]);
  assert.deepEqual(cheap.body, await mcp({ kind: "desktop", prefer: "cheap" }));
  const every = await server.api("GET", "/computers/providers");
  assert.deepEqual(every.body.kinds.map((one) => one.kind), ["sandbox", "desktop", "phone"]);
  assert.deepEqual(every.body, await mcp({}));

  for (const [query, field] of [["kind=browser", "kind"], ["prefer=slow", "prefer"], ["gpu_type=H100", "gpu_count"], ["gpu_type=H100&gpu_count=0", "gpu_count"], ["isolation=firecracker", "isolation"], ["image=", "image"]]) {
    const refused = await server.api("GET", `/computers/providers?${query}`);
    assert.equal(refused.status, 422, query);
    assert.deepEqual([refused.body.error.code, refused.body.error.fields[0].field], ["input_invalid", field], `${query}: ${JSON.stringify(refused.body)}`);
  }
  assert.equal((await server.api("GET", "/computers/providers", undefined, { authorization: "Bearer nope" })).status, 401, "the token is checked first");
});

test("POST /computers/held falls back past a provider at capacity, saying what it tried; the computer is called, listed, read and let go, DELETE answering its run cancelled", { timeout: 240_000 }, async (t) => {
  const seam = claimSeam(await scratch(t), { full: ["faux-dial"] });
  const { server } = await heldServer(t, { seam });

  const started = await server.api("POST", "/computers/held", { kind: "desktop", hold_minutes: 5 });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const got = started.body;
  assert.deepEqual([got.provider, got.kind, got.why.provider, got.why.boot_ms], ["faux-desktop", "desktop", "faux-desktop", 900], JSON.stringify(got));
  assert.deepEqual(got.tried.map((one) => [one.provider, one.outcome === "up" ? "up" : one.code, one.reason ?? null, one.left ?? null]), [["faux-dial", "computer_unavailable", "capacity", "nothing"], ["faux-desktop", "up", null, null]], JSON.stringify(got.tried));
  assert.equal(typeof got.until, "string");
  assert.deepEqual([got.image, got.gpu], [null, null]);
  assert.equal(seam.opened["faux-dial"], undefined, "no faux-dial computer was ever made");
  // Each attempt is a run of its own, the walk in its labels: the first attempt's id is the walk's, the next made from it.
  const first = got.tried[0].run_id;
  assert.equal(got.id, attemptId(first, 1));
  const second = (await server.api("GET", `/runs/${got.id}`)).body;
  assert.deepEqual([second.labels["agentrun.mcp"], second.labels[WALK.first], second.labels[WALK.plan], second.labels[WALK.route]], ["computer", first, "faux-dial faux-desktop", "fast"], JSON.stringify(second.labels));

  const ran = await server.api("POST", `/computers/held/${got.id}/call`, { method: "exec.run", params: { argv: ["sh", "-c", "echo hi"], timeoutMs: 5_000 } });
  assert.equal(ran.status, 200, JSON.stringify(ran.body));
  assert.deepEqual([ran.body.ok, Buffer.from(ran.body.value.stdout, "base64").toString()], [true, "ran sh -c echo hi\n"], "the computer's answer verbatim");
  const unknown = await server.api("POST", `/computers/held/${got.id}/call`, { method: "no.such" });
  assert.equal(unknown.status, 422, "a method the protocol does not have");

  const listed = await server.api("GET", "/computers/held");
  assert.deepEqual(listed.body.computers.map((one) => [one.id, one.provider, one.kind, one.state]), [[got.id, "faux-desktop", "desktop", "waiting"]], JSON.stringify(listed.body));
  const read = await server.api("GET", `/computers/held/${got.id}`);
  assert.deepEqual([read.status, read.body.id, read.body.provider, read.body.state, read.body.run_status], [200, got.id, "faux-desktop", "waiting", "queued"], JSON.stringify(read.body));
  const walk = await server.api("GET", `/computers/held/${first}`);
  assert.deepEqual([walk.status, walk.body.id, walk.body.tried.map((one) => one.provider)], [200, got.id, ["faux-dial", "faux-desktop"]], `the walk's id reads the computer it came up as: ${JSON.stringify(walk.body)}`);

  const released = await server.api("DELETE", `/computers/held/${got.id}`);
  assert.deepEqual([released.status, released.body], [200, { id: got.id, released: true, run_status: "cancelled" }], JSON.stringify(released.body));
  assert.deepEqual((await server.api("GET", "/computers/held")).body.computers, [], "a released computer is not listed");
  assert.deepEqual((await server.api("DELETE", `/computers/held/${got.id}`)).body, { id: got.id, released: true, run_status: "cancelled" }, "a second release answers released too");
  assert.equal((await server.api("POST", `/computers/held/${got.id}/call`, { method: "ping" })).status, 409, "a computer let go takes no call");
  assert.ok(await letGoSeen(seam, got.id), "the claim let the computer go");
});

test("POST /computers/held/{id}/exec starts a command in the background (process.start through the computer's call channel) and answers its process's id and pid; a body not right is 422 naming its field, nothing started; the computer's refusal is 424 in its words; once let go, 409", { timeout: 240_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const { server } = await heldServer(t, { seam });
  const got = (await server.api("POST", "/computers/held", { kind: "desktop" })).body;
  const box = seam.boxes[0];
  box.overrides["process.start"] = () => ({ id: "p7", pid: 77 });
  const starts = () => box.calls.filter(([method]) => method === "process.start");

  const before = (await server.api("GET", `/computers/held/${got.id}`)).body.until;
  await new Promise((resolve) => setTimeout(resolve, 50));
  const ran = await server.api("POST", `/computers/held/${got.id}/exec`, { argv: ["make", "test"], cwd: "/workspace", env: { CI: "1" } });
  assert.deepEqual([ran.status, ran.body], [200, { id: got.id, process_id: "p7", pid: 77 }], JSON.stringify(ran.body));
  assert.deepEqual(starts().map(([, params]) => params), [{ argv: ["make", "test"], cwd: "/workspace", env: { CI: "1" } }]);
  // The owner's call through the computer's call channel, as POST /held/{id}/call sends one: it starts the hold's count
  // again, and its process.start is what keeps the hold while the process runs (runner/held-run.ts).
  const after = (await server.api("GET", `/computers/held/${got.id}`)).body.until;
  assert.ok(Date.parse(after) > Date.parse(before), `the owner's call moved the hold's until: ${before} then ${after}`);

  for (const [body, field, reason] of [[{}, "argv", "missing"], [{ argv: "make test" }, "argv", "wrong_type"], [{ argv: [] }, "argv", "wrong_type"], [{ argv: ["true"], cwd: "" }, "cwd", "wrong_type"], [{ argv: ["true"], env: { A: 1 } }, "env", "wrong_type"], [{ argv: ["true"], shell: true }, "shell", "not_allowed"]]) {
    const refused = await server.api("POST", `/computers/held/${got.id}/exec`, body);
    assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.fields?.[0]?.field, refused.body.error?.fields?.[0]?.reason], [422, "input_invalid", field, reason], `${JSON.stringify(body)}: ${JSON.stringify(refused.body)}`);
  }
  assert.equal(starts().length, 1, "nothing started for a body not right");

  box.overrides["process.start"] = { result: { ok: false, error: { code: "not_found", message: "no such program: nope" } } };
  const said = await server.api("POST", `/computers/held/${got.id}/exec`, { argv: ["nope"] });
  assert.deepEqual([said.status, said.body.error?.code, said.body.error?.details], [424, "upstream_failed", { computer_error: { code: "not_found", message: "no such program: nope" } }], JSON.stringify(said.body));
  assert.match(said.body.error.message, /no such program: nope/);

  await server.api("DELETE", `/computers/held/${got.id}`);
  const late = await server.api("POST", `/computers/held/${got.id}/exec`, { argv: ["true"] });
  assert.deepEqual([late.status, late.body.error?.code], [409, "computer_not_live"], JSON.stringify(late.body));
});

test("POST /computers/held with an Idempotency-Key, retried, answers the same computer and makes no second run; another computer under the key is 409; once let go, the key starts none", { timeout: 240_000 }, async (t) => {
  const { server, seam } = await heldServer(t);
  const first = await server.api("POST", "/computers/held", { kind: "desktop" }, { "idempotency-key": "job-42" });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.headers.get("idempotent-replayed"), null);
  const again = await server.api("POST", "/computers/held", { kind: "desktop" }, { "idempotency-key": "job-42" });
  assert.deepEqual([again.status, again.body.id, again.body.why, again.headers.get("idempotent-replayed")], [201, first.body.id, "replayed", "true"], JSON.stringify(again.body));
  assert.equal((await runsLabelled(server)).length, 1, "no second run");
  assert.deepEqual(seam.opened, { "faux-dial": 1 }, "no second computer");

  const other = await server.api("POST", "/computers/held", { kind: "desktop", provider: "faux-desktop" }, { "idempotency-key": "job-42" });
  assert.deepEqual([other.status, other.body.error.code, other.body.error.details], [409, "idempotency_mismatch", { id: first.body.id }], JSON.stringify(other.body));
  assert.equal((await server.api("POST", "/computers/held", { kind: "desktop" }, { "idempotency-key": "k".repeat(201) })).status, 400, "a key over 200 characters");

  assert.equal((await server.api("DELETE", `/computers/held/${first.body.id}`)).body.released, true);
  const gone = await server.api("POST", "/computers/held", { kind: "desktop" }, { "idempotency-key": "job-42" });
  assert.deepEqual([gone.status, gone.body.error.code], [409, "computer_unavailable"], JSON.stringify(gone.body));
  assert.match(gone.body.error.message, /let go, or never came up.*A new key starts another/);
  assert.equal((await runsLabelled(server)).length, 1, "still no second run");
});

test("a start's Idempotency-Key and a plain POST /runs under the same key are two keys, in either order: neither answers, releases or cancels the other's run", { timeout: 240_000 }, async (t) => {
  const { server, seam } = await heldServer(t);
  const plainBody = { external: { source: "test", kind: "job", id: "plain-held", version: "1" }, definition: { name: "A job of its own", instructions: "Hold a desktop.", tools: [], computer: { kind: "desktop", provider: "faux-desktop" } }, input: { content: "hold it" }, hold: true };
  const upHeld = async (runId) => {
    for (let at = Date.now(); (await server.api("GET", `/runs/${runId}`)).body.computer?.held?.state !== "waiting";) {
      assert.ok(Date.now() - at < 60_000, `${runId}'s computer came up held`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const asItWas = async (runId) => {
    const run = (await server.api("GET", `/runs/${runId}`)).body;
    assert.deepEqual([run.status, run.computer?.held?.state, run.labels ?? {}], ["queued", "waiting", {}], `the plain run is as it was: ${JSON.stringify(run)}`);
  };

  // (a) The plain run first, then a start under its key: the start makes a computer of its own; its retry answers that.
  const plain = await server.api("POST", "/runs", plainBody, { "idempotency-key": "job-9" });
  assert.equal(plain.status, 202, JSON.stringify(plain.body));
  await upHeld(plain.body.run_id);
  const held = await server.api("POST", "/computers/held", { kind: "desktop" }, { "idempotency-key": "job-9" });
  assert.equal(held.status, 201, JSON.stringify(held.body));
  assert.notEqual(held.body.id, plain.body.run_id);
  assert.notEqual(held.body.why, "replayed");
  const again = await server.api("POST", "/computers/held", { kind: "desktop" }, { "idempotency-key": "job-9" });
  assert.deepEqual([again.status, again.body.id, again.body.why], [201, held.body.id, "replayed"]);
  await asItWas(plain.body.run_id);
  assert.equal((await server.api("GET", `/computers/held/${plain.body.run_id}`)).status, 404, "the plain run is no held computer of these routes");
  assert.equal((await server.api("POST", "/runs", {}, { "idempotency-key": "job-9", "agentrun-replay-only": "true" })).body.run_id, plain.body.run_id, "its key still names the plain run alone");

  // (b) A start first, then POST /runs under its key: nothing is under the raw key, so POST /runs makes (and then
  // replays) a run of its own, never the held computer's.
  const first = await server.api("POST", "/computers/held", { kind: "desktop" }, { "idempotency-key": "job-10" });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal((await server.api("POST", "/runs", {}, { "idempotency-key": "job-10", "agentrun-replay-only": "true" })).status, 404, "no run is under the raw key");
  const other = await server.api("POST", "/runs", plainBody, { "idempotency-key": "job-10" });
  assert.equal(other.status, 202, JSON.stringify(other.body));
  assert.notEqual(other.body.run_id, first.body.id);
  const otherAgain = await server.api("POST", "/runs", plainBody, { "idempotency-key": "job-10" });
  assert.deepEqual([otherAgain.body.run_id, otherAgain.headers.get("idempotent-replayed")], [other.body.run_id, "true"], "POST /runs replays its own run");
  await upHeld(other.body.run_id);
  const still = await server.api("GET", `/computers/held/${first.body.id}`);
  assert.deepEqual([still.status, still.body.state], [200, "waiting"], "the held computer is untouched");
  const replayed = await server.api("POST", "/computers/held", { kind: "desktop" }, { "idempotency-key": "job-10" });
  assert.deepEqual([replayed.body.id, replayed.body.why], [first.body.id, "replayed"], "the start's retry still answers its own computer");
  await asItWas(other.body.run_id);
  assert.deepEqual(seam.opened, { "faux-desktop": 2, "faux-dial": 2 }, "one computer each: two plain runs, two starts");

  for (const id of [held.body.id, first.body.id]) await server.api("DELETE", `/computers/held/${id}`);
  for (const id of [plain.body.run_id, other.body.run_id]) await server.api("POST", `/runs/${id}/computer/release`, {});
});

test("POST /computers/held with wait: false answers 202 at once, and each GET of its id moves the start on until the computer is up", { timeout: 240_000 }, async (t) => {
  const seam = claimSeam(await scratch(t), { full: ["faux-dial"] });
  const { server } = await heldServer(t, { seam });
  const started = await server.api("POST", "/computers/held", { kind: "desktop", wait: false });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.deepEqual([started.body.state, started.body.provider, started.body.tried], ["starting", "faux-dial", []]);
  assert.equal(started.headers.get("location"), `/v2/computers/held/${started.body.id}`);
  let read;
  for (let at = Date.now(); (read = await server.api("GET", `/computers/held/${started.body.id}`)).status === 202;) {
    assert.equal(read.body.state, "starting", JSON.stringify(read.body));
    assert.ok(Date.now() - at < 60_000, "the computer came up");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual([read.body.provider, read.body.state, read.body.id], ["faux-desktop", "waiting", attemptId(started.body.id, 1)], JSON.stringify(read.body));
  assert.deepEqual(read.body.tried.map((one) => [one.provider, one.outcome === "up" ? "up" : one.code]), [["faux-dial", "computer_unavailable"], ["faux-desktop", "up"]]);
  assert.equal((await server.api("DELETE", `/computers/held/${read.body.id}`)).body.run_status, "cancelled");
});

test("the /computers/held/{id} routes answer 404 for any run that is not a computer they started: an agent's run, a held run of its own (with their label too); nothing of it is touched", { timeout: 120_000 }, async (t) => {
  const { server } = await heldServer(t);
  const agentRun = (await startRun(server.api, "writer", "Write hi.")).run_id;
  const plain = await server.api("POST", "/runs", { external: { source: "test", kind: "job", id: "plain-held", version: "1" }, definition: { name: "A job of its own", instructions: "Hold a desktop.", tools: [], computer: { kind: "desktop", provider: "faux-desktop" } }, input: { content: "hold it" }, hold: true, labels: { "agentrun.mcp": "computer" } });
  assert.equal(plain.status, 202, JSON.stringify(plain.body));
  for (const id of [agentRun, plain.body.run_id, "no-such-run"]) {
    for (const [method, path, body] of [["GET", `/computers/held/${id}`], ["DELETE", `/computers/held/${id}`], ["POST", `/computers/held/${id}/call`, { method: "ping" }], ["POST", `/computers/held/${id}/exec`, { argv: ["true"] }]]) {
      const answer = await server.api(method, path, body);
      assert.deepEqual([answer.status, answer.body.error?.code], [404, "not_found"], `${method} ${path}: ${JSON.stringify(answer.body)}`);
    }
  }
  const held = (await server.api("GET", `/runs/${plain.body.run_id}`)).body;
  assert.notEqual(held.computer?.held?.state, "released", "the held run of its own was not let go");
  assert.notEqual(held.status, "cancelled");
  assert.deepEqual((await server.api("GET", "/computers/held")).body.computers, [], "neither is listed");
  await server.api("POST", `/runs/${plain.body.run_id}/cancel`);
});

test("POST /computers/held refuses a body not right by field, and a refusal of the run's create as POST /runs gave it, with no run made", async (t) => {
  const { server } = await heldServer(t);
  for (const [body, field] of [[{}, "kind"], [{ kind: "browser" }, "kind"], [{ kind: "desktop", hold_minutes: 0 }, "hold_minutes"], [{ kind: "desktop", needs: { gpu: { type: "H100" } } }, "needs.gpu"], [{ kind: "desktop", needs: { cpu: 2 } }, "needs.cpu"], [{ kind: "desktop", wait: "no" }, "wait"], [{ kind: "desktop", extra: 1 }, "extra"]]) {
    const refused = await server.api("POST", "/computers/held", body);
    assert.deepEqual([refused.status, refused.body.error.fields?.some((one) => one.field === field)], [422, true], `${JSON.stringify(body)}: ${JSON.stringify(refused.body)}`);
  }
  const capped = await server.api("POST", "/computers/held", { kind: "desktop", max_cost_usd: -1 });
  assert.deepEqual([capped.status, capped.body.error.fields[0].field], [422, "max_cost_usd"], JSON.stringify(capped.body));
  assert.equal((await runsLabelled(server)).length, 0, "no run was made");
});

// ---- The walk, over a fake of the routes it calls ----

const answer = (status, body) => ({ status, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
const merged = (base, read) => ({ ...base, ...read, computer: { ...base.computer, ...read.computer, held: { ...base.computer.held, ...read.computer?.held } } });

/** The routes the held routes call, faked: GET /computers says each of `ready` is ready for `kind`; POST /runs makes the
 *  run its body names (409 run_exists for one made), under its key, and reads one back with AgentRun-Replay-Only; each
 *  run reads `script[provider]` in turn (its last repeated) over what its create set (labels, computer, minutes, cap);
 *  a cancel ends it. `fail(request, runs)`: an answer of its own for a call, else none. */
function fakeRoutes({ script = {}, kind = "desktop", ready = ["faux-desktop", "faux-dial"], providers = async () => fauxComputers().kinds.PROVIDERS, table = tableNow(), fail } = {}) {
  const calls = [];
  const bodies = [];
  const keys = [];
  const runs = new Map();
  const byKey = new Map();
  const call = async (request) => {
    const { method, path, body, headers = {} } = request;
    calls.push(`${method} ${path}`);
    const own = fail?.(request, runs);
    if (own) return own;
    if (path === "/computers") return answer(200, { kinds: [{ kind, providers: ready.map((id) => ({ id, ready: true, runs_refused: null })) }] });
    if (method === "POST" && path === "/runs") {
      const key = headers["idempotency-key"];
      if (key !== undefined) keys.push(key);
      if (headers["agentrun-replay-only"]) return byKey.has(key) ? answer(200, { run_id: byKey.get(key) }) : answer(404, { error: { code: "not_found", message: "no run under this key" } });
      if (runs.has(body.run_id)) return answer(409, { error: { code: "run_exists", message: "a run has this id" } });
      bodies.push(body);
      // A run made with no agent only where the call says so (in-process.ts AGENTLESS), as POST /runs makes it.
      runs.set(body.run_id, { body, created: Date.now(), reads: 0, cancelled: false, agentless: request.agentless === true });
      if (key !== undefined) byKey.set(key, body.run_id);
      return answer(202, { run_id: body.run_id });
    }
    const [, runId, rest] = path.match(/^\/runs\/([^/]+)(.*)$/);
    const run = runs.get(runId);
    if (!run) return answer(404, { error: { code: "not_found", message: `no run ${runId}` } });
    if (rest === "/cancel") return (run.cancelled = true), answer(200, {});
    if (rest === "/computer/release") return answer(200, { held: { state: "released" } });
    const { computer: setting } = run.body.definition;
    const base = { run_id: runId, created_at: new Date(run.created).toISOString(), labels: run.body.labels, cost: { cap_usd: run.body.max_cost_usd ?? null }, computer: { ...setting, held: { minutes: run.body.hold_minutes ?? 30, ...(run.agentless ? { agent: false } : {}) } } };
    if (run.cancelled) return answer(200, merged(base, { status: "cancelled", computer: { held: { state: "released" } } }));
    const reads = script[setting.provider];
    return answer(200, merged(base, reads[Math.min(run.reads++, reads.length - 1)]));
  };
  const deps = (timing) => ({ providers, ready: async () => ({ ok: true }), table, now: () => new Date(), timing });
  const route = (name, request = {}, timing = { pollMs: 5, startMs: 1_000 }) => heldComputersRoute(name, call, deps(timing), { query: new URLSearchParams(), ...request });
  return { calls, bodies, keys, runs, call, route };
}

const STARTING = { status: "queued", computer: { held: { state: "starting" } } };
const UP = { status: "queued", computer: { held: { state: "waiting", until: "2026-12-06T01:00:00.000Z" } } };
const FAILED = { status: "failed", error: { code: "run_failed", message: "Faux dial could not start a desktop computer" }, computer: { held: { state: "released" } } };
const refusedWith = (code) => (error) => (assert.equal(error.code, code, `${error.code}: ${error.message}`), true);

test("the walk: a provider whose computer is not up in time has its run cancelled, read until it ended, and the next is made", async () => {
  const routes = fakeRoutes({ script: { "faux-dial": [STARTING], "faux-desktop": [STARTING, UP] } });
  const got = await routes.route("startHeldComputer", { body: { kind: "desktop" } }, { pollMs: 5, startMs: 60 });
  assert.equal(got.status, 201, JSON.stringify(got.body));
  assert.equal(got.body.provider, "faux-desktop");
  assert.deepEqual(got.body.tried.map((one) => [one.provider, one.outcome, one.left ?? null]), [["faux-dial", "its computer was not up within 0.06 s", "nothing"], ["faux-desktop", "up", null]]);
  const [first, second] = routes.bodies.map((one) => one.run_id);
  assert.equal(second, attemptId(first, 1));
  assert.ok(routes.calls.includes(`POST /runs/${first}/cancel`), "the first run was cancelled");
  assert.ok(!routes.calls.includes(`POST /runs/${first}/computer/release`), "a hold still starting has no computer to release");
  assert.ok(!routes.calls.some((one) => one.startsWith(`POST /runs/${second}/`)), "the second is left held");
  assert.deepEqual(routes.bodies[1].labels, routes.bodies[0].labels, "every attempt carries the walk");
  assert.deepEqual([...routes.runs.values()].map((one) => one.agentless), [true, true], "every attempt is made with no agent");
});

test("the walk: a start that fails for any reason before the computer is up tries the next; when every pick failed, computer_unavailable names each", async () => {
  const routes = fakeRoutes({ script: { "faux-dial": [FAILED], "faux-desktop": [FAILED] } });
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "desktop" } }), (error) => {
    assert.equal(error.code, "computer_unavailable");
    assert.deepEqual(error.extra.details.tried.map((one) => [one.provider, one.code, one.left]), [["faux-dial", "run_failed", "nothing"], ["faux-desktop", "run_failed", "nothing"]]);
    assert.match(error.message, /faux-dial \(run_failed: Faux dial could not start/);
    return true;
  });
  assert.ok(!routes.calls.some((one) => one.endsWith("/cancel")), "a run already ended is not cancelled");
});

test("the walk: a let-go run whose end is not seen stops it: no other provider is tried, and computer_cleanup_unconfirmed names the run", async () => {
  const routes = fakeRoutes({
    script: { "faux-dial": [STARTING], "faux-desktop": [UP] },
    // Once cancelled, the first run's reads fail: the cleanup never sees it end.
    fail: ({ method, path }, runs) => (method === "GET" && runs.get(path.slice("/runs/".length))?.cancelled ? answer(503, { error: { code: "unavailable", message: "the store is not answering" } }) : undefined),
  });
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "desktop" } }, { pollMs: 5, startMs: 20 }), (error) => {
    assert.equal(error.code, "computer_cleanup_unconfirmed", error.message);
    assert.equal(error.extra.details.id, routes.bodies[0].run_id);
    assert.deepEqual(error.extra.details.tried.map((one) => [one.provider, one.left]), [["faux-dial", "the store is not answering"]]);
    return true;
  });
  assert.equal(routes.calls.filter((one) => one === "POST /runs").length, 1, `one run made, no other provider tried: ${JSON.stringify(routes.calls)}`);
});

test("GET /computers/providers with needs: only the providers that give them are picks, each other one skipped saying why; each pick says what it offers", async () => {
  const routes = fakeRoutes({ kind: "sandbox", ready: ["daytona", "e2b", "modal"], providers: async () => PROVIDERS, table: [] });
  const ask = async (query) => (await routes.route("listComputerProviders", { query: new URLSearchParams(query) })).body;
  const plain = await ask({ kind: "sandbox" });
  const offers = Object.fromEntries(plain.picks.map((one) => [one.provider, { isolation: one.isolation, gpu: one.gpu, images: one.images }]));
  assert.deepEqual(offers.modal.isolation, "vm");
  assert.equal(offers.modal.gpu.max, 8);
  assert.ok(offers.modal.gpu.types.includes("A100-80GB") && offers.modal.gpu.types.includes("H100"), JSON.stringify(offers.modal));
  assert.equal(offers.modal.gpu.isolation, "gvisor", "a GPU computer's own isolation");
  assert.deepEqual(offers.daytona.gpu, { types: ["H100"], max: 1, images: ["daytona-gpu", "default"] });
  assert.deepEqual([offers.daytona.isolation, offers.e2b.isolation, offers.e2b.gpu, offers.e2b.images], ["container", "microvm", null, []]);

  const h100 = await ask({ kind: "sandbox", gpu_type: "H100", gpu_count: "2" });
  assert.deepEqual(h100.picks.map((one) => [one.provider, one.isolation]), [["modal", "gvisor"]], "Modal's GPU computer is gVisor's");
  const why = Object.fromEntries(h100.skipped.map((one) => [one.provider, one.reason]));
  assert.match(why.daytona, /^Daytona: gpu.count 2 is not a whole number from 1 to 1/);
  assert.match(why.e2b, /^E2B: this provider offers no GPU/);

  const vm = await ask({ kind: "sandbox", isolation: "vm" });
  assert.deepEqual(vm.picks.map((one) => one.provider), ["e2b", "modal"], "a microVM meets vm");
  assert.equal(vm.skipped.find((one) => one.provider === "daytona").reason, "Daytona: its sandbox is isolated by container, less than vm");
});

test("a provider is ready for a held computer by deps.ready (one that mounts no run folder), not Settings' ready (an agent's run's): a vendor's sandbox Settings calls unready for the folder is a pick; one deps.ready refuses is skipped in its words; runs_refused still skips", async () => {
  const asked = [];
  const ready = async ({ kind, provider }) => (asked.push(`${kind}/${provider}`), provider === "daytona" ? { refused: "Daytona needs its key DAYTONA_API_KEY saved: add it in Settings → Computers." } : { ok: true });
  const view = { kinds: [{ kind: "sandbox", providers: [
    { id: "modal", ready: false, why: "Modal can't mount this server's run folders (they are on its own disk)", runs_refused: null },
    { id: "daytona", ready: false, why: "Daytona can't mount this server's run folders (they are on its own disk)", runs_refused: null },
    { id: "e2b", ready: true, runs_refused: "E2B's machines dial this server, and no runner here reaches it" },
  ] }] };
  const call = async ({ method, path }) => (assert.equal(`${method} ${path}`, "GET /computers"), answer(200, view));
  const got = (await heldComputersRoute("listComputerProviders", call, { providers: async () => PROVIDERS, ready, table: [], now: () => new Date() }, { query: new URLSearchParams({ kind: "sandbox" }) })).body;
  assert.deepEqual(got.picks.map((one) => [one.provider, one.unmeasured, one.measured_from]), [["modal", true, null]], `a pick with no row is offered, unmeasured: ${JSON.stringify(got)}`);
  const why = Object.fromEntries(got.skipped.map((one) => [one.provider, one.reason]));
  assert.equal(why.daytona, "Daytona needs its key DAYTONA_API_KEY saved: add it in Settings → Computers.");
  assert.equal(why.e2b, "E2B's machines dial this server, and no runner here reaches it");
  assert.equal(why.docker, "this server does not offer it for a sandbox computer", "a provider the view does not list");
  assert.ok(!asked.includes("sandbox/e2b") && !asked.includes("sandbox/docker"), `a provider the view refuses or does not list is not asked: ${asked}`);
});

test("POST /computers/held with needs: they pick the provider, go into the run's computer setting, and the answer says what the run reads it got; a named provider that can't is refused in words, no run made", async () => {
  const routes = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["daytona", "e2b", "modal"], providers: async () => PROVIDERS, table: [] });
  const got = (await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { gpu: { type: "H100", count: 2 } } } })).body;
  assert.equal(got.provider, "modal", JSON.stringify(got));
  assert.deepEqual([got.gpu, got.image], [{ type: "H100", count: 2 }, null], "as GET /runs/{id} reads them");
  assert.deepEqual(routes.bodies[0].definition.computer, { kind: "sandbox", provider: "modal", gpu: { type: "H100", count: 2 } });
  assert.match(routes.bodies[0].external.id, /^sandbox-modal-[0-9a-f]{12}$/, "an agent of its own for each computer setting");
  assert.equal(routes.calls.filter((one) => one === "POST /runs").length, 1, "Daytona (one GPU) and E2B (none) were never tried");

  const plain = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  await plain.route("startHeldComputer", { body: { kind: "sandbox" } });
  assert.deepEqual([plain.bodies[0].external.id, plain.bodies[0].definition.computer], ["sandbox-modal", { kind: "sandbox", provider: "modal" }], "no needs: the agent as before");

  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { gpu: { type: "H100", count: 1 }, isolation: "vm" } } }), (error) => {
    assert.equal(error.code, "computer_unavailable");
    assert.equal(error.message, "no provider can give a sandbox computer with 1 H100, isolated by vm or more here");
    assert.deepEqual(error.extra.details.skipped.filter((one) => ["daytona", "e2b", "modal"].includes(one.provider)).map((one) => one.reason).sort(), ["Daytona: its sandbox with GPUs is isolated by container, less than vm", "E2B: this provider offers no GPU: ask a provider that declares one (capabilities().gpu) for a GPU computer", "Modal: its sandbox with GPUs is isolated by gvisor, less than vm"]);
    return true;
  });
  const before = routes.calls.length;
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "e2b", needs: { gpu: { type: "H100", count: 1 } } } }), (error) => {
    assert.equal(error.code, "computer_unavailable");
    assert.match(error.message, /^e2b can't give a sandbox computer with 1 H100: E2B: this provider offers no GPU/);
    return true;
  });
  assert.deepEqual(routes.calls.slice(before), [], "nothing was called: no run made");
});

/** The computer package's providers as a server has them with E2B's template and Daytona's snapshot named (registryHere,
 *  the reader a run's start resolves its setting with). */
const NAMED_IMAGES = { AGENTRUN_E2B_TEMPLATE: "my-template", AGENTRUN_DAYTONA_SNAPSHOT: "my-snapshot" };
const namedHere = async () => (await registryHere({ PROVIDERS }, async (name) => NAMED_IMAGES[name])).PROVIDERS;

test("an image the operator names here (E2B's template, Daytona's snapshot) is offered first, routed by and started, as a run's start takes it", async () => {
  const routes = fakeRoutes({ script: { e2b: [UP], daytona: [UP] }, kind: "sandbox", ready: ["daytona", "e2b", "modal"], providers: namedHere, table: [] });
  const ask = async (query) => (await routes.route("listComputerProviders", { query: new URLSearchParams(query) })).body;
  const plain = await ask({ kind: "sandbox" });
  const images = Object.fromEntries(plain.picks.map((one) => [one.provider, one.images]));
  assert.deepEqual([images.e2b, images.daytona, images.modal], [["my-template"], ["my-snapshot"], []], JSON.stringify(images));
  assert.deepEqual(plain.picks.find((one) => one.provider === "daytona").gpu.images, ["daytona-gpu", "default"], "the images its GPU computers start from");
  const template = await ask({ kind: "sandbox", image: "my-template" });
  assert.deepEqual(template.picks.map((one) => [one.provider, one.isolation, one.images]), [["e2b", "microvm", ["my-template"]]], JSON.stringify(template));
  assert.equal(template.skipped.find((one) => one.provider === "daytona").reason, 'Daytona has no sandbox image "my-template": its sandbox images are my-snapshot');
  assert.deepEqual((await ask({ kind: "sandbox", image: "my-snapshot" })).picks.map((one) => one.provider), ["daytona"]);

  const named = (await routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "e2b", needs: { image: "my-template" } } })).body;
  assert.deepEqual([named.provider, named.image, named.why], ["e2b", "my-template", "named"], JSON.stringify(named));
  assert.deepEqual(routes.bodies[0].definition.computer, { kind: "sandbox", provider: "e2b", image: "my-template" }, "the run's setting names it, as an agent's may");
  const auto = (await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { image: "my-snapshot" } } })).body;
  assert.deepEqual([auto.provider, auto.image, auto.gpu], ["daytona", "my-snapshot", null], "the snapshot selects the default configuration");

  // Daytona's GPU computers start from its GPU snapshot or its default alone (its check()), and every Daytona computer
  // here starts from the operator's snapshot: an H100 from it, or from no image named, is no Daytona's.
  const made = routes.bodies.length;
  const h100 = { type: "H100", count: 1 };
  const alone = 'Daytona: a GPU computer here starts from daytona-gpu or default alone, not "my-snapshot"';
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { image: "my-snapshot", gpu: h100 } } }), (error) => {
    assert.equal(error.code, "computer_unavailable");
    assert.equal(error.extra.details.skipped.find((one) => one.provider === "daytona").reason, alone);
    return true;
  });
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "daytona", needs: { gpu: h100 } } }), (error) => {
    assert.equal(error.code, "computer_unavailable");
    assert.equal(error.message, `daytona can't give a sandbox computer with 1 H100: ${alone}`);
    return true;
  });
  assert.equal(routes.bodies.length, made, "no run made for either");
  assert.deepEqual((await ask({ kind: "sandbox", gpu_type: "H100", gpu_count: "1" })).picks.map((one) => one.provider), ["modal"]);

  // On the descriptors alone, neither is an image of theirs: the raw view refused what a run here takes.
  const raw = fakeRoutes({ script: { e2b: [UP] }, kind: "sandbox", ready: ["daytona", "e2b", "modal"], providers: async () => PROVIDERS, table: [] });
  const refused = (await raw.route("listComputerProviders", { query: new URLSearchParams({ kind: "sandbox", image: "my-template" }) })).body;
  assert.deepEqual(refused.picks, []);
  assert.match(refused.skipped.find((one) => one.provider === "e2b").reason, /^E2B has no sandbox image "my-template"/);
  await assert.rejects(raw.route("startHeldComputer", { body: { kind: "sandbox", provider: "e2b", needs: { image: "my-template" } } }), refusedWith("computer_unavailable"));
  assert.deepEqual(raw.bodies, [], "no run made");
});

test("a run found under a start's key that is no walk's first (an ordinary job, a hold of another caller's, a labelled run that holds none, a later attempt, an agent's held run with a walk's labels) is refused, never released or cancelled; the keys are in a space no header can name", async () => {
  const held = { state: "waiting", until: "2026-12-06T01:00:00.000Z" };
  const reads = [
    { status: "running", computer: { kind: "desktop", provider: "faux-desktop" } },
    { status: "queued", computer: { kind: "desktop", provider: "faux-desktop", held } },
    { status: "running", labels: { "agentrun.mcp": "computer" }, computer: { kind: "desktop", provider: "faux-desktop" } },
    { status: "queued", labels: { "agentrun.mcp": "computer", [WALK.first]: "another-run" }, computer: { kind: "desktop", provider: "faux-desktop", held: { ...held, agent: false } } },
    // An agent's own held run (POST /runs with hold: true) carrying a walk's labels as its own: its hold has an agent.
    { status: "queued", labels: { "agentrun.mcp": "computer", [WALK.first]: "run-job" }, computer: { kind: "desktop", provider: "faux-desktop", held } },
  ];
  for (const read of reads) {
    const calls = [];
    const keys = [];
    const call = async ({ method, path, headers }) => {
      calls.push(`${method} ${path}`);
      if (method === "POST" && path === "/runs") return keys.push(headers["idempotency-key"]), answer(200, { run_id: "run-job" });
      return answer(200, { run_id: "run-job", ...read });
    };
    const deps = { providers: async () => fauxComputers().kinds.PROVIDERS, ready: async () => ({ ok: true }), table: tableNow(), now: () => new Date(), timing: { pollMs: 5, startMs: 60 } };
    await assert.rejects(heldComputersRoute("startHeldComputer", call, deps, { query: new URLSearchParams(), body: { kind: "desktop" }, key: "job" }), (error) => {
      assert.equal(error.code, "idempotency_mismatch");
      assert.match(error.message, /^the run under this key, run-job, is no computer a start holds, so it was left as it is/);
      return true;
    });
    assert.deepEqual(calls, ["POST /runs", "GET /runs/run-job"], `read, nothing else: ${JSON.stringify(read)}`);
    assert.deepEqual(keys, [`${KEY_SPACE}job`]);
  }
  assert.ok(KEY_SPACE.startsWith("\n") && KEY_SPACE.endsWith("\n"), "a line feed, which no HTTP header value carries");
});

test("only a start's first attempt is made under its key: a retry while the walk is on reads it and makes nothing, and a later attempt has its own id", async () => {
  const routes = fakeRoutes({ script: { "faux-dial": [FAILED], "faux-desktop": [STARTING, STARTING, UP] } });
  const started = await routes.route("startHeldComputer", { body: { kind: "desktop", wait: false }, key: "job-1" });
  assert.deepEqual([started.status, started.body.provider], [202, "faux-dial"], JSON.stringify(started.body));
  const retried = await routes.route("startHeldComputer", { body: { kind: "desktop", wait: false }, key: "job-1" });
  // The retry's step moved the walk on: faux-dial failed, so faux-desktop's attempt was made.
  assert.deepEqual([retried.status, retried.body.id, retried.body.provider, retried.headers["idempotent-replayed"]], [202, started.body.id, "faux-desktop", "true"], JSON.stringify(retried.body));
  const done = await routes.route("startHeldComputer", { body: { kind: "desktop" }, key: "job-1" });
  assert.deepEqual([done.status, done.body.why, done.body.id], [201, "replayed", attemptId(started.body.id, 1)], JSON.stringify(done.body));
  assert.equal(routes.bodies.length, 2, "two attempts, one each");
  assert.deepEqual(routes.keys, Array(4).fill(`${KEY_SPACE}job-1`), "a read-back before each start, and the first attempt's create: no other is keyed");
  assert.equal(routes.bodies[1].run_id, attemptId(started.body.id, 1));
  // Two readers stepping one walk at once make one run between them: the second create is 409 run_exists.
  assert.equal((await routes.call({ method: "POST", path: "/runs", body: routes.bodies[1] })).status, 409);
});

test("DELETE /computers/held/{id}: once the hold reads released, the run is read until it ended; a run not ended in time answers released with its status; a hold never released is computer_not_released", async () => {
  const label = { "agentrun.mcp": "computer" };
  const RELEASED = (status) => ({ status, labels: label, computer: { kind: "desktop", provider: "faux-desktop", held: { state: "released", agent: false } } });
  const WAITING = { status: "queued", labels: label, computer: { kind: "desktop", provider: "faux-desktop", held: { state: "waiting", agent: false } } };
  const releaseOf = (reads) => {
    const calls = [];
    let read = 0;
    const call = async ({ method, path }) => {
      calls.push(`${method} ${path}`);
      if (method === "POST" && path === "/runs/run-1/computer/release") return answer(200, { held: { state: "released" } });
      assert.equal(`${method} ${path}`, "GET /runs/run-1");
      return answer(200, { run_id: "run-1", ...reads[Math.min(read++, reads.length - 1)] });
    };
    return { calls, release: (timing) => heldComputersRoute("releaseHeldComputer", call, { providers: async () => [], ready: async () => ({ ok: true }), table: [], now: () => new Date(), timing }, { id: "run-1", query: new URLSearchParams() }) };
  };
  const ended = releaseOf([WAITING, RELEASED("queued"), RELEASED("queued"), RELEASED("cancelled")]);
  assert.deepEqual((await ended.release({ pollMs: 5 })).body, { id: "run-1", released: true, run_status: "cancelled" });
  assert.equal(ended.calls.filter((one) => one === "GET /runs/run-1").length, 4, "read once to find it, then until the run ended");
  const late = releaseOf([WAITING, RELEASED("queued")]);
  assert.deepEqual((await late.release({ pollMs: 5, releaseMs: 30 })).body, { id: "run-1", released: true, run_status: "queued" });
  await assert.rejects(releaseOf([WAITING]).release({ pollMs: 5, releaseMs: 30 }), refusedWith("computer_not_released"));
});

test("a conformance pass older than 14 days drops its provider", async (t) => {
  const old = new Date(Date.now() - 20 * DAY_MS).toISOString();
  const { server } = await heldServer(t, { table: tableNow().map((row) => (row.provider === "faux-dial" ? { ...row, conformancePassedAt: old } : row)) });
  const desktop = (await server.api("GET", "/computers/providers?kind=desktop")).body;
  assert.deepEqual(desktop.picks.map((one) => one.provider), ["faux-desktop"]);
  assert.match(desktop.skipped.find((one) => one.provider === "faux-dial").reason, /last passed conformance on .*more than 14/);
});
