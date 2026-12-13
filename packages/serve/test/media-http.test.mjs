import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { keepWarmChild, SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV } from "../dist/runner/script-jail.js";
import { agent, answered, follow, scratch, serve, withEnv } from "./support.mjs";

async function start(t, code, options = {}) {
  const launcher = join(await scratch(t), "launch");
  await writeFile(launcher, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o700 });
  withEnv(t, {
    AGENT_MODEL_BASE_URL: "http://127.0.0.1:9",
    AGENT_MODEL: "demo",
    AGENT_MODEL_PRICE: "1,2,1",
    AGENT_FAL_PRICES: JSON.stringify({ "demo/edit": 0.125 }),
    [SCRIPT_JAIL_PATH_ENV]: process.env[SCRIPT_JAIL_PATH_ENV] || launcher,
    [SCRIPT_JAIL_ENV]: "required",
  });
  t.after(() => keepWarmChild(false));
  const { api, store } = await serve(t, { faux: undefined, learning: "on", ...options });
  const caps = await answered(api("GET", "/capabilities"), 200);
  assert.equal(caps.body.features.media_program, true);
  await answered(api("POST", "/agents", agent("frames", { tools: ["fal"], learning: true })), 201);
  const { body } = await answered(api("POST", "/agents/frames/runs", {
    input: { content: "Count frames." },
    media_program: { version: 1, language: "javascript", code },
    model_key: "fake-run-key",
    max_cost_usd: 1,
  }), 202);
  const { pages } = await follow(api, body.run_id, ["completed", "failed"]);
  assert.equal((await store.runs.launch(body.run_id)).body.learning, undefined);
  const { body: run } = await answered(api("GET", `/runs/${body.run_id}`), 200);
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  assert.equal(run.cost.cap_usd, 1);
  return { run, pages };
}

test("a capped media program returns its result through the run API without a model call", async (t) => {
  const { run } = await start(t, "return { frames: 24 * 3 }", { childRuns: {} });
  assert.equal(run.cost.usd, 0);
  assert.equal(run.cost.tokens?.requests ?? 0, 0);
  assert.deepEqual(run.result.output, { frames: 72 });
});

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
