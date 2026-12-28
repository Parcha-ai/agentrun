// A Mode 2 start's copy of its files, slow or stopped (uploads-archil.ts place, runs-over-store.ts reserveRunId):
//   - its limits: the copy's, counted from the placing's beginning, and when the start has answered at the latest, inside
//     a client's 90 s read of a start;
//   - refused at the limit in words that name the files' number and size and what to do, its steps logged with none of
//     the files' names, no run made (so no model request, no computer, no usage);
//   - the run's id held until what the refused copy wrote is removed: no other start of the id copies beside it, and the
//     next one's folder holds its own files alone;
//   - a cancel of the id stops the start soon, its disk's account still being read too, and makes no run, but only from
//     the workspace its run would be in;
//   - a request sent again under its key while the first copies, or after its caller hung up, gets the one run.
// Over the Archil fakes (archilControlFetch and an in-memory disk per id): nothing leaves this process.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { call, cookieOf, client, FAUX, startServe, withEnv } from "./support.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { storeOn } from "./store-helpers.mjs";
import { onPostgres, serverStoreOnTarget } from "./store-target.mjs";

const { STORE_FILE } = await import("../dist/store/sqlite/store.js");
const { saveArchilSettings } = await import("../dist/archil-settings.js");
const { startRun } = await import("../dist/runs-over-store.js");
const { uuidv7 } = await import("../dist/ids.js");
const { MAX_FILES_PER_RUN, MAX_UPLOAD_BYTES } = await import("../dist/uploads.js");
const placing = await import("../dist/uploads-archil.js");
const { ApiError } = await import("../dist/errors.js");

const REGION = "aws-us-east-1";
const KEY = "fake-test-key-archil-limit-0001";
const S3 = "https://s3.green.us-east-1.aws.prod.archil.com";
/** The wall clock for storeOn: these rows time real waits, so their store must not stand at a test's fixed instant. */
const clock = { get now() { return Date.now(); } };
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what) => { for (let i = 0; i < 600 && !(await check()); i++) await later(10); assert.ok(await check(), what); };

/** In-memory disks whose writes of a run's `slow.bin` wait on `gate` while `slow` is set, and whose deletes wait on it
 *  while `slowDelete` is: the first write that waited is counted in `waiting`. */
