// A pane (runner/pane-loop.ts): a run that is a person's Codex session, its loop on the runner, its commands in a
// sandbox made when needed. Its threads outlive each claim in the journal; it parks when nothing uses it and an attach
// wakes it; a stop ends it.
//
// The integration tests run the real runner and store with a stand-in app-server (fixtures/fake-codex-app-server.mjs)
// and a stand-in sandbox: a computer client whose processes run on this machine. Nothing is rented or downloaded.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createPaneLoop, mirrorThreads, paneModel, restoreThreads, ROLLOUT } = await import("../dist/runner/pane-loop.js");
const { bridgeConnection, sharedBox } = await import("../dist/runner/codex-attach.js");
const { CODEX_TUI_FLAG, paneIssues, paneOf } = await import("../dist/attach-clis.js");
const { paneAttach, readAgentAttach } = await import("../dist/agent-attach.js");
const { journalEntries } = await import("../dist/runner/journal-reader.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { localFolderOf } = await import("../dist/workspace/local.js");
const { agentDirName, runFolder } = await import("../dist/workspace/paths.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");

const APP_SERVER = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
const EXEC_SERVER = fileURLToPath(new URL("./fixtures/fake-codex-exec-server.mjs", import.meta.url));
const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const FAKE_AGY = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url));
const SEAL_KEY = Buffer.alloc(32, 7);
const RUN = "run-pane";

