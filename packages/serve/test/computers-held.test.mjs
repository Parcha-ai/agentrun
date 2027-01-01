// The held computers' routes (computers-held.ts): GET /v2/computers/providers, POST /v2/computers/held (the walk over
// the router's picks, its Idempotency-Key, `wait`), GET /v2/computers/held and /held/{id}, POST /held/{id}/call and
// DELETE /held/{id}.
//
// The served cases run on --faux's computers, claimed through the runner's seam (computers-held-fixture.mjs), so nothing
// is rented. The walk's edges (a computer not up in time, every pick failing, a let-go run whose end is not seen, needs,
// an operator's named images, a key that names another run, a release's reads) run over a fake of the routes the held
// routes call (its Dispatch): GET /computers, POST /runs (honoring run_id and the key), GET /runs/{id}, cancel and release.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { builtImageName, defineProvider, entryOf, PROVIDERS, ROUTE_TABLE } from "@parcha/agentrun-computer";
import { claimSeam, DAY_MS, heldServer, letGoSeen, memoryWalks, tableNow } from "./computers-held-fixture.mjs";
import { join } from "node:path";
import { scratch, serve, startRun, withEnv } from "./support.mjs";

const { attemptBody, attemptId, EXEC_KEEP_MS, HELD_CAP_WORDS, heldComputersRoute, KEY_SPACE, runOverIn, SIZE_FILE, sizeEnv, WALK } = await import("../dist/computers-held.js");
const { heldSizeEnv } = await import("../dist/computer-size.js");
const { uuidv7Ms } = await import("../dist/ids.js");
const { fauxComputers } = await import("../dist/faux-computers.js");
const { ApiError } = await import("../dist/errors.js");
const { registryHere } = await import("../dist/workspace/index.js");
const { imageKey, keepStartedImage, pinImage } = await import("../dist/image-builds.js");
const { workspaceHeldProviders, unavailableHere } = await import("../dist/workspace-held-providers.js");
const { inWorkspace, workspaceNow } = await import("../dist/workspace-scope.js");

/** An owner's tag as volume-owner.ts makes it, spelled out here: it is stable across servers, so a change to it fails here. */
const tagOf = (owner) => createHash("sha256").update(owner === null ? "agentrun-volume:server" : `agentrun-volume:workspace:${owner}`).digest("hex").slice(0, 12);
/** The registry row of `owner`'s volume `name` (computers-held.ts volumeKey), the server's own (null) by default. */
const volumeRow = (name, owner = null) => `computers.volume.${tagOf(owner)}.${name}`;
/** `owner`'s volume `name` at its provider (volume-owner.ts providerVolumeName), a short name's. */
const atProvider = (name, owner = null) => `ar-${tagOf(owner)}-${name}`;

const LABEL = "agentrun.mcp:computer";
/** A fake routes world's runner facts: no ends its runner kept, no computer interval (as --faux's computers have none). */
const NO_RUNNER_FACTS = { runnerEnds: async () => ({}), intervals: async () => [] };
const runsLabelled = async (server) => (await server.api("GET", `/runs?label=${LABEL}`)).body.runs;

test("a held Daytona type joins the setting identity and launches its pinned snapshot", () => {
  const make = (setting, runId) => attemptBody("sandbox", "daytona", setting, undefined, runId, {});
  const small = { type: "cpu-2x4", image: "snapshot-small" };
  const build = { type: "cpu-4x8", image: "snapshot-build" };
  const first = make(small, "first");
  const second = make(build, "second");

  assert.equal(make(small, "retry").external.id, first.external.id);
  assert.notEqual(first.external.id, second.external.id);
  assert.notEqual(first.external.id, make({ image: small.image }, "untyped").external.id);
  assert.deepEqual(first.definition.computer, { kind: "sandbox", provider: "daytona", image: small.image });
  assert.deepEqual(second.definition.computer, { kind: "sandbox", provider: "daytona", image: build.image });
  assert.equal(make({}, "default").external.id, "sandbox-daytona");
});

// ---- Over HTTP ----

test("the image a held computer started from stays readable for the day it reads ended: a start's sweep marks its row once the run is over and drops it a day after the mark", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T00:00:00Z") });
  const walks = memoryWalks();
  await keepStartedImage({ put: (key, value) => walks.putIfAbsent(key, value) }, "run-a", "snapshot-a");
  let over = false;
  const deps = { providers: async () => [], ready: async () => ({ ok: true }), table: [], now: () => new Date(), timing: { pollMs: 5, startMs: 60 }, walks, runOver: async () => over, ...NO_RUNNER_FACTS };
  // Each start sweeps first; with no provider here it is then refused, which this test does not read.
  const sweep = () => heldComputersRoute("startHeldComputer", async () => assert.fail("no run is made"), deps, { query: new URLSearchParams(), body: { kind: "desktop" } }).catch(() => undefined);
  const row = () => walks.get("computers.started-image.run-a");
  const HOUR = 60 * 60_000;
  t.mock.timers.tick(3 * HOUR);
  await sweep();
  assert.deepEqual(await row(), { id: "snapshot-a" }, "its computer is held: kept as it was");
  over = true;
  await sweep();
  assert.deepEqual(await row(), { id: "snapshot-a", over: Date.now() }, "its run is over: marked, kept");
  t.mock.timers.tick(23 * HOUR);
  await sweep();
  assert.equal((await row())?.id, "snapshot-a", "within the day the ended computer is read: kept");
  t.mock.timers.tick(2 * HOUR);
  await sweep();
  assert.equal(await row(), undefined, "a day after the mark: gone");
});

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
  // The tool's answer is the route's, but for the providers with no keys here: one unconfigured list in place of their rows.
  const asTool = (routed, unconfigured) => ({ ...routed, skipped: routed.skipped.filter((one) => !unconfigured.includes(one.provider)), unconfigured });
  const tooled = await mcp({ kind: "desktop" });
  assert.deepEqual(asTool(desktop.body, tooled.unconfigured), tooled, "the tool's answer is the route's");
  const cheap = await server.api("GET", "/computers/providers?kind=desktop&prefer=cheap");
  assert.deepEqual(cheap.body.picks.map((one) => one.provider), ["faux-desktop", "faux-dial"]);
  const cheapTool = await mcp({ kind: "desktop", prefer: "cheap" });
  assert.deepEqual(asTool(cheap.body, cheapTool.unconfigured), cheapTool);
  const every = await server.api("GET", "/computers/providers");
  assert.deepEqual(every.body.kinds.map((one) => one.kind), ["sandbox", "desktop", "phone"]);
  const everyTool = await mcp({});
  assert.deepEqual(everyTool.kinds[0].unconfigured, ["faux-sandbox"], "faux-sandbox has no key here");
  assert.deepEqual({ kinds: every.body.kinds.map((one, i) => asTool(one, everyTool.kinds[i].unconfigured)) }, everyTool);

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
  assert.deepEqual(seam.boxes.at(-1).calls.filter(([method]) => method === "exec.run").at(-1)?.[1], { argv: ["sh", "-c", "echo hi"], timeoutMs: 5_000 }, "an unsized computer's call goes as sent: no size env");
  const unknown = await server.api("POST", `/computers/held/${got.id}/call`, { method: "no.such" });
  assert.equal(unknown.status, 422, "a method the protocol does not have");

  const listed = await server.api("GET", "/computers/held");
  assert.deepEqual(listed.body.computers.map((one) => [one.id, one.provider, one.kind, one.state]), [[got.id, "faux-desktop", "desktop", "waiting"], [first, "faux-dial", "desktop", "ended"]], JSON.stringify(listed.body));
  const read = await server.api("GET", `/computers/held/${got.id}`);
  assert.deepEqual([read.status, read.body.id, read.body.provider, read.body.state, read.body.run_status], [200, got.id, "faux-desktop", "waiting", "queued"], JSON.stringify(read.body));
  const walk = await server.api("GET", `/computers/held/${first}`);
  assert.deepEqual([walk.status, walk.body.id, walk.body.tried.map((one) => one.provider)], [200, got.id, ["faux-dial", "faux-desktop"]], `the walk's id reads the computer it came up as: ${JSON.stringify(walk.body)}`);

  const released = await server.api("DELETE", `/computers/held/${got.id}`);
  assert.deepEqual([released.status, released.body], [200, { id: got.id, released: true, run_status: "cancelled", processes: [] }], JSON.stringify(released.body));
  // A released computer is listed for a day, ended, so a client that lost its id finds what ran.
  const after = (await server.api("GET", "/computers/held")).body.computers;
  assert.deepEqual(after.map((one) => [one.id, one.state, one.ended_by, one.until, one.gpu_seconds]), [[got.id, "ended", "release", null, 0], [first, "ended", "start_failed", null, 0]], JSON.stringify(after));
  const readAfter = (await server.api("GET", `/computers/held/${got.id}`)).body;
  assert.deepEqual([readAfter.state, readAfter.ended_by, readAfter.processes, readAfter.until], ["ended", "release", [], null], JSON.stringify(readAfter));
  assert.deepEqual((await server.api("DELETE", `/computers/held/${got.id}`)).body, { id: got.id, released: true, run_status: "cancelled", processes: [] }, "a second release answers released too");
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
  // No cap ends a held computer (its run has no agent, so no model request ever meets one): a cap asked is refused in
  // those words, never taken and left to not bite.
  for (const max_cost_usd of [2, -1]) {
    const capped = await server.api("POST", "/computers/held", { kind: "desktop", max_cost_usd });
    assert.deepEqual([capped.status, capped.body.error.fields[0].field, capped.body.error.fields[0].reason, capped.body.error.fields[0].message], [422, "max_cost_usd", "not_allowed", HELD_CAP_WORDS], JSON.stringify(capped.body));
  }
  assert.match(HELD_CAP_WORDS, /^A held computer takes no max_cost_usd: .*hold_minutes.*DELETE \/v2\/computers\/held\/\{id\}/);
  assert.equal((await runsLabelled(server)).length, 0, "no run was made");
});

// ---- The walk, over a fake of the routes it calls ----

const answer = (status, body) => ({ status, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
const merged = (base, read) => ({ ...base, ...read, computer: { ...base.computer, ...read.computer, held: { ...base.computer.held, ...read.computer?.held } } });

const walkRows = (routes) => [...routes.walks.rows.keys()].filter((key) => key.startsWith("computers.walk."));

/** The routes the held routes call, faked: GET /computers says each of `ready` is ready for `kind`; POST /runs makes the
 *  run its body names (409 run_exists for one made), under its key (the same body again replayed, another 409
 *  idempotency_mismatch), and reads one back with AgentRun-Replay-Only; each run reads `script[provider]` in turn (its
 *  last repeated) over what its create set (labels, computer, minutes, cap); a release of a hold let go already is 404,
 *  of one not up yet 409 computer_not_live, and a cancel ends it. `fail(request, runs)`: an answer of its own for a call (a promise of one
 *  too), else none; one that throws is a server gone mid-step. */
function fakeRoutes({ launchNetwork, startPhase, script = {}, kind = "desktop", ready = ["faux-desktop", "faux-dial"], providers = async () => fauxComputers().kinds.PROVIDERS, table = tableNow(), now = () => new Date(), fail, intervals, deleteVolume = async () => assert.fail("no volume is deleted") } = {}) {
  const calls = [];
  const bodies = [];
  const keys = [];
  const computerCalls = [];
  const runs = new Map();
  const byKey = new Map();
  const walks = memoryWalks();
  const readOf = (runId, run, step) => {
    const { computer: setting } = run.body.definition;
    const base = { run_id: runId, created_at: new Date(run.created).toISOString(), labels: run.body.labels, cost: { cap_usd: run.body.max_cost_usd ?? null }, computer: { ...setting, held: { minutes: run.body.hold_minutes ?? 30, ...(run.agentless ? { agent: false } : {}) } } };
    if (run.cancelled) return merged(base, { status: "cancelled", computer: { held: { state: "released" } } });
    const reads = script[setting.provider];
    const at =Math.min(step ? run.reads++ : Math.max(run.reads - 1, 0), reads.length - 1);
    return merged(base, reads[at]);
  };
  const call = async (request) => {
    const { method, path, body, headers = {} } = request;
    calls.push(`${method} ${path}`);
    const own = await fail?.(request, runs);
    if (own) return own;
    if (path === "/computers") return answer(200, { kinds: [{ kind, providers: ready.map((id) => ({ id, ready: true, runs_refused: null })) }] });
    if (method === "POST" && path === "/runs") {
      const key = headers["idempotency-key"];
      if (key !== undefined) keys.push(key);
      if (headers["agentrun-replay-only"]) return byKey.has(key) ? answer(200, { run_id: byKey.get(key).run_id }) : answer(404, { error: { code: "not_found", message: "no run under this key" } });
      if (key !== undefined && byKey.has(key)) {
        const had = byKey.get(key);
        return JSON.stringify(had.body) === JSON.stringify(body) ? answer(202, { run_id: had.run_id }) : answer(409, { error: { code: "idempotency_mismatch", message: "this Idempotency-Key was used with another body" } });
      }
      if (runs.has(body.run_id)) return answer(409, { error: { code: "run_exists", message: "a run has this id" } });
      bodies.push(body);
      // A run made with no agent only where the call says so (in-process.ts AGENTLESS), as POST /runs makes it.
      // Its owner, as the store's runs.workspace reads it: the workspace of the request that made it, else none.
      runs.set(body.run_id, { body, created: Date.now(), reads: 0, cancelled: false, agentless: request.agentless, owner: workspaceNow() ?? null });
      if (key !== undefined) byKey.set(key, { run_id: body.run_id, body });
      return answer(202, { run_id: body.run_id });
    }
    // GET /runs?scope=active: every run made, by its status now (a read carries its computer).
    if (method === "GET" && path === "/runs") return answer(200, { runs: [...runs].map(([runId, run]) => ({ run_id: runId, status: readOf(runId, run, false).status, created_at: new Date(run.created).toISOString() })), next_cursor: null });
    const [, runId, rest] = path.match(/^\/runs\/([^/]+)(.*)$/);
    const run = runs.get(runId);
    if (!run) return answer(404, { error: { code: "not_found", message: `no run ${runId}` } });
    if (rest === "/cancel") return (run.cancelled = true), answer(200, {});
    // A protocol call on the run's computer (computer-held-routes.ts callRunComputer): the computer's own answer.
    if (rest === "/computer/call") return computerCalls.push({ runId, ...body }), answer(200, { ok: true, value: { size: Buffer.from(body.params?.data ?? "", "base64").length } });
    if (rest === "/computer/release") {
      // As the route's own (computer-held-routes.ts): let go already, 404; not up yet, 409 computer_not_live.
      const read = readOf(runId, run, false);
      const state = read.computer.held.state;
      if (state === "released" || ["completed", "failed", "cancelled"].includes(read.status)) return answer(404, { error: { code: "not_found", message: `run ${runId}'s computer was already let go` } });
      return ["waiting", "started", "ended"].includes(state) ? ((run.cancelled = true), answer(200, { held: { state: "released" } })) : answer(409, { error: { code: "computer_not_live", message: `run ${runId}'s computer is not up yet` } });
    }
    return answer(200, readOf(runId, run, true));
  };
  // runOver: the store's own read, no caller's scope (the sweep's): over once its status is terminal.
  const runOver = async (runId) => (runs.has(runId) ? ["completed", "failed", "cancelled"].includes(readOf(runId, runs.get(runId), false).status) : undefined);
  const deps = (timing) => ({ launchNetwork, startPhase, providers, ready: async () => ({ ok: true }), table, now, timing, walks, deleteVolume, runOwner: async (runId) => runs.get(runId)?.owner, runOver, ...NO_RUNNER_FACTS, ...(intervals ? { intervals } : {}) });
  const route = (name, request = {}, timing = { pollMs: 5, startMs: 1_000 }) => heldComputersRoute(name, call, deps(timing), { query: new URLSearchParams(), ...request });
  return { calls, bodies, keys, runs, walks, call, route, computerCalls, deps };
}

const STARTING = { status: "queued", computer: { held: { state: "starting" } } };
const UP = { status: "queued", computer: { held: { state: "waiting", until: "2026-12-06T01:00:00.000Z" } } };
const FAILED = { status: "failed", error: { code: "run_failed", message: "Faux dial could not start a desktop computer" }, computer: { held: { state: "released" } } };
const refusedWith = (code) => (error) => (assert.equal(error.code, code, `${error.code}: ${error.message}`), true);

for (const [seconds, through, expected] of [[180, false, 240], [1800, false, 1800], [undefined, false, 360], [180, true, 240]]) {
  test(`a held phone with ${seconds ?? "the server default of 300"} seconds asks for ${expected} seconds through the ${through ? "server" : "runner"}`, async (t) => {
    const { stores } = await import("./runner-support.mjs");
    const { computerDepsFrom, localWorkspace } = await import("../dist/workspace/index.js");
    const { launchBody } = await import("../dist/run-launch.js");
    const { phoneCallsOf, writePhoneCalls } = await import("../dist/phone-calls.js");
    const { startLearningRelay } = await import("../dist/learning-judge.js");
    const { create } = await import("../../computer/dist/phone-harness.js");
    const { fakePhoneHarness, KEY, PHONED_JAR, stubPhoned } = await import("../../computer/test/fake-phone-harness.mjs");
    const provider = "phone-harness";
    const routes = fakeRoutes({ now: () => new Date(Date.now() - 30_000), kind: "phone", ready: [provider], providers: async () => PROVIDERS, table: [], script: { [provider]: [UP] } });
    const body = { kind: "phone", provider, ...(seconds === undefined ? {} : { limits: { max_seconds: seconds } }) };
    const started = await heldComputersRoute("startHeldComputer", routes.call, { ...routes.deps({}), maxSeconds: seconds ?? 300 }, { body, query: new URLSearchParams() });
    const id = started.body.id;
    const { agentless, body: attempt } = routes.runs.get(id);
    const { server, runners: [runner] } = await stores({ runners: 1, t });
    const sealKey = randomBytes(32);
    const fake = fakePhoneHarness({ startPhoned: () => stubPhoned({ answers: { "screen.shot": { size: 1, data: "AA==", eof: true } } }) });
    if (through) {
      const phone = phoneCallsOf({ store: server, keyOf: async () => KEY, sealKey, fetch: fake.fetch });
      await writePhoneCalls(server.settings, true);
      const relay = startLearningRelay({ settings: server.settings, phone, sealKey, pollMs: 10 });
      t.after(() => relay.close());
    }
    await server.agents.create({ id: "phone-agent", name: "Phone" }, { id: "phone-rev", kind: "agentic", body: attempt.definition });
    const hold = { minutes: 30, agent: false, cap: agentless.cap };
    await server.runs.create({ id, agentId: "phone-agent", revisionId: "phone-rev" }, { body: launchBody({ input: { content: "" }, title: "Phone", place: { mode: "runner" }, hold }) });
    const claim = await runner.claim(id, "runner", { leaseMs: 600_000 });
    const { computerForClaim, computerDeps } = computerDepsFrom({
      env: { PHONE_HARNESS_API_KEY: KEY }, store: runner, sealKey,
      load: async (_, options) => create({ ...options, fetch: through ? options.fetch : fake.fetch, adb: fake.adb, now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR }),
    });
    const answer = await computerForClaim({ runId: id, epoch: claim.epoch, revisionId: "phone-rev", claim }, runner,
      { ...computerDeps, mode: 1, sealKey, workspace: localWorkspace(await scratch(t)) });
    await answer.release();
    assert.deepEqual(fake.requests().filter(one => one.method === "POST" && one.path === "/sessions").map(one => one.body.timeout_seconds), [expected]);
  });
}

test("each pick gets its own start window, even past the usual walk deadline, and a timeout survives cancellation and replay", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const providers = async () => fauxComputers().kinds.PROVIDERS.map((entry) => entry.id === "faux-dial" ? { ...entry, startMs: 900_000 } : entry);
  const routes = fakeRoutes({
    providers, script: { "faux-dial": [{ ...STARTING, claim: null }], "faux-desktop": [{ ...STARTING, claim: {} }] },
    startPhase: async (id) => routes.runs.get(id).cancelled ? "Released" : "Preparing the desktop image",
  });
  const request = { body: { kind: "desktop", wait: false }, key: "slow-first" };
  const { id } = (await routes.route("startHeldComputer", request, {})).body;
  const read = () => routes.route("getHeldComputer", { id }, {});
  t.mock.timers.tick(899_999);
  assert.equal((await read()).body.provider, "faux-dial");
  assert.equal(routes.runs.get(id).cancelled, false);
  t.mock.timers.tick(1);
  assert.equal((await read()).body.provider, "faux-desktop");
  assert.equal(routes.runs.get(id).cancelled, true);
  t.mock.timers.tick(89_999);
  assert.equal((await read()).status, 202);
  t.mock.timers.tick(1);
  const timedOut = (error) => {
    assert.equal(error.code, "computer_unavailable");
    assert.match(error.message, /not up within 900 s; let go.*waiting for a runner claim/);
    assert.match(error.message, /not up within 90 s; let go.*Preparing the desktop image/);
    assert.doesNotMatch(error.message, /cancelled/);
    return true;
  };
  await assert.rejects(read(), timedOut);
  await assert.rejects(read(), timedOut);
  await assert.rejects(routes.route("startHeldComputer", request, {}), timedOut);
  assert.deepEqual([...routes.runs.values()].map((run) => run.cancelled), [true, true]);
  const list = () => routes.route("listHeldComputers");
  assert.deepEqual((await list()).body.computers.map((one) => [one.id, one.state, one.ended_by]),
    [...routes.runs.keys()].map((id) => [id, "ended", "start_timeout"]));
  t.mock.timers.tick(86_400_001);
  assert.deepEqual((await list()).body.computers, []);
});

test("a slow fallback has its own window but cannot outlive the caller's cap", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const providers = async () => fauxComputers().kinds.PROVIDERS.map((entry) => entry.id === "faux-desktop" ? { ...entry, startMs: 900_000 } : entry);
  const routes = fakeRoutes({ providers, script: { "faux-dial": [FAILED], "faux-desktop": [STARTING] } });
  const { id } = (await routes.route("startHeldComputer", { body: { kind: "desktop", wait: false, limits: { max_seconds: 500 } } }, {})).body;
  const read = () => routes.route("getHeldComputer", { id }, {});
  assert.equal((await read()).body.provider, "faux-desktop");
  t.mock.timers.tick(450_000);
  assert.equal((await read()).status, 202);
  t.mock.timers.tick(51_000);
  await assert.rejects(read(), /limits.max_seconds of 500 s/);
  assert.equal(routes.runs.get(attemptId(id, 1)).cancelled, true);
});

