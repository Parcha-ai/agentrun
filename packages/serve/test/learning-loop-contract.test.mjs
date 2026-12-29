import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { format } from "node:util";
import { ApiError } from "../dist/errors.js";
import { KeptAnswers } from "../dist/kept-answers.js";
import { forgetSignIn, saveSignIn } from "../dist/sign-ins-store.js";
import { openStore } from "../dist/store/index.js";
import { sealRunLaunch } from "../dist/store/seal.js";
import { agentLoopOverStore } from "../dist/store-reads/loop.js";
import { call, serve, serverLog, withEnv } from "./support.mjs";

const loop = "/agents/read/learning/loop";
const at = "2026-06-01T12:00:00.000Z";
const now = Date.parse(at);
const current = "ctx/synthetic-loop-active";
const forgotten = "ctx/synthetic-loop-retired";
const privateValue = "synthetic-loop-one-run-only";
const masked = "[redacted]";

async function fixture(t) {
  const seal = randomBytes(32);
  const token = randomBytes(24).toString("hex");
  withEnv(t, { AGENTRUN_SEAL_KEY: seal.toString("base64") });
  const lines = [];
  const log = serverLog(t);
  const errors = t.mock.method(ApiError.prototype, "body");
  const warning = (error) => lines.push(error.message);
  process.on("warning", warning);
  t.mock.method(console, "warn", (...args) => lines.push(format(...args)));
  function clean(value) {
    const text = JSON.stringify(value);
    for (const word of [token, seal.toString("base64"), current, forgotten, privateValue]) {
      assert.ok(!text.includes(word), "a private fixture value escaped");
    }
  }
  t.after(() => {
    process.off("warning", warning);
    clean([lines, log.text(), errors.mock.calls.map((c) => c.this.message)]);
  });

  let store;
  const { port } = await serve(t, {
    runner: false, harnesses: false, learning: "on", tokens: [{ id: "reader", token }],
    log: (line) => lines.push(line),
    openStore: async (options) => (store = await openStore(options)),
  });
  await store.agents.create({ id: "read", name: "read" }, { id: "rev-read", kind: "agentic",
    body: { instructions: "Answer.", tools: [], learning: { draft_after: 2, serve_after: 5 } } });
  // Tie every proposal on both engines, independent of the clock the store used for the insert.
  const proposal = store.learning.proposal.bind(store.learning);
  store.learning.proposal = async (...args) => {
    const kept = await proposal(...args);
    return kept && { ...kept, createdAt: now };
  };

  async function read(path = loop, status = 200, caller) {
    const reply = await call(port, { path: "/v2" + path, headers: {
      host: "127.0.0.1:7340", authorization: "Bearer " + token, "x-request-id": "loop",
      ...(caller ? { "agentrun-caller": caller } : {}),
    } });
    clean([reply.text, reply.headers]);
    assert.equal(reply.status, status, path + " " + reply.text.slice(0, 180));
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["x-request-id"], "loop");
    return reply;
  }

  async function end(id, { caller, workflow, errors = [], withheld = false, start = now } = {}) {
    const body = { input: { content: "Go." }, title: "t", place: { mode: "runner" },
      learning: { given: [], seed: "a".repeat(40), section: "", seedNotes: 0 },
      ...(caller ? { caller: "token:reader/" + caller } : {}) };
    await store.runs.create({ id, agentId: "read", revisionId: "rev-read", startedAt: start }, { body });
    const claim = await store.claim(id, "reader", { leaseMs: 60_000 });
    const proposal = { draft_errors: errors, ...(workflow ? { compiled: {
      workflow, attempts: [{ ok: false, errors }, { ok: true, errors: [] }],
    } } : {}) };
    await store.runs.update(claim, {
      state: "ended", outcome: "completed", costUsd: 0.5, endedAt: start + 1, metrics: { path: "agent" },
      ...(withheld ? { signInHanded: ["f".repeat(64)] } : {}),
    }, { also: [{ table: "learning_proposals", row: { turn: {}, proposal } }] });
  }
  return { read, store, end, seal, token };
}

function compile(run_id, workflow, errors, withheld = false) {
  return {
    run_id, round: 1, at, workflow,
    attempts: workflow === null ? [] : [{ ok: false, errors }, { ok: true, errors: [] }],
    digest: null, promoted: null, draft_errors: errors, withheld,
  };
}

function refusal(code, message) {
  return JSON.stringify({ error: { code, message, retryable: false, request_id: "loop" } });
}

test("a missing agent wins before either pointer read or the loop read", async (t) => {
  const { store, read } = await fixture(t);
  const get = t.mock.method(store.signIns, "get");
  const list = t.mock.method(store.runs, "list");
  const reply = await read("/agents/missing/learning/loop", 404);
  assert.equal(reply.text, refusal("not_found", "no agent missing"));
  assert.equal(get.mock.callCount(), 0);
  assert.ok(!list.mock.calls.some(({ arguments: [query] }) => query?.agentId === "missing"));
});

