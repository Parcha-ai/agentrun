// A machine that stops may signal every process in it: the agent's program ends beside its runner, which only drains. Over
// the real loop, runner and store, on the real Grok Build and Muse Code (AGENTRUN_TEST_GROK names an install,
// AGENTRUN_TEST_MUSE a binary; unset, their rows skip): the run is handed back with its turn open, another runner takes it
// up once, and it ends. Muse holds the stop signals: its turn goes on while its runner drains. No real model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { grokAdapter, grokFacts, museAdapter, museFacts } from "@parcha/agentrun-harness-acp";
import * as cap from "@parcha/agentrun-kernel/kernel/cap";
import { fakeAnthropic } from "../../run-adapters-acp/test/fake-anthropic.mjs";
import { fakeResponses } from "../../run-adapters-acp/test/fake-responses.mjs";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { sendCommand } from "../dist/runner/commands.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { openRequestsOf } from "../dist/runner/metrics.js";
import { startRunner } from "../dist/runner/runner.js";
import { openSqliteStore } from "../dist/store/index.js";
import { STEADY_LEASE, until } from "./runner-support.mjs";

const { AGENTRUN_TEST_GROK: GROK, AGENTRUN_TEST_MUSE: MUSE, PATH } = process.env;
const RATES = { input: 1, output: 5 };
const ours = (body) => body.tools.flatMap((each) => (each.tools ?? []).map((tool) => `${each.name}.${tool.name}`)).find((name) => /note$/.test(name));
const server = (body) => /<mcp_meta_tool_server name="([^"]+)" tools="[^"]*note/.exec(JSON.stringify(body.messages).replaceAll('\\"', '"'))?.[1];
const AGENTS = {
  Grok: {
    installed: GROK, facts: grokFacts, origin: fakeAnthropic, api: "anthropic-messages", isStep: (body) => body.tools !== undefined,
    call: (body) => ({ tool: "CallMcpTool", input: { server: server(body), toolName: "note", description: "Run it", arguments: {} } }),
    adapter: (more) => grokAdapter({ binary: join(GROK, "grok"), runtime: join(GROK, "runtime"), model: "grok-4.7", ...more }),
  },
  Muse: {
    // It is started with the stop signals held (its recipe's holdStops), so its turn goes on while its runner drains.
    holds: true, installed: MUSE, facts: museFacts, origin: fakeResponses, api: "openai-responses", isStep: (body) => body.stream === true,
    call: (body) => ({ call: ours(body), args: {} }),
    adapter: (more) => museAdapter({ binary: MUSE, model: "muse-spark-1.3", ...more }),
  },
};

const status = (pid) => { try { return readFileSync(`/proc/${pid}/status`, "utf8"); } catch { return ""; } };
/** Every process below this one that still runs. */
function below() {
  const all = readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map((name) => [Number(name), status(name)]).filter(([, text]) => /^State:\s+[^ZX\s]/m.test(text)).map(([pid, text]) => [pid, Number(/^PPid:\s+(\d+)/m.exec(text)?.[1])]);
  const found = [process.pid];
  for (let i = 0; i < found.length; i++) found.push(...all.filter(([, parent]) => parent === found[i]).map(([pid]) => pid));
  return found.slice(1);
}
const signalAll = (signal) => { for (const pid of below()) try { process.kill(pid, signal); } catch { /* gone */ } };

for (const [name, agent] of Object.entries(AGENTS)) {
  /** A run whose first turn made a call of ours and now waits on its model, on runner-1; `take()` starts runner-2. */
  const working = async (t, drainMs = 60_000) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-stop-signal-"));
    const seen = { steps: [], calls: 0, held: 0, broken: "", answers: false, dies: false };
    const origin = await agent.origin({ step: (body) => {
      if (!agent.isStep(body)) return { text: "ASIDE" };
      seen.steps.push(JSON.stringify(body));
      if (seen.steps.length === 1) return agent.call(body);
      if (seen.answers) return { text: "ALL_OF_IT" };
      seen.held++;
      return new Promise((resolve) => (seen.answer = () => resolve({ text: "ALL_OF_IT" })));
    } });
    const store = await openSqliteStore({ dataDir: dir, role: "server" });
    const stores = [];
    const runners = [];
    const note = { name: "note", description: "Notes once.", inputSchema: { type: "object", properties: {} }, replay: "never", call: async () => (seen.calls++, { text: "NOTED" }) };
    const createLoop = createAdapterLoop(() => ({
      adapter: agent.adapter({ provider: { origin: origin.url, credential: () => "provider-key-no-agent-holds" }, price: (_model, usage) => (usage.input * RATES.input + usage.output * RATES.output) / 1e6, sessionsDir: join(dir, "sessions"), env: { PATH, LANG: "C.UTF-8" } }),
      facts: agent.facts, record: "loop", input: "FIRST_MESSAGE.", gate: () => "allow", hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      session: { key: "root", label: "root", system: ["Answer."], tools: [note], context: "fresh" },
      cap: { capUsd: 5, park: (refusal, now) => cap.parkOf(refusal, now), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
      runCap: { capUsd: () => 5, modelOf: (id) => ({ id, api: agent.api, price: RATES, outputCeiling: 4_000, reasoning: true }) },
    }));
    const take = async (as) => {
      const held = await openSqliteStore({ dataDir: dir, role: "runner" });
      stores.push(held);
      const runner = startRunner({ store: held, createLoop, name: as, ...STEADY_LEASE, drainMs, pollMs: 20, commandPollMs: 30, onEvent: (event) => { if (event.type === "error") seen.broken += `${event.message}\n`; } });
      runners.push(runner);
      return runner;
    };
    t.after(async () => {
      for (const runner of runners) await runner.close().catch(() => {});
      signalAll("SIGKILL");
      await origin.close();
      for (const each of stores) await each.close().catch(() => {});
      await store.close().catch(() => {});
      execFileSync("chmod", ["-R", "u+rwX", dir]);
      rmSync(dir, { recursive: true, force: true });
    });
    const first = await take("runner-1");
    await store.agents.create({ id: "agent-1", name: "Stopped" }, { id: "rev-1", kind: "agentic", body: {} });
    await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
    const said = (error) => assert.fail(`${error.message}\n${seen.broken}`);
    await until(() => seen.held === 1, "the model asked after our call", 60_000).catch(said);
    const over = () => until(async () => { const row = await store.runs.get("run-1"); return row.runner === null && ["ended", "failed", "stopped"].includes(row.state) && row; }, "the run's end", 60_000).catch(said);
    const attempts = async () => (await store.runAttempts.forRun("run-1")).map((one) => [one.runner, one.cut]);
    const booked = async () => { const { entries } = await journalRecords(stores.at(-1).readJournal("run-1"), BACKGROUND_CONTEXT); return { holds: openRequestsOf(entries), turns: JSON.stringify(entries).split('"kind":"runner.turn"').length - 1 }; };
    return { store, seen, first, take, over, attempts, booked };
  };
  const options = { skip: !agent.installed && `${name} is not installed here`, timeout: 170_000 };

  for (const [when, order] of [["as its runner closes", ["close", "signal"]], ["a moment before its runner's own signal is handled", ["signal", "close"]]]) test(`${name}: every process signalled ${when}, the model being asked: handed back, taken up once by another runner, ended; our call made once, each request booked`, options, async (t) => {
    const { store, seen, first, take, over, attempts, booked } = await working(t, agent.holds ? 3_000 : undefined);
    let closing;
    for (const what of order) {
      if (what === "signal") signalAll("SIGTERM");
      else closing = first.close();
      if (what === "signal" && !closing) await new Promise((resolve) => setTimeout(resolve, 300));
    }
    await closing;
    const row = await store.runs.get("run-1");
    assert.deepEqual([row.state, row.runner], ["running", null], `handed back: ${row.summary}\n${seen.broken}`);
    assert.deepEqual(below(), [], "nothing of it left on the machine that stops");
    seen.answers = true;
    await take("runner-2");
    const ended = await over();
    const { holds, turns } = await booked();
    t.diagnostic(`${ended.state}, ${JSON.stringify(await attempts())}, asked ${seen.steps.length}, booked ${turns}, held ${holds}`);
    assert.equal(ended.state, "ended", ended.summary);
    assert.deepEqual(await attempts(), [["runner-1", "drain"], ["runner-2", null]]);
    assert.deepEqual([seen.calls, seen.steps.length, holds], [1, 3, 0], "our call made once, the cut request asked once more, nothing left held");
  });

  if (agent.holds) test(`${name}: every process signalled as its runner closes, the model answering while the runner drains: that runner ends the run itself`, options, async (t) => {
    const { store, seen, first, attempts } = await working(t);
    const closing = first.close();
    signalAll("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    seen.answer();
    await closing;
    const row = await store.runs.get("run-1");
    assert.equal(row.state, "ended", `${row.summary}\n${seen.broken}`);
    assert.deepEqual([(await attempts()).length, seen.calls, seen.steps.length], [1, 1, 2], "one runner, our call made once, nothing asked again");
    assert.deepEqual(below(), [], "nothing of it left on the machine that stops");
  });
  else test(`${name}: (control) the same end of its program while its runner goes on fails the run, as it did`, options, async (t) => {
    const { seen, over, attempts } = await working(t);
    signalAll("SIGTERM");
    const ended = await over();
    assert.deepEqual([ended.state, (await attempts()).length, seen.calls], ["failed", 1, 1]);
  });

  test(`${name}: a person's stop sent as every process is signalled and its runner closes ends the run stopped, never handed on`, options, async (t) => {
    const { store, seen, first } = await working(t, agent.holds ? 3_000 : undefined);
    await sendCommand(store, "run-1", { kind: "stop" });
    signalAll("SIGTERM");
    await first.close();
    const row = await store.runs.get("run-1");
    assert.equal(row.state, "stopped", `${row.summary}\n${seen.broken}`);
    assert.deepEqual(below(), []);
  });
}
