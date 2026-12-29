import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { PNG } from "./fixtures/faux-web-files.mjs";
import { keepWarmChild, SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV } from "../dist/runner/script-jail.js";
import { MEDIA_MAX_CALLS } from "../dist/runner/media-failure.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { runEntries } from "../dist/store-reads/journal.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { agentFolder } from "../dist/workspace/paths.js";
import { agent, answered, follow, serve, withEnv } from "./support.mjs";
import { scriptJailPath } from "./script-jail-support.mjs";

// fal's OpenAPI is never read here: an operator-priced job's quote before admission finds no default size for an input
// that names none, so the job is held at the operator's price and nothing leaves the test.
mock.method(FAL_LENGTH_RULES, "sizeFor", async () => ({ why: "is not read in this test" }));

async function start(t, code, options = {}, { price = 0.125, status = "completed", max = 1, prices, fal, deadlineMs, harness } = {}) {
  withEnv(t, {
    AGENT_MODEL_BASE_URL: "http://127.0.0.1:9",
    AGENT_MODEL: "demo",
    AGENT_MODEL_PRICE: "1,2,1",
    AGENT_FAL_PRICES: prices ?? JSON.stringify({ "demo/edit": price }),
    [SCRIPT_JAIL_PATH_ENV]: await scriptJailPath(t),
    [SCRIPT_JAIL_ENV]: "required",
  });
  t.after(() => keepWarmChild(false));
  const { api, store } = await serve(t, { faux: undefined, learning: "on", ...options });
  const deadline = Date.now() + 30_000;
  while (!(await answered(api("GET", "/capabilities"), 200)).body.features.media_program) {
    assert.ok(Date.now() < deadline, "the runner reports a ready script host");
    await wait(100);
  }
  await answered(api("POST", "/agents", agent("frames", { tools: ["fal"], learning: true, ...(harness ? { harness } : {}), ...(fal ? { tool_settings: { fal } } : {}) })), 201);
  const { body } = await answered(api("POST", "/agents/frames/runs", {
    input: { content: "Count frames." },
    media_program: { version: 1, language: "javascript", code },
    model_key: "fake-run-key",
    max_cost_usd: max,
  }), 202);
  const { pages, rows } = await follow(api, body.run_id, ["completed", "failed"], { deadlineMs });
  assert.equal((await store.runs.launch(body.run_id)).body.learning, undefined);
  const { body: run } = await answered(api("GET", `/runs/${body.run_id}`), 200);
  assert.equal(run.status, status, JSON.stringify(run.error));
  assert.equal(run.cost.cap_usd, max);
  const end = (await runEntries(store, body.run_id, BACKGROUND_CONTEXT)).findLast((entry) => entry.kind === KINDS.end)?.data;
  // The rows a client followed page by page while the run parked and woke are the rows one read of the ended run serves.
  const { body: whole } = await answered(api("GET", `/runs/${body.run_id}/timeline`), 200);
  assert.deepEqual(rows, whole.rows.sort((a, b) => a.seq - b.seq));
  // No row says the program's input, fal's answer, a request id, a file's reference or URL. A job's model is shown as the
  // program named it (the unknown-model case names "demo/nope-private"), so only the input's own "private" is looked for.
  assert.doesNotMatch(JSON.stringify(rows), /(?<!nope-)private|request-\d|result-\d|fal\.media|field required|data:/);
  return { run, pages, end, rows, api, store, runId: body.run_id };
}

/** Each media job's row (its `tool_use`), as `media_job` says it. */
const jobsOf = (rows) => rows.filter((row) => row.kind === "tool_use" && row.tool_name === "media.run").map((row) => {
  assert.match(row.tool_use_id, /^media-[a-f0-9]{64}$/);
  assert.equal(row.tool_input_preview, null);
  return row.media_job;
});

test("a capped media program returns its result through the run API without a model call", async (t) => {
  const { run, rows } = await start(t, "return { frames: 24 * 3 }", { childRuns: {} });
  assert.deepEqual(jobsOf(rows), []);
  assert.equal(run.cost.usd, 0);
  assert.equal(run.cost.tokens?.requests ?? 0, 0);
  assert.deepEqual(run.result.output, { frames: 72 });
});