for (const failOn of [1, 2]) {
  test("pointer check " + failOn + " can withhold the whole loop before any compile read", async (t) => {
    const { store, read } = await fixture(t);
    const list = t.mock.method(store.runs, "list");
    const get = store.signIns.get.bind(store.signIns);
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    let reads = 0;
    store.signIns.get = async (agent, vendor) => {
      if (agent === "read" && vendor === "browserbase" && ++reads === failOn) {
        held.resolve("held");
        await release.promise;
        throw new Error("pointer read failed");
      }
      return get(agent, vendor);
    };
    const pending = read(loop, 403);
    try {
      assert.equal(await Promise.race([held.promise, pending.then(() => "answered")]), "held");
    } finally {
      release.resolve();
    }
    const reply = await pending;
    assert.equal(reads, failOn);
    assert.equal(reply.text, refusal("forbidden", "This server can't read the agent's browser sign-in (its seal key changed or is missing, or the sign-in is damaged), so what it learned is not shown."));
    assert.ok(!list.mock.calls.some(({ arguments: [query] }) => query?.agentId === "read"));
  });
}

test("the count follows each caller while tied compile turns keep the same order", async (t) => {
  const { end, read, store } = await fixture(t);
  await end("first", { caller: "one", workflow: "first-draft", start: now - 1 });
  await end("second", { caller: "two", errors: ["no draft"] });
  await end("third", { caller: "one", workflow: "ready" });
  await end("older");
  const compiles = [
    compile("third", "ready", []),
    compile("second", null, ["no draft"]),
    compile("first", "first-draft", []),
  ];
  for (const [caller, completed_runs] of [["one", 2], ["two", 1], [undefined, 0]]) {
    const got = await read(loop, 200, caller);
    assert.equal(got.text, JSON.stringify({ agent: "read", completed_runs, compiles }));
  }
  assert.equal((await agentLoopOverStore(store, "read", null)).completed_runs, 0);
});

test("names and both error lists lose live, forgotten, host and run values", async (t) => {
  const { store, end, read, seal, token } = await fixture(t);
  const save = (pointer) => saveSignIn(store, seal, { agentId: "read", provider: "browserbase", pointer });
  await save(forgotten);
  await forgetSignIn(store, seal, { remove: async () => {} }, "read", "browserbase");
  await save(current);
  await end("alpha", { workflow: current, errors: [forgotten, current, token, privateValue, "ordinary"] });
  await end("beta", { workflow: forgotten, errors: ["keep this"] });
  // Supply the sealed part of exactly one launch at the read boundary. A normal end erases it.
  const launch = store.runs.launchWithCensusDigest.bind(store.runs);
  const sealed = sealRunLaunch(seal, "alpha", { model: { key: privateValue } });
  store.runs.launchWithCensusDigest = async (id) => {
    const row = await launch(id);
    return id === "alpha" ? { ...row, sealed } : row;
  };
  const got = await read();
  assert.equal(got.text, JSON.stringify({ agent: "read", completed_runs: 0, compiles: [
    compile("beta", masked, ["keep this"]),
    compile("alpha", masked, [masked, masked, masked, masked, "ordinary"]),
  ] }));
});

test("a rejected cut and an unreadable hand withhold only their own errors even when the last read finishes first", async (t) => {
  const { store, end, read } = await fixture(t);
  await end("a", { workflow: "visible", errors: ["retain"] });
  await end("b", { workflow: "unknown", errors: [privateValue], withheld: true });
  await end("c", { workflow: "rejected", errors: [privateValue] });
  const commands = store.commands.bind(store);
  const first = Promise.withResolvers();
  const last = Promise.withResolvers();
  store.commands = async (id, ...args) => {
    if (id === "c") {
      first.resolve();
      await last.promise;
      throw new Error("command read failed");
    }
    const rows = await commands(id, ...args);
    if (id === "a") {
      await first.promise;
      last.resolve();
    }
    return rows;
  };
  const got = await read();
  assert.equal(got.text, JSON.stringify({ agent: "read", completed_runs: 0, compiles: [
    compile("c", "rejected", [], true),
    compile("b", "unknown", [], true),
    compile("a", "visible", ["retain"]),
  ] }));
});

test("the kept receipt uses its own pointer source and preserves learning cost", async (t) => {
  const { end, read } = await fixture(t);
  await end("shown", { workflow: "recorded" });
  await end("private", { workflow: "recorded" });
  const original = KeptAnswers.prototype.read;
  let checks = 0;
  t.mock.method(KeptAnswers.prototype, "read", function (id, key, build) {
    if (id !== "private") return original.call(this, id, key, build);
    return original.call(this, id, key, (from) => build({ ...from, signIns: {
      ...from.signIns,
      forgotten: async () => {
        checks++;
        return { refs: [], unreadable: true };
      },
    } }));
  });
  const shown = (await read("/runs/shown")).json;
  assert.equal(shown.cost.learning_usd, 0);
  assert.deepEqual(shown.learning_receipt.items, [{ kind: "workflow_compiled", workflow: "recorded", kept: false }]);
  const hidden = await read("/runs/private");
  assert.ok(checks > 0);
  assert.equal(hidden.json.learning_receipt, null);
  assert.equal(hidden.json.cost.learning_usd, shown.cost.learning_usd);
  assert.equal((await read("/runs/private")).text, hidden.text);
});
