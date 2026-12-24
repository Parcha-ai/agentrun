// A person's answer to a question the run parked on is sent by the CLI loop's reopen path, marked first (cli-record.ts sending)
// and taken only with the record's message entry. A runner lost between the two leaves the mark and the row untaken: the next
// claim sends the answer again, once, says so (MESSAGE_SENT_AGAIN), and the row's waiting summary is cleared. claude-agent and
// codex on the faux harness (as runner-ask-person-harnesses.test.mjs), a store whose journal loses the take once.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import * as claude from "./conformance-claude-agent.mjs";
import * as codex from "./conformance-codex.mjs";

const { openSqliteStore, Fenced } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
after(claude.closeOpenSessions);
after(codex.closeOpenSessions);

const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const RUN = "run-1";
const QUESTION = "Which region should I pick?";
const ANSWER = "us-west-2";
const WAITING = "Waiting for your reply";
const fake = (name) => `not-a-secret-${name}`;
const HARNESSES = {
  "claude-agent": { model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, env: (url) => ({ ANTHROPIC_API_KEY: fake("anthropic"), ANTHROPIC_BASE_URL: url }) },
  codex: { model: { provider: "openai", modelId: "gpt-6.1-sol" }, env: (url) => ({ AGENT_MODEL_BASE_URL: `${url}/v1`, AGENT_MODEL: "gpt-6.1-sol", AGENT_MODEL_API_KEY: fake("gateway"), AGENT_MODEL_PRICE: "1,2,0.5" }) },
};
const until = async (done, what, ms = 60_000) => {
  for (const end = Date.now() + ms; ; await new Promise((resolve) => setTimeout(resolve, 25))) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
  }
};

for (const harness of Object.keys(HARNESSES)) {
  test(`${harness}: an answer whose send was marked and whose take was lost with the runner is sent again, once, said, and its waiting summary cleared`, { timeout: 180_000 }, async (t) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "answer-lost-send-"));
    const server = await openSqliteStore({ dataDir: dir, role: "server" });
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    const gw = await startFauxGateway({ call: () => undefined, text: "done" });
    let runner;
    t.after(async () => {
      await runner?.close().catch(() => {});
      await gw.close();
      await store.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    });
    const { model, env } = HARNESSES[harness];
    await server.agents.create({ id: "agent-1", name: "Asks" }, { id: "rev-1", kind: "agentic", body: { instructions: `Ask the person: ${QUESTION}`, tools: ["ask_person"], harness } });
    const launch = { input: { content: "Pick a region." }, title: "t", place: { mode: "runner" }, model, harness };
    await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });
    await server.flush?.();
    const state = { losing: false, lost: 0 };
    const wrap = (claim) => new Proxy(store.journal(claim), { get(target, key) {
      if (key !== "commit") return typeof target[key] === "function" ? target[key].bind(target) : target[key];
      return async (batches, ...rest) => {
        if (state.losing && batches.some((batch) => batch.some((write) => write.type === "entry" && write.value.kind === "agentrun.message"))) {
          state.losing = false;
          state.lost += 1;
          throw new Fenced(claim.runId);
        }
        return target.commit(batches, ...rest);
      };
    } });
    const runnerStore = new Proxy(store, { get(target, key) {
      if (key === "journal") return wrap;
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const runEnv = { ...env(gw.url), AGENTRUN_HARNESS_TABLE: fauxTable(FAUX_HARNESS), NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1" };
    const deps = { env: runEnv, data: dir, journal: wrap, store: runnerStore, sealKey: Buffer.alloc(32, 7), routeOf: async () => assert.fail("a CLI run takes no pi route"), computerForClaim: async () => ({ release: async () => {} }) };
    runner = startRunner({ store: runnerStore, name: "runner-a", leaseMs: 2_000, renewEveryMs: 300, stopMarginMs: 600, pollMs: 20, commandPollMs: 30, createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === harness ? createAdapterLoop((claim, run) => cliRunSpecFromLaunch(given, run, deps, claim)) : undefined) }) });
    const parked = await until(async () => { const row = await server.runs.get(RUN); return row.state === "parked" && row.runner === null && row; }, "the run parks on its question");
    assert.equal(parked.summary, WAITING);
    state.losing = true;
    const answer = await sendCommand(server, RUN, { kind: "steer", body: { text: ANSWER } });
    await until(() => state.lost === 1, "the answer's take is lost with the runner");
    const ended = await until(async () => { const row = await server.runs.get(RUN); return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null && row; }, "the next claim ends the run");
    assert.deepEqual([ended.state, ended.summary], ["ended", null], JSON.stringify({ state: ended.state, summary: ended.summary }));
    const row = (await server.commands(RUN, 0)).find((one) => one.id === answer.id);
    assert.ok(row.takenAt !== null && row.refused === null, JSON.stringify(row));
    const rows = await runTimeline(server, RUN, ctx);
    const text = rows.map((one) => `${one.kind}:${one.text ?? one.summary ?? ""}`);
    assert.ok(text.some((line) => line.includes("sent again after the runner restarted")), `said it was sent again: ${JSON.stringify(text)}`);
    assert.equal(rows.filter((one) => one.kind === "user_message" && String(one.text ?? "").includes(ANSWER)).length, 1, "the answer once on the timeline");
  });
}
