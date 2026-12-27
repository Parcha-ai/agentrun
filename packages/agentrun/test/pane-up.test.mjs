// The wait for a pane's session (paneUp) while a TUI is attached (patient): a server being redeployed answers through its
// gateway for a while, a 502 or a 504 on the run's read, and the wait goes on as it does for a server it cannot reach,
// so an attached terminal attaches again when the server is back. Without patience (the first attach) such an answer
// still fails the wait, as a server it cannot reach does.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runLocal } from "../lib/cli.mjs";
import { ASKED_WAIT_MAX_MS, endRead, paneUp, recordPace, refusedMessages } from "../lib/pane.mjs";
import { scratch } from "./support.mjs";

const TOKEN = "pane-up-test-token-0123456789";

/** A server whose run read answers `gateway` (its status, the gateway's page) the first time, then the run running; the
 *  attach route opens once the run has been read running. */
async function redeployed(t, gateway) {
  let reads = 0;
  let up = false;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    if (req.method === "GET" && req.url === "/v2/runs/run-9") {
      reads += 1;
      if (reads === 1) return res.writeHead(gateway, { "content-type": "text/html" }).end("<html><body>Bad Gateway</body></html>");
      up = true;
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ run_id: "run-9", status: "running", phase: "ready" }));
    }
    res.writeHead(404).end();
  });
  server.on("upgrade", (_req, socket) => socket.end(up ? "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n" : "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"));
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}/v2`, reads: () => reads };
}

const wait = (patient) => ({
  command: ["wait"], pathParams: [], help: [], options: {}, summary: "", route: "",
  run: async ({ values, env, io, cli }) => {
    await paneUp({ cli, target: cli.targetOf(values, env), io, runId: "run-9", path: "/v2/runs/run-9/attach/codex", name: "codex", label: "Codex session", patient });
    return 0;
  },
});

for (const gateway of [502, 504]) {
  test(`an attached pane's wait goes on through a ${gateway} on the run's read (a server being redeployed) and attaches when it is back; the first attach's wait fails on it`, { timeout: 30_000 }, async (t) => {
    const { env } = scratch(`pane-up-${gateway}`);
    const said = [];
    const io = { stdout: { write: () => true }, stderr: { write: (text) => (said.push(String(text)), true) } };
    const patient = await redeployed(t, gateway);
    assert.equal(await runLocal(wait(true), ["wait", "--base-url", patient.base], { ...env, AGENTRUN_API_KEY: TOKEN }, io), 0, said.join(""));
    assert.ok(patient.reads() >= 2, `the run read again after the ${gateway}: ${patient.reads()} reads`);
    assert.doesNotMatch(said.join(""), new RegExp(`http_${gateway}`), "the gateway's answer is not a failure said");
    said.length = 0;
    const first = await redeployed(t, gateway);
    assert.equal(await runLocal(wait(false), ["wait", "--base-url", first.base], { ...env, AGENTRUN_API_KEY: TOKEN }, io), 1);
    // A gateway's 5xx with no AgentRun error is the CLI's `unavailable`, naming the status it answered.
    assert.match(said.join(""), new RegExp(`GET /runs/run-9: unavailable: The server's gateway answered ${gateway}`));
  });
}