const scratch = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const until = async (done, what, ms = 20_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

test("pane: on only with the server's flag, a CLI a pane runs, no hold, and an agent whose computer is a sandbox", () => {
  const on = { [CODEX_TUI_FLAG]: "1" };
  assert.deepEqual(paneIssues({}, {}), [], "no pane asked");
  assert.deepEqual(paneIssues({ pane: "codex" }, {}).map((i) => [i.field, i.reason]), [["pane", "not_allowed"]]);
  assert.deepEqual(paneIssues({ pane: "codex" }, on), []);
  assert.deepEqual(paneIssues({ pane: "claude" }, on).map((i) => [i.field, i.reason]), [["pane", "not_an_option"]]);
  assert.deepEqual(paneIssues({ pane: "codex", hold: true }, on).map((i) => [i.field, i.reason]), [["pane", "not_an_option"]]);
  assert.equal(paneOf({ pane: "codex" }, "sandbox"), "codex");
  assert.equal(paneOf({ pane: "codex" }, "desktop").field, "pane");
  assert.equal(paneOf({}, "sandbox"), undefined);
});

test("a pane's model goes where a Codex run's goes: on OpenRouter's key alone, OpenRouter's own Responses API, priced by its catalog entry", async () => {
  const asked = [];
  const price = () => 0.5;
  const model = await paneModel({ provider: "openrouter", modelId: "openai/gpt-6.1-sol" }, undefined, { OPENROUTER_API_KEY: "or-test" }, async (named) => (asked.push(named), price));
  assert.equal(new URL(model.origin).hostname, "openrouter.ai", "sent to OpenRouter itself, never through a translation");
  assert.equal(model.model, "openai/gpt-6.1-sol");
  assert.equal(await model.credential(), "or-test");
  assert.equal(model.fetch, undefined, "no route translation in between");
  assert.deepEqual(asked, ["openrouter/openai/gpt-6.1-sol"]);
  assert.equal(model.price, price);
  await assert.rejects(paneModel({ provider: "anthropic", modelId: "claude-sonnet-5-5" }, undefined, { OPENROUTER_API_KEY: "or-test" }, async () => price), /OpenAI models/, "a model Codex does not run is refused in providerFor's words");
});

test("threads: what was mirrored is restored as it was; a partial last line waits for its end; a path that leaves sessions/ is never read or written", async (t) => {
  const a = scratch(t, "pane-threads-a");
  const files = join(a, "sessions", "2026", "11", "30");
  mkdirSync(files, { recursive: true });
  writeFileSync(join(files, "rollout-1.jsonl"), '{"n":1}\n{"n":2}\n{"par');
  const pieces = [];
  const sizes = new Map();
  const put = async (path, text) => void pieces.push({ kind: ROLLOUT, data: { path, text } });
  await mirrorThreads(a, sizes, put);
  assert.deepEqual(pieces.map((p) => p.data), [{ path: "2026/11/30/rollout-1.jsonl", text: '{"n":1}\n{"n":2}\n' }]);
  await mirrorThreads(a, sizes, put);
  assert.equal(pieces.length, 1, "nothing new: nothing mirrored");
  appendFileSync(join(files, "rollout-1.jsonl"), 'tial":3}\n');
  await mirrorThreads(a, sizes, put);
  assert.deepEqual(pieces.map((p) => p.data.text), ['{"n":1}\n{"n":2}\n', '{"partial":3}\n']);

  const b = scratch(t, "pane-threads-b");
  const restored = await restoreThreads(b, [...pieces, { kind: ROLLOUT, data: { path: "../escape.jsonl", text: "x\n" } }, { kind: "other", data: { path: "o.jsonl", text: "o\n" } }]);
  assert.equal(readFileSync(join(b, "sessions", "2026", "11", "30", "rollout-1.jsonl"), "utf8"), '{"n":1}\n{"n":2}\n{"partial":3}\n');
  assert.deepEqual([...restored], [["2026/11/30/rollout-1.jsonl", 30]]);
  assert.throws(() => readFileSync(join(b, "escape.jsonl")), "a path out of sessions/ is never written");
  // A restored home mirrors only what grows past what it was given.
  const again = [];
  await mirrorThreads(b, restored, async (path, text) => void again.push(text));
  assert.deepEqual(again, []);
});

test("the shared sandbox: made once for every need, let go only once nothing is in flight for its idle time, each user told; a failed make is made again at the next need", async () => {
  let makes = 0;
  const released = [];
  let fail = false;
  const box = sharedBox(async () => {
    makes += 1;
    if (fail) throw new Error("no box");
    const n = makes;
    return { client: { n }, codex: "/c", release: async () => void released.push(n) };
  }, 60);
  const told = [];
  const [one, two] = await Promise.all([box.get(() => told.push("a")), box.get(() => told.push("b"))]);
  assert.equal(one, two);
  assert.equal(makes, 1);
  box.busy();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(released, [], "kept while a request is in flight");
  box.idle();
  await until(() => released.length === 1, "let go once idle", 2_000);
  assert.deepEqual(told.sort(), ["a", "b"]);
  fail = true;
  await assert.rejects(box.get(() => {}), /no box/);
  fail = false;
  const three = await box.get(() => {});
  assert.equal(three.client.n, 3, "the failed make was not kept: the next need made one");
  await box.drop("test");
  assert.deepEqual(released, [1, 3]);
});

test("the shared sandbox: a need that comes while the last one is still being let go waits for its release before a new one is made, so the claim never has two at once", async () => {
  // A pane's sandboxes are one claim's, at one epoch: a create while the last still holds the folder finds it held by a
  // computer of its own epoch, which a create never forces off, and is refused.
  const events = [];
  let finish;
  let makes = 0;
  const box = sharedBox(async () => {
    makes += 1;
    const n = makes;
    events.push(`make ${n}`);
    return {
      client: { n },
      codex: "/c",
      release: () => (events.push(`release ${n} begins`), n === 1 ? new Promise((resolve) => { finish = () => (events.push("release 1 ends"), resolve()); }) : Promise.resolve()),
    };
  }, 60_000);
  await box.get(() => {});
  const dropping = box.drop("idle");
  await until(() => finish !== undefined, "the first release began", 2_000);
  const next = box.get(() => {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(events, ["make 1", "release 1 begins"], "no sandbox is made while the last is being let go");
  finish();
  const two = await next;
  await dropping;
  assert.equal(two.client.n, 2);
  assert.deepEqual(events, ["make 1", "release 1 begins", "release 1 ends", "make 2"]);
  await box.drop("test");
});

test("the shared sandbox: one that can be suspended is suspended once idle, not let go: its users keep it, and the next need takes the same one", async () => {
  let makes = 0;
  const events = [];
  const box = sharedBox(async () => {
    makes += 1;
    return { client: { n: makes }, codex: "/c", suspend: async () => void events.push("suspend"), release: async () => void events.push("release") };
  }, 40);
  const told = [];
  const one = await box.get(() => told.push("gone"));
  await until(() => events.length === 1, "suspended once idle", 2_000);
  assert.deepEqual(events, ["suspend"]);
  assert.deepEqual(told, [], "its users are not told it went: their processes live on in it");
  box.busy();
  const two = await box.get(() => {});
  assert.equal(two, one, "the same sandbox, none made");
  assert.equal(makes, 1);
  box.idle();
  await until(() => events.length === 2, "suspended again once idle again", 2_000);
  await box.drop("session stopped");
  assert.deepEqual(events, ["suspend", "suspend", "release"]);
  assert.deepEqual(told, ["gone"], "a drop still tells every user");
});

/** A WebSocket's stand-in for the bridge: frames in by emit, out into `sent`. */
const fakeSocket = () => Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, CONNECTING: 0, sent: [], send(frame) { this.sent.push(frame); }, close() { this.readyState = 3; this.emit("close"); } });

test("the bridge: Codex's resume of an exec-server that went with its sandbox is closed with no sandbox made", async () => {
  let asked = 0;
  const box = { get: async () => (asked += 1, assert.fail("no sandbox for a resume")), busy() {}, idle() {}, drop: async () => {} };
  const ws = fakeSocket();
  bridgeConnection(ws, box, new Set());
  ws.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "initialize", params: { clientName: "c", resumeSessionId: "s-1" } })));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ws.readyState, 3, "closed");
  assert.equal(asked, 0);
});