test("a media program whose runs folder is a link ends the run at its claim, in those words", async t => {
  const data = mkdtempSync(join(tmpdir(), "media-links-"));
  const target = mkdtempSync(join(tmpdir(), "media-target-"));
  t.after(() => { for (const dir of [data, target]) rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(target, "kept"), "kept\n");
  chmodSync(target, 0o751);
  mkdirSync(agentFolder(data, "frames"), { recursive: true });
  symlinkSync(target, join(agentFolder(data, "frames"), "runs"));
  const { run, runId, store } = await start(t, "return { frames: 24 * 3 }", { data }, { status: "failed" });
  assert.match(run.error.message, /^disk\/agents\/frames-[0-9a-f]{16}\/runs is a symbolic link, and a run's folder is never made through one$/);
  assert.ok(!JSON.stringify(run).includes(target), "the words name the link, not where it points");
  assert.deepEqual(run.error.details, { reason: "platform" });
  assert.deepEqual(readdirSync(target), ["kept"], "nothing made where the link points");
  assert.equal(statSync(target).mode & 0o7777, 0o751, "no mode changed where the link points");
  assert.equal(readFileSync(join(target, "kept"), "utf8"), "kept\n");
  assert.equal(run.cost.usd, 0);
  assert.equal((await store.runAttempts.forRun(runId)).length, 1, "claimed once");
  assert.ok(!(await store.claim(runId, "runner-after")), "final: no claim takes it again");
});

test("strict confinement runs a Codex agent's media program without starting the CLI", async t => {
  withEnv(t, { AGENTRUN_PROCESS_CONFINEMENT: "strict" });
  const { run } = await start(t, "return { frames: 24 * 3 }", { childRuns: {} }, { harness: "codex" });
  assert.deepEqual(run.result.output, { frames: 72 });
});

for (const max of [0.5, 1]) {
  test(`a fixed hold above $${max} gives the caller both figures and makes no submission`, async t => {
    const original = globalThis.fetch;
    const calls = [];
    t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [], open: true }));
    t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
    t.mock.method(FAL_LENGTH_RULES, "sizeFor", async () => ({ why: "is not read in this test" }));
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
      calls.push(new URL(url).pathname);
      return Response.json({ models: [{ id: "demo/edit" }] });
    });
    const { run, rows } = await start(t, 'return await media.run({model:"demo/edit",input:{prompt:"private",duration:"4s"}})',
      {}, { price: 1.2, status: "failed", max });
    // Its intent was journaled before the cap refused it: the call reads refused, by the end's kind, with no charge.
    assert.deepEqual(jobsOf(rows), [{ index: 1, model: "demo/edit", status: "refused", reason: "budget", meter: "none" }]);
    assert.equal(rows.find((row) => row.kind === "tool_result" && row.tool_name === "media.run")?.refused, true);
    assert.doesNotMatch(JSON.stringify(rows.filter((row) => row.tool_name === "media.run")), /\$/);
    // fal's price is read before admission (it names none here), and no job is submitted.
    assert.deepEqual(calls.filter((path) => path !== "/fal-pricing"), ["/fal-models"]);
    assert.equal(run.cost.usd, 0);
    assert.equal(run.error.code, "media_failed");
    assert.equal(run.error.limit, undefined);
    // The run's own budget refused it: the caller's limit, which says how to make room.
    assert.equal(run.error.message, `Media submission refused. This step needs a $1.20 hold and has $${max.toFixed(2)} available. No job was submitted for this step. Raise the run's cost cap (max_cost_usd) to make room for it, and run it again. Media calls the program made before this one may still be charged, and running the program again makes them again.`);
    assert.deepEqual(run.error.details, { reason: "limit" });
  });
}

for (const [path, status] of [["private/result.png", "failed"], ["media/clips/result.png", "completed"]]) {
  test(`media.save to ${path} ends with status ${status}`, async t => {
    const original = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
      assert.equal(new URL(url).pathname, "/grep/fal/upload");
      return typeof init.body === "string" ? new Response(PNG, { headers: { "content-type": "image/png" } })
        : Response.json({ url: "https://cdn.fal.media/example.png", content_type: "image/png", size_bytes: PNG.length });
    });
    const { run } = await start(t, `
      const file = await media.upload({file_id:"example"})
      return await media.save({file, path:${JSON.stringify(path)}})
    `, {}, { status });
    if (status === "completed") assert.equal(run.result.output.path, path);
    else {
      assert.equal(run.error.code, "output_invalid");
      // A path the program gave is its own: the class says so, so a host does not page on it.
      assert.deepEqual(run.error.details, { reason: "refused" });
      assert.match(run.error.message, /bare filename or a path such as media\//);
      assert.doesNotMatch(run.error.message, /private|example\.png|fal\.media/);
    }
    assert.equal(run.cost.usd, 0);
  });
}

