// An agent's learning as its agent-level reads take it once a run asked to learn (POST /agents/{agent_id}/runs
// `learning: {settings}`): the newer of its newest run that asked (its start) and its current revision (its save).
// Proven here, through the API:
//   - an agent whose revision has no learning, after a keyed, capped run of it asked with compile_after 1: its view says
//     its learning (`learning.pending`), and the loop read counts its completed runs toward that run's compile_after
//     (1), not the default (20), never reading empty while its runs learn;
//   - an agent whose revision learns and no run of which asked reads as its revision says, its views the same bytes
//     before and after another agent's run asked;
//   - the newer wins: a revision saved after an asking run that says learning false reads as not learning (its view
//     off, its hold and its promotions read's audit line on that revision's numbers); a run that asks after that save is
//     on again with its settings;
//   - a tie goes to the run: one that asks in the millisecond its agent's revision was saved is the newer;
//   - an agent's purge takes every key naming its runs that asked, another agent's kept;
//   - runs A, B and C ask in order and B and C are purged: the agent reads A's settings, each purge taking its run's
//     key, the last one leaving none;
//   - an agent holding 500 named asking runs takes 50 asking starts at once: all named, none refused, the newest read;
//   - agents `a` and `a.b`: a's reads and a's purge never see or touch a.b's names;
//   - on a server whose learning is off, a run that asks is 400 learning_off in words, nothing stored, and capabilities
//     say the server takes no learning object (`features.run_learning` false).
// The audit's hold on the asking run's numbers is learn-audit-ledger.test.mjs's.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { learner, made, putLearning } from "./learn-support.mjs";
import { putPromotions } from "./learned-workflow-seed-support.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const { auditLoopOfAgent } = await import("../dist/runner/audit.js");
const { auditLoopOf } = await import("../dist/learning-setting.js");
const { askedLearningOf, noteRunLearning, runLearningNamesOf } = await import("../dist/agent-run-learning.js");

const KEY = `not-a-secret-${"agent-learning"}-41d7a0`;
/** Every variable these tests set or clear: the server holds no model key of its own. */
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "AGENTRUN_SERVE_GRADE_MODEL", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, what, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await sleep(50);
  }
}

/** A server with learning `learning`, a faux gateway and no model key of its own: every run brings its own. */
async function keyless(t, options = {}) {
  const gw = await startFauxGateway({ text: "Answered." });
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: "claude-sonnet-5-5" }, NAMES);
  const server = await serve(t, { learning: "on", faux: undefined, ...options });
  return { gw, ...server };
}

/** A keyed, capped run of agent `id` (with `extra`), followed to its end and its learning's. */
async function ran(api, id, extra = {}) {
  const res = await api("POST", `/agents/${id}/runs`, { input: { content: "Answer." }, model_key: KEY, max_cost_usd: 2, ...extra });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const { last } = await follow(api, res.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
  assert.equal(last.status, "completed", JSON.stringify(last));
  await until(async () => !["seeded", "reflecting"].includes((await api("GET", `/runs/${res.body.run_id}`)).body.learning?.state), `run ${res.body.run_id}'s learning ended`);
  return res.body.run_id;
}

/** What agent `id`'s agent-level learning reads answer, as sent. */
async function reads(api, id) {
  const out = {};
  for (const path of [`/agents/${id}`, `/agents/${id}/learning/loop`, `/agents/${id}/learning/promotions`]) {
    const res = await api("GET", path);
    assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.body)}`);
    out[path] = res.body;
  }
  return out;
}

test("an agent whose revision has no learning, once a run of it asked with compile_after 1: its view says its learning and its loop counts toward that run's compile_after", { timeout: 240_000 }, async (t) => {
  const { api } = await keyless(t);
  await made(api, agent("plain"));
  const before = (await api("GET", "/agents/plain")).body;
  assert.equal(before.learning, undefined, `no run asked yet: the agent does not learn (${JSON.stringify(before.learning)})`);
  await ran(api, "plain", { learning: { settings: { compile_after: 1 } } });
  await ran(api, "plain");
  const view = (await api("GET", "/agents/plain")).body;
  assert.equal(typeof view.learning?.pending, "number", `its view says its learning, as an agent's that learns: ${JSON.stringify(view.learning)}`);
  const loop = (await api("GET", "/agents/plain/learning/loop")).body;
  assert.equal(loop.completed_runs, 1, `2 completed runs counted toward the asking run's compile_after 1, never the default 20: ${JSON.stringify(loop)}`);
});

