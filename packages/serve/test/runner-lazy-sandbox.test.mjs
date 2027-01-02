// A run's sandbox starts at the run's first tool call that uses it, not when the runner claims the run
// (computer-for-claim.ts lazyLaunch): a run whose model answers without a tool, or uses only web_search and web_fetch,
// rents no sandbox; the first call that needs one (bash here) starts it inside that call, the Timeline's starting and
// ready rows between the call's tool_use and its tool_result, after the model's first request. A CLI harness (codex, on
// run-adapters' faux harness) starts its own process before any sandbox is made. Through the runner, its store and the
// spec builders the harnesses really use (adapter-run-spec.ts, cli-run-spec.ts); the sandbox is a loopback stand-in for
// Docker's over the run's folder, and the model a script.
import { wholeLines } from "./whole-lines.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk, FakeDiskError } from "./fixtures/archil-fake.mjs";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { CAP_FINAL } from "@parcha/agentrun-kernel/kernel/cap";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { ARCHIL_API_KEY_ROW, claimComputer, runKey, serverIdOf } = await import("../dist/workspace/index.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
after(closeOpenSessions);

const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** Docker's stand-in: each sandbox made over the run's folder it binds. Each create's request id is kept in `requests`,
 *  and "create" in the shared `order` beside the model's requests; `atCreate()`, when set, is read at each create. */
function sandboxes(order) {
  const held = new Map();
  // `unmounted`: the provider reads back no mount in what it made (the run's folder not held in it).
  const docker = { made: [], requests: [], released: [], atCreate: undefined, seenAtCreate: [], unmounted: false, refuse: 0 };
  docker.provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [] }),
    async create(spec, context) {
      order.push("create");
      docker.requests.push(context.requestId);
      if (docker.atCreate) docker.seenAtCreate.push(docker.atCreate());
      if (docker.refuse-- > 0) return { ok: false, error: { code: "limit", message: "none free" } };
      const ref = { id: `c${docker.made.length + 1}`, name: `c${docker.made.length + 1}` };
      docker.made.push(ref.id);
      held.set(ref.id, fakeComputer(spec.mount.path));
      return { ok: true, value: ref };
    },
    async connect(ref) {
      const one = held.get(ref.id);
      return { ok: true, value: { client: { call: (method, params, options) => one.client.call(method, params, options), close() {} }, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      const one = held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no fake computer has the id ${ref.id}` } };
      const read = await one.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok && !docker.unmounted ? { mount: read.value } : {}) } } };
    },
    async release(ref) {
      docker.released.push(ref.id);
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return docker;
}

/** A store on a new data directory with an agent of `body` (its computer a Docker sandbox) and run-1 launched with
 *  `launch`, and the stand-in provider. */
async function opened(t, body, launch) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-lazy-sandbox-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider: "docker" }, ...body } });
  const row = await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  const request = `${await serverIdOf(server)}:${row.startedAt}:${RUN}#1`;
  await server.flush?.();
  const order = [];
  const docker = sandboxes(order);
  const computerDeps = { kinds: KINDS, providers: { docker: () => docker.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf } };
  const ends = [];
  const onEvent = (event) => event.type === "released" && ends.push(event.end);
  const settled = () => until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed"].includes(now.state) && now.runner === null && ["ended", "failed"].includes(ends.at(-1)) && now;
  }, "the run is released");
  const timeline = () => runTimeline(server, RUN, ctx);
  const served = () => viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  return { request, dir, server, store, runners, order, docker, computerDeps, onEvent, settled, timeline, served };
}

const PI = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } };

/** A pi run of an agent with `tools` on the scripted model `script`, to its rest. `extra`: more of the spec deps. */
async function piRun(t, tools, script, extra = {}) {
  const run = await opened(t, { tools }, PI);
  const requests = [];
  const origin = scriptedOrigin(script, requests);
  const fetch = (url, init) => (run.order.push("request"), origin(url, init));
  const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
  const deps = { env: {}, data: run.dir, journal: (claim) => run.store.journal(claim), store: run.store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps: run.computerDeps, ...extra };
  run.runners.push(startRunner({ store: run.store, name: "runner-a", ...TIMING, onEvent: run.onEvent, createLoop: createAdapterLoop((claim, run_) => adapterRunSpecFromLaunch(PI, run_, deps, claim)) }));
  const row = await run.settled();
  return { ...run, row, requests, rows: await run.timeline() };
}