// The attach route's answers, raw, one per connection in turn (the last again): what paneUp's probe reads and how long.
async function attachAnswers(t, answers) {
  const { createServer: createNet } = await import("node:net");
  let i = 0;
  const server = createNet((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => answers[Math.min(i++, answers.length - 1)](socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/v2`;
}
const switched = (socket) => socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
const answered = (status) => (socket) => socket.end(`HTTP/1.1 ${status} X\r\nContent-Length: 0\r\n\r\n`);
const dropped = (socket) => socket.destroy();
const bare = { fail: (code, text) => Object.assign(new Error(text), { code }) };
const quiet = { stderr: { write() {} } };

test("an answer on the upgrade that is no refusal (none at all, 429, 502, 503, a 404 before the session is up) never runs the refusal's undoing: the wait goes on to 101", { timeout: 30_000 }, async (t) => {
  const base = await attachAnswers(t, [dropped, answered(429), answered(502), answered(503), answered(404), switched]);
  let undone = 0;
  await paneUp({ cli: bare, target: { base, token: TOKEN }, io: quiet, runId: "r", path: "/v2/runs/r/attach/codex", name: "codex", label: "Codex session", patient: true, refused: async () => void (undone += 1) });
  assert.equal(undone, 0);
});

test("a keep-alive 403 with Content-Length is read at its length, never waited out", { timeout: 30_000 }, async (t) => {
  const body = JSON.stringify({ error: { message: "Said at its length." } });
  const base = await attachAnswers(t, [(socket) => socket.write(`HTTP/1.1 403 Forbidden\r\nContent-Length: ${body.length}\r\nConnection: keep-alive\r\n\r\n${body}`)]);
  let undone = 0;
  const started = Date.now();
  await assert.rejects(paneUp({ cli: bare, target: { base, token: TOKEN }, io: quiet, runId: "r", path: "/p", name: "codex", label: "Codex session", refused: async () => void (undone += 1) }), /Said at its length\./);
  // Below the 2 s the probe waits a refusal's body out: read at its length, not at the wait's end.
  assert.ok(Date.now() - started < 1_900, `took ${Date.now() - started} ms`);
  assert.equal(undone, 1);
});

test("a refusal past 16 KiB is cut at the bound, never waited out, and says the plain line", { timeout: 30_000 }, async (t) => {
  const base = await attachAnswers(t, [(socket) => socket.write(`HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\n\r\nea60\r\n${"y".repeat(60_000)}`)]);
  const started = Date.now();
  await assert.rejects(paneUp({ cli: bare, target: { base, token: TOKEN }, io: quiet, runId: "r", path: "/p", name: "codex", label: "Codex session" }), /refused \(403\)/);
  assert.ok(Date.now() - started < 1_900, `took ${Date.now() - started} ms`);
});

/** A phase, a refusal and a failure reason as a hostile server would say them: an OSC that retitles the terminal, a bell, a
 *  screen clear, a right-to-left override, a line break, a right-to-left mark and more than a line's worth of words. */
const HOSTILE = `boot\u001b]0;PWNED\u0007\u001b[2J‮evil\nnext line‏ ${"x".repeat(1000)}`;
/** Every character a terminal would act on, or that reorders or hides a line, but the line break ending each line. */
const ACTED_ON = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f؜​-‏‪-‮⁦-⁩﻿]/;

/** A server whose run read answers `read` (its status, its body) every time; the attach route opens once it has been read,
 *  unless the read ends the wait first. */
async function saying(t, status, body) {
  let reads = 0;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    if (req.method === "GET" && req.url === "/v2/runs/run-9") return (reads += 1), res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    res.writeHead(404).end();
  });
  server.on("upgrade", (_req, socket) => socket.end(reads ? "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n" : "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"));
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/v2`;
}

const waitAs = (name) => ({
  command: ["wait"], pathParams: [], help: [], options: {}, summary: "", route: "",
  run: async ({ values, env, io, cli }) => {
    await paneUp({ cli, target: cli.targetOf(values, env), io, runId: "run-9", path: `/v2/runs/run-9/attach/${name}`, name, label: `${name} session` });
    return 0;
  },
});

for (const name of ["codex", "claude", "pi"]) {
  test(`agentrun ${name}'s wait for its session says the server's words on one line, cut of every control and invisible mark, at most 300 characters: the run's phase, a refused read, a failed run's reason`, { timeout: 30_000 }, async (t) => {
    const { env } = scratch(`pane-up-hostile-${name}`);
    const said = [];
    const io = { stdout: { write: () => true }, stderr: { write: (text) => (said.push(String(text)), true) } };
    const wait = (base) => runLocal(waitAs(name), ["wait", "--base-url", base], { ...env, AGENTRUN_API_KEY: TOKEN }, io);
    const cases = [
      // The phase the default `say` prints while the session comes up.
      [0, 200, { run_id: "run-9", status: "running", phase: HOSTILE }, `agentrun ${name}: boot ]0;PWNED [2J evil next line x`],
      [1, 409, { error: { code: `conflict${HOSTILE}`, message: HOSTILE } }, "GET /runs/run-9: conflictboot ]0;PWNED [2J evil next line x"],
      [1, 200, { run_id: "run-9", status: "failed", error: { message: HOSTILE } }, `Run run-9 has ended (failed): it has no ${name} session to attach to: boot ]0;PWNED [2J evil next line x`],
    ];
    for (const [code, status, body, line] of cases) {
      said.length = 0;
      assert.equal(await wait(await saying(t, status, body)), code, said.join(""));
      const text = said.join("");
      assert.ok(text.includes(line), `${JSON.stringify(line)} in ${JSON.stringify(text.slice(0, 400))}`);
      assert.doesNotMatch(text, ACTED_ON, "no control or invisible mark reaches the terminal");
      assert.doesNotMatch(text, /next line\n|x{301}/, "each of the server's words on one line, cut at 300 characters");
    }
  });
}

/** Text whose joiners are part of it: a Persian word and a joined emoji. */
const JOINED = "\u0645\u06cc\u200c\u0631\u0648\u0645 \u{1f469}\u200d\u{1f4bb}";

test("a TUI command's refused start says the server's words on one line, cut, at most 300 characters; a run ended before its TUI has its answer printed cut of every control and invisible mark, its lines kept", { timeout: 30_000 }, async (t) => {
  const { startPane } = await import("../lib/pane.mjs");
  const { endedFirst } = await import("../lib/codex.mjs");
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "POST" && req.url === "/v2/agents/box/runs") return json(409, { error: { code: `conflict${HOSTILE}`, message: HOSTILE } });
    if (req.method === "GET" && req.url === "/v2/runs/run-9") return json(200, { run_id: "run-9", status: "completed", result: { final_answer: `first‮ line‏\n${HOSTILE}\n${JOINED}` } });
    json(404, { error: { code: "not_found", message: "no such thing" } });
  });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const { env } = scratch("pane-up-hostile-start");
  const out = [];
  const err = [];
  const io = { stdout: { write: (text) => (out.push(String(text)), true) }, stderr: { write: (text) => (err.push(String(text)), true) } };
  const command = (run) => ({ command: ["go"], pathParams: [], help: [], options: {}, summary: "", route: "", run: async ({ values, env, io, cli }) => (await run(cli, cli.targetOf(values, env), io), 0) });
  const base = `http://127.0.0.1:${server.address().port}/v2`;
  const go = (run) => runLocal(command(run), ["go", "--base-url", base], { ...env, AGENTRUN_API_KEY: TOKEN }, io);

  assert.equal(await go((cli, target, io) => startPane({ cli, target, io, say: "agentrun pi", agent: "box", body: { input: { content: "" } } })), 1);
  assert.ok(err.join("").includes("agentrun pi: the run was not started: conflictboot ]0;PWNED [2J evil next line x"), err.join(""));
  assert.doesNotMatch(err.join(""), ACTED_ON);
  assert.doesNotMatch(err.join(""), /next line\n|x{301}/);

  err.length = 0;
  assert.equal(await go((cli, target, io) => endedFirst({ cli, target, io, runId: "run-9", status: "completed", flags: "", say: "agentrun claude" })), 0);
  const answer = out.join("");
  assert.ok(answer.startsWith("first line\nbootevil\nnext line x"), JSON.stringify(answer.slice(0, 80)));
  assert.ok(answer.includes(`\n${JOINED}`), "the joiners are part of the text");
  assert.doesNotMatch(answer.replace(JOINED, "").replace(/\n/g, ""), ACTED_ON, "the answer's lines kept, nothing a terminal acts on");
});

