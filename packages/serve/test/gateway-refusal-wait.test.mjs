// A run that waits for its key (on_model_key_spent "wait") and keeps the gateway's refusal as data, on Grok's and Muse's
// proxies, through the adapter loop: whose refusal it was decides whether a turn that completed waits. The agent is the
// fake ACP agent and the gateway a scripted origin: no vendor program runs here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { acpAdapter, GROK_COMPACTION, GROK_PROXY_ENV, grokProxy, museProxy } from "@parcha/agentrun-harness-acp";
import { gatewayRefusalOf, refusalSentence } from "../dist/gateway-refusal.js";
import { gatewayRefusalAskedKey, gatewayRefusalKey } from "../dist/store/gateway-refusal-mark.js";
import { fakeAnthropic } from "../../run-adapters-acp/test/fake-anthropic.mjs";
import { answerEvents, fakeResponses } from "../../run-adapters-acp/test/fake-responses.mjs";
import { fakeRecipe, scratch, tool } from "../../run-adapters-acp/test/helpers.mjs";
import { observed, queue, recorder, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");

process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = "off";

const fixture = (name) => JSON.parse(readFileSync(new URL(`../../run-adapters-acp/test/fixtures/${name}.json`, import.meta.url), "utf8"));
const GROK = fixture("grok-requests");
const MUSE = fixture("muse-requests");
const SPENT = JSON.stringify({ error: { message: "Budget has been exceeded! Current cost: 1.2, Max budget: 1.0", type: "budget_exceeded" } });
// A spent budget is answered 422, and 400 is kept for other releases: every row runs at both.
const SENTENCE = refusalSentence(gatewayRefusalOf("Budget has been exceeded!"));
const price = (model, u) => (u.input + u.output * 5) / 1e6;
const ANSWER = price("", { input: 1000, output: 100 });
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const WAIT = { call: "wait", args: {} };

/** A run of the fake agent doing `script` behind `program`'s proxy, on a loop that waits on a spent key. `refused(n)`:
 *  whether the gateway refuses its nth request. `bites: false`: the proxy's halt is held back (`bite` sends it), as when
 *  the program's turn ends before it lands. `asked`: whether the starter asked for the refusal field. */
async function runRefusing(t, { program = "grok", script, refused, hold, bites = true, asked = true, atTurnEnd, REFUSED }) {
  let n = 0;
  const grok = program === "grok";
  const origin = await (grok ? fakeAnthropic : fakeResponses)({ step: async () => {
    const nth = ++n;
    await hold?.(nth);
    return refused(nth) ? { refusal: REFUSED } : { text: "done" };
  } });
  t.after(() => origin.close());
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  if (asked) await opened.server.settings.put(gatewayRefusalAskedKey("run-1"), true);
  const dir = scratch();
  const recipe = fakeRecipe(dir, { script }, { billing: { kind: "proxy" } });
  const { countFile: _, ...plain } = recipe;
  let made, halt, port;
  const factory = (grok ? grokProxy : museProxy)({ model: grok ? "grok-4.7" : "muse-spark-1.3", provider: { origin: origin.url, credential: () => "dummy-provider-secret", gateway: "litellm" }, price, log: () => {}, ...(grok ? { caller: async () => undefined } : {}) });
  const proxy = async (drive) => {
    port = drive.models;
    return (made = await factory({ ...drive, tools: ["echo"], halt: (reason) => {
      halt = () => drive.halt(reason);
      if (bites) halt();
    } }));
  };
  let waiting = 0, release;
  const wait = tool("wait", (_args, context) => new Promise((resolve, reject) => {
    waiting += 1;
    release = () => resolve("go on");
    context?.signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
  }));
  const createLoop = createAdapterLoop(() => ({
    adapter: acpAdapter({ recipe: plain, sessionsDir: join(dir, "sessions"), proxy }),
    session: { key: "root", label: "root", system: [], tools: [wait], context: "fresh" },
    input: "go",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    agentId: "agent-1",
    hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
    waitsOnSpentKey: true,
    modelKey: { fresh: async () => {}, everHeld: () => true },
    ...(asked ? { keepsRefusal: true } : {}),
  }));
  let ended = 0;
  const store = observed(opened.runners[0], recorder());
  const journal = store.journal;
  store.journal = (claim) => new Proxy(journal(claim), { get(target, property) {
    const value = Reflect.get(target, property, target);
    if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
    return async (...args) => {
      if (atTurnEnd && JSON.stringify(args).includes(`"${KINDS.turnEnd}"`) && ended++ === 0) await atTurnEnd();
      return value.apply(target, args);
    };
  } });
  const runner = startRunner({ store, createLoop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const post = async (side = false) => {
    const key = grok ? made.env[GROK_PROXY_ENV.key] : made.env.META_API_KEY;
    const url = grok ? `${made.env[GROK_PROXY_ENV.url]}/messages` : `${made.baseUrl}/responses`;
    const headers = grok
      ? Object.fromEntries(Object.entries(GROK.turn.headers).map(([k, v]) => [k, v.replace("<key>", key).replace("<model>", "grok-4.7")]))
      : { ...MUSE.mainFirst.headers, authorization: `Bearer ${key}` };
    let body = grok ? { ...GROK.turn.body, model: "grok-4.7" } : MUSE.mainFirst.body;
    if (side) {
      const { tools: _t, tool_choice: _c, ...step } = body;
      body = { ...step, temperature: 1, max_tokens: 500_000, system: [{ type: "text", text: `${GROK_COMPACTION} You MUST follow the instructions.` }], messages: [{ role: "user", content: [{ type: "text", text: "the transcript" }] }] };
    }
    const answer = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: answer.status, text: await answer.text() };
  };
  const records = async () => {
    const row = await opened.server.runs.get("run-1");
    return journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT).then((read) => read.entries);
  };
  const settled = async (ends = 1) => {
    await until(async () => {
      const row = await opened.server.runs.get("run-1");
      return row.runner === null && row.state !== "running" && row.state !== "queued" && (await records()).filter((r) => r.kind === KINDS.end).length >= ends;
    }, "the run's end", 30_000);
    const all = await records();
    const row = await opened.server.runs.get("run-1");
    return { state: row.state, end: all.filter((r) => r.kind === KINDS.end).at(-1).data, all };
  };
  return {
    origin, opened, post, settled,
    port: () => port,
    release: () => release(),
    bite: () => halt(),
    waiting: (times = 1) => until(() => waiting >= times, "the turn to be in its call", 30_000),
  };
}

const waits = (got) => {
  assert.equal(got.end.state, "stopped", JSON.stringify(got.end));
  assert.equal(got.end.modelKeySpent?.said.split(SENTENCE).length, 2, JSON.stringify(got.end));
  assert.deepEqual(Object.keys(got.end.modelKeySpent).sort(), ["at", "said"]);
};
const completed = (got) => {
  assert.equal(got.end.state, "ended", JSON.stringify(got.end));
  assert.equal(got.end.modelKeySpent, undefined, JSON.stringify(got.end));
};
/** The messages the run was given as a person's, in order: what it asks its agent. */
const asked_of = (got) => got.all.filter((r) => r.kind === KINDS.message && r.data.role === "person").map((r) => r.data.text);
/** What the run's journal booked, request by request, in dollars. */
const booked = (got) => got.all.filter((r) => r.kind === "runner.turn").map((r) => r.data.usd);

for (const status of [400, 422]) {
  const REFUSED = { status, body: SPENT };
  const run = (t, options) => runRefusing(t, { ...options, REFUSED });

  test(`${status}: (a) an answer finished, a helper refused, the turn completed before the halt: the run does not wait`, { timeout: 60_000 }, async (t) => {
    const at = await run(t, { script: [WAIT, { say: "done" }], refused: (n) => n === 2, bites: false });
    await at.waiting();
    assert.equal((await at.post()).status, 200);
    await at.post(true);
    at.release();
    const got = await at.settled();
    completed(got);
    assert.equal(at.origin.requests.length, 2);
    assert.deepEqual(booked(got).filter(Boolean), [ANSWER]);
    assert.deepEqual((await at.opened.server.settings.get(gatewayRefusalKey("run-1")))?.refusal, null);
    // A key reaches a run only with a message, and a host sends one to a run that reads as waiting for its key. This one
    // does not, so nothing is sent and the runner, still polling, asks and books nothing more.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const after = await at.settled();
    completed(after);
    assert.equal(at.origin.requests.length, 2);
    assert.deepEqual(booked(after), booked(got));
  });

  test(`${status}: (b) a request of the turn's under way, a helper refused, then the request's answer: the run waits`, { timeout: 60_000 }, async (t) => {
    let answer;
    const held = new Promise((resolve) => (answer = resolve));
    const at = await run(t, { script: [WAIT, WAIT, { say: "done" }], refused: (n) => n === 2, bites: false, hold: (n) => (n === 1 ? held : undefined) });
    await at.waiting();
    const own = at.post();
    await until(() => at.origin.requests.length === 1, "the turn's request at the gateway", 10_000);
    await at.post(true);
    answer();
    assert.equal((await own).status, 200);
    at.bite();
    const got = await at.settled();
    waits(got);
    assert.equal(at.origin.requests.length, 2);
    assert.deepEqual(booked(got).filter(Boolean), [ANSWER]);
    assert.equal((await at.opened.server.settings.get(gatewayRefusalKey("run-1")))?.refusal?.state, "over");
    // Going on: the run is asked the new message and nothing over again, the helper's refused request is not sent again by
    // the run, and the one request the next turn makes is booked beside the first answer, which stays booked once.
    await at.opened.server.runs.reopen("run-1", { kind: "steer", body: { text: "Go on." } });
    await at.waiting(2);
    assert.equal(at.origin.requests.length, 2);
    assert.equal((await at.post()).status, 200);
    at.release();
    const next = await at.settled(2);
    completed(next);
    assert.deepEqual(asked_of(next), ["go", "Go on."]);
    assert.equal(at.origin.requests.length, 3);
    assert.deepEqual(booked(next).filter(Boolean), [ANSWER, ANSWER]);
  });

  // Muse's proxy sends no helper's request (muse-proxy.ts applyMuse refuses a side call itself), so it has no helper row.
  for (const [name, program, side] of [
    ["(c) a helper refused in the middle of a turn", "grok", true],
    ["(d) the turn's own request refused", "grok", false],
    ["(d) the turn's own request refused", "muse", false],
  ]) {
    test(`${status} ${program}: ${name}: the run waits once, and goes on with a new key`, { timeout: 60_000 }, async (t) => {
      const at = await run(t, { program, script: [WAIT, WAIT, { say: "done" }], refused: (n) => n === 1 });
      await at.waiting();
      await at.post(side);
      const got = await at.settled();
      waits(got);
      assert.equal(at.origin.requests.length, 1);
      assert.deepEqual(booked(got).filter(Boolean), []);
      await at.opened.server.runs.reopen("run-1", { kind: "steer", body: { text: "Go on." } });
      await at.waiting(2);
      assert.equal((await at.post()).status, 200);
      at.release();
      const next = await at.settled(2);
      completed(next);
      assert.equal(at.origin.requests.length, 2);
      assert.deepEqual(booked(next).filter(Boolean), [ANSWER]);
    });
  }

  test(`${status}: (e) the turn's own request refused and the turn written up as completed: the run still waits`, { timeout: 60_000 }, async (t) => {
    const at = await run(t, { script: [WAIT, { say: "done" }], refused: () => true, bites: false });
    await at.waiting();
    await at.post();
    at.release();
    const got = await at.settled();
    waits(got);
    assert.equal(at.origin.requests.length, 1);
  });

  test(`${status}: (f) a helper's refusal told after its turn's end: the next turn does not read as waiting`, { timeout: 60_000 }, async (t) => {
    let told = 0;
    const at = await run(t, {
      script: [WAIT, { say: "done" }, { lastWords: "the agent broke" }], refused: () => false,
      // Told to the loop's own port, as the proxy tells it, while the first turn's end is being written.
      atTurnEnd: async () => {
        at.port().keySpent(SENTENCE, { side: true });
        told += 1;
      },
    });
    await at.waiting();
    assert.equal((await at.post()).status, 200);
    await at.opened.server.command("run-1", { kind: "steer", body: { text: "and on" } });
    at.release();
    const got = await at.settled();
    assert.equal(told, 1, "the refusal was told at the first turn's end");
    assert.equal(got.end.state, "failed", JSON.stringify(got.end));
    assert.equal(got.end.modelKeySpent, undefined, JSON.stringify(got.end));
  });

  test(`${status}: without the refusal field a helper's refusal is its own affair, as before`, { timeout: 60_000 }, async (t) => {
    const at = await run(t, { script: [WAIT, { say: "done" }], refused: (n) => n === 2, asked: false });
    await at.waiting();
    assert.equal((await at.post()).status, 200);
    assert.deepEqual(await at.post(true), { status: REFUSED.status, text: REFUSED.body });
    at.release();
    const got = await at.settled();
    completed(got);
    assert.equal(at.origin.requests.length, 2);
    assert.deepEqual(booked(got).filter(Boolean), [ANSWER]);
  });
}