const STARTING = /^Starting a sandbox/;
const READY = /^The sandbox is ready/;
const said = (rows) => JSON.stringify(rows.map((row) => [row.kind, row.summary]));

test("a run whose model answers without a tool rents no sandbox: nothing made, nothing said of one, nothing let go, and the run completes", { timeout: 120_000 }, async (t) => {
  const run = await piRun(t, ["read", "write", "bash"], [{ say: "done" }]);
  assert.equal(run.row.state, "ended", said(run.rows));
  assert.deepEqual(run.docker.requests, [], "no create");
  assert.deepEqual(run.docker.released, [], "nothing to let go");
  assert.equal(run.rows.filter((row) => STARTING.test(row.summary ?? "") || READY.test(row.summary ?? "")).length, 0, `no starting or ready row: ${said(run.rows)}`);
  assert.equal((await run.served()).error, null);
});

test("a run whose model uses only web_search and web_fetch rents no sandbox", { timeout: 120_000 }, async (t) => {
  const web = { search: { answers: [], default: { results: [{ title: "A page", url: "https://example.test/a", snippet: "the answer" }] } }, fetch: { answers: [], default: { status: 200, title: "A page", text: "the answer is here" } } };
  const script = [{ call: "web_search", args: { objective: "the answer" } },{ call: "web_fetch", args: { url: "https://example.test/a" } }, { say: "done" }];
  const run = await piRun(t, ["web_search", "web_fetch", "read", "bash"], script, { evalFakes: () => ({ web }) });
  assert.equal(run.row.state, "ended", said(run.rows));
  const results = (run.requests.at(-1)?.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === "tool_result");
  assert.equal(results.length, 2, "both web calls answered");
  assert.ok(results.every((block) => block.is_error !== true), JSON.stringify(results));
  assert.deepEqual(run.docker.requests, [], "no create");
  assert.equal(run.rows.filter((row) => STARTING.test(row.summary ?? "")).length, 0, said(run.rows));
});

test("the first bash call starts the sandbox, once, after the model's first request: its starting and ready rows between the call's tool_use and its tool_result", { timeout: 120_000 }, async (t) => {
  const run = await piRun(t, ["read", "write", "bash"], [{ call: "bash", args: { command: "echo first" } }, { call: "bash", args: { command: "echo second" } }, { say: "done" }]);
  assert.equal(run.row.state, "ended", said(run.rows));
  assert.deepEqual(run.docker.requests, [run.request], "one create, the claim's own request");
  assert.deepEqual(run.order.slice(0, 2), ["request", "create"], `the model's first request before the create: ${JSON.stringify(run.order)}`);
  const kinds = run.rows.map((row) => (STARTING.test(row.summary ?? "") ? "starting" : READY.test(row.summary ?? "") ? "ready" : row.kind));
  const use = kinds.indexOf("tool_use");
  const result = kinds.indexOf("tool_result");
  assert.ok(use >= 0 && result > use, said(run.rows));
  assert.deepEqual(kinds.slice(use + 1, result).filter((kind) => kind === "starting" || kind === "ready"), ["starting", "ready"], `the rows inside the first call: ${said(run.rows)}`);
  assert.equal(kinds.filter((kind) => kind === "starting").length, 1, "said once");
  const results = (run.requests.at(-1)?.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === "tool_result");
  assert.deepEqual(results.map((block) => block.is_error === true), [false, false], `both calls ran, the second on the same sandbox: ${JSON.stringify(results)}`);
  assert.deepEqual(run.docker.released, ["c1"], "let go at the run's end");
  assert.equal((await run.served()).error, null);
  // The provider list's last start (provider-last-start.ts): the lazy start's create, kept as one that started.
  const kept = await run.server.settings.get("computer.last_start.docker");
  assert.deepEqual({ ...kept, at: typeof kept?.at }, { at: "number", ok: true }, JSON.stringify(kept));
});