/** What checkPaneAgent says, and the exit, for the agent `agent` on a server whose read of any agent is a 404 with `message`. */
async function agentMissing(t, { agent, message, name = "claude", harness = "claude-agent", missing, flags = [], body = JSON.stringify({ error: { code: "not_found", message } }) }) {
  const { checkPaneAgent, targetFlags } = await import("../lib/pane.mjs");
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(404, { "content-type": "application/json" }).end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { env } = scratch("pane-up-no-agent");
  const said = [];
  const io = { stdout: { write: () => true }, stderr: { write: (text) => (said.push(String(text)), true) } };
  const command = { command: ["go"], pathParams: [], help: [], options: {}, summary: "", route: "", run: async ({ values, env, io, cli }) => (await checkPaneAgent({ cli, target: cli.targetOf(values, env), io, say: `agentrun ${name}`, agent, harness, missing, flags: targetFlags(values) }), 0) };
  const base = `http://127.0.0.1:${server.address().port}/v2`;
  const code = await runLocal(command, ["go", "--base-url", base, ...flags], { ...env, AGENTRUN_API_KEY: TOKEN }, io);
  assert.deepEqual(requests, [`GET /v2/agents/${encodeURIComponent(agent)}`], "the agent read once, nothing started");
  return { code, err: said.join("").replaceAll(base, "BASE") };
}
const WAY_OUT = "`agentrun agents list --base-url BASE` shows the ids, or name another with --agent AGENT_ID.";