function gatedDisks() {
  const disks = new Map();
  const state = { slow: false, slowDelete: false, waiting: 0, puts: [], open: () => undefined, gate: Promise.resolve() };
  state.shut = () => (state.gate = new Promise((resolve) => (state.open = resolve)));
  const diskOf = (id) => {
    if (!disks.has(id)) disks.set(id, Object.assign(new FakeArchilDisk(), { id }));
    return new Proxy(disks.get(id), {
      get(target, name) {
        const value = Reflect.get(target, name, target);
        if (name === "putObject") return async (key, body) => {
          if (key.includes("/work/inputs/")) state.puts.push(key);
          if (state.slow && key.includes("/work/inputs/") && key.includes("slow")) { state.waiting++; await state.gate; }
          return value.call(target, key, body);
        };
        if (name === "deleteObject" || name === "deleteObjects") return async (keys) => {
          if (state.slowDelete) await state.gate;
          return value.call(target, keys);
        };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  const inputs = (run) => [...disks.values()].flatMap((disk) => [...disk.files.keys()]).filter((key) => key.includes(`/runs/${run}/`) && key.includes("/inputs/")).map((key) => key.split("/inputs/")[1]).filter(Boolean).sort();
  return { state, diskOf, inputs };
}

/** archilUploads over a store with agent a1, and StartDeps that place a start's files with it. */
async function starts(t, limits = {}) {
  const fake = gatedDisks();
  // Registered before storeOn's own hook, so the copy is let go while the store is still open.
  t.after(async () => { fake.state.open(); await later(50); });
  const { store } = await storeOn(t, { clock });
  await saveArchilSettings(store, { region: REGION, s3Url: S3 });
  await store.agents.create({ id: "a1", name: "Agent one" }, { id: "r1", kind: "agentic", body: { instructions: "Answer." } });
  const control = archilControlFetch({ region: REGION });
  const lines = [];
  const files = placing.archilUploads({ store, sealKey: undefined, env: { ARCHIL_API_KEY: KEY }, control: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: ({ disk }) => fake.diskOf(disk) }, backoff: { baseMs: 30, capMs: 30 }, log: (line) => lines.push(line), ...limits });
  const uploads = await files.here(true);
  const ids = [];
  for (const [path, size] of [["private-name.txt", 2_000], ["slow.bin", 10_000]]) ids.push((await (await uploads.take(new URLSearchParams({ path }), "application/octet-stream", [Buffer.alloc(size, 1)])).commit()).file.file_id);
  const revision = { id: "r1", agentId: "a1", kind: "agentic", body: { instructions: "Answer.", tools: [], skills: {} }, createdAt: 0 };
  const entry = { agent: { id: "a1", name: "Agent one", description: null, currentRevision: "r1", createdAt: 0, archivedAt: null }, revision, version: 1, revisions: 1, sizes: new Map() };
  const deps = (runId) => ({
    newRunId: () => runId, callerRunId: true,
    files: { hold: async () => assert.fail("Mode 2 holds no file"), release: async () => {}, place: (...args) => files.place(...args) },
    runBodyIssues: () => [], pinnedOf: async () => ({ revision, version: 1 }), inputIssuesOf: async () => [], explainRun: async (issues) => issues, told: (error) => error,
    runnable: async () => {}, readyFiles: async () => [], fallbackPlace: () => ({ mode: "runner" }), workflowTitle: (name) => name, serverSecrets: () => [], toolSettings: () => ({}), planeEnv: () => ({}), modelOf: () => ({ provider: "anthropic", modelId: "claude" }),
  });
  const start = (runId, origin = { key: "idk_one", fingerprint: "f1" }) => startRun(store, deps(runId), entry, { input: { content: "hi" }, file_ids: ids }, { origin });
  const kept = async (runId) => (await store.settings.all({ prefix: "run." })).filter((row) => row.key.endsWith(runId)).map((row) => row.key);
  return { ...fake, store, files, ids, lines, start, kept };
}

test("the limits: the largest input a start may name fits the copy's at 17 MB/s, and the placing answers, its removal included, 15 s inside a client's 90 s", () => {
  assert.equal(placing.PLACE_TIMEOUT_MS, 65_000);
  assert.ok((MAX_FILES_PER_RUN * MAX_UPLOAD_BYTES) / 17e6 <= placing.PLACE_TIMEOUT_MS / 1_000);
  assert.ok(placing.PLACE_TIMEOUT_MS < placing.PLACE_ANSWER_MS && placing.PLACE_ANSWER_MS <= 90_000 - 15_000);
});

test("a start refused at its limit says how many files, how much and what to do; its log says its steps, times, size and count, never a file's name; no run is made", { timeout: 20_000 }, async (t) => {
  const { state, start, store, lines, kept, inputs } = await starts(t, { placeTimeoutMs: 400 });
  state.shut(); state.slow = true;
  const runId = uuidv7();
  const at = Date.now();
  await assert.rejects(start(runId), (error) => error instanceof ApiError && error.code === "upstream_failed" && error.message === "The run was not started: copying its 2 files (12 KB) took longer than 0.4 s. Start it again, or send fewer or smaller files.");
  assert.ok(Date.now() - at < 1_500, "answered at the limit");
  assert.deepEqual(lines.map((line) => / step=(\S+) /.exec(line)?.[1]), ["run.files.disk", "run.files.ready", "run.files.refused"], lines.join("\n"));
  assert.match(lines[2], new RegExp(` run=${runId} step=run\\.files\\.refused ms=\\d+ why=late in=copy count=2 bytes=12000 copied=1 waited=\\d+$`));
  assert.ok(!lines.some((line) => /private-name|slow/.test(line)), "no file's name");
  // No run: nothing a runner could claim, so no model request, no computer and no usage.
  assert.equal(await store.runs.get(runId), undefined);
  assert.equal(await store.runOfOrigin("idk_one"), undefined);
  state.open();
  await until(async () => (await kept(runId)).length === 0, "the id is let go once the copy's folder is gone");
  assert.deepEqual(inputs(runId), []);
});

test("while a refused start's copy is still in flight its run id is held: the same request again is idempotency_in_progress and copies nothing; after it, the start's folder holds its own files alone", { timeout: 20_000 }, async (t) => {
  const { state, start, store, kept, inputs } = await starts(t, { placeTimeoutMs: 400 });
  state.shut(); state.slow = true;
  const runId = uuidv7();
  await assert.rejects(start(runId), /took longer than/);
  const puts = state.puts.length;
  await assert.rejects(start(runId), (error) => error.code === "idempotency_in_progress");
  await assert.rejects(start(runId, { key: "idk_two", fingerprint: "f2" }), (error) => error.code === "run_exists");
  assert.equal(state.puts.length, puts, "no second copy beside the first");
  state.slow = false; state.open();
  await until(async () => (await kept(runId)).length === 0, "let go");
  const row = await start(runId);
  assert.equal(row.id, runId);
  await later(200);
  assert.deepEqual(inputs(runId), ["private-name.txt", "slow.bin"], "each file once, under its own name, none of the first copy's");
  assert.equal((await store.runs.launch(runId)).body.files_placed, true);
});

test("a refused start whose removal hangs answers at its last moment all the same, the id held until the removal has ended", { timeout: 20_000 }, async (t) => {
  const { state, start, kept, inputs, files } = await starts(t, { placeAnswerMs: 500 });
  state.shut(); state.slowDelete = true;
  const runId = uuidv7();
  const place = files.place;
  // The write of the run's row fails after its files were placed: the undo runs, and hangs on its delete.
  files.place = async (...args) => { const placed = await place(...args); return { ...placed, launch: { ...placed.launch, get title() { throw new Error("the row's write failed (a test's)"); } } }; };
  const at = Date.now();
  await assert.rejects(start(runId), /row's write failed/);
  assert.ok(Date.now() - at < 2_000, `answered (${Date.now() - at} ms)`);
  assert.equal((await kept(runId)).length, 1, "still held");
  state.open();
  await until(async () => (await kept(runId)).length === 0, "let go");
  assert.deepEqual(inputs(runId), []);
});

const TOKENS = { server: "limit-server-token-000000000000001", scoped: "limit-scoped-token-000000000000001" };
/** An API-only server in Mode 2 over the gated disks, its runner apart and none started, so a run made stays queued. */
async function served(t, { console = false } = {}) {
  withEnv(t, { ARCHIL_API_KEY: KEY }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_SEAL_KEY", "AGENTRUN_UPLOAD_RETENTION"]);
  const data = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "start-copy-served-"));
  const fake = gatedDisks();
  const control = archilControlFetch({ region: REGION });
  await serverStoreOnTarget();
  const server = await startServe({ data, port: 0, faux: FAUX, runnerApart: true, ...(console ? { accounts: true, openSetup: true, token: TOKENS.server } : { apiOnly: true, tokens: [{ id: "ops", token: TOKENS.server }, { id: "v2", token: TOKENS.scoped }], workspaceTokens: ["v2"] }), archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: ({ disk }) => fake.diskOf(disk) } });
  // A second handle on the server's own store: its schema on Postgres, the file in its data directory on SQLite.
  // The hooks run in this order: the copy is let go, storeOn closes its handle, then the server goes.
  t.after(() => fake.state.open());
  const { store } = await storeOn(t, { clock, role: "runner", file: onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(data, STORE_FILE) });
  t.after(async () => { await server.close(); await rm(data, { recursive: true, force: true }); });
  await saveArchilSettings(store, { region: REGION, s3Url: S3 });
  const headers = (workspace) => ({ authorization: `Bearer ${workspace ? TOKENS.scoped : TOKENS.server}`, ...(workspace ? { "agentrun-workspace": workspace } : {}) });
  const api = client(server.baseUrl, TOKENS.server);
  const as = (workspace) => (method, path, body, more = {}) => api(method, path, body, { ...headers(workspace), ...more });
  const upload = async (workspace, path) => {
    const answer = await fetch(`${server.baseUrl}/files?path=${path}`, { method: "POST", body: Buffer.from(path), headers: { ...headers(workspace), "content-type": "application/octet-stream" } });
    const body = await answer.json();
    assert.equal(answer.status, 201, JSON.stringify(body));
    return body.file.file_id;
  };
  const body = async (workspace, runId) => ({ external: { source: "host", kind: "expert", id: `limit-${runId}`, version: 1 }, definition: { name: "Limit", description: "Answers.", instructions: "Answer.", skills: [], tools: ["read"] }, input: { content: "Go." }, run_id: runId, file_ids: [await upload(workspace, "quick.txt"), await upload(workspace, "slow.bin")] });
  const reserved = async (runId) => (await store.settings.all({ prefix: "run." })).filter((row) => row.key.endsWith(runId));
  return { ...fake, server, store, as, headers, body, reserved };
}

for (const workspace of [undefined, "team-one"]) test(`a cancel of a start's run id while its files are copied (${workspace ? "in its workspace" : "unscoped"}) ends the start soon, with no run made`, { timeout: 20_000 }, async (t) => {
  const { state, as, body, reserved, store, inputs } = await served(t);
  const runId = uuidv7();
  const create = await body(workspace, runId);
  state.shut(); state.slow = true;
  const at = Date.now();
  const starting = as(workspace)("POST", "/runs", create, { "idempotency-key": "stop-me" });
  await until(() => state.waiting > 0, "the copy is under way");
  if (workspace) {
    // Another workspace's cancel is a missing run's, and stops nothing.
    assert.equal((await as("team-two")("POST", `/runs/${runId}/cancel`, {})).status, 404);
    assert.equal((await reserved(runId)).length, 1, "no cancel is kept");
  }
  assert.equal((await as(workspace)("POST", `/runs/${runId}/cancel`, {})).status, 404, "there is no run");
  const answer = await starting;
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.error.code, "agent_not_runnable");
  assert.match(answer.body.error.message, /cancelled while its files were being copied/);
  assert.ok(Date.now() - at < 10_000, `soon, not at the limit (${Date.now() - at} ms)`);
  state.open();
  await until(async () => (await reserved(runId)).length === 0, "the id and the cancel's mark are gone");
  assert.equal(await store.runs.get(runId), undefined);
  assert.deepEqual(inputs(runId), []);
});

for (const how of ["stored", "inline"]) test(`a workspace's cancel ends the copying start the server's own token made of its agent (${how}), and another workspace's does not`, { timeout: 20_000 }, async (t) => {
  const { state, as, body, reserved, store, inputs } = await served(t);
  const first = await body("team-one", uuidv7());
  assert.equal((await as("team-one")("POST", "/runs", { ...first, file_ids: [] }, { "idempotency-key": "first" })).status, 202);
  const agentId = (await store.runs.get(first.run_id)).agentId;
  assert.equal(await store.agents.workspace(agentId), "team-one");
  const runId = uuidv7();
  const { external, definition, ...run } = await body(undefined, runId);
  state.shut(); state.slow = true;
  const starting = how === "inline"
    ? as(undefined)("POST", "/runs", { ...run, external: first.external, definition }, { "idempotency-key": "second" })
    : as(undefined)("POST", `/agents/${agentId}/runs`, run, { "idempotency-key": "second" });
  await until(() => state.waiting > 0, "the copy is under way");
  assert.equal((await as("team-two")("POST", `/runs/${runId}/cancel`, {})).status, 404);
  assert.equal((await reserved(runId)).length, 1, "another workspace's cancel is not kept");
  assert.equal((await as("team-one")("POST", `/runs/${runId}/cancel`, {})).status, 404, "there is no run");
  const answer = await starting;
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.error.code, "agent_not_runnable");
  state.open();
  await until(async () => (await reserved(runId)).length === 0, "the id and the cancel's mark are gone");
  assert.equal(await store.runs.get(runId), undefined);
  assert.deepEqual(inputs(runId), []);
});