test("an agent whose revision learns, and no run of which asked, reads as its revision says: the same bytes before and after another agent's run asked", { timeout: 240_000 }, async (t) => {
  const { api } = await keyless(t);
  await made(api, learner("own", { learning: { compile_after: 1 } }));
  await made(api, agent("other"));
  await ran(api, "own");
  await ran(api, "own");
  const first = await reads(api, "own");
  assert.equal(typeof first["/agents/own"].learning?.pending, "number", JSON.stringify(first["/agents/own"].learning));
  assert.equal(first["/agents/own/learning/loop"].completed_runs, 1, `its revision's compile_after 1: ${JSON.stringify(first["/agents/own/learning/loop"])}`);
  await ran(api, "other", { learning: { settings: { compile_after: 5, audit_every: 1 } } });
  const again = await reads(api, "own");
  for (const path of Object.keys(first)) assert.equal(JSON.stringify(again[path]), JSON.stringify(first[path]), `${path} reads the same bytes`);
});

/** A learned workflow `answer` that takes the agent's own input, landed on agent `id`'s learning and promoted by its
 *  check, so its promotions read has a serving line with an audit line. */
async function serving(store, id) {
  const flow = {
    v: 2, name: "answer",
    schemas: { In: { type: "object", required: ["content"], properties: { content: { type: "string" } } }, Answer: { type: "object", required: ["answer"], properties: { answer: { type: "number" } } } },
    input: { schemaId: "In" }, output: { schemaId: "Answer", path: "answer" },
    root: { node: "chain", steps: [{ node: "extract", label: "answer", instructions: "Answer the question.", out: "Answer", as: "answer" }] },
  };
  const text = JSON.stringify(flow);
  const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const main = await putLearning(store, id, { "workflows/answer/workflow.json": text, "workflows/answer/README.md": "---\nname: answer\ndescription: Answers a question as a number; use when the person asks for the answer\n---\n" });
  await putPromotions(store, id, [{ workflow: "answer", digest, at: new Date().toISOString(), decided: "promote", reason: "checked: promoted", check: { compile_after: 5, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 5, agreed: 5, alone: 5, of: [] }, commit: main }]);
}

test("a revision saved between the hold's reads wins over an earlier run named in between", async () => {
  const learning = { audit_every: 2, hold_window: 6, hold_disagree: 3 };
  const revisions = { served: { createdAt: 1, body: { learning } } };
  let currentRevision = "served";
  const names = new Map();
  const store = {
    agents: {
      revision: async (id) => revisions[id],
      get: async () => betweenReads({ currentRevision }),
    },
    settings: {
      put: async (key, value) => names.set(key, { key, value }),
      all: async () => betweenReads([...names.values()]),
    },
    runs: {
      launch: async () => ({ body: { place: { mode: "runner" }, learning: { settings: { audit_every: 1, hold_window: 1, hold_disagree: 1 } } } }),
    },
  };
  // Snapshot whichever read comes first, then save a revision with the same hold numbers and publish the late name.
  async function betweenReads(snapshot) {
    if (currentRevision === "served") {
      revisions.saved = { createdAt: 4, body: { learning } };
      currentRevision = "saved";
      await noteRunLearning(store, "plain", "late", 3);
    }
    return snapshot;
  }
  await noteRunLearning(store, "plain", "visible", 2);
  assert.deepEqual(await auditLoopOfAgent(store, "plain", "served"), auditLoopOf(learning));
});

