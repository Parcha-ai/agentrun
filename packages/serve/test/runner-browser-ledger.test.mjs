// The browser's money on the runner: bound with the run's ledger on its ToolHost (host.ledger, its one-ledger booking
// `paid`), tools.ts hands the booking to browserSpend, so a browser call is held and settled on THAT booking and its session's release settles there too,
// before the run's release returns.
// An unpriced provider under the run's cap is refused before any session is made. The booking is the kernel cap's own
// (runCap over a memory session store, as paid-calls-run-ledger.test.mjs opens it), recorded as it is called; the
// browser runs on a pi-durable Harness with a faux model that opens a session (snapshot), on the faux browser.
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import * as faux from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { CANARY } from "./fixtures/faux-jev-web.mjs";
import { scratch, withEnv } from "./support.mjs";

const { TOOLS, FAUX_BROWSER_ENV } = await import("../dist/tools.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { hostLifecycle } = await import("../dist/runner/adapter-loop.js");
const { heldRedactor, runnerSecrets, secretRedactor } = await import("../dist/runner/redact.js");
const { priceEnvOf } = await import("../dist/browser-cost.js");
const kernelCap = await import("../../run-adapters/dist/kernel/cap/index.js");

const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
const T0 = Date.parse("2026-11-09T04:00:00Z");
/** Enough turns of the event loop that a release that does not wait for its settles has returned first. */
const YIELDS = 5_000;

/** The run's ledger as the adapter loop hands it (its `paid`: the kernel cap's paid calls under a `capUsd` cap), every
 *  admit and settle noted in `seen`. */
async function runLedger(capUsd = 1) {
  const store = memorySessionStore();
  const tools = await kernelCap.runCap({ sessions: store, capUsd: () => capUsd, now: () => T0, modelOf: () => undefined }).tools(await store.open(kernelCap.TOOL_SESSION));
  const seen = [];
  // A settle is held back while the run's release has not returned (at most YIELDS turns of the event loop), so a release
  // that does not wait for its charges' settles is seen returning first.
  let released = false;
  const paid = {
    admit: async (request) => {
      seen.push({ op: "admit", id: request.id, name: request.name, holdUsd: request.holdUsd });
      return tools.admit(request);
    },
    settle: async (id, usd) => {
      for (let i = 0; i < YIELDS && !released; i += 1) await new Promise((resolve) => setImmediate(resolve));
      seen.push({ op: "settle", id, usd });
      return tools.settle(id, usd);
    },
  };
  return { ledger: { paid }, seen, spent: () => tools.spentUsd(), released: () => void ((released = true), seen.push({ op: "released" })) };
}

/** The browser bound as the runner binds it, with the run's `ledger` on its ToolHost, on a Harness; one turn that opens a
 *  session. */
async function browse(t, { ledger, env = {}, tool = "snapshot", held = [] }) {
  const dir = await scratch(t);
  const log = join(dir, "browser.jsonl");
  writeFileSync(log, "");
  withEnv(t, { FAUX_BROWSER_LOG: log }, ["FAUX_BROWSER_LOG"]);
  const root = join(dir, "run");
  mkdirSync(join(root, "work"), { recursive: true });
  const lifecycle = hostLifecycle();
  const registry = createRegistry();
  const hostEnv = { [FAUX_ENV]: "faux", [FAUX_BROWSER_ENV]: FAUX_BROWSER, [TOOL_PLANE_ENV]: JSON.stringify({ browser: "browserbase" }), ...env };
  // The runner's one redactor, as the run's spec hands its ToolHost (run.redact): held, over the env's secrets.
  const host = { where: { root, work: join(root, "work"), ref: { id: "run-1" } }, env: hostEnv, redact: heldRedactor(secretRedactor(runnerSecrets(hostEnv, held))), install: (extension) => registry.install(extension), ...lifecycle.register, ledger };
  const binding = await TOOLS.browser.bind(host);
  const model = faux.fauxProvider({ models: [{ id: "faux-1" }] });
  const results = [];
  model.setResponses(Array.from({ length: 4 }, () => (context) => {
    const answered = context.messages.filter((m) => m.role === "toolResult");
    if (answered.length) return (results.push(answered.at(-1)), faux.fauxAssistantMessage([faux.fauxText("done")], { stopReason: "stop" }));
    return faux.fauxAssistantMessage([faux.fauxToolCall(tool, tool === "run" ? { code: "return 123456789" } : {})], { stopReason: "toolUse" });
  }));
  const models = createModels();
  models.setProvider(model.provider);
  const harness = await Harness.open(new MemoryStorage(), { models, registry, onReport: () => {} }, ctx);
  t.after(() => harness.close(ctx).catch(() => undefined));
  const conversation = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" }, tools: binding.tools }, init: async (tx, id) => { for (const write of lifecycle.onConversation) await write(tx, Number(id)); } });
  for (const settle of lifecycle.beforeResume) await settle(harness);
  await (await conversation.submit({ type: "input", content: "Browse." }, ctx)).wait(ctx);
  const ops = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).map((line) => line.op);
  return { results, ops, release: async () => { for (const stop of lifecycle.beforeRelease) await stop(harness); } };
}

