// cap 5, a message lowers it to 2, the run pauses at 2, stop, message, raise to 3 (before the claim / after the new pause).
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { foldCapRaiseState } from "../dist/runner/cap-raise-state.js";
import { capNowOf, KINDS } from "../dist/runner/journal-kinds.js";
import { runEntries } from "../dist/store-reads/journal.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, serve, startInProcessRunner, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"];
const KEY = (n) => `not-a-secret-${"lowered-row-key"}-${n}`;
const SPENT = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" };
const until = async (done, what) => {
  for (let tries = 0; tries < 3_000; tries++) { if (await done()) return; await new Promise((r) => setTimeout(r, 20)); }
  assert.fail(`never ${what}`);
};

for (const harness of (process.env.ROW_HARNESS ?? "pi,claude-agent,codex").split(",")) for (const order of ["before the claim", "after the new pause"]) {
  test(`${harness}: cap 5 lowered to 2, stop, message, raise to 3 ${order}`, { timeout: 250_000 }, async (t) => {
    await serverStoreOnTarget();
    const state = { refusal: undefined };
    const posts = () => gw.requests.filter((r) => r.method === "POST");
    // The first request books $1.92; each one after the raise books $0.03, so the turn fits under 3.
    const usage = { input: 64_000, output: 2 };
    const gw = await startFauxGateway({ text: "Answered.", usage,
      call: () => (posts().length === 1 ? { name: "nothing_here", input: {} } : undefined),
      refuse: () => (posts().length > 1 ? state.refusal : undefined) });
    t.after(() => gw.close());
    withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: harness === "claude-agent" ? "claude-sonnet-5-6" : "gpt-6.1-terra", AGENT_MODEL_PRICE: "30,1" }, NAMES);
    const server = await serve(t, { faux: undefined, runner: false });
    const { api, store } = server;
    let current;
    const up = async () => {
      const close = await startInProcessRunner(server.data, { faux: undefined, runnerTiming: { name: server.beside.runner, incarnation: server.beside.incarnation } });
      let closed;
      current = () => (closed ??= close());
      t.after(current);
    };
    assert.equal((await api("POST", "/agents", agent("spender", { harness, max_cost_usd: 5 }))).status, 201);
    state.refusal = SPENT;
    await up();
    const started = await api("POST", "/agents/spender/runs", { input: { content: "Remember heron." }, model_key: KEY(1), on_model_key_spent: "wait" });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const runId = started.body.run_id;
    const read = async () => (await api("GET", `/runs/${runId}`)).body;
    const runState = async () => (await store.runs.get(runId)).state;
    await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 120_000 });
    let run = await read();
    assert.equal(run.pending?.kind, "model_key_spent", JSON.stringify(run));
    assert.ok(run.cost.usd < 2 && !run.cost.upper_bound, JSON.stringify(run.cost));
    state.refusal = undefined;
    const asked = posts().length, spent = run.cost.usd;

    let sent;
    for (let tries = 0; tries < 100; tries++) {
      sent = await api("POST", `/runs/${runId}/messages`, { content: "lower", model_key: KEY(2), max_cost_usd: 2 }, { "idempotency-key": "lower-once" });
      if (sent.status !== 503) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await until(async () => (await runState()) === "parked" && (await read()).pending?.kind === "budget", `paused at 2 (${JSON.stringify(await read())}, ${posts().length} requests)`);
    assert.deepEqual([(await read()).pending.cap_usd, posts().length], [2, asked], "paused at 2, nothing sent");
    assert.ok((await api("POST", `/runs/${runId}/stop`, {})).status < 300);
    await until(async () => (await runState()) === "stopped", "stopped");
    await current();
    const next = await api("POST", `/runs/${runId}/messages`, { content: "third ask", model_key: KEY(2), after_message_id: (await read()).after_message_id });
    assert.equal(next.status, 202, JSON.stringify(next.body));
    assert.equal((await read()).pending, null);
    usage.input = 1_000;
    const raise = async () => {
      const answer = await api("PATCH", `/runs/${runId}`, { max_cost_usd: 3, after_message_id: (await read()).after_message_id });
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body;
    };
    let answer;
    if (order === "before the claim") { answer = await raise(); await up(); }
    else {
      await up();
      await until(async () => (await runState()) === "parked" && (await read()).pending?.kind === "budget", "paused anew at 2");
      assert.deepEqual([(await read()).pending.cap_usd, posts().length], [2, asked], "the new pause is at 2");
      answer = await raise();
    }
    await follow(api, runId, ["completed", "failed"], { deadlineMs: 120_000 });
    run = await read();
    const entries = await runEntries(store, runId, BACKGROUND_CONTEXT);
    const root = entries.filter((e) => e.kind === KINDS.raise);
    const runnerFigure = foldCapRaiseState(entries.filter((e) => e.conversationId === root[0].conversationId)).lastRaise?.to;
    const refused = (await store.commands(runId, 0)).filter((r) => r.kind === "raise" && r.refused).map((r) => r.refused);
    assert.deepEqual([run.status, run.cost.cap_usd, runnerFigure, refused], ["completed", 3, 3, []], JSON.stringify(run));
    assert.ok(posts().length > asked && run.cost.usd <= 3, `${run.cost.usd}`);
  });
}
