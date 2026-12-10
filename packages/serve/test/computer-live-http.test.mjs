// A desktop's live view on the real runner path: a run of an agent whose computer is a desktop is claimed by the runner
// beside the server, composed as the CLI's runner composes it (runner/main.ts runnerComputers), its desktop made at the
// claim through the provider loader (a fake desktop: no vendor, no network), and its view opened there under the run's
// claim (computer-live.ts openClaimView). The agent looks at its desktop (computer_screenshot, the computer surface's tool);
// its second look waits inside the shot until the test lets it go. GET /computer is live with kind desktop and its link
// under /computer/live, for the owner's session alone; the computer viewer's page is served there under LIVE_CSP, and its
// socket is proxied to the runner's endpoint from this server's origin with the owner's cookie. Take over is a take-over
// row the runner applies to the run's hold: pending while the agent's look is in flight, then the person's, the agent's
// next look parked meanwhile; input reaches the desktop's watch; Hand back gives it back, the parked look runs, and the
// run ends, which closes the view. The token is in the owner's GET alone.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fakeDesktopProvider } from "./computer-live-support.mjs";
import { onComputerHold } from "../dist/runner/computer-journal.js";
import { connect } from "./fixtures/ws-client.mjs";
import { agent, call, clientOwnerSession, follow, scratch, serve, withEnv } from "./support.mjs";
import { raw, sqliteOnly } from "./store-target.mjs";