test("the bridge sends the frames that came while a write was on its way in one write, in their order, the sandbox busy until each request is answered", async () => {
  // Each process.write is a round trip to the sandbox (over E2B an HTTP request to envd).
  const writes = [];
  let release;
  const answered = new Promise((resolve) => (release = resolve));
  const client = {
    async call(method, params, options) {
      assert.equal(options?.sync, "background", `${method} waits for no sync of the run's folder`);
      if (method === "process.start") return { ok: true, value: { id: "p1" } };
      if (method === "process.write") {
        writes.push(Buffer.from(params.data, "base64").toString("utf8"));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { ok: true, value: {} };
      }
      if (method === "process.read") return answered.then(() => ({ ok: true, value: { data: Buffer.from('{"id":1,"result":{}}\n').toString("base64"), nextOffset: 21, exited: true } }));
      return { ok: true, value: {} };
    },
  };
  const counts = { busy: 0, idle: 0 };
  const box = { get: async () => ({ client, codex: "/opt/codex" }), busy: () => void (counts.busy += 1), idle: () => void (counts.idle += 1), drop: async () => {} };
  const ws = fakeSocket();
  bridgeConnection(ws, box, new Set());
  for (const frame of ['{"id":1,"method":"initialize","params":{}}', "b2", "c3", "d4"]) ws.emit("message", Buffer.from(frame));
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(writes.join(""), '{"id":1,"method":"initialize","params":{}}\nb2\nc3\nd4\n', "every frame, once, in order");
  assert.ok(writes.length <= 2, `${writes.length} writes for 4 frames sent at once`);
  assert.deepEqual(counts, { busy: 1, idle: 0 }, "busy while its request waits");
  release();
  await until(() => ws.sent.length === 1, "the answer relayed", 2_000);
  assert.deepEqual(counts, { busy: 1, idle: 1 });
});