// The start's error carries code computer_unavailable (workspace-computer-lost.test.mjs); the run's read serves a failed
// start's words as it serves a start at the claim that fails (store-view.ts errorOfRow: run_failed, but for capacity).
test("a first bash whose sandbox does not read back the run's folder ends the run in those words, as a start at the claim that fails: the sandbox let go, its time ended, and the next call makes no second one", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, { tools: ["read", "write", "bash"] }, PI);
  run.docker.unmounted = true;
  const requests = [];
  const origin = scriptedOrigin([{ call: "bash", args: { command: "echo first" } }, { call: "bash", args: { command: "echo second" } }, { say: "done" }], requests);
  const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch: origin };
  const deps = { env: {}, data: run.dir, journal: (claim) => run.store.journal(claim), store: run.store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps: run.computerDeps };
  run.runners.push(startRunner({ store: run.store, name: "runner-a", ...TIMING, onEvent: run.onEvent, createLoop: createAdapterLoop((claim, run_) => adapterRunSpecFromLaunch(PI, run_, deps, claim)) }));
  const row = await run.settled();
  const rows = await run.timeline();
  const served = await run.served();
  assert.equal(row.state, "failed", said(rows));
  assert.match(String(row.summary), /could not start a sandbox computer: the computer c1 did not say what it mounts/, String(row.summary));
  // A start that failed is computer_unavailable, reason start_refused: its message the summary's words after the code.
  assert.equal(served.error?.code, "computer_unavailable", JSON.stringify(served.error));
  assert.deepEqual(served.error?.details, { reason: "start_refused" }, JSON.stringify(served.error));
  assert.equal(`computer_unavailable: ${served.error?.message}`, row.summary, JSON.stringify(served.error));
  // The start's failure stops the run through the cap's refusal for good (paid-calls.ts stopRun), but its end is never
  // the cap's: a caller that settles spend_cap_reached as a cap stop (Grep) must read a failure here.
  assert.notEqual(served.error?.code, "spend_cap_reached", JSON.stringify(served.error));
  assert.equal(served.error?.limit, undefined, "no cap limit named");
  assert.equal(served.stopped_for ?? null, null, "not stopped for its budget");
  assert.deepEqual(run.docker.requests, [run.request], "one create: no second one");
  assert.deepEqual(run.docker.released, ["c1"], "the sandbox let go");
  const intervals = await run.server.computerIntervals.forRun(RUN);
  assert.deepEqual(intervals.map((one) => [one.providerId, one.endedAt !== null]), [["c1", true]], "its time ended");
});

