// A run's requests on free models stop at the server's limit of them (60, or AGENTRUN_FREE_MODEL_REQUESTS): the dollar
// cap cannot stop a free model, every request costing $0 (ChatGPT-plan requests don't count: cap-chatgpt-plan.test.mjs). A free model stuck on a failing tool (fixtures/faux-loop.mjs, the
// faux model at its $0 listing, calling a tool the run does not have) makes its 60th request and is refused its 61st: the
// run ends failed as the cap ends one, error spend_cap_reached with `limit` `requests`, in the limit's words. One that needs 60 requests finishes.
// The same loop on a paid model is not stopped by the limit: dollars govern it. The capabilities report the limit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { follow, journalOf, serve, withEnv } from "./support.mjs";

const FREE_LOOP = new URL("./fixtures/faux-loop.mjs", import.meta.url).pathname;
const PAID_LOOP = new URL("./fixtures/faux-loop-priced.mjs", import.meta.url).pathname;
const ENV = "AGENTRUN_FREE_MODEL_REQUESTS";
const words = (n) => `Not sent: this run reached its ${n}-request limit for free models.`;

/** A server on `faux`, and a run of a new agent with `input`, followed to its end: its view and its model requests. */
async function loopServer(t, faux) {
  const { api, data } = await serve(t, { faux });
  let agents = 0;
  const run = async (input, body = {}) => {
    const id = `loop-${(agents += 1)}`;
    const made = await api("POST", "/agents", { definition: { id, version: 1, name: id, instructions: "Look it up.", skills: [], tools: [] } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: input }, ...body });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed", "failed", "input_required"], { deadlineMs: 120_000 });
    const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
    const requests = journalOf(data, started.body.run_id).filter((entry) => entry.kind === "runner.request").map((entry) => entry.data);
    return { view, requests };
  };
  return { api, run };
}

test("a free model looping on a failing tool is refused its 61st request: the run fails as at its cap, in the limit's words; 60 requests finish", { timeout: 300_000 }, async (t) => {
  withEnv(t, {}, [ENV]);
  const { api, run } = await loopServer(t, FREE_LOOP);
  const stopped = await run("Loop 60");
  assert.equal(stopped.view.status, "failed", JSON.stringify(stopped.view));
  assert.deepEqual(stopped.view.error && { code: stopped.view.error.code, message: stopped.view.error.message, limit: stopped.view.error.limit }, { code: "spend_cap_reached", message: words(60), limit: "requests" });
  assert.equal(stopped.requests.length, 60, "60 requests left; the 61st was refused before it was sent");
  assert.ok(stopped.requests.every((request) => request.freeRequest === true), "each is counted toward the limit");

  const finished = await run("Loop 59");
  assert.equal(finished.view.status, "completed", JSON.stringify(finished.view.error));
  assert.equal(finished.requests.length, 60, "at its 60th request it still runs, and answers");
  assert.equal((await api("GET", "/capabilities")).body.limits.free_model_requests, 60, "the capabilities report the default");
});

test("a paid model in the same loop is not stopped by the limit", { timeout: 300_000 }, async (t) => {
  withEnv(t, {}, [ENV]);
  const { run } = await loopServer(t, PAID_LOOP);
  const done = await run("Loop 65", { max_cost_usd: 50 });
  assert.equal(done.view.status, "completed", JSON.stringify(done.view.error));
  assert.equal(done.requests.length, 66, "every request of the loop was sent");
  assert.ok(done.requests.every((request) => request.freeRequest === undefined), "none counted toward the limit");
});

test(`${ENV} moves the limit, and the capabilities say it`, { timeout: 120_000 }, async (t) => {
  withEnv(t, { [ENV]: "3" });
  const { api, run } = await loopServer(t, FREE_LOOP);
  const stopped = await run("Loop 5");
  assert.equal(stopped.view.status, "failed", JSON.stringify(stopped.view));
  assert.deepEqual(stopped.view.error && { code: stopped.view.error.code, message: stopped.view.error.message, limit: stopped.view.error.limit }, { code: "spend_cap_reached", message: words(3), limit: "requests" });
  assert.equal(stopped.requests.length, 3);
  assert.equal((await api("GET", "/capabilities")).body.limits.free_model_requests, 3);
});