/** A sandbox's computer client whose processes run here (process.* and exec.run as the computer protocol has them). */
function localSandbox() {
  const procs = new Map();
  let next = 0;
  const made = { count: 0, released: 0, started: [], startNow: [], workspaces: [] };
  const client = {
    async call(method, params) {
      if (method === "process.start") {
        const id = `p${++next}`;
        made.started.push(params.argv.slice(1).join(" "));
        const child = spawn(process.execPath, [EXEC_SERVER], { stdio: ["pipe", "pipe", "ignore"] });
        const p = { child, out: Buffer.alloc(0), exited: false, waiters: [] };
        const wakeAll = () => p.waiters.splice(0).forEach((w) => w());
        child.stdout.on("data", (d) => ((p.out = Buffer.concat([p.out, d])), wakeAll()));
        child.on("exit", () => ((p.exited = true), wakeAll()));
        procs.set(id, p);
        return { ok: true, value: { id } };
      }
      const p = procs.get(params?.id);
      if (method === "process.write") return p.child.stdin.write(Buffer.from(params.data, "base64")), { ok: true, value: {} };
      if (method === "process.signal") return p?.child.kill("SIGKILL"), { ok: true, value: {} };
      if (method === "process.read") {
        if (p.out.length <= params.offset && !p.exited) await new Promise((resolve) => { p.waiters.push(resolve); setTimeout(resolve, Math.min(params.waitMs ?? 1000, 1000)); });
        const data = p.out.subarray(params.offset);
        return { ok: true, value: { data: data.toString("base64"), nextOffset: params.offset + data.length, exited: p.exited && p.out.length <= params.offset + data.length } };
      }
      if (method === "exec.run") return { ok: true, value: { exitCode: 0, stdout: "", stderr: "" } };
      return { ok: false, error: { code: "unknown_method", method } };
    },
  };
  const computerForClaim = async (_claim, _store, deps) => {
    made.count += 1;
    // How the pane asked for it: a sandbox not started now is made at the run's first tool call of it
    // (computer-for-claim.ts lazyLaunch), and a pane's commands come from its Codex session, never from a tool call.
    made.startNow.push(deps.startNow === true);
    // The folder the sandbox mounts.
    made.workspaces.push(localFolderOf(deps.workspace));
    // Whether what the claim holds (its Archil keys, its signal) was still held when the sandbox was let go.
    return { computer: { kind: "sandbox", computer: { client } }, release: async () => { made.released += 1; made.heldAtRelease = !deps.signal.aborted; for (const p of procs.values()) p.child.kill("SIGKILL"); } };
  };
  return { computerForClaim, made };
}

/** A pane run on the real store, its runner started over createPaneLoop. The model is a loopback Responses gateway. */
async function paneRun(t, { idleMs = 60_000, launched = {}, hosted = {} } = {}) {
  const dir = scratch(t, "pane-run");
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  t.after(async () => {
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  });
  await server.agents.create({ id: "agent-1", name: "Pane" }, { id: "rev-1", kind: "agentic", body: { instructions: "Code.", computer: { kind: "sandbox", provider: "e2b" } } });
  const launch = { input: { content: "" }, title: "pane", place: { mode: "runner" }, model: { provider: "openai", modelId: "gpt-5.4-mini" }, pane: "codex", ...launched };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });

  const requests = [];
  const gw = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    // Only the Responses requests count: something else on the machine may probe a new loopback port.
    if (req.method !== "POST" || !req.url.endsWith("/responses")) return void res.writeHead(404).end();
    requests.push(`${req.method} ${req.url} ${body.length}`);
    const events = [
      { type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } },
      { type: "response.completed", response: { id: "r1", object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } } } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gw.close(resolve)));
  const origin = `http://127.0.0.1:${gw.address().port}`;
  const route = { provider: { api: "openai-responses", origin, credential: async () => "not-a-secret" }, model: "gpt-5.4-mini", price: (_model, usage) => (usage.input * 1 + usage.output * 4) / 1e6 };

  const sandbox = localSandbox();
  const logged = [];
  const host = {
    // The model's gateway: Codex's wire sends the run's model there (paneModel), priced by the route (routeOf).
    env: { PATH: process.env.PATH, AGENT_MODEL_BASE_URL: origin },
    data: dir,
    journal: (claim) => store.journal(claim),
    store,
    sealKey: SEAL_KEY,
    routeOf: async () => route,
    computerForClaim: sandbox.computerForClaim,
    computerDeps: {},
    log: (line) => logged.push(line),
    paneTimes: { idleMs, mirrorMs: 50 },
    paneCodex: { binary: APP_SERVER, boxBinary: "/fake/codex" },
    ...hosted,
  };
  const runner = startRunner({
    store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000,
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (_name, given) => (given.pane ? createPaneLoop(given, host) : undefined) }),
  });
  t.after(() => runner.close().catch(() => {}));
  const entries = async () => (await journalEntries(server.readJournal(RUN), BACKGROUND_CONTEXT)).slice().sort((a, b) => Number(a.id) - Number(b.id));
  return { server, store, sandbox, logged, requests, entries, runner, dir };
}

