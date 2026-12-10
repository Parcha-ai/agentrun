// A person's message that reaches a runner run while its turn is in flight, a turn whose answer then asks the person
// (ask_person, which ends pi's turn): the message is taken into the live turn, so it is the person's word on the run and
// must reach the model. It is never left taken and unread, with the run waiting on a question the person already answered.
// Through the real runner, its dispatch and the pi spec, the model's first answer held until the message is taken, with
// and without a tool host holding for the person (the browser's session does, as the console's screen-steps flow's run).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
after(closeOpenSessions);

const RUN = "run-1";
const MESSAGE = "Yes, that is all.";
const until = async (done, what, ms = 30_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
const sse = (events) => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const start = (step, model) => ({ type: "message_start", message: { id: `msg_${step}`, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } });
const text = (step, model, said) => sse([
  start(step, model),
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: said } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } },
  { type: "message_stop" },
]);
const ask = (step, model, question) => sse([
  start(step, model),
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${step}`, name: "ask_person", input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ question }) } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 10 } },
  { type: "message_stop" },
]);
const userTexts = (body) => (body.messages ?? []).filter((one) => one.role === "user").flatMap((one) => (typeof one.content === "string" ? [one.content] : one.content.filter((part) => part.type === "text").map((part) => part.text)));

for (const holding of [false, true]) test(`${holding ? "with a tool host holding for the person (the browser's session)" : "with nothing to hold"}: a message taken while the turn is in flight, a turn that then asks the person, reaches the model: the run does not wait on a question already answered`, { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-steer-before-ask-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  // One cleanup, in order: the held answer let go, the runner closed (it may still hold the run), then the stores and
  // their folder.
  let release = () => {};
  let runner;
  t.after(async () => {
    release();
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Ask, then answer.", tools: ["ask_person"] } });
  const launch = { input: { content: "Browse the example page." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" }, max_cost_usd: 5 };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
  await server.flush?.();

  const held = new Promise((resolve) => (release = resolve));
  const requests = [];
  const fetch = async (_url, init) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    requests.push(body);
    const n = requests.length;
    // The first answer asks the person, once the message is taken; any later one answers whatever the person said.
    if (n === 1) return (await held, ask(0, body.model, "Shall I go on?"));
    return text(n - 1, body.model, `Thanks: ${userTexts(body).at(-1) ?? ""}`);
  };
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => `routecredential${"r".repeat(12)}` }, fetch, price: () => 0.01, cost: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 };
  const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: Buffer.alloc(32, 7), routeOf: async () => route, computerForClaim: async () => ({ release: async () => {} }) };
  // A tool host's hold for the wait in the claim, as the browser's is: it never lapses on its own here.
  const holds = [];
  const personWait = async (_harness, callId) => (holds.push(callId), { lapsed: new Promise(() => {}), drop: () => {}, confirmed: () => {} });
  runner = startRunner({
    store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000,
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === "pi" ? createAdapterLoop(async (claim, run) => {
      const spec = await adapterRunSpecFromLaunch(given, run, deps, claim);
      return holding ? { ...spec, lifecycle: { ...spec.lifecycle, personWait: [personWait] } } : spec;
    }) : undefined) }),
  });

  await until(() => requests.length === 1, "the turn's first model request");
  const row = await server.command(RUN, { kind: "steer", body: { text: MESSAGE } });
  await until(async () => (await server.commands(RUN, row.id - 1)).find((one) => one.id === row.id && one.takenAt !== null), "the message's row is taken");
  release();

  // The run comes to rest: its end, or a park on its question.
  const rest = await until(async () => {
    const now = await server.runs.get(RUN);
    return ((["parked", "ended", "failed", "stopped"].includes(now.state) && now.runner === null) || (now.state === "running" && holds.length > 0 && now.summary === "Waiting for your reply")) && now;
  }, "the run's rest (its end, a park, or a wait in its claim)");
  const taken = (await server.commands(RUN, 0)).find((one) => one.id === row.id);
  const said = (await runTimeline(server, RUN, context, { settled: true })).map((one) => `${one.kind}:${one.tool_name ?? ""}:${one.text ?? one.summary ?? ""}`).join("\n");
  assert.equal(taken.refused, null, `the run took the message: ${JSON.stringify(taken)}`);
  assert.ok(requests.some((body) => userTexts(body).includes(MESSAGE)), `the message reaches the model: ${requests.length} requests, rest ${rest.state} ${JSON.stringify(rest.summary)}\n${said}`);
  assert.equal(rest.state, "ended", `the run ends on the person's word, not waiting on its question: ${rest.state} ${JSON.stringify(rest.summary)}\n${said}`);
  assert.equal(holds.length, 0, "the turn went on with the message, so no wait for the person was held");
});
