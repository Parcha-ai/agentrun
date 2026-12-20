import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { format } from "node:util";
import { ApiError } from "../dist/errors.js";
import { gradesOf } from "../dist/learn/promote.js";
import { asCaller, callerNow, tokenCaller } from "../dist/run-caller.js";
import { saveSignIn } from "../dist/sign-ins-store.js";
import { openStore } from "../dist/store/index.js";
import { checkedOf, landWorkflows } from "./learned-workflow-seed-support.mjs";
import { call, serve, serverLog, withEnv } from "./support.mjs";

const stamp = "2026-06-01T12:00:00.000Z";
const now = Date.parse(stamp);
const pointer = "private-grade-pointer";
const key = "synthetic-gateway-grade-value";
const workflow = (name) => ({
  name, description: "Reads an answer.",
  workflow: { v: 2, name, root: { node: "extract", label: "answer", instructions: "Read the answer." } },
});

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const seal = randomBytes(32);
  const token = randomBytes(24).toString("hex");
  withEnv(t, { AGENTRUN_SEAL_KEY: seal.toString("base64") }, [
    "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG",
    "AGENT_MODEL_PRICE", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY",
  ]);
  const lines = [];
  const stderr = serverLog(t);
  const errors = t.mock.method(ApiError.prototype, "body");
  const warning = (error) => lines.push(error.message);
  process.on("warning", warning);
  t.mock.method(console, "warn", (...args) => lines.push(format(...args)));
  function clean(value) {
    const text = JSON.stringify(value);
    for (const word of [pointer, key, token, seal.toString("base64")]) {
      assert.ok(!text.includes(word), "a private fixture value escaped");
    }
  }
  t.after(() => {
    process.off("warning", warning);
    clean([stderr.text(), lines, errors.mock.calls.map((c) => c.this.message)]);
  });

  let store;
  const { port, api } = await serve(t, {
    runner: false, harnesses: false, learning: "on", faux: undefined,
    tokens: [{ id: "reader", token }], log: (line) => lines.push(line),
    openStore: async (options) => (store = await openStore(options)),
  });
  await store.agents.create({ id: "reader", name: "reader" }, { id: "rev", kind: "agentic",
    body: { instructions: "Answer.", tools: [], learning: true } });
  async function put(path, body, status = 200) {
    const got = await call(port, { path: "/v2" + path, method: "PUT", body, headers: {
      authorization: "Bearer " + token, "content-type": "application/json", "x-request-id": "grading",
    } });
    clean([got.headers, got.text]);
    assert.equal(got.status, status, path + " " + got.text.slice(0, 250));
    assert.equal(got.headers["x-request-id"], "grading");
    assert.equal(got.headers["cache-control"], "no-store");
    return got.text;
  }
  const grade = (id, body, status) => put("/runs/" + id + "/grade", body, status);
  async function gateway(api_key) {
    const reply = await api("PUT", "/settings/model-gateway", {
      base_url: "http://127.0.0.1:9", api_key, models: { default: "gpt-6-luna" },
    });
    clean([reply.body, [...reply.headers]]);
    assert.equal(reply.status, 200);
  }
  const grades = () => gradesOf(store.learning, "reader");
  async function seed(id, { path = "agent", metrics, price = 0.5, settings, running, protectedTurn } = {}) {
    const body = {
      input: { content: "Go." }, title: "Question", place: { mode: "runner" },
      model: { provider: "agent-model", modelId: "gpt-6-luna" },
      learning: { seed: null, section: "", settings },
      ...(protectedTurn ? { features: { turn_budget_v1: true }, turn_id: "one",
        host_scope: { source: "example", kind: "session", id: "test", version: "1" } } : {}),
    };
    await store.runs.create({ id, agentId: "reader", revisionId: "rev", startedAt: now - 1000 }, { body });
    const claim = await store.claim(id, "runner-one", { leaseMs: 60_000 });
    if (!running) await store.runs.update(claim, {
      state: "ended", summary: "Answer.", outcome: "completed", costUsd: price, endedAt: now,
      metrics: { path, ...metrics },
    });
  }
  async function served(name = "answer") {
    const flow = workflow(name);
    await landWorkflows(store, "reader", [flow]);
    return { path: "workflow", workflow: name, workflow_digest: checkedOf([flow])[0].digest, workflow_promotion: 3 };
  }
  return { store, seed, served, grade, grades, gateway, lines, seal };
}