test("the walk: a provider whose computer is not up in time has its run cancelled, read until it ended, and the next is made", async () => {
  const routes = fakeRoutes({ script: { "faux-dial": [STARTING], "faux-desktop": [STARTING, UP] } });
  const got = await routes.route("startHeldComputer", { body: { kind: "desktop" } }, { pollMs: 5, startMs: 60 });
  assert.equal(got.status, 201, JSON.stringify(got.body));
  assert.equal(got.body.provider, "faux-desktop");
  assert.deepEqual(got.body.tried.map((one) => [one.provider, one.outcome, one.left ?? null]), [["faux-dial", "its computer was not up within 0.06 s; let go (waiting for the runner to report the computer up)", "nothing"], ["faux-desktop", "up", null]]);
  const [first, second] = routes.bodies.map((one) => one.run_id);
  assert.equal(second, attemptId(first, 1));
  assert.ok(routes.calls.includes(`POST /runs/${first}/cancel`), "the first run was cancelled");
  assert.ok(!routes.calls.includes(`POST /runs/${first}/computer/release`), "a hold still starting has no computer to release");
  assert.ok(!routes.calls.some((one) => one.startsWith(`POST /runs/${second}/`)), "the second is left held");
  assert.deepEqual(routes.bodies[1].labels, routes.bodies[0].labels, "every attempt carries the walk");
  const cap = { at: uuidv7Ms(first) + DAY_MS, seconds: 86_400 };
  assert.deepEqual([...routes.runs.values()].map((one) => one.agentless), [{ cap }, { cap }], "the default deadline covers every attempt");
});

test("the walk: a start whose limits.max_seconds pass before its computer is up is over there: the attempt on its way is let go, no next provider is made, and the refusal says ended_by expired", async () => {
  // The first provider's computer never comes up, well within the start's own startMs: only the cap ends the walk.
  const routes = fakeRoutes({ script: { "faux-dial": [STARTING], "faux-desktop": [UP] } });
  const started = Date.now();
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "desktop", limits: { max_seconds: 1 } } }, { pollMs: 20, startMs: 60_000 }), (error) => {
    assert.equal(error.code, "computer_unavailable", error.message);
    assert.equal(error.extra.details.ended_by, "expired", JSON.stringify(error.extra.details));
    assert.match(error.message, /limits\.max_seconds of 1 s passed before it came up/);
    return true;
  });
  assert.ok(Date.now() - started < 10_000, "over at the cap, not at the walk's deadline");
  assert.equal(routes.bodies.length, 1, "no next provider made past the cap");
  assert.equal((await routes.route("listHeldComputers")).body.computers[0]?.ended_by, "expired");
  assert.ok(routes.calls.includes(`POST /runs/${routes.bodies[0].run_id}/cancel`), "the attempt on its way let go");
});

test("the walk: an attempt whose provider made a computer it never connected to (an interval, no hold up) failed its start: a GET of a 202's id tries the next provider, never reads it ended", async () => {
  // Every attempt's computer has an interval: made, whatever came of its connect.
  const routes = fakeRoutes({ script: { "faux-dial": [FAILED], "faux-desktop": [UP] }, intervals: async () => [{ startedAt: Date.now() - 5_000, endedAt: Date.now() - 1_000, gpuCount: null }] });
  const started = await routes.route("startHeldComputer", { body: { kind: "desktop", wait: false } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  let got;
  for (let i = 0; i < 20 && (got = await routes.route("getHeldComputer", { id: started.body.id })).status === 202; i++);
  assert.deepEqual([got.status, got.body.state, got.body.provider], [200, "waiting", "faux-desktop"], JSON.stringify(got.body));
  assert.equal(routes.bodies.length, 2, "the next provider was made");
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
  // Each says whether it takes the caller's own images and builds one from a spec (needs.image {from, build, env}).
  const own = Object.fromEntries(plain.picks.map((one) => [one.provider, one.own_images?.builds]));
  assert.deepEqual(own, { daytona: true, e2b: true, modal: true });
  assert.match(plain.picks.find((one) => one.provider === "modal").own_images.names, /python:3\.12-slim/);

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

// ---- A sandbox's size ----

const fieldsOf = (error) => error.extra.fields.map((one) => [one.field, one.reason]);

test("GET /computers/providers shows each pick's sizes (range, named sizes, GPUs with what comes with them) and, with a size asked, only the providers whose sizes hold it, each pick the size it gets; a size not right is 422", async () => {
  const routes = fakeRoutes({ kind: "sandbox", ready: ["daytona", "e2b", "modal"], providers: async () => PROVIDERS, table: [] });
  const ask = async (query) => (await routes.route("listComputerProviders", { query: new URLSearchParams(query) })).body;
  const plain = Object.fromEntries((await ask({ kind: "sandbox" })).picks.map((one) => [one.provider, one]));
  assert.deepEqual(plain.modal.sizes.range, { cpus: { least: 0.25, most: 128, whole: false }, memory_gb: { least: 0.125, most: 336, whole: false } });
  assert.deepEqual(plain.modal.sizes.gpus.find((one) => one.type === "T4"), { type: "T4", max: 8, per_gpu: null }, "Modal's GPU computer: its CPUs and memory the range's");
  assert.deepEqual(plain.daytona.sizes.gpus, [{ type: "H100", max: 1, per_gpu: { cpus: 16, memory_gb: 100, disk_gb: 400 } }]);
  assert.deepEqual(plain.daytona.sizes.types.map((one) => [one.name, one.via, one.cpus, one.memory_gb]), [["daytona-small", "configuration", 1, 1], ["daytona-medium", "configuration", 2, 4], ["daytona-large", "configuration", 4, 8], ["default", "default", 1, 1]]);
  assert.deepEqual(plain.daytona.images, [], "a sized exact type is a size, said under sizes alone: its pinned snapshot is no image to choose");
  assert.deepEqual(plain.e2b.sizes, { range: null, types: [], gpus: [], unsized: "an E2B sandbox has the size its template was built with, and its create takes no other" });
  assert.deepEqual([plain.modal.size, plain.e2b.size, plain.daytona.size], [{ via: "default", name: "default", cpus: 2, memory_gb: 4 }, null, { via: "default", name: "default", cpus: 1, memory_gb: 1 }], "none asked: the provider's own, where it is known");

  const big = await ask({ kind: "sandbox", cpus: "8", memory_gb: "16" });
  assert.deepEqual(big.picks.map((one) => [one.provider, one.size]), [["modal", { via: "range", cpus: 8, memory_gb: 16 }]]);
  const why = Object.fromEntries(big.skipped.map((one) => [one.provider, one.reason]));
  assert.equal(why.e2b, "E2B gives each computer the size it makes: an E2B sandbox has the size its template was built with, and its create takes no other");
  assert.match(why.daytona, /^Daytona gives no computer of 8 CPUs with 16 GB or more: its sizes are daytona-small \(1 CPUs, 1 GB, 3 GB disk\); daytona-medium/);
  const imaged = await ask({ kind: "sandbox", image: "daytona-medium" });
  assert.deepEqual(imaged.picks.find((one) => one.provider === "daytona")?.size, { via: "configuration", name: "daytona-medium", cpus: 2, memory_gb: 4, disk_gb: 8 }, "no size asked: the size its image's exact type has");
  const two = await ask({ kind: "sandbox", cpus: "2" });
  assert.deepEqual(two.picks.find((one) => one.provider === "daytona").size, { via: "configuration", name: "daytona-medium", cpus: 2, memory_gb: 4, disk_gb: 8 }, "the smallest of Daytona's sized snapshots that holds it");
  const gpu = await ask({ kind: "sandbox", gpu_type: "H100", gpu_count: "1", cpus: "8" });
  assert.deepEqual(Object.fromEntries(gpu.picks.map((one) => [one.provider, one.size])), { daytona: { via: "default", name: "1xH100", cpus: 16, memory_gb: 100, disk_gb: 400 }, modal: { via: "range", cpus: 8 } });
  const desks = fakeRoutes({ kind: "desktop", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const desktopAsk = (await desks.route("listComputerProviders", { query: new URLSearchParams({ kind: "desktop", cpus: "4", memory_gb: "8" }) })).body;
  const desktop = Object.fromEntries(desktopAsk.picks.map((one) => [one.provider, one]));
  assert.deepEqual([desktop.modal?.size, desktop.modal?.sizes.range.cpus.most], [{ via: "range", cpus: 4, memory_gb: 8 }, 128], "a desktop is sized from its own catalog");

  for (const [query, field, reason] of [
    [{ kind: "sandbox", size: "2c-4g", cpus: "2" }, "size", "not_allowed"],
    [{ kind: "sandbox", cpus: "lots" }, "cpus", "wrong_type"],
    [{ kind: "sandbox", memory_gb: "0" }, "memory_gb", "wrong_type"],
    [{ kind: "phone", cpus: "2" }, "cpus", "not_allowed"],
    [{ kind: "phone", size: "small" }, "size", "not_allowed"],
  ]) {
    await assert.rejects(ask(query), (error) => (assert.equal(error.code, "input_invalid"), assert.deepEqual(fieldsOf(error), [[field, reason]], JSON.stringify(query)), true));
  }
});

test("POST /computers/held with a size: the router picks a provider that holds it, the run's computer setting asks its create for it, and the answer and the list say what it got; a named provider whose sizes can't is refused in words, no run made", async () => {
  const routes = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["daytona", "e2b", "modal"], providers: async () => PROVIDERS, table: [] });
  const got = (await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { cpus: 8, memory_gb: 16 } } })).body;
  assert.deepEqual([got.provider, got.size], ["modal", { via: "range", cpus: 8, memory_gb: 16 }], JSON.stringify(got));
  assert.deepEqual(routes.bodies[0].definition.computer, { kind: "sandbox", provider: "modal", cpus: 8, memory_mb: 16384 });
  assert.match(routes.bodies[0].external.id, /^sandbox-modal-[0-9a-f]{12}$/, "an agent of its own for each size");
  assert.equal(routes.bodies[0].labels[WALK.size], '{"cpus":8,"memory_gb":16}');
  const read = (await routes.route("getHeldComputer", { id: got.id })).body;
  assert.deepEqual([read.provider, read.size], ["modal", { via: "range", cpus: 8, memory_gb: 16 }], "its read says it too");

  const t4 = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["daytona", "e2b", "modal"], providers: async () => PROVIDERS, table: [] });
  await t4.route("startHeldComputer", { body: { kind: "sandbox", needs: { gpu: { type: "T4", count: 1 }, cpus: 4, memory_gb: 16 } } });
  assert.deepEqual(t4.bodies[0].definition.computer, { kind: "sandbox", provider: "modal", gpu: { type: "T4", count: 1 }, cpus: 4, memory_mb: 16384 }, "a GPU and a size together");

  const before = routes.calls.length;
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "daytona", needs: { cpus: 8 } } }), (error) => {
    assert.equal(error.code, "computer_unavailable");
    assert.equal(error.message, "daytona can't give a sandbox computer, at least 8 CPUs: Daytona gives no computer of 8 CPUs or more: its sizes are daytona-small (1 CPUs, 1 GB, 3 GB disk); daytona-medium (2 CPUs, 4 GB, 8 GB disk); daytona-large (4 CPUs, 8 GB, 10 GB disk); default (1 CPUs, 1 GB)");
    return true;
  });
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "daytona", needs: { size: "cpu-4x8" } } }), (error) => (assert.match(error.message, /^daytona can't give a sandbox computer, size cpu-4x8: Daytona has no size "cpu-4x8": its sizes are daytona-small/), true));
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "e2b", needs: { cpus: 1 } } }), (error) => (assert.match(error.message, /^e2b can't give a sandbox computer, at least 1 CPUs: E2B gives each computer the size it makes: an E2B sandbox has the size its template/), true));
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "phone", needs: { cpus: 2 } } }), (error) => (assert.deepEqual(fieldsOf(error), [["needs.cpus", "not_allowed"]]), true));
  assert.deepEqual(routes.calls.slice(before), [], "nothing was called: no run made");

  const daytona = fakeRoutes({ script: { daytona: [UP] }, kind: "sandbox", ready: ["daytona"], providers: async () => PROVIDERS, table: [] });
  const medium = (await daytona.route("startHeldComputer", { body: { kind: "sandbox", needs: { size: "daytona-medium" } } })).body;
  assert.deepEqual(daytona.bodies[0].definition.computer, { kind: "sandbox", provider: "daytona", image: "daytona-medium" }, "an exact type's size: its pinned snapshot, no CPUs sent");
  assert.deepEqual(medium.size, { via: "configuration", name: "daytona-medium", cpus: 2, memory_gb: 4, disk_gb: 8 });
  assert.deepEqual(medium.image, { ref: "daytona-medium", id: "daytona-medium" }, "the size selected its pinned snapshot");
  assert.deepEqual((await daytona.route("getHeldComputer", { id: medium.id })).body.image, medium.image);
  const byImage = fakeRoutes({ script: { daytona: [UP] }, kind: "sandbox", ready: ["daytona"], providers: async () => PROVIDERS, table: [] });
  const started = (await byImage.route("startHeldComputer", { body: { kind: "sandbox", needs: { image: "daytona-medium" } } })).body;
  assert.deepEqual(started.size, { via: "configuration", name: "daytona-medium", cpus: 2, memory_gb: 4, disk_gb: 8 }, "its image's exact type: that type's size, not the provider's default");
  assert.deepEqual(started.image, { ref: "daytona-medium", id: "daytona-medium" }, "an image asked: that image");
  assert.deepEqual((await byImage.route("getHeldComputer", { id: started.id })).body.image, { ref: "daytona-medium", id: "daytona-medium" });

  const desk = fakeRoutes({ script: { modal: [UP] }, kind: "desktop", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const sized = (await desk.route("startHeldComputer", { body: { kind: "desktop", needs: { cpus: 4, memory_gb: 8 } } })).body;
  assert.deepEqual(desk.bodies[0].definition.computer, { kind: "desktop", provider: "modal", cpus: 4, memory_mb: 8192 }, "a desktop's size, asked of its create");
  assert.deepEqual(sized.size, { via: "range", cpus: 4, memory_gb: 8 });
});