test(`${ENV} as no whole number above 0 refuses the server's start, naming it`, async (t) => {
  withEnv(t, {}, [ENV]);
  for (const bad of ["0", "-1", "1.5", "lots"]) {
    process.env[ENV] = bad;
    await assert.rejects(serve(t, { faux: FREE_LOOP }), new RegExp(`${ENV} is a whole number of requests above 0, not ${bad}`), bad);
  }
});

test("a run error's limit names which limit ended a spend_cap_reached run (caplimit/1): its code stays the contract's, and the free limit's fields say it", async (t) => {
  const { baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const limit = doc.components.schemas.RunError.properties.limit;
  assert.deepEqual(limit.enum, ["usd", "requests"]);
  assert.equal(limit["x-agentrun-serve"], "caplimit/1");
  assert.ok(!doc.components.schemas.RunError.required.includes("limit"), "optional: a run error without it reads as before");
  assert.ok(doc.info["x-agentrun-serve"].fields.includes("RunError.limit"), JSON.stringify(doc.info["x-agentrun-serve"].fields.filter((f) => f.startsWith("Run"))));
  const codes = doc.components.schemas.RunErrorCode.enum;
  assert.ok(codes.includes("spend_cap_reached"), "both limits end with the contract's code");
  assert.ok(!codes.includes("request_limit_reached"), "no code of its own: the code a client reads is unchanged");
  for (const [schema, field] of [["Limits", "free_model_requests"], ["DefinitionInput", "max_requests"]]) {
    const said = doc.components.schemas[schema].properties[field].description;
    assert.match(said, /its error `spend_cap_reached` with `limit` `requests`/, `${schema}.${field}`);
  }
});

test("a run error's details.reason names an answer cut at the model's output limit or at the output its cap left, a computer its provider refused for capacity, could not be reached to start, kept rate-limiting past its waits, or would not start for another reason, and which part of a failed run failed (failurecause/1): optional, the code stays the contract's", async (t) => {
  const { baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  const details = doc.components.schemas.RunError.properties.details;
  assert.deepEqual(details.properties.reason.enum, ["server_lost_at_launch", "server_lost_at_setup", "capacity", "unreached", "rate_limited", "start_refused", "output_limit", "cap_cut", "workflow_failed", "model_error", "harness_error", "harness_install", "harness_signin", "child_exit", "refused", "setup", "protocol", "platform", "limit", "no_answer", "model_not_answering", "internal"]);
  assert.equal(details["x-agentrun-serve"], "failurecause/1");
  assert.ok(!doc.components.schemas.RunError.required.includes("details"), "optional: a run error without it reads as before");
  assert.ok(doc.components.schemas.RunErrorCode.enum.includes("run_failed"), "an output-limit or a cap cut keeps the code run_failed");
});

// A list item an earlier server saved for a run a limit ended carries spend_cap_reached without `limit` (caplimit/1). A list
// builds it again before it shows it, once, so the list says what the run's own read says.
test("a run's list item saved before `limit`, its error spend_cap_reached without it, is built again before a list shows it", { timeout: 120_000 }, async (t) => {
  withEnv(t, { [ENV]: "3" });
  const { builtOfNow, listingOverStore, pageCut } = await import("../dist/store-view.js");
  const { api, store } = await serve(t, { faux: FREE_LOOP });
  assert.equal((await api("POST", "/agents", { definition: { id: "kept", version: 1, name: "kept", instructions: "Look it up.", skills: [], tools: [] } })).status, 201);
  const started = await api("POST", "/agents/kept/runs", { input: { content: "Loop 5" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 120_000 });
  const built = await listingOverStore(store, runId, { origin: "http://127.0.0.1:7340", serverSecrets: () => [] });
  assert.equal(built.item.error.limit, "requests");
  const { limit: _limit, ...older } = built.item.error;
  const earlier = { ...built, item: { ...built.item, error: older } };
  assert.equal(builtOfNow(built, pageCut([])), true);
  assert.equal(builtOfNow(earlier, pageCut([])), false, "an item whose cap's end names no limit is built again");
  const { listMark } = (await store.runs.listed({ archived: false, limit: 50 })).rows.find((row) => row.row.id === runId);
  assert.equal(await store.runs.putListing(runId, listMark, earlier), true);
  const item = (await api("GET", "/runs")).body.runs.find((run) => run.run_id === runId);
  assert.deepEqual(item.error && { code: item.error.code, limit: item.error.limit }, { code: "spend_cap_reached", limit: "requests" }, "the list built it again");
});