for (const harness of ["pi", "codex"]) test(`${harness}: the runner wakes for each receipt after the HTTP start returns`, async (t) => {
  if (harness === "codex") withEnv(t, { AGENTRUN_PROCESS_CONFINEMENT: "strict" });
  const steps = [];
  const inputs = [];
  const original = globalThis.fetch;
  t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [{ name: "prompt", required: true }], open: false }));
  t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/fal-models") return Response.json({ models: [{ id: "demo/edit" }] });
    if (pathname === "/fal-submit/demo/edit") {
      inputs.push(JSON.parse(init.body).prompt);
      steps.push(searchParams.get("media_step"));
      return Response.json({ request_id: "request-" + steps.length }, { headers: { "x-litellm-response-cost": "0.125" } });
    }
    if (pathname.endsWith("/status")) return Response.json({ status: "COMPLETED" });
    if (pathname === "/fal-requests/demo/edit/requests/request-" + steps.length) return Response.json({ text: "result-" + steps.length });
    return new Response(null, { status: 404 });
  });
  const { run, pages } = await start(t, `
    const one = await media.run({model:"demo/edit",input:{prompt:"first"}});
    const two = await media.run({model:"demo/edit",input:{prompt:one.data.text}});
    return two.data.text;
  `, {}, { harness });
  assert.ok(pages.some(page => page.status === "working"), JSON.stringify(pages.map(page => page.status)));
  assert.deepEqual(inputs, ["first", "result-1"]);
  assert.equal(new Set(steps).size, 2);
  assert.equal(run.cost.usd, 0.25);
  assert.equal(run.result.output, "result-2");
});

// Each paid media.run is one call on the run's rows and one span in its trace, the same whether a client followed the run
// page by page through its parks and wakes or read it once it ended (start). Its charge stays the one row and the one cost
// source it was: the run's usage and each span's figure are its ledger's. The meter says a figure only where the ledger's
// booking is one the gateway stated (here $0.10 against a $0.125 hold); a booking at its hold's figure can't be told from
// the hold, so it reads unknown.
test("a media program's jobs read as one call and one span each, with their charge rows and the run's cost as they were", async (t) => {
  const original = globalThis.fetch;
  const costs = ["0.1", "0.125"];
  let made = 0;
  t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [{ name: "prompt", required: true }], open: false }));
  t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
    const { pathname } = new URL(url);
    if (pathname === "/fal-models") return Response.json({ models: [{ id: "demo/edit", name: "Edit", category: "image-to-image" }], loading: false });
    if (pathname === "/fal-submit/demo/edit") {
      made += 1;
      return Response.json({ request_id: "request-" + made }, { headers: { "x-litellm-response-cost": costs[made - 1] } });
    }
    if (pathname.endsWith("/status")) return Response.json({ status: "COMPLETED" });
    if (pathname === "/fal-requests/demo/edit/requests/request-" + made) return Response.json({ text: "result-" + made });
    return new Response(null, { status: 404 });
  });
  const { run, rows, api, runId } = await start(t, `
    const found = await media.search({ q: "edit" });
    const one = await media.run({model:"demo/edit",input:{prompt:"private first"}});
    const two = await media.run({model:"demo/edit",input:{prompt:"private " + one.data.text}});
    return two.data.text;
  `);
  assert.equal(run.cost.usd, 0.225);
  assert.deepEqual(jobsOf(rows), [
    { index: 2, model: "demo/edit", status: "completed", outputs: 0, meter: "metered", runner_metered_usd: 0.1 },
    { index: 3, model: "demo/edit", status: "completed", outputs: 0, meter: "unknown" },
  ]);
  const calls = rows.filter((row) => row.kind === "tool_use" && row.tool_name === "media.run").map((row) => row.tool_use_id);
  assert.equal(new Set(calls).size, 2);
  assert.deepEqual(rows.filter((row) => row.kind === "tool_result" && row.tool_name === "media.run").map((row) => [row.tool_use_id, row.tool_status]), calls.map((call) => [call, "success"]));
  // Each job's charge is its own row, under its call, once.
  const charges = rows.filter((row) => row.kind === "phase" && row.usage);
  assert.deepEqual(charges.map((row) => [row.tool_name, row.usage.usd]), [["fal", 0.1], ["fal", 0.125]]);
  assert.deepEqual(charges.map((row) => row.tool_use_id), calls);
  const usage = rows.filter((row) => row.kind === "usage");
  assert.equal(usage.length, 1);
  assert.match(usage[0].summary, /0 model requests and 2 metered tool calls$/);
  assert.equal(usage[0].usage.usd, 0.225);
  const { body: trace } = await answered(api("GET", `/runs/${runId}/trace`), 200);
  const spans = trace.spans.filter((span) => span.kind === "tool");
  assert.deepEqual(spans.map((span) => [span.name, span.tool_use_id, span.usd, span.status]), [
    ["media.run", calls[0], 0.1, "ok"],
    ["media.run", calls[1], 0.125, "ok"],
  ]);
  // Each span starts when its job's charge was admitted, in the order the jobs were sent; its end is unknown.
  assert.ok(Date.parse(spans[0].started_at) <= Date.parse(spans[1].started_at), JSON.stringify(spans));
  assert.deepEqual(spans.map((span) => span.ended_at), [null, null]);
  assert.doesNotMatch(JSON.stringify(trace), /private|request-\d|result-\d/);
});

