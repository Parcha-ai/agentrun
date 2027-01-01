// A run of Grok Build or Muse Code whose turn its model did not answer, over the real loop and store. At its cap the run
// waits for a raise in the cap's own words, whatever the program says of the request it was refused, and goes on after the
// raise; with its tries used up it fails in ours, and a message that waited is answered. AGENTRUN_TEST_GROK names a
// Grok Build install and AGENTRUN_TEST_MUSE Muse Code's binary (unset, their rows skip). No real model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { grokAdapter, grokFacts, museAdapter, museFacts } from "@parcha/agentrun-harness-acp";
import * as cap from "@parcha/agentrun-kernel/kernel/cap";
import { fakeAnthropic } from "../../run-adapters-acp/test/fake-anthropic.mjs";
import { defaultStep as callOnResponses, fakeResponses } from "../../run-adapters-acp/test/fake-responses.mjs";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { openRequestsOf } from "../dist/runner/metrics.js";
import { startRunner } from "../dist/runner/runner.js";
import { sendCommand } from "../dist/runner/commands.js";
import { openSqliteStore } from "../dist/store/index.js";
import { timelineOf } from "../dist/timeline/index.js";
import { rootEntries } from "./adapter-pi-cap-support.mjs";
import { runsOfLoops, STEADY_LEASE, until } from "./runner-support.mjs";

const { AGENTRUN_TEST_GROK: GROK, AGENTRUN_TEST_MUSE: MUSE } = process.env;
const echo = { name: "echo", description: "Echo the text back.", inputSchema: { type: "object", properties: { text: { type: "string" } } }, replay: "never", call: async () => ({ text: "ECHOED" }) };
/** The call of our tool as Grok's model makes one, on the server Grok names to it. */
const callOnGrok = (body) => ({ tool: "CallMcpTool", input: { server: /<mcp_meta_tool_server name="([^"]+)" tools="[^"]*echo/.exec(JSON.stringify(body.messages).replaceAll('\\"', '"'))[1], toolName: "echo", description: "Echo", arguments: { text: "x" } } });
/** What fills the $1 cap: a first step answered whole at $0.99 of output, then the next step; or a first step whose
 *  answers break off, each paid by its input at the agent's `dear` price, until its own next try fits no more. No window is full. */
const FILLED = {
  "a step": { rates: { input: 3, output: 15 }, first: (agent, body) => agent.call(body), after: 1 },
  "the next try of a step whose answers broke off": { first: (agent) => agent.half },
};
const AGENTS = {
  Grok: {
    installed: GROK, binary: GROK && join(GROK, "grok"), facts: grokFacts, origin: fakeAnthropic, call: callOnGrok, api: "anthropic-messages", isStep: (body) => body.tools !== undefined,
    usage: { input_tokens: 1_000, output_tokens: 66_000 },
    half: { events: [
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "HALF" } },
    ], cut: true },
    silent: { events: [
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "HALF" } },
    ], open: new Promise(() => {}) },
    dear: 40,
    oneTry: 0.04,
    adapter: (more) => grokAdapter({ binary: join(GROK, "grok"), runtime: join(GROK, "runtime"), model: "grok-4.7", ...more }),
  },
  Muse: {
    installed: MUSE, binary: MUSE, facts: museFacts, origin: fakeResponses, call: callOnResponses, api: "openai-responses", isStep: (body) => body.stream === true,
    usage: { input_tokens: 1_000, output_tokens: 66_000, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
    half: { text: "HALF", broken: true },
    silent: { text: "HALF", silent: true },
    dear: 8,
    oneTry: 0.15,
    adapter: (more) => museAdapter({ binary: MUSE, model: "muse-spark-1.3", ...more }),
  },
};