const ARCHIL = { diskId: "dsk-0000000000000005", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
/** What a machine's client answers once its stream failed: gone, as the computer package's
 *  DaemonClient ends every pending call when its stream fails. */
const UNANSWERED = { ok: false, error: { code: "gone", message: "the daemon's stream failed: the connection closed" } };

/** A Mode 2 pi run on a synced sandbox (the run's folder pushed into each new one from a fake Archil disk), to its rest.
 *  The folder push of the first `failing` sandboxes gets no answer. `fetchOf`: wraps the scripted model's fetch. `events`:
 *  each create, release and command, in order, by sandbox. `onCreate`: called with the fake disk at each create. `ahead`:
 *  the provider begins attach's read at its create where it is asked to, answered by this function (each push, and each
 *  attach asked for later, is then in `events` too). */
async function syncedRun(t, { failing, fetchOf = (origin) => origin, onCreate = () => {}, ahead, script = [{ call: "bash", args: { command: "echo once" } }, { say: "done" }] }) {
  const run = await opened(t, { tools: ["bash"], computer: { kind: "sandbox", provider: "daytona" } }, PI);
  await putSealedKey(run.server, SEAL_KEY, "DAYTONA_API_KEY", "fake-test-key");
  await saveArchilSettings(run.server, ARCHIL);
  await storeAgentDisk(run.server, "agent-1", { diskId: ARCHIL.diskId });
  await run.server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key"));
  const disk = new FakeArchilDisk();
  disk.id = ARCHIL.diskId;
  disk.files.set(`${runKey("agent-1", RUN)}/held.txt`, Buffer.from("held"));
  const control = archilControlFetch();
  const [events, requestIds, held] = [[], [], new Map()];
  const attach = async (ref) => ({ ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", mount: (await held.get(ref.id).readBack()).value } } });
  const provider = {
    ...run.docker.provider,
    async create(spec, context) {
      const id = `c${requestIds.push(context.requestId)}`;
      events.push(`create ${id}`);
      onCreate(disk);
      const root = mkdtempSync(join(run.dir, "box-"));
      held.set(id, fakeComputer(root, { readBack: { kind: "sync", epoch: Number(spec.labels["agentrun.epoch"]) } }));
      const begun = ahead && context.attachAhead ? { attached: ahead(() => attach({ id, name: id }), events) } : {};
      return { ok: true, value: { id, name: id, ...begun } };
    },
    async connect({ id }) {
      const call = async (method, params, options) => {
        if (method === "tar.push.write" && Number(id.slice(1)) <= failing) return UNANSWERED;
        if (ahead && /^(tar\.push|files|exec|process)\./.test(method) && !events.includes(`first ${id}`)) events.push(`first ${id}`);
        if (method === "process.start") events.push(`command ${id}`);
        return held.get(id).client.call(method, params, options);
      };
      return { ok: true, value: { client: { call, close() {} }, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      if (ahead) events.push(`attach ${ref.id}`);
      return attach(ref);
    },
    async release({ id }) {
      events.push(`release ${id}`);
      return { ok: true, value: undefined };
    },
  };
  const fetch = fetchOf(scriptedOrigin(script));
  const route = { model: "claude-sonnet-5.5", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "not-a-secret" }, fetch };
  const computerDeps = { ...run.computerDeps, providers: { daytona: () => provider }, log: () => {} };
  const deps = { env: {}, data: run.dir, journal: (claim) => run.store.journal(claim), store: run.store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: claimComputer, computerDeps, makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } };
  run.runners.push(startRunner({ store: run.store, name: "runner-a", ...TIMING, onEvent: run.onEvent, createLoop: createAdapterLoop((claim, run_) => adapterRunSpecFromLaunch(PI, run_, deps, claim)) }));
  const row = await run.settled();
  return { ...run, row, rows: await run.timeline(), view: await run.served(), events, requestIds };
}

test("a first sandbox whose folder push gets no answer is let go, and the call goes on on a new one, made once under a request of its own: the command runs once and the run completes", { timeout: 120_000 }, async (t) => {
  const run = await syncedRun(t, { failing: 1 });
  assert.equal(run.row.state, "ended", `${run.row.summary} ${said(run.rows)}`);
  assert.deepEqual(run.events, ["create c1", "release c1", "create c2", "command c2", "release c2"]);
  assert.deepEqual(run.requestIds, [run.request, `${run.request}#push-2`]);
  assert.equal(run.view.error, null);
  const intervals = await run.server.computerIntervals.forRun(RUN);
  assert.deepEqual(intervals.map((one) => [one.providerId, one.endedAt !== null]).sort(), [["c1", true], ["c2", true]], "each one's time ended");
});

test("a folder push that gets no answer on the new sandbox either ends the run in the computer's words: two creates, both let go, no command run", { timeout: 120_000 }, async (t) => {
  const run = await syncedRun(t, { failing: Infinity });
  assert.equal(run.row.state, "failed", said(run.rows));
  assert.deepEqual(run.events, ["create c1", "release c1", "create c2", "release c2"]);
  assert.match(run.row.summary, /^Daytona could not start a sandbox computer: /);
  assert.equal(run.view.error?.message, run.row.summary);
  assert.equal(run.view.error?.code, "run_failed", "a computer that could not start is a failure, never the cap's stop");
});

// The provider's read of a new sandbox, begun by its create (CreateContext.attachAhead): nothing of the run's goes in
// before it answers yes, and the set-up asks for no second one.
test("a sandbox whose create began its read is put to use only once that read says yes, however late: no file and no command before it, and no second read at its set-up", { timeout: 120_000 }, async (t) => {
  const run = await syncedRun(t, { failing: 0, ahead: async (attach, events) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    events.push("read said yes");
    return attach();
  } });
  assert.equal(run.row.state, "ended", `${run.row.summary} ${said(run.rows)}`);
  assert.deepEqual(run.events, ["create c1", "read said yes", "first c1", "command c1", "release c1"]);
});

test("a sandbox whose create's read says no LAST is let go with nothing put in it: no file, no command, no second sandbox, and the run ends as a start that failed", { timeout: 120_000 }, async (t) => {
  const run = await syncedRun(t, { failing: 0, ahead: async (_attach, events) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    events.push("read said no");
    return { ok: false, error: { code: "refused", message: "it is not the computer create made" } };
  } });
  assert.equal(run.row.state, "failed", said(run.rows));
  assert.deepEqual(run.events, ["create c1", "read said no", "release c1"]);
  assert.match(run.row.summary, /could not start a sandbox computer: the computer c1 did not say what it mounts at \/workspace: it is not the computer create made/);
  const intervals = await run.server.computerIntervals.forRun(RUN);
  assert.deepEqual(intervals.map((one) => [one.providerId, one.endedAt !== null]), [["c1", true]], "its time ended");
});

test("a sandbox whose create's read says yes to a computer that mounts nothing is let go before any file goes in", { timeout: 120_000 }, async (t) => {
  const run = await syncedRun(t, { failing: 0, ahead: async (attach) => {
    const read = await attach();
    const { mount: _mount, ...spec } = read.value.spec;
    return { ok: true, value: { ...read.value, spec } };
  } });
  assert.equal(run.row.state, "failed", said(run.rows));
  assert.deepEqual(run.events, ["create c1", "release c1"]);
  assert.match(run.row.summary, /nothing is mounted in this computer/);
});

test("a read its create began that was cut while the run goes on is asked again before any file goes in", { timeout: 120_000 }, async (t) => {
  const run = await syncedRun(t, { failing: 0, ahead: async () => ({ ok: false, error: { code: "aborted", message: "attach was aborted" } }) });
  assert.equal(run.row.state, "ended", `${run.row.summary} ${said(run.rows)}`);
  assert.deepEqual(run.events, ["create c1", "attach c1", "first c1", "command c1", "release c1"]);
});

test("a run its provider's refusal ended serves the provider's words", { timeout: 120_000 }, async (t) => {
  const refusal = { type: "error", error: { type: "invalid_request_error", message: "this model takes no tools" } };
  const run = await syncedRun(t, { failing: 0, fetchOf: () => async () => new Response(JSON.stringify(refusal), { status: 400, headers: { "content-type": "application/json" } }) });
  assert.equal(run.row.state, "failed", said(run.rows));
  assert.deepEqual(run.events, []);
  assert.match(run.view.error?.message ?? "", /this model takes no tools/, JSON.stringify([run.row.summary, run.view.error]));
});

// A run its computer's start ended is stopped for good in the start's words (paid-calls.ts stopRun), and its model's next
// request is refused in them. pi asks a request again when its error reads as a provider's passing failure (pi-ai
// isRetryableAssistantError: a bare 503, "timed out", "connection" words), and Archil's words for a 503 hold one: the
// proxy's refusal ends in CAP_FINAL, which pi reads as final, so the run ends at once instead of waiting on pi's tries.
test("a first bash whose run's folder its disk answers 503 for ends the run, failed, at once: pi does not ask its refused request again", { timeout: 120_000 }, async (t) => {
  const started = Date.now();
  const run = await syncedRun(t, { failing: 0, onCreate: (disk) => { disk.getRangeStream = async function* () { throw new FakeDiskError(503, "ServiceUnavailable", "Service Unavailable"); }; } });
  const ms = Date.now() - started;
  assert.equal(run.row.state, "failed", said(run.rows));
  assert.match(run.row.summary, /^Daytona could not start a sandbox computer: the run's folder could not be kept on its disk: .*\(HTTP 503\)/, run.row.summary);
  assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: run.row.summary }), true, "the stop's own words read as retryable: the case this guards");
  assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: `refused before it was sent: ${run.row.summary}${CAP_FINAL}` }), false, "the proxy's refusal in them is final");
  assert.deepEqual(run.events, ["create c1", "release c1"], "one create, let go, no command");
  assert.ok(ms < 30_000, `no retry backoff: ${ms} ms`);
});