test("a sized computer's start writes the size it got to SIZE_FILE on it, once its start answers it up (the answer's size_file); an unsized one has no file; a write the computer refuses leaves the computer up, size_file null", async () => {
  const routes = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const got = await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { cpus: 8, memory_gb: 16 } } });
  assert.equal(got.status, 201, JSON.stringify(got.body));
  assert.equal(got.body.size_file, SIZE_FILE);
  // In the computer's home, which its programs' user owns: /etc is root's, and computerd's calls run as agentrun-tool
  // (live 12-08 on Modal and Daytona: mkdir /etc/agentrun: permission denied).
  assert.equal(SIZE_FILE, "/work/.agentrun/size");
  assert.equal(routes.computerCalls.length, 1, JSON.stringify(routes.computerCalls));
  const [write] = routes.computerCalls;
  assert.deepEqual([write.runId, write.method, write.params.path, write.params.parents, write.params.mode], [got.body.id, "files.write", SIZE_FILE, true, 0o644]);
  assert.deepEqual(JSON.parse(Buffer.from(write.params.data, "base64").toString()), { via: "range", cpus: 8, memory_gb: 16 }, "the answer's size, as JSON");
  // A retry under its key answers the same computer and its size_file, and writes nothing: each call on the computer
  // keeps it held for its minutes again, so a client that retries would hold it past its minutes.
  const keyed = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const body = { kind: "sandbox", needs: { cpus: 2 } };
  const one = await keyed.route("startHeldComputer", { body, key: "k1" });
  const again = await keyed.route("startHeldComputer", { body, key: "k1" });
  assert.deepEqual([one.body.id, again.body.id, again.body.size_file], [one.body.id, one.body.id, SIZE_FILE]);
  assert.equal(keyed.computerCalls.length, 1, JSON.stringify(keyed.computerCalls));

  const plain = fakeRoutes({ script: { e2b: [UP] }, kind: "sandbox", ready: ["e2b"], providers: async () => PROVIDERS, table: [] });
  const unsized = await plain.route("startHeldComputer", { body: { kind: "sandbox" } });
  assert.deepEqual([unsized.status, unsized.body.size, unsized.body.size_file, plain.computerCalls.length], [201, null, null, 0], "no size known: nothing written");

  const refusing = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [], fail: ({ path }) => (path.endsWith("/computer/call") ? answer(200, { ok: false, error: { code: "denied", message: "read-only file system" } }) : undefined) });
  const kept = await refusing.route("startHeldComputer", { body: { kind: "sandbox", needs: { cpus: 2 } } });
  assert.deepEqual([kept.status, kept.body.provider, kept.body.size, kept.body.size_file], [201, "modal", { via: "range", cpus: 2 }, null], "the computer is up and held all the same");
  assert.ok(!refusing.calls.some((one) => one.endsWith("/cancel") || one.endsWith("/computer/release")), "nothing let go");
});

test("without a size or declared default, a start leaves CPU and memory to the provider", async () => {
  for (const provider of ["archil", "smolcloud", "fly", "maritime", "instabox"]) {
    const routes = fakeRoutes({ script: { [provider]: [UP] }, kind: "sandbox", ready: [provider], providers: async () => PROVIDERS, table: [] });
    const started = await routes.route("startHeldComputer", { body: { kind: "sandbox" } });
    assert.deepEqual(routes.bodies[0].definition.computer, { kind: "sandbox", provider }, provider);
    assert.equal(started.body.size, null, provider);
  }
});

test("without a size, providers and start agree on the declared plan without overriding the adapter's create", async () => {
  for (const [provider, size] of [
    ["render", { via: "default", name: "2c-4g", cpus: 2, memory_gb: 4, disk_gb: 40 }],
    ["agent37", { via: "default", name: "cpu-2x4", cpus: 2, memory_gb: 4, disk_gb: 4 }],
  ]) {
    const routes = fakeRoutes({ script: { [provider]: [UP] }, kind: "sandbox", ready: [provider], providers: async () => PROVIDERS, table: [] });
    const listed = await routes.route("listComputerProviders", { query: new URLSearchParams({ kind: "sandbox" }) });
    const started = await routes.route("startHeldComputer", { body: { kind: "sandbox" } });
    assert.deepEqual(routes.bodies[0].definition.computer, { kind: "sandbox", provider }, provider);
    assert.deepEqual(listed.body.picks[0].size, size);
    assert.deepEqual(started.body.size, size);
  }
});

test("a start that asks no size, on a provider whose catalog says the size it gives with none asked (its default), answers that size via default, writes it to SIZE_FILE and reads it back; one whose catalog says none answers size null and writes nothing", async () => {
  // Daytona's default snapshot: 1 CPU, 1 GB (descriptors/daytona.ts sizes.sandbox.default). Modal's create with no
  // CPUs or memory asked: 2 CPUs, 4 GiB (modal.ts create, DEFAULT_CPUS and DEFAULT_MEMORY_MB).
  for (const [provider, size] of [["daytona", { via: "default", name: "default", cpus: 1, memory_gb: 1 }], ["modal", { via: "default", name: "default", cpus: 2, memory_gb: 4 }]]) {
    const routes = fakeRoutes({ script: { [provider]: [UP] }, kind: "sandbox", ready: [provider], providers: async () => PROVIDERS, table: [] });
    const got = await routes.route("startHeldComputer", { body: { kind: "sandbox", provider } });
    assert.deepEqual([got.status, got.body.provider, got.body.size, got.body.size_file], [201, provider, size, SIZE_FILE], `${provider}: ${JSON.stringify(got.body)}`);
    assert.deepEqual(routes.computerCalls.map((one) => [one.method, one.params.path, JSON.parse(Buffer.from(one.params.data, "base64").toString())]), [["files.write", SIZE_FILE, size]], `${provider}: its default size, written once`);
    assert.deepEqual(sizeEnv(got.body.size), { AGENTRUN_CPUS: String(size.cpus), AGENTRUN_MEMORY_MB: String(size.memory_gb * 1024), AGENTRUN_SIZE: "default", OMP_NUM_THREADS: String(size.cpus) }, `${provider}: its commands' env follows it`);
    const read = (await routes.route("getHeldComputer", { id: got.body.id })).body;
    assert.deepEqual([read.size, read.size_file], [size, SIZE_FILE], `${provider}: its read says it too`);
  }
  // A Modal GPU computer with no size asked: its create sizes it as any other (modal.ts create sets cpus and memory from
  // DEFAULT_CPUS and DEFAULT_MEMORY_MB before it looks at the GPU), and its range sizes GPU computers too (no per_gpu).
  const gpu = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const t4 = await gpu.route("startHeldComputer", { body: { kind: "sandbox", provider: "modal", needs: { gpu: { type: "T4", count: 1 } } } });
  const modalDefault = { via: "default", name: "default", cpus: 2, memory_gb: 4 };
  assert.deepEqual([t4.status, t4.body.gpu, t4.body.size, t4.body.size_file], [201, { type: "T4", count: 1 }, modalDefault, SIZE_FILE], `a Modal GPU computer: ${JSON.stringify(t4.body)}`);
  assert.deepEqual(gpu.bodies[0].definition.computer, { kind: "sandbox", provider: "modal", gpu: { type: "T4", count: 1 } }, "nothing asked of its create: the default is what it makes");
  assert.deepEqual(gpu.computerCalls.map((one) => JSON.parse(Buffer.from(one.params.data, "base64").toString())), [modalDefault], "its default size, written");
  // Daytona's GPU computer keeps the size its GPU snapshot fixes (per_gpu), not the sandbox default.
  const daytonaGpu = fakeRoutes({ script: { daytona: [UP] }, kind: "sandbox", ready: ["daytona"], providers: async () => PROVIDERS, table: [] });
  const h100 = await daytonaGpu.route("startHeldComputer", { body: { kind: "sandbox", provider: "daytona", needs: { gpu: { type: "H100", count: 1 } } } });
  assert.deepEqual(h100.body.size, { via: "default", name: "1xH100", cpus: 16, memory_gb: 100, disk_gb: 400 }, JSON.stringify(h100.body));
  const e2b = fakeRoutes({ script: { e2b: [UP] }, kind: "sandbox", ready: ["e2b"], providers: async () => PROVIDERS, table: [] });
  const plain = await e2b.route("startHeldComputer", { body: { kind: "sandbox", provider: "e2b" } });
  assert.deepEqual([plain.body.size, plain.body.size_file, e2b.computerCalls.length], [null, null, 0], "E2B declares no size it gives: none said, nothing written");
});

