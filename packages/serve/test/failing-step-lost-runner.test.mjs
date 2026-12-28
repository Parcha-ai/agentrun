// A step of Grok Build's or Muse Code's that breaks off at each try, and a runner lost in one of them, on the real loop
// and store (SQLite, or Postgres where the tests are given one): the count goes on with the next runner, each request sent
// is booked once, and no hold stays. The ACP agent is the fake one, which asks its model through that program's own model
// proxy in the shape the program sends; the provider is a fake origin on loopback. cap-words-harness.test.mjs has the
// same rows with the real programs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { acpAdapter, GROK_MCP_TOOLS, GROK_PROXY_ENV, grokFacts, grokProxy, museFacts, museProxy } from "@parcha/agentrun-harness-acp";
import * as cap from "@parcha/agentrun-kernel/kernel/cap";
import { fakeAnthropic } from "../../run-adapters-acp/test/fake-anthropic.mjs";
import { fakeResponses } from "../../run-adapters-acp/test/fake-responses.mjs";
import { fakeEvents, fakeRecipe } from "../../run-adapters-acp/test/helpers.mjs";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { openRequestsOf } from "../dist/runner/metrics.js";
import { startRunner } from "../dist/runner/runner.js";
import { STEADY_LEASE, until } from "./runner-support.mjs";
import { storeOn } from "./store-helpers.mjs";

const HALF = [
  { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], usage: { input_tokens: 0, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "HALF" } },
];
const PROGRAMS = {
  Grok: {
    model: "grok-4.7", api: "anthropic-messages", facts: grokFacts, origin: fakeAnthropic, half: { events: HALF, cut: true }, silent: { events: HALF, open: new Promise(() => {}) },
    proxy: (options) => async (session) => {
      const proxy = await grokProxy({ ...options, caller: async (pid) => pid })(session);
      return { ...proxy, env: { ...proxy.env, FAKE_MODEL_URL: `${proxy.env[GROK_PROXY_ENV.url]}/messages`, FAKE_MODEL_KEY: proxy.env[GROK_PROXY_ENV.key] } };
    },
    headers: { "anthropic-version": "2023-06-01" },
    body: { max_tokens: 4_000, system: [{ type: "text", text: "Answer." }], messages: [{ role: "user", content: [{ type: "text", text: "FIRST_MESSAGE" }] }], tools: GROK_MCP_TOOLS.map((name) => ({ name, description: name, input_schema: { type: "object", properties: {} } })) },
  },
  Muse: {
    model: "muse-spark-1.3", api: "openai-responses", facts: museFacts, origin: fakeResponses, half: { text: "HALF", broken: true }, silent: { text: "HALF", silent: true },
    proxy: (options) => async (session) => {
      const proxy = await museProxy(options)(session);
      return { ...proxy, env: { ...proxy.env, FAKE_MODEL_URL: `${proxy.baseUrl}/responses`, FAKE_MODEL_KEY: proxy.env.META_API_KEY } };
    },
    headers: { "x-tbh-agent-role": "main" },
    body: { max_output_tokens: 4_000, prompt_cache_key: "tbh:main:s1", input: [{ type: "message", role: "user", content: "FIRST_MESSAGE" }] },
  },
};
const RATES = { input: 1, output: 5 };
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

for (const [name, program] of Object.entries(PROGRAMS))
  for (const [lostAt, most] of [[[3], 5], [[1], 6], [[1, 2], 7]]) test(`${name}'s proxy: a step that breaks off each time, its runner lost during request ${lostAt.join(" and ")}, asks ${most} times at most, each booked once, and no hold stays`, { timeout: 120_000 }, async (t) => {
    const sent = [];
    const origin = await program.origin({ usage: undefined, step: (body) => (sent.push(body), lostAt.includes(sent.length) ? program.silent : program.half) });
    t.after(() => origin.close());
    let skew = 0;
    const clock = { get now() { return Date.now() + skew; } };
    // The runners close before their store does.
    const runners = [];
    let place;
    t.after(async () => {
      await Promise.all(runners.map((runner) => runner.close().catch(() => {})));
      // A lost runner's program outlives its close for a moment and still writes in the folder the store's clean-up removes.
      if (place) await until(() => !fakeEvents({ countFile: join(place, "events.jsonl") }).some(({ pid }) => alive(pid)), "every program started here to be gone", 20_000);
      // A lost runner leaves its work folder sealed.
      if (place) execFileSync("chmod", ["-R", "u+rwX", place]);
    });
    const { store: server, file, dir } = await storeOn(t, { clock });
    place = dir;
    const { store } = await storeOn(t, { clock, file, role: "runner" });
    await server.agents.create({ id: "agent-1", name: "Cap" }, { id: "rev-1", kind: "agentic", body: {} });
    await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
    const { model, headers, body, api, facts, proxy } = program;
    // More requests than the rule lets through: those past it reach the proxy and no provider.
    const script = Array.from({ length: 12 }, () => ({ modelRequest: { headers, body: { model, stream: true, ...body } } }));
    const run = () => {
      const { countFile: _, ...recipe } = fakeRecipe(dir, { script }, { billing: { kind: "proxy" } });
      const adapter = acpAdapter({ recipe, sessionsDir: join(dir, `sessions-${runners.length + 1}`), proxy: proxy({ model, provider: { origin: origin.url, credential: () => "provider-key-no-agent-holds" }, price: (_model, usage) => (usage.input * RATES.input + usage.output * RATES.output) / 1e6 }) });
      const createLoop = createAdapterLoop(() => ({
        adapter, facts, record: "loop", input: "FIRST_MESSAGE", gate: () => "allow", hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
        session: { key: "root", label: "root", system: ["Answer."], tools: [], context: "fresh" },
        cap: { capUsd: 5, park: (refusal, now) => cap.parkOf(refusal, now), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
        runCap: { capUsd: () => 5, modelOf: (id) => ({ id, api, price: RATES, outputCeiling: 4_000, reasoning: true }) },
      }));
      runners.push(startRunner({ store, createLoop, name: `runner-${runners.length + 1}`, ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 }));
    };
    run();
    for (const at of lostAt) {
      await until(() => sent.length >= at, `request ${at}`, 40_000);
      await delay(300);
      runners.at(-1).kill();
      skew += STEADY_LEASE.leaseMs * 2;
      run();
    }
    const ended = await until(async () => {
      const row = await server.runs.get("run-1");
      return row.runner === null && ["failed", "ended", "parked", "stopped"].includes(row.state) && row;
    }, "the run over", 60_000);
    const { entries } = await journalRecords(server.readJournal("run-1"), BACKGROUND_CONTEXT);
    const booked = [...JSON.stringify(entries).matchAll(/"kind":"runner\.turn","data":(\{.*?\}),"id"/g)].map((m) => JSON.parse(m[1])).map(({ usd, bookedUsd }) => bookedUsd ?? usd);
    const holds = openRequestsOf(entries);
    t.diagnostic(`${sent.length} sent, booked ${JSON.stringify(booked)}, ${holds} holds, ${ended.state}: ${ended.summary}`);
    assert.equal(ended.state, "failed");
    assert.match(ended.summary, /^MODEL_NOT_ANSWERING: .*Try again in a few minutes$/);
    assert.ok(sent.length > lostAt.length && sent.length <= most, `${sent.length} sent`);
    assert.equal(booked.length, sent.length, "each request is booked once");
    assert.ok(booked.every((usd) => usd > 0) && booked.reduce((sum, usd) => sum + usd, 0) <= 5, JSON.stringify(booked));
    assert.equal(holds, 0, "no hold stays");
  });