test("an agent that isn't there, on a server whose 404 names no agent: the id and that no run was started come first, then the server's words, then the way out", { timeout: 30_000 }, async (t) => {
  for (const [name, harness] of [["claude", "claude-agent"], ["codex", "codex"], ["grok", "grok"], ["muse", "muse"], ["pi", "pi"]]) {
    const { code, err } = await agentMissing(t, { agent: "wrong-id", message: "Nothing is at this path.", name, harness });
    assert.equal(code, 1, err);
    assert.equal(err, `agentrun ${name}: there is no agent wrong-id on this server, so no run was started. not_found: Nothing is at this path. ${WAY_OUT}\n`);
  }
});

test("an agent that isn't there, on a server whose 404 names it already: the id stands there twice at most", { timeout: 30_000 }, async (t) => {
  const { code, err } = await agentMissing(t, { agent: "wrong-id", message: "no agent wrong-id" });
  assert.equal(code, 1, err);
  assert.equal(err, `agentrun claude: there is no agent wrong-id on this server, so no run was started. not_found: no agent wrong-id. ${WAY_OUT}\n`);
  assert.ok(err.split("wrong-id").length - 1 <= 2, err);
});

test("the default agent isn't there: its own next step is the one way out, after the server's words", { timeout: 30_000 }, async (t) => {
  const { noAgentHint } = await import("../lib/pane.mjs");
  const missing = noAgentHint("claude", "AGENTRUN_CLAUDE_AGENT");
  const { code, err } = await agentMissing(t, { agent: "claude", message: "Nothing is at this path.", missing });
  assert.equal(code, 1, err);
  assert.equal(err, `agentrun claude: there is no agent claude on this server, so no run was started. not_found: Nothing is at this path. ${missing}\n`);
  assert.doesNotMatch(err, /agents list/);
});

test("the way out names the server the command named: --base-url and --data both, as a shell reads them", { timeout: 30_000 }, async (t) => {
  const { code, err } = await agentMissing(t, { agent: "wrong-id", message: "no agent wrong-id", flags: ["--data", "/tmp/my data"] });
  assert.equal(code, 1, err);
  assert.match(err, /`agentrun agents list --base-url BASE --data '\/tmp\/my data'` shows the ids/);
});

