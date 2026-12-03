// A run's learning reads only the runs started for its own caller (run-caller.ts): the credential that opened the
// start's request (a server token by its id, a console key by its id), the person a backend names on a server token
// (AgentRun-Caller), or the run's trigger. Two people who run one agent each learn from their own runs alone: the
// compile turn at the end of bob's run is told nothing of alice's runs (their inputs, tool results or answers), and a
// learned workflow's replay check, started at bob's claim, replays bob's runs alone. A run with no caller (one started
// before callers were kept) reads no other run and no other run reads it.
//   (a) end to end, over HTTP: alice and bob each hold a server token, and a backend's person rides on a third; every
//       request the model was sent for bob's runs, the compile turn included, holds nothing of alice's or carol's input,
//       and bob's own compile is still asked (at his second run) with his first run in it;
//   (b) the replay check a claim starts replays the claimed run's caller's runs alone; a claim with no caller checks
//       nothing and serves nothing new;
//   (c) the AgentRun-Caller header is taken only from a request a server token opens, and only as a name.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { ended, learner, made } from "./learn-support.mjs";
import { landWorkflows, startAt } from "./learned-workflow-seed-support.mjs";
import { call, client, scratch, serve } from "./support.mjs";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { askedForCompile } = await import("../dist/learn/compile.js");

const RECORD = new URL("./fixtures/faux-learn-record.mjs", import.meta.url).pathname;
/** Tokens of 40 characters (api-token.ts takes 32 or more), no real ones. */
const ALICE = `alice-${"a".repeat(34)}`;
const BOB = `bob-${"b".repeat(36)}`;
const BACKEND = `backend-${"c".repeat(32)}`;
/** What alice's and carol's runs are asked: words no prompt of bob's may hold. */
const ALICE_SAYS = "alice-private-ledger-7731";
const CAROL_SAYS = "carol-private-ledger-5150";

const textOf = (value) => (typeof value === "string" ? value : Array.isArray(value) ? value.map((part) => (typeof part?.text === "string" ? part.text : "")).join("") : "");

/** The requests the faux model recorded in `file` (faux-learn-record.mjs) since byte `from`, each its JSON line. */
function recorded(file, from) {
  let text = "";
  try {
    text = readFileSync(file).subarray(from).toString("utf8");
  } catch {}
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
const sizeOf = (file) => { try { return statSync(file).size; } catch { return 0; } };
/** A recorded request's compile ask (learn/compile.ts askedForCompile), when its last user message is one, else "". */
const compileAskOf = (request) => {
  const last = textOf(request.messages.findLast((message) => message.role === "user")?.content);
  return askedForCompile(last) ? last : "";
};

test("(a) bob's compile turn is told nothing of alice's runs nor of a backend's other person's: only his own first run, at his second run's end", { timeout: 240_000 }, async (t) => {
  const file = join(await scratch(t), "requests.jsonl");
  writeFileSync(file, "");
  const server = await serve(t, { learning: "on", faux: RECORD, harnessTable: fauxTable(RECORD), tokens: [{ id: "alice", token: ALICE }, { id: "bob", token: BOB }, { id: "backend", token: BACKEND }] });
  const owner = server.api;
  // compile_after 2: a person's second completed run asks the compile, never a run of one whose first it is.
  await made(owner, learner("shared", { harness: "pi", learning: { compile_after: 2 }, instructions: `Answer the question.\nRecord: ${JSON.stringify(file)}` }));
  const as = (token, headers = {}) => { const api = client(server.baseUrl, token); return (method, path, body) => api(method, path, body, headers); };
  const alice = as(ALICE);
  const bob = as(BOB);
  const carol = as(BACKEND, { "AgentRun-Caller": "carol@example.test" });
  /** A run of the shared agent by `api` on `content`, ended with its learning: the requests the model was sent for it. */
  const run = async (api, content) => {
    const from = sizeOf(file);
    const res = await api("POST", "/agents/shared/runs", { input: { content } });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const { view } = await ended(api, res.body.run_id);
    assert.equal(view.status, "completed", JSON.stringify(view));
    return { id: res.body.run_id, requests: recorded(file, from) };
  };
  const a1 = await run(alice, `What is in ${ALICE_SAYS}?`);
  const c1 = await run(carol, `What is in ${CAROL_SAYS}?`);
  const b1 = await run(bob, "What is in bob-first-question?");
  const b2 = await run(bob, "What is in bob-second-question?");

  // Nothing of alice's or carol's reaches any request made for bob's runs: their turns, their compile turn.
  for (const { requests } of [b1, b2]) {
    const sent = JSON.stringify(requests);
    assert.ok(!sent.includes(ALICE_SAYS), "no prompt made for bob's run holds alice's input");
    assert.ok(!sent.includes(CAROL_SAYS), "no prompt made for bob's run holds carol's input");
  }
  // Bob's own learning still works: his first run compiles nothing (it is his first), his second asks the compile,
  // his first run among its traces.
  assert.deepEqual([b1, b2].map(({ requests }) => requests.filter(compileAskOf).length > 0), [false, true], "bob's compile is asked at his second run");
  const ask = b2.requests.map(compileAskOf).find(Boolean);
  assert.ok(ask.includes("bob-first-question"), "bob's compile reads his own first run");
  // Alice and carol each ran once: neither compiled on the other's runs.
  for (const { requests } of [a1, c1]) assert.equal(requests.filter(compileAskOf).length, 0);

  // Each run's launch names who it was started for.
  const store = await openSqliteStore({ dataDir: server.data, role: "runner" });
  t.after(() => store.close());
  const callers = await Promise.all([a1, c1, b1, b2].map(async ({ id }) => readLaunchBody((await store.runs.launch(id)).body)?.caller));
  assert.deepEqual(callers, ["token:alice", "token:backend/carol@example.test", "token:bob", "token:bob"]);
});

test("(c) AgentRun-Caller is taken only as a name, and only on a request a server token opens", { timeout: 60_000 }, async (t) => {
  const server = await serve(t, { runner: false, tokens: [{ id: "backend", token: BACKEND }] });
  const get = (headers) => call(server.port, { path: "/v2/agents", headers });
  assert.equal((await get({ authorization: `Bearer ${BACKEND}`, "agentrun-caller": "dana_01" })).status, 200);
  const bad = await get({ authorization: `Bearer ${BACKEND}`, "agentrun-caller": "dana/../erin" });
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.json.error.message, /AgentRun-Caller header is 1 to 128 letters/);
  const none = await get({ "agentrun-caller": "dana_01" });
  assert.equal(none.status, 400, none.text);
  assert.match(none.json.error.message, /taken only on a request a server token/);
});