test("the newer wins: a revision saved after an asking run that says learning false makes the agent read as not learning, its hold and its promotions read's audit line on that revision's numbers; a run that asks after that save wins again with its settings", { timeout: 60_000 }, async (t) => {
  const { api, store } = await keyless(t, { runner: false });
  await made(api, agent("plain"));
  await serving(store, "plain");
  const asks = async (settings) => {
    const res = await api("POST", "/agents/plain/runs", { input: { content: "Go." }, model_key: KEY, max_cost_usd: 1, learning: { settings } });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    await sleep(5);
  };
  const hold = async () => auditLoopOfAgent(store, "plain", (await store.agents.get("plain")).currentRevision);
  /** The serving workflow's audit line's hold numbers, as GET .../learning/promotions sends them. */
  const auditLine = async () => {
    const read = await api("GET", "/agents/plain/learning/promotions");
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.serving?.length, 1, JSON.stringify(read.body));
    const { window, disagree } = read.body.serving[0].audit ?? {};
    return [window, disagree];
  };
  await asks({ compile_after: 2, audit_every: 2, hold_window: 4, hold_disagree: 2 });
  assert.equal(typeof (await api("GET", "/agents/plain")).body.learning?.pending, "number", "the asking run: on");
  assert.equal((await hold()).audit_every, 2, "the hold reads the asking run's numbers");
  assert.deepEqual(await auditLine(), [4, 2], "the promotions read's audit line is at the asking run's hold numbers");
  // (i) A revision saved after it, saying learning false: off, the hold on that revision's numbers (the defaults).
  const got = await api("GET", "/agents/plain");
  const saved = await api("PUT", "/agents/plain/definition", { definition: { name: "plain", instructions: "Answer again.", skills: [], tools: [], learning: false } }, { "if-match": got.headers.get("etag") });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  await sleep(5);
  const off = (await api("GET", "/agents/plain")).body;
  assert.equal(off.learning, undefined, `a revision saved after the asking run says learning false: not learning (${JSON.stringify(off.learning)})`);
  const defaults = auditLoopOf(undefined);
  assert.deepEqual(await hold(), defaults, "the hold falls back to that revision's numbers");
  assert.deepEqual(await auditLine(), [defaults.hold_window, defaults.hold_disagree], "and the audit line with it");
  assert.equal((await api("GET", "/agents/plain/learning/loop")).status, 200);
  // (ii) Another asking run after that save: on again, with its settings.
  await asks({ compile_after: 3, audit_every: 3, hold_window: 6, hold_disagree: 3 });
  assert.equal(typeof (await api("GET", "/agents/plain")).body.learning?.pending, "number", "a run that asks after that save: on again");
  assert.equal((await hold()).audit_every, 3, "the hold reads the newer asking run's numbers");
  assert.deepEqual(await auditLine(), [6, 3], "the audit line at the newer asking run's numbers");
});

test("a tie goes to the run: a run that asks to learn in the very millisecond its agent's revision was saved is the newer, and its agent reads as learning", { timeout: 60_000 }, async (t) => {
  // One frozen clock for the server and its store: the agent's save and the run's start read the same millisecond.
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 10, 28, 12) });
  const { api, store } = await keyless(t, { runner: false });
  await made(api, agent("plain"));
  assert.equal((await api("GET", "/agents/plain")).body.learning, undefined, "no run asked yet");
  const res = await api("POST", "/agents/plain/runs", { input: { content: "Go." }, model_key: KEY, max_cost_usd: 1, learning: { settings: { compile_after: 2 } } });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const named = await runLearningNamesOf(store.settings, "plain");
  const revision = await store.agents.revision((await store.agents.get("plain")).currentRevision);
  assert.deepEqual(named, [{ run: res.body.run_id, at: revision.createdAt }], "the run was named in the millisecond the revision was saved");
  const view = (await api("GET", "/agents/plain")).body;
  assert.equal(typeof view.learning?.pending, "number", `a tie goes to the run: the agent learns (${JSON.stringify(view.learning)})`);
});