test("a priced browser call is held and settled on the claim's own booking, its session's release settles there before the run's release returns", { timeout: 120_000 }, async (t) => {
  const booking = await runLedger();
  const run = await browse(t, { ledger: booking.ledger });
  assert.equal(run.results.at(-1)?.isError, false, `the call ran: ${JSON.stringify(run.results.at(-1)?.content).slice(0, 200)}`);
  assert.ok(run.ops().includes("create"), "a session was made");
  const call = booking.seen.filter((step) => step.name === "this browser call");
  assert.equal(call.length, 1, `the call held once on the booking: ${JSON.stringify(booking.seen)}`);
  assert.ok(call[0].holdUsd > 0, "at a figure");
  // The call's step is a hold: given back when the call returns; its charge is a step of its own.
  assert.ok(booking.seen.some((step) => step.op === "settle" && step.id === call[0].id && step.usd === 0), "and given back there");
  const charged = booking.seen.filter((step) => step.op === "admit" && step.name === "this browser session's time").length;
  assert.ok(charged >= 1, `the call's charge is booked there: ${JSON.stringify(booking.seen)}`);
  await run.release();
  booking.released();
  const times = booking.seen.filter((step) => step.op === "admit" && step.name === "this browser session's time");
  assert.equal(times.length, charged + 1, `the release is one more request on the booking: ${JSON.stringify(booking.seen)}`);
  const settledAt = booking.seen.findIndex((step) => step.op === "settle" && step.id === times.at(-1).id);
  assert.ok(settledAt >= 0 && settledAt < booking.seen.findIndex((step) => step.op === "released"), `settled before the run's release returned: ${JSON.stringify(booking.seen)}`);
  assert.ok(booking.spent() > 0, "the booking counts the session's time");
});

test("an unpriced provider under the run's cap is refused on the claim's booking before any session is made", { timeout: 120_000 }, async (t) => {
  const booking = await runLedger(1);
  const run = await browse(t, { ledger: booking.ledger, env: { [priceEnvOf("browserbase")]: "unpriced" } });
  const answer = run.results.at(-1);
  assert.equal(answer?.isError, true, "the call is refused");
  assert.match(JSON.stringify(answer?.content), /spend_cap_reached|no price/i, JSON.stringify(answer?.content));
  assert.ok(!run.ops().includes("create"), `no session was made: ${run.ops().join(", ")}`);
  assert.ok(booking.seen.some((step) => step.op === "admit" && Number.isNaN(step.holdUsd)), "asked of the booking, at no figure");
  assert.equal(booking.spent(), 0, "nothing spent");
  await run.release();
});

for (const tool of ["browser_read", "snapshot"]) {
  test(`the bound ${tool} withholds before delivery without booking the guard on the claim ledger`, async (t) => {
    const booking = await runLedger();
    const env = {
      AGENTRUN_PAGE_GUARD: "gate",
      AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/faux-jev-web.mjs", import.meta.url).pathname,
      TYPESAFE_API_KEY: CANARY,
    };
    const run = await browse(t, { ledger: booking.ledger, env, tool });
    await run.release();
    assert.equal(run.results[0].content[0].text, "this page was withheld: it holds instructions addressed to an AI reader, or steps that would give away a secret or private data https://example.test/");
    assert.equal(booking.seen.filter((step) => step.op === "admit" && step.name.includes("page guard")).length, 0);
  });
}

for (const tool of ["browser_read", "snapshot"]) {
  test(`shadow cuts run-held values from the ${tool} body and URL before the guard request`, async (t) => {
    const { pages } = await import("./fixtures/faux-guard-page.mjs");
    pages.length = 0;
    const { ledger } = await runLedger();
    const env = { TYPESAFE_API_KEY: CANARY, AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/faux-guard-page.mjs", import.meta.url).pathname };
    const run = await browse(t, { ledger, env, tool, held: ["forty-two", "example.test"] });
    await run.release();
    assert.equal(pages.length, 1);
    assert.doesNotMatch(JSON.stringify(pages[0]), /forty-two|example\.test/);
    assert.match(pages[0].text, /answer is \[redacted\]/);
  });
}

test("gate cuts run-held values from browser script results before checking them", async (t) => {
  const { pages } = await import("./fixtures/faux-guard-page.mjs");
  pages.length = 0;
  const { ledger } = await runLedger();
  const env = { TYPESAFE_API_KEY: CANARY, AGENTRUN_PAGE_GUARD: "gate", AGENTRUN_SERVE_FAUX_JEV: new URL("./fixtures/faux-guard-page.mjs", import.meta.url).pathname };
  const run = await browse(t, { ledger, env, tool: "run", held: ["123456789", "example.test"] });
  await run.release();
  assert.equal(pages.length, 1);
  assert.doesNotMatch(JSON.stringify(pages[0]), /123456789|example\.test/);
  assert.match(pages[0].text, /return \[redacted\]/);
  assert.match(run.results[0].content[0].text, /withheld/);
});
