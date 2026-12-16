import assert from "node:assert/strict";
import { test } from "node:test";
import { answerFlow, call, serve, serverLog, withEnv } from "./support.mjs";

const value = "fixture-only-workflow-validation-key";

async function fixture(t) {
  withEnv(t, {}, ["PARALLEL_API_KEY", "EXA_API_KEY", "AGENTRUN_TEST_FAUX_CALLS"]);
  const log = serverLog(t);
  const { api, token, port } = await serve(t, { runner: false });
  const clean = (text) => assert.equal(text.includes(value), false, "a fixture value escaped");
  t.after(() => clean(log.text()));
  const check = async (body) => {
    const res = await call(port, {
      method: "POST", path: "/v2/workflows/validate", body,
      headers: { authorization: "Bearer " + token, "content-type": "application/json", "x-request-id": "validate" },
    });
    clean(res.text + JSON.stringify(res.headers));
    assert.equal(res.headers["cache-control"], "no-store");
    return res;
  };
  return { api, check };
}

function agentFlow(tools) {
  const workflow = answerFlow();
  workflow.root.steps[0] = { node: "agent", label: "answer", instructions: "Answer.", tools, out: "Answer", as: "answer" };
  return workflow;
}

test("body errors are answered before checking the workflow or looking up tools", async (t) => {
  const { check } = await fixture(t);
  const refusal = async (body, fields) => {
    const got = await check(body);
    assert.equal(got.status, 422);
    assert.equal(got.text, JSON.stringify({ error: {
      code: "input_invalid", message: fields[0].message, retryable: false, request_id: "validate", fields,
    } }));
  };
  // Each request has a later error too. Only unknown fields are collected together.
  await refusal({ extra: true, more: 2, tools: false }, [
    { field: "extra", reason: "not_allowed", message: "The body keeps no field extra." },
    { field: "more", reason: "not_allowed", message: "The body keeps no field more." },
  ]);
  const message = "workflow is the workflow definition, an object";
  await refusal({ tools: false }, [{ field: "workflow", reason: "missing", message }]);
  await refusal({ workflow: [], tools: false }, [{ field: "workflow", reason: "wrong_type", message }]);
  await refusal({ workflow: {}, tools: ["web_search", 0] }, [
    { field: "tools", reason: "wrong_type", message: "tools is a list of tool names" },
  ]);
});

test("workflow issues precede host checks and host warnings stay separate from local issues", async (t) => {
  const { check, api } = await fixture(t);
  const expect = async (workflow, issues, warnings = []) => {
    const got = await check({ workflow });
    assert.equal(got.status, 200);
    assert.equal(got.text, JSON.stringify({ ok: issues.length === 0, issues, warnings }));
  };
  const unbound = {
    path: "", code: "NOT_RUNNABLE_HERE",
    message: "A workflow's model node names write, which the runner does not bind for a model node yet (it needs the run's workspace or computer); a workflow's model nodes take read, web_fetch, web_search here.",
  };
  const warning = "The tool web_search does not run here on pi: parallel is picked, and it needs a Parallel key: save one in Settings → API Keys (or set PARALLEL_API_KEY where the server starts). A run starts, and when node answer calls it, the call answers that it does not run here.";
  await expect(answerFlow(), []);
  await expect(agentFlow(["read"]), []);
  const broken = agentFlow(["write"]);
  broken.output.schemaId = "Unknown";
  await expect(broken, [{ path: "", code: "WORKFLOW_FIELD_INVALID", message: "workflow.output.schemaId must name a schema" }]);
  await expect(agentFlow(["write"]), [unbound]);

  // The same workflow is checked on the same server throughout. Only its host's
  // picked provider and the presence of a synthetic key change.
  const workflow = agentFlow(["web_search", "write"]);
  const pick = async (provider) => {
    assert.equal((await api("PUT", "/settings/tools", { web_search: { provider } })).status, 200);
  };
  await pick("exa-keyless");
  await expect(workflow, [unbound]);
  await pick("parallel");
  await expect(workflow, [unbound], [warning]);
  await expect(agentFlow(["web_search"]), [], [warning]);
  assert.equal((await api("PUT", "/settings/tool-keys/parallel", { values: { PARALLEL_API_KEY: value } })).status, 204);
  await expect(workflow, [unbound]);
  assert.equal((await api("DELETE", "/settings/tool-keys/parallel")).status, 204);
  await expect(workflow, [unbound], [warning]);
});