function refusal(code, message, extra = {}) {
  return JSON.stringify({ error: { code, message, retryable: code === "run_learning", request_id: "grading", ...extra } });
}
function invalid(field, reason, message, extra) {
  return refusal("input_invalid", message, { fields: [{ field, reason, message, ...extra }] });
}

test("row lookup precedes parsing and grade validation keeps the first refusal", async (t) => {
  const { seed, grade, grades } = await fixture(t);
  assert.equal(await grade("missing", "{", 404), refusal("not_found", "no run missing"));
  await seed("ended");
  for (const [body, field, reason, message, extra] of [
    [{ unknown: 0 }, "unknown", "not_allowed", "The body keeps no field unknown."],
    [{}, "correct", "missing", "correct is true or false: whether the run's answer was right"],
    [{ correct: 0, expected: 1 }, "correct", "wrong_type", "correct is true or false: whether the run's answer was right"],
    [{ correct: true, expected: [] }, "expected", "wrong_type", "expected is an object: the fields a right answer's JSON holds"],
    ['{"correct":false,"expected":{"rows":[{"__proto__":1}]}}', "expected", "not_allowed", "expected holds no key named __proto__, at any depth"],
    [{ correct: true, source: "other", label: 3 }, "source", "not_an_option", 'source is one of feedback, eval, e.g. "feedback"', { example: "feedback" }],
    [{ correct: true, label: "a".repeat(4001) }, "label", "wrong_type", "label is a string of at most 4000 characters: the grade's words"],
  ]) {
    assert.equal(await grade("ended", body, 422), invalid(field, reason, message, extra));
  }
  assert.deepEqual(await grades(), []);
  await seed("limit", { settings: { draft_after: 2, serve_after: 5 } });
  await grade("limit", { correct: true, label: "a".repeat(4000) });
});

test("grades refuse unfinished runs, replays and shadows without writing", async (t) => {
  const { seed, grade, grades } = await fixture(t);
  const shadow = "An audit's shadow run is never graded: grade the run it audits.";
  for (const [id, options, message] of [
    ["active", { running: true }, "A run is graded once it has ended."],
    ["replayed", { path: "replay" }, "A replay run is never graded: its answer is scored against the run it replays."],
    ["judged", { path: "audit" }, shadow],
    ["audit.parent", {}, shadow],
  ]) {
    await seed(id, options);
    assert.equal(await grade(id, { correct: false }, 422), invalid("run_id", "not_allowed", message));
  }
  assert.deepEqual(await grades(), []);
});

test("eval and default feedback replace the record and preserve the response key order", async (t) => {
  const { seed, grade, grades } = await fixture(t);
  await seed("answer", { path: "unknown" });
  const expected = { value: 42 };
  const tail = { graded_at: stamp, path: "agent", workflow: null, workflow_digest: null, feedback: null };
  assert.equal(await grade("answer", { correct: true, expected, source: "eval" }), JSON.stringify({
    run_id: "answer", correct: true, expected, source: "eval", ...tail,
  }));
  assert.deepEqual(await grades(), [{ run: "answer", correct: true, expected, source: "eval", at: stamp, path: "agent", feedback: null, seq: 1 }]);
  assert.equal(await grade("answer", { correct: false }), JSON.stringify({
    run_id: "answer", correct: false, source: "feedback", ...tail,
  }));
  assert.deepEqual(await grades(), [{ run: "answer", correct: false, source: "feedback", at: stamp, path: "agent", feedback: null, seq: 2 }]);
});