test("a sized start answered 202 (wait: false) gets its size file once: the first read that finds it up writes it (a GET of its id, or a retry under its key, as computers_start's), and every read after answers size_file and writes nothing", async () => {
  const body = { kind: "sandbox", wait: false, needs: { cpus: 8, memory_gb: 16 } };
  const upOf = async (read) => {
    for (let i = 0; i < 20; i++) {
      const got = await read();
      if (got.status !== 202) return got;
    }
    assert.fail("never up");
  };
  // GET /computers/held/{id} until up, as a 202's location says.
  const routes = fakeRoutes({ script: { modal: [STARTING, STARTING, UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const started = await routes.route("startHeldComputer", { body });
  assert.deepEqual([started.status, routes.computerCalls.length], [202, 0], JSON.stringify(started.body));
  const read = () => routes.route("getHeldComputer", { id: started.body.id });
  const up = await upOf(read);
  assert.deepEqual([up.status, up.body.size, up.body.size_file], [200, { via: "range", cpus: 8, memory_gb: 16 }, SIZE_FILE], JSON.stringify(up.body));
  assert.equal(routes.computerCalls.length, 1, JSON.stringify(routes.computerCalls));
  const [write] = routes.computerCalls;
  assert.deepEqual([write.runId, write.method, write.params.path], [up.body.id, "files.write", SIZE_FILE]);
  assert.deepEqual(JSON.parse(Buffer.from(write.params.data, "base64").toString()), { via: "range", cpus: 8, memory_gb: 16 });
  for (const again of [await read(), await read()]) assert.deepEqual([again.status, again.body.size_file], [200, SIZE_FILE]);
  assert.equal(routes.computerCalls.length, 1, "a GET after the first writes nothing");

  // A retry under the start's key until up (computers_start's "starting", then the same call again).
  const keyed = fakeRoutes({ script: { modal: [STARTING, STARTING, UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const retry = () => keyed.route("startHeldComputer", { body, key: "mcp-1" });
  assert.equal((await retry()).status, 202);
  const got = await upOf(retry);
  assert.deepEqual([got.status, got.body.size_file], [201, SIZE_FILE], JSON.stringify(got.body));
  assert.deepEqual([(await retry()).body.size_file, (await keyed.route("getHeldComputer", { id: got.body.id })).body.size_file], [SIZE_FILE, SIZE_FILE]);
  assert.equal(keyed.computerCalls.length, 1, JSON.stringify(keyed.computerCalls));

  // A write the computer refused is not tried again either: size_file stays null.
  const refusing = fakeRoutes({ script: { modal: [STARTING, UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [], fail: ({ path }) => (path.endsWith("/computer/call") ? answer(200, { ok: false, error: { code: "denied", message: "read-only file system" } }) : undefined) });
  const off = await refusing.route("startHeldComputer", { body });
  const kept = await upOf(() => refusing.route("getHeldComputer", { id: off.body.id }));
  assert.deepEqual([kept.status, kept.body.size_file, (await refusing.route("getHeldComputer", { id: off.body.id })).body.size_file], [200, null, null]);
  assert.equal(refusing.calls.filter((one) => one.endsWith("/computer/call")).length, 1);

  // What the write came to is kept only while its computer is: once it ended, the next start's sweep removes it.
  const sizeRows = () => [...routes.walks.rows.keys()].filter((key) => !key.startsWith("computers.walk."));
  assert.equal(sizeRows().length, 1, JSON.stringify([...routes.walks.rows.keys()]));
  await routes.route("releaseHeldComputer", { id: up.body.id });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await routes.route("startHeldComputer", { body: { kind: "sandbox", wait: false } }, { pollMs: 5, startMs: 1_000, walkMs: 5 });
  assert.deepEqual(sizeRows(), []);
});

test("a start's sweep never takes another workspace's live computer's rows: a run its caller can't read (404) is judged by the server's own run, not as gone", async () => {
  let hidden;
  const routes = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [], fail: ({ method, path }) => (method === "GET" && hidden !== undefined && path === `/runs/${hidden}` ? answer(404, { error: { code: "not_found", message: `no run ${hidden}` } }) : undefined) });
  const other = (await routes.route("startHeldComputer", { body: { kind: "sandbox" } })).body;
  // The other workspace's computer, still up: its push's files_hash, a command with no end kept, and its exec gate.
  const rows = [`computers.push.${other.id}.work`, `computers.exec.${other.id}.p1`, `computers.execgate.${other.id}`];
  await routes.walks.putIfAbsent(rows[0], { files_hash: "h1" });
  await routes.walks.putIfAbsent(rows[1], { started_at: 1 });
  await routes.walks.putIfAbsent(rows[2], { releasing: false, started: [] });
  // The next start is another workspace's: its scoped read of this run answers 404, as a run it does not own.
  hidden = other.id;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await routes.route("startHeldComputer", { body: { kind: "sandbox", wait: false } }, { pollMs: 5, startMs: 1_000, walkMs: 5 });
  assert.deepEqual(rows.filter((key) => routes.walks.rows.has(key)), rows, "every row of the live computer stays");
  // Once its run has ended, the same sweep takes them, whoever's start it is.
  hidden = undefined;
  await routes.route("releaseHeldComputer", { id: other.id });
  hidden = other.id;
  await new Promise((resolve) => setTimeout(resolve, 20));
  await routes.route("startHeldComputer", { body: { kind: "sandbox", wait: false } }, { pollMs: 5, startMs: 1_000, walkMs: 5 });
  assert.deepEqual(rows.filter((key) => routes.walks.rows.has(key)), [], "and go once it has ended");
});

test("the sweep's runOver reads the store's own state: ended, stopped (a cancel's) and failed are over, a live one is not, and no row is gone", async () => {
  const states = { e: "ended", s: "stopped", f: "failed", q: "queued", r: "running", p: "parked" };
  const runOver = runOverIn({ get: async (id) => (states[id] ? { id, state: states[id] } : undefined) });
  const read = {};
  for (const id of [...Object.keys(states), "none"]) read[id] = await runOver(id);
  assert.deepEqual(read, { e: true, s: true, f: true, q: false, r: false, p: false, none: undefined });
});

test("a held computer's size as its commands' env (sizeEnv): AGENTRUN_CPUS, AGENTRUN_MEMORY_MB (memory_gb in MiB, rounded up), AGENTRUN_DISK_GB, AGENTRUN_SIZE and OMP_NUM_THREADS (the whole CPUs, at least 1) where the size says each; none for no size", () => {
  assert.deepEqual(sizeEnv({ via: "configuration", name: "daytona-medium", cpus: 2, memory_gb: 4, disk_gb: 8 }), { AGENTRUN_CPUS: "2", AGENTRUN_MEMORY_MB: "4096", AGENTRUN_DISK_GB: "8", AGENTRUN_SIZE: "daytona-medium", OMP_NUM_THREADS: "2" });
  assert.deepEqual(sizeEnv({ via: "range", cpus: 0.5, memory_gb: 0.3 }), { AGENTRUN_CPUS: "0.5", AGENTRUN_MEMORY_MB: "308", OMP_NUM_THREADS: "1" });
  assert.equal(sizeEnv({ via: "range", cpus: 2.5 }).OMP_NUM_THREADS, "2");
  assert.deepEqual(sizeEnv({ via: "range", cpus: 8 }), { AGENTRUN_CPUS: "8", OMP_NUM_THREADS: "8" });
  assert.deepEqual(sizeEnv(null), {});
  // An image spec that sets its own thread count keeps it.
  assert.deepEqual(heldSizeEnv({ cpus: 8 }, { from: "i", env: { OMP_NUM_THREADS: "1" } }), { AGENTRUN_CPUS: "8" });
  assert.deepEqual(heldSizeEnv({ cpus: 8 }, "i"), { AGENTRUN_CPUS: "8", OMP_NUM_THREADS: "8" });
});

test("a command's kept end goes once its keep is over (EXEC_KEEP_MS, a test's timing.execKeepMs); one with no end kept stays while its computer is held and goes once its run has ended", async () => {
  const routes = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const got = (await routes.route("startHeldComputer", { body: { kind: "sandbox" } })).body;
  const key = (processId) => `computers.exec.${got.id}.${processId}`;
  await routes.walks.putIfAbsent(key("p1"), { started_at: 1, end: { exit_code: 0, signal: null, ended_by: "itself" } });
  await routes.walks.putIfAbsent(key("p2"), { started_at: 2 });
  // Its commands' rows and its exec gate (computers.execgate.<id>, closed by the release).
  const execRows = () => [...routes.walks.rows.keys()].filter((one) => one.startsWith("computers.exec")).sort();
  const sweep = () => routes.route("startHeldComputer", { body: { kind: "sandbox", wait: false } }, { pollMs: 5, startMs: 1_000, walkMs: 5, execKeepMs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await sweep();
  assert.deepEqual(execRows(), [key("p2")], "the end kept past its keep goes; a command with none kept stays while its computer is held");
  await routes.route("releaseHeldComputer", { id: got.id });
  assert.ok(execRows().includes(`computers.execgate.${got.id}`), JSON.stringify(execRows()));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await sweep();
  assert.deepEqual(execRows(), [], "and goes once its computer's run has ended");
});

test("a command's kept end is answered with each stream's encoding, and kept_until as its row's save time plus the keep (when the sweep takes it), whatever the row holds", async () => {
  const routes = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const got = (await routes.route("startHeldComputer", { body: { kind: "sandbox" } })).body;
  const key = `computers.exec.${got.id}.p1`;
  // An end as a server before these fields kept it: its streams with no encoding, no kept_until.
  const stream = { size: 3, from: 0, data: Buffer.from("ok\n").toString("base64") };
  await routes.walks.putIfAbsent(key, { started_at: 1, end: { argv: ["true"], started_at: 1, ended_at: 2, exit_code: 0, signal: null, ended_by: "itself", stdout: stream, stderr: { size: 0, from: 0, data: "" } } });
  const [{ updatedAt }] = await routes.walks.all({ prefix: key });
  const read = await routes.route("getHeldComputerExec", { id: got.id, processId: "p1" });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual([read.body.running, read.body.stdout.encoding, read.body.stderr.encoding, read.body.kept_until], [false, "base64", "base64", updatedAt + EXEC_KEEP_MS], JSON.stringify(read.body));
  assert.deepEqual(await routes.walks.get(key), { started_at: 1, end: { argv: ["true"], started_at: 1, ended_at: 2, exit_code: 0, signal: null, ended_by: "itself", stdout: stream, stderr: { size: 0, from: 0, data: "" } } }, "the row as it was: read, not rewritten");
});

test("a walk keeps the size asked: each next provider gets its own fit of it, an exact type's pinned image never carried to the next", async () => {
  const sandbox = { kind: "linux", groups: ["exec", "files", "processes"], isolation: "microvm" };
  const typed = entryOf(defineProvider({ id: "atyped", label: "Typed", keys: [], metered: true, mounts: [], network: ["none"], sizes: { sandbox: { default: { name: "2c-4g", cpus: 2, memoryGb: 4 } } }, capabilities: [sandbox, { ...sandbox, type: "cpu-4x8", image: "snap-build", size: { cpus: 4, memoryGb: 8 } }], load: async () => ({}) }));
  const modal = PROVIDERS.find((one) => one.id === "modal");
  const routes = fakeRoutes({ script: { atyped: [FAILED], modal: [UP] }, kind: "sandbox", ready: ["atyped", "modal"], providers: async () => [typed, modal], table: [] });
  const got = (await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { cpus: 3 } } })).body;
  assert.deepEqual(routes.bodies.map((one) => one.definition.computer), [{ kind: "sandbox", provider: "atyped", image: "snap-build" }, { kind: "sandbox", provider: "modal", cpus: 3 }]);
  assert.deepEqual(routes.bodies.map((one) => JSON.parse(one.labels[WALK.sized])), [{ via: "configuration", name: "cpu-4x8", cpus: 4, memory_gb: 8 }, { via: "range", cpus: 3 }]);
  assert.deepEqual([got.provider, got.size, got.image], ["modal", { via: "range", cpus: 3 }, null]);
});

/** The computer package's providers as a server has them with E2B's template and Daytona's snapshot named (registryHere,
 *  the reader a run's start resolves its setting with). */
const NAMED_IMAGES = { AGENTRUN_E2B_TEMPLATE: "my-template", AGENTRUN_DAYTONA_SNAPSHOT: "my-snapshot" };
const namedHere = async () => (await registryHere({ PROVIDERS }, async (name) => NAMED_IMAGES[name])).PROVIDERS;

test("Daytona desktop discovery and start price the shipped box snapshot's fixed size", async () => {
  const { recipeHash } = await import("../../computer/box/recipe.mjs");
  const snapshot = `agentrun-box-${recipeHash()}`;
  const here = async (image) => (await registryHere({ PROVIDERS }, async (name) => name === "AGENTRUN_DAYTONA_SNAPSHOT" ? image : undefined)).PROVIDERS;
  const routes = fakeRoutes({ script: { daytona: [UP] }, kind: "desktop", ready: ["daytona"], providers: () => here(snapshot), table: [] });
  const ask = async (extra = {}) => (await routes.route("listComputerProviders", { query: new URLSearchParams({ kind: "desktop", ...extra }) })).body;
  const fixed = { via: "default", name: "default", cpus: 2, memory_gb: 4, disk_gb: 10 };
  assert.deepEqual((await ask()).picks.find((one) => one.provider === "daytona")?.size, fixed);
  assert.deepEqual((await ask({ image: snapshot, cpus: "2", memory_gb: "4" })).picks.find((one) => one.provider === "daytona")?.size, fixed);
  assert.equal((await ask({ cpus: "3" })).picks.some((one) => one.provider === "daytona"), false);

  const answer = await routes.route("startHeldComputer", { body: { kind: "desktop", provider: "daytona", needs: { image: snapshot, cpus: 2, memory_gb: 4 } } });
  assert.equal(answer.status, 201);
  assert.deepEqual(answer.body.size, fixed);
  assert.deepEqual(routes.bodies[0].definition.computer, { kind: "desktop", provider: "daytona", image: snapshot }, "a snapshot start sends no mutable size");

  for (const image of [undefined, "agentrun-box-ffffffffffff"]) {
    const other = fakeRoutes({ kind: "desktop", ready: ["daytona"], providers: () => here(image), table: [] });
    const listed = await other.route("listComputerProviders", { query: new URLSearchParams({ kind: "desktop" }) });
    assert.equal(listed.body.picks.find((one) => one.provider === "daytona")?.size, null, "only the configured stock snapshot has a known size");
  }
});

test("an image the operator names here (E2B's template, Daytona's snapshot) is offered first, routed by and started, as a run's start takes it", async () => {
  const routes = fakeRoutes({ script: { e2b: [UP], daytona: [UP] }, kind: "sandbox", ready: ["daytona", "e2b", "modal"], providers: namedHere, table: [] });
  const ask = async (query) => (await routes.route("listComputerProviders", { query: new URLSearchParams(query) })).body;
  const plain = await ask({ kind: "sandbox" });
  const images = Object.fromEntries(plain.picks.map((one) => [one.provider, one.images]));
  assert.deepEqual([images.e2b, images.daytona, images.modal], [["my-template"], ["my-snapshot"], []], `the operator's snapshot an image, the sized types sizes alone: ${JSON.stringify(images)}`);
  assert.deepEqual(plain.picks.find((one) => one.provider === "daytona").gpu.images, ["daytona-gpu", "default"], "the images its GPU computers start from");
  const template = await ask({ kind: "sandbox", image: "my-template" });
  assert.deepEqual(template.picks.map((one) => [one.provider, one.isolation, one.images]), [["e2b", "microvm", ["my-template"]]], JSON.stringify(template));
  assert.equal(template.skipped.find((one) => one.provider === "daytona").reason, 'Daytona names no image "my-template"; E2B names it', "a name one provider offers is that provider's, never another's snapshot or registry pull");
  assert.deepEqual((await ask({ kind: "sandbox", image: "my-snapshot" })).picks.map((one) => one.provider), ["daytona"]);

  const named = (await routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "e2b", needs: { image: "my-template" } } })).body;
  assert.deepEqual([named.provider, named.image, named.why], ["e2b", { ref: "my-template", id: "my-template" }, "named"], JSON.stringify(named));
  assert.deepEqual(routes.bodies[0].definition.computer, { kind: "sandbox", provider: "e2b", image: "my-template" }, "the run's setting names it, as an agent's may");
  const auto = (await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { image: "my-snapshot" } } })).body;
  assert.deepEqual([auto.provider, auto.image, auto.gpu], ["daytona", { ref: "my-snapshot", id: "my-snapshot" }, null], "the snapshot selects the default configuration");

  // Daytona's GPU computers start from its GPU snapshot or its default alone (its check()), and every Daytona computer
  // here without GPUs starts from the operator's snapshot: an H100 asked from that snapshot is no Daytona's, and one
  // that names no image starts from Daytona's own GPU image, not the operator's snapshot, so Daytona offers it.
  const made = routes.bodies.length;
  const h100 = { type: "H100", count: 1 };
  const alone = 'Daytona: a GPU computer here starts from daytona-gpu or default alone, not "my-snapshot"';
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { image: "my-snapshot", gpu: h100 } } }), (error) => {
    assert.equal(error.code, "computer_unavailable");
    assert.equal(error.extra.details.skipped.find((one) => one.provider === "daytona").reason, alone);
    return true;
  });
  assert.equal(routes.bodies.length, made, "no run made for it");
  const gpuPick = await ask({ kind: "sandbox", gpu_type: "H100", gpu_count: "1" });
  assert.deepEqual(gpuPick.picks.map((one) => one.provider).sort(), ["daytona", "modal"], JSON.stringify(gpuPick));

  // On the descriptors alone no provider names it: each that takes its caller's images by name takes it as the caller's
  // own (E2B's template, Daytona's snapshot, Modal's registry pull), and a run names it in its setting as asked.
  const raw = fakeRoutes({ script: { e2b: [UP] }, kind: "sandbox", ready: ["daytona", "e2b", "modal"], providers: async () => PROVIDERS, table: [] });
  const own = (await raw.route("listComputerProviders", { query: new URLSearchParams({ kind: "sandbox", image: "my-template" }) })).body;
  assert.deepEqual(own.picks.map((one) => one.provider), ["daytona", "e2b", "modal"]);
  const taken = (await raw.route("startHeldComputer", { body: { kind: "sandbox", provider: "e2b", needs: { image: "my-template" } } })).body;
  assert.deepEqual([taken.provider, taken.image], ["e2b", { ref: "my-template", id: "my-template" }]);
  assert.deepEqual(raw.bodies.map((one) => one.definition.computer), [{ kind: "sandbox", provider: "e2b", image: "my-template" }]);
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
    const deps = { providers: async () => fauxComputers().kinds.PROVIDERS, ready: async () => ({ ok: true }), table: tableNow(), now: () => new Date(), timing: { pollMs: 5, startMs: 60 }, walks: memoryWalks(), ...NO_RUNNER_FACTS };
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
  const expires = new Date(uuidv7Ms(started.body.id) + DAY_MS).toISOString();
  for (const answer of [started, retried, done]) {
    assert.equal(answer.body.expires_at, expires, "one 24-hour lifetime from the first attempt");
    assert.deepEqual(answer.body.limits, { max_seconds: 86_400 });
  }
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
    return { calls, release: (timing) => heldComputersRoute("releaseHeldComputer", call, { providers: async () => [], ready: async () => ({ ok: true }), table: [], now: () => new Date(), timing, walks: memoryWalks(), ...NO_RUNNER_FACTS }, { id: "run-1", query: new URLSearchParams() }) };
  };
  const ended = releaseOf([WAITING, RELEASED("queued"), RELEASED("queued"), RELEASED("cancelled")]);
  assert.deepEqual((await ended.release({ pollMs: 5 })).body, { id: "run-1", released: true, run_status: "cancelled", processes: [] });
  assert.equal(ended.calls.filter((one) => one === "GET /runs/run-1").length, 4, "read once to find it, then until the run ended");
  const late = releaseOf([WAITING, RELEASED("queued")]);
  assert.deepEqual((await late.release({ pollMs: 5, releaseMs: 30 })).body, { id: "run-1", released: true, run_status: "queued", processes: [] });
  await assert.rejects(releaseOf([WAITING]).release({ pollMs: 5, releaseMs: 30 }), refusedWith("computer_not_released"));
});

// ---- A start raced, stopped part way, and let go while it starts ----

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isCreate = ({ method, path, headers = {} }) => method === "POST" && path === "/runs" && !headers["agentrun-replay-only"];

test("two identical starts under one key at once answer one computer: the one whose create lost reads the winner's walk back, never idempotency_mismatch", async () => {
  let reads = 0;
  let open;
  const both = new Promise((resolve) => (open = resolve));
  const routes = fakeRoutes({
    script: { "faux-dial": [STARTING], "faux-desktop": [STARTING] },
    // Each create waits until both read-backs found no run under the key: each start minted a walk of its own.
    fail: async (request) => {
      if (request.method === "POST" && request.path === "/runs" && request.headers?.["agentrun-replay-only"] && ++reads === 2) open();
      if (isCreate(request) && request.headers?.["idempotency-key"]) await both;
      return undefined;
    },
  });
  const ask = () => routes.route("startHeldComputer", { body: { kind: "desktop", wait: false }, key: "same" });
  const [a, b] = await Promise.all([ask(), ask()]);
  assert.deepEqual([a.status, b.status], [202, 202], JSON.stringify([a.body, b.body]));
  assert.equal(a.body.id, b.body.id, "one computer for both");
  assert.equal(routes.bodies.length, 1, "one walk made");
  assert.equal([a, b].filter((one) => one.headers?.["idempotent-replayed"] === "true").length, 1, "the loser answers the winner's walk, replayed");
});

