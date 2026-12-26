// A run of Grok Build or Muse Code that is stopped during our tool's call while the last copy of its session does not
// reach the log, over the real loop and store: its next message starts a new session with the conversation so far, as the
// run's records hold it. AGENTRUN_TEST_GROK names a Grok Build install and AGENTRUN_TEST_MUSE Muse Code's binary (unset,
// their rows skip). No real model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { grokAdapter, grokFacts, museAdapter, museFacts, SESSION_COPY_BEHIND } from "@parcha/agentrun-harness-acp";
import * as cap from "@parcha/agentrun-kernel/kernel/cap";
import { fakeAnthropic } from "../../run-adapters-acp/test/fake-anthropic.mjs";
import { fakeResponses } from "../../run-adapters-acp/test/fake-responses.mjs";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { sendCommand } from "../dist/runner/commands.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { openRequestsOf } from "../dist/runner/metrics.js";
import { secretRedactor } from "../dist/runner/redact.js";
import { startRunner } from "../dist/runner/runner.js";
import { openSqliteStore } from "../dist/store/index.js";
import { timelineOf } from "../dist/timeline/index.js";
import { rootEntries } from "./adapter-pi-cap-support.mjs";
import { STEADY_LEASE, until } from "./runner-support.mjs";

const { AGENTRUN_TEST_GROK: GROK, AGENTRUN_TEST_MUSE: MUSE, PATH } = process.env;
const RATES = { input: 1, output: 5 };
/** A value the run holds: cut from its records, and so from a conversation told out of them. */
const HELD = "held-value-4f1c9a7e2b";
const ours = (body) => body.tools.flatMap((each) => (each.tools ?? []).map((tool) => `${each.name}.${tool.name}`)).find((name) => /slow$/.test(name));
const server = (body) => /<mcp_meta_tool_server name="([^"]+)" tools="[^"]*slow/.exec(JSON.stringify(body.messages).replaceAll('\\"', '"'))?.[1];
const AGENTS = {
  Grok: {
    installed: GROK, facts: grokFacts, origin: fakeAnthropic, api: "anthropic-messages", isStep: (body) => body.tools !== undefined,
    usage: { input_tokens: 1_000, output_tokens: 100 },
    call: (body) => ({ tool: "CallMcpTool", input: { server: server(body), toolName: "slow", description: "Run it", arguments: {} } }),
    adapter: (more) => grokAdapter({ binary: join(GROK, "grok"), runtime: join(GROK, "runtime"), model: "grok-4.7", ...more }),
  },
  Muse: {
    installed: MUSE, facts: museFacts, origin: fakeResponses, api: "openai-responses", isStep: (body) => body.stream === true,
    usage: { input_tokens: 1_000, output_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
    call: (body) => ({ call: ours(body), args: {} }),
    adapter: (more) => museAdapter({ binary: MUSE, model: "muse-spark-1.3", ...more }),
  },
};
/** `adapter`, its session's records of the agent's own store refused while `away.on`. */
const losing = (adapter, away) => new Proxy(adapter, { get: (of, key) => key !== "open" ? of[key] : (spec, io) => of.open(spec, { ...io, writer: new Proxy(io.writer, { get: (writer, name) => name !== "append" ? writer[name] : async (records) => {
  if (away.on && JSON.stringify(records).includes("acp.state")) throw new Error("the store is away");
  return writer.append(records);
} }) }) });

for (const [name, agent] of Object.entries(AGENTS))
  for (const waiting of ["", ", with a message waiting at the stop,", ", with a message for that turn alone refused at the stop,"]) test(`${name}: a stopped run whose last copy was lost${waiting} goes on in a new session told the conversation so far, and says so`, { skip: agent.installed ? false : `${name} is not installed here`, timeout: 100_000 }, async (t) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-stopped-copy-"));
    const steps = [];
    let calls = 0;
    let broken = "";
    const origin = await agent.origin({ usage: agent.usage, step: (body) => (agent.isStep(body) ? (steps.push(JSON.stringify(body)), steps.length === 1 ? agent.call(body) : { text: `ANSWER_${steps.length}` }) : { text: "ASIDE" }) });
    const store = await openSqliteStore({ dataDir: dir, role: "server" });
    const held = await openSqliteStore({ dataDir: dir, role: "runner" });
    const away = { on: false };
    const slow = { name: "slow", description: "Never reports an end.", inputSchema: { type: "object", properties: {} }, replay: "never", call: () => (calls++, new Promise(() => {})) };
    let opened = 0;
    const createLoop = createAdapterLoop(() => ({
      adapter: losing(agent.adapter({ provider: { origin: origin.url, credential: () => "provider-key-no-agent-holds" }, price: (_model, usage) => (usage.input * RATES.input + usage.output * RATES.output) / 1e6, sessionsDir: join(dir, `sessions-${++opened}`), env: { PATH, LANG: "C.UTF-8" } }), away),
      facts: agent.facts, record: "loop", input: `FIRST_MESSAGE. The word is PELICAN, the value ${HELD}.`, gate: () => "allow", hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      session: { key: "root", label: "root", system: ["Answer."], tools: [slow], context: "fresh" },
      cap: { capUsd: 5, park: (refusal, now) => cap.parkOf(refusal, now), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
      runCap: { capUsd: () => 5, modelOf: (id) => ({ id, api: agent.api, price: RATES, outputCeiling: 4_000, reasoning: true }) },
    }));
    const runner = startRunner({ store: held, createLoop, name: "runner-1", redact: secretRedactor([HELD]), ...STEADY_LEASE, pollMs: 20, commandPollMs: 30, onEvent: (event) => { if (event.type === "error") broken += `${event.message}\n`; } });
    t.after(async () => {
      await runner.close().catch(() => {});
      await origin.close();
      await held.close().catch(() => {});
      await store.close().catch(() => {});
      execFileSync("chmod", ["-R", "u+rwX", dir]);
      rmSync(dir, { recursive: true, force: true });
    });
    await store.agents.create({ id: "agent-1", name: "Stopped" }, { id: "rev-1", kind: "agentic", body: {} });
    await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
    const settled = (what, holds) => until(async () => {
      const row = await store.runs.get("run-1");
      return row.runner === null && holds(row) && row;
    }, what, 60_000).catch((error) => assert.fail(`${error.message}\n${broken}`));
    await until(() => calls === 1, "the call", 40_000).catch((error) => assert.fail(`${error.message}\n${broken}`));
    // A message for the turn it was sent into alone (`reopens: false`) is refused at the stop; any other runs as the next.
    const alone = waiting.includes("alone");
    const sent = waiting && (await sendCommand(store, "run-1", { kind: "steer", body: { text: "WAITING_MESSAGE", ...(alone ? { reopens: false } : {}) } }));
    const row = async () => (await store.commands("run-1", sent.id - 1)).find(({ id }) => id === sent.id);
    away.on = true;
    const before = steps.length;
    await sendCommand(store, "run-1", { kind: "stop" });
    // The store is back once the stop is through: the message that waited is taken as the next, or the run is at rest.
    if (sent && !alone) await until(async () => (await row())?.takenAt, "the message taken", 45_000);
    else await settled("the run stopped", ({ state }) => state === "stopped");
    away.on = false;
    if (alone) assert.match((await row()).refused, /./, "the message is refused");
    const asks = sent && !alone ? "WAITING_MESSAGE" : "What was the word?";
    if (!sent || alone) await store.runs.reopen("run-1", { kind: "steer", body: { text: asks } });
    const ended = await settled("the next turn over", ({ state }) => state === "ended" || state === "failed");
    const { entries } = await journalRecords(held.readJournal("run-1"), BACKGROUND_CONTEXT);
    const booked = [...JSON.stringify(entries).matchAll(/"kind":"runner\.turn","data":(\{.*?\}),"id"/g)].map((m) => JSON.parse(m[1])).map(({ usd, bookedUsd }) => bookedUsd ?? usd);
    const page = JSON.stringify(timelineOf(await rootEntries(held), { settled: true }));
    const next = steps.slice(before);
    const holds = openRequestsOf(entries);
    const count = (text, what) => text.split(what).length - 1;
    t.diagnostic(`${name}${waiting}: ${ended.state}: ${ended.summary}; sent ${before} + ${next.length}, booked ${JSON.stringify(booked)}, ${holds} holds`);
    assert.equal(ended.state, "ended", ended.summary);
    assert.equal(next.length, 1);
    assert.equal(count(next[0], "PELICAN"), 1, "the first message, once");
    assert.equal(count(next[0], asks), 1, "the next message, once");
    if (alone) assert.equal(count(next[0], "WAITING_MESSAGE"), 0, "a message refused at the stop is not told as asked");
    assert.equal(count(next[0], HELD), 0, "a value cut from the records stays cut");
    assert.match(next[0], /slow\(.*may have taken effect/, "the stopped call's end is unknown");
    assert.equal(calls, 1, "the stopped call never ran again");
    assert.equal(count(page, SESSION_COPY_BEHIND), 1, "the person is told, once");
    assert.equal(booked.length, steps.length, "each request booked once");
    assert.equal(holds, 0);
  });