/** The store's reads of the server's own settings, a start's reservation aside, held until `open()`. */
function heldSettings(t, store) {
  const get = store.settings.get.bind(store.settings);
  const held = { open: () => undefined, asked: 0 };
  const gate = new Promise((resolve) => (held.open = resolve));
  t.after(() => held.open());
  store.settings.get = async (key, ...rest) => { if (!key.startsWith("run.")) { held.asked++; await gate; } return get(key, ...rest); };
  return held;
}

for (const when of ["during", "before"]) test(`a start cancelled ${when} the read of its disk's account is refused soon: no run, nothing copied, its id let go`, { timeout: 20_000 }, async (t) => {
  const { store, files, start, kept, inputs, state, lines } = await starts(t);
  const { cancelStart } = await import("../dist/runs-over-store.js");
  const runId = uuidv7();
  const held = heldSettings(t, store);
  const place = files.place;
  if (when === "before") files.place = (id, agentId, launch, options) => place(id, agentId, launch, { ...options, signal: AbortSignal.abort(new ApiError("agent_not_runnable", "Cancelled.")) });
  const starting = start(runId).then(() => assert.fail("started"), (error) => error);
  if (when === "during") {
    await until(() => held.asked > 0, "the account is being read");
    assert.equal(await cancelStart(store, runId, undefined), true);
  }
  const at = Date.now();
  assert.equal((await starting).code, "agent_not_runnable");
  assert.ok(Date.now() - at < 5_000, "while the read still hangs");
  assert.match(lines.at(-1), /step=run\.files\.refused .*why=cancelled in=setup/);
  await until(async () => (await kept(runId)).length === 0, "the id is let go");
  held.open();
  await later(200);
  assert.equal(await store.runs.get(runId), undefined);
  assert.deepEqual([inputs(runId), state.puts], [[], []]);
});