// The caller's own program or input ends the run as theirs: the host's sentence for its kind (media_failed), the end's
// class `refused`, and none of the program, its input, a file reference or fal's words. What the run spent is what it
// spent before these were named: nothing where no job was made, the submitted job's charge where fal refused its input.
const fal422 = (pathname) => {
  if (pathname === "/fal-models") return Response.json({ models: [{ id: "demo/edit" }] });
  if (pathname === "/fal-submit/demo/edit") return Response.json({ request_id: "request-1" }, { headers: { "x-litellm-response-cost": "0.125" } });
  if (pathname.endsWith("/status")) return Response.json({ status: "COMPLETED" });
  if (pathname === "/fal-requests/demo/edit/requests/request-1") {
    return Response.json({ detail: [{ loc: ["body", "voice"], msg: "field required", input: { text: "private" } }] }, { status: 422 });
  }
};
// The same 422 where the detail's type is the provider's content policy: its input is refused for good, whatever its fields.
const fal422Policy = (pathname) => pathname === "/fal-requests/demo/edit/requests/request-1"
  ? Response.json({ detail: [{ loc: ["body", "prompt"], msg: "field required", type: "content_policy_violation", input: { text: "private" } }] }, { status: 422 })
  : fal422(pathname);
// A refused media call ends the run before its answer reaches the program: a try/catch around it never runs its catch,
// and the call-level sentence says so (`ends`).
const REFUSALS = [
  {
    // Its catalog has no row for it, so it is sent all the same, and the gateway's answer (404 fal_not_served) names it:
    // no job, no charge.
    name: "an unknown fal model", kind: "fal does not serve this model", usd: 0, private: "nope-private", ends: true, cause: "platform",
    code: 'return await media.run({model:"demo/nope-private",input:{prompt:"private"}})',
    fal: (pathname) => pathname === "/fal-models" ? Response.json({ models: [], loading: false })
      : pathname === "/fal-submit/demo/nope-private"
        ? Response.json({ error: { message: "not served", type: "fal_not_served", param: null, code: "404" } }, { status: 404 })
        : undefined,
  },
  {
    name: "fal's 422 for the model's input", kind: "fal rejected this model's input (422)", usd: 0.125, private: "private", ends: true,
    code: 'return await media.run({model:"demo/edit",input:{prompt:"private"}})', fal: fal422,
  },
  {
    name: "the provider's content policy refusing the input", kind: "content policy refused this input (422). Do not retry it unchanged", usd: 0.125, private: "private", ends: true,
    code: 'return await media.run({model:"demo/edit",input:{prompt:"private"}})', fal: fal422Policy,
  },
  {
    name: "fal's 422 inside a try/catch", kind: "fal rejected this model's input (422)", usd: 0.125, private: "private|caught", ends: true,
    code: 'try { return await media.run({model:"demo/edit",input:{prompt:"private"}}) } catch (error) { return "caught" }', fal: fal422,
  },
  { name: "a syntax error", kind: "an error in its own code", usd: 0, private: "private", code: 'return (private' },
  { name: "a thrown error", kind: "an error in its own code", usd: 0, private: "private", code: 'throw new Error("private")' },
  {
    name: "two media calls at once", kind: "Await each media call sequentially", usd: 0, private: "private",
    code: 'const private_ = 1; return await Promise.all([media.list({}), media.list({})])',
    // Either pass may refuse it: the first, before the host parks the first call, or the replay after it was answered.
    fal: (pathname) => pathname === "/fal-models"
      ? Response.json({ models: [{ id: "demo/edit", name: "Edit", category: "image-to-image" }], loading: false }) : undefined,
  },
  {
    name: "an inline data URI", kind: "instead of inline data", usd: 0, private: "UHJpdmF0ZQ", ends: true,
    code: 'return await media.run({model:"demo/edit",input:{image_url:"data:image/png;base64,UHJpdmF0ZQ=="}})',
  },
  ...[["an empty value", '""'], ["an http address", '"http://private.example/a.png"'], ["an unknown object", '{asset:"private"}']].map(([what, value]) => ({
    name: `${what} as an upload`, kind: "The file given to media.upload is empty or not in a form it takes. Give a file as { file_id }", usd: 0, private: "private", ends: true,
    code: `return await media.upload(${value})`,
  })),
  {
    name: "a workspace disk path", kind: "disk paths are unavailable", usd: 0, private: "private-clip", ends: true,
    code: 'return await media.upload({disk_path:"clips/private-clip.mp4"})',
  },
];