test("a run that has already worked rests where its folder's disk does not answer at its next computer's start, and its next message goes on", { timeout: 120_000 }, async (t) => {
  let down = false;
  const say = { say: "done" }, bash = { call: "bash", args: { command: "echo more" } };
  const run = await syncedRun(t, { failing: 0, script: [bash, say, bash, bash, say], onCreate: (disk) => {
    disk.getRangeStream = down ? async function* () { throw new FakeDiskError(503, "ServiceUnavailable", "Service Unavailable"); } : FakeArchilDisk.prototype.getRangeStream;
  } });
  assert.equal(run.row.state, "ended", said(run.rows));
  /** The run is `state`, and its computer is let go, which can come right after it. */
  const rested = async (state, computer) => await until(async () => { const row = await run.server.runs.get(RUN); return row.state === state && row.runner === null && run.events.includes(`release ${computer}`); }, `the run is ${state}, its computer let go`);
  down = true;
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "The second.", message_id: "person-2" } });
  await rested("stopped", "c2");
  const { status, pending } = await run.served();
  assert.deepEqual([status, pending.broke_off, pending.computer_unavailable], ["input_required", true, { reason: "start_failed" }], JSON.stringify(pending));
  assert.match(pending.message, /^Daytona could not start a sandbox computer: the run's folder could not be kept on its disk: /);
  assert.deepEqual(run.events.slice(-2), ["create c2", "release c2"], "let go, with no command in it");
  down = false;
  await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "The third.", message_id: "person-3" } });
  await rested("ended", "c3");
  assert.deepEqual(run.events.slice(-3), ["create c3", "command c3", "release c3"]);
});