test("a protected run's grade with words is refused 409, nothing stored: the host sends its correction as a follow-up with model_key; a grade without words is kept", async (t) => {
  // A run held to a turn budget spends its own model key alone. A correction round hands none, and its end erased the
  // run's, so a round would spend the server's key, its learning compile outside the turn's usage. The grade's words would
  // otherwise be dropped with no round to carry them, so they're refused where the caller can still send them.
  const { store, seed, grade, grades, gateway } = await fixture(t);
  await gateway(key);
  await seed("managed", { protectedTurn: true });
  const { evidence } = await import("./turn-evidence.mjs");
  const cut = await evidence(store, "managed", 5);
  const before = await store.usageSnapshots.head("managed");
  const { endedAt, epoch } = await store.runs.get("managed");
  const steer = { kind: "steer", body: { text: "Again.", feedback: { round: "correction" } } };
  // A command body alone cannot request an internal continuation.
  await assert.rejects(store.runs.reopen("managed", steer, { endedAt }),
    error => error.constructor.name === "TurnConflict");
  await assert.rejects(store.runs.reopen("managed", steer, { endedAt, feedbackEpoch: epoch - 1 }),
    error => error.constructor.name === "RunFinal");
  const refused = JSON.parse(await grade("managed", { correct: false, label: "Check the sum." }, 409));
  assert.equal(refused.error.code, "not_continuable");
  assert.match(refused.error.message, /turn budget/);
  assert.match(refused.error.message, /follow-up/);
  assert.match(refused.error.message, /model_key/);
  assert.deepEqual(await grades(), [], "nothing stored");
  assert.deepEqual(await store.commands("managed", 0), [], "nothing written");
  assert.equal((await store.runs.get("managed")).state, "ended", "the run stays ended");
  assert.deepEqual(await store.usageSnapshots.head("managed"), before);
  assert.deepEqual(await store.usageSnapshots.cut("managed", before.sequence), cut);
  // The same grade without words is kept, and opens nothing.
  const kept = JSON.parse(await grade("managed", { correct: false }));
  assert.equal(kept.feedback, null);
  assert.equal((await grades()).length, 1, "kept");
  assert.deepEqual(await store.commands("managed", 0), []);
});

test("a grade with words is refused, retryably, when the run's launch can't be read: nothing is stored, and a grade without words is still kept", async (t) => {
  const { store, seed, grade, grades } = await fixture(t);
  await seed("unread", { protectedTurn: true });
  const launch = store.runs.launch.bind(store.runs);
  store.runs.launch = async (id) => (id === "unread" ? Promise.reject(new Error("the store can't answer")) : launch(id));
  const refused = JSON.parse(await grade("unread", { correct: false, label: "Check the sum." }, 503));
  assert.equal(refused.error.code, "unavailable");
  assert.deepEqual(await grades(), [], "nothing stored");
  assert.equal(JSON.parse(await grade("unread", { correct: false })).feedback, null);
  assert.equal((await grades()).length, 1, "a grade without words is kept");
  store.runs.launch = launch;
});

test("a grade whose label is empty or only whitespace opens no correction round; one with words does", async (t) => {
  const { store, seed, grade, gateway } = await fixture(t);
  await gateway(key);
  for (const [n, label] of ["", "   ", "\t\n "].entries()) {
    const id = `blank-${n}`;
    await seed(id);
    assert.equal(JSON.parse(await grade(id, { correct: false, label })).feedback, null, JSON.stringify(label));
    assert.deepEqual(await store.commands(id, 0), [], `${JSON.stringify(label)}: nothing written`);
  }
  await seed("worded");
  assert.equal(JSON.parse(await grade("worded", { correct: false, label: "Check the sum." })).feedback, "correction");
});

