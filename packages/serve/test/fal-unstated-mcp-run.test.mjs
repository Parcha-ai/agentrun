// A fal job with no known price, sent through fal's MCP server on a run with a cap: while it runs it reserves what the cap
// lets it; once its finished result states no price it counts at $0, the room it held comes back and its cost stays
// unknown. A stated cost, a failed job and one never seen to end are booked as before. The real server and runner, a faux
// model at a fixed price a request, and a fake MCP server saved with the toolkit `fal`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { REQUEST_USD } from "./fixtures/faux-tools-cost.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, follow, serve } from "./support.mjs";

const FAUX = new URL("./fixtures/faux-tools-cost.mjs", import.meta.url).pathname;
const AT_ONCE = new URL("./fixtures/faux-at-once.mjs", import.meta.url).pathname;
const TOOLS = ["run_model", "submit_job", "submit_jobs", "wait_for_jobs"];
const UNPRICED = "fal-ai/whisper";
const PRICED = "fal-ai/ideogram/v3";
const micro = (usd) => (typeof usd === "number" ? Math.round(usd * 1e6) : usd);
const asText = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const TEXT = { text: "the words" };
const job = (endpoint_id = UNPRICED, name = "a") => ({ endpoint_id, input: endpoint_id === PRICED ? { prompt: name, rendering_speed: "TURBO", num_images: 1 } : { audio_url: `https://media.example/${name}.mp3` } });
const run = (name) => ["run_model", job(UNPRICED, name)];
const submit = ["submit_job", job()];
const wait = (...ids) => ["wait_for_jobs", { request_ids: ids }];

/** A run under `cap` whose model makes `calls` in order (all in one message with `atOnce`). Each job ends as `ends` says:
 *  its entry's fields over a completed one with a text. */