test("the time a start has counts from its beginning: a read of its disk's account that hangs is refused at the limit, and a slow one leaves the copy only the rest", { timeout: 20_000 }, async (t) => {
  const { store, files, ids, lines, inputs, state } = await starts(t, { placeTimeoutMs: 1_500 });
  const tookLong = (error) => error.code === "upstream_failed" && /took longer than 1\.5 s/.test(error.message);
  const held = heldSettings(t, store);
  let at = Date.now();
  await assert.rejects(files.place("run-hangs", "a1", { files: ids }), tookLong);
  assert.ok(Date.now() - at < 2_300, `at the limit (${Date.now() - at} ms)`);
  assert.match(lines.at(-1), /why=late in=setup/);
  state.shut(); state.slow = true;
  at = Date.now();
  const slow = files.place("run-late", "a1", { files: ids });
  slow.catch(() => undefined);
  await later(1_000);
  held.open();
  await assert.rejects(slow, tookLong);
  assert.ok(Date.now() - at < 2_300, `counted from the start's beginning (${Date.now() - at} ms)`);
  assert.match(lines.at(-1), /why=late in=copy/);
  state.open();
  await later(200);
  assert.deepEqual([inputs("run-hangs"), inputs("run-late")], [[], []]);
});

test("a cancel that comes just as the copy ends, before a read of it, makes no run and leaves no file", { timeout: 20_000 }, async (t) => {
  const { start, store, kept, inputs, files } = await starts(t);
  const { cancelStart } = await import("../dist/runs-over-store.js");
  const runId = uuidv7();
  const place = files.place;
  files.place = async (...args) => { const placed = await place(...args); assert.equal(await cancelStart(store, runId, undefined), true); return placed; };
  await assert.rejects(start(runId), (error) => error.code === "agent_not_runnable");
  assert.equal(await store.runs.get(runId), undefined);
  assert.deepEqual(await kept(runId), []);
  assert.deepEqual(inputs(runId), []);
});