for (const { name, kind, usd, private: secret, code, fal, ends, cause = "refused" } of REFUSALS) {
  test(`${name} fails in the host's words, of its class (${cause}), at the cost it had`, async (t) => {
    const original = globalThis.fetch;
    const asked = [];
    t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [], open: true }));
    t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
    // An unlisted model also looks for a default size and a ceiling on the job.
    t.mock.method(FAL_LENGTH_RULES, "sizeFor", async () => ({ why: "no default in this fixture" }));
    t.mock.method(FAL_LENGTH_RULES, "worstFor", async () => ({ why: "no bound in this fixture" }));
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
      const { pathname } = new URL(url);
      asked.push(pathname);
      return fal?.(pathname) ?? new Response(null, { status: 404 });
    });
    const { run, end, rows } = await start(t, code, {}, { status: "failed" });
    // fal's 422 refused a job it took: that job failed by its kind, its charge the one its hold priced (so unknown). Every
    // other refusal here but the unknown model's came before a job's intent: the run has no job.
    // A model fal does not serve was sent and refused after its intent: refused by its kind, its submit booked at $0.
    const jobs = {
      "fal's 422 for the model's input": [{ index: 1, model: "demo/edit", status: "failed", reason: "model_input", meter: "unknown" }],
      "the provider's content policy refusing the input": [{ index: 1, model: "demo/edit", status: "failed", reason: "content_policy", meter: "unknown" }],
      "fal's 422 inside a try/catch": [{ index: 1, model: "demo/edit", status: "failed", reason: "model_input", meter: "unknown" }],
      "an unknown fal model": [{ index: 1, model: "demo/nope-private", status: "refused", reason: "model_unserved", meter: "metered", runner_metered_usd: 0 }],
    };
    assert.deepEqual(jobsOf(rows), jobs[name] ?? []);
    assert.equal(run.error.code, "media_failed", JSON.stringify(run.error));
    assert.ok(run.error.message.includes(kind), run.error.message);
    // Its class is served beside its code, so a host tells the caller's own refusal from this server's failure. fal's
    // answer that it does not serve a model our catalog had no row for is ours: either catalog may be the stale one.
    assert.deepEqual(run.error.details, { reason: cause });
    assert.equal(run.error.message.includes("does not continue past a refused one"), !!ends, run.error.message);
    assert.equal(run.result, null);
    assert.doesNotMatch(JSON.stringify(run.error), new RegExp(`${secret}|on our side|data:|clips/|request-1|field required`));
    assert.equal(end?.cause, cause, JSON.stringify(end));
    assert.ok(end?.mediaFailure?.kind, JSON.stringify(end));
    assert.equal(run.cost.usd, usd, `${name}: ${JSON.stringify(run.cost)} after ${asked.join(", ")}`);
  });
}

// A program past the call limit ends as the caller's own, by the limit's name, with its count. What it made before stays:
// the file it saved is served whole, and each of its paid jobs is submitted and charged once. At the limit it completes.
for (const over of [0, 1]) {
  test(`a paid, saving program ${over ? "one call over the limit ends by the limit's name" : "at the call limit completes"}, its file kept and each of its jobs charged once`, async (t) => {
    const original = globalThis.fetch;
    const submits = [];
    t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [], open: true }));
    t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
      const { pathname } = new URL(url);
      if (pathname === "/fal-models") return Response.json({ models: [{ id: "demo/edit", name: "Edit", category: "image-to-image" }], loading: false });
      if (pathname === "/grep/fal/upload") {
        return typeof init.body === "string" ? new Response(PNG, { headers: { "content-type": "image/png" } })
          : Response.json({ url: "https://cdn.fal.media/example.png", content_type: "image/png", size_bytes: PNG.length });
      }
      if (pathname === "/fal-submit/demo/edit") {
        submits.push(pathname);
        return Response.json({ request_id: "request-" + submits.length }, { headers: { "x-litellm-response-cost": "0.125" } });
      }
      if (pathname.endsWith("/status")) return Response.json({ status: "COMPLETED" });
      if (pathname.startsWith("/fal-requests/demo/edit/requests/request-")) return Response.json({ text: "made" });
      return new Response(null, { status: 404 });
    });
    const { run, end, rows, api, runId } = await start(t, `
      const file = await media.upload({file_id:"example"});
      const saved = await media.save({file, path:"media/kept.png"});
      for (let i = 0; i < 3; i++) await media.run({model:"demo/edit",input:{prompt:"private " + i}});
      for (let i = 5; i < ${MEDIA_MAX_CALLS + over}; i++) await media.list({});
      return saved.path;
    `, {}, { status: over ? "failed" : "completed", deadlineMs: 180_000 }); // the whole script allowance: a pass per call
    if (over) {
      assert.equal(run.error.code, "media_failed");
      assert.equal(run.error.retryable, false);
      assert.deepEqual(run.error.details, { reason: "refused" });
      assert.ok(run.error.message.includes(`limit of ${MEDIA_MAX_CALLS} media calls: ${MEDIA_MAX_CALLS} finished`), run.error.message);
      assert.doesNotMatch(run.error.message, /on our side|private/);
      assert.equal(end.cause, "refused");
      assert.deepEqual(end.mediaFailure, { kind: "call_limit", limit: MEDIA_MAX_CALLS, finished: MEDIA_MAX_CALLS });
    } else {
      assert.equal(run.result.output, "media/kept.png");
    }
    assert.equal(submits.length, 3);
    assert.equal(run.cost.usd, 0.375);
    assert.deepEqual(rows.filter((row) => row.kind === "phase" && row.usage).map((row) => row.usage.usd), [0.125, 0.125, 0.125]);
    const { body: listed } = await answered(api("GET", `/runs/${runId}/files`), 200);
    assert.equal(listed.files.find((one) => one.path === "media/kept.png")?.size_bytes, PNG.length, JSON.stringify(listed));
    await answered(api("GET", `/runs/${runId}/files/media/kept.png`), 200);
  });
}