const FAUX = new URL("./fixtures/faux-desktop-look.mjs", import.meta.url).pathname;
/** Until `check()` holds, bounded; each try after the next turn of the timers. */
async function until(check, what, ms = 30_000) {
  for (const deadline = Date.now() + ms; !(await check());) {
    assert.ok(Date.now() < deadline, what);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const next = async (ws, type) => JSON.parse((await ws.until((m) => m.type === "text" && JSON.parse(m.data).type === type, 10_000)).item?.data ?? "null");

/** The runner answering at 127.0.0.2, another host for the server (Linux answers all of 127/8 on loopback): its live host
 *  on the runner, and its host among the server's runners'. */
const REMOTE = { AGENTRUN_RUNNER_LIVE_HOST: "127.0.0.2", AGENTRUN_RUNNER_HOSTS: "127.0.0.2" };
const LINUX_ONLY = process.platform === "linux" ? false : "127.0.0.2 answers as loopback on Linux alone";

test("a runner run's desktop registers its live view: GET /computer is live with kind desktop for the owner alone, the viewer's page and socket reach the runner's endpoint, and Take over, input and Hand back go through the run's hold", { timeout: 120_000 }, (t) => desktopRun(t));

test("the same on a runner on another host than its server: the viewer's row names the runner's host, and the server reaches it there", { timeout: 120_000, skip: LINUX_ONLY }, (t) => desktopRun(t, REMOTE));

// The run page's header takes and hands back through the routes (POST .../computer/take-over and .../hand-back, as the
// console's Screen tab does with hands=page), never through the viewer's socket, with the run a process of its own as
// the CLI's runner runs it (run-child-host.ts childLoops): its hold's changes are committed in the run's process, and
// the viewer is the runner's. The viewer already open on that page hears each change, drives once the person holds the
// desktop, and is held again once it is handed back, with no reopen.
test("a take and a hand-back through the routes reach the viewer already open, the run a process of its own: it hears the person's hold, its input goes through, and it hears the hand-back", { timeout: 120_000 }, async (t) => {
  withEnv(t, { E2B_API_KEY: "fake-test-key" }, ["E2B_API_KEY", "AGENTRUN_RUNNER_LIVE_HOST", "AGENTRUN_RUNNER_HOSTS"]);
  const desktop = fakeDesktopProvider({ holdShot: 2 });
  t.after(() => desktop.letGo());
  const server = await serve(t, { accounts: true, openSetup: true, faux: FAUX, computers: { load: desktop.load }, childRuns: {} });
  const owner = await clientOwnerSession(server);
  const asOwner = (method, p, body) => call(server.port, { method, path: p, headers: { cookie: owner.cookie, origin: owner.origin, ...(body ? { "content-type": "application/json" } : {}) }, body });
  assert.equal((await server.api("POST", "/agents", agent("desk", { computers: [{ kind: "desktop", provider: "e2b" }] }))).status, 201);
  const runId = (await server.api("POST", "/agents/desk/runs", { input: { content: "Look at the desktop." } })).body.run_id;
  const path = `/v2/runs/${runId}/computer`;
  await until(async () => (await asOwner("GET", path)).json?.state === "live", "the run's desktop went live");
  const [, id, token] = /^\/v2\/runs\/[^/]+\/computer\/live\/v\/([A-Za-z0-9_-]{22})#t=([A-Za-z0-9_-]{43})$/.exec((await asOwner("GET", path)).json.viewer ?? "") ?? [];
  const c = await connect(`ws://127.0.0.1:${server.port}/v2/runs/${runId}/computer/live/v/${id}/ws`, { origin: owner.origin, headers: { cookie: owner.cookie } });
  assert.equal(c.status, 101);
  const ws = c.ws;
  t.after(() => ws.destroy());
  ws.sendJson({ type: "hello", token });
  assert.deepEqual(await next(ws, "ready"), { type: "ready", drive: "agent", takeOver: true, held: false, kind: "desktop", input: "desktop" });
  await ws.until((m) => m.type === "binary", 10_000);
  ws.sendJson({ type: "ack" });

  // Take over from the page's header while the agent's second look is in flight: pending, then the person's.
  await desktop.inShot;
  await until(async () => (await server.api("GET", `/runs/${runId}`)).body.computer?.state === "ready", "the run's journal says its desktop is up");
  const taken = await asOwner("POST", `${path}/take-over`, {});
  assert.equal(taken.status, 200, taken.text);
  assert.deepEqual(await next(ws, "status"), { type: "status", drive: "pending" });
  desktop.letGo();
  assert.deepEqual(await next(ws, "hold"), { type: "hold", held: true });
  const typed = desktop.nextInput();
  ws.sendJson({ type: "key", action: "char", key: "q", code: "KeyQ", text: "q", modifiers: 0 });
  assert.deepEqual(await typed, [{ type: "type", text: "q" }]);

  // Hand back from the page's header: the same viewer is told, and its input is held again.
  const given = await asOwner("POST", `${path}/hand-back`, {});
  assert.equal(given.status, 200, given.text);
  const back = await next(ws, "hold");
  assert.deepEqual([back.held, back.reason], [false, "given"]);
  await follow(server.api, runId, ["completed"]);
});

test("a runner on another host that is not one of the server's runners: its viewer is never dialled, and GET /computer is not live", { timeout: 120_000, skip: LINUX_ONLY }, async (t) => {
  withEnv(t, { E2B_API_KEY: "fake-test-key", AGENTRUN_RUNNER_LIVE_HOST: "127.0.0.2" }, ["E2B_API_KEY", "AGENTRUN_RUNNER_LIVE_HOST", "AGENTRUN_RUNNER_HOSTS"]);
  const desktop = fakeDesktopProvider({ holdShot: 2 });
  t.after(() => desktop.letGo());
  const server = await serve(t, { accounts: true, openSetup: true, faux: FAUX, computers: { load: desktop.load } });
  const owner = await clientOwnerSession(server);
  assert.equal((await server.api("POST", "/agents", agent("desk", { computers: [{ kind: "desktop", provider: "e2b" }] }))).status, 201);
  const runId = (await server.api("POST", "/agents/desk/runs", { input: { content: "Look at the desktop." } })).body.run_id;
  await desktop.inShot;
  await until(async () => (await server.store.liveViewers.of(runId)).length === 1, "the runner put its viewer's row");
  assert.equal((await server.store.liveViewers.of(runId))[0].host, "127.0.0.2");
  const answer = await call(server.port, { path: `/v2/runs/${runId}/computer`, headers: { cookie: owner.cookie } });
  assert.notEqual(answer.json.state, "live", JSON.stringify(answer.json));
  desktop.letGo();
  await follow(server.api, runId, ["completed"]);
});

/** A runner run's desktop, watched and taken over through the server; `env`: the runner on another host (REMOTE). */
async function desktopRun(t, env = {}) {
  // The desktop's provider key, as the server and its runner read it: a stand-in, which only the fake desktop is given.
  withEnv(t, { E2B_API_KEY: "fake-test-key", ...env }, ["E2B_API_KEY", "AGENTRUN_RUNNER_LIVE_HOST", "AGENTRUN_RUNNER_HOSTS"]);
  // The agent's second look waits inside the shot until the test lets it go.
  const desktop = fakeDesktopProvider({ holdShot: 2 });
  t.after(() => desktop.letGo());
  const server = await serve(t, { accounts: true, openSetup: true, faux: FAUX, computers: { load: desktop.load } });
  const owner = await clientOwnerSession(server);
  const made = await server.api("POST", "/agents", agent("desk", { computers: [{ kind: "desktop", provider: "e2b" }] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await server.api("POST", "/agents/desk/runs", { input: { content: "Look at the desktop." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const path = `/v2/runs/${runId}/computer`;
  const get = (p, headers) => call(server.port, { path: p, headers });
  // The run's desktop is made at the claim and its view opened there: GET /computer goes live.
  await until(async () => (await get(path, { cookie: owner.cookie })).json?.state === "live", "the run's desktop went live");
  assert.equal(desktop.record.created.length, 1, "one desktop made at the claim");

  // GET /computer: the owner's session alone.
  assert.equal((await get(path, {})).status, 401);
  assert.equal((await get(path, { authorization: `Bearer ${server.token}` })).status, 403);
  const answer = await get(path, { cookie: owner.cookie });
  assert.equal(answer.status, 200, answer.text);
  const [, id, token] = /^\/v2\/runs\/[^/]+\/computer\/live\/v\/([A-Za-z0-9_-]{22})#t=([A-Za-z0-9_-]{43})$/.exec(answer.json.viewer ?? "") ?? [];
  assert.ok(id && token, "the viewer's link, its token in the fragment");
  assert.deepEqual({ ...answer.json, viewer: "" }, { state: "live", kind: "desktop", viewer: "", hold: "agent" });
  assert.equal((await server.store.liveViewers.of(runId))[0].host, env.AGENTRUN_RUNNER_LIVE_HOST, "the row names the runner's host, or none on the server's own machine");
  assert.equal(answer.headers["cache-control"], "no-store");
  assert.equal((await get(`/v2/runs/${runId}/browser/live/v/${id}`, { cookie: owner.cookie })).status, 404, "a desktop's viewer is never under the browser's route");

  // The page: the computer viewer's own, under LIVE_CSP, for the owner alone.
  const pagePath = `/v2/runs/${runId}/computer/live/v/${id}`;
  assert.equal((await get(pagePath, {})).status, 401);
  const page = await get(pagePath, { cookie: owner.cookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /computer-viewer\.js/);
  assert.match(page.headers["content-security-policy"], /frame-ancestors 'self'/);
  const script = await get(`/v2/runs/${runId}/computer/live/computer-viewer.js`, { cookie: owner.cookie });
  assert.equal(script.status, 200);
  assert.match(script.text, /This computer has ended/);

  // The socket: this server's origin and the owner's cookie, proxied to the runner's endpoint.
  const wsUrl = `ws://127.0.0.1:${server.port}${pagePath}/ws`;
  assert.equal((await connect(wsUrl, { origin: "http://evil.example", headers: { cookie: owner.cookie } })).status, 403);
  assert.equal((await connect(wsUrl, { origin: owner.origin })).status, 401);
  const c = await connect(wsUrl, { origin: owner.origin, headers: { cookie: owner.cookie } });
  assert.equal(c.status, 101);
  const ws = c.ws;
  t.after(() => ws.destroy());
  ws.sendJson({ type: "hello", token });
  assert.deepEqual(await next(ws, "ready"), { type: "ready", drive: "agent", takeOver: true, held: false, kind: "desktop", input: "desktop" });
  const frame = (await ws.until((m) => m.type === "binary", 10_000)).item;
  assert.deepEqual([frame.data.readUInt16BE(0), frame.data.readUInt16BE(2)], [1280, 800], "the screen's own pixels");
  ws.sendJson({ type: "ack" });

  // Take over while the agent's second look is in the shot (its first turn committed, so the run's journal says its desktop
  // is up): a take-over row the runner applies to the run's hold, pending until the look ends, then the person's.
  await desktop.inShot;
  await until(async () => (await server.api("GET", `/runs/${runId}`)).body.computer?.state === "ready", "the run's journal says its desktop is up");
  // The runner applies the take-over row to the run's hold while the look is in flight: pending, said in this process
  // (onComputerHold, the in-process runner's), and only then does the look end.
  const applied = new Promise((resolve) => {
    const off = onComputerHold(runId, (change) => change.state === "pending" && (off(), resolve()));
  });
  ws.sendJson({ type: "take" });
  assert.deepEqual(await next(ws, "status"), { type: "status", drive: "pending" });
  await applied;
  desktop.letGo();
  assert.deepEqual(await next(ws, "hold"), { type: "hold", held: true });
  assert.equal((await get(path, { cookie: owner.cookie })).json.hold, "person");
  const typed = desktop.nextInput();
  ws.sendJson({ type: "key", action: "char", key: "q", code: "KeyQ", text: "q", modifiers: 0 });
  assert.deepEqual(await typed, [{ type: "type", text: "q" }]);
  // The agent's next look is parked while the person holds the desktop.
  assert.equal(desktop.record.shots, 2, "no look while the person drives");
  // Hand back: the agent drives again, its parked look runs, and the run ends, and its view with it.
  ws.sendJson({ type: "give" });
  const given = await next(ws, "hold");
  assert.deepEqual([given.held, given.reason], [false, "given"]);
  assert.equal((await next(ws, "ended")).reason, "released");
  await follow(server.api, runId, ["completed"]);
  assert.notEqual((await get(path, { cookie: owner.cookie })).json.state, "live", "no viewer once the run ended");
  assert.deepEqual(desktop.record.released, [["desk-1", "delete"]]);
  assert.equal(desktop.record.shots, 3, "the parked look ran after the hand-back");

  // The token is in the owner's GET alone.
  for (const p of [`/runs/${runId}`, `/runs/${runId}/timeline`, "/runs"]) assert.ok(!JSON.stringify((await server.api("GET", p)).body).includes(token), p);
  const said = JSON.stringify((await server.api("GET", `/runs/${runId}/timeline`)).body);
  assert.match(said, /You took over the desktop/);
  assert.match(said, /You handed the desktop back/);
}

// A run parked on its question with its desktop up keeps the desktop (computer-kept.ts): GET /computer says its screen
// is closed, no take-over, never ended or opening, and adds no field (the run's timeline has the park's row, whose time
// the console says until when from); the run's computer is not ended; once the keep's time passed, GET /computer says it
// wasn't kept, in the timeout's words.
const LOOK_ASK = new URL("./fixtures/faux-desktop-look-ask.mjs", import.meta.url).pathname;
test("a desktop run parked on its question: GET /computer is none and closed, the park's row on the timeline, the run's computer not ended; past the keep's time, ended in the timeout's words", { timeout: 120_000 }, async (t) => {
  withEnv(t, { E2B_API_KEY: "fake-test-key" }, ["E2B_API_KEY"]);
  const desktop = fakeDesktopProvider();
  const server = await serve(t, { accounts: true, openSetup: true, faux: LOOK_ASK, computers: { load: desktop.load } });
  const owner = await clientOwnerSession(server);
  const made = await server.api("POST", "/agents", agent("desk", { computers: [{ kind: "desktop", provider: "e2b" }], tools: ["ask_person"] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const runId = (await server.api("POST", "/agents/desk/runs", { input: { content: "Look at the desktop." } })).body.run_id;
  const parkedAt = Date.now();
  await until(async () => (await server.store.runs.get(runId))?.state === "parked", "the run parked on its question");
  const get = async () => (await call(server.port, { path: `/v2/runs/${runId}/computer`, headers: { cookie: owner.cookie } })).json;
  assert.deepEqual(await get(), { state: "none", kind: "desktop", hold: "agent", session: "closed" });
  const rows = (await server.api("GET", `/runs/${runId}/timeline`)).body.rows ?? [];
  const parkRow = rows.find((row) => row.kind === "phase" && row.summary === "The desktop is kept for 10 minutes while you decide.");
  assert.ok(parkRow, `the park's row: ${JSON.stringify(rows.map((row) => row.summary))}`);
  const at = Date.parse(parkRow.timestamp);
  assert.ok(at >= parkedAt - 1000 && at <= Date.now(), `the park's row at the park: ${parkRow.timestamp}`);
  const run = (await server.api("GET", `/runs/${runId}`)).body;
  assert.equal(run.status, "input_required", JSON.stringify(run));
  assert.notEqual(run.computer?.state, "ended", `the run's computer while parked: ${JSON.stringify(run.computer)}`);
  assert.equal((await server.store.liveViewers.of(runId)).length, 0, "no viewer while parked: nothing to take over");

  // The keep's time passed (its row read as the janitor would, past it).
  const row = await server.store.settings.get(`computer_kept:${runId}`);
  assert.ok(row, "the keep's row");
  await server.store.settings.put(`computer_kept:${runId}`, { ...row, until: Date.now() - 1 });
  const lapsed = await get();
  assert.deepEqual({ ...lapsed, ended: { ...lapsed.ended, at: undefined } }, { state: "none", kind: "desktop", hold: "agent", session: "closed", ended: { at: undefined, why: "The desktop wasn't kept: 10 minutes passed. A new one starts when the run goes on." } }, JSON.stringify(lapsed));
  assert.ok(Date.parse(lapsed.ended.at) <= Date.now(), "ended at the keep's time");
  assert.equal((await server.api("POST", `/runs/${runId}/cancel`, {})).status < 300, true);
  await until(async () => ["stopped", "ended", "failed"].includes((await server.store.runs.get(runId))?.state), "the run stopped");
});

// #2170: a desktop or phone run whose screen is not open (no runner has it, or its viewer does not answer) has a computer
// all the same: GET /computer reads none with its kind, never off with "this run's agent has no computer".
// The run's row says parked before its runner has closed the desktop's viewer (the park writes the run's state, then lets
// the view go). A parked run takes no take-over, so GET /computer never answers live in that gap: a client that read it
// there was handed a viewer link to a screen it may not drive. The gap is held open here: the agent's look is held inside
// its shot (its viewer's row stays up) while the run's row says parked, written under the live server as the park writes it.
test("a parked desktop run whose viewer is still up (its park written, its view not yet let go): GET /computer is none and closed, never live", { timeout: 120_000, ...sqliteOnly("the run's row written under a live server") }, async (t) => {
  withEnv(t, { E2B_API_KEY: "fake-test-key" }, ["E2B_API_KEY"]);
  const desktop = fakeDesktopProvider({ holdShot: 2 });
  t.after(() => desktop.letGo());
  const server = await serve(t, { accounts: true, openSetup: true, faux: FAUX, computers: { load: desktop.load } });
  const owner = await clientOwnerSession(server);
  assert.equal((await server.api("POST", "/agents", agent("desk", { computers: [{ kind: "desktop", provider: "e2b" }] }))).status, 201);
  const runId = (await server.api("POST", "/agents/desk/runs", { input: { content: "Look at the desktop." } })).body.run_id;
  const get = async () => (await call(server.port, { path: `/v2/runs/${runId}/computer`, headers: { cookie: owner.cookie } })).json;
  await until(async () => (await get())?.state === "live", "the run's desktop went live");
  await desktop.inShot;
  assert.equal((await server.store.liveViewers.of(runId)).length, 1, "the viewer's row is up");
  const db = await raw(join(server.data, "store.sqlite"), { timeout: 15_000 });
  t.after(() => db.close());
  const { state } = await db.get("SELECT state FROM runs WHERE id = ?", runId);
  await db.run("UPDATE runs SET state = 'parked' WHERE id = ?", runId);
  assert.deepEqual(await get(), { state: "none", kind: "desktop", hold: "agent", session: "closed" });
  await db.run("UPDATE runs SET state = ? WHERE id = ?", state, runId);
  assert.equal((await get()).state, "live", `the same run back in ${state} is live again`);
  desktop.letGo();
  await follow(server.api, runId, ["completed"]);
});

test("a desktop or phone run whose screen is not open reads none with its kind; only an agent with no computer reads off (#2170)", { timeout: 120_000 }, async (t) => {
  withEnv(t, { E2B_API_KEY: "fake-test-key" }, ["E2B_API_KEY"]);
  // No runner: the runs stay queued, their computers never made, so no viewer answers.
  const server = await serve(t, { runner: false, accounts: true, openSetup: true, faux: FAUX });
  const owner = await clientOwnerSession(server);
  const read = async (id, definition) => {
    assert.equal((await server.api("POST", "/agents", agent(id, definition))).status, 201);
    const runId = (await server.api("POST", `/agents/${id}/runs`, { input: { content: "Look." } })).body.run_id;
    return (await call(server.port, { path: `/v2/runs/${runId}/computer`, headers: { cookie: owner.cookie } })).json;
  };
  assert.deepEqual(await read("desk", { computers: [{ kind: "desktop", provider: "e2b" }] }), { state: "none", kind: "desktop", hold: "agent", session: "opening" }, "queued: its claim opens it");
  assert.deepEqual(await read("plain", {}), { state: "off", hold: "agent", why: "this run's agent has no computer" });
});

// A sandbox run has a computer with no screen: GET /computer reads off saying so, never that its agent has none. (A
// sandbox agent takes no browser tool here, 422: a browser's own off words never meet a sandbox's.)
test("a sandbox run's GET /computer says a sandbox has no screen, never that its agent has no computer", { timeout: 120_000 }, async (t) => {
  // A Docker sandbox (Mode 1 runs a sandbox only on Docker), on a fake `docker` first on PATH that answers the server's
  // start-time probe: no Docker command runs.
  const bin = join(await scratch(t), "bin");
  await mkdir(bin);
  await writeFile(join(bin, "docker"), "#!/bin/sh\nif [ \"$1\" = version ]; then echo 27.0.0-fake; fi\nexit 0\n", { mode: 0o755 });
  withEnv(t, { PATH: [bin, process.env.PATH ?? ""].join(delimiter) }, ["AGENTRUN_BOXES"]);
  const server = await serve(t, { runner: false, accounts: true, openSetup: true, faux: FAUX });
  const owner = await clientOwnerSession(server);
  const read = async (id, definition) => {
    const made = await server.api("POST", "/agents", agent(id, definition));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const started = await server.api("POST", `/agents/${id}/runs`, { input: { content: "Look." } });
    assert.ok(started.body.run_id, JSON.stringify(started.body));
    return (await call(server.port, { path: `/v2/runs/${started.body.run_id}/computer`, headers: { cookie: owner.cookie } })).json;
  };
  assert.deepEqual(await read("box", { computers: [{ kind: "sandbox", provider: "docker" }] }), { state: "off", hold: "agent", why: "A sandbox has no screen: what the agent runs in it is on the timeline." });
});