test("a live gateway change permits exactly one correction and its pending end refuses another grade", async (t) => {
  const { store, seed, grade, grades, gateway } = await fixture(t);
  const body = { correct: false, label: "  Check the sum.  " };
  await gateway(null);
  await seed("without");
  assert.equal(JSON.parse(await grade("without", body)).feedback, null);
  assert.deepEqual(await store.commands("without", 0), []);
  await gateway(key);
  await seed("own", { settings: { draft_after: 2, serve_after: 5 } });
  assert.equal(JSON.parse(await grade("own", body)).feedback, null);
  assert.deepEqual(await store.commands("own", 0), []);
  // The key arrives after the grade is stored but before the feedback round asks whether it may open.
  await gateway(null);
  await seed("eligible");
  const change = store.learning.changeRecords.bind(store.learning);
  let added = false;
  store.learning.changeRecords = async (id, kind, ...args) => {
    const result = await change(id, kind, ...args);
    if (kind === "grade" && !added) {
      added = true;
      await gateway(key);
    }
    return result;
  };
  assert.equal(await grade("eligible", body), JSON.stringify({
    run_id: "eligible", correct: false, source: "feedback", graded_at: stamp, path: "agent",
    workflow: null, workflow_digest: null, feedback: "correction",
  }));
  assert.ok(added);
  const commands = await store.commands("eligible", 0);
  assert.equal(commands.length, 1);
  const [command] = commands;
  assert.equal(command.kind, "steer");
  assert.deepEqual(command.body, { text: "Check the sum.", feedback: {
    round: "correction", correct: false, kept: { state: "ended", summary: "Answer.", outcome: "completed", endedAt: now },
  } });
  const kept = await grades();
  assert.equal(kept.find((row) => row.run === "eligible").feedbackCommand, command.id);
  await store.claim("eligible", "runner-two", { leaseMs: 60_000 });
  assert.equal(await grade("eligible", body, 409), refusal("run_learning", "The run is still learning from its answer: grade it once that ends."));
  assert.deepEqual(await grades(), kept);
  assert.equal((await store.commands("eligible", 0)).length, 1);
});

test("served cost, digest and promotion survive a grade while its workflow name is cut", async (t) => {
  const { store, seed, served, grade, grades, seal } = await fixture(t);
  const metrics = await served(pointer);
  const digest = metrics.workflow_digest;
  await saveSignIn(store, seal, { agentId: "reader", provider: "browserbase", pointer });
  const costs = [["paid", 0.012345], ["free", 0], ["unknown", null]];
  for (const [id, price] of costs) {
    await seed(id, { metrics, price });
    assert.equal(await grade(id, { correct: true, label: "Keep this." }), JSON.stringify({
      run_id: id, correct: true, source: "feedback", graded_at: stamp, path: "workflow",
      workflow: "[redacted]", workflow_digest: digest, feedback: null,
    }));
    assert.deepEqual(await store.commands(id, 0), []);
  }
  const kept = await grades();
  assert.deepEqual(kept.map((g) => [g.run, g.promotion, g.digest]), costs.map(([id]) => [id, 3, digest]));
  const audit = await store.learning.records("reader", "audit");
  assert.equal(JSON.stringify(audit.map(({ data }) => [data.run, data.source, data.served_cost, data.shadow_cost, data.agreed])),
    JSON.stringify(costs.map(([id, price]) => [id, "grade", price, null, true])));
});

test("a held audit finishes inside the write turn before the answer reads its pointers", async (t) => {
  const { store, seed, served, grade, grades } = await fixture(t);
  await seed("first", { metrics: await served() });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const trace = [];
  const change = store.learning.changeRecords.bind(store.learning);
  store.learning.changeRecords = async (id, kind, ...args) => {
    if (kind === "audit") {
      entered.resolve("audit");
      await release.promise;
    }
    const result = await change(id, kind, ...args);
    trace.push(kind);
    return result;
  };
  const get = store.signIns.get.bind(store.signIns);
  store.signIns.get = (id, vendor) => {
    if (vendor === "browserbase") trace.push("shown");
    return get(id, vendor);
  };
  const pending = grade("first", { correct: true });
  try {
    assert.equal(await Promise.race([entered.promise, pending]), "audit");
    assert.equal((await grades()).length, 1);
    assert.deepEqual(trace, ["grade"]);
  } finally {
    release.resolve();
  }
  assert.equal(JSON.parse(await pending).workflow, "answer");
  assert.deepEqual(trace, ["grade", "audit", "shown"]);
});