test("a pane: claimed, its session handed over and its first thread mirrored into the run's journal; idle, it parks; an attach wakes it, its thread restored; a stop ends it for good", { timeout: 120_000 }, async (t) => {
  const { server, sandbox, logged, requests, entries, dir } = await paneRun(t, { idleMs: 1_500 });
  const said = () => logged.join("\n");
  const rollouts = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data);
  // The thread's lines as mirrored, in order, whatever the mirror's batches: the stand-in's count of what it found at
  // start, then the agentrun MCP server's tools it listed.
  const lines = async () => (await rollouts()).map((r) => r.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  // A pane has no messages of its own (they are its session's): its status is its session's, live or parked.
  const view = () => viewOverStore(server, RUN, { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY });
  const status = async () => {
    const now = await view();
    return `${now.status}/${now.state}`;
  };
  assert.ok(await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), "the session handed over"));
  assert.equal(await status(), "working/idle", "a live pane reads working, waiting on its person");
  await until(async () => (await lines()).length === 2, `its first thread lines mirrored: ${said()}`);
  assert.deepEqual((await rollouts()).map((r) => r.path), (await rollouts()).map(() => "2026/11/30/rollout-pane.jsonl"));
  assert.deepEqual((await lines()).map((line) => line.seen ?? line.mcp), [0, ["web_fetch", "web_search"]], "a pane with no repository is given the agentrun MCP server for its web tools alone");
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks when nothing uses it: ${said()}`);
  assert.equal(await readAgentAttach(server, SEAL_KEY, RUN, "codex"), undefined, "a parked pane hands over no session");
  assert.equal(sandbox.made.count, 1, "the session's eager environment connection made one sandbox");
  assert.deepEqual(sandbox.made.startNow, [true], "the pane's sandbox is started when it is asked for, never left to a tool call of the run's");
  assert.deepEqual(sandbox.made.workspaces, [join(dir, "disk", "agents", agentDirName("agent-1"), "workspace")], "the pane mounts its agent's workspace, not its run's folder");
  assert.notEqual(sandbox.made.workspaces[0], runFolder(dir, "agent-1", RUN));
  assert.equal(sandbox.made.released, 1, "the park let it go");
  assert.equal(requests.length, 1, `its model request reached the run's model: ${requests.join(" | ")} ${said()}`);
  const parked = await server.runs.get(RUN);
  assert.ok(parked.costUsd > 0, `the session's model request was booked: ${JSON.stringify((await entries()).filter((e) => e.kind.startsWith("runner.")).map((e) => e.data))} ${said()}`);
  const kinds = (await entries()).map((e) => e.kind);
  assert.deepEqual(kinds.filter((k) => k.startsWith("runner.")), ["runner.request", "runner.turn"]);
  assert.equal(await status(), "input_required/idle", "a parked pane waits for its person to attach");
  // Its cost is its booking (it has no usage row of its own: its turns are its session's), as its end's will be.
  assert.equal((await view()).cost.usd, parked.costUsd, "a parked pane reads the cost it booked");

  // An attach wakes it: a new claim, its home restored from the journal (the stand-in counts the lines it found).
  const woken = await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 });
  assert.ok(woken, `the attach found the woken session's hand-over: ${said()}`);
  await until(async () => (await lines()).length === 4, `the woken session's lines mirrored: ${said()}`);
  assert.deepEqual((await lines()).slice(2).map((line) => line.seen ?? line.mcp), [2, ["web_fetch", "web_search"]], "the woken session found its thread as it was");
  await sendCommand(server, RUN, { kind: "stop" });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "stopped" && now.runner === null && now;
  }, `the stop ends the pane: ${said()}`);
  assert.deepEqual([row.outcome, row.summary], ["cancelled", "stopped by a person"], "a pane takes no message that could reopen it: its stop ends it for good");
  assert.equal(await status(), "cancelled/idle", "a stopped pane reads as a stopped run does");
  assert.ok(row.costUsd > parked.costUsd, "the woken claim's request booked on the same run");
  assert.equal(sandbox.made.released, sandbox.made.count, "every sandbox let go");
  const stop = (await server.commands(RUN, 0)).find((one) => one.kind === "stop");
  assert.ok(stop.takenAt !== null && stop.refused === null, `the stop's row is taken by the end: ${JSON.stringify(stop)}`);
});

