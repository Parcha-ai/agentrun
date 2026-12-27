import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, answered, follow, serve, withEnv } from "./support.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { PROGRAMS, until } from "./message-programs.mjs";

const questions = [{ question: "Where?", options: [{ label: "East" }, { label: "West" }], multiSelect: false }];
const answers = [{ question: 0, picked: ["East"], note: "heading-east" }];

for (const harness of Object.keys(PROGRAMS)) {
  test("13. " + harness + " keeps its choices through restart and runner loss", { timeout: 150_000 }, async t => {
    const seen = [];
    const gateway = await startFauxGateway({
      text: "Done.",
      call({ body }) {
        const name = (body.tools ?? []).flatMap(tool => [tool, ...(tool.tools ?? [])]).map(tool => tool.name).find(n => /ask_person$/i.test(n));
        if (!name) return;
        seen.push(JSON.stringify(body));
        if (seen.length === 1) return { name, input: { questions } };
      },
    });
    t.after(() => gateway.close());
    const model = harness === "claude-agent" ? "claude-sonnet-5-5" : "gpt-5.4-mini";
    withEnv(t, {
      AGENTRUN_SERVE_HARNESSES: Object.keys(PROGRAMS).join(), AGENT_MODEL_BASE_URL: gateway.url,
      AGENT_MODEL: model, AGENT_MODEL_PRICE: "1,2", AGENT_MODEL_API_KEY: "not-a-secret-gateway",
      ...(harness === "opencode" ? PROGRAMS.opencode.env(gateway.url) : {}),
    }, ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "AGENT_MODEL_STRONG", "AGENT_MODEL_FAST"]);
    const settings = { faux: undefined, runnerTiming: { leaseMs: 6000, stopMarginMs: 2000, renewEveryMs: 1000, cleanupMs: 1000, releaseMarginMs: 500 } };
    let server = await serve(t, settings);
    await answered(server.api("POST", "/agents", agent("places", { harness, tools: ["ask_person"] })), 201);
    const started = await answered(server.api("POST", "/agents/places/runs", { input: { content: "Choose a place." } }), 202);
    const id = started.body.run_id;
    const path = "/runs/" + id;
    const pending = async () => (await server.api("GET", path)).body.pending;
    await follow(server.api, id, ["input_required", "completed", "failed"], { deadlineMs: 60000 });
    const before = await pending();
    assert.deepEqual(before?.questions, questions);
    assert.ok(before.asked_at);
    await server.crashRunner();
    assert.deepEqual(await pending(), before);
    // Restart the server on the same store with its own runner. A replacement process alone
    // is subject to the server's version check for conditional messages.
    await server.stop();
    server = await serve(t, { ...settings, data: server.data });
    assert.deepEqual(await pending(), before);
    const post = () => server.api("POST", path + "/messages", { question_asked_at: before.asked_at, answers }, { "Idempotency-Key": "once" });
    const sent = await until(async () => {
      const reply = await post();
      if (reply.status !== 503) return reply;
      assert.equal(reply.body.error.code, "unavailable");
      await new Promise(resolve => setTimeout(resolve, 500));
      return false;
    }, "replacement runner ready");
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const { rows } = await follow(server.api, id, ["completed", "failed"], { deadlineMs: 60000 });
    assert.deepEqual((await post()).body, sent.body);
    assert.deepEqual(rows.filter(r => r.answers).map(r => r.answers), [answers]);
    assert.equal(rows.filter(r => r.kind === "waiting").length, 1);
    assert.deepEqual(seen.map(body => body.split("heading-east").length - 1), [0, 1]);
    assert.equal((await server.api("GET", path)).body.status, "completed");
  });
}
