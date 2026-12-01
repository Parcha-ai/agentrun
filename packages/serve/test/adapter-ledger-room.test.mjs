// A run's paid steps read their room on the run's ledger (RunLedger.paid.room): the room its budgets have for a step,
// by who charges for it and its tool, from the same book its admission is judged on. A node's call reads it beside a hold
// of its own: room is the cap less that hold, a step at the room is admitted and one past it refused.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { fakeSdk } from "@parcha/agentrun-harness-claude/testing";
import { closeOpenSessions, MODEL } from "./conformance-claude-agent.mjs";
import { scriptedOrigin } from "./conformance-pi-adapter.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { resolveHarness } = await import("../dist/runner/adapters/index.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
const INPUT = "Follow the script.";
after(closeOpenSessions);
process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = "1";

test("a run's ledger answers a paid step's room: the cap less what it holds, and an admit at the room fits while one past it is refused", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-ledger-room-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Room" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });

  const said = [];
  let ledger;
  const step = (id, holdUsd) => ({ id, name: "daytona's computer time", holdUsd, basis: "its next stretch", chargedBy: "daytona", tool: "compute", hold: true });
  const node = {
    name: "node",
    description: "A node that reads its room.",
    inputSchema: { type: "object", properties: {} },
    replay: "never",
    call: async () => {
      const paid = ledger.paid;
      said.push(["room", await paid.room({ chargedBy: "daytona", tool: "compute" })]);
      await paid.admit(step("c1", 0.3));
      const room = await paid.room({ chargedBy: "daytona", tool: "compute" });
      said.push(["after a hold", room]);
      said.push(["past it", await paid.admit(step("c2", room + 1e-6)).then(() => "admitted", (error) => error.code ?? String(error))]);
      said.push(["at it", await paid.admit(step("c3", room)).then((answer) => answer.heldUsd, (error) => String(error))]);
      for (const id of ["c1", "c3"]) await paid.settle(id, 0, { givenBack: true });
      return { text: "read" };
    },
  };
  const harness = resolveHarness("claude-agent");
  const loop = createAdapterLoop(async (_claim, run) => {
    ledger = run.ledger;
    return {
      adapter: await harness.adapter(
        { run, model: MODEL, provider: { origin: "https://faux.invalid", credential: () => `not-a-secret-${"x"}` }, price: () => 0, sessionsDir: dir, fetch: scriptedOrigin([], []) },
        { standIn: { command: process.execPath }, sdk: fakeSdk({ mirrorLagMs: 10, script: (text) => (text === INPUT || text.endsWith(`\n\n${INPUT}`) ? "call node {}" : undefined), reply: () => "done" }) },
      ),
      facts: claudeFacts,
      record: harness.record,
      session: { key: "root", label: "root", system: ["Follow the script."], tools: [node], context: "fresh" },
      input: INPUT,
      runCap: { capUsd: () => 1, modelOf: () => ({ id: MODEL, api: "anthropic-messages", price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1000 }) },
      hooks: quiet,
      gate: () => "allow",
    };
  }, { restartLimit: MAX_RESTARTS });
  runner = startRunner({ store, createLoop: loop, name: "runner-a", ...TIMING });
  const deadline = Date.now() + 30_000;
  for (;;) {
    const row = await server.runs.get("run-1");
    if (row.state !== "queued" && row.state !== "running" && row.runner === null) break;
    if (Date.now() > deadline) throw new Error(`the run did not end: ${JSON.stringify(row)}; ${JSON.stringify(said)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const near = (a, b) => typeof a === "number" && Math.abs(a - b) < 1e-9;
  assert.equal(said.length, 4, JSON.stringify(said));
  assert.ok(near(said[0][1], 1), `the whole cap: ${JSON.stringify(said)}`);
  assert.ok(near(said[1][1], 0.7), `the cap less its hold: ${JSON.stringify(said)}`);
  assert.equal(said[2][1], "spend_cap_reached", JSON.stringify(said));
  assert.ok(near(said[3][1], 0.7), `held at its room: ${JSON.stringify(said)}`);
});