test("an agent's purge takes every key naming a run of it that asked to learn; another agent's stay", { timeout: 60_000 }, async (t) => {
  const { api, store } = await keyless(t, { runner: false });
  const asked = { gone: [], kept: [] };
  for (const id of ["gone", "gone", "kept"]) {
    if (!asked[id].length) await made(api, agent(id));
    const res = await api("POST", `/agents/${id}/runs`, { input: { content: "Go." }, model_key: KEY, max_cost_usd: 1, learning: { settings: { compile_after: 2 } } });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    asked[id].unshift(res.body.run_id);
    // Ended as a runner ends it: a run of an agent being purged is final.
    await store.runs.update(await store.claim(res.body.run_id, "runner-test", { leaseMs: 60_000 }), { state: "ended" });
    await sleep(5);
    assert.deepEqual((await runLearningNamesOf(store.settings, id)).map((one) => one.run), asked[id], `${id}'s asking runs are named`);
  }
  // A name no run has (a server stopped between a start's name and its create): no run's purge takes it, the agent's does.
  await noteRunLearning(store, "gone", "never-made", Date.now());
  assert.equal((await api("POST", "/agents/gone/archive")).status, 200);
  const deleted = await api("DELETE", "/agents/gone");
  assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
  assert.deepEqual((await store.settings.all({ prefix: "agent.run_learning.gone." })).map((row) => row.key), [], "every key naming the purged agent's asking runs is gone, the one no run has too");
  assert.deepEqual((await runLearningNamesOf(store.settings, "kept")).map((one) => one.run), asked.kept, "the other agent's are as they were");
});

test("runs A, B and C ask to learn in that order and B and C are purged (DELETE /runs): the agent reads A's settings, never its revision's, and its keys name only the asking runs that are there", { timeout: 60_000 }, async (t) => {
  const { api, store } = await keyless(t, { runner: false });
  await made(api, agent("plain"));
  const names = async () => (await runLearningNamesOf(store.settings, "plain")).map((one) => one.run);
  const asked = {};
  for (const [who, compile_after] of [["A", 2], ["B", 3], ["C", 4]]) {
    const res = await api("POST", "/agents/plain/runs", { input: { content: "Go." }, model_key: KEY, max_cost_usd: 1, learning: { settings: { compile_after } } });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    asked[who] = res.body.run_id;
    // Ended as a runner ends it: only a final run is purged.
    await store.runs.update(await store.claim(res.body.run_id, "runner-test", { leaseMs: 60_000 }), { state: "ended" });
    await sleep(5);
  }
  assert.deepEqual(await names(), [asked.C, asked.B, asked.A], "each asking run that is there is named, newest first");
  assert.deepEqual(await askedLearningOf(store, "plain"), { compile_after: 4 }, "the agent reads C's settings");
  const purged = async (who) => {
    const res = await api("DELETE", `/runs/${asked[who]}`);
    assert.equal(res.status, 204, `${who}'s DELETE: ${JSON.stringify(res.body)}`);
  };
  await purged("C");
  assert.deepEqual(await names(), [asked.B, asked.A], "C's purge takes its name out");
  assert.deepEqual(await askedLearningOf(store, "plain"), { compile_after: 3 }, "the agent reads B's settings");
  await purged("B");
  assert.deepEqual(await names(), [asked.A], "B's purge takes its name out");
  assert.deepEqual(await askedLearningOf(store, "plain"), { compile_after: 2 }, "the agent reads A's settings, not its revision's");
  const view = (await api("GET", "/agents/plain")).body;
  assert.equal(typeof view.learning?.pending, "number", `its view says its learning on A's settings, its revision having none: ${JSON.stringify(view.learning)}`);
  await purged("A");
  assert.deepEqual(await names(), [], "the last asking run's purge takes its key: none left");
  assert.equal((await api("GET", "/agents/plain")).body.learning, undefined, "no asking run is there: its revision's (none)");
});