/** Runs "run-1", "run-2"… of `agent` under a cap of `capUsd` dollars at `rates`, its model answering each step with `step(body)`. */
async function serverOf(t, agent, { rates, capUsd, step, within = 60_000 }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-cap-words-"));
  const steps = [];
  const logs = [];
  const costOf = (_model, usage) => (usage.input * rates.input + usage.output * rates.output) / 1e6;
  const origin = await agent.origin({ usage: agent.usage, step: (body) => (agent.isStep(body) ? (steps.push(JSON.stringify(body)), step(body, steps.length)) : { text: "ASIDE" }) });
  const clock = { skewMs: 0 };
  const now = () => Date.now() + clock.skewMs;
  const server = await openSqliteStore({ dataDir: dir, role: "server", now });
  const store = await openSqliteStore({ dataDir: dir, role: "runner", now });
  const runners = [];
  const runs = runsOfLoops();
  // The loops the runner at work has made, and those of the runners lost: stopped at the end, as a process's death would.
  let made = [];
  const dead = [];
  t.after(async () => {
    await Promise.all(runners.map((runner) => runner.close().catch(() => {})));
    await origin.close();
    await Promise.all(dead.map((loop) => loop.stop({ kind: "shutdown" }).catch(() => {})));
    try {
      await runs.ended();
    } finally {
      await store.close().catch(() => {});
      await server.close().catch(() => {});
      // A lost runner leaves its work folder sealed.
      execFileSync("chmod", ["-R", "u+rwX", dir]);
      // Its program may still write there for a moment.
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
  await server.agents.create({ id: "agent-1", name: "Cap" }, { id: "rev-1", kind: "agentic", body: {} });
  const start = (id) => server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" });
  await start("run-1");
  // Each runner has a folder of its own, as on two computers.
  const adapterOf = (n) => agent.adapter({ provider: { origin: origin.url, credential: () => "provider-key-no-agent-holds" }, price: costOf, sessionsDir: join(dir, `sessions-${n}`), env: { PATH: process.env.PATH, LANG: "C.UTF-8" }, log: (message, fields) => void logs.push({ message, ...fields }) });
  const loopOf = (adapter) => createAdapterLoop(() => ({
    adapter, facts: agent.facts, record: "loop", input: "CALL_ECHO FIRST_MESSAGE", gate: () => "allow", hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
    session: { key: "root", label: "root", system: ["Answer."], tools: [echo], context: "fresh" },
    cap: { capUsd, park: (refusal, now) => cap.parkOf(refusal, now), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
    runCap: { capUsd: () => capUsd, modelOf: (id) => ({ id, api: agent.api, price: rates, outputCeiling: 4_000, reasoning: true }) },
  }));
  const tracked = (createLoop) => (deps) => {
    const loop = createLoop(deps);
    made.push(loop);
    return loop;
  };
  const run = () => runners.push(startRunner({ store, createLoop: runs.of(tracked(loopOf(adapterOf(runners.length + 1)))), name: `runner-${runners.length + 1}`, ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 }));
  run();
  /** The run's runner is lost, its lease over at once, and another takes the run. */
  const lose = () => {
    runners.at(-1).kill();
    dead.push(...made);
    made = [];
    clock.skewMs += STEADY_LEASE.leaseMs * 2;
    run();
  };
  const settled = (what, holds, id = "run-1") => until(async () => {
    const row = await server.runs.get(id);
    return row.runner === null && holds(row) && row;
  }, what, within);
  const entries = async (id = "run-1") => (await journalRecords(store.readJournal(id), BACKGROUND_CONTEXT)).entries;
  const journal = async (id) => JSON.stringify(await entries(id));
  /** What the person reads of a run that stands as `row`. */
  const page = async (row) => JSON.stringify([row, timelineOf(await rootEntries(store), { settled: true })]);
  return { dir, logs, server, steps, start, settled, entries, journal, page, lose };
}
/** The processes of `binary` started with `mark` in their environment. */
const processesOf = (binary, mark) => readdirSync("/proc").filter((pid) => {
  try {
    return /^\d+$/.test(pid) && readlinkSync(`/proc/${pid}/exe`) === binary && readFileSync(`/proc/${pid}/environ`, "utf8").includes(mark);
  } catch {
    return false;
  }
});
/** The programs' own words for a request that got no answer, and promises a run that failed does not keep. */
const NEVER_SHOWN = /Internal error|session\/prompt|API error|PROVIDER_WORDS|[Ss]end a message|Nothing is lost/;

for (const [name, agent] of Object.entries(AGENTS)) {
  const row = (title, fn, { skip = false, timeout = 120_000 } = {}) => test(`${name}: ${title}`, { skip: agent.installed ? skip : `${name} is not installed here`, timeout }, fn);

  for (const [what, { rates = { input: agent.dear, output: 0.01 }, first, after }] of Object.entries(FILLED)) row(`${what} the cap has no room for parks the run in the cap's words, nothing more sent, and a raise answers it`, async (t) => {
    let raised = false;
    const { server, steps, settled, journal, page } = await serverOf(t, agent, { rates, capUsd: 1, step: (body, n) => (n === after || (!after && !raised) ? first(agent, body) : { text: "ANSWERED" }) });
    const parked = await settled("the run parked", ({ state }) => state === "parked");
    const tries = steps.length;
    t.diagnostic(`${tries} sent, ${parked.state}: ${parked.summary}`);
    assert.match(parked.summary, /cap/i);
    assert.match(parked.summary, /raise/i);
    if (after) assert.equal(tries, after, "the refused step reached no provider");
    else assert.ok(tries >= 1 && tries < 5, "the cap refused a try, not the bound on tries");
    assert.doesNotMatch(await page(parked), NEVER_SHOWN);

    raised = true;
    await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 50 } });
    await settled("the turn answered after the raise", ({ state }) => state !== "parked" && steps.length > tries);
    assert.ok(steps.at(-1).includes("FIRST_MESSAGE"));
    assert.match(await journal(), /ANSWERED/);
  });

  const CHEAP = { input: 0.01, output: 0.01 };
  row("a step that breaks off each time fails the run in our words, and a new run of the same agent answers", async (t) => {
    let mended = false;
    const { steps, start, settled, journal, page } = await serverOf(t, agent, { rates: CHEAP, capUsd: 5, step: () => (mended ? { text: "ANSWERED" } : agent.half) });
    const ended = await settled("the run over", ({ state }) => state === "failed");
    t.diagnostic(`${steps.length} sent: ${ended.summary}`);
    assert.ok(steps.length <= 5);
    assert.match(ended.summary, /^MODEL_NOT_ANSWERING: .*Try again in a few minutes$/);
    assert.match(await journal(), /"cause":"model_not_answering"/);
    assert.doesNotMatch(await page(ended), NEVER_SHOWN);
    mended = true;
    await start("run-2");
    await settled("the new run's end", ({ state }) => state === "ended", "run-2");
    assert.match(await journal("run-2"), /ANSWERED/);
  });

  row("a program that ends right after its start, before any request, fails the run saying so, with nothing sent, booked or held", async (t) => {
    const { dir, logs, steps, settled, entries, journal } = await serverOf(t, agent, { rates: CHEAP, capUsd: 5, step: () => ({ text: "ANSWERED" }) });
    const ended = new Set();
    const watch = setInterval(() => {
      for (const pid of processesOf(agent.binary, dir)) {
        ended.add(pid);
        try {
          process.kill(Number(pid), "SIGKILL");
        } catch {}
      }
    }, 5);
    t.after(() => clearInterval(watch));
    const over = await settled("the run over", ({ state }) => ["failed", "ended", "parked"].includes(state));
    const figures = await booked(journal);
    t.diagnostic(`${ended.size} started, ${steps.length} sent, booked ${JSON.stringify(figures)}, ${openRequestsOf(await entries())} held, the run's cost ${over.costUsd}, ${over.state}: ${over.summary}`);
    assert.equal(over.state, "failed");
    assert.match(over.summary, /^(Grok Build|Muse Code) stopped by itself before it could start\. Nothing was sent to the model\. Try again\.?$/);
    assert.equal(ended.size, 1, "started once");
    assert.deepEqual([steps.length, figures, openRequestsOf(await entries())], [0, [], 0]);
    assert.deepEqual(logs.filter(({ message }) => /ended by itself/.test(message)).map(({ status }) => status), ["signal SIGKILL"], "the log has how it ended");
  });

  row("a message that waited while a step kept breaking off is answered, once", async (t) => {
    let sent;
    const { server, steps, settled, journal, page } = await serverOf(t, agent, { rates: CHEAP, capUsd: 5, step: (body, n) => {
      if (n === 1) sent = sendCommand(server, "run-1", { kind: "steer", body: { text: "WAITING_MESSAGE", message_id: "m1" } });
      return JSON.stringify(body).includes("WAITING_MESSAGE") ? { text: "ANSWERED" } : agent.half;
    } });
    const ended = await settled("the run over", ({ state }) => ["ended", "failed"].includes(state));
    t.diagnostic(`${steps.length} sent, ${ended.state}: ${ended.summary}; the message: ${JSON.stringify(await sent)}`);
    assert.equal(ended.state, "ended");
    assert.equal(steps.at(-1).split("WAITING_MESSAGE").length - 1, 1, "sent once");
    assert.match(await journal(), /ANSWERED/);
    assert.doesNotMatch(await page(ended), NEVER_SHOWN);
  });

  // A person's Stop while the step is tried again: in a try that is open, and in the wait between two that were refused.
  for (const [where, answer] of [
    ["in an open try after one that broke off", (n) => (n === 1 ? agent.half : agent.silent)],
    ["between tries that were refused", () => ({ refused: { status: 503, error: { type: "api_error", message: "PROVIDER_WORDS" } } })],
  ]) row(`a Stop ${where} sends nothing more, and each request is booked once`, async (t) => {
    const { server, steps, settled, journal, page } = await serverOf(t, agent, { rates: { input: 1, output: 5 }, capUsd: 5, step: (_body, n) => answer(n) });
    await until(async () => steps.length >= 2, "the second try", 60_000);
    await delay(300);
    await sendCommand(server, "run-1", { kind: "stop", body: {} });
    const ended = await settled("the run over", ({ state }) => ["stopped", "failed", "ended", "parked"].includes(state));
    const sent = steps.length;
    // Longer than either program waits before its third try.
    await delay(15_000);
    const figures = await booked(journal);
    t.diagnostic(`${sent} sent, booked ${JSON.stringify(figures)}, the run's cost ${ended.costUsd}, ${ended.state}: ${ended.summary}`);
    assert.equal(ended.state, "stopped");
    assert.equal(steps.length, sent, "nothing sent after the Stop was confirmed");
    assert.equal(figures.length, sent, "each request is booked once");
    assert.doesNotMatch(await page(ended), NEVER_SHOWN);
  });

  // In the time it takes in the product: the program's own patience with a silent model decides who gives up first.
  const SILENT = { skip: process.env.AGENTRUN_TEST_SILENT === "1" ? false : "AGENTRUN_TEST_SILENT=1 runs it: it takes the minutes the product waits", timeout: 1_500_000 };
  const SAID_SILENT = /^(the model sent nothing for \d+ s, so the request was stopped|MODEL_NOT_ANSWERING: .*)\. Try again in a few minutes$/;
  /** What the run's record books each request at, and by which rule: its own cost, else the figure booked for it. */
  const booked = async (journal, id) => [...(await journal(id)).matchAll(/"kind":"runner\.turn","data":(\{.*?\}),"id"/g)].map((m) => JSON.parse(m[1])).map(({ usd, bookedUsd, rule }) => ({ usd: bookedUsd ?? usd, rule: rule ?? "answered" }));
  // A try under way as the runner is lost: the turn's count goes on with the next runner, but for a turn's first try.
  for (const [lostAt, most] of [[[3], 5], [[1], 6], [[1, 2], 7]]) row(`a step that breaks off each time, its runner lost during request ${lostAt.join(" and ")}${lostAt.length > 1 ? " (its first try, twice)" : ""}, asks ${most} times at most, each booked once, and no hold stays`, async (t) => {
    const { steps, settled, entries, journal, page, lose } = await serverOf(t, agent, { rates: { input: 1, output: 5 }, capUsd: 5, within: 150_000, step: (_body, n) => (lostAt.includes(n) ? agent.silent : agent.half) });
    for (const at of lostAt) {
      await until(() => steps.length >= at, `request ${at}`, 60_000);
      await delay(500);
      lose();
    }
    const ended = await settled("the run over", ({ state }) => ["failed", "ended", "parked", "stopped"].includes(state));
    const figures = await booked(journal);
    const total = figures.reduce((sum, { usd }) => sum + usd, 0);
    t.diagnostic(`${steps.length} sent, ${figures.filter(({ usd }) => usd > 0).length} paid, booked ${JSON.stringify(figures)}, ${total} in all, the run's cost ${ended.costUsd}, ${ended.state}: ${ended.summary}`);
    assert.equal(ended.state, "failed");
    assert.match(ended.summary, /^MODEL_NOT_ANSWERING: .*Try again in a few minutes$/);
    assert.ok(steps.length > lostAt.length && steps.length <= most, `${steps.length} sent`);
    assert.equal(figures.length, steps.length, "each request is booked once");
    assert.ok(figures.every(({ usd }) => usd > 0) && total <= 5, JSON.stringify(figures));
    assert.equal(openRequestsOf(await entries()), 0, "no hold stays");
    assert.doesNotMatch(await page(ended), NEVER_SHOWN);
  }, { timeout: 200_000 });
  row("a model that goes silent fails the run in our words under its cap, each request booked, and a new run of the same agent answers", async (t) => {
    let mended = false;
    const { server, steps, start, settled, journal, page } = await serverOf(t, agent, { rates: { input: 1, output: 5 }, capUsd: 5, within: 1_400_000, step: () => (mended ? { text: "ANSWERED" } : agent.silent) });
    const ended = await settled("the run over", ({ state }) => ["failed", "ended", "parked"].includes(state));
    const figures = await booked(journal);
    t.diagnostic(`${steps.length} sent, booked ${JSON.stringify(figures)}, the run's cost ${ended.costUsd}: ${ended.summary}`);
    assert.equal(ended.state, "failed");
    assert.match(ended.summary, SAID_SILENT);
    assert.ok(steps.length <= 5);
    // Every try is booked at a figure, our own stop at its whole hold, and the run ends in these words, not the cap's.
    assert.equal(figures.length, steps.length);
    assert.ok(figures.every(({ usd }) => usd > 0), JSON.stringify(figures));
    assert.ok(figures.reduce((sum, { usd }) => sum + usd, 0) <= 5);
    assert.doesNotMatch(await page(ended), NEVER_SHOWN);
    mended = true;
    await start("run-2");
    await settled("the new run's end", ({ state }) => state === "ended", "run-2");
    assert.match(await journal("run-2"), /ANSWERED/);
    assert.equal((await server.runs.get("run-1")).costUsd, ended.costUsd, "nothing booked after its end");
  }, SILENT);
  row("a model that goes silent under a cap with room for one try is never booked past the cap", async (t) => {
    const { steps, settled, journal, page } = await serverOf(t, agent, { rates: { input: 1, output: 5 }, capUsd: agent.oneTry, within: 1_400_000, step: () => agent.silent });
    const ended = await settled("the run over", ({ state }) => ["failed", "ended", "parked"].includes(state));
    const figures = await booked(journal);
    t.diagnostic(`cap ${agent.oneTry}: ${steps.length} sent, booked ${JSON.stringify(figures)}, ${ended.state}: ${ended.summary}`);
    assert.equal(steps.length, 1, "the cap has no room for a second try");
    assert.ok(figures.every(({ usd }) => usd !== null) && figures.reduce((sum, { usd }) => sum + usd, 0) <= agent.oneTry, JSON.stringify(figures));
    // Our own stop of a silent model ends the turn; a program that asks again itself is refused by the cap, in its words.
    if (ended.state === "parked") assert.match(ended.summary, /cap.*raise/is);
    else assert.match(ended.summary, SAID_SILENT);
    assert.doesNotMatch(await page(ended), NEVER_SHOWN);
  }, SILENT);
  for (const status of [429, 503]) row(`a model that refuses every try (${status}) fails the run in our words, each try booked at nothing, and a new run of the same agent answers`, async (t) => {
    let mended = false;
    const from = Date.now();
    const { steps, start, settled, journal, page } = await serverOf(t, agent, { rates: { input: 1, output: 5 }, capUsd: 5, within: 1_400_000, step: () => (mended ? { text: "ANSWERED" } : { refused: { status, error: { type: "api_error", message: "PROVIDER_WORDS" } } }) });
    const ended = await settled("the run over", ({ state }) => ["failed", "ended", "parked"].includes(state));
    const figures = await booked(journal);
    t.diagnostic(`${steps.length} sent in ${Math.round((Date.now() - from) / 1000)} s, booked ${[...new Set(figures.map((each) => JSON.stringify(each)))]}, the run's cost ${ended.costUsd}: ${ended.summary}`);
    assert.equal(ended.state, "failed");
    assert.match(ended.summary, /Try again in a few minutes$/);
    assert.equal(figures.length, steps.length);
    assert.ok(figures.every(({ usd, rule }) => usd === 0 && rule === "nothing:status"), JSON.stringify(figures));
    assert.equal(ended.costUsd ?? 0, 0);
    assert.doesNotMatch(await page(ended), NEVER_SHOWN);
    mended = true;
    await start("run-2");
    await settled("the new run's end", ({ state }) => state === "ended", "run-2");
  }, SILENT);
  row("a message that waited while the model was silent is answered, once", async (t) => {
    let sent;
    const { server, steps, settled, journal, page } = await serverOf(t, agent, { rates: { input: 1, output: 5 }, capUsd: 5, within: 1_400_000, step: (body, n) => {
      if (n === 1) sent = sendCommand(server, "run-1", { kind: "steer", body: { text: "WAITING_MESSAGE", message_id: "m1" } });
      return JSON.stringify(body).includes("WAITING_MESSAGE") ? { text: "ANSWERED" } : agent.silent;
    } });
    const ended = await settled("the run over", ({ state }) => ["ended", "failed", "parked"].includes(state));
    t.diagnostic(`${steps.length} sent, booked ${JSON.stringify(await booked(journal))}, ${ended.state}: ${ended.summary}`);
    await sent;
    assert.equal(ended.state, "ended");
    assert.equal(steps.at(-1).split("WAITING_MESSAGE").length - 1, 1, "sent once");
    assert.match(await journal(), /ANSWERED/);
    assert.doesNotMatch(await page(ended), NEVER_SHOWN);
  }, SILENT);
}
