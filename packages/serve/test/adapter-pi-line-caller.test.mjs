// Who may call a pi session's model proxy with the session's key (kernel host/peer.ts, as every other harness's proxy
// asks it): pi calls from the run's own process, so that process alone may. Another process of the user that sends the
// right key is refused before its request is booked or sent, at the session's proxy and at a tier's. pi's own requests
// all go through: many in a row on kept and on new connections, while the run's tools start processes.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import diagnostics from "node:diagnostics_channel";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { closeOpenSessions, hostTools, MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { capRun, quiet, sleep, SONNET } from "./adapter-pi-cap-support.mjs";
import { follow, serve } from "./support.mjs";

const { openTierProxies, piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { harnessLogTo } = await import("../dist/harness-log-sink.js");
after(closeOpenSessions);

const skip = process.platform === "linux" ? false : "the check reads Linux's /proc";
const run = promisify(execFile);
const provider = { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"caller"}` };
const BODY = JSON.stringify({ model: MODEL, max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] });

/** The same request, with the same key, from a process of its own: what the proxy answered it. */
async function fromStranger(url, key, path = "/v1/messages") {
  const ask = `fetch(process.env.AT, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + process.env.KEY }, body: process.env.BODY }).then(async (r) => console.log(JSON.stringify({ status: r.status, text: await r.text() })))`;
  const { stdout } = await run(process.execPath, ["-e", ask], { env: { AT: `${url}${path}`, KEY: key, BODY }, timeout: 30_000 });
  return JSON.parse(stdout);
}

/** The harness lines of the peer check written while the test runs. */
function peerLines(t) {
  const lines = [];
  harnessLogTo((line) => void (line.includes("model_proxy.peer") && lines.push(line)));
  t.after(() => harnessLogTo(undefined));
  return lines;
}

/** One line for the one refused call, naming its run and never the key. */
function oneRefusal(lines, runId, key) {
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /"verdict":"refused"/);
  assert.ok(lines[0].includes(`"session":"${runId}"`), lines[0]);
  assert.ok(!lines[0].includes(key), "the line holds no key");
}

/** This process's fetches to a loopback proxy while the test runs: each one's address, key and status. */
function watched(t, headersFor = () => ({})) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!request.url.startsWith("http://127.0.0.1:")) return real(input, init);
    const at = { url: new URL(request.url).origin, key: request.headers.get("authorization")?.replace(/^Bearer /, "") };
    calls.push(at);
    const answer = await real(input, { ...init, headers: { ...Object.fromEntries(request.headers), ...headersFor(calls.length) } });
    at.status = answer.status;
    return answer;
  };
  t.after(() => void (globalThis.fetch = real));
  return calls;
}

const specOf = (script, tools, got) => (claim, claimed) => ({
  adapter: piAdapter({ runId: claim.runId, redact: heldRedactor((text) => text), run: claimed, model: MODEL, provider, fetch: scriptedOrigin(script, got), price: () => 0 }),
  session: { key: "root", label: "root", system: ["Answer."], tools: hostTools(tools), context: "fresh" },
  input: "go", hooks: quiet, gate: () => "allow",
});

test("another process that sends a pi session's own key is refused, and nothing of it is booked or sent", { skip, timeout: 60_000 }, async (t) => {
  const calls = watched(t);
  const lines = peerLines(t);
  let stranger;
  const tools = { look: { name: "look", replaySafe: false, run: async () => ((stranger = await fromStranger(calls[0].url, calls[0].key)), "looked") } };
  const { row, sent, asked } = await capRun(t, { specOf: (got) => specOf([{ call: "look" }, { say: "done" }], tools, got), runCap: { capUsd: () => undefined, modelOf: () => SONNET } });
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(stranger?.status, 403, JSON.stringify(stranger));
  assert.match(stranger.text, /admitted only from the session's own process/);
  assert.deepEqual(calls.map((call) => call.status), [200, 200], "pi's own two requests went through");
  assert.deepEqual([sent.length, asked.length], [2, 2], "nothing but pi's own two was booked or sent");
  oneRefusal(lines, row.id, calls[0].key);
});

test("a tier's proxy refuses another process that sends its key, and answers this one's", { skip, timeout: 60_000 }, async (t) => {
  const sent = [];
  const lines = peerLines(t);
  const hooks = { beforeRequest: async () => undefined, afterRequest: async () => undefined };
  const tiers = await openTierProxies(new Map([["strong", { provider, model: MODEL, fetch: scriptedOrigin([{ say: "hello" }], sent) }]]), hooks, (text) => text, [], undefined, "run-tier");
  t.after(() => tiers.close());
  const [[, , proxy]] = tiers.each;
  const stranger = await fromStranger(proxy.url, proxy.key);
  assert.equal(stranger.status, 403, JSON.stringify(stranger));
  assert.equal(sent.length, 0, "the stranger's request never left");
  const own = await fetch(`${proxy.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${proxy.key}` }, body: BODY });
  assert.equal(own.status, 200, await own.clone().text());
  await own.text();
  assert.equal(sent.length, 1);
  oneRefusal(lines, "run-tier", proxy.key);
});

test("a server's own pi run names itself in the line of a refused caller", { skip, timeout: 60_000 }, async (t) => {
  const lines = peerLines(t);
  const calls = watched(t);
  const { api } = await serve(t);
  const agent = await api("POST", "/agents", { definition: { id: "caller", version: 1, name: "Caller", instructions: "Answer.", skills: [], tools: [], place: { mode: "runner" }, approvals: "never", harness: "pi" } });
  assert.equal(agent.status, 201, JSON.stringify(agent));
  // The run's first request waits until a stranger has asked with its key.
  let stranger;
  const passed = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const key = request.headers.get("authorization")?.replace(/^Bearer /, "");
    const at = new URL(request.url);
    if (!stranger && key && at.hostname === "127.0.0.1") stranger = await fromStranger(at.origin, key, at.pathname);
    return passed(input, init);
  };
  t.after(() => void (globalThis.fetch = passed));
  const started = await api("POST", "/agents/caller/runs", { input: { content: "hi" } });
  assert.ok(started.status < 300, JSON.stringify(started));
  await follow(api, started.body.run_id, ["completed", "waiting", "idle"], { deadlineMs: 40_000 });
  assert.equal(stranger?.status, 403, JSON.stringify({ stranger, calls }));
  oneRefusal(lines, started.body.run_id, calls[0].key);
});

test("every request of a long pi turn goes through, on kept and on new connections, while processes are started beside it", { skip, timeout: 120_000 }, async (t) => {
  const STEPS = 40;
  // Every other request closes its connection behind it, so the next one opens a new one.
  const calls = watched(t, (nth) => (nth % 2 === 0 ? { connection: "close" } : {}));
  let opened = 0;
  const onOpen = () => void opened++;
  diagnostics.subscribe("undici:client:connected", onOpen);
  t.after(() => diagnostics.unsubscribe("undici:client:connected", onOpen));
  // Processes started one after the other while pi asks: a child forked from this process holds a copy of its sockets until its exec.
  let going = true;
  const forks = (async () => { let n = 0; for (; going; n++) { await run("true"); await sleep(2); } return n; })();
  t.after(() => void (going = false));
  const tools = { step: { name: "step", replaySafe: false, run: async () => ((await run("true")), "stepped") } };
  const script = [...Array.from({ length: STEPS }, () => ({ call: "step" })), { say: "done" }];
  const { row, sent } = await capRun(t, { specOf: (got) => specOf(script, tools, got), runCap: { capUsd: () => undefined, modelOf: () => SONNET }, ms: 90_000 });
  going = false;
  const started = await forks;
  t.diagnostic(`${calls.length} requests, ${opened} connections, ${started} processes started beside them`);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.deepEqual(calls.filter((call) => call.status !== 200), [], "none was refused");
  assert.deepEqual([calls.length, sent.length], [STEPS + 1, STEPS + 1], "none was asked twice");
  assert.ok(opened > STEPS / 4, `new connections were opened: ${opened}`);
  assert.ok(opened < STEPS, `and some were kept: ${opened}`);
});
