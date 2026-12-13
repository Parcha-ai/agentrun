import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { PNG } from "./fixtures/faux-web-files.mjs";
import { keepWarmChild, SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV } from "../dist/runner/script-jail.js";
import { agent, answered, follow, scratch, serve, withEnv } from "./support.mjs";

async function start(t, code, options = {}, { price = 0.125, status = "completed", max = 1 } = {}) {
  const launcher = join(await scratch(t), "launch");
  await writeFile(launcher, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o700 });
  withEnv(t, {
    AGENT_MODEL_BASE_URL: "http://127.0.0.1:9",
    AGENT_MODEL: "demo",
    AGENT_MODEL_PRICE: "1,2,1",
    AGENT_FAL_PRICES: JSON.stringify({ "demo/edit": price }),
    [SCRIPT_JAIL_PATH_ENV]: process.env[SCRIPT_JAIL_PATH_ENV] || launcher,
    [SCRIPT_JAIL_ENV]: "required",
  });
  t.after(() => keepWarmChild(false));
  const { api, store } = await serve(t, { faux: undefined, learning: "on", ...options });
  const deadline = Date.now() + 30_000;
  while (!(await answered(api("GET", "/capabilities"), 200)).body.features.media_program) {
    assert.ok(Date.now() < deadline, "the runner reports a ready script host");
    await wait(100);
  }
  await answered(api("POST", "/agents", agent("frames", { tools: ["fal"], learning: true })), 201);
  const { body } = await answered(api("POST", "/agents/frames/runs", {
    input: { content: "Count frames." },
    media_program: { version: 1, language: "javascript", code },
    model_key: "fake-run-key",
    max_cost_usd: max,
  }), 202);
  const { pages } = await follow(api, body.run_id, ["completed", "failed"]);
  assert.equal((await store.runs.launch(body.run_id)).body.learning, undefined);
  const { body: run } = await answered(api("GET", `/runs/${body.run_id}`), 200);
  assert.equal(run.status, status, JSON.stringify(run.error));
  assert.equal(run.cost.cap_usd, max);
  return { run, pages };
}

test("a capped media program returns its result through the run API without a model call", async (t) => {
  const { run } = await start(t, "return { frames: 24 * 3 }", { childRuns: {} });
  assert.equal(run.cost.usd, 0);
  assert.equal(run.cost.tokens?.requests ?? 0, 0);
  assert.deepEqual(run.result.output, { frames: 72 });
});

for (const max of [0.5, 1]) {
  test(`a fixed hold above $${max} gives the caller both figures and makes no submission`, async t => {
    const original = globalThis.fetch;
    const calls = [];
    t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [], open: true }));
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (!String(url).startsWith("http://127.0.0.1:9/")) return original(url, init);
      calls.push(new URL(url).pathname);
      return Response.json({ models: [{ id: "demo/edit" }] });
    });
    const { run } = await start(t, 'return await media.run({model:"demo/edit",input:{prompt:"private",duration:"4s"}})',
      {}, { price: 1.2, status: "failed", max });
    assert.deepEqual(calls, ["/fal-models"]);
    assert.equal(run.cost.usd, 0);
    assert.equal(run.error.code, "spend_cap_reached");
    assert.equal(run.error.limit, "usd");
    assert.equal(run.error.message, `Media submission refused. This step needs a $1.20 hold and has $${max.toFixed(2)} available. No job was submitted for this step.`);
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
      assert.match(run.error.message, /bare filename or a path such as media\//);
      assert.doesNotMatch(run.error.message, /private|example\.png|fal\.media/);
    }
    assert.equal(run.cost.usd, 0);
  });
}

test("the runner wakes for each receipt after the HTTP start returns", async (t) => {
  const steps = [];
  const inputs = [];
  const original = globalThis.fetch;
  t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [{ name: "prompt", required: true }], open: false }));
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
  `);
  assert.ok(pages.some(page => page.status === "working"), JSON.stringify(pages.map(page => page.status)));
  assert.deepEqual(inputs, ["first", "result-1"]);
  assert.equal(new Set(steps).size, 2);
  assert.equal(run.cost.usd, 0.25);
  assert.equal(run.result.output, "result-2");
});