test("a step that stops between letting an attempt go and making the next (its server gone, or a second reader in the gap) is resumed by the next reader: the walk goes on, never read as over", async () => {
  let gone = true;
  const routes = fakeRoutes({
    script: { "faux-dial": [STARTING], "faux-desktop": [STARTING, UP] },
    fail: (request) => {
      // The second attempt's create, the first time: the server goes away before it is made.
      if (isCreate(request) && request.body.run_id !== request.body.labels[WALK.first] && gone) {
        gone = false;
        throw new Error("the server went away");
      }
      return undefined;
    },
  });
  const timing = { pollMs: 5, startMs: 40 };
  const first = (await routes.route("startHeldComputer", { body: { kind: "desktop", wait: false } }, timing)).body.id;
  await sleepMs(60);
  await assert.rejects(routes.route("getHeldComputer", { id: first }, timing), /the server went away/);
  assert.ok(routes.runs.get(first).cancelled, "the first attempt was let go before the next was made");
  const next = await routes.route("getHeldComputer", { id: first }, timing);
  assert.deepEqual([next.status, next.body.state, next.body.provider], [202, "starting", "faux-desktop"], JSON.stringify(next.body));
  assert.deepEqual(routes.bodies.map((one) => one.run_id), [first, attemptId(first, 1)]);
  let up;
  for (let i = 0; i < 20 && up?.status !== 200; i++) up = await routes.route("getHeldComputer", { id: first }, timing);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.deepEqual(up.body.tried.map((one) => [one.provider, one.outcome]), [["faux-dial", "its computer was not up within 0.04 s; let go (waiting for the runner to report the computer up)"], ["faux-desktop", "up"]]);
});

test("DELETE of a start still coming up lets its attempt go and ends the start: nothing more is tried, and a GET says it was let go", async () => {
  const routes = fakeRoutes({ script: { "faux-dial": [STARTING], "faux-desktop": [UP] } });
  const timing = { pollMs: 5, startMs: 40 };
  const first = (await routes.route("startHeldComputer", { body: { kind: "desktop", wait: false } }, timing)).body.id;
  const released = await routes.route("releaseHeldComputer", { id: first }, timing);
  assert.deepEqual([released.status, released.body.id, released.body.released, released.body.run_status], [200, first, true, "cancelled"], JSON.stringify(released.body));
  assert.ok(routes.runs.get(first).cancelled);
  assert.equal((await routes.route("listHeldComputers")).body.computers[0]?.ended_by, "release");
  await sleepMs(60);
  await assert.rejects(routes.route("getHeldComputer", { id: first }, timing), refusedWith("computer_unavailable"));
  assert.equal(routes.bodies.length, 1, "no other provider tried");
});

/** A start of a sandbox over the computer package's three providers, its walk's plan read off its first attempt, and
 *  each provider's reads set by `byPlace` (the plan's first, second, third) once it is known. */
async function threeWay(byPlace, timing, fail, key) {
  const script = {};
  const routes = fakeRoutes({ script, kind: "sandbox", ready: ["daytona", "e2b", "modal"], providers: async () => PROVIDERS, table: [], fail: (request, runs) => fail?.(request, runs, routes) });
  const first = (await routes.route("startHeldComputer", { body: { kind: "sandbox", wait: false }, ...(key === undefined ? {} : { key }) }, timing)).body.id;
  const plan = routes.bodies[0].labels[WALK.plan].split(" ");
  assert.equal(plan.length, 3, plan.join(" "));
  plan.forEach((provider, i) => (script[provider] = byPlace[i]));
  return { routes, first, plan };
}

// A restarted server keeps the store and the plan on its runs, but parses the workspace policy anew.
function restarted(routes, policy) {
  const allowed = workspaceHeldProviders(policy);
  const ready = async ({ kind, provider }) => allowed(kind, provider) ? { ok: true } : { refused: unavailableHere(kind) };
  const deps = { ...routes.deps({ pollMs: 5, startMs: 1_000 }), ready };
  return (name, request) => heldComputersRoute(name, routes.call, deps, { query: new URLSearchParams(), ...request });
}

test("workspace fallback after restart refuses a saved plan with no remaining allowed provider before POST /runs", () => inWorkspace("ws-a", async () => {
  const { routes, first, plan } = await threeWay([[FAILED], [UP], [UP]]);
  const route = restarted(routes, `sandbox:${plan[0]}`);
  await assert.rejects(route("getHeldComputer", { id: first }), refusedWith("computer_unavailable"));
  assert.deepEqual(routes.calls.filter((call) => call === "POST /runs"), ["POST /runs"]);
  assert.deepEqual(routes.bodies.map((body) => body.definition.computer.provider), [plan[0]]);
}));

for (const read of ["key retry", "GET"]) {
  test(`workspace fallback stays unavailable on ${read} after every remaining provider was skipped and one becomes ready again`, () => inWorkspace("ws-a", async () => {
    const key = "closed-walk";
    let creates = 0;
    const { routes, first, plan } = await threeWay([[FAILED], [UP], [UP]], undefined, (request) => {
      if (isCreate(request)) creates++;
    }, key);
    const closed = restarted(routes, `sandbox:${plan[0]}`);
    let refused;
    await assert.rejects(closed("getHeldComputer", { id: first }), (error) => {
      assert.equal(error.code, "computer_unavailable");
      refused = error.extra.details.tried;
      assert.deepEqual(refused.map((one) => one.provider), plan);
      return true;
    });

    const reopened = restarted(routes, `sandbox:${plan[1]}`);
    const get = () => reopened("getHeldComputer", { id: first });
    const retry = () => reopened("startHeldComputer", { body: { kind: "sandbox", wait: false }, key });
    for (const ask of read === "GET" ? [get, retry] : [retry, get]) {
      await assert.rejects(ask(), (error) => {
        assert.equal(error.code, "computer_unavailable");
        assert.deepEqual(error.extra.details.tried, refused);
        return true;
      });
    }
    assert.equal(creates, 1, "no run create after the refusal, including a replay under the same key");
    assert.deepEqual([...routes.runs.keys()], [first]);
  }));
}

test("workspace fallback stays unavailable to a reader whose readiness check straddles another reader's refusal", () => inWorkspace("ws-a", async () => {
  const { routes, first } = await threeWay([[FAILED], [UP], [UP]]);
  const ready = async () => {
    // While this server checks the next provider, the restarted server exhausts the plan.
    await assert.rejects(restarted(routes, "")("getHeldComputer", { id: first }), refusedWith("computer_unavailable"));
    return { ok: true };
  };
  const deps = { ...routes.deps({ startMs: 1_000 }), ready };
  await assert.rejects(heldComputersRoute("getHeldComputer", routes.call, deps, { id: first, query: new URLSearchParams() }), refusedWith("computer_unavailable"));
  assert.deepEqual([...routes.runs.keys()], [first]);
}));

for (const winner of ["ready", "exhaustion check"]) {
  test(`workspace fallback keeps the ready computer when the ${winner} wins the record race`, () => inWorkspace("ws-a", async () => {
    const key = "racing-readers";
    const { routes, first, plan } = await threeWay([[FAILED], [UP], [UP]], undefined, undefined, key);
    const open = restarted(routes, `sandbox:${plan[1]}`);
    const closed = restarted(routes, "");
    const get = () => open("getHeldComputer", { id: first });
    const { replaceIf, removeIf } = routes.walks;
    let reader;
    let changed;
    // The narrower server has seen the failure and exhausted the remaining picks. Just before it
    // publishes that decision, the other server creates the fallback and reads it as up.
    routes.walks.replaceIf = async (name, was, next) => {
      if (name !== walkRows(routes)[0] || was.at !== 1 || reader) return replaceIf(name, was, next);
      reader = true;
      assert.equal((await get()).status, 202);
      if (winner === "exhaustion check") {
        routes.walks.removeIf = async (found, expected) => {
          if (found === name && changed === undefined) {
            changed = await replaceIf(name, was, next);
            assert.ok(changed, "the record changed between seeing up and claiming it");
          }
          return removeIf(found, expected);
        };
      }
      reader = await get();
      return changed ?? replaceIf(name, was, next);
    };
    const other = await closed("getHeldComputer", { id: first });
    const id = attemptId(first, 1);
    assert.deepEqual([reader.status, reader.body.id, other.status, other.body.id], [200, id, 200, id]);
    assert.equal(routes.runs.get(id).cancelled, false);
    assert.equal(routes.calls.includes(`POST /runs/${id}/computer/release`), false);
    assert.equal((await open("startHeldComputer", { body: { kind: "sandbox", wait: false }, key })).body.id, id);
    assert.deepEqual(routes.bodies.map((one) => one.run_id), [first, id]);
    assert.deepEqual(walkRows(routes), []);
  }));
}

test("workspace fallback drains an attempt already being made when another reader exhausts the plan", () => inWorkspace("ws-a", async () => {
  const timing = { pollMs: 5, startMs: 1_000 };
  const { routes, first } = await threeWay([[FAILED], [UP], [UP]], timing, async (request, runs, shared) => {
    if (isCreate(request) && request.body.run_id !== request.body.labels[WALK.first]) {
      const closed = restarted(shared, "");
      await assert.rejects(closed("getHeldComputer", { id: request.body.labels[WALK.first] }), refusedWith("computer_unavailable"));
    }
  });
  await assert.rejects(routes.route("getHeldComputer", { id: first }, timing), refusedWith("computer_unavailable"));
  assert.ok(routes.runs.get(attemptId(first, 1)).cancelled);
  await assert.rejects(routes.route("getHeldComputer", { id: first }, timing), refusedWith("computer_unavailable"));
  assert.equal(routes.bodies.length, 2, "the third provider is never tried");
}));

test("workspace fallback after restart skips a removed provider on replay and keeps the new computer readable and releasable", () => inWorkspace("ws-a", async () => {
  const key = "workspace-start";
  const { routes, first, plan } = await threeWay([[FAILED], [UP], [UP]], undefined, undefined, key);
  const route = restarted(routes, `sandbox:${plan[2]}`);
  const retry = await route("startHeldComputer", { body: { kind: "sandbox", wait: false }, key });
  assert.deepEqual([retry.status, retry.body.provider], [202, plan[2]]);
  assert.deepEqual(routes.bodies.map((body) => body.definition.computer.provider), [plan[0], plan[2]]);
  const closed = restarted(routes, "");
  const read = await closed("getHeldComputer", { id: first });
  assert.deepEqual([read.status, read.body.id, read.body.provider], [200, attemptId(first, 1), plan[2]]);
  assert.deepEqual(read.body.tried.map((one) => one.provider), [plan[0], plan[2]]);
  assert.equal((await closed("releaseHeldComputer", { id: first })).body.released, true);
  assert.ok(routes.runs.get(read.body.id).cancelled);
  assert.equal(routes.bodies.length, 2);
}));

test("DELETE of a start during its fallback lets the attempt on go, not only the first, and stops the walk: no later provider is tried", async () => {
  const timing = { pollMs: 5, startMs: 1_000 };
  const { routes, first, plan } = await threeWay([[FAILED], [STARTING], [UP]], timing);
  assert.equal((await routes.route("getHeldComputer", { id: first }, timing)).body.provider, plan[1], "the first failed: the second is on");
  const released = await routes.route("releaseHeldComputer", { id: first }, timing);
  assert.deepEqual([released.status, released.body.released, released.body.run_status], [200, true, "cancelled"], JSON.stringify(released.body));
  assert.ok(routes.runs.get(attemptId(first, 1)).cancelled, "the attempt on was let go");
  await assert.rejects(routes.route("getHeldComputer", { id: first }, timing), refusedWith("computer_unavailable"));
  assert.equal(routes.bodies.length, 2, "no third provider tried");
});

test("DELETE of a start whose attempt failed before the next was made stops it: no later read makes another", async () => {
  const timing = { pollMs: 5, startMs: 1_000 };
  const { routes, first } = await threeWay([[FAILED], [UP], [UP]], timing);
  const released = await routes.route("releaseHeldComputer", { id: first }, timing);
  assert.deepEqual([released.status, released.body.released, released.body.run_status], [200, true, "failed"], JSON.stringify(released.body));
  await assert.rejects(routes.route("getHeldComputer", { id: first }, timing), refusedWith("computer_unavailable"));
  assert.equal(routes.bodies.length, 1, "nothing made after the DELETE");
});

test("a DELETE that lands while a reader makes the next attempt stops the start all the same: the attempt made after the stop is let go at once", async () => {
  const timing = { pollMs: 5, startMs: 1_000 };
  let deleted;
  const { routes, first } = await threeWay([[FAILED], [UP], [UP]], timing, async (request, runs, routes) => {
    // The second attempt's create waits for a whole DELETE of the start.
    if (isCreate(request) && request.body.run_id !== request.body.labels[WALK.first] && deleted === undefined) {
      deleted = "deleting";
      deleted = await routes.route("releaseHeldComputer", { id: request.body.labels[WALK.first] }, timing);
    }
    return undefined;
  });
  await assert.rejects(routes.route("getHeldComputer", { id: first }, timing), refusedWith("computer_unavailable"));
  assert.deepEqual([deleted.status, deleted.body.released], [200, true], JSON.stringify(deleted.body));
  assert.ok(routes.runs.get(attemptId(first, 1)).cancelled, "the attempt made after the stop was let go");
  await assert.rejects(routes.route("getHeldComputer", { id: first }, timing), refusedWith("computer_unavailable"));
  assert.equal(routes.bodies.length, 2, "no third attempt");
});

// ---- A walk's record goes once it settles ----

test("a start that settles up leaves no walk record, and a retry under its key replays the computer and starts none", async () => {
  const routes = fakeRoutes({ script: { "faux-dial": [FAILED], "faux-desktop": [UP] } });
  const got = await routes.route("startHeldComputer", { body: { kind: "desktop" }, key: "up-1" });
  assert.deepEqual([got.status, got.body.provider], [201, "faux-desktop"], JSON.stringify(got.body));
  assert.deepEqual(walkRows(routes), [], "the record that moved the walk on is gone once it is up");
  const again = await routes.route("startHeldComputer", { body: { kind: "desktop" }, key: "up-1" });
  assert.deepEqual([again.status, again.body.id, again.body.why], [201, got.body.id, "replayed"], JSON.stringify(again.body));
  assert.equal(routes.bodies.length, 2, "no new start");
  assert.deepEqual(walkRows(routes), []);
});

test("a start that fails on every provider leaves no walk record, and a retry under its key answers the failure and starts none", async () => {
  const routes = fakeRoutes({ script: { "faux-dial": [FAILED], "faux-desktop": [FAILED] } });
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "desktop" }, key: "fail-1" }), refusedWith("computer_unavailable"));
  assert.deepEqual(walkRows(routes), [], "no record is left once no provider is");
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "desktop" }, key: "fail-1" }), (error) => (assert.equal(error.code, "computer_unavailable"), assert.match(error.message, /started with this key is let go, or never came up/), true));
  assert.equal(routes.bodies.length, 2, "no new start");
  assert.deepEqual(walkRows(routes), []);
});

test("a start let go by DELETE keeps its stop only until its deadline has passed twice: the next start sweeps it, and a retry under its key still answers it let go, starting none", async () => {
  const timing = { pollMs: 5, startMs: 1_000, walkMs: 100 };
  // Its first attempt failed and the next is not made: only the stop tells the walk from one to move on.
  const { routes, first } = await threeWay([[FAILED], [UP], [UP]], timing, undefined, "del-1");
  assert.equal((await routes.route("releaseHeldComputer", { id: first }, timing)).status, 200);
  await sleepMs(250);
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", wait: false }, key: "del-1" }, timing), refusedWith("computer_unavailable"));
  assert.deepEqual(walkRows(routes), [], "the stop was swept");
  assert.equal(routes.runs.has(attemptId(first, 1)), false, "no next attempt, the stop gone or not");
  assert.equal(routes.bodies.length, 1, "no new start");
});

test("a first read after the walk deadline saves the runner phase before cancellation and lists the timeout", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const timing = { walkMs: 5_000 };
  const routes = fakeRoutes({
    script: { "faux-dial": [{ ...STARTING, claim: {} }] },
    startPhase: async (id) => routes.runs.get(id).cancelled ? "Released" : "Preparing the desktop image",
  });
  const { id } = (await routes.route("startHeldComputer", { body: { kind: "desktop", wait: false } }, timing)).body;
  t.mock.timers.tick(timing.walkMs + 1);
  const read = () => routes.route("getHeldComputer", { id }, timing);
  const timedOut = (error) => {
    assert.equal(error.code, "computer_unavailable");
    assert.equal(error.extra.details.tried[0].outcome, "not up within the start's 5 s (Preparing the desktop image)");
    return true;
  };
  await assert.rejects(read(), timedOut);
  assert.equal(routes.runs.get(id).cancelled, true);
  await assert.rejects(read(), timedOut);
  const listed = (await routes.route("listHeldComputers")).body.computers;
  assert.deepEqual(listed.map((one) => [one.id, one.state, one.ended_by]), [[id, "ended", "start_timeout"]]);
});