// A job's model is the program's own text. The run's model key named as one is never sent and never shown: the host
// refuses it before any job, so no row carries it (a model the run's cut holds otherwise reads cut: media-jobs.test.mjs).
test("the run's model key named as a job's model is never sent, and no row says it", async (t) => {
  const original = globalThis.fetch;
  const asked = [];
  t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [], open: true }));
  t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
    asked.push(new URL(url).pathname);
    return new Response(null, { status: 404 });
  });
  const { rows, run } = await start(t, 'return await media.run({model:"demo/fake-run-key",input:{prompt:"a cat"}})', {}, { status: "failed" });
  assert.equal(run.error.code, "media_failed");
  assert.deepEqual(asked.filter((path) => path.includes("fake-run-key")), []);
  assert.deepEqual(jobsOf(rows), []);
  assert.doesNotMatch(JSON.stringify(rows), /fake-run-key/);
});

// A submit refused for this server's or the gateway's own reasons (its prices, its key, its caps) is ours: it fails as it
// did before refusals of the caller's input were named, a run_failed in the host's own words, of the class `platform`,
// never `refused`. Only an invalid input is the program's.
const listed = (pathname) => pathname === "/fal-models" ? Response.json({ models: [{ id: "demo/edit" }] }) : undefined;
const submitAnswers = (status, body) => (pathname) =>
  pathname === "/fal-submit/demo/edit" ? Response.json(body, { status }) : listed(pathname);
const OURS = [
  { name: "an operator price list that does not read", prices: "{not json", fal: listed },
  { name: "the gateway's pricer, unavailable (503)", fal: submitAnswers(503, { error: { type: "fal_pricer_unavailable", message: "pricer down" } }) },
  { name: "the gateway's pricer, with no price (422)", fal: submitAnswers(422, { error: { type: "fal_unpriceable", message: "no_price" } }) },
  { name: "a model key the gateway does not take (401)", fal: submitAnswers(401, { error: { type: "auth_error", message: "key_not_live" } }) },
  { name: "the gateway's rate limit (429)", fal: submitAnswers(429, { error: { type: "rate_limit_error", message: "slow down" } }) },
];
for (const { name, prices, fal } of OURS) {
  test(`a submit refused by ${name} fails as ours, never as the caller's program`, async (t) => {
    const original = globalThis.fetch;
    t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [], open: true }));
    t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
      return fal(new URL(url).pathname) ?? new Response(null, { status: 404 });
    });
    const { run, end, rows } = await start(t, 'return await media.run({model:"demo/edit",input:{prompt:"private"}})', {}, { status: "failed", prices });
    // Refused after its intent, for a reason of ours the run's end names by no kind: refused, with no reason.
    const [job, ...more] = jobsOf(rows);
    assert.deepEqual(more, []);
    // A submit the gateway answered with a refusal was admitted and booked at $0, as it made no job; a price list this server
    // can't read refuses it before any admission.
    assert.deepEqual(job, { index: 1, model: "demo/edit", status: "refused", ...(prices ? { meter: "none" } : { meter: "metered", runner_metered_usd: 0 }) });
    assert.deepEqual(run.error, {
      code: "run_failed",
      message: "Media submission refused. No job was made for that step.",
      retryable: false,
      details: { reason: "platform" },
    });
    assert.equal(end?.cause, "platform", JSON.stringify(end));
    assert.deepEqual(end?.mediaFailure, { kind: "gateway_refused" });
    assert.equal(run.cost.usd, 0);
  });
}