test("a 404 that isn't the server's word on an agent, as a wrong address gives: the agent was not read, and nothing says that it isn't there", { timeout: 30_000 }, async (t) => {
  const noRoute = JSON.stringify({ error: { code: "not_found", message: "no route /typo/agents/right-id" } });
  for (const body of ["<html>404</html>", "", JSON.stringify({ error: { code: "no_route", message: "Nothing here." } }), noRoute]) {
    const { code, err } = await agentMissing(t, { agent: "right-id", body });
    assert.equal(code, 1, err);
    assert.match(err, /^agentrun claude: agent right-id was not read \((http_404: HTTP 404|no_route: Nothing here\.|not_found: no route \/typo\/agents\/right-id)\), so its harness can't be checked, and no run was started\.\n$/);
  }
});

test("an agent id with control characters that isn't there is named with none of them", { timeout: 30_000 }, async (t) => {
  const { code, err } = await agentMissing(t, { agent: "wrong\u001b[2J\u0007\r\n\u009b31m\u202eid", message: "Nothing is at this path." });
  assert.equal(code, 1, err);
  assert.ok(err.startsWith("agentrun claude: there is no agent wrong [2J 31m id on this server, so no run was started. "), JSON.stringify(err));
  assert.doesNotMatch(err.replace(/\n$/, ""), ACTED_ON);
});

test("a wait for a session says once why the run's read says it waits, and goes on until the session is up", { timeout: 30_000 }, async (t) => {
  let reads = 0;
  const server = createServer((req, res) => {
    reads += 1;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ run_id: "run-9", status: "running", phase: "starting", waiting: { message: "waiting for a free runner" } }));
  });
  server.on("upgrade", (_req, socket) => socket.end(reads > 1 ? "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n" : "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { env } = scratch("pane-up-waiting");
  const said = [];
  const io = { stdout: { write: () => true }, stderr: { write: (text) => (said.push(String(text)), true) } };
  const code = await runLocal(wait(false), ["wait", "--base-url", `http://127.0.0.1:${server.address().port}/v2`], { ...env, AGENTRUN_API_KEY: TOKEN }, io);
  assert.equal(code, 0, said.join(""));
  assert.equal(said.join("").split("waiting for a free runner").length, 2, said.join(""));
});

/** A server that keeps when each read of the run came (`reads`) and answers it `answer(n, res)`, `n` from 1; its attach
 *  route opens once `up(reads)` says so, and counts its probes. */
async function counted(t, { answer, up }) {
  const seen = { reads: [], probes: 0 };
  // Only those: a test machine may have a program that asks every open port for its first page.
  const server = createServer((req, res) => (req.url === "/v2/runs/run-9" ? answer(seen.reads.push(Date.now()), res) : res.writeHead(404).end()));
  server.on("upgrade", (_req, socket) => {
    seen.probes += 1;
    socket.on("error", () => {}).end(up(seen.reads) ? "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n" : "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { seen, base: `http://127.0.0.1:${server.address().port}/v2` };
}
const starting = (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ run_id: "run-9", status: "running", phase: "starting" }));
const limited = (res, headers) => res.writeHead(429, { "content-type": "application/json", ...headers }).end(JSON.stringify({ error: { code: "rate_limited", message: "Too many reads of this run." } }));
const waited = async (name, base, patient = false) => {
  const said = [];
  const io = { stdout: { write: () => true }, stderr: { write: (text) => (said.push(String(text)), true) } };
  const code = await runLocal(wait(patient), ["wait", "--base-url", base], { ...scratch(name).env, AGENTRUN_API_KEY: TOKEN }, io);
  return { code, said: said.join("") };
};

for (const patient of [false, true]) test(`a 429 on the run's read never ends the wait${patient ? " of a terminal attaching again" : ""}: the next read comes no sooner than its Retry-After says, the probe goes on, and nothing is said of it`, { timeout: 30_000 }, async (t) => {
  let limitedAt;
  let probesThen;
  const { seen, base } = await counted(t, {
    answer: (n, res) => (n === 1 ? ((limitedAt = Date.now()), (probesThen = seen.probes), limited(res, { "retry-after": "2" })) : starting(res)),
    up: (reads) => reads.length > 1,
  });
  const { code, said } = await waited(`pane-up-limited-${patient}`, base, patient);
  assert.equal(code, 0, said);
  assert.equal(seen.reads.length, 2);
  assert.ok(seen.reads[1] - limitedAt >= 2_000, `read again ${seen.reads[1] - limitedAt} ms after the 429`);
  assert.ok(seen.probes - probesThen >= 4, `probed ${seen.probes - probesThen} times after the 429`);
  assert.doesNotMatch(said, /rate_limited|unreachable/);
});

test("a wait whose run answers the same reads it 4 times at most in 30 seconds, a 429 that names no wait among them, and probes all the while", { timeout: 60_000 }, async (t) => {
  let began;
  const { seen, base } = await counted(t, {
    answer: (n, res) => (n === 2 ? limited(res) : starting(res)),
    up: (reads) => Date.now() - (began ??= reads[0] ?? Date.now()) >= 30_000,
  });
  const { code, said } = await waited("pane-up-counted", base);
  assert.equal(code, 0, said);
  assert.ok(seen.reads.length >= 3 && seen.reads.length <= 4, `${seen.reads.length} reads in 30 s`);
  assert.ok(seen.probes >= 60, `${seen.probes} probes in 30 s`);
});

test("a 429 that asks for a day: the run is read again after five minutes, while its terminal is not up yet and once it is open", { timeout: 30_000 }, async (t) => {
  assert.equal(ASKED_WAIT_MAX_MS, 300_000);
  // Before the terminal is up: the wait's clock is put forward to just before the five minutes, then past them.
  let ahead = 0;
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + ahead);
  const { seen, base } = await counted(t, {
    answer: (n, res) => (n === 1 ? (limited(res, { "retry-after": "86400" }), setTimeout(() => (ahead = 290_000), 500), setTimeout(() => (seen.early = seen.reads.length, ahead = 300_000), 1_500)) : starting(res)),
    up: (reads) => reads.length > 1,
  });
  const { code, said } = await waited("pane-up-limited-a-day", base);
  assert.equal(code, 0, said);
  assert.equal(seen.early, 1, "not read again before the five minutes are over");
  assert.equal(seen.reads.length, 2);
  // Once it is open: its ticks go by the pace.
  let clock = 0;
  const pace = recordPace(() => clock);
  await pace.read(async () => ({ refused: { status: 429, waitMs: 86_400_000 } }));
  clock = 299_999;
  assert.equal(pace.due(true), false);
  clock = 300_000;
  assert.equal(pace.due(), true);
});