test("an audit failure logs once and an unreadable pointer masks the already kept grade", async (t) => {
  const { store, seed, served, grade, grades, lines } = await fixture(t);
  await seed("kept", { metrics: await served() });
  const change = store.learning.changeRecords.bind(store.learning);
  store.learning.changeRecords = async (id, kind, ...args) => {
    if (kind === "audit") throw new Error("audit unavailable");
    return change(id, kind, ...args);
  };
  store.signIns.get = async () => { throw new Error("unavailable"); };
  const reply = JSON.parse(await grade("kept", { correct: false }));
  assert.equal(reply.workflow, "[redacted]");
  assert.equal((await grades()).length, 1);
  assert.equal(lines.filter((line) => line.includes("the grade wrote no audit row (audit unavailable)")).length, 1);
});

// The lister and run notices read the same handle without a request caller.
// Count only the grade's router, handler, write turn and possible refusal reread.
function gradeReads(t, store, runId) {
  let reads = 0;
  const get = store.runs.get;
  t.mock.method(store.runs, "get", function (id) {
    if (id === runId && callerNow() === tokenCaller("reader")) reads++;
    return get.call(this, id);
  });
  return () => reads;
}

for (const race of ["turn", "record"]) {
  test("a purge at the " + race + " check returns the tombstone and keeps no grade", async (t) => {
    const { store, seed, grade, grades } = await fixture(t);
    await seed("gone");
    const reads = gradeReads(t, store, "gone");
    const purge = () => store.runs.purge("gone", { meters: null, spend: { usd: 0.5 }, learning: null });
    if (race === "turn") {
      // The write turn checks the agent before it checks the run.
      const get = store.agents.get.bind(store.agents);
      store.agents.get = async (id) => {
        if (id === "reader" && callerNow() === tokenCaller("reader")) await purge();
        return get(id);
      };
    }
    let writes = 0;
    const change = store.learning.changeRecords.bind(store.learning);
    store.learning.changeRecords = async (id, kind, ...args) => {
      if (kind === "grade") {
        writes++;
        if (race === "record") {
          // An unrelated read can land between the turn check and the grade write.
          await asCaller(() => undefined, () => store.runs.get("gone"));
          await purge();
        }
      }
      return change(id, kind, ...args);
    };
    const text = await grade("gone", { correct: false }, 410);
    assert.equal(text, refusal("purged", "The run gone was purged: what it was given and did is gone, and its cost stays in every total.", {
      details: { run_id: "gone", agent_id: "reader", state: "ended", started_at: "2026-06-01T11:59:59.000Z",
        ended_at: stamp, cost_usd: 0.5, cost_upper_bound: false, tools_usd: null, purged_at: stamp },
    }));
    assert.equal(reads(), race === "turn" ? 3 : 4);
    assert.equal(writes, race === "turn" ? 0 : 1);
    assert.deepEqual(await grades(), []);
  });
}

test("a different grade failure propagates without a purge reread", async (t) => {
  const { store, seed, grade, grades } = await fixture(t);
  await seed("other");
  const reads = gradeReads(t, store, "other");
  store.learning.changeRecords = async () => { throw new ApiError("unavailable", "grade unavailable"); };
  const reply = await grade("other", { correct: true }, 503);
  assert.equal(JSON.parse(reply).error.message, "grade unavailable");
  assert.equal(reads(), 3);
  assert.deepEqual(await grades(), []);
});