test("a start whose caller hung up during the copy, sent again under its key: in progress while the first copies, then its one run, found under the key, its files copied once", { timeout: 20_000 }, async (t) => {
  const { state, as, headers, body, server, inputs } = await served(t);
  const runId = uuidv7();
  const create = await body("team-one", runId);
  state.shut(); state.slow = true;
  const hangUp = new AbortController();
  const first = fetch(`${server.baseUrl}/runs`, { method: "POST", signal: hangUp.signal, headers: { ...headers("team-one"), "content-type": "application/json", "idempotency-key": "again" }, body: JSON.stringify(create) }).catch((error) => error.name);
  await until(() => state.waiting > 0, "the copy is under way");
  hangUp.abort();
  assert.equal(await first, "AbortError");
  const again = () => as("team-one")("POST", "/runs", create, { "idempotency-key": "again" });
  const during = await again();
  assert.equal(during.body.error?.code, "idempotency_in_progress", JSON.stringify(during.body));
  state.open();
  let after;
  await until(async () => (after = await again()).status === 202, "the first start's run answers");
  assert.equal(after.body.run_id, runId);
  const found = await as("team-one")("POST", "/runs", undefined, { "idempotency-key": "again", "agentrun-replay-only": "true" });
  assert.equal(found.body.run_id, runId, "findable under its key");
  assert.equal((await as("team-one")("GET", "/runs")).body.runs.length, 1, "one run");
  assert.deepEqual(state.puts.map((key) => key.split("/inputs/")[1]).filter(Boolean).sort(), ["quick.txt", "slow.bin"], "one copy");
  assert.deepEqual(inputs(runId), ["quick.txt", "slow.bin"]);
  assert.equal((await as("team-one")("POST", `/runs/${runId}/cancel`, {})).status, 202, "and it can be stopped");
});