test("a Claude Code pane on the same loop: its CLI started by a person's terminal, its conversation mirrored into the run's journal; parked, an attach wakes it and the next terminal goes on with that conversation, restored", { timeout: 120_000 }, async (t) => {
  const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
  const { WebSocket } = await import("ws");
  const anthropic = { provider: { api: "anthropic-messages", origin: "http://127.0.0.1:9", credential: async () => "not-a-secret", auth: "x-api-key" }, model: "claude-sonnet-5-5" };
  const { server, logged, entries } = await paneRun(t, {
    idleMs: 1_500,
    launched: { pane: "claude-agent", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } },
    hosted: { routeOf: async () => anthropic, paneClaude: { binary: FAKE_CLAUDE } },
  });
  const said = () => logged.join("\n");
  const rollouts = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data);
  /** A person's terminal on the pane's hand-over until `seen` is on its screen; then Ctrl-]. */
  const terminal = async (handover, hello, seen) => {
    let input;
    const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
    const done = runPtyPane({ url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello, WebSocketImpl: WebSocket, pingMs: 200 });
    const found = await until(() => seen.exec(screen.written), `${seen} on the terminal: ${JSON.stringify(screen.written)} ${said()}`);
    input(Buffer.from([0x1d]));
    assert.equal((await done).left, "escape");
    return found;
  };

  const first = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "claude-agent"), `the session handed over: ${said()}`);
  const [, id] = await terminal(first, { pty: "new" }, /NEW (conv-\d+)/);
  await until(async () => (await rollouts()).some((r) => r.path === `${id}.jsonl`), `its conversation mirrored: ${said()}`);
  const mirrored = (await rollouts()).filter((r) => r.path === `${id}.jsonl`).map((r) => r.text).join("");
  assert.deepEqual(JSON.parse(mirrored), { seen: 0, model: "claude-sonnet-5-5" }, "the conversation's file as the CLI wrote it, on the run's model");
  assert.ok((await rollouts()).every((r) => !r.path.includes("/")), "only the working directory's conversations, at the folder's top");

  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks when nothing uses it: ${said()}`);
  assert.equal(await readAgentAttach(server, SEAL_KEY, RUN, "claude-agent"), undefined, "a parked pane hands over no session");

  // An attach wakes it; the terminal with none named goes on with the conversation, its file restored from the journal.
  const woken = await paneAttach(server, SEAL_KEY, RUN, "claude-agent", { waitMs: 30_000 });
  assert.ok(woken, `the attach found the woken session's hand-over: ${said()}`);
  const [, again, lines] = await terminal(woken, {}, /RESUMED (conv-\d+) LINES (\d+)/);
  assert.equal(again, id, "the conversation the person had");
  assert.equal(lines, "2", "its file restored as it was, then gone on with");

  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("an agy pane on the same loop: its conversation's state (its files under agy's home, not its -shm) kept in the run's journal; parked, an attach wakes it on a home rebuilt from the journal and the next terminal goes on with that conversation", { timeout: 120_000 }, async (t) => {
  const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
  const { WebSocket } = await import("ws");
  const { PANE_STATE } = await import("../dist/runner/pane-drivers.js");
  const { agyModels } = await import("../dist/harness-agy.js");
  const { MODEL_PROVIDER } = await import("../dist/model.js");
  const [model] = agyModels();
  assert.ok(model, "the ACP package lists agy's models");
  const { server, logged, entries, dir } = await paneRun(t, {
    idleMs: 1_500,
    launched: { pane: "agy", model: { provider: MODEL_PROVIDER, modelId: model } },
    hosted: { paneAgy: { binary: FAKE_AGY } },
  });
  const said = () => logged.join("\n");
  const states = async () => (await entries()).filter((e) => e.kind === PANE_STATE).map((e) => e.data);
  const terminal = async (handover, hello, seen) => {
    let input;
    const screen = { columns: 100, rows: 30, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (screen.written += Buffer.from(bytes).toString("utf8")) };
    const done = runPtyPane({ url: `ws://127.0.0.1:${handover.port}`, token: handover.token, terminal: screen, hello, WebSocketImpl: WebSocket, pingMs: 200 });
    const found = await until(() => seen.exec(screen.written), `${seen} on the terminal: ${JSON.stringify(screen.written)} ${said()}`);
    input(Buffer.from([0x1d]));
    assert.equal((await done).left, "escape");
    return found;
  };

  const first = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "agy"), `the session handed over: ${said()}`);
  const [, id, servers] = await terminal(first, { pty: "new" }, /NEW ([0-9a-f-]+) MCP (\S+)/);
  assert.equal(servers, "agentrun,sandbox", "agy's own MCP config names the session's servers, which it connects at its start");
  const kept = async () => JSON.stringify(await states());
  await until(async () => (await kept()).includes(`conversations/${id}.db`) && (await kept()).includes(`brain/${id}/plan.md`), `its conversation's state kept: ${said()}`);
  assert.ok(!(await kept()).includes(".db-shm"), "a database's shared memory is never kept");
  assert.ok((await kept()).includes("last_conversations.json"), "nor is which conversation was last lost");

  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks when nothing uses it: ${said()}`);
  assert.equal(await readAgentAttach(server, SEAL_KEY, RUN, "agy"), undefined, "a parked pane hands over no session");
  // Each claim's home is its own, fresh (pane-loop.ts): the next one's is rebuilt from the journal alone. Its working
  // directory goes too, as on another runner.
  rmSync(join(dir, "pane-agy"), { recursive: true, force: true });

  const woken = await paneAttach(server, SEAL_KEY, RUN, "agy", { waitMs: 30_000 });
  assert.ok(woken, `the attach found the woken session's hand-over: ${said()}`);
  const [, again, bytes, brain] = await terminal(woken, {}, /RESUMED (\S+) BYTES (\d+) BRAIN (\w+)/);
  assert.equal(again, id, "the conversation the person had");
  assert.equal(bytes, "71000", "its file restored as it was, then gone on with");
  assert.equal(brain, "yes", "its brain folder restored with it");

  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a pane's web tools run on the server with the run's resolved tool plane, as a headless claim's do", { timeout: 120_000 }, async (t) => {
  const plane = { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" };
  const envs = [];
  const { logged, entries } = await paneRun(t, { launched: { plane }, hosted: { paneWeb: (env) => (envs.push(env), { web_search: async () => ({ ok: true, text: "" }), web_fetch: async () => ({ ok: true, text: "" }) }) } });
  await until(async () => (await entries()).some((e) => e.kind === ROLLOUT && e.data.text.includes('"mcp"')), `the session's MCP line mirrored: ${logged.join("\n")}`);
  assert.equal(envs.length, 1);
  assert.deepEqual(JSON.parse(envs[0][TOOL_PLANE_ENV]), plane, "the launch's plane is the web tools' env's");
});