const INPUT_REJECTED = [
  { name: "the gateway's invalid request (400)", status: 400, body: { error: { type: "invalid_request_error", message: "private" } } },
  { name: "fal's invalid input (422)", status: 422, body: { detail: [{ loc: ["body", "voice"], msg: "field required", input: { text: "private" } }] } },
];
for (const { name, status, body } of INPUT_REJECTED) {
  test(`a submit refused as ${name} is the caller's own, with no job made and nothing charged`, async (t) => {
    const original = globalThis.fetch;
    t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [], open: true }));
    t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
      return submitAnswers(status, body)(new URL(url).pathname) ?? new Response(null, { status: 404 });
    });
    const { run, end, rows } = await start(t, 'return await media.run({model:"demo/edit",input:{prompt:"private"}})', {}, { status: "failed" });
    const [job, ...more] = jobsOf(rows);
    assert.deepEqual(more, []);
    assert.deepEqual(job, { index: 1, model: "demo/edit", status: "refused", reason: "submission", meter: "metered", runner_metered_usd: 0 });
    assert.equal(run.error.code, "media_failed", JSON.stringify(run.error));
    assert.ok(run.error.message.startsWith("Media submission refused."), run.error.message);
    assert.deepEqual(run.error.details, { reason: "refused" });
    assert.doesNotMatch(JSON.stringify(run.error), /private|field required|on our side/);
    assert.equal(end?.cause, "refused", JSON.stringify(end));
    assert.deepEqual(end?.mediaFailure, { kind: "submission" });
    assert.equal(run.cost.usd, 0);
  });
}

// A model the agent does not list, on an agent held to its listed models (only_listed), and input fields the model's
// schema does not take: the caller's own, named by kind and by the model id the program gave, so the caller sees which
// model to change. Neither the input's fields nor its values reach the error, the end or the rows.
for (const { name, kind, says, code, fal, inputFor } of [
  {
    name: "a model the agent does not list", kind: "model_not_listed",
    says: "The fal model demo/other is not one of this agent's fal models, and the agent is held to the models it lists.",
    code: 'return await media.run({model:"demo/other",input:{prompt:"private"}})',
    fal: { models: ["demo/edit"], only_listed: true },
    inputFor: async () => ({ fields: [], open: true }),
  },
  {
    name: "an input field the model's schema does not take", kind: "input_fields",
    says: 'The fal model demo/edit does not take this input: a field its input schema does not name, or a required field left out. Nothing was sent or charged for this call: check its fields with media.search({ id: "demo/edit" }) and run again.',
    code: 'return await media.run({model:"demo/edit",input:{prompt:"a cat",private_field:"private"}})',
    inputFor: async () => ({ fields: [{ name: "prompt", required: true, type: "string" }], open: false }),
  },
]) {
  test(`${name} fails as the caller's own (${kind}), naming the model, with nothing sent`, async (t) => {
    const original = globalThis.fetch;
    const asked = [];
    t.mock.method(FAL_LENGTH_RULES, "inputFor", inputFor);
    t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
      const { pathname } = new URL(url);
      asked.push(pathname);
      return pathname === "/fal-models" ? Response.json({ models: [{ id: "demo/edit" }, { id: "demo/other" }] }) : new Response(null, { status: 404 });
    });
    const { run, end, rows } = await start(t, code, {}, { status: "failed", ...(fal ? { fal } : {}) });
    assert.deepEqual(asked.filter((path) => path.startsWith("/fal-submit")), [], "nothing was submitted");
    const model = kind === "model_not_listed" ? "demo/other" : "demo/edit";
    assert.deepEqual(jobsOf(rows), [{ index: 1, model, status: "refused", reason: kind, meter: "none" }]);
    assert.equal(run.error.code, "media_failed", JSON.stringify(run.error));
    assert.equal(run.error.retryable, false);
    assert.ok(run.error.message.startsWith(says), run.error.message);
    assert.match(run.error.message, /does not continue past a refused one/);
    assert.deepEqual(run.error.details, { reason: "refused" });
    assert.doesNotMatch(JSON.stringify(run.error), /private/);
    assert.equal(end?.cause, "refused", JSON.stringify(end));
    assert.deepEqual(end?.mediaFailure, { kind, model });
    assert.doesNotMatch(JSON.stringify(end), /private/);
    assert.equal(run.cost.usd, 0);
  });
}

// A gateway that answers nothing: the catalog's lookup fails first, so the run ends there, named and retryable, before any
// hold. It is never the caller's program, and never a silent internal.
test("a media run whose gateway is down ends as catalog_unavailable, retryable, with nothing held or sent", async (t) => {
  const original = globalThis.fetch;
  t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [], open: true }));
  t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
    return new Response("gateway down", { status: 502 });
  });
  const { run, end, rows } = await start(t, 'return await media.run({model:"demo/edit",input:{prompt:"private"}})', {}, { status: "failed" });
  // The catalog's lookup failed before the job's intent: no job, no row.
  assert.deepEqual(jobsOf(rows), []);
  assert.equal(run.error.code, "media_failed", JSON.stringify(run.error));
  assert.equal(run.error.retryable, true, JSON.stringify(run.error));
  assert.match(run.error.message, /The model catalog did not answer, so nothing was sent or charged for this call/);
  assert.match(run.error.message, /before this one may still be charged/);
  assert.doesNotMatch(JSON.stringify(run.error), /private|gateway down/);
  assert.notEqual(end?.cause, "internal", JSON.stringify(end));
  assert.equal(end?.mediaFailure?.kind, "catalog_unavailable", JSON.stringify(end));
  assert.equal(run.cost.usd, 0);
});