async function capped(t, { cap, calls, ends = {}, atOnce, childRuns }) {
  const { api } = await serve(t, { faux: atOnce ? AT_ONCE : FAUX, ...(childRuns ? { childRuns: {} } : {}) });
  const fake = await startFakeMcp({});
  t.after(() => fake.close());
  let made = 0;
  let together;
  const arrived = new Promise((done) => { together = done; });
  const ended = (request_id, endpoint_id) => ({ status: "completed", submission_replayed: false, endpoint_id, request_id, has_result: true, result: TEXT, ...ends });
  const tool = (description, answer) => ({ description, input: { type: "object", properties: {} }, run: answer });
  fake.tools.get_pricing = { description: "fal's price for an endpoint.", input: { type: "object", properties: { endpoint_id: { type: "string" } }, required: ["endpoint_id"], additionalProperties: false },
    run: ({ endpoint_id }) => asText({ prices: [{ endpoint_id, unit_price: endpoint_id === PRICED ? 0.03 : 0.00125, unit: endpoint_id === PRICED ? "images" : "compute seconds", currency: "USD" }], next_cursor: null, has_more: false }) };
  fake.tools.run_model = tool("Run a fal model.", async ({ endpoint_id }) => {
    const id = `r-${(made += 1)}`;
    if (atOnce) {
      if (made === atOnce) together();
      await arrived;
    }
    return asText({ ...ended(id, endpoint_id), ...(endpoint_id === PRICED ? { result: { images: [{ url: "https://v3.fal.media/a.png", width: 1024, height: 1024 }] } } : {}) });
  });
  const submitted = (endpoint_id, index) => ({ ...(index === undefined ? {} : { index }), status: "submitted", endpoint_id, request_id: `r-${(made += 1)}`, has_result: false, submission_replayed: false });
  fake.tools.submit_job = tool("Submit a fal job.", ({ endpoint_id }) => asText(submitted(endpoint_id)));
  fake.tools.submit_jobs = tool("Submit fal jobs.", ({ requests }) => asText({ results: requests.map((one, at) => submitted(one.endpoint_id, one.index ?? at)) }));
  fake.tools.wait_for_jobs = tool("Wait for fal jobs.", ({ request_ids }) => asText({ status: "resolved", all_terminal: true, jobs: request_ids.map((id, index) => ({ index, terminal: true, ...ended(id, UNPRICED) })) }));
  assert.equal((await api("PUT", "/settings/mcp-servers/fal", { url: fake.url, auth: { type: "none" }, toolkit: "fal" })).status, 200);
  const names = TOOLS.map((name) => `mcp:fal/${name}`);
  const saved = await api("POST", "/agents", agent("media", { tools: names, tool_settings: Object.fromEntries(names.map((name) => [name, { permission: "allow" }])) }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const content = atOnce ? `At once: ${JSON.stringify(calls.map(([name, args]) => [`mcp__fal__${name}`, args]))}`
    : calls.map(([name, args]) => `Call mcp__fal__${name} with ${JSON.stringify(args)}`).join("\n");
  const started = await api("POST", "/agents/media/runs", { input: { content }, max_cost_usd: cap });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed", "input_required"], { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  const usage = (await api("GET", `/runs/${started.body.run_id}/usage`)).body;
  const sent = fake.log.filter((entry) => entry.method === "tools/call" && entry.tool !== "get_pricing").map((entry) => entry.tool);
  return { view, sent, usage, tools: (usage.lines ?? []).filter((line) => line.meter === "tools") };
}

/** A run that answered with every job sent: its model's requests are its whole known cost, each job unknown and billed to no one. */
function answeredUnbilled({ view, tools, sent }, calls, requests) {
  assert.equal(view.status, "completed", JSON.stringify([view.error, view.pending, view.cost]));
  assert.deepEqual(sent, calls.map(([name]) => name), "each call left once");
  assert.equal(view.cost.usd, null, "the run's cost reads unknown");
  // A line of quantity 0 counts the unmetered reads of a job's state, not a job.
  const jobs = tools.filter((line) => line.quantity > 0);
  assert.ok(jobs.length > 0 && jobs.every((line) => line.usd === null), `never a figure for the job: ${JSON.stringify(tools)}`);
  assert.ok(jobs.every((line) => line.held_usd === 0), `the cap holds nothing for a finished job: ${JSON.stringify(tools)}`);
  assert.equal(micro(view.cost.billable_usd), micro(requests * REQUEST_USD), "billed: the model's requests alone");
  assert.ok(view.cost.billable_usd <= view.max_cost_usd || view.max_cost_usd === undefined, "within its cap");
}

for (const childRuns of [false, true]) {
  const where = childRuns ? ", in a run's own process" : "";
  for (const cap of [0.67, 3]) {
    for (const names of [["a"], ["a", "b"]]) {
      test(`cap $${cap}: ${names.length} finished job${names.length > 1 ? "s" : ""} stating no price, and the run answers${where}`, { timeout: 180_000 }, async (t) => {
        const calls = names.map(run);
        answeredUnbilled(await capped(t, { cap, calls, childRuns }), calls, calls.length + 1);
      });
    }
  }
}

test("a job submitted, then waited for, counts as one run at once does", { timeout: 180_000 }, async (t) => {
  // Two rounds: the second finds the room the first gave back.
  const calls = [submit, wait("r-1"), submit, wait("r-2")];
  answeredUnbilled(await capped(t, { cap: 3.33, calls }), calls, calls.length + 1);
});

test("jobs of one submit_jobs, each finished with no price, count as single jobs do", { timeout: 180_000 }, async (t) => {
  const calls = [["submit_jobs", { requests: [job(UNPRICED, "a"), job(UNPRICED, "b")] }], wait("r-1", "r-2"), run("c")];
  answeredUnbilled(await capped(t, { cap: 6.33, calls }), calls, calls.length + 1);
});

test("a priced job on a capped run is booked at its price, and the run answers", { timeout: 180_000 }, async (t) => {
  const { view, tools } = await capped(t, { cap: 0.67, calls: [["run_model", job(PRICED, "a kite")]] });
  assert.equal(view.status, "completed", JSON.stringify([view.error, view.pending]));
  assert.equal(micro(view.cost.usd), micro(0.03 + 2 * REQUEST_USD));
  assert.deepEqual(tools.map((line) => micro(line.usd)), [30_000]);
});

test("a cost the finished job states is booked at it", { timeout: 180_000 }, async (t) => {
  const { view } = await capped(t, { cap: 0.67, calls: [run("a")], ends: { result: { ...TEXT, usage: { cost: 0.2 } } } });
  assert.equal(view.status, "completed", JSON.stringify([view.error, view.pending]));
  assert.equal(micro(view.cost.usd), micro(0.2 + 2 * REQUEST_USD));
});

for (const [what, ends] of [["that failed stating no cost", { status: "failed", has_result: false, result: undefined }], ["not seen to end", { status: "in_progress", has_result: false, result: undefined }]]) {
  test(`a job ${what} keeps its hold: a run whose cap it fills waits at the cap`, { timeout: 180_000 }, async (t) => {
    const { view, sent } = await capped(t, { cap: 0.67, calls: [run("a")], ends });
    assert.deepEqual(sent, ["run_model"]);
    assert.equal(view.status, "input_required", JSON.stringify([view.error, view.cost]));
    assert.equal(view.pending.kind, "budget");
  });
}

test("two jobs side by side: each runs in the room it is given, and the run answers", { timeout: 180_000 }, async (t) => {
  const calls = [run("a"), run("b")];
  answeredUnbilled(await capped(t, { cap: 3.33, calls, atOnce: 2 }), calls, 2);
});
