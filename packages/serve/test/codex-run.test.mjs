// A run on codex through serve, on agentrun-harness-codex's stand-in for Codex's app-server (no Codex binary, no network): its
// model requests go through the adapter's proxy to serve's gateway (a loopback server here), priced from serve's own
// catalog, and the stand-in, Codex's own process, runs under the run's confinement: setpriv's no_new_privs, as pi's
// commands do, under the same user.
import assert from "node:assert/strict";
import { readdir, readFile, readlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { processAlive } from "@parcha/agentrun-kernel/host";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { WebSocket } from "ws";
import { agent, follow, journalOf, scratch, scratchDir, serve, serverLog, startInProcessRunner } from "./support.mjs";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { assertCliProcessStart, canonicalCliProcessStart, cliProcessStart, recordCliProcessStart } from "./cli-process-start.mjs";
import { runOffer } from "./harness-offer-support.mjs";

/** The gateway's key in these tests: no real one. */
const GATEWAY_KEY = `not-a-secret-${"gateway"}`;

/** serve's gateway, on loopback: each Responses request streamed back as one short answer with its usage, once the
 *  test lets it go. */
async function gateway(t) {
  const seen = [];
  let release;
  const held = new Promise((resolve) => (release = resolve));
  // A failing test still lets the turn finish, so the run's process and the server can stop.
  t.after(() => release());
  const server = createServer(async (req, res) => {
    // Only the API's own paths count (fixtures/stranger.mjs).
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ path: req.url, authorization: req.headers.authorization, body: JSON.parse(body || "{}") });
    await held;
    const events = [{ type: "response.output_text.delta", delta: "Codex answered." }, { type: "response.completed", response: { usage: { input_tokens: 1000, output_tokens: 100 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { seen, release, origin: `http://127.0.0.1:${server.address().port}` };
}

/** The process whose command line names `path`, and its status. */
async function processOf(path) {
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    if (cmdline.split("\0").includes(path)) return { pid: Number(pid), status: await readFile(`/proc/${pid}/status`, "utf8") };
  }
  return undefined;
}
const field = (status, name) => new RegExp(`^${name}:\\s+(.*)$`, "m").exec(status)?.[1]?.trim();

/** serve with codex on a copy of the stand-in (its process found by that copy's path), its model through `gw`; `standInEnv`
 *  the stand-in's own (fake-app-server.mjs's FAKE_CODEX_* settings); with `childLog`, each run a process of its own (as the
 *  CLI's start runs them), its lines (its step marks among them) on `childLog`. */
async function codexServe(t, gw, model = "gpt-test", more = {}, { standInEnv = {}, childLog, idleMs, ownRunners = false } = {}) {
  const dir = await scratch(t);
  const standIn = join(dir, "codex-stand-in.mjs");
  await copyStandIn(standIn);
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, {
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote", ...standInEnv }, ...(idleMs ? { idleMs } : {}) }),
    AGENT_MODEL_BASE_URL: gw.origin,
    AGENT_MODEL: model,
    AGENT_MODEL_API_KEY: GATEWAY_KEY,
    AGENT_MODEL_PRICE: "1,2,0.5",
    ...more,
  });
  const { api, data, url, token } = await serve(t, { faux: undefined, ...(childLog ? { childRuns: { log: childLog } } : {}), ...(ownRunners ? { runner: false } : {}) });
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
  return { api, standIn, data, url, token };
}

test("codex keeps the original model on a follow-up and uses the edited model on a new run", { timeout: 90_000 }, async (t) => {
  const gw = await gateway(t);
  gw.release();
  const { api } = await codexServe(t, gw);
  const firstModel = "openai/gpt-6.1-sol";
  const nextModel = "openai/gpt-6-luna";
  const original = agent("named", { harness: "codex", model: firstModel });
  const created = await api("POST", "/agents", original);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const models = () => gw.seen.map(({ body }) => body.model);
  const start = async () => {
    const run = await api("POST", "/agents/named/runs", { input: { content: "Say hello." } });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const id = run.body.run_id;
    const { after } = await follow(api, id, ["completed"], { deadlineMs: 60_000 });
    return { id, after };
  };

  const { id, after } = await start();
  assert.deepEqual(models(), [firstModel]);

  const { version: _, ...definition } = original.definition;
  const edit = await api("PUT", "/agents/named/definition", { definition: { ...definition, model: nextModel } });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  const message = await api("POST", `/runs/${id}/messages`, { content: "Say it again." });
  assert.equal(message.status, 202, JSON.stringify(message.body));
  await follow(api, id, ["completed"], { after, deadlineMs: 60_000 });
  assert.deepEqual(models(), [firstModel, firstModel]);

  const fresh = await start();
  assert.notEqual(fresh.id, id);
  assert.deepEqual(models(), [firstModel, firstModel, nextModel]);
});

test("a codex run whose cap can't cover one request's least is refused before anything reaches the gateway: paused at its cap, at $0, in plain words", { timeout: 90_000 }, async (t) => {
  const gw = await gateway(t);
  gw.release();
  const { api } = await codexServe(t, gw);
  // The gateway's model answers at $2 a million output tokens: the least a request may be limited to, its answer's 1,024
  // tokens, costs $0.002048 before its input, past a $0.001 cap.
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." }, max_cost_usd: 0.001 });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["input_required", "failed"], { deadlineMs: 60_000 });
  const ended = (await api("GET", `/runs/${run.body.run_id}`)).body;
  assert.deepEqual([ended.status, ended.state, ended.error, ended.pending?.kind], ["input_required", "waiting", null, "budget"], JSON.stringify(ended));
  const words = /^Not sent: the next step needs at least \$(\d+\.\d+), and this run's cap is \$0\.001\. Raise the cap to at least \$(\d+\.\d+) to continue\.$/.exec(ended.pending.said);
  assert.ok(words, ended.pending.said);
  assert.equal(words[2], words[1], "nothing spent or held: the cap to raise to is the least");
  assert.ok(Number(words[1]) >= 0.002048, `the least covers the answer's 1,024 tokens: $${words[1]}`);
  assert.equal(gw.seen.length, 0, "no request reached the gateway");
  assert.equal(ended.cost.usd, 0);
});

test("a run on codex goes through the adapter's proxy to serve's gateway, priced from serve's catalog, with Codex's own process under the run's confinement, in the run's workspace", { timeout: 90_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const gw = await gateway(t);
  const { api, standIn, data } = await codexServe(t, gw);
  // How many fit at once is this host's memory (admission.test.mjs).
  const offer = runOffer((await api("GET", "/capabilities")).body.harnesses.find((h) => h.id === "codex"));
  assert.deepEqual(offer, { id: "codex", available: true, steer: true, default_model: "agent-model/gpt-test", run_memory_mib: 256 });
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  // Mid-turn, with the gateway holding its answer: Codex's process and its rights.
  for (let i = 0; gw.seen.length === 0; i++) {
    assert.ok(i < 300, "the turn's model request reaches the gateway");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const child = await processOf(standIn);
  assert.ok(child, "Codex's process runs");
  assert.equal(field(child.status, "NoNewPrivs"), "1", "under setpriv --no-new-privs, as pi's commands are");
  assert.equal(field(child.status, "Uid")?.split(/\s+/)[0], String(process.getuid()), "as the run's own user");
  assert.equal(await readlink(`/proc/${child.pid}/cwd`), realpathSync(scratchDir(data, run.body.run_id)), "in the run's scratch folder, the alias of its workspace that its file tools take (cli-run-spec.ts)");
  const started = canonicalCliProcessStart(await cliProcessStart(child.pid), [[realpathSync(data), "<data>"], [data, "<data>"], [process.env.TMPDIR ?? "", "<tmp>"], [gw.origin, "<provider>"], [standIn, "<stand-in>"]]);
  assertCliProcessStart(started, [GATEWAY_KEY]);
  await recordCliProcessStart("codex/default", started);
  gw.release();
  const { rows } = await follow(api, run.body.run_id, ["completed"], { deadlineMs: 60_000 });
  assert.equal(gw.seen[0].path, "/v1/responses");
  assert.equal(gw.seen[0].authorization, `Bearer ${GATEWAY_KEY}`, "the gateway's key, from serve, at the proxy");
  const usage = rows.findLast((r) => r.kind === "usage")?.usage;
  assert.deepEqual(usage, { usd: 0.0012, requests: 1 }, "1000 in at $1 and 100 out at $2 per million");
});

test("through a gateway, codex sends the model id the revision names whole, as pi does: the gateway's own name, never stripped", { timeout: 90_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const gw = await gateway(t);
  const { api } = await codexServe(t, gw);
  assert.equal((await api("POST", "/agents", agent("named", { harness: "codex", model: "openai/gpt-6.1-sol" }))).status, 201);
  const run = await api("POST", "/agents/named/runs", { input: { content: "Say what you did." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  for (let i = 0; gw.seen.length === 0; i++) {
    assert.ok(i < 300, "the turn's model request reaches the gateway");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  gw.release();
  await follow(api, run.body.run_id, ["completed"], { deadlineMs: 60_000 });
  assert.equal(gw.seen[0].body.model, "openai/gpt-6.1-sol", "the gateway gets the name it was configured with");
});

test("behind a gateway, a codex agent naming no model runs on AGENT_MODEL as the gateway's own string, a namespaced one (team/model) included", { timeout: 90_000 }, async (t) => {
  const gw = await gateway(t);
  const { api } = await codexServe(t, gw, "team/model");
  const offer = runOffer((await api("GET", "/capabilities")).body.harnesses.find((h) => h.id === "codex"));
  assert.equal(offer.available, true, JSON.stringify(offer));
  assert.equal(offer.default_model, "agent-model/team/model");
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  for (let i = 0; gw.seen.length === 0; i++) {
    assert.ok(i < 300, "the turn's model request reaches the gateway");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  gw.release();
  await follow(api, run.body.run_id, ["completed"], { deadlineMs: 60_000 });
  assert.equal(gw.seen[0].body.model, "team/model", "the gateway gets its own id, as configured");
});

test("a codex run in its own process uses AGENT_MODEL_CODEX and books it at AGENT_MODEL_CODEX_PRICE", { timeout: 90_000 }, async (t) => {
  const gw = await gateway(t);
  // The gateway's default is a Claude model, which codex's catalog does not list; the operator names codex's own. The
  // gateway takes bare ids, and codex's goes as configured all the same, never cut at its slash.
  const { api } = await codexServe(t, gw, "claude-test", { AGENT_MODEL_CODEX: "team/gpt-test-codex", AGENT_MODEL_CODEX_PRICE: "3,4", AGENT_MODEL_GATEWAY_IDS: "bare" }, { childLog: () => {} });
  const harnesses = (await api("GET", "/capabilities")).body.harnesses;
  const offer = (id) => harnesses.find((h) => h.id === id);
  assert.equal(offer("codex").default_model, "agent-model/team/gpt-test-codex");
  assert.ok(offer("codex").models.includes("team/gpt-test-codex"), `the picker offers it: ${offer("codex").models}`);
  assert.ok(!offer("pi").models.includes("team/gpt-test-codex"), `codex's alone: ${offer("pi").models}`);
  assert.equal(offer("codex").available, true, JSON.stringify(offer("codex")));
  assert.equal(offer("pi").default_model, "agent-model/claude-test", "pi keeps the gateway's default");
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  for (let i = 0; gw.seen.length === 0; i++) {
    assert.ok(i < 300, "the turn's model request reaches the gateway");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  gw.release();
  const { rows } = await follow(api, run.body.run_id, ["completed"], { deadlineMs: 60_000 });
  assert.equal(gw.seen[0].body.model, "team/gpt-test-codex", "the gateway gets codex's id, as configured");
  const usage = rows.findLast((r) => r.kind === "usage")?.usage;
  assert.deepEqual(usage, { usd: 0.0034, requests: 1 }, "1000 in at $3 and 100 out at $4 per million: its own price, never AGENT_MODEL_PRICE's");
});

/** This test's own caller, by its user-agent. */
const PROBE_AGENT = "serve-log-test";
/** A value no log may carry, sent as a bearer and in a query string. */
const CANARY = `not-a-secret-${"canary"}-0f3c9a`;

test("a codex run's model proxy reports a refusal in the server's log: one harness line, with no key in it, neither the one sent nor serve's own", { timeout: 90_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const server = serverLog(t);
  const gw = await gateway(t);
  const { api, data, standIn } = await codexServe(t, gw);
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  // Codex's own request, not another local process calling the gateway's port.
  for (let i = 0; !gw.seen.some((s) => s.path?.startsWith("/v1/")); i++) {
    assert.ok(i < 300, "the turn's model request reaches the gateway");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // The session's proxy, as Codex was told it: base_url in the config.toml of Codex's own CODEX_HOME.
  const child = await processOf(standIn);
  assert.ok(child, "Codex's process runs");
  const home = (await readFile(`/proc/${child.pid}/environ`, "utf8")).split("\0").find((line) => line.startsWith("CODEX_HOME="))?.slice("CODEX_HOME=".length);
  assert.ok(home, "Codex has its CODEX_HOME");
  const base = /base_url\s*=\s*"([^"]+)"/.exec(await readFile(join(home, "config.toml"), "utf8"))?.[1];
  assert.ok(base, "Codex's config names the session's proxy");
  const refused = await fetch(`${new URL(base).origin}/?key=${CANARY}`, { headers: { "user-agent": PROBE_AGENT, authorization: `Bearer ${CANARY}` } });
  assert.equal(refused.status, 401, "a caller without the session's key is refused");
  gw.release();
  await follow(api, run.body.run_id, ["completed"], { deadlineMs: 60_000 });
  const log = server.text();
  const lines = log.split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return { line }; } });
  // Only this test's own request: another local process may call any loopback port, and is refused (and said) too.
  const said = lines.filter((l) => l.event === "harness" && /^model proxy \(.+\): refused$/.test(l.message ?? "") && l.userAgent === PROBE_AGENT);
  assert.deepEqual(said.map((l) => [l.harness, l.status, l.method, l.path]), [["codex", 401, "GET", "/"]], `the refusal, once, in the server's log: ${log}`);
  for (const secret of [CANARY, GATEWAY_KEY]) assert.ok(!log.includes(secret), `${secret} is not in the server's log`);
});

test("a codex run's app-server starts with its session, and the run's first message reaches it only after the loop.user_message mark: one process for the turn", { timeout: 90_000 }, async (t) => {
  const logged = [];
  const gw = await gateway(t);
  gw.release();
  const frames = join(await scratch(t), "frames.jsonl");
  const { api } = await codexServe(t, gw, "gpt-test", {}, { standInEnv: { FAKE_CODEX_FRAMES: frames }, childLog: (line) => logged.push(line) });
  const MESSAGE = "Say what you did, early-start-3c1d.";
  const run = await api("POST", "/agents/coder/runs", { input: { content: MESSAGE } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["completed"], { deadlineMs: 60_000 });
  // Posted by the run's process: written marked as the run's (run-child-host.ts).
  const marked = new RegExp(`^run ${run.body.run_id} wrote: at=(\\S+) event=step run=${run.body.run_id} step=loop\\.user_message `, "m").exec(logged.join("\n"));
  assert.ok(marked, `the run's loop.user_message mark is in its log: ${logged.join("\n").slice(-2000)}`);
  const markAt = Date.parse(marked[1]);
  const received = (await readFile(frames, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const carrying = received.filter((f) => JSON.stringify(f.frame).includes("early-start-3c1d"));
  assert.ok(carrying.length >= 1, "the message reached Codex's process");
  for (const f of carrying) assert.ok(f.at >= markAt, `${f.frame.method} carried the run's message ${markAt - f.at} ms before its loop.user_message mark`);
  for (const f of received.filter((one) => ["thread/start", "turn/start"].includes(one.frame.method))) assert.ok(f.at >= markAt, `${f.frame.method} came before the loop.user_message mark`);
  assert.equal(received.filter((f) => f.frame.method === "initialize").length, 1, "one app-server start for the run's turn");
  assert.equal(new Set(received.map((f) => f.pid)).size, 1, "one process");
});

test("a codex run whose Codex goes quiet mid-turn with nothing out fails in words at the harness's bound: its one request held and booked once, nothing left held", { timeout: 90_000 }, async (t) => {
  const gw = await gateway(t);
  gw.release();
  // The stand-in says its first words (one request through the proxy), then sends nothing more and asks nothing: the turn
  // stays open with nothing out, as a Codex that dropped a message does.
  const script = join(await scratch(t), "script.json");
  await writeFile(script, JSON.stringify(["idle"]));
  const { api, data } = await codexServe(t, gw, "gpt-test", {}, { standInEnv: { FAKE_CODEX_SCRIPT: script }, idleMs: 1_500 });
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Do the thing." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { rows } = await follow(api, run.body.run_id, ["failed"], { deadlineMs: 60_000 });
  const failed = (await api("GET", `/runs/${run.body.run_id}`)).body;
  assert.equal(failed.status, "failed");
  assert.match(failed.error.message, /Codex stopped working: it went \d+ s with no model request, tool call or command out and nothing said, asked or logged \(its last: .+\)\. The turn was stopped; run it again\.$/, failed.error.message);
  assert.equal(failed.error.details.reason, "harness_error");
  assert.equal(gw.seen.length, 1, "one request reached the gateway: the first words, nothing after");
  assert.deepEqual(rows.findLast((r) => r.kind === "usage")?.usage, { usd: failed.cost.usd, requests: 1 }, "the run's cost is that one request's");
  const records = journalOf(data, run.body.run_id);
  const requests = records.filter((r) => r.kind === "runner.request");
  const turns = records.filter((r) => r.kind === "runner.turn");
  assert.deepEqual(requests.map((r) => r.data.turn), [1], "one request held");
  assert.deepEqual(turns.map((r) => r.data.turn), [1], "booked once: no second settle of it, no request left held");
  assert.ok(Math.abs(turns[0].data.usd - failed.cost.usd) < 1e-9, `booked at the run's cost: ${turns[0].data.usd} vs ${failed.cost.usd}`);
  const end = records.findLast((r) => r.kind === "agentrun.end")?.data;
  assert.equal(end?.state, "failed");
  assert.equal(end.cause, "harness_error");
  assert.match(end.summary, /Codex stopped working/);
  assert.equal(end.metrics.requests, 1);
});

test("control: a codex run whose model request runs past the harness's quiet bound is not cut: the request is work out, and the run completes", { timeout: 90_000 }, async (t) => {
  const gw = await gateway(t);
  const { api } = await codexServe(t, gw, "gpt-test", {}, { idleMs: 1_500 });
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Do the thing." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  // The gateway holds its answer three times the bound from when it has the request, then lets it go.
  const end = Date.now() + 30_000;
  while (gw.seen.length === 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(gw.seen.length, 1, "setup: the request reached the gateway");
  await new Promise((resolve) => setTimeout(resolve, 4_500));
  assert.equal((await api("GET", `/runs/${run.body.run_id}`)).body.status, "working", "still working while its request is out");
  gw.release();
  await follow(api, run.body.run_id, ["completed"], { deadlineMs: 60_000 });
  const done = (await api("GET", `/runs/${run.body.run_id}`)).body;
  assert.equal(done.status, "completed", JSON.stringify(done.error));
  assert.equal(done.error, null);
});

test("a codex run with its terminal attached, its model request still out at the closing runner's drain bound, is stopped there and handed to the next runner, which resumes the turn and ends it: never failed, answered once", { timeout: 120_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const gw = await gateway(t);
  const { api, data, url, token } = await codexServe(t, gw, "gpt-test", {}, { ownRunners: true });
  const events = [];
  const runner = async () => {
    const one = await startInProcessRunner(data, { childRuns: { log: () => {} }, runnerTiming: { drainMs: 5_000 }, onEvent: (event) => events.push(event) });
    let closed;
    const close = () => (closed ??= one());
    t.after(close);
    return close;
  };
  const a = await runner();
  const run = await api("POST", "/agents/coder/runs", { input: { content: "Say what you did." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const requested = async (count) => {
    for (const end = Date.now() + 60_000; gw.seen.length < count; await new Promise((resolve) => setTimeout(resolve, 25))) assert.ok(Date.now() < end, `model request ${count} never came`);
  };
  await requested(1);
  const terminal = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${id}/attach/codex`, token ? { headers: { authorization: `Bearer ${token}` } } : {});
  t.after(() => terminal.terminate());
  await once(terminal, "open");
  // The run's process says it has a client across its channel, which the runner reads at its close.
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const began = Date.now();
  await a();
  const took = Date.now() - began;
  assert.ok(took >= 4_900 && took < 50_000, `its turn worked up to the drain's bound and was stopped there: ${took} ms`);
  assert.deepEqual(events.filter((event) => event.type === "drained").map(({ held, left }) => [held, left]), [[1, 1]]);
  assert.equal((await api("GET", `/runs/${id}`)).body.status, "working", "handed on still going");
  await runner();
  await requested(2);
  gw.release();
  await follow(api, id, ["completed", "failed"], { deadlineMs: 60_000 });
  const ended = (await api("GET", `/runs/${id}`)).body;
  assert.equal(ended.status, "completed", JSON.stringify(ended));
  const answers = journalOf(data, id).filter((entry) => entry.kind === "agentrun.message" && entry.data.role === "model");
  assert.deepEqual(answers.map((entry) => entry.data.text), ["Codex answered."]);
  assert.equal(gw.seen.length, 2, "the cut request, then the resumed turn's one");
});