test("a walk past its deadline is over: the attempt on is let go, nothing more is made, and its record is swept by a later start", async () => {
  const timing = { pollMs: 5, startMs: 1_000, walkMs: 100 };
  const { routes, first, plan } = await threeWay([[FAILED], [STARTING], [UP]], timing);
  assert.equal((await routes.route("getHeldComputer", { id: first }, timing)).body.provider, plan[1], "moved on: a record is written");
  assert.equal(walkRows(routes).length, 1);
  await sleepMs(150);
  await assert.rejects(routes.route("getHeldComputer", { id: first }, timing), (error) => (assert.equal(error.code, "computer_unavailable"), assert.match(error.message, /within .*0\.1 s/), true));
  assert.ok(routes.runs.get(attemptId(first, 1)).cancelled, "the attempt on was let go");
  assert.equal(routes.bodies.length, 2, "no third attempt");
  await sleepMs(100);
  await routes.route("startHeldComputer", { body: { kind: "sandbox", wait: false } }, timing);
  assert.deepEqual(walkRows(routes), [], "swept");
});

test("a conformance pass more than 14 days before the table's newest row drops its provider; a row with no pass is offered last, demoted saying why", async (t) => {
  const old = new Date(Date.now() - 20 * DAY_MS).toISOString();
  const { server } = await heldServer(t, { table: tableNow().map((row) => (row.provider === "faux-dial" ? { ...row, conformancePassedAt: old } : row)) });
  const desktop = (await server.api("GET", "/computers/providers?kind=desktop")).body;
  assert.deepEqual(desktop.picks.map((one) => one.provider), ["faux-desktop"]);
  assert.match(desktop.skipped.find((one) => one.provider === "faux-dial").reason, /last passed conformance on .*days before the table's newest measurement .*more than 14/);
  assert.equal(desktop.picks[0].demoted, null);

  const unpassed = tableNow().map((row) => (row.provider === "faux-dial" ? { ...row, conformancePassedAt: undefined } : row));
  const demoted = (await (await heldServer(t, { table: unpassed })).server.api("GET", "/computers/providers?kind=desktop")).body;
  assert.deepEqual(demoted.picks.map((one) => [one.provider, one.demoted]), [["faux-desktop", null], ["faux-dial", "its desktop has no conformance pass on record"]], JSON.stringify(demoted));
  assert.deepEqual(demoted.skipped.filter((one) => one.provider === "faux-dial"), []);
});

test("GET /computers/providers on a server whose clock is past the shipped table's date: modal and daytona still lead, and each pick shows its age_days", async () => {
  const sandbox = async (now) => (await fakeRoutes({ kind: "sandbox", ready: ["daytona", "e2b", "modal"], providers: async () => PROVIDERS, table: ROUTE_TABLE, now }).route("listComputerProviders", { query: new URLSearchParams({ kind: "sandbox" }) })).body;
  const later = await sandbox(() => new Date("2027-06-01T00:00:00Z"));
  assert.deepEqual(later.picks.map((one) => [one.provider, one.unmeasured, one.age_days]), [["modal", false, 177], ["daytona", false, 177], ["e2b", true, null]], JSON.stringify(later));
  assert.deepEqual(later.skipped.filter((one) => /conformance/.test(one.reason)), [], "no provider is skipped for its pass's age");
  const modal = ROUTE_TABLE.find((row) => row.provider === "modal");
  assert.deepEqual([later.picks[0].measured_at, later.picks[0].conformance_passed_at, later.picks[0].demoted], [modal.measuredAt, modal.conformancePassedAt, null]);
  // The same answer at the table's own date, but for age_days.
  const then = await sandbox(() => new Date("2026-12-06T00:00:00Z"));
  assert.deepEqual(then.picks.map((one) => [one.provider, one.age_days]), [["modal", 0], ["daytona", 0], ["e2b", null]]);
  assert.deepEqual(then.picks.map(({ age_days, ...rest }) => rest), later.picks.map(({ age_days, ...rest }) => rest));
});

// ---- Named volumes ----

// The shipped providers, Modal's sandboxes alone keeping named volumes; VOLUMES_TWO gives Daytona's sandboxes some too,
// for the tests that need a second provider that keeps them.
const VOLUME_PROVIDERS = { kind: "sandbox", ready: ["daytona", "e2b", "modal"], providers: async () => PROVIDERS, table: [] };
const VOLUMES_TWO = {
  ...VOLUME_PROVIDERS,
  providers: async () => PROVIDERS.map((one) => (one.id === "daytona" ? { ...one, capabilities: one.capabilities.map((c) => (c.kind === "linux" ? { ...c, volumes: { via: "test volumes" } } : c)) } : one)),
};

test("needs.volumes: only providers that keep named volumes are picks, the first alone is tried (no fallback), the volumes go into the run's computer, and the name is kept as that provider's", async () => {
  const shipped = (await fakeRoutes(VOLUME_PROVIDERS).route("listComputerProviders", { query: new URLSearchParams({ kind: "sandbox", volumes: "true" }) })).body;
  assert.deepEqual(shipped.picks.map((one) => one.provider), ["modal"]);
  assert.match(shipped.skipped.find((one) => one.provider === "daytona").reason, /mounts no named volumes/);
  assert.match(shipped.picks[0].volumes, /Modal Volumes/);
  const routes = fakeRoutes({ ...VOLUMES_TWO, script: { modal: [FAILED], daytona: [FAILED] } });
  const listed = (await routes.route("listComputerProviders", { query: new URLSearchParams({ kind: "sandbox", volumes: "true" }) })).body;
  assert.deepEqual(listed.picks.map((one) => one.provider).sort(), ["daytona", "modal"]);
  assert.match(listed.skipped.find((one) => one.provider === "e2b").reason, /mounts no named volumes/);

  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { volumes: { "/data": "cache-1" } } } }), refusedWith("computer_unavailable"));
  assert.equal(routes.bodies.length, 1, "no other provider is tried: a volume made on one is not on the next");
  const [body] = routes.bodies;
  assert.deepEqual(body.definition.computer.volumes, { "/data": "cache-1" });
  assert.equal((await routes.walks.get(volumeRow("cache-1"))).provider, body.definition.computer.provider);
});

test("needs.volumes: a name kept before pins the start to its provider (why volumes); a provider named that is not its, two providers' volumes at once, a path not allowed or a desktop are 422 with no run made", async () => {
  const routes = fakeRoutes({ ...VOLUMES_TWO, script: { modal: [UP], daytona: [UP] } });
  await routes.walks.putIfAbsent(volumeRow("on-daytona"), { name: "on-daytona", provider: "daytona", created_at: "2026-12-01T00:00:00.000Z" });
  await routes.walks.putIfAbsent(volumeRow("on-modal"), { name: "on-modal", provider: "modal", created_at: "2026-12-01T00:00:00.000Z" });
  const got = await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { volumes: { "/data": "on-daytona", "/cache": "fresh" } } } });
  assert.equal(got.status, 201, JSON.stringify(got.body));
  assert.equal(got.body.provider, "daytona");
  assert.equal(got.body.why, "volumes");
  assert.equal((await routes.walks.get(volumeRow("fresh"))).provider, "daytona", "a new name with it is kept on the same provider");
  assert.deepEqual(routes.bodies[0].definition.computer.volumes, { "/cache": "fresh", "/data": "on-daytona" });

  const made = routes.bodies.length;
  const refusal = async (body, field) => {
    await assert.rejects(routes.route("startHeldComputer", { body }), (error) => (assert.equal(error.code, "input_invalid", error.message), assert.equal(error.extra?.fields?.[0]?.field ?? error.fields?.[0]?.field, field, JSON.stringify(error)), true));
  };
  await refusal({ kind: "sandbox", provider: "modal", needs: { volumes: { "/data": "on-daytona" } } }, "provider");
  await refusal({ kind: "sandbox", needs: { volumes: { "/a": "on-daytona", "/b": "on-modal" } } }, "needs.volumes");
  await refusal({ kind: "sandbox", needs: { volumes: { "/proc/x": "v" } } }, "needs.volumes");
  await refusal({ kind: "sandbox", needs: { volumes: { "/data": "../up" } } }, "needs.volumes");
  await refusal({ kind: "desktop", needs: { volumes: { "/data": "v" } } }, "needs.volumes");
  // A name of 48 characters or more: never named at the provider, where the owner's tag goes before it (volume-owner.ts).
  await refusal({ kind: "sandbox", needs: { volumes: { "/data": "v".repeat(48) } } }, "needs.volumes");
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { volumes: { "/data": "v".repeat(63) } } } }), (error) => (assert.match(JSON.stringify(error.extra ?? error.fields ?? error.message), /47 at most/), true));
  assert.equal(routes.bodies.length, made, "no run made for a refusal");
});

test("GET /computers/volumes lists each kept volume with the computers not ended that mount it; DELETE is 409 volume_in_use while one does, deletes it on its provider once let go, 404 for a name not kept", async () => {
  const deleted = [];
  const routes = fakeRoutes({ ...VOLUME_PROVIDERS, script: { modal: [UP], daytona: [UP] }, deleteVolume: async (provider, name) => (deleted.push([provider, name]), { deleted: true }) });
  const got = await routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "modal", needs: { volumes: { "/data": "shared" } } } });
  assert.equal(got.status, 201, JSON.stringify(got.body));
  const list = (await routes.route("listComputerVolumes")).body.volumes;
  assert.deepEqual(list.map(({ created_at, ...rest }) => rest), [{ name: "shared", provider: "modal", size_bytes: null, mounted_by: [got.body.id] }]);
  assert.ok(!Number.isNaN(Date.parse(list[0].created_at)));

  await assert.rejects(routes.route("deleteComputerVolume", { id: "shared" }), (error) => (assert.equal(error.code, "volume_in_use"), assert.deepEqual(error.extra.details.ids, [got.body.id]), true));
  assert.deepEqual(deleted, [], "nothing deleted while mounted");
  await routes.route("releaseHeldComputer", { id: got.body.id });
  const gone = await routes.route("deleteComputerVolume", { id: "shared" });
  assert.deepEqual(gone.body, { name: "shared", provider: "modal", deleted: true });
  assert.deepEqual(deleted, [["modal", atProvider("shared")]]);
  assert.deepEqual((await routes.route("listComputerVolumes")).body.volumes, []);
  await assert.rejects(routes.route("deleteComputerVolume", { id: "shared" }), refusedWith("not_found"));
});

test("a volume's name is its owner's: a workspace and the server's own each start a computer on \"shared-cache\", and each lists, mounts and deletes its own alone; another owner's name is 404", async () => {
  const deleted = [];
  const routes = fakeRoutes({ ...VOLUME_PROVIDERS, script: { modal: [UP] }, deleteVolume: async (provider, name) => (deleted.push([provider, name]), { deleted: true }) });
  const start = { body: { kind: "sandbox", provider: "modal", needs: { volumes: { "/data": "shared-cache" } } } };
  const a = await inWorkspace("ws-a", () => routes.route("startHeldComputer", start));
  const server = await routes.route("startHeldComputer", start);
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal(server.status, 201, JSON.stringify(server.body));
  assert.ok(await routes.walks.get(volumeRow("shared-cache", "ws-a")), "the workspace's row, under its tag");
  assert.ok(await routes.walks.get(volumeRow("shared-cache")), "and the server's own, apart");
  const listed = async (workspace) => (await inWorkspace(workspace, () => routes.route("listComputerVolumes"))).body.volumes.map(({ name, mounted_by }) => [name, mounted_by]);
  assert.deepEqual(await listed("ws-a"), [["shared-cache", [a.body.id]]], "the workspace lists its own, mounted by its computer alone");
  assert.deepEqual(await listed(undefined), [["shared-cache", [server.body.id]]], "the server's own lists its own");
  assert.deepEqual(await listed("ws-b"), [], "a third owner has none");
  await assert.rejects(inWorkspace("ws-b", () => routes.route("deleteComputerVolume", { id: "shared-cache" })), refusedWith("not_found"));
  // The workspace's computer let go, its volume deletes, whatever the server's own computer mounts: another volume.
  await inWorkspace("ws-a", () => routes.route("releaseHeldComputer", { id: a.body.id }));
  const gone = await inWorkspace("ws-a", () => routes.route("deleteComputerVolume", { id: "shared-cache" }));
  assert.deepEqual(gone.body, { name: "shared-cache", provider: "modal", deleted: true });
  assert.deepEqual(deleted, [["modal", atProvider("shared-cache", "ws-a")]], "the workspace's own volume at the provider, never the server's");
  assert.notEqual(atProvider("shared-cache", "ws-a"), atProvider("shared-cache"));
  assert.deepEqual(await listed(undefined), [["shared-cache", [server.body.id]]], "the server's own stays");
  await assert.rejects(routes.route("deleteComputerVolume", { id: "shared-cache" }), (error) => (assert.equal(error.code, "volume_in_use"), assert.deepEqual(error.extra.details.ids, [server.body.id]), true));
});

test("a volume outlives the computer that mounted it: once that one ended, the volume stays listed with no mounter, the next start naming it mounts it on the same provider, and only then is the delete refused again", async () => {
  const routes = fakeRoutes({ ...VOLUMES_TWO, script: { modal: [UP], daytona: [UP] } });
  const first = await routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "daytona", needs: { volumes: { "/data": "kept" } } } });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  await routes.route("releaseHeldComputer", { id: first.body.id });
  assert.equal(routes.runs.get(first.body.id).cancelled, true, "the first computer ended");
  const volumes = (await routes.route("listComputerVolumes")).body.volumes;
  assert.deepEqual(volumes.map(({ name, provider, mounted_by }) => [name, provider, mounted_by]), [["kept", "daytona", []]], "kept, mounted by none");

  const next = await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { volumes: { "/mnt/again": "kept" } } } });
  assert.equal(next.status, 201, JSON.stringify(next.body));
  assert.deepEqual([next.body.provider, next.body.why], ["daytona", "volumes"], "on the provider that has it");
  assert.deepEqual(routes.bodies.at(-1).definition.computer.volumes, { "/mnt/again": "kept" });
  await assert.rejects(routes.route("deleteComputerVolume", { id: "kept" }), (error) => (assert.deepEqual(error.extra.details.ids, [next.body.id]), true));
});

test("a provider whose machines dial this server mounts no named volumes: its pick says none, the router skips it in words naming its connect setting and exec, and a start naming it with volumes is 409 computer_unavailable before any run is made", async () => {
  const dialed = async () => (await registryHere({ PROVIDERS }, async () => undefined, (id) => (id === "modal" ? { connect: "dial" } : {}))).PROVIDERS;
  const routes = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["modal", "daytona"], providers: dialed, table: [] });
  const listed = (await routes.route("listComputerProviders", { query: new URLSearchParams({ kind: "sandbox" }) })).body;
  assert.equal(listed.picks.find((one) => one.provider === "modal")?.volumes, null, JSON.stringify(listed));
  const words = /Modal's machines here dial this server.*modalConnect to exec/;
  const asked = (await routes.route("listComputerProviders", { query: new URLSearchParams({ kind: "sandbox", volumes: "true" }) })).body;
  assert.match(asked.skipped.find((one) => one.provider === "modal")?.reason ?? "", words, JSON.stringify(asked));
  for (const body of [{ kind: "sandbox", provider: "modal", needs: { volumes: { "/data": "v1" } } }, { kind: "sandbox", needs: { volumes: { "/data": "v1" } } }]) {
    await assert.rejects(routes.route("startHeldComputer", { body }), (error) => (assert.equal(error.code, "computer_unavailable"), assert.match(error.message + JSON.stringify(error.extra ?? {}), words), true), JSON.stringify(body));
  }
  assert.deepEqual(routes.bodies, [], "no run made");
  assert.equal(await routes.walks.get(volumeRow("v1")), undefined, "no volume kept");
});

test("a volume being deleted is marked first: a start naming it meanwhile is 409 volume_busy (retryable) and makes no run; the delete then ends, the row gone; a provider delete that fails clears the mark", async () => {
  let entered;
  const inDelete = new Promise((resolve) => (entered = resolve));
  let finish;
  const held = new Promise((resolve) => (finish = resolve));
  let failing = false;
  const routes = fakeRoutes({
    ...VOLUME_PROVIDERS,
    script: { modal: [UP, UP] },
    deleteVolume: async () => {
      if (failing) throw new ApiError("upstream_failed", "modal did not delete volume shared: try later");
      entered();
      await held;
      return { deleted: true };
    },
  });
  const got = await routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "modal", needs: { volumes: { "/data": "shared" } } } });
  await routes.route("releaseHeldComputer", { id: got.body.id });

  failing = true;
  await assert.rejects(routes.route("deleteComputerVolume", { id: "shared" }), refusedWith("upstream_failed"));
  const again = await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { volumes: { "/data": "shared" } } } });
  assert.equal(again.status, 201, `a failed delete left no mark: ${JSON.stringify(again.body)}`);
  await routes.route("releaseHeldComputer", { id: again.body.id });

  failing = false;
  const deleting = routes.route("deleteComputerVolume", { id: "shared" });
  await inDelete;
  const made = routes.bodies.length;
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { volumes: { "/data": "shared" } } } }), (error) => {
    assert.equal(error.code, "volume_busy", error.message);
    assert.match(error.message, /shared is being deleted/);
    assert.equal(error.body("r").error.retryable, true);
    return true;
  });
  assert.equal(routes.bodies.length, made, "no run made for it");
  finish();
  assert.deepEqual((await deleting).body, { name: "shared", provider: "modal", deleted: true });
  assert.equal(await routes.walks.get(volumeRow("shared")), undefined, "the row went with the volume");
});

