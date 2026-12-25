// A message may bring the run a new model key while a request on the old one is still out. Sent beside a stop, it is asked
// once, on its own key, however that request ends, and the run rests. The gateway is a loopback stand-in.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { onPostgres, serverStoreOnTarget } from "./store-target.mjs";
import { agent, serve, withEnv } from "./support.mjs";
import { until } from "./trigger-support.mjs";

const KEYS = { old: "not-a-secret-old-key-5c1e", new: "not-a-secret-new-key-7a90" };
const keyOf = (post) => Object.keys(KEYS).find((name) => (post.headers.authorization ?? `Bearer ${post.headers["x-api-key"]}`) === `Bearer ${KEYS[name]}`);
const SPENT = { status: 400, type: "budget_exceeded", message: "Budget has been exceeded! Current cost: 1.02, Max budget: 1.0" };
const REST = ["completed", "failed", "cancelled", "input_required"];

for (const harness of ["pi", "codex"]) for (const first of [true, false]) for (const refused of [false, true]) {
  const skip = harness !== "pi" && !existsSync("/usr/bin/setpriv") && "no setpriv here";
  test(`${harness}: a message with a new key right ${first ? "before" : "behind"} a stop is asked once on that key, the old key ${refused ? "spent" : "still good"}`, { timeout: 180_000, skip }, async (t) => {
    await serverStoreOnTarget();
    let open;
    const held = new Promise((resolve) => (open = resolve));
    t.after(() => open());
    const gw = await startFauxGateway({ text: "Answered.", wait: () => held, refuse: (request) => (refused && request.method === "POST" && keyOf(request) === "old" ? SPENT : undefined) });
    t.after(() => gw.close());
    // On Postgres the server serves others: it offers Codex only where named, and a user's own Codex only without code mode.
    const model = onPostgres && harness === "codex" ? "gpt-5.4-mini" : "gpt-6.1-terra";
    withEnv(t, { AGENTRUN_SERVE_HARNESSES: "pi,codex", AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: model, AGENT_MODEL_PRICE: "1,2" }, ["AGENTRUN_SERVE_HARNESSES", "AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENT_MODEL_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);
    const at = await serve(t, { faux: undefined });
    const posts = () => gw.requests.filter((request) => request.method === "POST");
    const send = async (path, body, status) => {
      const answer = await at.api("POST", path, body);
      assert.equal(answer.status, status, JSON.stringify(answer.body));
      return answer.body;
    };
    await send("/agents", agent("rekeyed", { harness, max_cost_usd: 5 }), 201);
    const { run_id: runId } = await send("/agents/rekeyed/runs", { input: { content: "Remember the word heron." }, model_key: KEYS.old }, 202);
    await until(() => posts().length === 1, 60_000, "the first request");
    const message = () => send(`/runs/${runId}/messages`, { content: "Also say the word crane.", model_key: KEYS.new }, 202);
    if (first) await message();
    await send(`/runs/${runId}/stop`, {}, 200);
    if (!first) await message();
    open();
    await until(() => posts().length > 1, 60_000, "the message asked");
    const run = await until(async () => {
      const [{ body }, row] = [await at.api("GET", `/runs/${runId}`), await at.store.runs.get(runId)];
      return row.runner === null && REST.includes(body.status) && body;
    }, 60_000, "the run at rest");
    assert.deepEqual(posts().map((post) => [keyOf(post), post.raw.includes("crane")]), [["old", false], ["new", true]]);
    assert.deepEqual([run.status, run.refused_messages ?? []], ["completed", []], JSON.stringify(run));
    assert.deepEqual((await at.store.commands(runId, 0)).filter((row) => row.takenAt === null), [], "nothing left to wake it");
  });
}
