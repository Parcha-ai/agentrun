// A pi run through the dispatch and the browser. tools.ts's browser binds through the runner's ToolHost (the run's store,
// claim and seal key, its live viewers through the store, its per-claim sign-in), and its durable extension goes to pi's
// native route (runner-browser-native.test.mjs: offered once, its release drained). It fails closed on money: with no
// ledger booking on the ToolHost (host.ledger.paid) it is never bound, so no browser call is held on the process's own
// spend (browserSpend's process-spend path); its calls' money on that booking is runner-browser-ledger.test.mjs's, and a
// person's time in the browser on it is here.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import * as faux from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { ASK } from "./fixtures/faux-browse-handoff.mjs";
import { connect } from "./fixtures/ws-client.mjs";
import { specFor } from "./runner-spec-support.mjs";
import { scratch, toolLedger, withEnv } from "./support.mjs";

const { FAUX_BROWSER_ENV, TOOLS } = await import("../dist/tools.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { hostLifecycle } = await import("../dist/runner/adapter-loop.js");
const { heldRedactor, runnerSecrets, secretRedactor } = await import("../dist/runner/redact.js");
const { priceEnvOf } = await import("../dist/browser-cost.js");
const { bookedSpend } = await import("../dist/runner/metrics.js");
const { TOOL_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");

const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
const FAUX = { [FAUX_ENV]: "faux", [FAUX_BROWSER_ENV]: FAUX_BROWSER };
/** Test keys, no real ones. */
const BROWSERBASE = { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project" };
const BROWSER_TOOLS = ["snapshot", "run", "screenshot", "browser_read", "browser_release", "browser_relaunch", "browser_request_handoff", "browser_downloads", "browser_upload"];

/** The spec's browser tools, as the adapter loop offers them. */
const runnerTools = (spec) => spec.session.tools.filter((tool) => BROWSER_TOOLS.includes(tool.name)).map((tool) => ({ name: tool.name, description: tool.description }));

test("fail closed: with no ledger booking on its ToolHost (host.ledger.paid), a runner-path run whose revision names the browser lists none of its tools, and the browser's binding (browserSpend's process-spend path among it) is never reached", async (t) => {
  const log = join(await scratch(t), "browser.jsonl");
  writeFileSync(log, "");
  withEnv(t, { FAUX_BROWSER_LOG: log }, ["FAUX_BROWSER_LOG"]);
  const { spec } = await specFor(t, { body: { tools: ["read", "browser"] }, launch: { plane: { browser: "browserbase" } }, env: FAUX, keys: BROWSERBASE });
  assert.deepEqual(runnerTools(spec), [], "no browser tool is listed");
  assert.ok(spec.session.tools.some((tool) => tool.name === "read"), "the hands still are");
  assert.equal(readFileSync(log, "utf8"), "", "the browser was never bound: no provider made, no spend set up");
});

test("the browser installs on the runner only on the native route, with the run's ledger booking and the grant (browserListed)", async () => {
  const spec = await import("../dist/runner/adapter-run-spec.js");
  const paid = { admit: async () => {}, settle: async () => {} };
  assert.equal(spec.BROWSER_ON_RUNNER, true, "on: pi's native route carries pi-browser's durable extension");
  assert.equal(spec.browserListed({ ledger: { paid } }, ["browser"]), true, "a booking and the grant");
  assert.equal(spec.browserListed({}, ["browser"]), false, "no booking: fail closed");
  assert.equal(spec.browserListed({ ledger: { paid } }, ["read"]), false, "no grant");
});

test("a revision that names no browser lists none of its tools", async (t) => {
  const { spec } = await specFor(t, { body: { tools: ["read", "web_fetch"] }, launch: { plane: { browser: "browserbase" } }, env: FAUX, keys: BROWSERBASE });
  assert.deepEqual(runnerTools(spec), []);
});

const MINUTE = 60_000;
/** The ledger's names for a person's time held before it is used, and for that time once used and not yet booked. */
const AHEAD = ["taking over the browser", "handing the browser to you", "more of your time in the browser"];
const USED = "a person's time in the browser";

/** A millionth of a dollar, the ledger's own grain. */
const micro = (usd) => Math.round(usd * 1e6) / 1e6;

/** A run's browser on the run's one ledger, bound as the runner binds it, on the faux browser. The clock is counted: only a
 *  tick moves Date, and timers stay real; at $0.60 an hour a minute is a cent. The model takes a snapshot, then asks for
 *  the person (`asks`) or ends its turn. `unbooked(name)`: a step the ledger cannot write. */
async function personRun(t, { asks = true, unbooked = () => false } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-09T04:00:00Z") });
  const cap = await toolLedger(5);
  const steps = [];
  const open = new Map();
  const paid = {
    admit: async (request) => {
      if (unbooked(request.name)) throw new Error("the ledger's store is away");
      const answer = await cap.admit(request);
      steps.push({ op: "admit", name: request.name });
      open.set(request.id, request.name);
      return answer;
    },
    settle: async (id, usd, options) => {
      const answer = await cap.settle(id, usd, options);
      steps.push({ op: "settle", name: open.get(id), usd });
      open.delete(id);
      return answer;
    },
  };
  const standing = (names) => [...open.values()].filter((name) => !names || names.includes(name));

  const dir = await scratch(t);
  const log = join(dir, "browser.jsonl");
  writeFileSync(log, "");
  withEnv(t, { FAUX_BROWSER_LOG: log }, ["FAUX_BROWSER_LOG", "FAUX_BROWSER_RELEASE_HOLD"]);
  const work = join(dir, "run", "work");
  mkdirSync(work, { recursive: true });
  const env = { ...FAUX, [TOOL_PLANE_ENV]: JSON.stringify({ browser: "browserbase" }), [priceEnvOf("browserbase")]: "0.6" };
  const lifecycle = hostLifecycle();
  const registry = createRegistry();
  let viewer;
  const liveViewers = { put: async (handover) => ((viewer = handover), true), drop: async () => {} };
  const binding = await TOOLS.browser.bind({ where: { root: join(dir, "run"), work, ref: { id: "run-1" } }, env, redact: heldRedactor(secretRedactor(runnerSecrets(env, []))), install: (extension) => registry.install(extension), ...lifecycle.register, ledger: { paid }, liveViewers });
  const model = faux.fauxProvider({ models: [{ id: "faux-1" }] });
  let results = [];
  model.setResponses(Array.from({ length: 3 }, () => (context) => {
    results = context.messages.filter((message) => message.role === "toolResult");
    if (results.length === (asks ? 2 : 1)) return faux.fauxAssistantMessage([faux.fauxText("done")], { stopReason: "stop" });
    return faux.fauxAssistantMessage([results.length ? faux.fauxToolCall("browser_request_handoff", ASK) : faux.fauxToolCall("snapshot", {})], { stopReason: "toolUse" });
  }));
  const models = createModels();
  models.setProvider(model.provider);
  const harness = await Harness.open(new MemoryStorage(), { models, registry, onReport: () => {} }, ctx);
  // The run's release, once: a check that fails before it still lets the browser's viewer and polls go.
  let released;
  const release = () => (released ??= (async () => { for (const stop of lifecycle.beforeRelease) await stop(harness); })());
  t.after(async () => {
    await release().catch(() => undefined);
    await harness.close(ctx).catch(() => undefined);
  });
  const conversation = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" }, tools: binding.tools }, init: async (tx, id) => { for (const write of lifecycle.onConversation) await write(tx, Number(id)); } });
  for (const settle of lifecycle.beforeResume) await settle(harness);
  const submitted = await conversation.submit({ type: "input", content: "Browse." }, ctx);
  const turn = submitted.wait(ctx);
  turn.catch(() => undefined);
  if (asks) {
    for (let i = 0; i < 400 && !standing(AHEAD).length; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(standing(AHEAD), ["handing the browser to you"], "the ask holds the person's time before they have it");
  } else await turn;

  return {
    cap,
    dir,
    turn,
    release,
    /** The release's bound passed: what the runner runs then. */
    cut: async () => { for (const cut of lifecycle.releaseCut) await cut(harness); },
    results: () => results,
    tick: (minutes) => t.mock.timers.tick(minutes * MINUTE),
    asked: (names) => steps.filter((step) => step.op === "admit" && names.includes(step.name)).map((step) => step.name),
    standing,
    charged: () => steps.filter((step) => step.op === "settle" && step.name === "this browser session's time" && step.usd > 0).map((step) => micro(step.usd)),
    /** The run's own reading of its paid steps (GET /runs/{run_id}/usage): their sum, and how many have no figure. */
    usage: async () => {
      const records = (await cap.records()).map((record, i) => ({ id: String(i + 2), conversationId: 1, ...record }));
      const { usd, unpriced } = bookedSpend([{ id: "1", conversationId: 1, kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation: 1 } }, ...records], "paid");
      return { usd: usd === null ? null : micro(usd), unpriced };
    },
    /** The person takes the browser over in the live view; answers their hand-back. */
    take: async () => {
      const origin = `http://127.0.0.1:${viewer.port}`;
      const { status, ws } = await connect(`${origin.replace("http", "ws")}/v/${viewer.id}/ws`, { origin });
      assert.equal(status, 101, "the live view opened");
      t.after(() => ws.destroy());
      const told = async (on) => {
        for (;;) {
          const message = await ws.next(10_000);
          assert.ok(message.type === "text" || message.type === "binary", `the live view said the hold is ${on ? "on" : "over"}: ${JSON.stringify(message)}`);
          const said = message.type === "text" ? JSON.parse(message.data) : {};
          assert.notEqual(said.type, "take_refused", said.message);
          if (said.type === "hold" && said.held === on) return;
        }
      };
      ws.sendJson({ type: "hello", token: viewer.token });
      ws.sendJson({ type: "take" });
      await told(true);
      return async () => {
        ws.sendJson({ type: "give" });
        await told(false);
      };
    },
  };
}

test("the agent's ask and a person's take-over inside it are one hold on the run's one ledger, booked once when the person hands back, with nothing held after the run's end", { timeout: 60_000 }, async (t) => {
  const run = await personRun(t);
  const held = run.cap.heldUsd();

  // Two minutes on, the person takes the browser over in the live view, and has it for three.
  run.tick(2);
  const give = await run.take();
  assert.deepEqual(run.asked(AHEAD), ["handing the browser to you"], "the take-over shares the ask's hold: none of its own");
  assert.equal(run.cap.heldUsd(), held, "the same money is held");
  run.tick(3);
  assert.deepEqual(run.standing(AHEAD), ["handing the browser to you"], "one hold for as long as it lasts");
  assert.deepEqual(run.charged(), [], "nothing is booked while it lasts");

  // Handed back: the ask is answered, and the five minutes are booked by the session's next charge, as the ask returns.
  await give();
  await run.turn;
  assert.equal(JSON.parse(run.results()[1].content[0].text).outcome, "done", "the hand-back answers the ask");
  assert.deepEqual(run.asked([USED]), [USED], "the time used is carried once, not once for each");
  assert.deepEqual(run.standing([...AHEAD, USED]), [], "and goes as it is booked");
  assert.deepEqual(run.charged(), [0.05], "five minutes, booked once");
  assert.equal(micro(run.cap.spentUsd()), 0.05);

  // The run ends a minute later: its release books that minute alone.
  run.tick(1);
  await run.release();
  assert.deepEqual(run.charged(), [0.05, 0.01], "the last minute, and none of the person's again");
  await bookedOnce(run, 0.06);
});

/** The run's end on its ledger: `usd` spent, no step left open, nothing held, and a figure for usage. */
async function bookedOnce(run, usd) {
  assert.equal(micro(run.cap.spentUsd()), usd, "every minute booked once");
  assert.deepEqual(run.standing(), [], "no step is left open");
  assert.equal(run.cap.heldUsd(), 0, "nothing is left held");
  assert.deepEqual(await run.usage(), { usd, unpriced: 0 }, "usage has its figure");
}

test("a run that ends with the agent's ask open: the session's last charge books the person's time, once, and nothing stays held", { timeout: 60_000 }, async (t) => {
  const run = await personRun(t);
  run.tick(2);
  await run.release();
  assert.deepEqual(run.charged(), [0.02], "two minutes, in the last charge");
  await bookedOnce(run, 0.02);
});

test("a run that ends with the agent's ask open and the person driving: the session's last charge books their time, once, and nothing stays held", { timeout: 60_000 }, async (t) => {
  const run = await personRun(t);
  run.tick(2);
  await run.take();
  run.tick(3);
  await run.release();
  assert.deepEqual(run.charged(), [0.05], "five minutes, in the last charge");
  await bookedOnce(run, 0.05);
});

test("a run that ends in a person's take-over, with no ask: the session's last charge books their time, once, and nothing stays held", { timeout: 60_000 }, async (t) => {
  const run = await personRun(t, { asks: false });
  const before = run.charged().reduce((sum, usd) => sum + usd, 0);
  assert.equal(before, 0, "no time has passed");
  await run.take();
  assert.deepEqual(run.standing(AHEAD), ["taking over the browser"], "their time is held before they have it");
  run.tick(3);
  await run.release();
  assert.deepEqual(run.charged(), [0.03], "three minutes, in the last charge");
  await bookedOnce(run, 0.03);
});

test("a run that ends with the agent's ask open, its last charge not booked by the ledger: the person's time stays held, once", { timeout: 60_000 }, async (t) => {
  let away = false;
  const run = await personRun(t, { unbooked: (name) => away && name === "this browser session's time" });
  run.tick(2);
  away = true;
  await run.release();
  assert.deepEqual(run.charged(), [], "the ledger booked no charge");
  assert.deepEqual(run.standing(), [USED], "the person's time is what is held");
  assert.equal(micro(run.cap.heldUsd()), 0.02, "both minutes, once");
});

test("a run that ends with the agent's ask open, its release cut: the time to the cut is booked and the rest held, until the vendor answers and the last charge books it", { timeout: 60_000 }, async (t) => {
  const run = await personRun(t);
  const answer = join(run.dir, "release-answer");
  t.after(() => writeFileSync(answer, ""));
  process.env.FAUX_BROWSER_RELEASE_HOLD = answer;
  run.tick(2);
  const released = run.release();
  for (let i = 0; i < 400 && !existsSync(`${answer}.asked`); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(existsSync(`${answer}.asked`), "the vendor was asked");
  await run.cut();
  assert.deepEqual(run.charged(), [0.02], "two minutes, to the cut");
  assert.deepEqual(run.standing(AHEAD), ["handing the browser to you"], "the person's time from there is held");
  run.tick(1);
  writeFileSync(answer, "");
  await released;
  assert.deepEqual(run.charged(), [0.02, 0.01], "the minute after the cut, in the last charge");
  await bookedOnce(run, 0.03);
});
