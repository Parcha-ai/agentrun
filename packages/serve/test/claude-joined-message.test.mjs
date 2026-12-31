// On Claude Code, a person's message joins a turn while its call runs, and the turn ends with no answer: the model is asked
// once to go on, and with nothing again the run ends as it is. The scripted CLI stands in: no key, no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { facts } from "@parcha/agentrun-harness-claude/facts";
import { fakeSdk } from "@parcha/agentrun-harness-claude/testing";
import { capRun, quiet, rootEntries } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, MODEL } from "./conformance-claude-agent.mjs";
import { productionCliHarness } from "./production-cli-adapter.mjs";

const { sendCommand } = await import("../dist/runner/commands.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = "1";
after(closeOpenSessions);

for (const [what, then, said] of [["what it says then is the run's answer", "Both.", ["Both."]], ["with nothing again the run ends as it is", "", []]]) {
  test(`claude-agent: a turn that a message joined and that gave no answer is asked once to go on, and ${what}`, { timeout: 90_000 }, async (t) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "claude-joined-"));
    const at = Promise.withResolvers(), go = Promise.withResolvers();
    const took = [];
    const harness = await productionCliHarness("claude-agent", {
      model: MODEL, sessionsDir: dir, env: { ANTHROPIC_API_KEY: `not-a-secret-${"x"}`, ANTHROPIC_BASE_URL: "https://faux.invalid" },
      sdk: fakeSdk({ mirrorLagMs: 10, script: (text) => (text.endsWith("First.") ? "call hold {}" : "call more {}"), reply: ({ name }) => (name === "hold" ? "" : then), onMessage: ({ text }) => took.push(text) }),
    });
    t.after(async () => { await harness.close(); rmSync(dir, { recursive: true, force: true }); });
    const tool = (name, call) => ({ name, description: name, inputSchema: { type: "object", properties: {} }, replay: "safe", call });
    const tools = [tool("hold", async () => { at.resolve(); await go.promise; return { text: "held" }; }), tool("more", async () => ({ text: "ok" }))];
    const specOf = () => () => ({ adapter: harness.adapter, facts, record: harness.record, session: { key: "root", label: "root", system: ["Answer briefly."], tools, context: "fresh" }, input: "First.", hooks: quiet, gate: () => "allow" });
    const during = async (server) => {
      await at.promise;
      const sent = sendCommand(server, "run-1", { kind: "steer", body: { text: "Second." } });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      go.resolve();
      await sent;
    };
    const run = await capRun(t, { specOf, runCap: { capUsd: () => undefined, modelOf: () => undefined }, ms: 60_000, during });
    const asks = (await rootEntries(run.store, KINDS.input)).filter((one) => one.origin?.reason === "continue").length;
    const words = (await rootEntries(run.store, KINDS.message)).filter((one) => one.role === "model").map((one) => one.text).filter((text) => text.trim() && !text.startsWith("Calling "));
    assert.deepEqual([run.row.state, asks, words, took.includes("Second.")], ["ended", 1, said, true], JSON.stringify([run.row, took]));
  });
}