test("a pane of an agent with a repository: cloned into the agent's workspace at the claim, every thread told so, and Codex given the agentrun MCP server with its tools", { timeout: 120_000 }, async (t) => {
  const { git, gitHttp, pullRepo } = await import("./fixtures/git-http.mjs");
  const gh = join(scratch(t, "pane-gh"), "gh");
  const pull = pullRepo(gh, "acme/widgets");
  git(pull.bare, "config", "uploadpack.allowFilter", "true");
  // A public repository: this server has no GitHub App, so the clone is anonymous.
  const site = await gitHttp(t, gh);
  const { server, entries, logged, dir } = await paneRun(t, { launched: { repo: "acme/widgets" }, hosted: { githubWeb: site.url } });
  const said = () => logged.join("\n");
  const told = await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.mcp), `the session's MCP line mirrored: ${said()}`);
  assert.deepEqual(told.mcp, ["open_pull_request", "push_branch", "web_fetch", "web_search"], "Codex reached the server with the token its environment holds");
  assert.match(told.instructions, /cloned the repository acme\/widgets/, "every thread is told what the claim made of the repository");
  assert.match(told.instructions, /push_branch/);
  const workspace = join(dir, "disk", "agents", agentDirName("agent-1"), "workspace");
  assert.equal(git(workspace, "symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal(git(workspace, "rev-parse", "HEAD"), pull.base);
  assert.equal(git(workspace, "remote", "get-url", "origin"), `${site.url}/acme/widgets.git`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("the runner's Codex is fetched into the server's data directory while the agent's repository is cloned, not after", { timeout: 120_000 }, async (t) => {
  const { existsSync } = await import("node:fs");
  const { gitHttp, pullRepo } = await import("./fixtures/git-http.mjs");
  const gh = join(scratch(t, "pane-gh"), "gh");
  pullRepo(gh, "acme/widgets");
  const site = await gitHttp(t, gh);
  const fetched = [];
  let workspace;
  const fetch = async (cache) => {
    fetched.push({ cache, cloned: existsSync(join(workspace, ".git")) });
    return APP_SERVER;
  };
  const { server, logged, dir } = await paneRun(t, { launched: { repo: "acme/widgets" }, hosted: { githubWeb: site.url, paneCodex: { fetch, boxBinary: "/fake/codex" } } });
  workspace = join(dir, "disk", "agents", agentDirName("agent-1"), "workspace");
  const said = () => logged.join("\n");
  assert.ok(await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`));
  assert.ok(existsSync(join(workspace, ".git")), "the repository was cloned");
  assert.deepEqual(fetched, [{ cache: join(dir, "cache", "codex"), cloned: false }], "fetched once, into the data directory, before the clone was done");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a stop to a parked pane ends it with no session started and no sandbox made", { timeout: 120_000 }, async (t) => {
  const { server, sandbox, logged } = await paneRun(t, { idleMs: 1_500 });
  const said = () => logged.join("\n");
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks: ${said()}`);
  const made = sandbox.made.count;
  const started = logged.filter((line) => /Codex session for run/.test(line)).length;
  await sendCommand(server, RUN, { kind: "stop" });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "stopped" && now.runner === null && now;
  }, `the stop ends the parked pane: ${said()}`);
  assert.equal(row.outcome, "cancelled");
  assert.equal(sandbox.made.count, made, `no sandbox made for a stop: ${said()}`);
  assert.equal(logged.filter((line) => /Codex session for run/.test(line)).length, started, `no session started for a stop: ${said()}`);
});

test("a runner's stop lets the pane's sandbox go before what the claim holds (its Archil keys) is dropped", { timeout: 120_000 }, async (t) => {
  const { server, sandbox, logged, runner } = await paneRun(t);
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), "the session handed over");
  await until(() => sandbox.made.count === 1, `the session's eager connection made its sandbox: ${said()}`);
  await runner.close();
  assert.equal(sandbox.made.released, 1, `the stop let the sandbox go: ${said()}`);
  assert.equal(sandbox.made.heldAtRelease, true, `the sandbox was let go while the claim still held its keys, so its folder's modes and links are recorded: ${said()}`);
});