test("a start whose volumes are reserved part way (one free, one being deleted) is volume_busy and releases what it took: the free one deletes at once", async () => {
  const deleted = [];
  const routes = fakeRoutes({ ...VOLUME_PROVIDERS, script: { modal: [UP] }, deleteVolume: async (provider, name) => (deleted.push(name), { deleted: true }) });
  const at = new Date().toISOString();
  await routes.walks.putIfAbsent(volumeRow("free-a"), { name: "free-a", provider: "modal", created_at: at });
  await routes.walks.putIfAbsent(volumeRow("gone-b"), { name: "gone-b", provider: "modal", created_at: at, deleting: Date.now() });
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { volumes: { "/a": "free-a", "/b": "gone-b" } } } }), (error) => (assert.equal(error.code, "volume_busy"), assert.match(error.message, /gone-b is being deleted/), true));
  assert.deepEqual(routes.bodies, [], "no run made");
  assert.deepEqual((await routes.route("deleteComputerVolume", { id: "free-a" })).body, { name: "free-a", provider: "modal", deleted: true }, "free-a holds no mark of that start");
  assert.deepEqual(deleted, [atProvider("free-a")]);
});

test("each start's volume reservation is its own: one start failing clears its own mark alone, and a delete stays refused while another start holding the volume has no run yet", async () => {
  let entered;
  const inCreate = new Promise((resolve) => (entered = resolve));
  let finish;
  const held = new Promise((resolve) => (finish = resolve));
  const deleted = [];
  const routes = fakeRoutes({
    ...VOLUME_PROVIDERS,
    script: { modal: [UP] },
    deleteVolume: async (provider, name) => (deleted.push(name), { deleted: true }),
    // Start A's create, held until the test lets it answer.
    fail: async ({ method, path }) => {
      if (method === "POST" && path === "/runs" && routes.bodies.length === 0) {
        entered();
        await held;
      }
      return undefined;
    },
  });
  const at = new Date().toISOString();
  await routes.walks.putIfAbsent(volumeRow("shared"), { name: "shared", provider: "modal", created_at: at });
  await routes.walks.putIfAbsent(volumeRow("gone-b"), { name: "gone-b", provider: "modal", created_at: at, deleting: Date.now() });
  const a = routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { volumes: { "/data": "shared" } } } });
  await inCreate;
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { volumes: { "/a": "shared", "/b": "gone-b" } } } }), (error) => error.code === "volume_busy" && /gone-b is being deleted/.test(error.message));
  await assert.rejects(routes.route("deleteComputerVolume", { id: "shared" }), (error) => (assert.equal(error.code, "volume_busy", error.message), assert.match(error.message, /a start naming volume shared is on its way/), true), "A's mark stands though B cleared its own");
  assert.deepEqual(deleted, []);
  finish();
  const started = await a;
  assert.equal(started.status, 201, JSON.stringify(started.body));
  await assert.rejects(routes.route("deleteComputerVolume", { id: "shared" }), (error) => error.code === "volume_in_use", "its run made, it mounts it");
  assert.deepEqual(Object.keys((await routes.walks.get(volumeRow("shared"))).naming ?? {}), [], "no mark left once both answered");
});

test("a delete while a start naming the volume is on its way (its run not made yet) is 409 volume_busy, nothing deleted", async () => {
  const deleted = [];
  let during;
  const routes = fakeRoutes({
    ...VOLUME_PROVIDERS,
    script: { modal: [UP, UP] },
    deleteVolume: async (provider, name) => (deleted.push([provider, name]), { deleted: true }),
    // The second start's create: a delete is tried before it lands.
    fail: async ({ method, path }) => {
      if (method === "POST" && path === "/runs" && during === undefined && routes.bodies.length === 1) during = await routes.route("deleteComputerVolume", { id: "shared" }).then(() => "deleted", (error) => error.code);
      return undefined;
    },
  });
  const first = await routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "modal", needs: { volumes: { "/data": "shared" } } } });
  await routes.route("releaseHeldComputer", { id: first.body.id });
  const second = await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { volumes: { "/data": "shared" } } } });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(during, "volume_busy");
  assert.deepEqual(deleted, []);
  await assert.rejects(routes.route("deleteComputerVolume", { id: "shared" }), (error) => error.code === "volume_in_use", "once its run is made, it mounts it");
});

test("a start that reserves a volume, makes its run and clears its mark between a delete's read of the row and its deleting mark is seen: the row reads as it was, yet the delete is 409 volume_in_use, nothing deleted, the row kept", async () => {
  const deleted = [];
  const routes = fakeRoutes({ ...VOLUME_PROVIDERS, script: { modal: [UP] }, deleteVolume: async (provider, name) => (deleted.push([provider, name]), { deleted: true }) });
  const row = { name: "shared", provider: "modal", created_at: new Date().toISOString() };
  await routes.walks.putIfAbsent(volumeRow("shared"), row);
  // The delete's deleting mark, held until a whole start ran: that start puts its mark on the row and takes it off once
  // its run is made, so the row reads again exactly as the delete first read it.
  const replaceIf = routes.walks.replaceIf;
  let raced;
  routes.walks.replaceIf = async (key, was, value) => {
    if (raced === undefined && key === volumeRow("shared") && value?.deleting !== undefined) {
      raced = await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { volumes: { "/data": "shared" } } } });
    }
    return replaceIf(key, was, value);
  };
  await assert.rejects(routes.route("deleteComputerVolume", { id: "shared" }), (error) => (assert.equal(error.code, "volume_in_use", error.message), assert.deepEqual(error.extra.details.ids, [raced.body.id]), true));
  assert.equal(raced.status, 201, JSON.stringify(raced.body));
  assert.deepEqual(deleted, [], "the provider's delete is never called for a volume a computer mounts");
  assert.deepEqual(await routes.walks.get(volumeRow("shared")), row, "the row is kept, no deleting mark left on it");
});

test("a start naming a volume while its delete reads which computers mount it is 409 volume_busy and makes no run: the mark is taken before that read, so the delete that follows deletes no volume a computer mounts", async () => {
  const deleted = [];
  let raced;
  const routes = fakeRoutes({
    ...VOLUME_PROVIDERS,
    script: { modal: [UP] },
    deleteVolume: async (provider, name) => (deleted.push([provider, name]), { deleted: true }),
    // The delete's read of the runs not ended: a whole start runs inside it, and the list answers as it was read first.
    fail: async ({ method, path }) => {
      if (method !== "GET" || path !== "/runs" || raced !== undefined) return undefined;
      raced = "racing";
      raced = await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { volumes: { "/data": "shared" } } } }).then((got) => got.status, (error) => error.code);
      return answer(200, { runs: [], next_cursor: null });
    },
  });
  await routes.walks.putIfAbsent(volumeRow("shared"), { name: "shared", provider: "modal", created_at: new Date().toISOString() });
  const gone = await routes.route("deleteComputerVolume", { id: "shared" });
  assert.equal(raced, "volume_busy", "the start met the deleting mark");
  assert.deepEqual(routes.bodies, [], "no run made");
  assert.deepEqual(gone.body, { name: "shared", provider: "modal", deleted: true });
  assert.deepEqual(deleted, [["modal", atProvider("shared")]]);
});

test("DELETE /computers/volumes/{name}: a computer not ended whose read fails (not a 404) stops the delete; nothing is deleted on a check that did not finish", async () => {
  const deleted = [];
  let failing;
  const routes = fakeRoutes({
    ...VOLUME_PROVIDERS,
    script: { modal: [UP] },
    deleteVolume: async (provider, name) => (deleted.push([provider, name]), { deleted: true }),
    fail: ({ method, path }) => (method === "GET" && path === `/runs/${failing}` ? answer(503, { error: { code: "unavailable", message: "the store is not answering" } }) : undefined),
  });
  const got = await routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "modal", needs: { volumes: { "/data": "shared" } } } });
  assert.equal(got.status, 201, JSON.stringify(got.body));
  failing = got.body.id;
  const stopped = await routes.route("deleteComputerVolume", { id: "shared" });
  assert.equal(stopped.status, 503, "the failed read is passed on as it is");
  assert.deepEqual(deleted, [], "a mounter that could not be read is no permission to delete");
  failing = undefined;
  await assert.rejects(routes.route("deleteComputerVolume", { id: "shared" }), (error) => (assert.equal(error.code, "volume_in_use"), true));
});

test("a provider whose machines dial this server takes no caller image, a name, an im- id or a spec: its pick lists no own_images, the router skips it saying why, and a start that names it is refused before any run is made, naming its connect setting and exec", async () => {
  const dialed = async () => (await registryHere({ PROVIDERS }, async () => undefined, (id) => (id === "modal" ? { connect: "dial" } : {}))).PROVIDERS;
  const routes = fakeRoutes({ script: { modal: [UP] }, kind: "sandbox", ready: ["modal", "daytona"], providers: dialed, table: [] });
  const listed = (await routes.route("listComputerProviders", { query: new URLSearchParams({ kind: "sandbox", provider: "modal" }) })).body;
  const pick = listed.picks.find((one) => one.provider === "modal");
  assert.equal(pick?.own_images, null, `a dial pick offers no image of the caller's: ${JSON.stringify(listed)}`);
  const words = /Modal's machines here dial this server.*agentrun-dial.*modalConnect.*exec/;
  for (const image of ["python:3.12-slim", "im-AbCdEf0123456789", { from: "python:3.12-slim", build: ["pip install requests"] }]) {
    const routed = (await routes.route("listComputerProviders", { query: new URLSearchParams({ kind: "sandbox", ...(typeof image === "string" ? { image } : {}) }) })).body;
    if (typeof image === "string") assert.match(routed.skipped.find((one) => one.provider === "modal")?.reason ?? "", words, JSON.stringify(routed));
    await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "modal", needs: { image } } }), (error) => {
      assert.equal(error.code, "computer_unavailable");
      assert.match(error.message, words);
      return true;
    }, JSON.stringify(image));
  }
  assert.deepEqual(routes.bodies, [], "no run made: nothing was created");
  // Its own image (none asked) still starts there.
  const own = await routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "modal" } });
  assert.equal(own.status, 201, JSON.stringify(own.body));
});