/** Codex's launch on the faux harness's gateway (as runner-browser-computer.test.mjs runs it). */
const fake = (name) => `not-a-secret-${name}`;
const CODEX = { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "openai", modelId: "gpt-6.1-sol" } };

/** What the faux harness's turn asks its model, said on its last row. */
const MODEL_REQUESTS = /over 3 model requests$/;
/** A run on `launch`'s harness (the faux one in its place), its first `refuse` sandboxes refused. */
async function cliRun(t, launch, refuse = 0) {
  const gw = await startFauxGateway();
  t.after(() => gw.close());
  const run = await opened(t, { harness: launch.harness, instructions: "Comment, then write.", tools: ["read", "write"] }, launch);
  run.docker.refuse = refuse;
  const handed = join(run.dir, "handed.jsonl");
  const prior = process.env.AGENTRUN_TEST_FAUX_HARNESS_OPENED;
  process.env.AGENTRUN_TEST_FAUX_HARNESS_OPENED = handed;
  t.after(() => (prior === undefined ? delete process.env.AGENTRUN_TEST_FAUX_HARNESS_OPENED : (process.env.AGENTRUN_TEST_FAUX_HARNESS_OPENED = prior)));
  /** The faux harness's opens filed so far: its process built with its options (faux-harness.mjs opened). */
  const opens = () => (existsSync(handed) ? wholeLines(readFileSync(handed, "utf8")).map((line) => JSON.parse(line)).filter((line) => line.harness).length : 0);
  run.docker.atCreate = opens;
  const env = { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL: "gpt-6.1-sol", AGENT_MODEL_API_KEY: fake("gateway"), AGENT_MODEL_PRICE: "1,2,0.5", AGENTRUN_HARNESS_TABLE: fauxTable(FAUX_HARNESS), NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1", AGENTRUN_TEST_FAUX_HARNESS_OPENED: handed };
  const deps = { env, data: run.dir, journal: (claim) => run.store.journal(claim), store: run.store, sealKey: SEAL_KEY, routeOf: async () => assert.fail("a CLI run takes no pi route"), computerForClaim: claimComputer, computerDeps: run.computerDeps };
  run.runners.push(startRunner({
    store: run.store, name: "runner-a", leaseMs: 30_000, stopMarginMs: 5_000, pollMs: 20, computerBackoffMs: 40, onEvent: run.onEvent,
    createLoop: createDispatchLoop({ launchOf: (runId) => run.store.runs.launch(runId), resolve: (id, given) => (id === launch.harness ? createAdapterLoop((claim, run_) => cliRunSpecFromLaunch(given, run_, deps, claim)) : undefined) }),
  }));
  const row = await run.settled();
  const rows = await run.timeline();
  assert.equal(row.state, "ended", said(rows));
  return { run, rows };
}

for (const launch of [CODEX, { ...CODEX, harness: "claude-agent", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" } }]) test(`${launch.harness}: a first computer refused at a tool call is asked for again, and the turn goes on with it`, { timeout: 120_000 }, async (t) => {
  const { run, rows } = await cliRun(t, launch, 2);
  assert.deepEqual([run.docker.requests.length, run.docker.made], [3, ["c1"]]);
  const told = rows.filter(({ kind }) => kind === "tool_result").map((one) => one.tool_result_preview);
  assert.deepEqual(told, ["interrupted: no computer could be started for this call then, so nothing it was to do in the computer was done. Run it again if it is still needed."]);
  assert.match(rows.at(-1).summary, MODEL_REQUESTS, "none for a refusal");
});

test("codex: its process starts before any sandbox is made, and its first tool call that uses the sandbox starts it", { timeout: 120_000 }, async (t) => {
  const { run, rows } = await cliRun(t, CODEX);
  assert.deepEqual(run.docker.requests, [run.request], "one create");
  assert.match(rows.at(-1).summary, MODEL_REQUESTS);
  assert.ok(run.docker.seenAtCreate[0] >= 1, `codex's process was started before the create: ${JSON.stringify(run.docker.seenAtCreate)}`);
  assert.equal(rows.filter((one) => STARTING.test(one.summary ?? "")).length, 1, said(rows));
  assert.deepEqual(run.docker.released, ["c1"]);
});