// A program's own catalog call ends by name too, never internal, with nothing sent or charged: a lookup while the
// catalog is still loading (no answer about the model yet) and a catalog that does not answer are retryable; a catalog
// that refuses the call (here a 403 to the run's key) is not, and says nothing about running again; nor is one that
// rejects the call's query (here a stale cursor), which points at the program's arguments rather than the run's access.
for (const { name, code, answer, kind, says, retryable = true } of [
  {
    name: "media.search({ id }) while the catalog is still loading", kind: "catalog_loading", says: /still loading/,
    code: 'return await media.search({id:"demo/private-model"})',
    answer: () => Response.json({ models: [], loading: true }),
  },
  {
    name: "media.list while the gateway is down", kind: "catalog_unavailable", says: /did not answer/,
    code: 'const private_ = 1; return await media.list({})',
    answer: () => new Response("gateway down", { status: 502 }),
  },
  {
    name: "media.search({ id }) when the catalog refuses the run's key", kind: "catalog_refused", says: /refused this call/, retryable: false,
    code: 'return await media.search({id:"demo/private-model"})',
    answer: () => new Response("gateway down: forbidden", { status: 403 }),
  },
  {
    name: "media.list with a cursor the catalog no longer takes", kind: "catalog_query", says: /rejected this call's query.*first page/, retryable: false,
    code: 'return await media.list({cursor:"private-stale"})',
    answer: () => new Response("gateway down: bad cursor", { status: 400 }),
  },
]) {
  test(`${name} ends as ${kind}, ${retryable ? "retryable" : "not retryable"}, with nothing sent`, async (t) => {
    const original = globalThis.fetch;
    const asked = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
      const { pathname } = new URL(url);
      asked.push(pathname);
      return pathname === "/fal-models" ? answer() : new Response("not here", { status: 500 });
    });
    const { run, end } = await start(t, code, {}, { status: "failed" });
    assert.equal(run.error.code, "media_failed", JSON.stringify(run.error));
    assert.equal(run.error.retryable, retryable, JSON.stringify(run.error));
    // The catalog's own failure, or the program's query of it: never the caller's when the catalog failed.
    assert.deepEqual(run.error.details, { reason: kind === "catalog_query" ? "refused" : "platform" });
    assert.match(run.error.message, says);
    assert.match(run.error.message, /nothing was sent or charged for this call/i);
    if (retryable) {
      // Retryable, but never as if the whole program were free: earlier media calls may still be charged.
      assert.match(run.error.message, /for this call\. Run again in a minute\. Media calls the program made before this one may still be charged/);
    } else {
      assert.doesNotMatch(run.error.message, /run again/i);
    }
    assert.doesNotMatch(JSON.stringify(run.error), /private|gateway down/);
    assert.notEqual(end?.cause, "internal", JSON.stringify(end));
    assert.equal(end?.mediaFailure?.kind, kind, JSON.stringify(end));
    assert.deepEqual(asked.filter((path) => path !== "/fal-models"), []);
    assert.equal(run.cost.usd, 0);
  });
}

test("an unavailable input check returns the media hold and a retryable run error", async (t) => {
  const original = globalThis.fetch;
  t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [], open: true }));
  t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ why: "is not read in this test" }));
  const posts = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
    const { pathname, searchParams } = new URL(url);
    if (init?.method === "POST") posts.push([pathname, searchParams.has("media_step")]);
    if (pathname === "/fal-submit/demo/edit") return Response.json({
      error: { type: "moderation_unavailable", code: "moderation_unavailable", message: "private" },
    }, { status: 503, headers: { "Retry-After": "30", "x-litellm-response-cost": "0" } });
    return listed(pathname) ?? new Response(null, { status: 404 });
  });
  const { run, rows } = await start(t, 'return await media.run({model:"demo/edit",input:{prompt:"private"}})', {}, { status: "failed" });
  assert.deepEqual(posts, [["/fal-submit/demo/edit", true]]);
  assert.deepEqual(jobsOf(rows), [{ index: 1, model: "demo/edit", status: "refused", reason: "submission", meter: "none" }]);
  assert.equal(run.cost.usd, 0);
  assert.equal(run.error.retryable, true);
  assert.match(run.error.message, /Try again in a minute/);
  assert.doesNotMatch(run.error.message, /private/);
});