test("a start without an image reports the image its claim prepared, including on replay and read", async () => {
  const routes = fakeRoutes({ script: { modal: [STARTING, UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const ask = { body: { kind: "sandbox", wait: false }, key: "prepared" };
  const pending = await routes.route("startHeldComputer", ask);
  assert.equal(pending.status, 202);
  assert.equal(pending.body.image, null);
  await keepStartedImage({ put: (key, value) => routes.walks.putIfAbsent(key, value) }, pending.body.id, "im-prepared");
  const up = await routes.route("startHeldComputer", ask);
  assert.equal(up.status, 201);
  assert.deepEqual(up.body.image, { ref: "im-prepared", id: "im-prepared" });
  assert.deepEqual((await routes.route("getHeldComputer", { id: up.body.id })).body.image, up.body.image);
  assert.equal(routes.bodies.length, 1);
});

test("computers_list names the image each computer started from, as its start and its read do: a size's pinned snapshot, the image its claim prepared where none was asked, null where none is known", async () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  const runOf = (runId, computer) => ({ run_id: runId, status: "running", created_at: new Date(now - 60_000).toISOString(), labels: { "agentrun.mcp": "computer" }, computer: { kind: "sandbox", held: { state: "waiting", minutes: 10, agent: false }, ...computer } });
  const runs = { sized: runOf("sized", { provider: "daytona", image: "daytona-medium" }), prepared: runOf("prepared", { provider: "modal" }), unknown: runOf("unknown", { provider: "modal" }) };
  const reply = (body) => ({ status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
  const call = async ({ method, path }) => reply(method === "GET" && path === "/runs" ? { runs: Object.values(runs), next_cursor: null } : runs[path.split("/").at(-1)]);
  const walks = memoryWalks();
  await keepStartedImage({ put: (key, value) => walks.putIfAbsent(key, value) }, "prepared", "im-prepared");
  const deps = { providers: async () => [], ready: async () => ({ ok: true }), table: [], now: () => new Date(now), walks, runnerEnds: async () => ({}), intervals: async () => [] };
  const listed = (await heldComputersRoute("listHeldComputers", call, deps, { query: new URLSearchParams() })).body.computers;
  assert.deepEqual(listed.map((one) => [one.id, one.image]), [["sized", { ref: "daytona-medium", id: "daytona-medium" }], ["prepared", { ref: "im-prepared", id: "im-prepared" }], ["unknown", null]], JSON.stringify(listed));
  for (const one of listed) assert.deepEqual(one.image, (await heldComputersRoute("getHeldComputer", call, deps, { id: one.id })).body.image, `${one.id}: the list and the read agree`);
});

test("needs.image as a spec: routed to a provider that builds one, its run's setting naming the spec and its walk label the spec's built name; the 202 and every read say {ref, id}, id null until the claim pins its build, then the pinned id; a bad spec or a spec for a desktop is a 422 by field, no run made", async () => {
  const spec = { from: "python:3.12-slim", build: ["pip install requests"], env: { APP_MODE: "eval" } };
  const routes = fakeRoutes({ script: { modal: [STARTING, UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const started = await routes.route("startHeldComputer", { body: { kind: "sandbox", wait: false, needs: { image: spec } } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.deepEqual(started.body.image, { ref: "python:3.12-slim", id: null }, "not built yet");
  assert.deepEqual(routes.bodies[0].definition.computer, { kind: "sandbox", provider: "modal", image: spec });
  assert.equal(routes.bodies[0].labels[WALK.image], builtImageName(spec));
  // A pin alone (another account's build, or another run's) is not this computer's image: id stays null.
  await pinImage(routes.walks, "modal", spec, { id: "im-other", account: "0123456789abcdef" }, undefined);
  assert.deepEqual((await routes.route("getHeldComputer", { id: started.body.id })).body.image, { ref: "python:3.12-slim", id: null }, "the shared pin is never read as this computer's");
  // The image its run's claim started from (computer-for-claim.ts builtImage: keepStartedImage), whatever the pin says after.
  await keepStartedImage({ put: (key, value) => routes.walks.putIfAbsent(key, value) }, started.body.id, "im-built1");
  await routes.walks.replaceIf(imageKey("modal", spec), await routes.walks.get(imageKey("modal", spec)), { id: "im-moved", account: "fedcba9876543210" });
  const up = await routes.route("getHeldComputer", { id: started.body.id });
  assert.deepEqual([up.status, up.body.provider, up.body.image], [200, "modal", { ref: "python:3.12-slim", id: "im-built1" }], JSON.stringify(up.body));
  // Reused by its id: a name, as it is.
  const again = await routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "modal", needs: { image: "im-built1" } } });
  assert.deepEqual(again.body.image, { ref: "im-built1", id: "im-built1" });
  assert.deepEqual(routes.bodies.at(-1).definition.computer, { kind: "sandbox", provider: "modal", image: "im-built1" });

  // A retry under a start's key matches its needs.image as it matches its name and max_seconds: the same spec (its env
  // in another order) is the same start, replayed; another spec, or the built image's id, is another computer, 409.
  const keyedSpec = fakeRoutes({ script: { modal: [UP, UP, UP] }, kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const one = await keyedSpec.route("startHeldComputer", { body: { kind: "sandbox", provider: "modal", needs: { image: spec } }, key: "img-1" });
  assert.equal(one.status, 201, JSON.stringify(one.body));
  const reordered = await keyedSpec.route("startHeldComputer", { body: { kind: "sandbox", provider: "modal", needs: { image: { env: { APP_MODE: "eval" }, build: ["pip install requests"], from: "python:3.12-slim" } } }, key: "img-1" });
  assert.deepEqual([reordered.status, reordered.body.id, reordered.body.why], [201, one.body.id, "replayed"], JSON.stringify(reordered.body));
  for (const image of [{ ...spec, build: ["pip install httpx"] }, builtImageName(spec)]) {
    await assert.rejects(keyedSpec.route("startHeldComputer", { body: { kind: "sandbox", provider: "modal", needs: { image } }, key: "img-1" }), (error) => error.code === "idempotency_mismatch", JSON.stringify(image));
  }

  // A start's identity tells a spec from its built image's name (Daytona's and E2B's id is that name): a reuse by id is
  // another definition, never one that "already ran with a different definition" (live 12-08, Daytona by id: 409).
  const external = (image) => attemptBody("sandbox", "daytona", { image }, undefined, "run-x", {}).external.id;
  assert.notEqual(external(spec), external(builtImageName(spec)));
  assert.equal(external(spec), external({ env: { APP_MODE: "eval" }, build: ["pip install requests"], from: "python:3.12-slim" }), "the env's order makes no other definition");

  const made = routes.bodies.length;
  for (const [body, field] of [
    [{ kind: "sandbox", needs: { image: { from: "python 3" } } }, "needs.image.from"],
    [{ kind: "sandbox", needs: { image: { from: "python:3.12-slim", build: ["a\nb"] } } }, "needs.image.build[0]"],
    [{ kind: "sandbox", needs: { image: { from: "python:3.12-slim", secrets: {} } } }, "needs.image.secrets"],
    [{ kind: "desktop", needs: { image: spec } }, "needs.image"],
  ]) {
    await assert.rejects(routes.route("startHeldComputer", { body }), (error) => {
      assert.equal(error.code, "input_invalid", `${error.code}: ${error.message}`);
      assert.deepEqual(error.extra.fields.map((one) => one.field), [field], JSON.stringify(error.extra.fields));
      return true;
    });
  }
  assert.equal(routes.bodies.length, made, "no run made");
});

test("a held GPU start carries both minimums through the claim to the live catalog choice", async () => {
  const { fakeLambda, offer } = await import("../../computer/test/fake-lambda.mjs");
  const { create } = await import("../../computer/dist/lambda.js");
  const { resolveComputer } = await import("../dist/workspace/index.js");
  const { KINDS } = await import("./workspace-kinds-fixture.mjs");
  const f = fakeLambda();
  // All three shapes are smaller than the static listing. The two cheaper ones each miss one minimum.
  for (const [name, cpus, memory, price] of [["gpu_1x_gh200", 7, 48, 100], ["gpu_1x_gh200_sxm", 12, 32, 110], ["gpu_1x_gh200_sxm2", 12, 48, 120]]) {
    const row = offer(name, ["west"], price);
    Object.assign(row.instance_type.specs, { vcpus: cpus, memory_gib: memory });
    f.types[name] = row;
  }
  const { host } = await create(f.options);
  const routes = fakeRoutes({ kind: "sandbox", providers: async () => PROVIDERS, ready: ["lambda"] });
  const gpu = { type: "GH200", count: 1 };
  const body = { kind: "sandbox", provider: "lambda", wait: false, needs: { gpu, cpus: 8, memory_gb: 32.1 } };
  await routes.route("startHeldComputer", { body });
  const { definition, run_id } = routes.bodies[0];
  const ctx = { timeoutMs: 900_000 };
  let minimums;
  const resolved = await resolveComputer(definition.computer, 2, KINDS, {
    keysOf: async () => ({ LAMBDA_API_KEY: f.options.apiKey }),
    launch: async (entry, spec) => {
      minimums = spec.size;
      const { id } = await host.create({
        name: "computer-0123456789ab", labels: { "agentrun.run": run_id, "agentrun.epoch": "1" },
        image: entry.defaultImage.sandbox, gpu: spec.gpu, ...spec.size,
        backstopAt: new Date(f.now + ctx.timeoutMs).toISOString(), lifetimeMs: ctx.timeoutMs,
      }, ctx);
      return { id, client: { call: () => assert.fail("no guest calls") }, release: () => host.delete(id, ctx) };
    },
  }, { noFolder: true });
  assert.equal(resolved.refused, undefined);
  const held = await resolved.start({});
  await held.release();
  assert.deepEqual(f.launches.map((one) => one.instance_type_name), ["gpu_1x_gh200_sxm2"]);
  assert.deepEqual(minimums, { cpus: 8, memoryMb: 32871 });
  assert.deepEqual(definition.computer, { kind: "sandbox", provider: "lambda", gpu, cpus: 8, memory_mb: 32871 });
});

test("a named size still sends its fitted dimensions while a GPU shape only sends explicit minimums", async () => {
  const start = async (provider, needs) => {
    const routes = fakeRoutes({ kind: "sandbox", providers: async () => PROVIDERS, ready: [provider] });
    await routes.route("startHeldComputer", { body: { kind: "sandbox", provider, needs, wait: false } });
    return routes.bodies[0].definition.computer;
  };
  const named = { kind: "sandbox", provider: "agent37", cpus: 4, memory_mb: 8192 };
  assert.deepEqual(await start("agent37", { size: "cpu-4x8" }), named);
  assert.deepEqual(await start("agent37", { cpus: 3, memory_gb: 7 }), named);
  const gpu = { type: "GH200", count: 1 };
  const base = { kind: "sandbox", provider: "lambda", gpu };
  assert.deepEqual(await start("lambda", { gpu }), base);
  assert.deepEqual(await start("lambda", { gpu, cpus: 8 }), { ...base, cpus: 8 });
  assert.deepEqual(await start("lambda", { gpu, memory_gb: 32.1 }), { ...base, memory_mb: 32871 });
});

test("a slow GPU provider shows its hourly basis and gets its declared boot window", async () => {
  const routes = fakeRoutes({ kind: "sandbox", providers: async () => PROVIDERS, ready: ["lambda"], script: { lambda: [STARTING] } });
  const query = new URLSearchParams({ kind: "sandbox", gpu_type: "GH200", gpu_count: "1" });
  const [pick] = (await routes.route("listComputerProviders", { query })).body.picks;
  assert.equal(pick.billing, "per hour, from launch");
  assert.equal(pick.usd_per_hour, 2.59);
  const body = { kind: "sandbox", provider: "lambda", wait: false, needs: { gpu: { type: "GH200", count: 1 } } };
  const { id } = (await routes.route("startHeldComputer", { body }, {})).body;
  routes.runs.get(id).created -= 29 * 60_000;
  assert.equal((await routes.route("getHeldComputer", { id }, {})).body.state, "starting");
  routes.runs.get(id).created -= 2 * 60_000;
  await assert.rejects(routes.route("getHeldComputer", { id }, {}), { code: "computer_unavailable" });
  assert.equal(routes.runs.get(id).cancelled, true);
});

test("network visibility follows the claim decision and distinguishes the vendor from the server", async () => {
  const { networkPolicy } = await import("../dist/computer-network.js");
  const hosts = ["pypi.org", "*.example.org"];
  const entry = { network: ["none", "open", "allow"] };
  const allow = { mode: "allow", managed_by: "server", hosts: ["*.example.org", "pypi.org"] };
  assert.deepEqual(networkPolicy("sandbox", entry, hosts, false), allow);
  assert.deepEqual(networkPolicy("desktop", entry, hosts, false), { mode: "open", managed_by: "server" });
  assert.deepEqual(networkPolicy("browser", entry, hosts, true), allow);
  assert.deepEqual(networkPolicy("desktop", entry, hosts, true), allow);
  assert.deepEqual(networkPolicy("sandbox", { network: ["none"] }, hosts, true), { mode: "none", managed_by: "server" });
  assert.deepEqual(networkPolicy("sandbox", entry, "none", true), { mode: "none", managed_by: "server" });
  assert.deepEqual(networkPolicy("phone", { network: ["open"] }, hosts, true), { mode: "unknown" });
  assert.deepEqual(networkPolicy("phone", { network: ["open"] }, hosts, false), { mode: "open", managed_by: "vendor" });
  assert.deepEqual(networkPolicy("sandbox", entry, undefined, true), { mode: "unknown" });
  assert.deepEqual(networkPolicy("sandbox", undefined, hosts, true), { mode: "unknown" });
  assert.deepEqual(networkPolicy("sandbox", {}, hosts, true), allow);
  assert.deepEqual(hosts, ["pypi.org", "*.example.org"]);
});

test("network visibility on discovery, start and read comes from the held launch", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_BOX_ALLOW: "PYPI.org,*.example.org,pypi.org" });
  const seam = claimSeam(await scratch(t));
  const data = join(await scratch(t), "agents");
  const boot = () => serve(t, { data, mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim });
  const server = await boot();
  const expected = { mode: "allow", managed_by: "server", hosts: ["*.example.org", "pypi.org"] };
  const offers = await server.api("GET", "/computers/providers?kind=desktop");
  assert.deepEqual(offers.body.picks.map(one => one.network), [expected, expected]);
  const held = await server.api("POST", "/computers/held", { kind: "desktop", provider: "faux-dial" });
  assert.equal(held.status, 201, JSON.stringify(held.body));
  assert.deepEqual(held.body.network, expected);
  await server.stop();
  process.env.AGENTRUN_BOX_ALLOW = "none";
  const path = "/computers/held/" + held.body.id;
  // Read the saved launch before the new runner can mark the original hold lost.
  const resume = Promise.withResolvers();
  const claim = seam.computerForClaim;
  seam.computerForClaim = async (...args) => {
    await resume.promise;
    return claim(...args);
  };
  const restarted = await boot();
  try {
    const now = await restarted.api("GET", "/computers/providers?kind=desktop");
    assert.deepEqual(now.body.picks.map(one => one.network.mode), ["none", "none"]);
    const read = await restarted.api("GET", path);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.id, held.body.id);
    assert.deepEqual(read.body.network, expected);
  } finally {
    resume.resolve();
  }
  await restarted.api("DELETE", path);
});

test("network visibility on a retry belongs to the new attempt and a legacy read never guesses", async () => {
  const first = { mode: "none", managed_by: "server" };
  const second = { mode: "allow", managed_by: "server", hosts: ["example.org"] };
  const saved = new Map();
  const routes = fakeRoutes({ script: { "faux-dial": [FAILED], "faux-desktop": [STARTING, STARTING, UP] },
    launchNetwork: async (id) => {
      if (!saved.size) {
        saved.set(id, first);
        saved.set(attemptId(id, 1), second);
      }
      return saved.get(id);
    } });
  const start = { body: { kind: "desktop", wait: false }, key: "network-1" };
  const pending = await routes.route("startHeldComputer", start);
  assert.deepEqual(pending.body.network, first);
  assert.deepEqual((await routes.route("startHeldComputer", start)).body.network, second);
  const up = await routes.route("startHeldComputer", { body: { kind: "desktop" }, key: start.key });
  assert.deepEqual(up.body.network, second);
  saved.delete(up.body.id);
  assert.deepEqual((await routes.route("getHeldComputer", { id: up.body.id })).body.network, { mode: "unknown" });
});

test("network visibility never reads another workspace's launch even if a lookup returns a foreign run", async () => {
  const policy = { mode: "allow", managed_by: "server", hosts: ["private.example.org"] };
  const routes = fakeRoutes({ script: { "faux-desktop": [UP] }, launchNetwork: async () => policy });
  const own = await inWorkspace("ws-a", () => routes.route("startHeldComputer", { body: { kind: "desktop", provider: "faux-desktop" } }));
  assert.deepEqual(own.body.network, policy);
  const foreign = await inWorkspace("ws-b", () => routes.route("getHeldComputer", { id: own.body.id }));
  assert.deepEqual(foreign.body.network, { mode: "unknown" });
  // An unscoped (operator) request reads every workspace's runs, so it sees the saved launch too.
  const operator = await routes.route("getHeldComputer", { id: own.body.id });
  assert.deepEqual(operator.body.network, policy);
});

test("a GPU and its size are visible in a read and both lists while starting, held and ended", async () => {
  const { computerTools } = await import("../dist/mcp-computers.js");
  const gpu = { type: "T4", count: 1 };
  const script = { modal: [STARTING] };
  const routes = fakeRoutes({ kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [], script });
  const body = { kind: "sandbox", provider: "modal", needs: { gpu, cpus: 2, memory_gb: 4 }, wait: false };
  const { id } = (await routes.route("startHeldComputer", { body })).body;
  const read = async () => (await routes.route("getHeldComputer", { id })).body;
  const verify = async (state) => {
    const { computers } = (await routes.route("listHeldComputers")).body;
    const tool = computerTools().find((one) => one.name === "computers_list");
    const list = await tool.run({}, { call: (request) => request.path === "/computers/held" ? answer(200, { computers }) : routes.call(request) });
    for (const row of [computers[0], list.structuredContent.computers[0], await read()]) {
      assert.deepEqual([row.id, row.state, row.gpu, row.size_text], [id, state, gpu, "1x T4, 2 CPU / 4 GB"]);
    }
  };
  await verify("starting");
  script.modal = [UP];
  await verify("waiting");
  script.modal = [{ status: "cancelled", computer: { held: { state: "released", why: "release" } } }];
  await verify("ended");
});

test("ordered GPU choices survive a retry on the same provider, and order belongs to the key", async () => {
  const order = [{ type: "H100", count: 8 }, { type: "H100", count: 1 }];
  const script = { modal: [FAILED] };
  const routes = fakeRoutes({ kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [], script });
  const body = { kind: "sandbox", provider: "modal", needs: { gpu: order }, wait: false };
  const key = "ordered";
  const first = await routes.route("startHeldComputer", { key, body });
  assert.equal(first.status, 202);
  await assert.rejects(routes.route("startHeldComputer", { key, body: { ...body, needs: { gpu: order.toReversed() } } }), { code: "idempotency_mismatch" });
  const next = await routes.route("startHeldComputer", { key, body });
  assert.equal(next.status, 202);
  assert.deepEqual([first.body.gpu, next.body.gpu], order);
  assert.match(first.body.size_text, /^8x H100/);
  assert.match(next.body.size_text, /^1x H100/);
  assert.deepEqual(routes.bodies.map((b) => b.definition.computer.gpu), order);
  script.modal = [UP];
  const done = await routes.route("startHeldComputer", { key, body });
  assert.deepEqual([done.body.id, done.body.gpu], [attemptId(first.body.id, 1), order[1]]);
  assert.equal(routes.bodies.length, 2);
});

test("GPU priority comes before provider ranking and skips unsupported choices without creating them", async () => {
  const gpu = [{ type: "unknown", count: 1 }, { type: "T4", count: 1 }, { type: "H100", count: 1 }];
  const routes = fakeRoutes({ kind: "sandbox", ready: ["modal", "daytona"], providers: async () => PROVIDERS, table: [], script: { modal: [FAILED], daytona: [UP] } });
  const got = await routes.route("startHeldComputer", { body: { kind: "sandbox", needs: { gpu } } });
  assert.deepEqual(routes.bodies.map((b) => b.definition.computer.gpu), gpu.slice(1));
  assert.deepEqual([got.body.provider, got.body.gpu], ["daytona", gpu[2]]);
});

test("ordered GPU exhaustion preserves the provider's actual capacity words, with no repeated launch for duplicates", async () => {
  const gpu = { type: "H100", count: 8 };
  const routes = fakeRoutes({ kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [],
    script: { modal: [{ ...FAILED, error: { code: "run_failed", message: "1x T4 has capacity in west" } }] } });
  const body = { kind: "sandbox", needs: { gpu: [gpu, gpu, { type: "H100", count: 4 }] } };
  await assert.rejects(routes.route("startHeldComputer", { body }), (e) => {
    assert.equal(e.code, "computer_unavailable");
    assert.match(e.message, /1x T4 has capacity in west/);
    return true;
  });
  assert.equal(routes.bodies.length, 2);
});

test("an empty or malformed GPU list makes no run, and the refusal names unsupported requests", async () => {
  const routes = fakeRoutes({ kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const ask = (gpu) => routes.route("startHeldComputer", { body: { kind: "sandbox", provider: "modal", needs: { gpu } } });
  for (const gpu of [[], [null], [[{ type: "H100", count: 1 }]], [{ type: "T4", count: 1 }, { type: "H100", count: 0 }]]) {
    await assert.rejects(ask(gpu), { code: "input_invalid" });
  }
  await assert.rejects(ask([{ type: "other", count: 1 }, { type: "missing", count: 2 }]), /other.*missing/);
  assert.equal(routes.bodies.length, 0);
});

test("a GPU order too large for a saved run label is refused before starting a run", async () => {
  const routes = fakeRoutes({ kind: "sandbox", ready: ["modal"], providers: async () => PROVIDERS, table: [] });
  const gpu = Array.from({ length: 64 }, (_, i) => ({ type: "H100", count: i + 1 }));
  await assert.rejects(routes.route("startHeldComputer", { body: { kind: "sandbox", wait: false, needs: { gpu } } }), (e) => {
    assert.equal(e.code, "input_invalid");
    assert.match(e.message, /gpu/i);
    return true;
  });
  assert.equal(routes.bodies.length, 0);
});