test("one agent holding 500 named asking runs takes 50 asking starts at once: every one answers 202 and is named, none refused, and the agent reads the newest", { timeout: 600_000 }, async (t) => {
  // One frozen clock for the server and its store: the 50 starts name themselves in the millisecond the agent was saved,
  // so the newest is the greatest run id (the tie rule), and a tie with the save goes to the run.
  const now = Date.UTC(2026, 10, 28, 12);
  t.mock.timers.enable({ apis: ["Date"], now });
  const { api, store } = await keyless(t, { runner: false });
  await made(api, agent("busy"));
  // 500 asking runs named before them, as their starts named them: plain names, no run made (a reader passes over them).
  const seeded = Array.from({ length: 500 }, (_, i) => `seed-${String(i).padStart(3, "0")}`);
  for (const [i, id] of seeded.entries()) await noteRunLearning(store, "busy", id, now - 1_000 - i);
  const starts = await Promise.all(Array.from({ length: 50 }, (_, i) => api("POST", "/agents/busy/runs", { input: { content: "Go." }, model_key: KEY, max_cost_usd: 1, learning: { settings: { compile_after: i + 1 } } })));
  const refused = starts.filter((res) => res.status !== 202);
  assert.deepEqual(refused.map((res) => res.status), [], `none refused: ${JSON.stringify(refused[0]?.body)}`);
  const ids = starts.map((res) => res.body.run_id);
  assert.deepEqual((await runLearningNamesOf(store.settings, "busy")).map((one) => one.run).sort(), [...ids, ...seeded].sort(), "every start is named, and every name before them stays");
  const newest = ids.reduce((a, b) => (a > b ? a : b));
  assert.deepEqual(await askedLearningOf(store, "busy"), { compile_after: ids.indexOf(newest) + 1 }, "the agent reads the newest start's settings");
});

test("agents a and a.b (an id holding another's and a dot): a's reads and a's purge never see or touch a.b's asking run", { timeout: 60_000 }, async (t) => {
  const { api, store } = await keyless(t, { runner: false });
  const asked = {};
  for (const [id, compile_after] of [["a", 2], ["a.b", 7]]) {
    await made(api, agent(id));
    const res = await api("POST", `/agents/${id}/runs`, { input: { content: "Go." }, model_key: KEY, max_cost_usd: 1, learning: { settings: { compile_after } } });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    asked[id] = res.body.run_id;
    // Ended as a runner ends it: a run of an agent being purged is final.
    await store.runs.update(await store.claim(res.body.run_id, "runner-test", { leaseMs: 60_000 }), { state: "ended" });
    await sleep(5);
  }
  assert.deepEqual(await askedLearningOf(store, "a"), { compile_after: 2 }, "a reads its own asking run's settings, never a.b's newer one");
  assert.deepEqual(await askedLearningOf(store, "a.b"), { compile_after: 7 }, "a.b reads its own");
  assert.equal((await api("POST", "/agents/a/archive")).status, 200);
  const deleted = await api("DELETE", "/agents/a");
  assert.equal(deleted.status, 204, JSON.stringify(deleted.body));
  assert.deepEqual(await askedLearningOf(store, "a.b"), { compile_after: 7 }, "a's purge left a.b's name: a.b reads its asking run's settings still");
  assert.equal(await askedLearningOf(store, "a"), undefined, "the purged agent reads no asking run");
});

test("on a server whose learning is off a run that asks to learn is 400 learning_off in words, nothing stored, and capabilities say the server takes no learning object", { timeout: 60_000 }, async (t) => {
  const { api, store } = await keyless(t, { learning: "off", runner: false });
  await made(api, agent("plain"));
  const res = await api("POST", "/agents/plain/runs", { input: { content: "Go." }, model_key: KEY, max_cost_usd: 1, learning: { settings: { compile_after: 1 } } });
  assert.deepEqual([res.status, res.body.error?.code], [400, "learning_off"], JSON.stringify(res.body));
  assert.equal(res.body.error.message, "Learning is off on this server.");
  assert.equal((await store.runs.list({})).length, 0, "no run made");
  const use = await api("POST", "/agents/plain/runs", { input: { content: "Go." }, model_key: KEY, max_cost_usd: 1, learning: "use" });
  assert.equal(use.status, 202, `"use" still starts a run there, given nothing: ${JSON.stringify(use.body)}`);
  const caps = (await api("GET", "/capabilities")).body;
  assert.equal(caps.features?.learning, "off");
  assert.equal(caps.features?.run_learning, false, JSON.stringify(caps.features));
});