// (b), at the runner: real runs of the store on a pi run of the faux gateway, as runner-promote-replay.test.mjs runs them.
const MODEL = "claude-sonnet-5-5";
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const FINAL = ["ended", "failed", "stopped"];
const answerFlow = {
  v: 2, name: "answer",
  schemas: {
    In: { type: "object", required: ["question"], properties: { question: { type: "string" } } },
    Answer: { type: "object", required: ["answer", "sure"], properties: { answer: { type: "number" }, sure: { type: "boolean" } } },
  },
  input: { schemaId: "In" }, output: { schemaId: "Answer", path: "answer" },
  root: { node: "extract", label: "answer", instructions: "Answer the question; say whether you are sure.", out: "Answer", as: "answer", tier: "fast" },
};
const offers = (body, name) => (body?.tools ?? []).some((tool) => tool?.name === name);
const hasResult = (body) => (body?.messages ?? []).some((message) => Array.isArray(message.content) && message.content.some((block) => block?.type === "tool_result"));
const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

async function runnerWorld(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learn-own-caller-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const gw = await startFauxGateway({
    call: ({ body }) => (offers(body, "submit") && !hasResult(body) ? { name: "submit", input: { value: { answer: 42, sure: true } } } : undefined),
    text: ({ body }) => (offers(body, "submit") ? "submitted" : JSON.stringify({ answer: 42, sure: true })),
  });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Learns" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"], learning: { compile_after: 3 } } });
  const route = { model: MODEL, provider: { api: "anthropic-messages", origin: gw.url, credential: () => `not-a-secret-${"pi"}` }, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, outputCeiling: 8_192, price: () => 0.001, fetch: globalThis.fetch };
  const logs = [];
  const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: Buffer.alloc(32, 7), routeOf: async () => route, computerForClaim: async () => ({ release: async () => {} }), log: (line) => logs.push(line) };
  const specOf = async (claim, run) => adapterRunSpecFromLaunch(readLaunchBody((await store.runs.launch(claim.runId)).body), run, deps, claim);
  runner = startRunner({ store, name: "runner-a", ...TIMING, createLoop: createAdapterLoop(specOf) });
  const ended = (id) => until(async () => {
    const row = await server.runs.get(id);
    return FINAL.includes(row?.state) && row.runner === null && row;
  }, `run ${id} ended`);
  const launchOf = (question, caller, at) => ({ input: { content: `${question}?`, question }, title: question, place: { mode: "runner" }, model: { provider: "anthropic", modelId: MODEL }, ...(caller ? { caller } : {}), ...(at ? { learning: startAt(at) } : {}) });
  const start = async (id, question, caller, at) => {
    await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: launchOf(question, caller, at) });
    return ended(id);
  };
  const replays = async () => {
    const out = [];
    for (const row of await server.runs.list({ agentId: "agent-1" })) {
      const replay = (await server.runs.launch(row.id)).body?.replay;
      if (replay) out.push({ row, of: replay.of });
    }
    return out;
  };
  return { dir, server, logs, start, replays };
}

test("(b) the replay check a claim starts replays the claimed run's caller's runs alone; a claim with no caller checks nothing", { timeout: 180_000 }, async (t) => {
  const w = await runnerWorld(t);
  // Three earlier runs each of alice's and bob's, and one of no caller's, each ended before the next starts.
  for (const [id, caller] of [["alice-0", "token:alice"], ["bob-0", "token:bob"], ["alice-1", "token:alice"], ["none-0", undefined], ["bob-1", "token:bob"], ["alice-2", "token:alice"], ["bob-2", "token:bob"]]) {
    const row = await w.start(id, `Question ${id}`, caller);
    assert.equal(row.state, "ended", JSON.stringify(row));
  }
  const seed = await landWorkflows(w.dir, "agent-1", [{ name: "answer", description: "Answers a question as a number", workflow: answerFlow }]);
  // A claim of no caller's run: nothing is checked, nothing replayed; the agent takes it.
  const none = await w.start("none-1", "What is two", undefined, seed);
  assert.equal(none.metrics?.path, "agent", JSON.stringify(none.metrics));
  assert.ok(w.logs.some((line) => line.includes("is not checked on this claim: this run names no caller")), w.logs.join("\n"));
  assert.deepEqual(await w.replays(), []);
  // Bob's claim: its check replays bob's three runs, never alice's or the one of no caller's.
  const run = await w.start("bob-3", "What is six times seven", "token:bob", seed);
  assert.equal(run.metrics?.path, "agent", JSON.stringify(run.metrics));
  const replays = await until(async () => {
    const all = await w.replays();
    return all.length >= 3 && all.every(({ row }) => FINAL.includes(row.state)) && all;
  }, "the check's replay runs ended");
  assert.deepEqual(replays.map(({ of }) => of).sort(), ["bob-0", "bob-1", "bob-2"], "bob's own runs alone");
});