test("a read of the run that never answers holds up no probe: the wait attaches when the route opens", { timeout: 30_000 }, async (t) => {
  let began;
  const { seen, base } = await counted(t, { answer: () => {}, up: (reads) => reads.length > 0 && Date.now() - (began ??= Date.now()) >= 7_000 });
  // Without the limit the wait would stand on that read for good.
  const done = await Promise.race([waited("pane-up-hung", base), sleep(15_000).then(() => undefined)]);
  assert.ok(done, `still waiting after 15 s, ${seen.probes} probes`);
  assert.equal(done.code, 0, done.said);
  assert.equal(seen.reads.length, 1, "a read cut at its limit is followed by the usual pause");
  assert.ok(seen.probes >= 15, `${seen.probes} probes beside the read`);
});

test("the messages a run did not take: the first read says none, each new one is said once by its id, its controls cut; a server that lists none says nothing", () => {
  const read = refusedMessages();
  const one = (id, reason = "It did not run.") => ({ message_id: id, reason, refused_at: "2026-12-24T05:00:00Z" });
  const line = (id) => `agentrun: message ${id} to this run: It did not run.`;
  assert.deepEqual(read(undefined), [], "no answer: the next read is the first");
  assert.deepEqual(read({ refused_messages: [one("before")] }), []);
  assert.deepEqual(read({ refused_messages: [one("before"), one("a"), one("b")] }), [line("a"), line("b")]);
  assert.deepEqual(read(undefined), []);
  assert.deepEqual(read({ refused_messages: [one("before"), one("a"), one("b"), null, { reason: "x" }, { message_id: "c" }] }), []);
  const none = refusedMessages();
  assert.deepEqual([{}, { refused_messages: null }, { status: "running" }].map(none), [[], [], []], "an older server, or a run that refused none");
  assert.deepEqual(none({ refused_messages: [one("a")] }), [line("a")], "the run's first");
  assert.doesNotMatch(read({ refused_messages: [one("d\u001b[2J", "a\u001b]0;t\u0007\nb")] })[0], /[\u0000-\u001f]/);
});

