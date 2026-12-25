// A run of Antigravity at rest at its spend cap names the cap that is enough: a raise to exactly that figure goes on, over
// the real program, loop and store. AGENTRUN_TEST_AGY names the program (unset, the rows skip). No real model.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AGY_MODELS, agyAdapter, agyFacts } from "@parcha/agentrun-harness-acp";
import * as cap from "@parcha/agentrun-kernel/kernel/cap";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { sendCommand } from "../dist/runner/commands.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { openRequestsOf } from "../dist/runner/metrics.js";
import { startRunner } from "../dist/runner/runner.js";
import { queue, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { onPostgres } from "./store-target.mjs";

const { AGENTRUN_TEST_AGY: AGY } = process.env;
const RATES = { input: 40, output: 10 };
/** One step fits this cap; the next one, which carries the whole conversation, does not. */
const CAP_USD = 1.12;
const NAMED = (row) => Number(/Raise the cap to at least \$(\d+\.\d\d)/.exec(row.summary)[1]);

/** A scripted Gemini origin: `step(body)` says `{ text }` or `{ call }`, `tokens()` what each answer says it read. */
async function fakeGemini({ step, tokens }) {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.method !== "POST") return void res.writeHead(404).end();
    const said = step(JSON.parse(raw));
    const parts = [said.call ? { functionCall: { name: said.call, args: { text: "x", toolSummary: "Echo" } } } : { text: said.text }];
    const read = tokens();
    const usageMetadata = { promptTokenCount: read, cachedContentTokenCount: read - 1_000, candidatesTokenCount: 100, totalTokenCount: read + 100 };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata })}\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))) };
}

for (const [what, tooSmall] of [["", []], [", after two that were too small", [1.13, 1.15]]]) test(`a run of Antigravity at rest at its cap goes on after a raise to exactly the cap it names${what}`, { skip: AGY && !onPostgres ? false : "Antigravity is not installed here, or the store has no folder", timeout: 120_000 }, async (t) => {
  let summaries = 0;
  let steps = 0;
  const origin = await fakeGemini({
    tokens: () => (summaries ? 1_000 : 126_000),
    step: (body) => {
      if (/Write a continuation summary/.test(JSON.stringify(body.contents.at(-1)))) return summaries++, { text: "THE_SUMMARY of it all." };
      steps++;
      return summaries ? { text: "ANSWERED" } : { call: body.tools.flatMap((tool) => tool.functionDeclarations ?? []).find(({ name }) => /echo$/.test(name)).name };
    },
  });
  const opened = await stores();
  const { server, runners: [store], file } = opened;
  await queue(server, "run-1");
  const adapter = agyAdapter({
    binary: AGY, model: AGY_MODELS[0], provider: { origin: origin.url, credential: () => "provider-key-no-agent-holds" }, contextWindow: 128_000,
    price: (_model, usage) => (usage.input * RATES.input + usage.output * RATES.output) / 1e6,
    sessionsDir: join(dirname(file), "sessions"), env: { PATH: process.env.PATH, LANG: "C.UTF-8", HOME: join(dirname(file), "home") },
  });
  const echo = { name: "echo", description: "Echo the text back.", inputSchema: { type: "object", properties: { text: { type: "string" } } }, replay: "never", call: async () => ({ text: "r".repeat(5_000) }) };
  const createLoop = createAdapterLoop(() => ({
    adapter, facts: agyFacts, record: "loop", input: "CALL_ECHO FIRST_MESSAGE", gate: () => "allow", hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
    session: { key: "root", label: "root", system: ["Answer."], tools: [echo], context: "fresh" },
    cap: { capUsd: CAP_USD, park: (refusal, now) => cap.parkOf(refusal, now), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
    runCap: { capUsd: () => CAP_USD, modelOf: (id) => ({ id, api: "gemini-generate", price: RATES, outputCeiling: 4_000, reasoning: true }) },
  }));
  const runner = startRunner({ store, createLoop, name: "runner-1", ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 });
  t.after(async () => {
    await runner.close();
    await origin.close();
    await release(opened);
  });
  /** The run as it stands once no runner holds it and its last words are of a cap of `capUsd`, or it is over. */
  const settled = (capUsd) => until(async () => {
    const row = await server.runs.get("run-1");
    return row.runner === null && (["ended", "failed"].includes(row.state) || (row.state === "parked" && row.summary?.includes(`of its $${capUsd.toFixed(2)} cap`))) && row;
  }, `the run at rest at $${capUsd}, or over`, 60_000);
  const entries = async () => (await journalRecords(store.readJournal("run-1"), BACKGROUND_CONTEXT)).entries;
  const raise = async (capUsd) => {
    await sendCommand(server, "run-1", { kind: "raise", body: { capUsd } });
    const row = await settled(capUsd);
    t.diagnostic(`raised to ${capUsd}: ${steps} sent, ${summaries} summaries, ${row.state}: ${row.summary}`);
    return row;
  };

  let rest = await settled(CAP_USD);
  t.diagnostic(`${steps} sent, ${rest.state}: ${rest.summary}`);
  assert.deepEqual([rest.state, steps, summaries], ["parked", 1, 0]);
  for (const capUsd of tooSmall) {
    rest = await raise(capUsd);
    assert.deepEqual([rest.state, steps, summaries], ["parked", 1, 0], "a raise too small sends nothing");
    assert.equal(openRequestsOf(await entries()), 0, "no hold stays");
  }
  // MUTATION: a figure without the lines that taking the run up again adds rests once more here, at a slightly higher one.
  const ended = await raise(NAMED(rest));
  assert.equal(ended.state, "ended", ended.summary);
  const journal = JSON.stringify(await entries());
  assert.match(journal, /ANSWERED/);
  assert.equal(journal.split('"kind":"runner.turn"').length - 1, steps + summaries, "each request is booked once");
});