test("a start with no key whose caller hung up during the copy makes no run and leaves no file", { timeout: 20_000 }, async (t) => {
  const { state, headers, body, server, store, inputs, reserved } = await served(t);
  const runId = uuidv7();
  const create = await body(undefined, runId);
  state.shut(); state.slow = true;
  const hangUp = new AbortController();
  const first = fetch(`${server.baseUrl}/runs`, { method: "POST", signal: hangUp.signal, headers: { ...headers(), "content-type": "application/json" }, body: JSON.stringify(create) }).catch((error) => error.name);
  await until(() => state.waiting > 0, "the copy is under way");
  hangUp.abort();
  assert.equal(await first, "AbortError");
  await later(2_500);
  state.open();
  await until(async () => (await reserved(runId)).length === 0, "the start has ended");
  assert.equal(await store.runs.get(runId), undefined);
  assert.deepEqual(inputs(runId), []);
});

for (const when of ["while the copy runs", "just as the copy ends"]) test(`a start whose key is revoked ${when} makes no run and leaves no file`, { timeout: 20_000 }, async (t) => {
  const { state, body, server, store, inputs, reserved } = await served(t, { console: true });
  const runId = uuidv7();
  const create = await body(undefined, runId);
  const origin = new URL(server.baseUrl).origin;
  const set = await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: "not-a-secret" } });
  const made = await call(server.port, { method: "POST", path: "/v2/settings/api-keys", headers: { cookie: cookieOf(set), origin, "content-type": "application/json" }, body: { name: "copying" } });
  assert.equal(made.status, 201, made.text);
  const secret = made.json.api_key;
  state.shut(); state.slow = true;
  const starting = fetch(`${server.baseUrl}/runs`, { method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "idempotency-key": "revoked" }, body: JSON.stringify(create) });
  await until(() => state.waiting > 0, "the copy is under way");
  assert.equal((await fetch(`${server.baseUrl}/caller`, { method: "DELETE", headers: { authorization: `Bearer ${secret}` } })).status, 204);
  if (when === "just as the copy ends") state.open();
  const answer = await starting;
  const said = await answer.json();
  assert.equal(answer.status, 401, JSON.stringify(said));
  state.open();
  await until(async () => (await reserved(runId)).length === 0, "the start has ended");
  assert.equal(await store.runs.get(runId), undefined);
  assert.deepEqual(inputs(runId), []);
});