test("a closed session's run is read again only while it was closed as ended and its read says neither its end nor its cap, for 5 s at most with a slow server too; no answer is not asked for again", { timeout: 20_000 }, async () => {
  const reads = async (answers, over) => {
    let n = 0;
    const answer = await endRead(async () => answers[Math.min(n++, answers.length - 1)], over);
    return [answer?.status, n];
  };
  const [going, end] = [{ status: "running" }, { status: "cancelled" }];
  assert.deepEqual(await reads([going, going, going, end], true), ["cancelled", 4]);
  assert.deepEqual(await reads([going, end], false), ["running", 1], "another close");
  assert.deepEqual(await reads([{ status: "input_required", pending: { kind: "budget" } }, end], true), ["input_required", 1]);
  assert.deepEqual(await reads([undefined, end], true), [undefined, 1]);
  const lasted = async (read) => {
    const from = Date.now();
    assert.equal((await endRead(read, true))?.status, "running");
    return Date.now() - from;
  };
  // A server that answers at once, and one that takes 1.9 s for each read, the last of them given up.
  const slowly = (signal) => sleep(1_900, going, { signal }).catch(() => undefined);
  for (const took of await Promise.all([lasted(async () => going), lasted(slowly)])) assert.ok(took >= 4_700 && took < 5_500, `${took} ms`);
});

/** A server that refuses each attach 403 with `body` (none: no words), and answers `reads` by path, any other 403. */
async function refusing(t, reads, body = "") {
  const asked = [];
  const server = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const found = reads[req.url];
    res.writeHead(found ? 200 : 403, { "content-type": "application/json" }).end(JSON.stringify(found ?? { error: { code: "forbidden", message: "Not yours." } }));
  });
  server.on("upgrade", (_req, socket) => socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}/v2`, asked };
}
const runWith = (more) => ({ "/v2/runs/run-9": { run_id: "run-9", status: "running", agent_id: "helper", revision: "rev-1", ...more } });
const RUN = runWith({ computer: { kind: "sandbox", provider: "docker", state: "ready" } });
const agentOn = (harness, run = RUN, revision = "rev-1") => ({ ...run, "/v2/agents/helper": { agent_id: "helper", revision, definition: { ...(harness ? { harness } : {}) } } });
const PLAIN = "Attaching a terminal to this run was refused (403).";

for (const [what, reads, body, expected] of [
  ["a Claude Code run", agentOn("claude-agent"), "", "This run is on Claude Code, which `agentrun codex` can't open. Use `agentrun claude --run run-9`."],
  ["a run of an agent that names no harness (pi's)", agentOn(), "", "This run is on pi, which `agentrun codex` can't open. Use `agentrun pi --run run-9`."],
  ["a Codex run refused for another cause", agentOn("codex"), "", PLAIN],
  ["a pi run on no sandbox, which takes no terminal", agentOn("pi", runWith({})), "", PLAIN],
  ["a run whose agent was changed after it started", agentOn("claude-agent", RUN, "rev-2"), "", PLAIN],
  ["a Codex pane of a Claude Code agent", agentOn("claude-agent", runWith({ pane: "codex" })), "", PLAIN],
  ["a saved pi pane, which no command opens", agentOn("pi", runWith({ pane: "pi", computer: { kind: "sandbox" } })), "", PLAIN],
  ["a harness with no terminal", agentOn("constructor"), "", PLAIN],
  ["a run the key may not read", {}, "", PLAIN],
  ["an agent the key may not read", RUN, "", PLAIN],
  ["a refusal with the server's own words", agentOn("claude-agent"), JSON.stringify({ error: { code: "forbidden", message: "Only its owner may attach." } }), "Only its owner may attach."],
]) {
  test(`\`agentrun codex\` refused 403 at ${what} says: ${expected}`, { timeout: 30_000 }, async (t) => {
    const { env } = scratch("pane-up-refused");
    const said = [];
    const io = { stdout: { write: () => true }, stderr: { write: (text) => (said.push(String(text)), true) } };
    const { base, asked } = await refusing(t, reads, body);
    assert.equal(await runLocal(wait(false), ["wait", "--base-url", base], { ...env, AGENTRUN_API_KEY: TOKEN }, io), 1);
    assert.equal(said.join("").trim(), expected);
    if (body) assert.deepEqual(asked, [], "the server's words are said as they are, with nothing read");
  });
}
